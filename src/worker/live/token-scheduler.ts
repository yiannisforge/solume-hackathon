/**
 * Central token-market schedule: the ONLY place token-level market data (price, token-wide volume, price change) is
 * fetched. It runs inside the LiveMarket Durable Object's alarm loop, so there is exactly one fetcher and its limiter
 * is global; Markets / API requests only read the snapshots it keeps (never a provider call).
 *
 * One provider is active (TOKEN_MARKET_PROVIDER). The inactive one has no scheduler, makes no request and is never a
 * fallback: with GMGN selected and failing, the last GMGN snapshots are served, marked with their fetch time.
 *
 * Cadence by tier (every verified asset; assets with pools first at equal urgency):
 *   listed  — the asset has eligible pools on an enabled DEX (the assets the Markets page normally shows)
 *   hot     — the token traded in the last hour (provider's 1H volume, or any of its tracked pools)
 *   warm    — traded in the last 24 hours
 *   cold    — known to the provider, no volume in 24 hours
 *   unknown — the provider has no data for it
 * GMGN additionally builds 15M / 30M from 5-minute candles for hot tokens, once per 5-minute bucket shortly after it
 * closes (one kline response serves both). A refresh that fails leaves the previous snapshot in place (never blanked,
 * never zeroed) and is retried with backoff; a 429 pauses the provider until its reset time (ProviderLimiter).
 */
import { TIMEFRAMES, TIMEFRAME_MS, isSampledChange, type Timeframe, type TokenMarketProviderId } from '../../shared/domain';
import type { AppConfig } from '../config';
import { RateLimitedError, type HttpClient } from '../lib/http';
import { errorMessage, type Logger } from '../lib/log';
import { ProviderLimiter, ProviderPausedError } from '../lib/provider-limiter';
import { CANDLE_MS, GMGN_WEIGHT, createGmgnMarketProvider } from '../providers/market/gmgn-tokens';
import { COINGECKO_SAMPLED_CHANGES, JUPITER_SAMPLED_CHANGES, createCoinGeckoMarketProvider, type CoinGeckoMarketDeps } from '../providers/market/coingecko-tokens';
import { JUPITER_MARKET_ID, createJupiterMarketProvider } from '../providers/market/jupiter-tokens';
import { PartialTokenStatsError, type CandleWindowProvider, type CandleWindows, type TokenMarketProvider, type TokenMarketStats } from '../providers/market/types';
import type { TokenSnapshotWrite } from '../services/token-markets';
import type { PriceSampleStore } from './price-samples';

export type TokenTier = 'listed' | 'hot' | 'warm' | 'cold' | 'unknown';
const TIERS: readonly TokenTier[] = ['listed', 'hot', 'warm', 'cold', 'unknown'];

export interface TokenSchedule {
  /** Token info refresh interval per tier. */
  every: Record<TokenTier, number>;
  /** Candle windows (15M / 30M) for hot tokens: once per 5-minute bucket, this long after it closes; null = none. */
  candleDelayMs: number | null;
  /**
   * Candle windows are fetched every this many 5-minute buckets: listed assets every bucket; other traded tokens (shown
   * only with "include assets without pools") may be spaced out to fit the rate budget — their 15M / 30M then carry the
   * interval of the last fetched bucket (at most this many buckets behind, never older).
   */
  candleBuckets: { listed: number; other: number };
  /** Candle fetches are staggered over this long after candleDelayMs (each token its own fixed slot): never one burst. */
  candleSpreadMs: number;
  /**
   * Batch providers (Jupiter: 100 tokens per call): a call is sent once a full batch is due or the oldest due token has
   * waited this long; spare slots take the tokens due within the same span. Few full calls instead of many small ones.
   */
  batchWaitMs: number;
  /** Solume's limiter (units per second, burst) and the provider's documented limit it stays below. */
  limit: { ratePerSec: number; burst: number; providerRatePerSec: number };
}

/**
 * GMGN Free: a 5-unit bucket refilling ≈ 5 units/s, with MEASURED route weights token info = 2 and 5-minute kline = 3
 * (gmgn-tokens.ts). A 60-second cadence for the listed assets alone would need ≈ 95 % of that, so the schedule is
 * "Option A" (approved 2026-11-03): listed assets every 2 minutes with their 15M / 30M candles every bucket; other
 * tokens traded in the last hour every 10 minutes (candles every 30 minutes); traded in 24 h every 30 minutes; known
 * quiet tokens every 6 hours; GMGN-unknown tokens every 72 hours. Simulated for the production universe (Nov 2026):
 * ≈ 3.6 units/s against Solume's own cap of 4 (80 % of GMGN's 5; burst 4, so Solume alone can never overflow GMGN's
 * bucket). Under a heavier load the lower tiers stretch first (priority order), never the cap. Jupiter: one batched call
 * per 100 tokens; a free key allows 1 request/s, keyless 0.5/s per IP — Solume uses half.
 */
export const TOKEN_SCHEDULES: Record<TokenMarketProviderId, TokenSchedule> = {
  gmgn: {
    every: { listed: 120_000, hot: 10 * 60_000, warm: 30 * 60_000, cold: 6 * 3_600_000, unknown: 72 * 3_600_000 },
    candleDelayMs: 30_000,
    candleBuckets: { listed: 1, other: 6 },
    candleSpreadMs: 120_000,
    batchWaitMs: 0,
    // burst ≤ 4: never more than two token-info requests back to back (GMGN's bucket holds 5 units).
    limit: { ratePerSec: 4, burst: 4, providerRatePerSec: 5 },
  },
  jupiter: {
    every: { listed: 55_000, hot: 55_000, warm: 5 * 60_000, cold: 30 * 60_000, unknown: 30 * 60_000 },
    candleDelayMs: null,
    candleBuckets: { listed: 1, other: 1 },
    candleSpreadMs: 0,
    batchWaitMs: 15_000,
    limit: { ratePerSec: 0.5, burst: 1, providerRatePerSec: 1 },
  },
  // CoinGecko with Jupiter beside it: Jupiter's cadence and limiter, unchanged. A batch makes exactly one Jupiter call
  // (token-wide volume for every token, everything for those CoinGecko cannot price), so Jupiter is asked exactly as
  // often as when it is the provider; the CoinGecko calls inside a batch are paced by Solume's CoinGecko call budget.
  coingecko: {
    every: { listed: 55_000, hot: 55_000, warm: 5 * 60_000, cold: 30 * 60_000, unknown: 30 * 60_000 },
    candleDelayMs: null,
    candleBuckets: { listed: 1, other: 1 },
    candleSpreadMs: 0,
    batchWaitMs: 15_000,
    limit: { ratePerSec: 0.5, burst: 1, providerRatePerSec: 1 },
  },
};

/** A snapshot is "live" until its next scheduled refresh plus this grace; afterwards it is served as stale. */
export const TOKEN_FRESH_GRACE_MS = 60_000;
/**
 * Tokens without a price or without any volume (most of the universe) rarely change between refreshes: an unchanged
 * snapshot of theirs is rewritten only once per this heartbeat. Listed and trading tokens are written on every
 * refresh, as before: their stored captured_at is the freshness a restart serves them with, and the age the
 * discovery and ranking fallbacks check.
 */
export const IDLE_PERSIST_HEARTBEAT_MS = 6 * 3_600_000;
const persistSkippable = (tier: TokenTier) => tier === 'cold' || tier === 'unknown';

/**
 * The persisted columns of a snapshot (token_market_state), without its capture time: equal values need no rewrite.
 * A snapshot without a price counts as "unknown" whatever else it carries: the stored row is restored as unknown
 * (loadTokenSnapshots keeps nothing of a priceless row), and Jupiter re-stamps `updatedAt` on tokens it indexes but
 * cannot price — neither is a change worth a write.
 */
export function snapshotFingerprint(s: TokenMarketStats | null): string {
  if (!s || s.priceUsd === null) return 'unknown';
  const v = s.volume;
  const c = s.priceChange;
  return JSON.stringify([s.providerUpdatedAt, s.priceUsd, s.liquidityUsd, v['5m'], v['15m'], v['30m'], v['1h'], v['6h'], v['24h'], c['5m'], c['15m'], c['30m'], c['1h'], c['6h'], c['24h']]);
}
/** Retry after a failed token refresh: 30 s doubling, never later than the tier's own cadence. */
const RETRY_BASE_MS = 30_000;
/**
 * A token with valid data that the provider suddenly reports nothing for keeps its last valid snapshot (served stale,
 * with its fetch time) and is asked again with backoff; only this many consecutive empty answers make it "unknown".
 */
const EMPTY_ANSWERS_BEFORE_UNKNOWN = 3;
/**
 * A filler (SOL) kept out this long past its refresh time by calls made entirely of due tokens takes the last slot of
 * the next one. Without it, due tokens moving in cohorts of exactly one batch (as any run of full calls leaves them)
 * would starve it indefinitely while the provider is healthy. 55 s + 15 s, plus the wait for the next call, stays inside
 * its 115 s freshness (simulated worst case: 110 s).
 */
const FILLER_STARVED_MS = 15_000;
/** Candle attempts per token and bucket (then the previous bucket's windows stand, for one more bucket at most). */
const CANDLE_ATTEMPTS = 3;
const CANDLE_RETRY_MS = 30_000;

/** What the live service serves per token: the latest snapshot of the active provider, with its fetch time. */
/** Is a token snapshot current (within its scheduled refresh + grace; 60 s when it carries no schedule)? */
export function tokenFresh(t: Pick<LiveToken, 'at' | 'freshUntil'>, now: number): boolean {
  return (t.freshUntil ?? t.at + 60_000) >= now;
}

export interface LiveToken {
  /** When Solume fetched it. */
  at: number;
  /** null = the provider does not know this token. */
  stats: TokenMarketStats | null;
  /** Provider id of the snapshot (market:gmgn / market:jupiter). */
  source?: string;
  /** Live until this time (its next scheduled refresh + grace); later it is served as stale. */
  freshUntil?: number;
}

interface Entry {
  mint: string;
  hasPools: boolean;
  pinned: boolean;
  /** In the asset universe (setUniverse). A token only pinned (SOL, the display-currency reference) is never written to D1. */
  inUniverse?: boolean;
  /** Pinned as a filler (see pin): fetched only in a batch's spare slots. */
  filler?: boolean;
  /** Next token-info refresh. */
  nextAt: number;
  failures: number;
  /** Consecutive empty answers for a token that had data (see EMPTY_ANSWERS_BEFORE_UNKNOWN). */
  empty: number;
  /** Bucket boundary (ms) whose candle windows are done (fetched, or given up after CANDLE_ATTEMPTS). */
  candleFor: number;
  /** Attempts for the bucket being fetched, and when the next one may run. */
  candleTry: { boundary: number; attempts: number; nextAt: number };
}

/** A token's fixed offset within [0, spread): its candle fetch time in every bucket (a stable hash of the mint). */
export function slot(mint: string, spread: number): number {
  if (spread <= 0) return 0;
  let h = 2166136261;
  for (let i = 0; i < mint.length; i++) h = Math.imul(h ^ mint.charCodeAt(i), 16777619) >>> 0;
  return h % spread;
}

type Work = { kind: 'info'; mints: string[] } | { kind: 'candles'; mint: string; boundary: number };

export interface TokenSchedulerDeps {
  provider: TokenMarketProvider & Partial<CandleWindowProvider>;
  providerKey: TokenMarketProviderId;
  schedule: TokenSchedule;
  limiter: ProviderLimiter;
  /** The snapshots the live service serves (shared with LiveMarketCore). */
  store: Map<string, LiveToken>;
  /** Every priced snapshot also leaves one [fetch time, price] sample here (the timeframe high / low reads them). */
  samples?: PriceSampleStore;
  log: Logger;
  now: () => number;
  /** false = selected but not usable (no API key): nothing is requested, the reason is reported. */
  configured: boolean;
}

/**
 * The token-market schedule for the configured provider — and ONLY that provider: the other one is never constructed,
 * so it can make no request and can never stand in for the selected one. GMGN without its key is selected but not
 * configured (nothing is fetched; token figures are unavailable and the reason is reported).
 */
export function createTokenScheduler(
  config: Pick<AppConfig, 'tokenMarketProvider' | 'gmgnApiKey' | 'jupiterApiKey'> & Partial<Pick<AppConfig, 'gmgnUnitsPerSec'>>,
  deps: { http: HttpClient; store: Map<string, LiveToken>; samples?: PriceSampleStore; log: Logger; now: () => number; coingecko?: Pick<CoinGeckoMarketDeps, 'client' | 'activity' | 'multipliers' | 'background'> },
): TokenScheduler {
  const providerKey = config.tokenMarketProvider;
  const base = TOKEN_SCHEDULES[providerKey];
  // GMGN: an operator-set cap (GMGN_RATE_UNITS_PER_SEC) replaces the default; bursts never exceed the cap.
  const cap = providerKey === 'gmgn' && config.gmgnUnitsPerSec ? config.gmgnUnitsPerSec : null;
  const schedule = cap ? { ...base, limit: { ...base.limit, ratePerSec: cap, burst: Math.min(base.limit.burst, Math.max(GMGN_WEIGHT.kline, Math.floor(cap))) } } : base;
  const keyless = providerKey !== 'gmgn' && !config.jupiterApiKey;
  const limiter = new ProviderLimiter({ provider: providerKey, ratePerSec: keyless ? schedule.limit.ratePerSec / 2 : schedule.limit.ratePerSec, burst: schedule.limit.burst, now: deps.now });
  let provider: TokenMarketProvider & Partial<CandleWindowProvider>;
  if (providerKey === 'gmgn') provider = createGmgnMarketProvider({ http: deps.http, apiKey: config.gmgnApiKey, acquire: (w) => limiter.acquire(w), now: deps.now });
  else if (providerKey === 'coingecko') {
    if (!deps.coingecko) throw new Error('TOKEN_MARKET_PROVIDER=coingecko needs the CoinGecko client and pool collector');
    // The existing Jupiter adapter, unchanged, behind a pass-through gate: the batch itself takes the limiter's slot.
    const jupiter = createJupiterMarketProvider({ http: deps.http, apiKey: config.jupiterApiKey, now: deps.now, gate: { acquire: async () => undefined, granted: 0 } });
    const inner = createCoinGeckoMarketProvider({ ...deps.coingecko, jupiter, log: deps.log, now: deps.now });
    provider = {
      ...inner,
      async getTokenStats(mints) {
        await limiter.acquire(1);
        return inner.getTokenStats(mints);
      },
    };
  } else provider = createJupiterMarketProvider({ http: deps.http, apiKey: config.jupiterApiKey, now: deps.now, gate: { acquire: () => limiter.acquire(1), get granted() { return limiter.stats().granted; } } });
  if (deps.samples) deps.samples.nominalIntervalMs = schedule.every.listed;
  return new TokenScheduler({ provider, providerKey, schedule, limiter, store: deps.store, ...(deps.samples ? { samples: deps.samples } : {}), log: deps.log, now: deps.now, configured: providerKey === 'gmgn' ? config.gmgnApiKey !== null : true });
}

export class TokenScheduler {
  private readonly entries = new Map<string, Entry>();
  /** The provider's own token-info snapshot per mint (before candle windows are merged in). */
  private readonly info = new Map<string, TokenMarketStats | null>();
  private readonly candles = new Map<string, CandleWindows>();
  /** Tracked pool activity per asset (scheduling priority only — never a token-market value). */
  private poolActivity = new Map<string, '1h' | '24h'>();
  /** Assets with eligible pools on an enabled DEX (the live pool universe): the 60-second tier. */
  private listed = new Set<string>();
  private readonly dirty = new Set<string>();
  /** What D1 holds per token (fingerprint and the capture time written with it): an identical snapshot waits for its heartbeat. */
  private readonly persisted = new Map<string, { fp: string; at: number }>();
  private running = false;
  private readonly counters = {
    infoRequests: 0,
    candleRequests: 0,
    tokensRefreshed: 0,
    candlesRefreshed: 0,
    failures: 0,
    emptyAnswers: 0,
    /** D1 rows written / skipped as identical since the last restart (the price series is appended either way). */
    persistWritten: 0,
    persistSkipped: 0,
    lastSuccessAt: null as number | null,
    lastCandleSuccessAt: null as number | null,
    lastFailure: null as { at: number; error: string } | null,
    lastSlice: null as { at: number; ms: number; requests: number; stoppedBy: string | null } | null,
  };

  constructor(private readonly deps: TokenSchedulerDeps) {}

  get providerId(): string {
    return this.deps.provider.id;
  }

  /** Tokens beyond the listed assets whose pools the Market Activity collector should keep current (CoinGecko provider; else none). */
  extraAssets(): string[] {
    return this.deps.provider.tradedTokens?.() ?? [];
  }

  /**
   * The timeframes whose price change is computed from Solume's samples for a snapshot: the snapshot's own list (a
   * provider with two sources), else its source's under the CoinGecko provider (a snapshot restored from D1 carries no
   * list), else the provider-wide rule.
   */
  private sampled(stats: TokenMarketStats): readonly Timeframe[] {
    if (stats.sampledChanges) return stats.sampledChanges;
    if (this.deps.providerKey === 'coingecko') return stats.source === JUPITER_MARKET_ID ? JUPITER_SAMPLED_CHANGES : COINGECKO_SAMPLED_CHANGES;
    return TIMEFRAMES.filter((tf) => isSampledChange(tf, this.deps.providerKey));
  }

  /** The assets to keep current (reloaded from D1 every few minutes); new ones are due at once. */
  setUniverse(rows: readonly { mint: string; hasPools: boolean }[]): void {
    const wanted = new Set<string>();
    for (const r of rows) {
      wanted.add(r.mint);
      const e = this.entries.get(r.mint);
      if (e) {
        e.hasPools = r.hasPools;
        e.inUniverse = true;
      } else this.entries.set(r.mint, { ...this.entry(r.mint, r.hasPools, false), inUniverse: true });
    }
    for (const [mint, e] of this.entries) {
      if (!wanted.has(mint) && !e.pinned) this.entries.delete(mint);
      else if (!wanted.has(mint)) e.inUniverse = false;
    }
  }

  /**
   * A token kept current regardless of the universe, at the hot cadence — SOL, the display-currency reference (and the
   * on-chain collector's USD valuation). Unless it is also a universe asset it is held in memory only (never written to
   * D1). A `filler` pin never causes a request of its own: it is due like a hot token but only rides in a batch that goes
   * out anyway, in a slot no due token needs (one that would otherwise refresh a token ahead of its schedule) — unless
   * full calls have kept it out FILLER_STARVED_MS past its time, when it takes one call's last slot. Batch providers
   * only; a regular pin is never downgraded to a filler.
   */
  pin(mint: string, opts: { filler?: boolean } = {}): void {
    const e = this.entries.get(mint);
    if (e) {
      e.filler = opts.filler === true && (!e.pinned || e.filler === true);
      e.pinned = true;
    } else this.entries.set(mint, { ...this.entry(mint, false, true), filler: opts.filler === true });
  }

  /** A filler pin outside the universe: rides in spare batch slots only. */
  private isFiller(e: Entry): boolean {
    return e.filler === true && !e.inUniverse;
  }

  private entry(mint: string, hasPools: boolean, pinned: boolean): Entry {
    const known = this.deps.store.get(mint);
    const e: Entry = { mint, hasPools, pinned, nextAt: 0, failures: 0, empty: 0, candleFor: 0, candleTry: { boundary: 0, attempts: 0, nextAt: 0 } };
    // A restored snapshot is refreshed on its own schedule (not all at once after a restart).
    if (known && known.source === this.deps.provider.id) e.nextAt = known.at + this.deps.schedule.every[this.tier(mint, e)];
    return e;
  }

  /** Snapshots stored by this provider before a restart: served (with their fetch time) until refreshed. */
  restore(rows: readonly { mint: string; at: number; stats: TokenMarketStats | null }[]): number {
    let n = 0;
    for (const r of rows) {
      const cur = this.deps.store.get(r.mint);
      if (cur && cur.at >= r.at) continue;
      this.info.set(r.mint, r.stats);
      this.put(r.mint, r.at, r.stats);
      // Restored from D1: the row already holds this snapshot, so nothing is written back.
      this.dirty.delete(r.mint);
      this.persisted.set(r.mint, { fp: snapshotFingerprint(this.persistable(r.stats)), at: r.at });
      const e = this.entries.get(r.mint);
      if (e) e.nextAt = r.at + this.deps.schedule.every[this.tier(r.mint, e)];
      n++;
    }
    return n;
  }

  /**
   * The assets with eligible pools on the enabled DEXes (reloaded with the live pool universe). A newly listed asset is
   * brought forward to its listed cadence at once (never left waiting out a slower tier's interval).
   */
  setListed(mints: Iterable<string>): void {
    this.listed = new Set(mints);
    for (const mint of this.listed) {
      const e = this.entries.get(mint);
      const t = this.deps.store.get(mint);
      if (e && t && t.source === this.deps.provider.id && this.tier(mint, e) === 'listed') {
        e.nextAt = Math.min(e.nextAt, t.at + this.deps.schedule.every.listed);
        t.freshUntil = Math.min(t.freshUntil ?? Number.POSITIVE_INFINITY, t.at + this.deps.schedule.every.listed + TOKEN_FRESH_GRACE_MS);
      }
    }
  }

  /** Assets whose tracked pools traded in the last hour / 24 hours (priority hint from the central pool refresh). */
  setPoolActivity(activity: ReadonlyMap<string, '1h' | '24h'>): void {
    this.poolActivity = new Map(activity);
  }

  tier(mint: string, e = this.entries.get(mint)): TokenTier {
    if (e?.pinned) return 'hot';
    // Listed: every 60 s — unless the provider has already answered that it does not know the token.
    if (this.listed.has(mint) && !(this.info.has(mint) && this.info.get(mint) === null)) return 'listed';
    const s = this.info.get(mint) ?? this.deps.store.get(mint)?.stats ?? null;
    const pool = this.poolActivity.get(mint);
    if ((s?.volume['1h'] ?? 0) > 0 || pool === '1h') return 'hot';
    if ((s?.volume['24h'] ?? 0) > 0 || pool === '24h') return 'warm';
    if (s && s.priceUsd !== null) return 'cold';
    // Asked and answered "no data" → unknown; never asked yet → due like a warm token.
    return this.info.has(mint) ? 'unknown' : 'warm';
  }

  /** Lower = sooner at equal due time: listed assets first, then by tier (assets with pools ahead), unknown tokens last. */
  private rank(e: Entry): number {
    const t = TIERS.indexOf(this.tier(e.mint, e));
    return (e.hasPools || e.pinned || this.listed.has(e.mint) ? 0 : TIERS.length) + t;
  }

  /** The 15M / 30M candle windows apply to tokens the provider shows trading in the last hour. */
  private wantsCandles(mint: string): boolean {
    if (!this.deps.provider.candleWindows || this.deps.schedule.candleDelayMs === null) return false;
    return (this.info.get(mint)?.volume['1h'] ?? 0) > 0;
  }

  private nextWork(now: number): Work | null {
    let best: { e: Entry; due: number; rank: number; kind: 'info' | 'candles'; boundary?: number } | null = null;
    const boundary = Math.floor(now / CANDLE_MS) * CANDLE_MS;
    const consider = (e: Entry, due: number, kind: 'info' | 'candles', b?: number) => {
      if (due > now) return;
      // Within a group, a due candle fetch goes first (15M / 30M never starve behind token info); candle fetches are
      // staggered across the bucket (slot), so they interleave with the info refreshes rather than queue as one burst.
      const rank = this.rank(e) - (kind === 'candles' ? 0.5 : 0);
      if (!best || rank < best.rank || (rank === best.rank && due < best.due)) best = { e, due, rank, kind, ...(b !== undefined ? { boundary: b } : {}) };
    };
    for (const e of this.entries.values()) {
      if (this.isFiller(e)) continue; // never the reason for a request
      consider(e, e.nextAt, 'info');
      const every = this.listed.has(e.mint) ? this.deps.schedule.candleBuckets.listed : this.deps.schedule.candleBuckets.other;
      if (e.candleFor <= boundary - every * CANDLE_MS && this.wantsCandles(e.mint)) {
        const retry = e.candleTry.boundary === boundary ? e.candleTry : null;
        consider(e, Math.max(boundary + this.deps.schedule.candleDelayMs! + slot(e.mint, this.deps.schedule.candleSpreadMs), retry?.nextAt ?? 0), 'candles', boundary);
      }
    }
    const pick = best as { e: Entry; kind: 'info' | 'candles'; boundary?: number } | null;
    if (!pick) return null;
    if (pick.kind === 'candles') return { kind: 'candles', mint: pick.e.mint, boundary: pick.boundary! };
    // Batch providers (Jupiter: 100 per call): wait until a full batch is due or the oldest due token has waited
    // batchWaitMs; then take the due tokens (most urgent first) and fill spare slots with those due within that span.
    const size = this.deps.provider.batchSize;
    if (size <= 1) return { kind: 'info', mints: [pick.e.mint] };
    const wait = this.deps.schedule.batchWaitMs;
    // A provider may name the tokens that should share a call (CoinGecko: the ones it can price now, so that one price
    // call carries them all). They go first among the due tokens; which tokens are due, and when, is unchanged.
    const group = (e: Entry) => this.deps.provider.callGroup?.(e.mint) ?? 0;
    const byUrgency = (a: Entry, b: Entry) => group(a) - group(b) || this.rank(a) - this.rank(b) || a.nextAt - b.nextAt;
    const regular = [...this.entries.values()].filter((e) => !this.isFiller(e));
    const due = regular.filter((e) => e.nextAt <= now).sort(byUrgency);
    const oldest = Math.min(...due.map((e) => e.nextAt));
    if (due.length < size && now - oldest < wait) return null;
    const soon = due.length < size ? regular.filter((e) => e.nextAt > now && e.nextAt <= now + wait).sort((a, b) => group(a) - group(b) || a.nextAt - b.nextAt) : [];
    // Fillers (SOL) never trigger a call. They come after every due token and before the tokens merely fetched early
    // ("soon"), taking a slot that would otherwise refresh a token ahead of its schedule.
    const fillers = [...this.entries.values()].filter((e) => this.isFiller(e) && e.nextAt <= now + wait);
    if (due.length < size) return { kind: 'info', mints: [...due, ...fillers, ...soon].slice(0, size).map((e) => e.mint) };
    // Every slot is a due token's. Only a filler starved FILLER_STARVED_MS past its time takes one: the least urgent due
    // token moves to the next call.
    const starved = fillers.filter((e) => e.nextAt <= now - FILLER_STARVED_MS);
    return { kind: 'info', mints: [...due.slice(0, size - starved.length), ...starved].map((e) => e.mint) };
  }

  /** Every token due now (maintenance and tests: refresh the whole universe on the next slice, within the limiter). */
  dueNow(): void {
    for (const e of this.entries.values()) e.nextAt = 0;
  }

  /** Is the provider currently paused (429 / repeated failures), and until when. */
  pausedUntil(now = this.deps.now()): number | null {
    return this.deps.limiter.paused(now);
  }

  /**
   * Fetch due work until `deadline` (the limiter spaces the requests), most urgent first. One slice at a time: a slow
   * slice is never overlapped by the next alarm's, so a backlog drains at the limiter's rate instead of piling up.
   */
  async runSlice(deadline: number): Promise<{ requests: number; stoppedBy: string | null }> {
    if (this.running || !this.deps.configured) return { requests: 0, stoppedBy: this.running ? 'running' : 'not_configured' };
    this.running = true;
    const t0 = this.deps.now();
    let requests = 0;
    let stoppedBy: string | null = null;
    try {
      while (this.deps.now() < deadline) {
        const now = this.deps.now();
        if (this.deps.limiter.paused(now) !== null) {
          stoppedBy = 'paused';
          break;
        }
        const work = this.nextWork(now);
        if (!work) break;
        requests++;
        const outcome = work.kind === 'info' ? await this.refreshInfo(work.mints) : await this.refreshCandles(work.mint, work.boundary);
        if (outcome !== 'ok' && outcome !== 'failed') {
          stoppedBy = outcome;
          break;
        }
      }
    } finally {
      this.running = false;
      this.counters.lastSlice = { at: t0, ms: this.deps.now() - t0, requests, stoppedBy };
    }
    return { requests, stoppedBy };
  }

  /** A failure: 429 pauses everything; a pause stops the slice; anything else is retried later (data kept). */
  private onError(err: unknown, what: string, mints: readonly string[]): 'rate_limited' | 'paused' | 'failed' {
    if (err instanceof ProviderPausedError) return 'paused';
    const now = this.deps.now();
    if (err instanceof RateLimitedError) {
      this.deps.limiter.rateLimited(err.retryAfterMs);
      this.counters.failures++;
      this.counters.lastFailure = { at: now, error: '429 rate limited' };
      this.deps.log.warn('tokens.rate_limited', { provider: this.deps.provider.id, what, resumeAt: this.deps.limiter.paused() });
      return 'rate_limited';
    }
    this.deps.limiter.failed();
    this.counters.failures++;
    this.counters.lastFailure = { at: now, error: errorMessage(err).slice(0, 160) };
    this.deps.log.warn('tokens.refresh_failed', { provider: this.deps.provider.id, what, tokens: mints.length, error: errorMessage(err).slice(0, 160) });
    return 'failed';
  }

  private async refreshInfo(mints: string[]): Promise<'ok' | 'failed' | 'rate_limited' | 'paused'> {
    const started = this.deps.now();
    let rows: TokenMarketStats[];
    let unanswered: ReadonlySet<string> = new Set();
    let limited = false;
    const retryLater = (failed: Iterable<string>) => {
      for (const m of failed) {
        const e = this.entries.get(m);
        if (!e) continue;
        e.failures++;
        e.nextAt = started + Math.min(this.deps.schedule.every[this.tier(m, e)], RETRY_BASE_MS * 2 ** (e.failures - 1));
      }
    };
    try {
      this.counters.infoRequests++;
      rows = await this.deps.provider.getTokenStats(mints);
    } catch (err) {
      if (err instanceof PartialTokenStatsError) {
        // One of the provider's two sources failed: what the other answered is stored below; the rest keep their last
        // snapshot and are retried with backoff. A 429 from the failing source still pauses the schedule.
        rows = err.rows;
        unanswered = new Set(err.failed);
        this.counters.failures++;
        this.counters.lastFailure = { at: this.deps.now(), error: errorMessage(err.cause).slice(0, 160) };
        this.deps.log.warn('tokens.refresh_partial', { provider: this.deps.provider.id, answered: rows.length, unanswered: err.failed.length, error: errorMessage(err.cause).slice(0, 160) });
        if (err.cause instanceof RateLimitedError) {
          limited = true;
          this.deps.limiter.rateLimited(err.cause.retryAfterMs);
        } else retryLater(err.failed);
      } else {
        const outcome = this.onError(err, 'info', mints);
        if (outcome === 'failed') retryLater(mints);
        return outcome;
      }
    }
    const at = this.deps.now();
    if (unanswered.size === 0 && !limited) this.deps.limiter.succeeded();
    this.counters.lastSuccessAt = at;
    // Attributed by the exact mint the provider returned; a mint it did not return has no data (unknown).
    const byMint = new Map(rows.map((r) => [r.mint, r]));
    for (const m of mints) {
      if (unanswered.has(m)) continue;
      const stats = byMint.get(m) ?? null;
      const e = this.entries.get(m);
      // Valid data never gives way to an empty answer at once: the last snapshot stays (stale) and is asked again.
      const hadData = (this.info.get(m) ?? null) !== null;
      if (stats === null && hadData && e && e.empty + 1 < EMPTY_ANSWERS_BEFORE_UNKNOWN) {
        e.empty++;
        e.nextAt = at + Math.min(this.deps.schedule.every[this.tier(m, e)], RETRY_BASE_MS * 2 ** (e.empty - 1));
        this.counters.emptyAnswers++;
        continue;
      }
      this.info.set(m, stats);
      this.put(m, at, stats);
      if (e) {
        e.failures = 0;
        e.empty = 0;
        e.nextAt = at + this.deps.schedule.every[this.tier(m, e)];
      }
      this.counters.tokensRefreshed++;
    }
    return 'ok';
  }

  private async refreshCandles(mint: string, boundary: number): Promise<'ok' | 'failed' | 'rate_limited' | 'paused'> {
    const e = this.entries.get(mint);
    if (!e) return 'ok';
    if (e.candleTry.boundary !== boundary) e.candleTry = { boundary, attempts: 0, nextAt: 0 };
    let w: CandleWindows | null;
    try {
      this.counters.candleRequests++;
      e.candleTry.attempts++;
      w = await this.deps.provider.candleWindows!(mint, boundary);
    } catch (err) {
      const outcome = this.onError(err, 'candles', [mint]);
      e.candleTry.nextAt = this.deps.now() + CANDLE_RETRY_MS;
      // Given up for this bucket: the previous bucket's windows stand (one bucket at most), then none.
      if (e.candleTry.attempts >= CANDLE_ATTEMPTS) e.candleFor = boundary;
      return outcome;
    }
    this.deps.limiter.succeeded();
    e.candleFor = boundary;
    this.counters.lastCandleSuccessAt = this.deps.now();
    if (w) {
      this.candles.set(mint, w);
      this.counters.candlesRefreshed++;
    } else this.candles.delete(mint);
    const cur = this.deps.store.get(mint);
    if (cur && cur.source === this.deps.provider.id) this.put(mint, cur.at, this.info.get(mint) ?? cur.stats);
    return 'ok';
  }

  /**
   * The served snapshot: the provider's token info with its candle windows (15M / 30M) merged in — the current bucket's,
   * else the previous bucket's (its bounds say which interval). With newer token info showing no trade in the last
   * hour, the info's own zeros stand over an older bucket's figures. No candle windows: the info's (zero or null).
   */
  private merge(mint: string, stats: TokenMarketStats | null, now: number): TokenMarketStats | null {
    if (!stats) return null;
    const c = this.candles.get(mint);
    const boundary = Math.floor(now / CANDLE_MS) * CANDLE_MS;
    const idle = stats.volume['1h'] === 0;
    // The current bucket's windows; else the newest fetched within the token's candle cadence (+1 bucket while it is fetched).
    const lag = this.listed.has(mint) ? this.deps.schedule.candleBuckets.listed : this.deps.schedule.candleBuckets.other;
    const usable = c !== undefined && (c.boundary === boundary || (c.boundary >= boundary - lag * CANDLE_MS && !idle));
    if (!usable) return { ...stats, windows: null };
    const volume = { ...stats.volume };
    const priceChange = { ...stats.priceChange };
    for (const tf of Object.keys(c.windows) as (keyof typeof c.windows)[]) {
      volume[tf] = c.volume[tf] ?? null;
      priceChange[tf] = c.priceChange[tf] ?? null;
    }
    return { ...stats, volume, priceChange, windows: { ...c.windows } };
  }

  private put(mint: string, at: number, stats: TokenMarketStats | null) {
    const e = this.entries.get(mint);
    const every = this.deps.schedule.every[this.tier(mint, e)];
    // The observed price at its fetch time (restored snapshots included: their fetch time is their sample time).
    this.deps.samples?.add(mint, at, stats?.priceUsd ?? null);
    this.deps.store.set(mint, { at, stats: this.withSampledChanges(mint, at, this.merge(mint, stats, this.deps.now())), source: this.deps.provider.id, freshUntil: at + every + TOKEN_FRESH_GRACE_MS });
    this.dirty.add(mint);
  }

  /**
   * Timeframes the provider reports no price change for (Jupiter: 15M / 30M) get one computed from Solume's own samples of
   * the provider's price: this snapshot's price against the sample nearest to (fetch time − window), within
   * CHANGE_TOLERANCE_MS, with both sample times (changeWindows). No such sample (cold start, gap): null, never
   * interpolated. Token volume is never derived here.
   */
  private withSampledChanges(mint: string, at: number, stats: TokenMarketStats | null): TokenMarketStats | null {
    const tfs = stats ? this.sampled(stats) : [];
    if (!stats || tfs.length === 0 || !this.deps.samples) return stats;
    const priceChange = { ...stats.priceChange };
    const changeWindows: NonNullable<TokenMarketStats['changeWindows']> = {};
    for (const tf of tfs) {
      const c = this.deps.samples.change(mint, at, stats.priceUsd, TIMEFRAME_MS[tf]);
      priceChange[tf] = c ? c.pct : null;
      if (c) changeWindows[tf] = { start: c.start, end: c.end };
    }
    return { ...stats, priceChange, changeWindows };
  }

  /**
   * What D1 stores of a snapshot: the provider's own figures only. A sampled change (Jupiter 15M / 30M) is recomputed at
   * every fetch (and after a restart, from the seeded samples), so it is never written — a quiet token's sampled value
   * moving between none and 0 % must not cost a row rewrite (the idle-row skip stays intact).
   */
  private persistable(stats: TokenMarketStats | null): TokenMarketStats | null {
    const tfs = stats ? this.sampled(stats) : [];
    if (!stats || tfs.length === 0) return stats;
    const priceChange = { ...stats.priceChange };
    for (const tf of tfs) priceChange[tf] = null;
    const { changeWindows: _omit, ...rest } = stats;
    void _omit;
    return { ...rest, priceChange };
  }

  /**
   * Snapshots refreshed since the last call (successful refreshes only), for D1. An idle token's snapshot whose
   * persisted values are unchanged is marked `state: false` until its heartbeat: its price series is still appended,
   * the row is not rewritten.
   */
  takeDirty(): TokenSnapshotWrite[] {
    const out: TokenSnapshotWrite[] = [];
    for (const mint of this.dirty) {
      const t = this.deps.store.get(mint);
      if (!t || t.source !== this.deps.provider.id) continue;
      const e = this.entries.get(mint);
      // A pinned reference token outside the asset universe (SOL) is memory-only: no row, no price-series point.
      if (e?.pinned && !e.inUniverse) continue;
      const stats = this.persistable(t.stats);
      const fp = snapshotFingerprint(stats);
      const prev = this.persisted.get(mint);
      const state = !persistSkippable(this.tier(mint, e)) || !prev || prev.fp !== fp || t.at - prev.at >= IDLE_PERSIST_HEARTBEAT_MS;
      if (state) {
        this.persisted.set(mint, { fp, at: t.at });
        this.counters.persistWritten++;
      } else this.counters.persistSkipped++;
      out.push({ mint, stats, at: t.at, nextAt: e?.nextAt ?? t.at, state });
    }
    this.dirty.clear();
    return out;
  }

  /** Put writes back after a failed D1 flush (retried next flush; a row that was to be written is written then). */
  requeue(rows: readonly TokenSnapshotWrite[]): void {
    for (const r of rows) {
      this.dirty.add(r.mint);
      if (r.state !== false) this.persisted.delete(r.mint);
    }
  }

  diagnostics(now = this.deps.now()) {
    const byTier: Record<TokenTier, number> = { listed: 0, hot: 0, warm: 0, cold: 0, unknown: 0 };
    let due = 0;
    let stale = 0;
    let withCandles = 0;
    const listedAges: number[] = [];
    for (const e of this.entries.values()) {
      const tier = this.tier(e.mint, e);
      byTier[tier]++;
      if (tier === 'listed') {
        const t = this.deps.store.get(e.mint);
        if (t && t.source === this.deps.provider.id) listedAges.push(now - t.at);
      }
      if (e.nextAt <= now && !this.isFiller(e)) due++;
      const t = this.deps.store.get(e.mint);
      if (t && (t.freshUntil ?? 0) < now) stale++;
      if (this.candles.get(e.mint)?.boundary === Math.floor(now / CANDLE_MS) * CANDLE_MS) withCandles++;
    }
    listedAges.sort((a, b) => a - b);
    const pct = (p: number) => (listedAges.length === 0 ? null : Math.round(listedAges[Math.min(listedAges.length - 1, Math.floor(p * listedAges.length))]! / 1000));
    return {
      provider: this.deps.providerKey,
      source: this.deps.provider.id,
      configured: this.deps.configured,
      universe: this.entries.size,
      byTier,
      /** Age (s) of the listed assets' snapshots: the freshness the normal Markets universe gets. */
      listedFreshness: { assets: listedAges.length, p50Sec: pct(0.5), p95Sec: pct(0.95), maxSec: pct(1) },
      due,
      stale,
      candlesCurrentBucket: withCandles,
      ...this.counters,
      limiter: this.deps.limiter.stats(),
      /** Provider-specific counters (CoinGecko: tokens per source, fallback reasons, calls). */
      detail: this.deps.provider.diagnostics?.() ?? null,
    };
  }
}
