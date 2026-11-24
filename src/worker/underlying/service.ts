/**
 * Underlying market service: in-memory state per provider symbol, refreshed in
 * batches at a session-aware cadence, served as labelled reference views.
 *
 *   - interest: symbols on screen (45 s) or captured for research (90 s); nothing
 *     is refreshed for nobody.
 *   - cadence: ~20 s in a live US session, ~30 s overnight, every 30 min when the
 *     market is closed (a close does not change; it is cached until the session
 *     state changes or a newer close exists).
 *   - stale-while-revalidate: a refresh replaces state atomically; a failed
 *     refresh keeps the previous state and the view decides what is still showable.
 *   - capability probe: the first refresh of an object's lifetime records which
 *     Alpaca endpoints / feeds the account can use (logged as `underlying.probe`,
 *     visible in the owner diagnostics); nothing is assumed.
 */
import { TIMEFRAME_MS, type Timeframe } from '../../shared/domain';
import type { RangeSession, UnderlyingRangeView } from '../../shared/ranges';
import type { DivergenceBasis, MarketStatusResponse, UnderlyingUnavailable, UnderlyingView, UsSession } from '../../shared/underlying';
import { DIVERGENCE_MAX_GAP_MS, divergenceKind, divergencePct, marketLabel, sessionLabel } from '../../shared/underlying';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';
import { ProviderError, RateLimitedError } from '../lib/http';
import { chunk, mapWithConcurrency } from '../lib/util';
import { DATA_BASE, NotEntitledError, TRADING_BASES, type AlpacaAsset, type AlpacaClient, type AlpacaFeed, type CalendarDay, type RawBar, type RawQuote, type RawSnapshot } from './alpaca';
import { BAR_MS, MinuteBarStore, barsRange, sessionSpans, withheldRange } from './bars';
import { allMarketStatus } from './exchanges';
import { listingStartMs, withinListing, type UnderlyingMapping } from './mapping';
import { QUALITY, selectReference, type LastClose, type ReferenceResult } from './reference';
import { NEW_YORK, classifyUsSession, shiftDate, zonedParts, zonedTime, type UsSessionState } from './session';

export const UNDERLYING_TIMING = {
  interestTtlMs: 45_000,
  /** Research capture: just long enough to refresh and build the rows; the object then goes idle again. */
  researchTtlMs: 20_000,
  activeRefreshMs: 20_000,
  overnightRefreshMs: 30_000,
  closedRefreshMs: 30 * 60_000,
  calendarRefreshMs: 6 * 3_600_000,
  calendarRetryMs: 5 * 60_000,
  /** A missing / outdated last close is re-fetched at most this often (SIP needs the close to be ≥ 15 min old). */
  lastCloseRetryMs: 60_000,
  assetCheckMs: 24 * 3_600_000,
  assetChecksPerRefresh: 10,
  splitsRefreshMs: 6 * 3_600_000,
  splitsRetryMs: 15 * 60_000,
  coldStartWaitMs: 2_500,
  /** After a provider failure, no new upstream call for this long (the previous state keeps serving). */
  failureBackoffMs: 30_000,
  /** 1-minute bars (timeframe high / low): the real-time feed is extended this often during a live US session… */
  barsRefreshMs: 60_000,
  /** …the consolidated tape (15 min delayed) this often; nothing is asked while the market is closed. */
  sipBarsRefreshMs: 5 * 60_000,
  /** A symbol without bars is backfilled over this long (the longest timeframe plus slack)… */
  barsBackfillMs: 24 * 3_600_000 + 5 * 60_000,
  /** …this many symbols per backfill call (≤ 1,440 bars each: under the 10,000-bar page) and at most this many pages. */
  barsBackfillSymbols: 8,
  barsPages: 10,
  /** Incremental fetches start this far before the covered edge (a bar served late is picked up next time). */
  barsOverlapMs: 3 * 60_000,
  /** SIP bars may be asked for up to this far in the past only (Basic plan: historical SIP data older than 15 minutes). */
  sipDelayMs: 16 * 60_000,
  /** After a failed bar request (429, 5xx, timeout) no bar request for 30 s, doubling to 60 s; Retry-After (≤ 15 min) overrides. */
  barsBackoffMs: 30_000,
  barsBackoffMaxMs: 60_000,
  barsRetryAfterMaxMs: 15 * 60_000,
  /** A SIP denial (403) is re-checked this often (one call), never on every pass. */
  sipReprobeMs: 3_600_000,
} as const;

export const PROBE_SYMBOLS = ['TTWO', 'NFLX', 'DJT', 'NVDA', 'TSLA', 'SPY', 'QQQ'];

export interface Capabilities {
  probedAt: number | null;
  /** true = 200, false = 403 (not entitled), null = unknown / other error. */
  snapshotsIex: boolean | null;
  quotesIex: boolean | null;
  tradesIex: boolean | null;
  quotesDelayedSip: boolean | null;
  quotesOvernight: boolean | null;
  barsSip: boolean | null;
  barsIex: boolean | null;
  corporateActions: boolean | null;
  clock: boolean | null;
  calendar: boolean | null;
  assets: boolean | null;
  tradingHost: string | null;
  rateLimit: { limit: string | null; remaining: string | null; reset: string | null } | null;
  /** Per-call status codes and small samples as JSON text (never credentials). */
  results: Record<string, { status: number; error: string | null; sample: string | null }>;
}

interface AssetCheck {
  listed: boolean;
  verified: boolean;
  name: string | null;
  exchange: string | null;
  cusip: string | null;
  reason: string | null;
  checkedAt: number;
}

export interface SymbolState {
  symbol: string;
  snapshot: RawSnapshot | null;
  snapshotAt: number;
  /** Consolidated SIP quote, 15 minutes delayed (Basic plan entitlement confirmed by the probe). */
  delayed: RawQuote | null;
  delayedAt: number;
  overnight: RawQuote | null;
  overnightAt: number;
  lastClose: LastClose | null;
  lastCloseCheckedAt: number;
  asset: AssetCheck | null;
  split: { flagged: boolean; detail: string | null; checkedAt: number };
}

/** Durable storage for the last good trading calendar, so a freshly started object classifies the session at once. */
export interface CalendarStore {
  load(): Promise<{ days: CalendarDay[]; at: number } | null | undefined>;
  save(entry: { days: CalendarDay[]; at: number }): Promise<void>;
}

export interface UnderlyingDeps {
  client: AlpacaClient | null;
  log: Logger;
  now: () => number;
  probeSymbols?: string[];
  /** Tests: skip the capability probe. */
  skipProbe?: boolean;
  calendarStore?: CalendarStore;
}

export interface UnderlyingDiagnostics {
  now: number;
  configured: boolean;
  session: { session: UsSession; tradingDate: string; lastCloseDate: string | null; lastCloseAt: number | null; nextChangeAt: number | null; day: CalendarDay | null } | null;
  calendar: { days: number; from: string | null; to: string | null; fetchedAt: number };
  capabilities: Capabilities;
  quality: typeof QUALITY;
  timing: typeof UNDERLYING_TIMING;
  refreshes: number;
  lastRefreshAt: number;
  lastError: { at: number; message: string } | null;
  /** The last failure of the minute-bar refresh (the references are unaffected by it). */
  barsError: { at: number; message: string } | null;
  /** Minute-bar store totals, backoff and SIP entitlement state. */
  bars: BarsSummary;
  interested: string[];
  calls: number;
  symbols: SymbolDiagnostics[];
}

export interface BarsSummary {
  /** Symbols with a bar store, and bars held in all (memory). */
  symbols: number;
  bars: number;
  /** No bar request before this time (0 = none pending) and the consecutive failures behind it. */
  backoffUntil: number;
  failures: number;
  /** SIP minute bars: when last attempted, and when last denied (403); null = never denied. */
  sipCheckedAt: number;
  sipDeniedAt: number | null;
}

export interface SymbolDiagnostics {
  symbol: string;
  mapping: UnderlyingMapping | null;
  session: UsSession | null;
  tradingDate: string | null;
  quote: { t: number; bid: number; ask: number; bidSize: number; askSize: number; tape: string | null; ageSec: number } | null;
  trade: { t: number; price: number; size: number; ageSec: number } | null;
  minuteBar: { t: number; close: number } | null;
  dailyBar: { t: number; close: number } | null;
  prevDailyBar: { t: number; close: number } | null;
  delayedQuote: { t: number; bid: number; ask: number; ageSec: number } | null;
  overnightQuote: { t: number; bid: number; ask: number; ageSec: number } | null;
  lastClose: LastClose | null;
  asset: AssetCheck | null;
  split: SymbolState['split'] | null;
  snapshotAt: number;
  selected: ReferenceResult | null;
  /** 1-minute bar store: bars held, the fetched (covered) range and how far the consolidated tape reaches. */
  bars: { count: number; coveredFrom: number | null; coveredTo: number | null; sipTo: number | null } | null;
}

/** One request's window and the US sessions inside it (computed once, shared by every symbol of the request). */
export interface RangeContext {
  tf: Timeframe;
  start: number;
  end: number;
  now: number;
  spans: RangeSession[];
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

/** Alpaca asset-master exchange names → MIC. */
const EXCHANGE_MIC: Record<string, string> = { NASDAQ: 'XNAS', NYSE: 'XNYS', ARCA: 'ARCX', NYSEARCA: 'ARCX', BATS: 'BATS', AMEX: 'XASE' };

const STOP_WORDS = new Set(['inc', 'corp', 'corporation', 'co', 'company', 'ltd', 'limited', 'plc', 'holdings', 'holding', 'group', 'the', 'class', 'common', 'stock', 'shares', 'share', 'etf', 'trust', 'fund', 'lp', 'nv', 'sa', 'ag', 'se', 'and', 'of', 'series', 'new', 'ordinary', 'adr', 'depositary', 'receipts', 'each', 'representing']);
function nameTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 2 && !STOP_WORDS.has(t));
}
/** Issuer short names for well-known funds that do not share a word with the fund's legal name. */
const NAME_ALIASES: Record<string, string[]> = {
  nasdaq: ['qqq', 'nasdaq'],
  sp500: ['s&p 500', 'spdr s&p 500'],
};

/** Loose agreement between the issuer's underlying name and the provider's asset name (optionally with the ticker). */
export function namesAgree(issuerName: string | null, providerName: string | null, ticker: string | null = null): boolean {
  if (!issuerName || !providerName) return true; // nothing to compare: the first-party ticker stands
  const a = nameTokens(issuerName);
  const b = nameTokens(providerName);
  if (a.length === 0 || b.length === 0) return true;
  const lowerProvider = providerName.toLowerCase();
  if (ticker && ticker.length >= 3 && new RegExp(`\\b${ticker.toLowerCase()}\\b`).test(lowerProvider)) return true;
  const aliases = NAME_ALIASES[issuerName.toLowerCase().replace(/[^a-z0-9]+/g, '')];
  if (aliases?.some((alias) => lowerProvider.includes(alias))) return true;
  if (a.some((t) => t.length >= 3 && b.includes(t))) return true;
  // Compact forms of the raw names ("SP500" within "SPDR S&P 500 ETF Trust"; "SpaceX" vs "Space Exploration…").
  const ca = issuerName.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const cb = providerName.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (ca.length >= 4 && (cb.includes(ca) || ca.includes(cb))) return true;
  return ca.slice(0, 4) === cb.slice(0, 4);
}

export class UnderlyingService {
  readonly states = new Map<string, SymbolState>();
  private readonly interest = new Map<string, number>();
  private readonly mappings = new Map<string, UnderlyingMapping>();
  /** Every issuer name seen for a provider symbol (several tokens can map to one underlying). */
  private readonly issuerNames = new Map<string, Set<string | null>>();
  private calendar: CalendarDay[] = [];
  private calendarAt = 0;
  private calendarAttempt = 0;
  private splitsAt = 0;
  private splitsAttempt = 0;
  private refreshAt = 0;
  private refreshSession: UsSession | 'none' = 'none';
  private inflight: Promise<void> | null = null;
  private lastError: { at: number; message: string } | null = null;
  private refreshes = 0;
  /** 1-minute bars per provider symbol (rolling 24 h), for the timeframe high / low. */
  private readonly bars = new Map<string, MinuteBarStore>();
  private barsAt = 0;
  private sipBarsAt = 0;
  private barsError: { at: number; message: string } | null = null;
  private barsBackoffUntil = 0;
  private barsFailures = 0;
  private sipCheckedAt = 0;
  private sipDeniedAt: number | null = null;
  capabilities: Capabilities = {
    probedAt: null,
    snapshotsIex: null,
    quotesIex: null,
    tradesIex: null,
    quotesDelayedSip: null,
    quotesOvernight: null,
    barsSip: null,
    barsIex: null,
    corporateActions: null,
    clock: null,
    calendar: null,
    assets: null,
    tradingHost: null,
    rateLimit: null,
    results: {},
  };

  constructor(private readonly deps: UnderlyingDeps) {}

  get configured(): boolean {
    return this.deps.client !== null;
  }

  /**
   * Startup: reuse the last stored calendar when it still covers today (it spans −10 … +21 days around its fetch), so
   * market status and session labels are right from the first request; the normal refresh replaces it shortly after.
   */
  async restoreCalendar(): Promise<boolean> {
    if (!this.deps.client || !this.deps.calendarStore || this.calendar.length > 0) return false;
    try {
      const entry = await this.deps.calendarStore.load();
      if (!entry || !Array.isArray(entry.days) || entry.days.length === 0) return false;
      const today = zonedParts(this.deps.now(), NEW_YORK).date;
      const first = entry.days[0]!.date;
      const last = entry.days[entry.days.length - 1]!.date;
      if (today < first || today > last) return false;
      this.calendar = entry.days;
      // Treated as due for refresh immediately, but usable now.
      this.calendarAt = 0;
      return true;
    } catch (err) {
      this.deps.log.warn('underlying.calendar_restore_failed', { error: errorMessage(err) });
      return false;
    }
  }

  hasInterest(now = this.deps.now()): boolean {
    for (const until of this.interest.values()) if (until > now) return true;
    return false;
  }

  /** Current US session from the cached calendar (null until the calendar is known). */
  session(now = this.deps.now()): UsSessionState | null {
    return classifyUsSession(now, this.calendar);
  }

  /** Register interest; on a cold start wait briefly so the first page is not blank. */
  async request(mappings: readonly UnderlyingMapping[], opts: { wait?: boolean; ttlMs?: number } = {}): Promise<void> {
    if (!this.deps.client) return;
    const now = this.deps.now();
    const until = now + (opts.ttlMs ?? UNDERLYING_TIMING.interestTtlMs);
    let cold = false;
    let priced = 0;
    for (const m of mappings) {
      if (!m.priced || !m.providerSymbol) continue;
      priced++;
      this.mappings.set(m.providerSymbol, m);
      const names = this.issuerNames.get(m.providerSymbol) ?? new Set<string | null>();
      names.add(m.name);
      this.issuerNames.set(m.providerSymbol, names);
      this.interest.set(m.providerSymbol, Math.max(until, this.interest.get(m.providerSymbol) ?? 0));
      if (!this.states.get(m.providerSymbol)?.snapshot) cold = true;
    }
    if (priced > 0 && (cold || this.calendar.length === 0 || this.due(now))) {
      const p = this.refresh();
      if (opts.wait) await withTimeout(p, UNDERLYING_TIMING.coldStartWaitMs);
    }
  }

  /** Await a refresh regardless of the session cadence (values fetched within the last 5 s are kept). */
  async refreshNow(): Promise<void> {
    await this.refresh(true);
  }

  /** Background pass; returns ms until the next pass, or null when idle. */
  async tick(): Promise<number | null> {
    const now = this.deps.now();
    for (const [s, until] of this.interest) if (until <= now) this.interest.delete(s);
    if (!this.deps.client || this.interest.size === 0) return null;
    if (this.due(now)) await this.refresh();
    return 5_000;
  }

  private cadence(session: UsSession | null): number {
    if (session === 'core' || session === 'pre_market' || session === 'after_hours') return UNDERLYING_TIMING.activeRefreshMs;
    if (session === 'overnight') return UNDERLYING_TIMING.overnightRefreshMs;
    return UNDERLYING_TIMING.closedRefreshMs;
  }

  private due(now: number): boolean {
    if (this.lastError && now - this.lastError.at < UNDERLYING_TIMING.failureBackoffMs) return false;
    const sess = this.session(now);
    const session = sess?.session ?? null;
    if (session !== this.refreshSession) return true; // a session change refreshes at once (new close, new labels)
    if (now - this.refreshAt >= this.cadence(session)) return true;
    // A close that has not been fetched yet (or belongs to an older session).
    if (sess?.lastCloseDate) {
      for (const s of this.interest.keys()) {
        const st = this.states.get(s);
        if ((!st?.lastClose || st.lastClose.date !== sess.lastCloseDate) && now - (st?.lastCloseCheckedAt ?? 0) >= UNDERLYING_TIMING.lastCloseRetryMs) return true;
      }
    }
    for (const s of this.interest.keys()) if (!this.states.get(s)?.snapshot) return true;
    return false;
  }

  private state(symbol: string): SymbolState {
    let st = this.states.get(symbol);
    if (!st) {
      st = { symbol, snapshot: null, snapshotAt: 0, delayed: null, delayedAt: 0, overnight: null, overnightAt: 0, lastClose: null, lastCloseCheckedAt: 0, asset: null, split: { flagged: false, detail: null, checkedAt: 0 } };
      this.states.set(symbol, st);
    }
    return st;
  }

  private refresh(force = false): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = this.doRefresh(force)
      .catch((err: unknown) => {
        this.lastError = { at: this.deps.now(), message: errorMessage(err) };
        this.deps.log.warn('underlying.refresh_failed', { error: errorMessage(err) });
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  private async doRefresh(force: boolean): Promise<void> {
    const client = this.deps.client;
    if (!client) return;
    const now = this.deps.now();
    // The calendar (one cheap call) comes before the capability probe, so the first market status is never left waiting on it.
    await this.ensureCalendar(now);
    if (this.capabilities.probedAt === null && !this.deps.skipProbe) await this.probe();
    const sess = this.session(now);
    const session = sess?.session ?? null;
    const symbols = [...this.interest.keys()].filter((s) => this.interest.get(s)! > now);
    if (symbols.length === 0) return;
    const cadenceDue = (force && now - this.refreshAt >= 5_000) || session !== this.refreshSession || now - this.refreshAt >= this.cadence(session) || symbols.some((s) => !this.states.get(s)?.snapshot);
    if (cadenceDue) {
      const at = this.deps.now();
      const snaps = await client.snapshots(symbols, 'iex');
      for (const s of symbols) {
        const st = this.state(s);
        const snap = snaps.get(s);
        if (snap) {
          // Daily bars dated before the current instrument listed under a reused ticker are a predecessor's: never a previous close here.
          const own = (b: typeof snap.dailyBar) => (b && withinListing(s, zonedParts(b.t, NEW_YORK).date) ? b : null);
          st.snapshot = { ...snap, dailyBar: own(snap.dailyBar), prevDailyBar: own(snap.prevDailyBar) };
          st.snapshotAt = at;
        }
      }
      const liveSession = session === 'core' || session === 'pre_market' || session === 'after_hours';
      if (liveSession && this.capabilities.quotesDelayedSip !== false) {
        try {
          const quotes = await client.latestQuotes(symbols, 'delayed_sip');
          for (const s of symbols) {
            const q = quotes.get(s);
            if (q) {
              const st = this.state(s);
              st.delayed = q;
              st.delayedAt = at;
            }
          }
        } catch (err) {
          if (err instanceof NotEntitledError) this.capabilities.quotesDelayedSip = false;
          else this.deps.log.warn('underlying.delayed_sip_failed', { error: errorMessage(err) });
        }
      }
      if (session === 'overnight' && this.capabilities.quotesOvernight !== false) {
        try {
          const quotes = await client.latestQuotes(symbols, 'overnight');
          for (const s of symbols) {
            const q = quotes.get(s);
            if (q) {
              const st = this.state(s);
              st.overnight = q;
              st.overnightAt = at;
            }
          }
        } catch (err) {
          if (err instanceof NotEntitledError) this.capabilities.quotesOvernight = false;
          else throw err;
        }
      }
      this.refreshAt = at;
      this.refreshSession = session ?? 'none';
      this.refreshes++;
      this.lastError = null;
    }
    if (sess?.lastCloseDate) await this.refreshLastCloses(symbols, sess, now);
    // Minute bars (timeframe high / low): a failure here never takes the references down with it, and backs off
    // (30 s doubling to 60 s, or the provider's Retry-After) before any bar request — the cold backfill included.
    if (now >= this.barsBackoffUntil) {
      try {
        // The failure count resets only after a request actually succeeded (a pass that sends nothing proves nothing).
        if (await this.refreshBars(symbols, session, now)) {
          this.barsError = null;
          this.barsFailures = 0;
        }
      } catch (err) {
        const t = this.deps.now();
        this.barsFailures++;
        const retryAfter = err instanceof RateLimitedError ? Math.min(err.retryAfterMs, UNDERLYING_TIMING.barsRetryAfterMaxMs) : 0;
        const backoff = Math.min(UNDERLYING_TIMING.barsBackoffMaxMs, UNDERLYING_TIMING.barsBackoffMs * 2 ** (this.barsFailures - 1));
        this.barsBackoffUntil = t + Math.max(backoff, retryAfter);
        this.barsError = { at: t, message: errorMessage(err) };
        this.deps.log.warn('underlying.bars_failed', { error: errorMessage(err), failures: this.barsFailures, backoffMs: this.barsBackoffUntil - t });
      }
    }
    await this.refreshSplits(symbols, now);
    await this.checkAssets(symbols, now);
  }

  private barStore(symbol: string): MinuteBarStore {
    let st = this.bars.get(symbol);
    if (!st) {
      st = new MinuteBarStore();
      this.bars.set(symbol, st);
    }
    return st;
  }

  /** The instant before which bars under a reused ticker belong to the predecessor (null = never reused). */
  private listedFrom(symbol: string): number | null {
    return listingStartMs(symbol, (date) => zonedTime(date, '00:00', NEW_YORK));
  }

  /**
   * 1-minute bars for the timeframe high / low (returns whether a request was made and succeeded). A symbol without
   * bars is backfilled over the last 24 h at once (the
   * real-time IEX feed; the consolidated tape too, up to 16 minutes ago, where the account is entitled). During a
   * live US session the real-time feed is then extended once a minute in one batched call for every symbol, and
   * the consolidated tape every five minutes; while the market is closed or overnight nothing moves, so nothing is
   * asked. Coverage is recorded as the fetched range, so a minute without a trade (no bar) still counts as covered.
   */
  private async refreshBars(symbols: string[], session: UsSession | null, now: number): Promise<boolean> {
    const client = this.deps.client;
    // IEX bars denied (never on the Basic plan, which includes them): nothing to fetch, no request repeated.
    if (!client || symbols.length === 0 || this.capabilities.barsIex === false) return false;
    const live = session === 'core' || session === 'pre_market' || session === 'after_hours';
    const edge = Math.floor(now / BAR_MS) * BAR_MS;
    const sipEnd = now - UNDERLYING_TIMING.sipDelayMs;
    const cold = symbols.filter((s) => !this.bars.get(s)?.covered);
    // A backfill reaches the live edge: the once-a-minute extension starts counting from it.
    if (cold.length > 0) this.barsAt = now;
    for (const part of chunk(cold, UNDERLYING_TIMING.barsBackfillSymbols)) {
      const start = now - UNDERLYING_TIMING.barsBackfillMs;
      let iex: Map<string, RawBar[]>;
      try {
        iex = await client.bars(part, 'iex', '1Min', start, now, UNDERLYING_TIMING.barsPages, part.length);
      } catch (err) {
        if (err instanceof NotEntitledError) this.capabilities.barsIex = false;
        throw err;
      }
      this.capabilities.barsIex = true;
      for (const s of part) {
        const st = this.barStore(s);
        st.add(iex.get(s) ?? [], 'iex', this.listedFrom(s));
        st.extendCoverage(start, edge);
      }
      if (this.sipAllowed(now) && sipEnd > start) {
        await this.sipBars(part, start, sipEnd, now, part.length);
        this.sipBarsAt = now;
      }
    }
    const warm = symbols.filter((s) => !cold.includes(s) && this.bars.get(s)?.covered);
    if (!live || warm.length === 0 || now - this.barsAt < UNDERLYING_TIMING.barsRefreshMs) return cold.length > 0;
    this.barsAt = now;
    const from = Math.min(...warm.map((s) => this.bars.get(s)!.covered!.to)) - UNDERLYING_TIMING.barsOverlapMs;
    const iex = await client.bars(warm, 'iex', '1Min', from, now, 3);
    for (const s of warm) {
      const st = this.bars.get(s)!;
      st.add(iex.get(s) ?? [], 'iex', this.listedFrom(s));
      st.extendCoverage(from, edge);
      st.prune(now);
    }
    if (this.sipAllowed(now) && now - this.sipBarsAt >= UNDERLYING_TIMING.sipBarsRefreshMs) {
      this.sipBarsAt = now;
      // From where the tape was last fetched; a symbol never fetched on it (or after a denial) from the start of its
      // held range, in backfill-sized calls — a denial answers on the first one, an entitlement fills the whole range.
      const reprobe = this.capabilities.barsSip === false;
      const sipFrom = Math.min(...warm.map((s) => this.bars.get(s)!.sipTo ?? this.bars.get(s)!.covered!.from)) - UNDERLYING_TIMING.barsOverlapMs;
      if (sipEnd > sipFrom) await this.sipBars(warm, sipFrom, sipEnd, now, reprobe ? UNDERLYING_TIMING.barsBackfillSymbols : undefined);
    }
    return true;
  }

  /** SIP minute bars are asked for while entitled, and — after a denial — once an hour to see whether that changed. */
  private sipAllowed(now: number): boolean {
    return this.capabilities.barsSip !== false || now - this.sipCheckedAt >= UNDERLYING_TIMING.sipReprobeMs;
  }

  /**
   * Consolidated (SIP) minute bars for [start, end] (end ≥ 16 min ago): entitlement is learnt from the answer, never
   * assumed; a 403 switches SIP off (re-checked hourly); any other failure backs the bar refresh off like an IEX one.
   */
  private async sipBars(symbols: string[], start: number, end: number, now: number, perCall?: number): Promise<void> {
    this.sipCheckedAt = now;
    try {
      const sip = await this.deps.client!.bars(symbols, 'sip', '1Min', start, end, UNDERLYING_TIMING.barsPages, perCall);
      for (const s of symbols) {
        const st = this.barStore(s);
        st.add(sip.get(s) ?? [], 'sip', this.listedFrom(s));
        st.sipTo = end;
      }
      this.capabilities.barsSip = true;
      this.sipDeniedAt = null;
    } catch (err) {
      if (!(err instanceof NotEntitledError)) throw err;
      this.capabilities.barsSip = false;
      this.sipDeniedAt = now;
    }
  }

  /** Minute-bar store totals, backoff and SIP state (diagnostics; no storage involved). */
  barsSummary(): BarsSummary {
    let bars = 0;
    for (const st of this.bars.values()) bars += st.bars.size;
    return { symbols: this.bars.size, bars, backoffUntil: this.barsBackoffUntil, failures: this.barsFailures, sipCheckedAt: this.sipCheckedAt, sipDeniedAt: this.sipDeniedAt };
  }

  /** The window of one request (rolling, ending now) and the US sessions inside it, from the cached calendar. */
  rangeContext(tf: Timeframe, now = this.deps.now()): RangeContext {
    const start = now - TIMEFRAME_MS[tf];
    return { tf, start, end: now, now, spans: sessionSpans(this.calendar, start, now) };
  }

  /**
   * The underlying's high / low over the window's trading sessions for one mapped asset: null when nothing listed is
   * priced; withheld with its reason when the symbol is not verified (as the reference is), the calendar is unknown
   * or the bars are not loaded; otherwise the bar figures with their coverage and freshness.
   */
  range(m: UnderlyingMapping, ctx: RangeContext): UnderlyingRangeView | null {
    if (!m.priced || !m.providerSymbol) return null;
    if (!this.deps.client) return withheldRange(ctx.start, ctx.end, ctx.spans, 'not_configured');
    if (this.calendar.length === 0) return withheldRange(ctx.start, ctx.end, ctx.spans, 'no_calendar');
    const st = this.states.get(m.providerSymbol);
    if (st?.asset && !st.asset.listed) return withheldRange(ctx.start, ctx.end, ctx.spans, 'not_listed');
    if (st?.asset && !st.asset.verified) return withheldRange(ctx.start, ctx.end, ctx.spans, 'symbol_unverified');
    const bars = this.bars.get(m.providerSymbol) ?? null;
    // Never registered here (no live Meteora pool keeps it in the universe): nothing will load, so say so.
    if (!bars && !this.interest.has(m.providerSymbol)) return withheldRange(ctx.start, ctx.end, ctx.spans, 'not_tracked');
    return barsRange(bars, ctx.start, ctx.end, ctx.spans);
  }

  private async ensureCalendar(now: number): Promise<void> {
    const client = this.deps.client!;
    const fresh = this.calendar.length > 0 && now - this.calendarAt < UNDERLYING_TIMING.calendarRefreshMs;
    if (fresh || now - this.calendarAttempt < UNDERLYING_TIMING.calendarRetryMs) return;
    this.calendarAttempt = now;
    const today = zonedParts(now, NEW_YORK).date;
    try {
      const days = await client.calendar(shiftDate(today, -10), shiftDate(today, 21));
      if (days.length > 0) {
        this.calendar = days;
        this.calendarAt = now;
        this.capabilities.calendar = true;
        this.capabilities.tradingHost = client.tradingHost;
        await this.deps.calendarStore?.save({ days, at: now }).catch((err: unknown) => this.deps.log.warn('underlying.calendar_save_failed', { error: errorMessage(err) }));
      }
    } catch (err) {
      this.deps.log.warn('underlying.calendar_failed', { error: errorMessage(err) });
      if (this.calendar.length === 0) throw err;
    }
  }

  /** The most recent close per symbol: SIP daily bars (ended ≥ 15 min ago) when entitled, else the IEX daily bar. */
  private async refreshLastCloses(symbols: string[], sess: UsSessionState, now: number): Promise<void> {
    const client = this.deps.client!;
    const want = symbols.filter((s) => {
      const st = this.state(s);
      return (!st.lastClose || st.lastClose.date !== sess.lastCloseDate) && now - st.lastCloseCheckedAt >= UNDERLYING_TIMING.lastCloseRetryMs;
    });
    if (want.length === 0) return;
    for (const s of want) this.state(s).lastCloseCheckedAt = now;
    const closeAtFor = (date: string): number => {
      const day = this.calendar.find((d) => d.date === date);
      return zonedTime(date, day?.close ?? '16:00', NEW_YORK);
    };
    const endMs = now - 16 * 60_000;
    const startMs = zonedTime(shiftDate(sess.lastCloseDate!, -10), '00:00', NEW_YORK);
    const feeds: AlpacaFeed[] = this.capabilities.barsSip === false ? ['iex'] : ['sip', 'iex'];
    const got = new Set<string>();
    for (const feed of feeds) {
      try {
        const bars = await client.dailyBars(want.filter((s) => !got.has(s)), feed, startMs, endMs);
        for (const [symbol, list] of bars) {
          // Bars dated before the current instrument's first trading day belong to a previous holder of the ticker.
          const usable = list.filter((b) => {
            const date = zonedParts(b.t, NEW_YORK).date;
            return date <= sess.lastCloseDate! && withinListing(symbol, date) && Number.isFinite(b.c) && b.c > 0;
          });
          const last = usable[usable.length - 1];
          if (!last) continue;
          const date = zonedParts(last.t, NEW_YORK).date;
          this.state(symbol).lastClose = { price: last.c, date, closeAt: closeAtFor(date), feed: feed === 'sip' ? 'sip_daily' : 'iex_daily' };
          got.add(symbol);
        }
        if (feed === 'sip') this.capabilities.barsSip = true;
        else this.capabilities.barsIex = true;
      } catch (err) {
        if (err instanceof NotEntitledError && feed === 'sip') {
          this.capabilities.barsSip = false;
          continue;
        }
        this.deps.log.warn('underlying.last_close_failed', { feed, error: errorMessage(err) });
        break;
      }
      if (got.size === want.length) break;
    }
    // Fallback: the snapshot's own daily bars (IEX) when the bars endpoint gave nothing for a symbol.
    for (const s of want) {
      if (got.has(s)) continue;
      const st = this.state(s);
      const candidates = [st.snapshot?.dailyBar, st.snapshot?.prevDailyBar].filter((b): b is NonNullable<typeof b> => !!b && b.c > 0);
      const match = candidates.find((b) => zonedParts(b.t, NEW_YORK).date === sess.lastCloseDate && withinListing(s, sess.lastCloseDate));
      if (match) st.lastClose = { price: match.c, date: sess.lastCloseDate!, closeAt: closeAtFor(sess.lastCloseDate!), feed: 'iex_daily' };
    }
  }

  private async refreshSplits(symbols: string[], now: number): Promise<void> {
    if (this.capabilities.corporateActions === false) return;
    if (now - this.splitsAt < UNDERLYING_TIMING.splitsRefreshMs || now - this.splitsAttempt < UNDERLYING_TIMING.splitsRetryMs) return;
    const all = [...this.states.keys()].filter((s) => this.interest.has(s) || symbols.includes(s));
    if (all.length === 0) return;
    this.splitsAttempt = now;
    const today = zonedParts(now, NEW_YORK).date;
    try {
      const splits = await this.deps.client!.splits(all, shiftDate(today, -5), shiftDate(today, 5));
      const flagged = new Map<string, string>();
      for (const sp of splits) {
        const ex = sp.exDate ?? sp.processDate;
        if (!withinListing(sp.symbol, ex)) continue; // a predecessor's corporate action under a reused ticker
        // In effect from two days before the ex-date (issuer / token repricing may lead) until two days after.
        if (ex && ex >= shiftDate(today, -2) && ex <= shiftDate(today, 2)) flagged.set(sp.symbol, `${sp.kind} ${sp.oldRate ?? '?'}:${sp.newRate ?? '?'} ex ${ex}`);
      }
      for (const s of all) this.state(s).split = { flagged: flagged.has(s), detail: flagged.get(s) ?? null, checkedAt: now };
      this.splitsAt = now;
      this.capabilities.corporateActions = true;
    } catch (err) {
      if (err instanceof NotEntitledError) this.capabilities.corporateActions = false;
      else this.deps.log.warn('underlying.splits_failed', { error: errorMessage(err) });
    }
  }

  /** Symbol verification against the provider's asset master, a few per pass, once a day per symbol. */
  private async checkAssets(symbols: string[], now: number): Promise<void> {
    if (this.capabilities.assets === false) return;
    const due = symbols.filter((s) => now - (this.state(s).asset?.checkedAt ?? 0) >= UNDERLYING_TIMING.assetCheckMs).slice(0, UNDERLYING_TIMING.assetChecksPerRefresh);
    if (due.length === 0) return;
    await mapWithConcurrency(due, 2, async (s) => {
      try {
        const a = await this.deps.client!.asset(s);
        this.state(s).asset = this.verifyAsset(s, a, now);
        this.capabilities.assets = true;
      } catch (err) {
        if (err instanceof NotEntitledError) this.capabilities.assets = false;
        else this.deps.log.warn('underlying.asset_check_failed', { symbol: s, error: errorMessage(err) });
      }
    });
  }

  private verifyAsset(symbol: string, a: AlpacaAsset | null, now: number): AssetCheck {
    const m = this.mappings.get(symbol);
    if (!a) return { listed: false, verified: false, name: null, exchange: null, cusip: null, reason: 'unknown to the provider', checkedAt: now };
    const listed = a.status === 'active' && a.assetClass === 'us_equity';
    if (!listed) return { listed: false, verified: false, name: a.name, exchange: a.exchange, cusip: a.cusip, reason: `status ${a.status || '?'}, class ${a.assetClass || '?'}`, checkedAt: now };
    if (m?.cusip && a.cusip) {
      const ok = m.cusip === a.cusip;
      return { listed: true, verified: ok, name: a.name, exchange: a.exchange, cusip: a.cusip, reason: ok ? 'CUSIP match' : `CUSIP mismatch (issuer ${m.cusip}, provider ${a.cusip})`, checkedAt: now };
    }
    // Several tokens (xStocks, Backpack, Ondo) can share one underlying: the symbol is verified when any issuer name agrees.
    const names = [...(this.issuerNames.get(symbol) ?? new Set([m?.name ?? null]))];
    const ok = names.some((n) => namesAgree(n, a.name, symbol));
    const named = names.filter((n): n is string => n !== null);
    return { listed: true, verified: ok, name: a.name, exchange: a.exchange, cusip: a.cusip, reason: ok ? (named.length > 0 ? 'name agrees' : 'issuer ticker (no name to compare)') : `name mismatch (issuer "${named.join(' / ')}", provider "${a.name}")`, checkedAt: now };
  }

  /** Reference selection for one symbol at `now` (null when the symbol is unknown here). */
  select(symbol: string, now = this.deps.now()): { result: ReferenceResult; session: UsSessionState } | null {
    const sess = this.session(now);
    const st = this.states.get(symbol);
    if (!sess || !st) return null;
    const result = selectReference({ now, session: sess.session, tradingDate: sess.tradingDate, snapshot: st.snapshot, delayedQuote: st.delayed, overnightQuote: st.overnight, lastClose: st.lastClose, corporateAction: st.split.flagged });
    return { result, session: sess };
  }

  /**
   * The public view for one asset: mapping + current state + the token price. A premium / discount is shown only
   * when it describes one moment: the token price must be current (`freshUntil`), and a live reference must have been
   * observed within DIVERGENCE_MAX_GAP_MS of it. A 15-minute-delayed SIP reference is compared as "delayed" (no risk
   * grade); a closed market's last close as "last close" (weekends and holidays included).
   */
  view(m: UnderlyingMapping, token: { price: number | null; at: number | null; freshUntil?: number } | null, now = this.deps.now()): UnderlyingView {
    const base: UnderlyingView = {
      symbol: m.symbol,
      name: m.name,
      type: m.type,
      market: m.priced ? m.market : null,
      marketLabel: m.priced ? marketLabel(m.market) : null,
      currency: m.priced ? 'USD' : null,
      session: null,
      sessionLabel: null,
      sessionDate: null,
      reference: null,
      divergence: null,
      unavailable: null,
      provenance: m.provenance,
    };
    const unavailable = (reason: UnderlyingUnavailable): UnderlyingView => ({ ...base, unavailable: reason });
    if (!m.priced || !m.providerSymbol) return unavailable(m.reason ?? 'unsupported');
    if (!this.deps.client) return unavailable('not_configured');
    const sess = this.session(now);
    if (!sess) return unavailable('provider_unavailable');
    const st = this.states.get(m.providerSymbol);
    // Issuers that only state "US" get the venue from the provider's asset master (NASDAQ / NYSE / ARCA).
    const market = m.market === 'US' && st?.asset?.exchange ? (EXCHANGE_MIC[st.asset.exchange.toUpperCase()] ?? m.market) : m.market;
    const withSession = { ...base, market, marketLabel: marketLabel(market), session: sess.session, sessionLabel: sessionLabel(sess.session, market), sessionDate: sess.tradingDate };
    if (!st || !st.snapshot) return { ...withSession, unavailable: this.lastError && now - this.lastError.at < 5 * 60_000 ? 'provider_unavailable' : 'no_data' };
    if (st.asset && !st.asset.listed) return { ...withSession, unavailable: 'not_listed' };
    if (st.asset && !st.asset.verified) return { ...withSession, unavailable: 'symbol_unverified' };
    const r = selectReference({ now, session: sess.session, tradingDate: sess.tradingDate, snapshot: st.snapshot, delayedQuote: st.delayed, overnightQuote: st.overnight, lastClose: st.lastClose, corporateAction: st.split.flagged });
    if (!r.reference) return { ...withSession, unavailable: r.unavailable ?? 'no_data' };
    const view: UnderlyingView = { ...withSession, reference: r.reference };
    if (!r.comparable) return { ...view, unavailable: r.unavailable ?? 'invalid_quote' };
    const price = token?.price ?? null;
    const at = token?.at ?? null;
    const pct = price !== null && at !== null ? divergencePct(price, r.reference.price) : null;
    if (pct === null) return { ...view, unavailable: 'no_token_price' };
    if (token?.freshUntil !== undefined && token.freshUntil < now) return { ...view, unavailable: 'stale_token_price' };
    const basis: DivergenceBasis = r.reference.isClose ? 'close' : r.reference.kind === 'delayed_sip_quote' ? 'delayed' : 'live';
    if (basis === 'live' && Math.abs(at! - r.reference.at) > DIVERGENCE_MAX_GAP_MS) return { ...view, unavailable: 'unaligned_times' };
    const comparison = basis === 'close' ? 'TOKEN / LAST CLOSE' : basis === 'delayed' ? 'TOKEN / DELAYED UNDERLYING' : 'TOKEN / UNDERLYING';
    return { ...view, divergence: { pct, kind: divergenceKind(pct), comparison, basis, tokenPrice: price!, tokenAt: at!, referenceAt: r.reference.at } };
  }

  marketStatus(now = this.deps.now()): MarketStatusResponse {
    const us = this.session(now);
    return {
      generatedAt: now,
      markets: allMarketStatus(us, now),
      us: us ? { session: us.session, label: sessionLabel(us.session, null), date: us.tradingDate, source: 'alpaca' } : null,
    };
  }

  /** Owner diagnostics: raw (sanitised) components, the selection trace and provider health. */
  diagnostics(symbols: string[], now = this.deps.now()): UnderlyingDiagnostics {
    const sess = this.session(now);
    const age = (t: number) => Math.round((now - t) / 1000);
    const list = symbols.length > 0 ? symbols : [...this.states.keys()];
    const perSymbol: SymbolDiagnostics[] = list.map((symbol) => {
      const st = this.states.get(symbol);
      const sel = this.select(symbol, now);
      return {
        symbol,
        mapping: this.mappings.get(symbol) ?? null,
        session: sess?.session ?? null,
        tradingDate: sess?.tradingDate ?? null,
        quote: st?.snapshot?.latestQuote ? { t: st.snapshot.latestQuote.t, bid: st.snapshot.latestQuote.bp, ask: st.snapshot.latestQuote.ap, bidSize: st.snapshot.latestQuote.bs, askSize: st.snapshot.latestQuote.as, tape: st.snapshot.latestQuote.z, ageSec: age(st.snapshot.latestQuote.t) } : null,
        trade: st?.snapshot?.latestTrade ? { t: st.snapshot.latestTrade.t, price: st.snapshot.latestTrade.p, size: st.snapshot.latestTrade.s, ageSec: age(st.snapshot.latestTrade.t) } : null,
        minuteBar: st?.snapshot?.minuteBar ? { t: st.snapshot.minuteBar.t, close: st.snapshot.minuteBar.c } : null,
        dailyBar: st?.snapshot?.dailyBar ? { t: st.snapshot.dailyBar.t, close: st.snapshot.dailyBar.c } : null,
        prevDailyBar: st?.snapshot?.prevDailyBar ? { t: st.snapshot.prevDailyBar.t, close: st.snapshot.prevDailyBar.c } : null,
        delayedQuote: st?.delayed ? { t: st.delayed.t, bid: st.delayed.bp, ask: st.delayed.ap, ageSec: age(st.delayed.t) } : null,
        overnightQuote: st?.overnight ? { t: st.overnight.t, bid: st.overnight.bp, ask: st.overnight.ap, ageSec: age(st.overnight.t) } : null,
        lastClose: st?.lastClose ?? null,
        asset: st?.asset ?? null,
        split: st?.split ?? null,
        snapshotAt: st?.snapshotAt ?? 0,
        selected: sel?.result ?? null,
        bars: (() => {
          const b = this.bars.get(symbol);
          return b ? { count: b.bars.size, coveredFrom: b.covered?.from ?? null, coveredTo: b.covered?.to ?? null, sipTo: b.sipTo } : null;
        })(),
      };
    });
    return {
      now,
      configured: this.configured,
      session: sess ? { session: sess.session, tradingDate: sess.tradingDate, lastCloseDate: sess.lastCloseDate, lastCloseAt: sess.lastCloseAt, nextChangeAt: sess.nextChangeAt, day: sess.day } : null,
      calendar: { days: this.calendar.length, from: this.calendar[0]?.date ?? null, to: this.calendar[this.calendar.length - 1]?.date ?? null, fetchedAt: this.calendarAt },
      capabilities: this.capabilities,
      quality: QUALITY,
      timing: UNDERLYING_TIMING,
      refreshes: this.refreshes,
      lastRefreshAt: this.refreshAt,
      lastError: this.lastError,
      barsError: this.barsError,
      bars: this.barsSummary(),
      interested: [...this.interest.keys()],
      calls: this.deps.client?.calls ?? 0,
      symbols: perSymbol,
    };
  }

  /**
   * Capability probe (once per object lifetime): which endpoints and feeds answer for
   * this account, with sample values for the representative symbols. Status codes and
   * small samples only; credentials never leave the request headers.
   */
  async probe(): Promise<Capabilities> {
    const client = this.deps.client;
    const now = this.deps.now();
    if (!client) return this.capabilities;
    this.capabilities.probedAt = now;
    const symbols = (this.deps.probeSymbols ?? PROBE_SYMBOLS).join(',');
    const endMs = now - 16 * 60_000;
    const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const results: Capabilities['results'] = {};
    const flag = (status: number): boolean | null => (status === 200 ? true : status === 403 ? false : null);
    const json = (v: unknown): string | null => {
      try {
        return v === undefined || v === null ? null : JSON.stringify(v).slice(0, 2_000);
      } catch {
        return null;
      }
    };
    const sample = (body: unknown, pick: (b: Record<string, unknown>) => unknown): string | null => {
      try {
        return body && typeof body === 'object' ? json(pick(body as Record<string, unknown>)) : null;
      } catch {
        return null;
      }
    };
    const first = (o: unknown) => (o && typeof o === 'object' ? (Object.values(o as Record<string, unknown>)[0] ?? null) : null);
    const calls: { key: string; url: string; pick: (b: Record<string, unknown>) => unknown }[] = [
      { key: 'snapshots_iex', url: `${DATA_BASE}/v2/stocks/snapshots?symbols=${symbols}&feed=iex`, pick: (b) => ({ TTWO: b['TTWO'] ?? first(b) }) },
      { key: 'quotes_iex', url: `${DATA_BASE}/v2/stocks/quotes/latest?symbols=${symbols}&feed=iex`, pick: (b) => (b['quotes'] as Record<string, unknown>)?.['TTWO'] ?? first(b['quotes']) },
      { key: 'trades_iex', url: `${DATA_BASE}/v2/stocks/trades/latest?symbols=${symbols}&feed=iex`, pick: (b) => (b['trades'] as Record<string, unknown>)?.['TTWO'] ?? first(b['trades']) },
      { key: 'quotes_delayed_sip', url: `${DATA_BASE}/v2/stocks/quotes/latest?symbols=${symbols}&feed=delayed_sip`, pick: (b) => (b['quotes'] as Record<string, unknown>)?.['TTWO'] ?? b['message'] ?? first(b) },
      { key: 'quotes_overnight', url: `${DATA_BASE}/v2/stocks/quotes/latest?symbols=${symbols}&feed=overnight`, pick: (b) => (b['quotes'] as Record<string, unknown>)?.['TTWO'] ?? b['message'] ?? first(b) },
      { key: 'bars_sip_daily', url: `${DATA_BASE}/v2/stocks/bars?symbols=${symbols}&timeframe=1Day&feed=sip&adjustment=raw&limit=50&start=${iso(now - 7 * 86_400_000)}&end=${iso(endMs)}`, pick: (b) => ({ TTWO: ((b['bars'] as Record<string, unknown[]>)?.['TTWO'] ?? []).slice(-2), message: b['message'] ?? null }) },
      { key: 'bars_iex_daily', url: `${DATA_BASE}/v2/stocks/bars?symbols=${symbols}&timeframe=1Day&feed=iex&adjustment=raw&limit=50&start=${iso(now - 7 * 86_400_000)}&end=${iso(endMs)}`, pick: (b) => ({ TTWO: ((b['bars'] as Record<string, unknown[]>)?.['TTWO'] ?? []).slice(-2), message: b['message'] ?? null }) },
      { key: 'corporate_actions', url: `${DATA_BASE}/v1/corporate-actions?symbols=${symbols}&types=forward_split,reverse_split&start=${shiftDate(zonedParts(now, NEW_YORK).date, -30)}&end=${zonedParts(now, NEW_YORK).date}&limit=100`, pick: (b) => ({ keys: Object.keys((b['corporate_actions'] as object) ?? {}), message: b['message'] ?? null }) },
    ];
    for (const c of calls) {
      const r = await client.probeCall(c.url);
      results[c.key] = { status: r.status, error: r.error, sample: sample(r.body, c.pick) };
      if (r.rateLimit.limit) this.capabilities.rateLimit = r.rateLimit;
    }
    // Trading API: paper first, then live; the first host that accepts the keys serves clock / calendar / assets.
    const today = zonedParts(now, NEW_YORK).date;
    for (const base of TRADING_BASES) {
      const clock = await client.probeCall(`${base}/v2/clock`);
      results[`clock@${new URL(base).host}`] = { status: clock.status, error: clock.error, sample: json(clock.body) };
      if (clock.status === 200) {
        this.capabilities.clock = true;
        this.capabilities.tradingHost = base;
        const cal = await client.probeCall(`${base}/v2/calendar?start=${shiftDate(today, -3)}&end=${shiftDate(today, 7)}`);
        results['calendar'] = { status: cal.status, error: cal.error, sample: json(Array.isArray(cal.body) ? cal.body.slice(0, 3) : cal.body) };
        this.capabilities.calendar = flag(cal.status);
        for (const s of ['TTWO', 'SPCX']) {
          const a = await client.probeCall(`${base}/v2/assets/${s}`);
          results[`asset_${s}`] = { status: a.status, error: a.error, sample: sample(a.body, (b) => ({ symbol: b['symbol'], name: b['name'], exchange: b['exchange'], status: b['status'], tradable: b['tradable'], class: b['class'], cusip: b['cusip'] ?? null })) };
          if (s === 'TTWO') this.capabilities.assets = a.status === 200 ? true : a.status === 404 ? true : flag(a.status);
        }
        break;
      }
      if (clock.status !== 401 && clock.status !== 403) {
        this.capabilities.clock = flag(clock.status);
        break;
      }
      this.capabilities.clock = false;
    }
    const st = (k: string) => (results[k] as { status: number } | undefined)?.status ?? 0;
    this.capabilities.snapshotsIex = flag(st('snapshots_iex'));
    this.capabilities.quotesIex = flag(st('quotes_iex'));
    this.capabilities.tradesIex = flag(st('trades_iex'));
    this.capabilities.quotesDelayedSip = flag(st('quotes_delayed_sip'));
    this.capabilities.quotesOvernight = flag(st('quotes_overnight'));
    this.capabilities.barsSip = flag(st('bars_sip_daily'));
    this.capabilities.barsIex = flag(st('bars_iex_daily'));
    this.capabilities.corporateActions = flag(st('corporate_actions'));
    this.capabilities.results = results;
    this.deps.log.info('underlying.probe', { capabilities: { ...this.capabilities, results: undefined }, results });
    return this.capabilities;
  }
}

/** A provider-side failure (HTTP error / entitlement), as opposed to a bug. */
export function isProviderError(err: unknown): boolean {
  return err instanceof ProviderError || err instanceof NotEntitledError;
}
