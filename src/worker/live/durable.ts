/**
 * LiveMarket Durable Object: one instance holds Solume's market cache in memory and runs the central jobs that keep it
 * current — the ONLY place market data is fetched for readers. Requests (from the API Worker) read the cache and never
 * cause an upstream call. The alarm loop (every ~5 s, kept alive by a cron ping every minute) runs, independent of
 * readers: pool state and the paced Meteora history pass (live/core.ts), the active token-market provider's schedule
 * (live/token-scheduler.ts; its snapshots persisted to D1 every minute and restored after a restart), the underlying
 * references for every mapped asset (underlying/service.ts), and the LP Score rankings.
 *
 * It also hosts the on-chain collector (ONCHAIN_WINDOWS = shadow | on): a
 * free Solana WebSocket stream of Raydium / Orca swap events giving exact
 * 5m/1h/6h volume and fees. While enabled the alarm runs every 10 s even with
 * no viewer (the stream must be continuous for windows to be complete), and
 * the cron pings the object every minute so it restarts after a deploy.
 * Its rolling buckets are checkpointed to this object's own storage (one
 * record per minute), never to D1.
 */
import { DurableObject } from 'cloudflare:workers';
import { WSOL_MINT } from '../../shared/eligibility';
import { loadConfig, type AppConfig } from '../config';
import type { Env } from '../env';
import { createHttpClient, type HttpClient } from '../lib/http';
import { createLogger, errorMessage, type Logger } from '../lib/log';
import { OnchainCollector, type SocketLike } from '../onchain/collector';
import { loadCandidates, resolvePools, restoreRegistry, savedRegistry, selectPools, type PoolCandidate } from '../onchain/registry';
import { heliusConfig, heliusEndpoints, heliusUsage } from '../onchain/helius';
import { RANKING_PREFIX, decodeRankings, encodeRanking, staleRankingKeys } from './lp-rankings';
import { createRpcClient, rpcEndpoints, type CreditUsage, type RpcClient } from '../onchain/rpc';
import type { TrackedPool } from '../onchain/turnover';
import { TOKEN_MARKET_INFO, tokenMarketSources } from '../../shared/domain';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { loadPriceSeries, loadTokenSnapshots, loadTokenUniverse, persistTokenSnapshots } from '../services/token-markets';
import { createTokenScheduler, type TokenScheduler } from './token-scheduler';
import { loadActivityState, saveActivityState } from './activity-storage';
import { byTradingActivity, MarketActivityService, type HeldActivity } from './market-activity';
import { CallBudget, type CallBudgetState } from '../providers/coingecko/budget';
import { CoinGeckoClient } from '../providers/coingecko/client';
import { marketWeight } from '../providers/coingecko/market-pace';
import { UiMultiplierStore } from '../providers/chain/ui-multiplier';
import { mapUnderlying } from '../underlying/mapping';
import type { MarketStatusResponse, UnderlyingView } from '../../shared/underlying';
import { AlpacaClient, type CalendarDay } from '../underlying/alpaca';
import { buildResearchRows, loadResearchAssets, type ResearchAsset, type ResearchTickResult } from '../underlying/capture';
import { bucketOf, storeResearch } from '../underlying/research';
import { UNDERLYING_TIMING, UnderlyingService, type UnderlyingDiagnostics } from '../underlying/service';
import { LIVE_TIMING, createMeteoraGate, createSpacingGate, LiveMarketCore, type LiveRequest, type LiveResponse } from './core';
import { loadLiveUniverse } from './universe';
import { LP_UNIVERSE_FAMILIES } from './core';
import { dexFamily } from '../../shared/eligibility';
import { createJobContext } from '../jobs/runner';
import { persistDiscoveredPools } from '../services/free-pools';
import { DAMM_V2, DLMM } from '../providers/pools/meteora-pools';
import { probeMeteoraOhlcv, type OhlcvProbeResult, type OhlcvTimeframe } from '../providers/pools/meteora-ohlcv';

export const LIVE_OBJECT_NAME = 'global';

const ONCHAIN_TICK_MS = 10_000;
const SOL_PRICE_EVERY_MS = 20_000;
const REGISTRY_EVERY_MS = 10 * 60_000;
/** Storage key of the resolved pool registry (survives restarts and deploys). */
const REGISTRY_KEY = 'oc:registry:v1';
/** Keyed RPC endpoints' credit usage (by endpoint name). */
const USAGE_KEY = 'rpc:usage:v1';
const PRIORITY_CHECK_MS = 15_000;
/** An asset stays in the observed set this long after it was last expanded / visible (no churn while scrolling). */
const INTEREST_GRACE_MS = 10 * 60_000;
/** Recent history recovered for pools added because someone is looking at their asset (1h available at once; ≤ 600 transactions). */
const ON_DEMAND_BACKFILL_MS = 65 * 60_000;
/** LP score universe (all displayable eligible pools) reloaded from D1 this often while in use. */
const UNIVERSE_EVERY_MS = 10 * 60_000;
/** Research capture: the asset list (mapping inputs) is reloaded from D1 this often. */
const RESEARCH_ASSETS_EVERY_MS = 10 * 60_000;
/** Longest one research capture may take (partial rows are still stored). */
const RESEARCH_TIMEOUT_MS = 100_000;
/** Token scheduler: a slice runs until nothing is due (at most this long; the limiter spaces its requests); the alarm starts the next one. */
const TOKEN_SLICE_MS = 5 * 60_000;
/** Token snapshots are written to D1 (state + price series) this often. */
const TOKEN_FLUSH_MS = 60_000;
/** Underlying references are kept current for every mapped asset with markets (re-registered this often). */
const UNDERLYING_INTEREST_MS = 10 * 60_000;
/** Market Activity: a slice works through what is due (a dozen calls at most); the alarm starts the next one. */
const ACTIVITY_SLICE_MS = 20_000;
/** Tokens beyond the listed assets whose pools the collector keeps current under the CoinGecko provider (busiest first). */
const EXTRA_ACTIVITY_ASSETS = 150;
/** Storage key of the day's CoinGecko call counters (a restart can neither reset the daily cap nor refill it). */
const COINGECKO_BUDGET_KEY = 'cg:budget:v1';
const COINGECKO_BUDGET_SAVE_MS = 60_000;
/** The Market Activity collector's state is stored when it changed, at most this often (live/activity-storage.ts). */
const ACTIVITY_STATE_SAVE_MS = 3 * 60_000;
/** One line of central-job diagnostics per minute (no keys, no URLs). */
const CENTRAL_STATS_MS = 60_000;
/** The owner's Meteora OHLCV probe: at most one call per 10 s and 30 per hour (never scheduled). */
const OHLCV_PROBE_SPACING_MS = 10_000;
const OHLCV_PROBES_PER_HOUR = 30;

/** Outbound WebSocket from a Worker: fetch with Upgrade, then accept. */
async function connectWebSocket(url: string): Promise<SocketLike> {
  const resp = await fetch(url.replace(/^ws/, 'http'), { headers: { Upgrade: 'websocket' } });
  const ws = resp.webSocket;
  if (!ws) throw new Error(`WebSocket upgrade refused (HTTP ${resp.status})`);
  ws.accept();
  return ws as unknown as SocketLike;
}

export class LiveMarket extends DurableObject<Env> {
  private readonly core: LiveMarketCore;
  private readonly config: AppConfig;
  private readonly log: Logger;
  private readonly collector: OnchainCollector | null = null;
  private readonly rpc: RpcClient | null = null;
  /** Underlying market intelligence (Alpaca Basic): references, sessions, research capture. */
  private readonly underlying: UnderlyingService;
  /** The one outbound HTTP client of the object (its per-provider request counters feed the diagnostics). */
  private readonly http: HttpClient;
  /** The active token-market provider's central schedule (the only token-market fetcher). */
  private readonly tokenScheduler: TokenScheduler;
  private tokenSlice: Promise<unknown> | null = null;
  /**
   * The CoinGecko pool collector: null unless the key is set and either Market Activity is on or CoinGecko is the
   * token-market provider — then nothing of it exists and no CoinGecko request is made.
   */
  private readonly activity: MarketActivityService | null = null;
  /** Token-2022 UI multipliers of the mints priced by CoinGecko (CoinGecko provider only). */
  private readonly multipliers: UiMultiplierStore | null = null;
  /**
   * The RPC pool the multiplier reads go through when the Helius key is configured (HELIUS_LANE=on): the collector's
   * own pool when it runs, otherwise a pool of that one endpoint — the same pacing, cooldowns and credit budget.
   */
  private readonly multiplierRpc: RpcClient | null = null;
  /** Credits counted when the key's usage was last stored (without the collector it is stored only when it changed). */
  private usageStored = -1;
  private readonly coingeckoBudget: CallBudget | null = null;
  private activitySlice: Promise<unknown> | null = null;
  private lastBudgetSave = 0;
  private lastActivitySave = 0;
  private activityChunks = 0;
  private lastTokenFlush = 0;
  private lastTokenHealth = 0;
  private lastUnderlyingInterest = 0;
  private lastCentralStats = 0;
  private researchAssets: { rows: ResearchAsset[]; at: number } | null = null;
  private lastResearchBucket = 0;
  private researchRunning: Promise<ResearchTickResult> | null = null;
  private lastUsageSave = 0;
  private universeAt = 0;
  private universeAttempt = 0;
  private universeLoading: Promise<void> | null = null;
  private candidates: { onchain: PoolCandidate[]; marketsRank: string[] } | null = null;
  /** Mint → interest kind and when it lapses (sticky for INTEREST_GRACE_MS). */
  private readonly sticky = new Map<string, { kind: 'expanded' | 'visible'; until: number }>();
  private lastSelection: { counts: Record<string, number>; tracked: number; auditRate: number } | null = null;
  private readonly resolved = new Map<string, TrackedPool | null>();
  /** The resolved registry is kept in storage (pool accounts never change): loaded once per object lifetime. */
  private resolvedLoaded = false;
  private lastRegistry = 0;
  private lastRegistryAttempt = 0;
  private lastPriorityCheck = 0;
  private lastSolPrice = 0;
  private lastRpcStats = 0;
  /** Previous cumulative counters, for the per-minute deltas in onchain.rpc_stats. */
  private prevRpc: { rpc: Record<string, number>; collector: Record<string, number> } | null = null;
  private priorityKey = '';
  /** LP Score rankings restored from storage at start (diagnostics). */
  private rankingsRestored = 0;
  /** Times of the owner's OHLCV probe calls in the last hour (rate limit). */
  private ohlcvProbes: number[] = [];
  /** Object lifetime and alarm-loop health, for diagnostics. */
  private readonly loop = { startedAt: Date.now(), alarms: 0, lastAlarmAt: 0, lastAlarmMs: 0, maxAlarmMs: 0, coreMs: 0, onchainMs: 0, lastError: null as string | null, minuteMaxAlarmMs: 0, minuteMaxOnchainMs: 0, minuteAlarms: 0, minuteRequests: 0 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.config = loadConfig(env);
    this.log = createLogger(this.config.logLevel, { app: 'solume', component: 'live' });
    const http = createHttpClient(this.log);
    this.http = http;
    const now = Date.now;
    const helius = heliusEndpoints(heliusConfig(env as unknown as Record<string, unknown>));
    if (this.config.onchainWindows !== 'off') {
      // The Helius key (HELIUS_LANE=on) first, with its own pace and credit budget; the keyless endpoints as fallback.
      const endpoints = [...helius, ...rpcEndpoints(env)];
      this.rpc = createRpcClient(http, endpoints, this.log, now);
      this.collector = new OnchainCollector({
        now,
        log: this.log,
        rpc: this.rpc,
        connect: connectWebSocket,
        wsUrls: endpoints.map((e) => e.ws).filter((u): u is string => !!u),
        storage: ctx.storage,
      });
      const collector = this.collector;
      const rpc = this.rpc;
      void ctx.blockConcurrencyWhile(async () => {
        await collector.restore();
        // Credit usage (and the key's bucket) survives restarts, so a deploy can neither reset a guard nor refill a burst.
        rpc.restoreUsage?.(heliusUsage(await ctx.storage.get<Record<string, CreditUsage>>(USAGE_KEY)));
      });
    }
    const collector = this.collector;
    this.core = new LiveMarketCore({
      http,
      log: this.log,
      now,
      // Meteora's shared gate: the history pass (one call per pool per 5-minute bucket) and the listing pass together
      // ≤ 1 / 150 ms ≈ 6.7 per second (the Data API allows 30), backing off on 429 / 5xx.
      historyGate: createMeteoraGate(LIVE_TIMING.historySpacingMs, LIVE_TIMING.historyMaxSpacingMs, now),
      // Authoritative only when switched on; in shadow mode values are collected and compared, not shown.
      ...(collector && this.config.onchainWindows === 'on' ? { windows: (address: string, t: number) => collector.windows(address, t), windowTracked: (address: string) => collector.tracks(address) } : {}),
      // The last complete LP Score ranking per DEX and timeframe survives restarts (served at once after a deploy).
      saveRanking: (r) => ctx.storage.put(encodeRanking(r)),
      // New live pools the central listing finds for universe assets are stored at once (idempotent), not left for discovery.
      persistPools: async (pools) => void (await persistDiscoveredPools(createJobContext(env, { log: this.log }), pools)),
      // Only the DEXes switched on are ranked and restored; a sleeping DEX's stored rankings are left as they are.
      venues: this.config.dexes,
    });
    const core = this.core;
    // Token-market data: ONLY the selected provider exists here (TOKEN_MARKET_PROVIDER); the other is never built, so it
    // can make no request and can never stand in. GMGN without a key is selected-but-unconfigured: nothing is fetched.
    // CoinGecko: one client and one call budget for everything that uses it (the Market Activity collector, and the
    // token-market provider when TOKEN_MARKET_PROVIDER=coingecko). The key exists only here (from the secret) and only
    // ever travels in a request header to CoinGecko.
    let coingecko: CoinGeckoClient | null = null;
    if (this.config.activityCollector) {
      // The day's cap is released by the US market's sessions (the trading calendar when it is known, else the clock).
      const budget = new CallBudget({ dailyCap: this.config.coingeckoDailyCalls, now, paceWeight: marketWeight((ms) => this.underlying?.session(ms)?.session ?? null) });
      this.coingeckoBudget = budget;
      coingecko = new CoinGeckoClient({ http, apiKey: this.config.coingeckoApiKey, budget, now });
      this.activity = new MarketActivityService({ client: coingecko, log: this.log, now });
      void ctx.blockConcurrencyWhile(async () => {
        try {
          budget.restore(await ctx.storage.get<CallBudgetState>(COINGECKO_BUDGET_KEY));
        } catch (err) {
          this.log.warn('activity.budget_restore_failed', { error: errorMessage(err) });
        }
        try {
          const stored = await loadActivityState(ctx.storage);
          if (stored) {
            this.activityChunks = stored.chunks;
            const restored = this.activity?.importState(stored.state) ?? 0;
            this.log.info('activity.state_restored', { assets: restored, pools: stored.state.pools.length, ageSec: Math.round((now() - stored.state.at) / 1000) });
          }
        } catch (err) {
          this.log.warn('activity.state_restore_failed', { error: errorMessage(err) });
        }
      });
    }
    // Token-2022 multiplier reads go through the Helius key when there is one. The collector's pool already holds
    // it; without the collector it is a pool of its own, whose usage continues from the stored counters.
    if (coingecko && this.config.tokenMarketProvider === 'coingecko' && helius.length > 0) {
      if (this.rpc) this.multiplierRpc = this.rpc;
      else {
        const keyed = createRpcClient(http, helius, this.log, now);
        this.multiplierRpc = keyed;
        void ctx.blockConcurrencyWhile(async () => {
          try {
            keyed.restoreUsage?.(heliusUsage(await ctx.storage.get<Record<string, CreditUsage>>(USAGE_KEY)));
          } catch (err) {
            this.log.warn('multipliers.usage_restore_failed', { error: errorMessage(err) });
          }
        });
      }
    }
    const primary = coingecko && this.activity && this.config.tokenMarketProvider === 'coingecko' ? { client: coingecko, activity: this.activity, multipliers: new UiMultiplierStore({ http, pool: this.multiplierRpc, endpoints: this.config.solanaRpcEndpoints, log: this.log, now }) } : null;
    this.multipliers = primary?.multipliers ?? null;
    this.tokenScheduler = createTokenScheduler(this.config, { http, store: core.tokens, samples: core.samples, log: this.log, now, ...(primary ? { coingecko: { ...primary, background: (work: Promise<unknown>) => ctx.waitUntil(work) } } : {}) });
    // SOL/USD. The on-chain collector values swaps with it, so while it runs SOL is a regular hot token (as before).
    // Otherwise it is only the display-currency reference: a filler that rides in the spare slots of token-market calls
    // made anyway — never a request of its own.
    this.tokenScheduler.pin(WSOL_MINT, { filler: !collector });
    const tokens = this.tokenScheduler;
    void ctx.blockConcurrencyWhile(async () => {
      try {
        // The last stored snapshots of THIS provider (never another's): served with their fetch time until refreshed.
        tokens.setUniverse(await loadTokenUniverse(env.DB));
        const restored = tokens.restore(await loadTokenSnapshots(env.DB, tokenMarketSources(this.config.tokenMarketProvider)));
        // The stored price series (this provider's) seeds the timeframe high / low samples a restart would otherwise lose.
        let seeded = 0;
        const t = Date.now();
        for (const s of await loadPriceSeries(env.DB, tokens.providerId)) seeded += core.samples.seed(s.mint, s.points, t);
        this.log.info('tokens.restored', { provider: this.config.tokenMarketProvider, snapshots: restored, samples: seeded });
      } catch (err) {
        this.log.warn('tokens.restore_failed', { error: errorMessage(err) });
      }
    });
    void ctx.blockConcurrencyWhile(async () => {
      try {
        const stored = await ctx.storage.list({ prefix: RANKING_PREFIX });
        // Cross-DEX checkpoints of an earlier version are dropped: only DEX families are ranked now.
        const stale = staleRankingKeys(stored.keys());
        for (const k of stale) stored.delete(k);
        for (let i = 0; i < stale.length; i += 128) await ctx.storage.delete(stale.slice(i, i + 128));
        const n = core.restoreRankings(decodeRankings(stored));
        this.rankingsRestored = n;
        this.log.info('lp.rankings_restored', { rankings: n, staleDeleted: stale.length });
      } catch (err) {
        this.log.warn('lp.rankings_restore_failed', { error: errorMessage(err) });
      }
    });
    this.underlying = new UnderlyingService({
      // Keys exist only here (from secrets) and only ever travel in request headers to Alpaca.
      client: this.config.alpaca ? new AlpacaClient({ http, log: this.log, now, credentials: this.config.alpaca, gate: createSpacingGate(350, now) }) : null,
      log: this.log,
      now,
      // The last good trading calendar lives in this object's storage: a restarted object classifies the session at once.
      calendarStore: {
        load: () => ctx.storage.get<{ days: CalendarDay[]; at: number }>('underlying:calendar'),
        save: (entry) => ctx.storage.put('underlying:calendar', entry),
      },
    });
    const underlying = this.underlying;
    void ctx.blockConcurrencyWhile(async () => {
      await underlying.restoreCalendar();
    });
  }

  /** A reader's request: the cached values only — never an upstream call (no refresh, no wait, no interest). */
  async request(req: LiveRequest): Promise<LiveResponse> {
    this.loop.minuteRequests++;
    const res = await this.core.request(req);
    if (req.underlying && req.underlying.length > 0) res.underlying = this.underlyingViews(req.underlying, res);
    // The underlying half of the timeframe highs / lows (the core filled the on-chain half), over the same window.
    if (req.ranges && res.ranges && req.underlying && req.underlying.length > 0) {
      const ctx = this.underlying.rangeContext(req.tf, res.now);
      for (const m of req.underlying) {
        const r = res.ranges[m.mint];
        if (r) r.underlying = this.underlying.range(m, ctx);
      }
    }
    await this.ensureLoop();
    return res;
  }

  /** Underlying reference views for mapped assets (from the centrally refreshed references), with the cached token price. */
  private underlyingViews(mappings: NonNullable<LiveRequest['underlying']>, res: LiveResponse): Record<string, UnderlyingView> {
    const now = Date.now();
    const out: Record<string, UnderlyingView> = {};
    for (const m of mappings) {
      const t = res.tokens[m.mint];
      out[m.mint] = this.underlying.view(m, t?.stats?.priceUsd ? { price: t.stats.priceUsd, at: t.at, ...(t.freshUntil !== undefined ? { freshUntil: t.freshUntil } : {}) } : null, now);
    }
    return out;
  }

  /** Global market-status strip (US from the cached Alpaca calendar; others from the embedded exchange calendars). Read-only. */
  async marketStatus(): Promise<MarketStatusResponse> {
    await this.ensureLoop();
    return this.underlying.marketStatus();
  }

  /** Owner diagnostics for the underlying layer (sanitised quote components, selection trace, capabilities). */
  async underlyingDiagnostics(symbols: string[]): Promise<UnderlyingDiagnostics> {
    if (this.underlying.configured && (!this.underlying.session() || this.underlying.capabilities.probedAt === null)) {
      await Promise.race([this.underlying.refreshNow().catch(() => undefined), new Promise((r) => setTimeout(r, 8_000))]);
    }
    return this.underlying.diagnostics(symbols);
  }

  /**
   * Research capture (every 5 minutes from the cron): refresh the universe (bounded), refresh the underlying
   * references for every mapped asset, and store one row per mapped asset for this 5-minute bucket.
   * Idempotent per bucket; a failure is reported to the job runner and never reaches a Markets request.
   */
  async researchTick(): Promise<ResearchTickResult> {
    if (this.researchRunning) return { ok: true, skipped: 'capture in progress' };
    const now = Date.now();
    const bucket = bucketOf(now);
    if (bucket === this.lastResearchBucket) return { ok: true, skipped: 'bucket already captured', bucket };
    if (!this.underlying.configured) return { ok: false, skipped: 'underlying market data not configured', bucket };
    this.researchRunning = this.captureResearch(now, bucket).finally(() => {
      this.researchRunning = null;
    });
    return this.researchRunning;
  }

  private async captureResearch(now: number, bucket: number): Promise<ResearchTickResult> {
    const t0 = Date.now();
    if (!this.researchAssets || now - this.researchAssets.at >= RESEARCH_ASSETS_EVERY_MS) this.researchAssets = { rows: await loadResearchAssets(this.env.DB), at: now };
    if (!this.core.hasUniverse() || now - this.universeAt >= UNIVERSE_EVERY_MS) {
      this.core.setUniverse(await loadLiveUniverse(this.env.DB, this.universeFamilies()));
      this.tokenScheduler.setListed(this.core.universeAssets().map((a) => a.mint));
      this.universeAt = now;
    }
    const timeout = <T>(p: Promise<T>) => Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), RESEARCH_TIMEOUT_MS))]);
    const refreshed = await timeout(this.core.refreshForResearch());
    // The research rows carry the PUBLISHED 1H ranking (re-ranked with every pool-state publish): no extra ranking here,
    // so the stored score is the one the site showed beside the same pool figures.
    const { rows: assets } = this.researchAssets;
    const universe = this.core.universeAssets();
    const poolsByMint = new Map(universe.map((a) => [a.mint, a.pools.map((p) => ({ address: p.address, quoteMint: p.quoteMint, family: dexFamily(p.dexId) }))]));
    const mappings = buildResearchRows({ now, bucketAt: bucket, assets, live: this.core.snapshot({ tf: '1h', tokens: [], assets: [], mode: 'visible' }), poolsByMint, underlying: this.underlying }).mappings;
    await this.underlying.request(mappings.filter((m) => m.priced), { ttlMs: UNDERLYING_TIMING.researchTtlMs });
    await timeout(this.underlying.refreshNow());
    const wanted = new Set(assets.map((a) => a.mint));
    const live = this.core.snapshot({ tf: '1h', tokens: assets.map((a) => a.mint), assets: universe.filter((a) => wanted.has(a.mint)), mode: 'visible' });
    const { rows } = buildResearchRows({ now: Date.now(), bucketAt: bucket, assets, live, poolsByMint, underlying: this.underlying });
    const stored = await storeResearch(this.env.DB, rows);
    this.lastResearchBucket = bucket;
    await this.ensureLoop();
    const withRef = rows.filter((r) => r.refPrice !== null).length;
    const withDiv = rows.filter((r) => r.divergencePct !== null).length;
    return { ok: true, bucket, assets: assets.length, mapped: mappings.filter((m) => m.priced).length, rows: stored, withReference: withRef, withDivergence: withDiv, lpReady: live.lpReady, session: this.underlying.session()?.session ?? null, refreshed: refreshed ?? 'timeout', durationMs: Date.now() - t0 };
  }

  /** DEX families whose pools form the live universe and the scoring universes: the DEXes switched on. */
  private universeFamilies(): readonly string[] {
    return LP_UNIVERSE_FAMILIES.filter((f) => (this.config.dexes as readonly string[]).includes(f));
  }

  async stats() {
    return { ...this.core.stats(), onchain: this.collector ? this.config.onchainWindows : 'off', underlying: { configured: this.underlying.configured, session: this.underlying.session()?.session ?? null, symbols: this.underlying.states.size } };
  }

  /**
   * Central-fetch diagnostics (owner route /api/live/diagnostics): the active token-market provider, its last successful
   * refresh, rate-limit responses and stale tokens; the Meteora pool and history passes; reader requests this minute.
   * Never a key or a URL.
   */
  async diagnostics() {
    await this.ensureLoop();
    const now = Date.now();
    return {
      now,
      tokenMarket: this.tokenScheduler.diagnostics(now),
      // Market Activity (CoinGecko): assets, pools, freshness, measured coverage and the call budget; null = switched off.
      marketActivity: this.activity ? this.activity.diagnostics(now) : null,
      // Token-2022 UI multipliers read from the chain for CoinGecko-priced mints; null = CoinGecko is not the provider.
      // rpcPool: the keyed endpoint the reads go through, by name only ("helius") — never a key or a URL; null = none.
      uiMultipliers: this.multipliers ? { ...this.multipliers.diagnostics(now), rpcPool: this.multiplierRpc?.stats?.() ?? null } : null,
      // Every upstream request this object has sent since it started, by provider (requests never add to these).
      upstreamRequests: this.http.requests?.() ?? {},
      live: this.core.stats(),
      // LP Score coverage: why universe pools have no score right now, per timeframe and DEX (in-memory state only).
      lpCoverage: this.core.lpCoverage(now),
      // Timeframe highs / lows: the in-memory stores behind them (sizes only; nothing is written anywhere).
      samples: { tokens: this.core.samples.size(), samples: this.core.samples.count(), nominalIntervalSec: Math.round(this.core.samples.nominalIntervalMs / 1000) },
      underlying: { configured: this.underlying.configured, session: this.underlying.session(now)?.session ?? null, symbols: this.underlying.states.size, bars: this.underlying.barsSummary() },
      loop: { ...this.loop, uptimeSec: Math.round((now - this.loop.startedAt) / 1000) },
    };
  }

  /**
   * Owner diagnostic: one read-only call to Meteora's per-pool OHLCV endpoint, summarised (shape, range handling, price
   * units against the pool's listed prices). Rate-limited here so a script cannot turn it into polling; never scheduled.
   */
  async probeOhlcv(address: string, flavor: 'dlmm' | 'damm-v2', timeframe: OhlcvTimeframe, hours: number): Promise<OhlcvProbeResult | { refused: string }> {
    const now = Date.now();
    this.ohlcvProbes = this.ohlcvProbes.filter((t) => now - t < 3_600_000);
    const last = this.ohlcvProbes[this.ohlcvProbes.length - 1];
    if (last !== undefined && now - last < OHLCV_PROBE_SPACING_MS) return { refused: `one probe per ${OHLCV_PROBE_SPACING_MS / 1000} s` };
    if (this.ohlcvProbes.length >= OHLCV_PROBES_PER_HOUR) return { refused: `${OHLCV_PROBES_PER_HOUR} probes per hour` };
    this.ohlcvProbes.push(now);
    const base = flavor === 'damm-v2' ? DAMM_V2.base : DLMM.base;
    const p = this.core.pools.get(address);
    const listed = p && !p.missing ? { baseMint: p.baseMint, quoteMint: p.quoteMint, basePriceUsd: p.basePriceUsd, quotePriceUsd: p.quotePriceUsd, listedAt: p.at } : null;
    return probeMeteoraOhlcv(this.http, base, address, timeframe, now - hours * 3_600_000, now, listed);
  }

  /** Cron ping (every minute): keeps the central jobs running across deploys and evictions. */
  async ensureScheduler(): Promise<void> {
    await this.ensureLoop();
  }

  /** Admin restart (validation of restart recovery): flush the checkpoint, then reset the object. */
  async restart(): Promise<void> {
    await this.collector?.flush();
    await this.saveUsage();
    await this.saveActivity();
    this.ctx.abort('admin restart');
  }

  /** Cron ping (every minute): keeps the collector running across deploys and evictions. */
  async ensureCollector(): Promise<string> {
    await this.ensureLoop();
    return this.config.onchainWindows;
  }

  /**
   * One line a minute for measuring the collector from the log stream (`wrangler tail`): RPC requests by endpoint and
   * outcome, work done and refused, and how many tracked pools are complete / warming / being verified for 5M and 1H.
   * Counters are deltas over the minute; pool states are a snapshot. Never includes keys or URLs.
   */
  private logRpcStats(now: number) {
    const collector = this.collector;
    const stats = this.rpc?.stats?.();
    if (!collector || !stats) return;
    const rpcNow: Record<string, number> = { busy: stats.busy };
    for (const e of stats.endpoints) for (const k of ['requests', 'ok', 'throttled', 'authRequired', 'failed', 'timeouts', 'unsupported', 'methodErrors'] as const) rpcNow[`${e.name}.${k}`] = e[k];
    const cs = collector.stats;
    const colNow: Record<string, number> = {
      audits: cs.audits,
      auditOk: cs.auditOk,
      auditFailures: cs.auditFailures,
      auditIncomplete: cs.auditIncomplete,
      rpcBusy: cs.rpcBusy,
      backfillSteps: cs.backfillSteps,
      backfillFailures: cs.backfillFailures,
      backfilledGaps: cs.backfilledGaps,
      unrecoveredGaps: cs.unrecoveredGaps,
      auditRepaired: cs.auditRepaired,
      auditMissing: cs.auditMissing,
      repairsAbandoned: cs.repairsAbandoned,
      swaps: cs.swaps,
      notifications: cs.notifications,
      reconnects: cs.reconnects,
      wsBytes: cs.wsBytes,
    };
    const delta = (cur: Record<string, number>, prev: Record<string, number> | undefined) => Object.fromEntries(Object.entries(cur).map(([k, v]) => [k, v - (prev?.[k] ?? 0)]));
    this.log.info('onchain.rpc_stats', {
      rpc: delta(rpcNow, this.prevRpc?.rpc),
      endpoints: stats.endpoints.map((e) => ({
        name: e.name,
        state: e.state,
        intervalMs: e.intervalMs,
        cooldownSec: e.cooldownSec,
        ...(e.consecutiveFailures > 0 ? { consecutiveFailures: e.consecutiveFailures } : {}),
        ...(e.credits ? { credits: e.credits } : {}),
      })),
      collector: delta(colNow, this.prevRpc?.collector),
      // Object lifetime (a restart shows as a small uptime) and the minute's longest alarm / on-chain tick (10 s cadence).
      loop: {
        uptimeSec: Math.round((now - this.loop.startedAt) / 1000),
        alarms: this.loop.minuteAlarms,
        maxAlarmMs: this.loop.minuteMaxAlarmMs,
        maxOnchainMs: this.loop.minuteMaxOnchainMs,
        // Live (Markets / pools) requests this minute: page loads read cached state; they must not move the RPC counts.
        liveRequests: this.loop.minuteRequests,
      },
      ...collector.scheduleSnapshot(now),
      // Published LP Score rankings (restored at start, then replaced by complete ones): age per timeframe and DEX; and
      // the Raydium / Orca windows behind them (tracked / pending / down: a stream outage shows here).
      lp: (({ rankings, rankingPass, windows }) => ({ restored: this.rankingsRestored, rankings, pass: rankingPass, windows }))(this.core.stats()),
    });
    this.loop.minuteAlarms = 0;
    this.loop.minuteRequests = 0;
    this.loop.minuteMaxAlarmMs = 0;
    this.loop.minuteMaxOnchainMs = 0;
    this.prevRpc = { rpc: rpcNow, collector: colNow };
  }

  /** Diagnostics for /api/live/onchain: stream health and per-pool windows (also in shadow mode). */
  async onchain(addresses: string[], series = 0, watch = false) {
    if (!this.collector) return { mode: 'off' as const };
    await this.ensureLoop();
    const now = Date.now();
    if (watch) this.collector.watch(addresses, now);
    return {
      mode: this.config.onchainWindows,
      now,
      object: { ...this.loop, uptimeSec: Math.round((now - this.loop.startedAt) / 1000), alarmPending: await this.ctx.storage.getAlarm() },
      selection: this.lastSelection,
      live: this.core.stats(),
      interest: Object.fromEntries([...this.sticky].map(([m, v]) => [m, { kind: v.kind, lapsesInSec: Math.round((v.until - now) / 1000) }])),
      ...this.collector.diagnostics(addresses, series),
      day: Object.fromEntries(addresses.map((a) => [a, this.collector!.window24h(a, now)])),
      // Per endpoint by name only (helius, publicnode, …): never a key or a URL.
      rpcEndpoints: this.rpc?.stats?.() ?? this.rpc?.health().map((h) => ({ name: h.name, ok: h.ok, failed: h.failed })),
      ...(series > 0 ? { swaps: Object.fromEntries(addresses.map((a) => [a, this.collector!.watchLog(a)])) } : {}),
    };
  }

  override async alarm() {
    let next: number | null = null;
    const t0 = Date.now();
    this.loop.alarms++;
    this.loop.lastAlarmAt = t0;
    try {
      await this.refreshUniverse();
      const timed = async <T>(p: () => Promise<T>, key: 'coreMs' | 'onchainMs') => {
        const s0 = Date.now();
        try {
          return await p();
        } finally {
          this.loop[key] = Date.now() - s0;
        }
      };
      const [core, onchain, under, tokens, activity] = await Promise.allSettled([timed(() => this.core.tick(), 'coreMs'), timed(() => this.onchainTick(), 'onchainMs'), this.underlyingTick(), this.tokenTick(), this.activityTick()]);
      next = core.status === 'fulfilled' ? core.value : 5_000;
      const underNext = under.status === 'fulfilled' ? under.value : 5_000;
      if (underNext !== null) next = next === null ? underNext : Math.min(next, underNext);
      this.signalPoolTrading(Date.now());
      this.logCentralStats(Date.now());
      const failed = [core, onchain, under, tokens, activity].find((r) => r.status === 'rejected');
      if (failed) this.loop.lastError = errorMessage((failed as PromiseRejectedResult).reason).slice(0, 200);
    } finally {
      this.loop.lastAlarmMs = Date.now() - t0;
      this.loop.maxAlarmMs = Math.max(this.loop.maxAlarmMs, this.loop.lastAlarmMs);
      this.loop.minuteMaxAlarmMs = Math.max(this.loop.minuteMaxAlarmMs, this.loop.lastAlarmMs);
      this.loop.minuteMaxOnchainMs = Math.max(this.loop.minuteMaxOnchainMs, this.loop.onchainMs);
      this.loop.minuteAlarms++;
      if (this.collector) next = Math.min(next ?? ONCHAIN_TICK_MS, ONCHAIN_TICK_MS);
      if (next !== null) await this.ctx.storage.setAlarm(Date.now() + next);
    }
  }

  /**
   * Token-market schedule: start the next slice when none is running (it runs on in the background, paced by the
   * provider's limiter, so a slow provider never stacks slices), and write changed snapshots to D1 every minute.
   */
  private async tokenTick(): Promise<void> {
    const now = Date.now();
    this.tokenScheduler.setPoolActivity(this.core.poolActivity(now));
    if (!this.tokenSlice) {
      const slice = this.tokenScheduler
        .runSlice(now + TOKEN_SLICE_MS)
        .catch((err: unknown) => this.log.warn('tokens.slice_failed', { error: errorMessage(err) }))
        .finally(() => {
          this.tokenSlice = null;
        });
      this.tokenSlice = slice;
      this.ctx.waitUntil(slice);
    }
    if (now - this.lastTokenFlush >= TOKEN_FLUSH_MS) {
      this.lastTokenFlush = now;
      await this.flushTokens(now);
    }
    // Without the collector (which stores the key's usage every minute) the multiplier reads are the key's only use:
    // its usage is stored when it has changed, so a restart cannot reset the credit guard.
    if (!this.collector && this.multiplierRpc && now - this.lastUsageSave >= 60_000) {
      this.lastUsageSave = now;
      const used = Object.values(this.multiplierRpc.usage?.() ?? {}).reduce((n, u) => n + u.monthUsed, 0);
      if (used !== this.usageStored) {
        this.usageStored = used;
        await this.saveUsage();
      }
    }
  }

  /**
   * Market Activity: start the next slice when none is running (it runs on in the background within the CoinGecko
   * budget, so a slow CoinGecko never holds the alarm loop or any other provider), and store the day's call counters.
   */
  private async activityTick(): Promise<void> {
    const activity = this.activity;
    if (!activity) return;
    const now = Date.now();
    if (!this.activitySlice) {
      const slice = activity
        .runSlice(now + ACTIVITY_SLICE_MS)
        .catch((err: unknown) => this.log.warn('activity.slice_failed', { error: errorMessage(err) }))
        .finally(() => {
          this.activitySlice = null;
        });
      this.activitySlice = slice;
      this.ctx.waitUntil(slice);
    }
    if (this.coingeckoBudget && now - this.lastBudgetSave >= COINGECKO_BUDGET_SAVE_MS && this.coingeckoBudget.takeDirty()) {
      this.lastBudgetSave = now;
      try {
        await this.ctx.storage.put(COINGECKO_BUDGET_KEY, this.coingeckoBudget.snapshot());
      } catch (err) {
        this.log.warn('activity.budget_save_failed', { error: errorMessage(err) });
      }
    }
    if (now - this.lastActivitySave >= ACTIVITY_STATE_SAVE_MS) await this.saveActivity();
  }

  /**
   * Solume's own Meteora data as a signal for the CoinGecko collector: a Meteora pool whose current snapshot shows
   * 5-minute volume is trading now, so the collector's figures for that pool are due (live/market-activity.ts,
   * notePoolTrading: at most once per busy interval per pool, tracked pools only). Never a call.
   */
  private signalPoolTrading(now: number): void {
    if (!this.activity) return;
    for (const p of this.core.pools.values()) {
      if (p.missing || now - p.at > 60_000 || p.missingWindows.includes('5m') || !((p.volume['5m'] ?? 0) > 0)) continue;
      this.activity.notePoolTrading(p.address, p.at);
    }
  }

  /** Store what the Market Activity collector holds, when it changed (one atomic write; surplus chunks removed). */
  private async saveActivity(): Promise<void> {
    if (!this.activity?.takeDirty()) return;
    this.lastActivitySave = Date.now();
    try {
      this.activityChunks = await saveActivityState(this.ctx.storage, this.activity.exportState(), this.activityChunks);
    } catch (err) {
      this.log.warn('activity.state_save_failed', { error: errorMessage(err) });
    }
  }

  /**
   * A reader opened an asset's Market Activity panel: what is held for it, and a note that it is being looked at (its
   * pools are refreshed first for a while). Never an upstream call; a mint outside the verified universe gets nothing.
   */
  async marketActivity(mint: string, visitor?: string): Promise<HeldActivity> {
    const now = Date.now();
    // The collector may run for the token-market provider alone: the panel exists only when it is switched on.
    if (!this.activity || !this.config.marketActivity) return { enabled: false, known: false, now, snapshot: null };
    await this.ensureLoop();
    const known = this.activity.watch(mint, visitor);
    return { enabled: true, known, now, snapshot: known ? this.activity.snapshot(mint) : null, limited: this.activity.limited(mint) };
  }

  /** Persist changed token snapshots (successful refreshes only) and the provider's health row. */
  private async flushTokens(now: number): Promise<void> {
    const rows = this.tokenScheduler.takeDirty();
    try {
      if (rows.length > 0) await persistTokenSnapshots(this.env.DB, rows, this.tokenScheduler.providerId);
    } catch (err) {
      this.tokenScheduler.requeue(rows);
      this.log.warn('tokens.persist_failed', { rows: rows.length, error: errorMessage(err) });
    }
    const d = this.tokenScheduler.diagnostics(now);
    const label = `${TOKEN_MARKET_INFO[d.provider].label} token market (central schedule)`;
    try {
      if (!d.configured) await recordFailure(this.env.DB, d.source, 'market_provider', label, now, 'not configured (API key missing)', null);
      else if (d.lastSuccessAt !== null && d.lastSuccessAt > this.lastTokenHealth) {
        this.lastTokenHealth = d.lastSuccessAt;
        await recordSuccess(this.env.DB, d.source, 'market_provider', label, d.lastSuccessAt, { refreshed: d.tokensRefreshed, candles: d.candlesRefreshed, rateLimited: d.limiter.rateLimited, stale: d.stale }, d.limiter.pausedUntil ? 'degraded' : 'healthy');
      } else if (d.lastFailure && (d.lastSuccessAt === null || now - d.lastSuccessAt > 5 * 60_000)) {
        await recordFailure(this.env.DB, d.source, 'market_provider', label, now, d.lastFailure.error, d.limiter.pausedUntil);
      }
    } catch (err) {
      this.log.warn('tokens.health_failed', { error: errorMessage(err) });
    }
  }

  /**
   * Underlying references, centrally: every mapped, priced asset with markets is kept registered (re-registered every
   * 10 minutes from D1), so the service refreshes them on its session cadence whether or not anyone is viewing.
   */
  private async underlyingTick(): Promise<number | null> {
    const now = Date.now();
    if (this.underlying.configured && now - this.lastUnderlyingInterest >= UNDERLYING_INTEREST_MS) {
      this.lastUnderlyingInterest = now;
      try {
        if (!this.researchAssets || now - this.researchAssets.at >= RESEARCH_ASSETS_EVERY_MS) this.researchAssets = { rows: await loadResearchAssets(this.env.DB), at: now };
        await this.underlying.request(this.researchAssets.rows.map(mapUnderlying).filter((m) => m.priced), { ttlMs: UNDERLYING_INTEREST_MS + 5 * 60_000 });
      } catch (err) {
        this.lastUnderlyingInterest = now - UNDERLYING_INTEREST_MS + 60_000;
        this.log.warn('underlying.interest_failed', { error: errorMessage(err) });
      }
    }
    return this.underlying.tick();
  }

  /** One line a minute for measuring the central jobs from the log stream: provider calls, 429s, passes, staleness. */
  private logCentralStats(now: number) {
    if (now - this.lastCentralStats < CENTRAL_STATS_MS) return;
    this.lastCentralStats = now;
    const t = this.tokenScheduler.diagnostics(now);
    const s = this.core.stats();
    this.log.info('live.central_stats', {
      upstreamRequests: this.http.requests?.() ?? {},
      tokenMarket: { provider: t.provider, configured: t.configured, universe: t.universe, byTier: t.byTier, listedFreshness: t.listedFreshness, due: t.due, stale: t.stale, infoRequests: t.infoRequests, candleRequests: t.candleRequests, units: t.limiter.units, rateLimited: t.limiter.rateLimited, failures: t.failures, pausedUntil: t.limiter.pausedUntil, lastSuccessAt: t.lastSuccessAt },
      pools: { cached: s.pools, stale: s.stalePools, lastPass: s.universe.lastPass },
      history: s.history,
      liveRequests: this.loop.minuteRequests,
    });
  }

  /**
   * Reload the LP score universe from D1 (every 10 min; a failure is retried after a minute), whether or not anyone is
   * using Solume: the background rankings rank it on their own cadence.
   */
  private refreshUniverse(): Promise<void> {
    const now = Date.now();
    if (this.universeLoading) return this.universeLoading;
    if (this.core.hasUniverse() && now - this.universeAt < UNIVERSE_EVERY_MS) return Promise.resolve();
    if (now - this.universeAttempt < 60_000) return Promise.resolve();
    this.universeAttempt = now;
    this.universeLoading = Promise.all([loadLiveUniverse(this.env.DB, this.universeFamilies()), loadTokenUniverse(this.env.DB)])
      .then(([u, tokens]) => {
        this.core.setUniverse(u);
        this.tokenScheduler.setUniverse(tokens);
        // Assets with eligible pools on the enabled DEXes: the 60-second token tier.
        this.tokenScheduler.setListed(u.map((a) => a.mint));
        // Market Activity keeps the same listed assets current; any verified asset can be opened on demand.
        this.activity?.setUniverse(tokens.map((t) => t.mint));
        // Under the CoinGecko provider, also the other tokens CoinGecko shows trading (their volume comes from their pools).
        // Most traded first: the universe itself comes sorted by mint address, which says nothing about importance.
        const listed = byTradingActivity(u.map((a) => a.mint), (m) => this.core.tokens.get(m)?.stats?.volume);
        const listedSet = new Set(listed);
        this.activity?.setAssets([...listed, ...this.tokenScheduler.extraAssets().filter((m) => !listedSet.has(m)).slice(0, EXTRA_ACTIVITY_ASSETS)]);
        this.universeAt = now;
      })
      .catch((err: unknown) => this.log.warn('live.universe_failed', { error: errorMessage(err) }))
      .finally(() => {
        this.universeLoading = null;
      });
    return this.universeLoading;
  }

  /** The alarm loop always runs: collector, and the background LP Score rankings, need no user session. */
  private async ensureLoop() {
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 2_000);
  }

  private async onchainTick() {
    const collector = this.collector;
    if (!collector) return;
    const now = Date.now();
    try {
      await this.updateRegistry(now);
    } catch (err) {
      this.log.warn('onchain.registry_failed', { error: errorMessage(err) });
    }
    if (now - this.lastSolPrice >= SOL_PRICE_EVERY_MS) {
      this.lastSolPrice = now;
      // SOL is pinned in the token schedule (hot cadence): read from the cache, never fetched here.
      const sol = this.core.tokens.get(WSOL_MINT);
      if (sol?.stats?.priceUsd) collector.addSolPrice(sol.at, sol.stats.priceUsd);
    }
    await collector.tick();
    if (now - this.lastRpcStats >= 60_000) {
      this.lastRpcStats = now;
      this.logRpcStats(now);
    }
    if (now - this.lastUsageSave >= 60_000) {
      this.lastUsageSave = now;
      await this.saveUsage();
    }
  }

  private async saveUsage() {
    const usage = (this.rpc ?? this.multiplierRpc)?.usage?.();
    if (!usage || Object.keys(usage).length === 0) return;
    try {
      await this.ctx.storage.put(USAGE_KEY, usage);
    } catch (err) {
      this.log.warn('onchain.usage_save_failed', { error: errorMessage(err) });
    }
  }

  /**
   * Pools to observe: re-selected from D1 every 10 minutes, and within ~15 s
   * when the set of expanded / visible assets changes. Interest is sticky for
   * 10 minutes, so scrolling or re-opening rows does not churn subscriptions.
   */
  private async updateRegistry(now: number) {
    const collector = this.collector!;
    const live = this.core.interest();
    for (const m of live.visible)
      if (this.sticky.get(m)?.kind !== 'expanded' || this.sticky.get(m)!.until <= now) this.sticky.set(m, { kind: 'visible', until: now + INTEREST_GRACE_MS });
    for (const m of live.expanded) this.sticky.set(m, { kind: 'expanded', until: now + INTEREST_GRACE_MS });
    for (const [m, v] of this.sticky) if (v.until <= now) this.sticky.delete(m);
    const interest = {
      expanded: [...this.sticky]
        .filter(([, v]) => v.kind === 'expanded')
        .map(([m]) => m)
        .sort(),
      visible: [...this.sticky]
        .filter(([, v]) => v.kind === 'visible')
        .map(([m]) => m)
        .sort(),
    };
    const key = `${interest.expanded.join(',')}|${interest.visible.join(',')}`;
    // A failed refresh is retried after a minute (not every tick, not after 10 minutes).
    const due = (!this.candidates || now - this.lastRegistry >= REGISTRY_EVERY_MS) && now - this.lastRegistryAttempt >= 60_000;
    const interestChanged = !due && key !== this.priorityKey && now - this.lastPriorityCheck >= PRIORITY_CHECK_MS;
    if (!due && !interestChanged) return;
    if (interestChanged) this.lastPriorityCheck = now;
    if (due) {
      this.lastRegistryAttempt = now;
      const loaded = await loadCandidates(this.env.DB);
      // Only the on-chain DEXes switched on are observed (a sleeping DEX gets no subscription, audit or backfill).
      this.candidates = { ...loaded, onchain: loaded.onchain.filter((c) => (this.config.dexes as readonly string[]).includes(dexFamily(c.dexId))) };
    }
    const selection = selectPools(this.candidates!.onchain, this.candidates!.marketsRank, interest);
    let resolveError: string | null = null;
    if (!this.resolvedLoaded) {
      this.resolvedLoaded = true;
      try {
        const loaded = restoreRegistry(this.resolved, await this.ctx.storage.get(REGISTRY_KEY));
        this.log.info('onchain.registry_restored', { pools: loaded });
      } catch (err) {
        this.log.warn('onchain.registry_restore_failed', { error: errorMessage(err) });
      }
    }
    const known = savedRegistry(this.resolved).length;
    const pools = await resolvePools(this.rpc!, selection.pools, this.resolved, (err) => (resolveError = errorMessage(err)));
    const resolvedNow = savedRegistry(this.resolved);
    if (resolvedNow.length !== known) {
      try {
        await this.ctx.storage.put(REGISTRY_KEY, resolvedNow);
      } catch (err) {
        this.log.warn('onchain.registry_save_failed', { error: errorMessage(err) });
      }
    }
    // Part of the selection could not be resolved (RPC busy / failing): track what is known now, retry the rest within a minute.
    if (resolveError !== null) {
      this.log.warn('onchain.registry_partial', { resolved: pools.length, selected: selection.pools.length, error: resolveError });
    }
    const first = collector.trackedPools().length === 0;
    // Pools added on demand get their recent history backfilled (1h available at once); not the initial set.
    const tracked = new Set(collector.trackedPools());
    const backfill = new Map(first ? [] : pools.filter((p) => !tracked.has(p.address)).map((p) => [p.address, ON_DEMAND_BACKFILL_MS] as const));
    collector.setPools(pools, backfill, selection.auditMs, selection.tiers);
    // A partial resolution is retried (selection due again within a minute); a complete one waits for the next cycle.
    this.priorityKey = resolveError === null ? key : '';
    if (due && resolveError === null) this.lastRegistry = now;
    this.lastSelection = { counts: selection.counts, tracked: pools.length, auditRate: selection.auditRate };
    this.log.info('onchain.registry', {
      ...selection.counts,
      tracked: pools.length,
      expandedAssets: interest.expanded.length,
      visibleAssets: interest.visible.length,
    });
  }
}
