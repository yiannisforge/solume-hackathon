/**
 * Live market service: the cache every Markets / API request reads, kept current by Solume's central background jobs.
 *
 * REQUESTS NEVER CALL AN UPSTREAM PROVIDER. request() only reads what the central jobs cached — whatever is on
 * screen, however many readers, whichever filter, sort or timeframe — so reader traffic never adds upstream calls.
 * The central jobs (tick(), driven by the LiveMarket Durable Object's alarm loop, independent of readers):
 *   1. pool state — every displayable eligible pool of the DEXes switched on (the LP Score universe, from D1) is
 *      refreshed every 30 s over the DEXes' own free HTTP APIs (Meteora: batched listings, 40 assets per call);
 *   2. Meteora history — once per 5-minute bucket per pool that traded (one 5-minute volume/fees history call serves
 *      5M / 15M / 30M / 6H), paced across the start of the bucket (historyGate), never a burst; every reader uses the
 *      same cached result;
 *   3. LP Score rankings (lp-rankings.ts), re-ranked in the same synchronous step as each publication of pool state —
 *      the end of every pool pass and the completion of every history pass — so the rows a request serves and the
 *      scores beside them always come from one published snapshot (`generation`);
 *   4. token-market data — the active provider only (GMGN or Jupiter), by the token scheduler (token-scheduler.ts),
 *      written to `tokens`.
 * A failed refresh never blanks or zeroes what was cached: the last successful snapshot is served with its fetch time
 * (pools: marked stale after 60 s, unavailable after 15 minutes; rankings: their retained lifetime).
 */
import { LIVE_MAX_AGE_MS, POOL_STALE_MAX_MS, TIMEFRAMES, TIMEFRAME_MS, type Timeframe } from '../../shared/domain';
import { USDC_MINT, WSOL_MINT, dexFamily, eligibleQuote, type QuoteKind } from '../../shared/eligibility';
import { ACTIVITY_INTERVALS, LP_MIN_UNIVERSE_POOLS, LP_VENUES, MIN_SCORE_LIQUIDITY_USD, activeUniverseSize, canonicalVenues, isScoreable, maxTurnoverByAsset, scoreUniverse, type BestPool, type LpInput, type LpScore, type TradingActivity } from '../../shared/lp-score';
import { estimateLpFees, type FeeModel, type FeeValue } from '../../shared/pools';
import type { UnderlyingView } from '../../shared/underlying';
import type { UnderlyingMapping } from '../underlying/mapping';
import { ProviderError, RateLimitedError, type HttpClient } from '../lib/http';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';
import type { RequestGate } from '../lib/rate-budget';
import { windowEnd, type OnchainWindowView, type WindowStatus } from '../onchain/collector';
import { BUCKET_MS } from '../onchain/rolling';
import { chunk, mapWithConcurrency } from '../lib/util';
import { LP_PENDING_MAX, LP_RETAIN_MS, publishRanking, rankingFrom, type LpRanking, type LpRankingState, type PublishedRanking } from './lp-rankings';
import type { PoolEnrichment } from '../providers/dex/types';
import type { NormalizedPool, WindowBounds } from '../providers/market/types';
import { BUCKET_S, DAMM_V2, DLMM, DLMM_PRO, MINTS_PER_LIST_CALL, applyMeteoraWindows, fetchHistoryWindows, fetchMeteoraPool, historyRange, listEligibleMeteoraPools, listMeteoraPoolsForMints, type MeteoraWindows } from '../providers/pools/meteora-pools';
import type { LiveToken } from './token-scheduler';
import { PriceSampleStore } from './price-samples';
import type { PriceRangesView } from '../../shared/ranges';
import type { SparkPoint } from '../../shared/api-types';
import { sparklineFor } from '../services/price-series';
import { orcaPoolSource } from '../providers/pools/orca-pools';
import { raydiumPoolSource } from '../providers/pools/raydium-pools';
import type { KnownPool } from '../providers/pools/types';
import { isLivePool } from '../services/free-pools';

export type { LiveToken } from './token-scheduler';

/**
 * Meteora windows built from the pool's 5-minute history buckets (one call serves all of them): the MeteoraWindows key,
 * and the listing window that contains it (a pool idle over that window is 0 in this one, without a history call).
 */
const HISTORY_WINDOW: Partial<Record<Timeframe, { key: 'm5' | 'm15' | 'm30' | 'h6'; within: '1h' | '24h' }>> = {
  '5m': { key: 'm5', within: '1h' },
  '15m': { key: 'm15', within: '1h' },
  '30m': { key: 'm30', within: '1h' },
  '6h': { key: 'h6', within: '24h' },
};

export const LIVE_TIMING = {
  /** Central pool-state cadence: every universe pool is refreshed this often (values stay ≤ 60 s old). */
  universeRefreshAfterMs: 30_000,
  /** Meteora history pass: starts this long after a 5-minute bucket closes (Meteora serves the new bucket by then)… */
  historyDelayMs: 20_000,
  /**
   * …one Meteora call at most this often (LiveMarket's meteoraGate, shared by the history pass and the 30 s listing
   * pass, so their combined rate stays ≤ 1 / historySpacingMs ≈ 6.7/s; Meteora's Data API allows 30/s). The gate
   * backs off on 429 / 5xx (historyMaxSpacingMs, Retry-After honoured) and eases back after a run of successes…
   */
  historySpacingMs: 150,
  historyMaxSpacingMs: 1_200,
  /** …and a pool whose newest bucket is not served yet is asked again after this long, up to historyAttempts times. */
  historyRetryMs: 30_000,
  historyAttempts: 3,
  /** A DEX's LP Score ranking is (re)published once this share of its universe's pools is live (for the timeframe)… */
  universeReadyShare: 0.9,
  /** …while its pool-data sort keys (liquidity, Vol/TVL) stay served down to this share (no flicker on a transient dip). */
  universeHoldShare: 0.75,
  /** The alarm loop runs the central jobs this often (each job keeps its own cadence). */
  rankingCheckMs: 5_000,
  /** A complete ranking is checkpointed at most this often per DEX and timeframe (restored after a restart). */
  rankingPersistMs: 5 * 60_000,
  /** Known pools a Meteora listing omits are re-fetched one by one, up to this many per asset and refresh. */
  omittedPoolFetches: 8,
} as const;

export interface LivePoolRef {
  address: string;
  dexId: string;
  baseMint: string;
  quoteMint: string;
  poolCreatedAt: number | null;
}

export interface LiveAssetRequest {
  mint: string;
  pools: LivePoolRef[];
}

export interface LiveRequest {
  tf: Timeframe;
  /** Mints whose headline (Jupiter) must be live. */
  tokens: string[];
  /** Assets whose eligible pools must be live. */
  assets: LiveAssetRequest[];
  /** visible page or expanded asset: the same cached values either way (a request never refreshes anything). */
  mode: 'visible' | 'expanded';
  /** Underlying references wanted for these mapped assets (served by the LiveMarket object; ignored by the core). */
  underlying?: UnderlyingMapping[];
  /**
   * The selected DEX families (the scanner's DEX filter): the universe of the pool metrics in the response — each
   * asset's highest single-pool LP fees, volume and Vol/TVL among them. Absent = all three.
   */
  dexes?: string[];
  /**
   * Minimum request.tf LP fees (USD) a pool needs to count (the scanner's MIN LP FEES filter; 0 / absent = no floor):
   * the winners in the response — each DEX's best LP Score pool (bestLpByVenue, bestLp) and the selected-DEX metric
   * winners — are chosen among the pools that reach it (feesByPool; a pool without a fee figure never does). Scores are
   * the published ones, never recomputed.
   */
  minFees?: number;
  /**
   * Timeframe highs and lows for request.tokens: the on-chain part from the price samples (core); the LiveMarket
   * object adds the underlying part for request.underlying. Only the page / detail requests ask (never the ranking pass).
   */
  ranges?: boolean;
  /**
   * Take the newly discovered pools of the requested assets out of the service's "to persist" list (the market tick's
   * structure pass does; a reader's request never does, so a visitor cannot make the cron miss a discovery).
   */
  takeDiscovered?: boolean;
}

export interface LivePool {
  address: string;
  /** Solume DEX id (e.g. meteora, raydium-clmm, orca). */
  dexId: string;
  source: string;
  /** When the source call that produced this snapshot started. */
  at: number;
  /** The source answered (at `at`) but no longer lists this pool. */
  missing: boolean;
  /** Timeframes whose window (from 5-minute history buckets) is not available for this snapshot. */
  missingWindows: Timeframe[];
  /** The 5-minute bucket boundary (unix s) of the Meteora history windows on this snapshot; null = none applied. */
  historyAt?: number | null;
  /** Served from a snapshot older than 60 s (the last successful refresh; see `at`), set by snapshot(). */
  stale?: boolean;
  baseMint: string;
  quoteMint: string;
  volume: Record<Timeframe, number | null>;
  fees: Partial<Record<Timeframe, FeeValue>> | null;
  /** Exact [start, end) behind windows built from the DEX's history buckets (Meteora 5m / 15m / 30m / 6h). */
  windows: Partial<Record<Timeframe, WindowBounds>> | null;
  /** Meteora: trading consistency from the same published history bucket (not a scoring input). */
  activity?: { end: number; counts: Record<number, { known: number; active: number }> } | null;
  liquidityUsd: number | null;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  enrichment: PoolEnrichment | null;
  /**
   * Short windows (5m/1h/6h) measured on-chain for this pool: 'complete' = the
   * value is an exact sum over a fully observed, verified window; 'warming' =
   * observation has not yet spanned the window; 'unverified' = observed but not
   * currently verified against the chain (value null in both cases, never extrapolated).
   */
  windowStatus?: Partial<Record<Timeframe, WindowStatus>>;
  /** For warming on-chain windows: milliseconds observed so far (progress only). */
  windowObserved?: Partial<Record<Timeframe, number>>;
  /** On-chain window fees are already LP-attributable (Orca: exact lp_fee per swap); no LP share to apply. */
  windowLpAttributed?: boolean;
  /** Timeframes served from the last VERIFIED window while the current one is observed / audited (stale-while-revalidate), with why. */
  windowRetained?: Partial<Record<Timeframe, string>>;
  /** For those retained windows: when the kept value was verified (ms) — its interval is in `windows`, never the current one. */
  windowRetainedAt?: Partial<Record<Timeframe, number>>;
  /** In the on-chain observation set, but no short window can be served (its stream is down): not "outside the set". */
  windowDown?: boolean;
}

export interface LiveResponse {
  now: number;
  /**
   * The published pool-state snapshot this response was served from: it changes only when a pool pass or a history
   * pass publishes (rows and rankings together). Two reads with the same generation saw the same rows and scores.
   */
  generation: number;
  tokens: Record<string, LiveToken>;
  pools: Record<string, LivePool>;
  /** Eligible pools a source listed that the request did not (to store as structure). */
  discovered: NormalizedPool[];
  /** With `ranges`: each requested token's price trend for request.tf from the in-memory samples (absent: none held). */
  trends?: Record<string, SparkPoint[]>;
  /** LP Activity Score of the requested pools for request.tf, each ranked within its own DEX family's scoreable live pools. */
  lp: Record<string, LpScore>;
  /**
   * Selected-timeframe LP-attributable fees (USD) of EVERY scoreable pool in the live universe, not just this request's
   * pools: the server-side "minimum LP fees" filter needs the whole universe. Absent = fees unavailable (never estimated
   * here beyond what the score itself uses).
   */
  feesByPool?: Record<string, number>;
  /** Best Meteora LP score per asset and quote (SOL, USDC) for request.tf — unchanged headline / sort semantics. */
  bestLp: Record<string, Partial<Record<QuoteKind, BestPool>>>;
  /** Best LP score per asset, DEX family and quote (each family its own universe; Meteora's entry equals bestLp). */
  bestLpByVenue: Record<string, Record<string, Partial<Record<QuoteKind, BestPool>>>>;
  /** Per DEX family: an LP Score ranking for request.tf is served — current or the previous one while it refreshes (Meteora's entry equals lpReady). */
  lpReadyByVenue: Record<string, boolean>;
  /** Per DEX family: ranked now / previous ranking served while refreshing / warming (never ranked) / expired, and when it was ranked. */
  lpStateByVenue?: Record<string, LpRankingState>;
  /** Per DEX family: scoreable pools that traded in the timeframe (percentile population); below the minimum no score is published. */
  lpUniverseByVenue?: Record<string, number>;
  /**
   * Per asset and quote: the single pool with the highest request.tf pool volume, Vol/TVL (≥ $100 TVL) and LP fees
   * (scoreable pools) among the selected DEXes — each a maximum over individual pools, never a sum or average; the
   * same pool figures the venue maps hold.
   */
  selectedMetrics?: Record<string, Partial<Record<QuoteKind, PoolMetricWinners>>>;
  /** Sort key: per asset, the highest request.tf Vol/TVL among its eligible Meteora pools (live volume, liquidity ≥ $100). */
  volTvl: Record<string, number>;
  /** Sort key: per asset, the sum of the current TVL of its live, displayable Meteora pools (same freshness as the pool rows). */
  liquidity: Record<string, number>;
  /**
   * Sort keys: per asset and quote, the highest request.tf volume among its live, displayable Meteora pools of that
   * quote (SOL = WSOL-quoted, USDC = canonical-USDC-quoted) — the same value the pool rows show, never a sum; absent
   * when the asset has no such pool with a live volume for the timeframe.
   */
  poolVolume: Record<string, Partial<Record<QuoteKind, number>>>;
  /**
   * Sort keys: per asset and quote, the highest request.tf Vol/TVL (pool volume / that pool's current TVL, each pool on
   * its own — never summed volume over summed TVL) among its live, displayable Meteora pools of that quote with ≥ $100
   * of liquidity: the same ratio the pool rows display. A valid 0x is a value; no such pool = absent.
   */
  volTvlByQuote: Record<string, Partial<Record<QuoteKind, number>>>;
  /** Per asset, DEX family and quote: highest live selected-timeframe pool volume, highest per-pool Vol/TVL (≥ $100 TVL) and highest LP-attributable fees (scoreable pools). Venue sorts read these; never compared across DEXes. */
  poolVolumeByVenue?: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
  volTvlByVenue?: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
  lpFeesByVenue?: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
  /** A Meteora ranking for request.tf is served (current, or the previous one while refreshing; otherwise lp / bestLp are empty). */
  lpReady: boolean;
  /** Meteora's pool data is live enough for its pool-data sort keys (liquidity, Vol/TVL); independent of the ranking. */
  poolDataReady?: boolean;
  /** Underlying reference views per mint for request.underlying (absent when the live service has no provider). */
  underlying?: Record<string, UnderlyingView>;
  /** request.tf highs / lows per mint for request.tokens when request.ranges is set (underlying part: LiveMarket object). */
  ranges?: Record<string, PriceRangesView>;
}

/** One metric's winning pool (among one DEX's pools, or the selected DEXes'). */
export interface PoolWinner {
  value: number;
  address: string;
  dexId: string;
}
export interface PoolMetricWinners {
  poolVolume?: PoolWinner;
  volTvl?: PoolWinner;
  lpFees?: PoolWinner;
}

export interface LiveDeps {
  http: HttpClient;
  log: Logger;
  now: () => number;
  /** On-chain short-window values for a pool (Raydium / Orca), when that layer is authoritative. */
  windows?: (address: string, now: number) => OnchainWindowView | null;
  /** Is the pool in the on-chain observation set? A tracked pool without a window view has its stream down. */
  windowTracked?: (address: string) => boolean;
  /**
   * Meteora's central request gate (createMeteoraGate): the history pass (one call per pool and 5-minute bucket) and
   * the listing pass both claim it, so their combined rate is bounded; it backs off on 429 / 5xx. Absent in tests.
   */
  historyGate?: RequestGate & Partial<Pick<AdaptiveGate, 'backoff' | 'ok' | 'spacingMs' | 'stats'>>;
  /** The history pass starts this long after a bucket opens (default LIVE_TIMING.historyDelayMs; tests 0). */
  historyDelayMs?: number;
  /** Tests: tick() waits for the history pass and the rankings too (production lets the paced pass run on). */
  awaitBackground?: boolean;
  /** Minimum percentile population per DEX and timeframe before scores are published (default LP_MIN_UNIVERSE_POOLS; tests lower it). */
  lpMinUniverse?: number;
  /** Largest share of a DEX's on-chain windows still pending for a ranking to count as complete (default LP_PENDING_MAX; tests with a handful of pools raise it). */
  lpPendingMax?: number;
  /** Checkpoint a complete ranking (Durable Object storage); restored with restoreRankings() after a restart. */
  saveRanking?: (r: LpRanking) => Promise<void>;
  /**
   * Store pools the central listing found for a universe asset that the universe did not hold (D1, idempotent), so
   * they survive the next universe reload. Only live pools (liquidity >= $100 or 24 h volume) are passed.
   */
  persistPools?: (pools: NormalizedPool[]) => Promise<void>;
  /**
   * The DEX families switched on (feature flags; default every LP venue). Only these are ranked, checkpointed, restored
   * and reported: a DEX switched off is never ranked from an empty universe, so its stored rankings stay untouched.
   */
  venues?: readonly string[];
}

interface Source {
  id: string;
  /** Live sources in refresh priority order: Meteora first. */
  priority: number;
  handles(dexId: string): boolean;
  kind: 'asset' | 'pools';
  listAsset?(http: HttpClient, mint: string, now: number, interactive: boolean): Promise<NormalizedPool[]>;
  /** 5m / 6h volume and fees from the pool's history buckets. */
  history?(http: HttpClient, address: string, now: number): Promise<MeteoraWindows>;
  /** One pool by address (null = gone), for pools a listing omitted. */
  fetchPool?(http: HttpClient, address: string, now: number): Promise<NormalizedPool | null>;
  /** Every pool of many assets in a few filtered list calls (research capture); `onCall` counts upstream requests. */
  listMints?(http: HttpClient, mints: string[], now: number, onCall?: () => void | Promise<void>): Promise<NormalizedPool[]>;
  refreshPools?(pools: KnownPool[], deps: LiveDeps): Promise<NormalizedPool[]>;
}

export const LIVE_SOURCES: Source[] = [
  {
    id: DLMM.id,
    priority: 0,
    handles: (d) => d === DLMM.dexId,
    kind: 'asset',
    listAsset: (http, mint, now, interactive) => listEligibleMeteoraPools(http, DLMM, mint, now, interactive ? 6_000 : 12_000),
    history: (http, address, now) => fetchHistoryWindows(http, DLMM, address, now),
    fetchPool: (http, address, now) => fetchMeteoraPool(http, DLMM, address, now),
    listMints: (http, mints, now, onCall) => listMeteoraPoolsForMints(http, DLMM, mints, now, onCall),
  },
  {
    id: DAMM_V2.id,
    priority: 0,
    handles: (d) => d === DAMM_V2.dexId,
    kind: 'asset',
    listAsset: (http, mint, now, interactive) => listEligibleMeteoraPools(http, DAMM_V2, mint, now, interactive ? 6_000 : 12_000),
    history: (http, address, now) => fetchHistoryWindows(http, DAMM_V2, address, now),
    fetchPool: (http, address, now) => fetchMeteoraPool(http, DAMM_V2, address, now),
    listMints: (http, mints, now, onCall) => listMeteoraPoolsForMints(http, DAMM_V2, mints, now, onCall),
  },
  {
    id: DLMM_PRO.id,
    priority: 0,
    handles: (d) => d === DLMM_PRO.dexId,
    kind: 'asset',
    listAsset: (http, mint, now, interactive) => listEligibleMeteoraPools(http, DLMM_PRO, mint, now, interactive ? 6_000 : 12_000),
    history: (http, address, now) => fetchHistoryWindows(http, DLMM_PRO, address, now),
    fetchPool: (http, address, now) => fetchMeteoraPool(http, DLMM_PRO, address, now),
    listMints: (http, mints, now, onCall) => listMeteoraPoolsForMints(http, DLMM_PRO, mints, now, onCall),
  },
  {
    id: raydiumPoolSource.id,
    priority: 1,
    handles: (d) => raydiumPoolSource.refreshes({ dexId: d }),
    kind: 'pools',
    refreshPools: (pools, deps) => raydiumPoolSource.refreshPools(pools, { http: deps.http, log: deps.log, now: deps.now }),
  },
  {
    id: orcaPoolSource.id,
    priority: 1,
    handles: (d) => orcaPoolSource.refreshes({ dexId: d }),
    kind: 'pools',
    refreshPools: (pools, deps) => orcaPoolSource.refreshPools(pools, { http: deps.http, log: deps.log, now: deps.now }),
  },
];

/** The live source for a DEX id, or null when no free source measures that DEX. */
export function liveSourceFor(dexId: string): Source | null {
  return LIVE_SOURCES.find((s) => s.handles(dexId)) ?? null;
}

/** Spacing between calls to one provider (Jupiter keyless ≈ 0.5 req/s per IP). */
export function createSpacingGate(minSpacingMs: number, now: () => number = Date.now): RequestGate {
  return createMeteoraGate(minSpacingMs, minSpacingMs, now);
}

/** A spacing gate that slows down when the provider pushes back and eases back once it answers normally again. */
export interface AdaptiveGate extends RequestGate {
  /** The provider rate-limited (429: wait at least retryAfterMs, double the spacing) or failed (5xx / timeout: ×1.5). */
  backoff(kind: 'rate-limited' | 'failed', retryAfterMs?: number): void;
  /** A normal answer: after `relaxAfter` in a row the spacing halves back towards its base. */
  ok(): void;
  readonly spacingMs: number;
  readonly stats: { rateLimited: number; failed: number; maxSpacingMs: number };
}

/**
 * Meteora's request gate (one per LiveMarket object): every central Meteora call — history pass, listing pass, omitted
 * pool re-fetches — claims a slot, so their combined rate is bounded by one gate. Starts at `baseMs` between calls;
 * a 429 doubles the spacing (up to `maxMs`) and holds every caller until Retry-After (capped at 30 s) has passed; a
 * 5xx or timeout widens it by half; 20 normal answers in a row halve it back towards the base.
 */
export function createMeteoraGate(baseMs: number, maxMs: number, now: () => number = Date.now, relaxAfter = 20): AdaptiveGate {
  let next = 0;
  let granted = 0;
  let spacing = baseMs;
  let streak = 0;
  const stats = { rateLimited: 0, failed: 0, maxSpacingMs: baseMs };
  return {
    get granted() {
      return granted;
    },
    get spacingMs() {
      return spacing;
    },
    stats,
    async acquire() {
      const t = now();
      const wait = Math.max(0, next - t);
      next = Math.max(t, next) + spacing;
      granted++;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    },
    backoff(kind, retryAfterMs) {
      streak = 0;
      if (kind === 'rate-limited') {
        stats.rateLimited++;
        spacing = Math.min(maxMs, spacing * 2);
        next = Math.max(next, now() + Math.min(30_000, Math.max(0, retryAfterMs ?? 0)));
      } else {
        stats.failed++;
        spacing = Math.min(maxMs, Math.ceil(spacing * 1.5));
      }
      stats.maxSpacingMs = Math.max(stats.maxSpacingMs, spacing);
    },
    ok() {
      if (spacing === baseMs) return;
      if (++streak >= relaxAfter) {
        streak = 0;
        spacing = Math.max(baseMs, Math.floor(spacing / 2));
      }
    },
  };
}

interface HistoryJob {
  source: Source;
  address: string;
  attempts: number;
  nextAt: number;
}

export class LiveMarketCore {
  /** Token-market snapshots: written only by the central token scheduler (token-scheduler.ts), read by requests. */
  readonly tokens = new Map<string, LiveToken>();
  /** One price sample per token refresh (written by the token scheduler): the on-chain timeframe high / low reads them. */
  readonly samples = new PriceSampleStore();
  readonly pools = new Map<string, LivePool>();
  /** Per asset and source: when that source last answered for the asset. */
  readonly sourceAt = new Map<string, Map<string, number>>();
  private readonly inflight = new Map<string, Promise<void>>();
  private discovered = new Map<string, NormalizedPool>();
  /** Every displayable eligible pool of the DEXes switched on, per asset (from D1): what the central jobs keep current. */
  private universe: LiveAssetRequest[] | null = null;
  private poolPassRunning: Promise<void> | null = null;
  /** Last central pool pass: assets refreshed per source and how long it took (diagnostics). */
  private poolPass: { at: number; ms: number; refreshed: Record<string, number>; failed: number } | null = null;
  /** Each Meteora pool's last listing as the source reported it (history windows are applied to a copy). */
  private readonly listed = new Map<string, { pool: NormalizedPool; at: number }>();
  /** Meteora history per pool: the windows of the newest bucket fetched (every reader uses this one cached result). */
  private readonly historyCache = new Map<string, { boundary: number; w: MeteoraWindows; at: number }>();
  /**
   * The bucket windows the pool rows show (5M / 15M / 30M / 6H): the entries of the last COMPLETE history pass. A pass
   * in progress fills historyCache only; when it completes, its entries are published here, every row switches to the
   * new bucket and the bucket timeframes are re-ranked in the same step — so a row's figures and the score beside it
   * always describe the same 5-minute bucket (never a new bucket's $0 next to the previous bucket's score).
   */
  private readonly historyPublished = new Map<string, { boundary: number; w: MeteoraWindows; at: number }>();
  /** The bucket (boundary, unix s) of historyPublished: what the bucket rows show and the bucket rankings describe. */
  private publishedBoundary: number | null = null;
  /** Pools asked in the published bucket's pass without an answer: shown with the previous bucket, never ranked for this one. */
  private publishedFailed = new Set<string>();
  /**
   * A pool pass in progress writes here, not to `pools` / `listed`: requests keep reading the last published state
   * until the pass ends, then everything it fetched is published at once and every ranking is recomputed in the same
   * synchronous step (publish()), so no request ever sees half a pass or rows newer than the scores beside them.
   */
  private staging: { pools: Map<string, LivePool>; listed: Map<string, { pool: NormalizedPool; at: number }>; gone: Set<string> } | null = null;
  /** Bumped by every publish(): the snapshot a response was served from. */
  private generation = 0;
  /** Each pool as requests and rankings see it at the last publish (on-chain windows overlaid at that instant). */
  private readonly view = new Map<string, LivePool>();
  /** Last publish (diagnostics): when, why, how long ranking took. */
  private lastPublish: { at: number; generation: number; reason: 'pools' | 'history'; rankMs: number } | null = null;
  /** The history pass of the current bucket: pools still to ask (retries included). */
  private historyPass: { boundary: number; jobs: HistoryJob[]; startedAt: number; total: number; asked?: string[] } | null = null;
  private historyRunning: Promise<void> | null = null;
  private readonly historyStats = { requests: 0, failures: 0, lagging: 0, rateLimited: 0, retried: 0, unanswered: 0, lastCompleteAt: null as number | null, lastBoundary: null as number | null, lastPassMs: null as number | null, lastPassPools: 0, lastPassUnanswered: 0 };
  /** Pools the central listing found for universe assets and added to the universe at once (stored to D1 when persistPools is set). */
  private readonly adoptStats = { adopted: 0, persisted: 0, persistFailures: 0, lastAt: null as number | null };

  constructor(private readonly deps: LiveDeps) {}

  /** LP venues switched on, in LP_VENUES order. */
  private get venues(): readonly string[] {
    const on = this.deps.venues;
    return on ? LP_VENUES.filter((f) => on.includes(f)) : LP_VENUES;
  }

  /**
   * Serve a request from what the central jobs cached. Never an upstream call: nothing is fetched, refreshed or waited
   * for, whatever the request asks and however many readers there are.
   */
  async request(req: LiveRequest): Promise<LiveResponse> {
    return this.snapshot(req);
  }

  /**
   * The central jobs, one pass (LiveMarket alarm loop): pool state when due (every 30 s; published with fresh rankings
   * when the pass ends), then the Meteora history pass of the current bucket (paced; left running in the background;
   * published with fresh rankings when it completes). Returns ms until the next pass.
   */
  async tick(): Promise<number> {
    await this.refreshPools();
    const history = this.runHistoryPass();
    if (this.deps.awaitBackground) await history;
    return LIVE_TIMING.rankingCheckMs;
  }

  /**
   * Everything at once, now (tests and maintenance): pool state of every universe asset, then the whole history pass
   * of the current bucket without its start delay — each published (rows and rankings together) as it ends.
   */
  async refreshAll(): Promise<void> {
    await this.refreshPools(true);
    await this.runHistoryPass(true);
  }

  /**
   * Publish pool state: every pool and listing a pass staged replaces the served ones, each Meteora row takes the
   * published history bucket, on-chain windows are overlaid once for this instant, and EVERY timeframe is re-ranked
   * from exactly that state — one synchronous step, so no request can observe rows and scores from different moments.
   * Ranking is in-memory only (checkpoints stay throttled to rankingPersistMs); nothing is fetched.
   */
  private publish(reason: 'pools' | 'history', now = this.deps.now()): void {
    // A history pass completing while a pool pass is still running publishes the new bucket over the last PUBLISHED
    // listings; the pool pass in progress stays staged and takes the new bucket when it publishes.
    const st = reason === 'pools' ? this.staging : null;
    if (reason === 'pools') this.staging = null;
    if (st) {
      for (const [address, p] of st.pools) this.pools.set(address, p);
      for (const [address, l] of st.listed) this.listed.set(address, l);
      for (const address of st.gone) this.listed.delete(address);
    }
    // Meteora rows: the latest published listing with the published bucket's history windows applied.
    for (const [address, l] of this.listed) this.pools.set(address, this.derive(l.pool, l.at));
    this.view.clear();
    if (this.deps.windows) for (const [address, p] of this.pools) this.view.set(address, this.withWindows(p, now));
    this.generation++;
    this.lpCache.clear();
    const t0 = Date.now();
    try {
      for (const tf of TIMEFRAMES) this.rankNow(tf, now);
    } catch (err) {
      this.deps.log.warn('lp.ranking_failed', { error: errorMessage(err) });
    }
    this.lastPublish = { at: now, generation: this.generation, reason, rankMs: Date.now() - t0 };
    this.rankingPass = { at: now, ms: this.lastPublish.rankMs, tfs: [...TIMEFRAMES], refreshed: this.poolPass?.refreshed ?? {} };
  }

  /**
   * A token's price trend for a timeframe from its samples (≤ 36 points, each at its fetch time). Cached until a new
   * sample arrives or the window moves into the next downsampling bucket (timeframe / 36), so page reads do not
   * re-downsample a day of samples per token; the points themselves are never altered or extended.
   */
  private trendOf(mint: string, tf: Timeframe, now: number): SparkPoint[] | null {
    const s = this.samples.samples(mint);
    if (s.length === 0) return null;
    const key = `${s[s.length - 1]![0]}:${s.length}:${Math.floor(now / (TIMEFRAME_MS[tf] / 36))}`;
    const hit = this.trendCache.get(`${mint}:${tf}`);
    if (hit && hit.key === key) return hit.points;
    const points = sparklineFor(windowSlice(s, now - TIMEFRAME_MS[tf], now + 60_000) as SparkPoint[], tf, now);
    this.trendCache.set(`${mint}:${tf}`, { key, points });
    return points;
  }

  private readonly trendCache = new Map<string, { key: string; points: SparkPoint[] }>();

  /** A pool as requests and rankings see it: the state published last, on-chain windows as overlaid at that publish. */
  private viewOf(p: LivePool): LivePool {
    return this.view.get(p.address) ?? p;
  }

  /** The pool-state writes of the pass in progress go to its staging area; outside a pass, straight to the served maps. */
  private poolTarget(): Map<string, LivePool> {
    return this.staging?.pools ?? this.pools;
  }

  /**
   * Central pool state: every universe asset on every live source whose last answer is older than the cadence (all of
   * them with `force`), over the DEXes' own free HTTP APIs — Meteora by its batched listing, Raydium / Orca (when
   * switched on) by their batched pool endpoints. Never RPC. One pass at a time.
   */
  refreshPools(force = false): Promise<void> {
    if (!this.universe) return Promise.resolve();
    if (this.poolPassRunning) return this.poolPassRunning;
    const universe = this.universe;
    const t0 = this.deps.now();
    const refreshed: Record<string, number> = {};
    let failed = 0;
    // Everything this pass fetches is staged and published at once when it ends (see publish()).
    this.staging = { pools: new Map(), listed: new Map(), gone: new Set() };
    const run = Promise.allSettled(
      LIVE_SOURCES.map(async (s) => {
        const due = universe.filter((a) => a.pools.some((p) => s.handles(p.dexId)) && (force || (this.sourceAt.get(a.mint)?.get(s.id) ?? 0) <= t0 - LIVE_TIMING.universeRefreshAfterMs));
        if (due.length === 0) return;
        refreshed[s.id] = due.length;
        if (s.listMints) failed += await this.refreshMints(s, due, () => undefined);
        else if (s.refreshPools) {
          const refs = new Map(due.flatMap((a) => a.pools.filter((p) => s.handles(p.dexId)).map((ref) => [ref.address, { ref, mint: a.mint }] as const)));
          await this.once(`${s.id}:pools`, () => this.refreshPoolsOf(s, refs));
        }
      }),
    ).then(() => {
      if (Object.keys(refreshed).length > 0) this.poolPass = { at: t0, ms: this.deps.now() - t0, refreshed, failed };
      // A pass that refreshed nothing (nothing due) changes nothing: no publish, the rankings keep their time.
      if (Object.keys(refreshed).length > 0) this.publish('pools');
      else this.staging = null;
    });
    this.poolPassRunning = run.finally(() => {
      this.poolPassRunning = null;
    });
    return this.poolPassRunning;
  }

  /** Assets whose tracked pools traded in the last hour / 24 hours (the token scheduler's priority hint). */
  poolActivity(now = this.deps.now()): Map<string, '1h' | '24h'> {
    const out = new Map<string, '1h' | '24h'>();
    for (const p of this.pools.values()) {
      if (p.missing || now - p.at > POOL_STALE_MAX_MS) continue;
      const mint = QUOTES.has(p.baseMint) ? p.quoteMint : p.baseMint;
      if ((p.volume['1h'] ?? 0) > 0) out.set(mint, '1h');
      else if ((p.volume['24h'] ?? 0) > 0 && !out.has(mint)) out.set(mint, '24h');
    }
    return out;
  }

  /**
   * Research capture (every 5 minutes): the central jobs keep the universe current, so nothing is fetched here — the
   * capture reads the same cache as any request. Reports how current it is.
   */
  async refreshForResearch(): Promise<{ assets: number; tokens: number; refreshedAssets: number; calls: number; ms: number }> {
    const now = this.deps.now();
    const assets = this.universe?.length ?? 0;
    const tokens = (this.universe ?? []).filter((a) => (this.tokens.get(a.mint)?.freshUntil ?? 0) >= now).length;
    const fresh = (this.universe ?? []).filter((a) => a.pools.some((p) => (this.pools.get(p.address)?.at ?? 0) >= now - LIVE_MAX_AGE_MS)).length;
    return { assets, tokens, refreshedAssets: fresh, calls: 0, ms: 0 };
  }

  /**
   * Batched Meteora refresh of many assets: store their eligible pools (with the cached history windows of the current
   * bucket, else the previous one), re-fetch known pools the listing omitted (bounded). No history call here: that is
   * the history pass. Returns the number of failed list calls.
   */
  private async refreshMints(s: Source, assets: LiveAssetRequest[], onCall: () => void): Promise<number> {
    let failed = 0;
    const gate = this.deps.historyGate;
    // Every listing HTTP call (each page of each side) claims Meteora's shared gate. Only an actual gate is awaited: an
    // awaited no-op would yield and let another DEX's pass start first.
    const paced = gate
      ? async () => {
          onCall();
          await gate.acquire();
        }
      : onCall;
    for (const part of chunk(assets, MINTS_PER_LIST_CALL)) {
      const at = this.deps.now();
      let listed: NormalizedPool[];
      try {
        listed = await s.listMints!(this.deps.http, part.map((a) => a.mint), at, paced);
        gate?.ok?.();
      } catch (err) {
        failed++;
        this.pushBack(err);
        this.deps.log.warn('live.batch_list_failed', { source: s.id, mints: part.length, error: errorMessage(err) });
        continue; // the previous snapshots stay (served as stale with their fetch time); nothing is blanked
      }
      const adopted: NormalizedPool[] = [];
      for (const asset of part) {
        const { mint, pools } = asset;
        const refs = pools.filter((r) => s.handles(r.dexId));
        const known = new Set(refs.map((r) => r.address));
        const mine = listed.filter((p) => eligibleQuote({ baseMint: p.base.mint, quoteMint: p.quote.mint, dexId: p.dexId }, mint) !== null);
        for (const p of mine) {
          this.storeListed(p, at);
          if (known.has(p.address)) continue;
          this.discovered.set(p.address, p);
          // A new live pool of a universe asset joins the universe now (refreshed, history pass, ranked by the existing
          // rules) and is stored, instead of waiting for discovery and the next universe reload. Dust is not adopted.
          if (!isLivePool(p)) continue;
          asset.pools.push({ address: p.address, dexId: p.dexId, baseMint: p.base.mint, quoteMint: p.quote.mint, poolCreatedAt: p.poolCreatedAt });
          adopted.push(p);
        }
        const listedSet = new Set(mine.map((p) => p.address));
        const omitted = refs.filter((r) => !listedSet.has(r.address)).slice(0, LIVE_TIMING.omittedPoolFetches);
        await mapWithConcurrency(omitted, 3, async (r) => {
          try {
            if (gate) await gate.acquire();
            onCall();
            const p = await s.fetchPool!(this.deps.http, r.address, at);
            gate?.ok?.();
            if (p === null) this.storeMissing(r, s.id, at);
            else this.storeListed(p, at);
          } catch (err) {
            this.pushBack(err);
            this.deps.log.warn('live.pool_refetch_failed', { source: s.id, pool: r.address, error: errorMessage(err) });
          }
        });
        this.markSource(mint, s.id, at);
      }
      if (adopted.length > 0) {
        const stored = this.adopt(adopted, at);
        if (this.deps.awaitBackground) await stored; // tests: deterministic; production stores in the background
      }
    }
    return failed;
  }

  /**
   * Tell Meteora's gate that a call failed: a 429 holds every Meteora caller for the provider's Retry-After (5 s when
   * it sent none; capped at 30 s by the gate) and doubles the spacing; a 5xx, 408 or network error widens it by half.
   * A 4xx answer about one pool (404 …) is not pressure and changes nothing. Returns whether it was a rate limit.
   */
  private pushBack(err: unknown): boolean {
    const gate = this.deps.historyGate;
    if (err instanceof RateLimitedError) {
      gate?.backoff?.('rate-limited', err.hintedMs ?? 5_000);
      return true;
    }
    if (err instanceof ProviderError && err.status === 429) {
      gate?.backoff?.('rate-limited', 5_000);
      return true;
    }
    if (!(err instanceof ProviderError) || err.status === null || err.status >= 500 || err.status === 408) gate?.backoff?.('failed');
    return false;
  }

  /** Newly adopted universe pools: counted, and stored to D1 in the background (a failure is retried after the next universe reload). */
  private adopt(pools: NormalizedPool[], at: number): Promise<void> {
    this.adoptStats.adopted += pools.length;
    this.adoptStats.lastAt = at;
    this.deps.log.info('live.pools_adopted', { pools: pools.map((p) => p.address) });
    if (!this.deps.persistPools) return Promise.resolve();
    return this.deps
      .persistPools(pools)
      .then(() => {
        this.adoptStats.persisted += pools.length;
      })
      .catch((err: unknown) => {
        this.adoptStats.persistFailures++;
        this.deps.log.warn('live.pools_persist_failed', { pools: pools.length, error: errorMessage(err) });
      });
  }

  /** A Meteora listing as reported: kept (staged during a pass) and turned into a row with the published history at publish. */
  private storeListed(p: NormalizedPool, at: number) {
    if (this.staging) {
      this.staging.listed.set(p.address, { pool: p, at });
      this.staging.gone.delete(p.address);
      return;
    }
    this.listed.set(p.address, { pool: p, at });
    this.pools.set(p.address, this.derive(p, at));
    this.lpCache.clear();
  }

  /**
   * A Meteora row: the listing with the PUBLISHED history bucket's windows applied to a copy — the current bucket's
   * once its pass is complete, the previous bucket's (its bounds say so, and the bucket rankings read "refreshing")
   * while the pass runs, never older.
   */
  private derive(p: NormalizedPool, at: number): LivePool {
    const h = this.historyPublished.get(p.address);
    const boundary = historyRange(this.deps.now()).boundary;
    const usable = h !== undefined && h.boundary >= boundary - BUCKET_S;
    const pool = usable ? structuredClone(p) : p;
    if (usable) applyMeteoraWindows(pool, h.w);
    const missing = HISTORY_TFS.filter((tf) => pool.market !== null && pool.market.volume[tf] === null);
    return this.toLive(pool, at, missing, usable ? h.boundary : null);
  }

  /**
   * The Meteora history pass of the current 5-minute bucket: one call per universe pool that traded in the last 24 h
   * (pools idle over the last hour / day get 0 from the listing, no call), those that traded in the last hour first,
   * paced by historyGate from historyDelayMs after the bucket opens (at once when nothing is cached yet, or `now`).
   * A response serves 5M / 15M / 30M / 6H together and is cached for the bucket; a pool whose newest bucket is not
   * served yet is asked again after historyRetryMs (up to historyAttempts). Runs once per bucket, one pass at a time.
   */
  runHistoryPass(now = false): Promise<void> {
    if (!this.universe) return Promise.resolve();
    if (this.historyRunning) return this.historyRunning;
    const t = this.deps.now();
    const boundary = historyRange(t).boundary;
    if (!now && this.historyCache.size > 0 && t < boundary * 1000 + (this.deps.historyDelayMs ?? LIVE_TIMING.historyDelayMs)) return Promise.resolve();
    if (this.historyPass?.boundary !== boundary) {
      const jobs: (HistoryJob & { active: boolean })[] = [];
      for (const a of this.universe) {
        for (const r of a.pools) {
          const s = liveSourceFor(r.dexId);
          const l = this.listed.get(r.address);
          if (!s?.history || !l?.pool.market) continue;
          const v = l.pool.market.volume;
          if (!((v['24h'] ?? 0) > 0)) continue;
          jobs.push({ source: s, address: r.address, attempts: 0, nextAt: 0, active: (v['1h'] ?? 0) > 0 });
        }
      }
      jobs.sort((x, y) => Number(y.active) - Number(x.active));
      this.historyPass = { boundary, jobs, startedAt: t, total: jobs.length, asked: jobs.map((j) => j.address) };
      // No pool traded in the last 24 h: the bucket's windows are all 0 from the listings — complete at once.
      if (jobs.length === 0) this.completeHistoryPass(boundary, t);
    }
    const pass = this.historyPass!;
    if (pass.jobs.length === 0) return Promise.resolve();
    const run = (async () => {
      while (pass.jobs.length > 0 && historyRange(this.deps.now()).boundary === boundary) {
        const at = this.deps.now();
        const job = pass.jobs.find((j) => j.nextAt <= at);
        if (!job) break; // only retries left, not due yet: the next pass resumes them
        await this.deps.historyGate?.acquire();
        const fetchedAt = this.deps.now();
        let w: MeteoraWindows | null = null;
        try {
          this.historyStats.requests++;
          w = await job.source.history!(this.deps.http, job.address, fetchedAt);
          this.deps.historyGate?.ok?.();
        } catch (err) {
          this.historyStats.failures++;
          if (this.pushBack(err)) this.historyStats.rateLimited++;
          this.deps.log.warn('live.history_failed', { source: job.source.id, pool: job.address, error: errorMessage(err) });
        }
        job.attempts++;
        if (w && w.m5 && historyRange(fetchedAt).boundary === boundary) {
          // Held until the whole pass completes (completeHistoryPass publishes every pool's new bucket at once).
          this.historyCache.set(job.address, { boundary, w, at: fetchedAt });
          pass.jobs.splice(pass.jobs.indexOf(job), 1);
        } else {
          if (w && !w.m5) this.historyStats.lagging++;
          if (job.attempts >= LIVE_TIMING.historyAttempts) {
            pass.jobs.splice(pass.jobs.indexOf(job), 1);
            this.historyStats.unanswered++;
          } else {
            this.historyStats.retried++;
            // "Everything at once, now" (tests, maintenance): retry at once so the pass completes and the bucket is
            // published; the alarm loop waits historyRetryMs for a bucket Meteora has not served yet.
            job.nextAt = now ? this.deps.now() : this.deps.now() + LIVE_TIMING.historyRetryMs;
          }
        }
      }
      if (pass.jobs.length === 0 && this.historyStats.lastBoundary !== boundary) this.completeHistoryPass(boundary, pass.startedAt);
    })().catch((err: unknown) => this.deps.log.warn('live.history_pass_failed', { error: errorMessage(err) }));
    this.historyRunning = run.finally(() => {
      this.historyRunning = null;
    });
    return this.historyRunning;
  }

  /** A bucket's history is in (or none was needed): rank the bucket timeframes now, from that one consistent bucket. */
  private completeHistoryPass(boundary: number, startedAt: number) {
    const done = this.deps.now();
    this.historyStats.lastBoundary = boundary;
    this.historyStats.lastCompleteAt = done;
    this.historyStats.lastPassMs = done - startedAt;
    this.historyStats.lastPassPools = this.historyPass?.total ?? 0;
    for (const [address, h] of this.historyCache) if (h.boundary < boundary - BUCKET_S) this.historyCache.delete(address);
    // Publish the bucket: every pool fetched in this pass switches to it now (a pool whose fetch failed keeps the
    // previous bucket's windows, labelled by their bounds and never ranked for this bucket; anything older is dropped),
    // then publish() re-derives every row and re-ranks every timeframe in the same step.
    for (const [address, h] of this.historyCache) if (h.boundary === boundary) this.historyPublished.set(address, h);
    for (const [address, h] of this.historyPublished) if (h.boundary < boundary - BUCKET_S) this.historyPublished.delete(address);
    this.publishedFailed = new Set(this.historyPass?.boundary === boundary ? (this.historyPass.asked ?? []).filter((a) => this.historyCache.get(a)?.boundary !== boundary) : []);
    this.historyStats.lastPassUnanswered = this.publishedFailed.size;
    this.publishedBoundary = boundary;
    this.publish('history', done);
  }

  /** The LP score universe (all displayable eligible pools of live sources, per asset), reloaded from D1 by the caller. */
  setUniverse(assets: LiveAssetRequest[]) {
    this.universe = assets;
    this.lpCache.clear();
  }

  hasUniverse(): boolean {
    return this.universe !== null;
  }

  /** Universe assets (mint + pools) as loaded, for the research capture. */
  universeAssets(): LiveAssetRequest[] {
    return this.universe ?? [];
  }

  /**
   * Assets currently looked at (on-chain observation priority). Requests register no interest any more — what readers
   * look at never changes what is fetched — so this is always empty and the collector selects by market ranking.
   */
  interest(): { expanded: string[]; visible: string[] } {
    return { expanded: [], visible: [] };
  }

  hasInterest(): boolean {
    return false;
  }

  /** One in-flight refresh per key; later callers share it. */
  private once(key: string, run: () => Promise<void>): Promise<void> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = run()
      .catch((err: unknown) => this.deps.log.warn('live.refresh_failed', { key, error: errorMessage(err) }))
      .finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** Raydium / Orca: one batched refresh of these pools (their own HTTP API); a pool the DEX no longer returns is gone. */
  private async refreshPoolsOf(s: Source, refs: ReadonlyMap<string, { ref: LivePoolRef; mint: string }>): Promise<void> {
    if (refs.size === 0) return;
    const at = this.deps.now();
    const known: KnownPool[] = [...refs.values()].map(({ ref }) => ({ address: ref.address, dexId: ref.dexId, baseMint: ref.baseMint, quoteMint: ref.quoteMint, poolCreatedAt: ref.poolCreatedAt }));
    const fresh = await s.refreshPools!(known, this.deps);
    const got = new Set<string>();
    for (const p of fresh) {
      if (!refs.has(p.address)) continue;
      this.store(p, at, []);
      got.add(p.address);
    }
    for (const [address, { ref }] of refs) if (!got.has(address)) this.storeMissing(ref, s.id, at);
    for (const mint of new Set([...refs.values()].map((r) => r.mint))) this.markSource(mint, s.id, at);
  }

  private store(p: NormalizedPool, at: number, missingWindows: Timeframe[], historyAt: number | null = null) {
    if (!this.staging) this.lpCache.clear();
    this.poolTarget().set(p.address, this.toLive(p, at, missingWindows, historyAt));
  }

  private toLive(p: NormalizedPool, at: number, missingWindows: Timeframe[], historyAt: number | null): LivePool {
    const m = p.market;
    return {
      address: p.address,
      dexId: p.dexId,
      source: p.source,
      at,
      missing: false,
      missingWindows,
      historyAt,
      baseMint: p.base.mint,
      quoteMint: p.quote.mint,
      volume: m ? { ...m.volume } : { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      fees: m?.fees ?? null,
      windows: m?.windows ?? null,
      ...(m?.activity ? { activity: m.activity } : {}),
      liquidityUsd: m?.liquidityUsd ?? null,
      basePriceUsd: m?.basePriceUsd ?? null,
      quotePriceUsd: m?.quotePriceUsd ?? null,
      enrichment: p.enrichment ?? null,
    };
  }

  private storeMissing(r: LivePoolRef, source: string, at: number) {
    // A pool the DEX no longer lists: its listing is dropped too, so the next publish cannot re-derive a row from it.
    if (this.staging) {
      this.staging.listed.delete(r.address);
      this.staging.gone.add(r.address);
    } else {
      this.listed.delete(r.address);
      this.lpCache.clear();
    }
    this.poolTarget().set(r.address, {
      address: r.address,
      dexId: r.dexId,
      source,
      at,
      missing: true,
      missingWindows: [],
      baseMint: r.baseMint,
      quoteMint: r.quoteMint,
      volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      fees: null,
      windows: null,
      liquidityUsd: null,
      basePriceUsd: null,
      quotePriceUsd: null,
      enrichment: null,
    });
  }

  private markSource(mint: string, source: string, at: number) {
    const m = this.sourceAt.get(mint) ?? new Map<string, number>();
    m.set(source, at);
    this.sourceAt.set(mint, m);
  }

  /**
   * What the cache holds for a request: each token's latest snapshot from the active provider (with its fetch time and
   * freshness), each pool's latest snapshot up to 15 minutes old (marked stale after 60 s). LP scores and the pool
   * metric maps come from fresh (≤ 60 s) pool state and the published rankings only.
   */
  snapshot(req: LiveRequest): LiveResponse {
    const now = this.deps.now();
    const tokens: Record<string, LiveToken> = {};
    for (const m of req.tokens) {
      const t = this.tokens.get(m);
      if (t) tokens[m] = t;
    }
    const pools: Record<string, LivePool> = {};
    // Rows as published (on-chain windows overlaid at that publish, the same values the rankings read).
    const served = (s: LivePool): LivePool => {
      const v = this.viewOf(s);
      return now - s.at > LIVE_MAX_AGE_MS ? { ...v, stale: true } : v;
    };
    for (const a of req.assets) {
      for (const p of a.pools) {
        const s = this.pools.get(p.address);
        if (s && now - s.at <= POOL_STALE_MAX_MS) pools[p.address] = served(s);
      }
    }
    const wanted = new Set(req.assets.map((a) => a.mint));
    const discovered = [...this.discovered.values()].filter((p) => wanted.has(p.base.mint) || wanted.has(p.quote.mint));
    if (req.takeDiscovered) for (const p of discovered) this.discovered.delete(p.address);
    // Newly discovered pools are live too.
    for (const p of discovered) {
      const s = this.pools.get(p.address);
      if (s && now - s.at <= POOL_STALE_MAX_MS) pools[p.address] = served(s);
    }
    // LP scores for the selected timeframe, ranked against the whole live universe (not this request's subset).
    const universe = this.lpUniverse(req.tf, now);
    const lp: Record<string, LpScore> = {};
    for (const a of Object.keys(pools)) {
      const sc = universe.scores.get(a);
      if (sc) lp[a] = sc;
    }
    // The selected DEXes' pool metrics: each asset's highest single-pool figures among them (the other DEXes' pools never
    // enter). LP Score has no cross-DEX ranking: the API takes the highest venue score among the selected DEXes.
    const scope = canonicalVenues((req.dexes ?? this.venues).filter((f) => this.venues.includes(f)));
    const selected = scope.length > 0 ? scope : [...this.venues];
    // Every scoreable pool's LP fee for the timeframe (independent of whether its DEX's score is published).
    const feesByPool = universe.feesByPool;
    // Pool-level filter (MIN LP FEES): winners are chosen among the pools that reach it — filter, then the highest
    // existing figure / venue score; the scores themselves are the published ones.
    const minFees = req.minFees ?? 0;
    const eligible = (address: string) => minFees <= 0 || (feesByPool[address] ?? -1) >= minFees;
    const selectedMetrics: Record<string, Partial<Record<QuoteKind, PoolMetricWinners>>> = {};
    const inScope = new Set<string>(selected);
    for (const e of universe.metricEntries) {
      if (!inScope.has(e.family) || !eligible(e.address)) continue;
      const m = ((selectedMetrics[e.mint] ??= {})[e.quote] ??= {});
      const cur = m[e.metric];
      if (!cur || e.value > cur.value) m[e.metric] = { value: e.value, address: e.address, dexId: e.dexId };
    }
    const bestByVenue = minFees > 0 ? this.bestByVenueWhere(req.tf, now, eligible) : universe.bestByVenue;
    const bestLp = minFees > 0 ? Object.fromEntries(Object.entries(bestByVenue).flatMap(([mint, byFamily]) => (byFamily[LP_UNIVERSE_FAMILY] ? [[mint, byFamily[LP_UNIVERSE_FAMILY]]] : []))) : universe.best;
    // Timeframe highs / lows of the requested tokens from the observed price samples (the rolling window ends now).
    let ranges: Record<string, PriceRangesView> | undefined;
    // …and their price trends from the SAME samples (each at the time its token snapshot was fetched; the newest one is
    // the headline price), downsampled to ≤ 36 points, never extended to "now" or padded with a synthetic point.
    let trends: Record<string, SparkPoint[]> | undefined;
    if (req.ranges) {
      ranges = {};
      trends = {};
      for (const m of req.tokens) {
        ranges[m] = { onchain: this.samples.range(m, now - TIMEFRAME_MS[req.tf], now, now), underlying: null };
        const tr = this.trendOf(m, req.tf, now);
        if (tr) trends[m] = tr;
      }
    }
    return {
      now,
      generation: this.generation,
      tokens,
      pools,
      ...(ranges ? { ranges } : {}),
      ...(trends ? { trends } : {}),
      discovered,
      lp,
      feesByPool,
      bestLp,
      bestLpByVenue: bestByVenue,
      lpReadyByVenue: universe.readyByVenue,
      lpStateByVenue: universe.stateByVenue,
      lpUniverseByVenue: universe.universeByVenue,
      selectedMetrics,
      volTvl: universe.turnover,
      liquidity: universe.liquidity,
      poolVolume: universe.poolVolume,
      volTvlByQuote: universe.volTvlByQuote,
      poolVolumeByVenue: universe.poolVolumeByVenue,
      volTvlByVenue: universe.volTvlByVenue,
      lpFeesByVenue: universe.lpFeesByVenue,
      lpReady: universe.ready,
      poolDataReady: universe.poolDataReady,
    };
  }

  /**
   * Overlay on-chain 5m/1h/6h volume and fees on a native snapshot (whose 24 h
   * values stay the DEX's own). Both are ≤ 60 s old: the snapshot by its at,
   * the windows because they are only served while the stream is healthy.
   */
  private withWindows(s: LivePool, now: number): LivePool {
    if (!this.deps.windows || s.missing) return s;
    const w = this.deps.windows(s.address, now);
    if (!w) return this.deps.windowTracked?.(s.address) ? { ...s, windowDown: true } : s;
    const volume = { ...s.volume };
    // Short-window fees come only from the observed swaps (exact LP + protocol + fund fees).
    const fees: Partial<Record<Timeframe, FeeValue>> = Object.fromEntries(Object.entries(s.fees ?? {}).filter(([tf]) => !(tf in w.status)));
    const windowStatus: Partial<Record<Timeframe, WindowStatus>> = {};
    const windowObserved: Partial<Record<Timeframe, number>> = {};
    const windowRetained: Partial<Record<Timeframe, string>> = {};
    const windowRetainedAt: Partial<Record<Timeframe, number>> = {};
    // On-chain windows are rolling: [end − window, end) with end on a 10-second bucket boundary a few seconds behind now.
    const end = windowEnd(now);
    const windows: Partial<Record<Timeframe, WindowBounds>> = { ...(s.windows ?? {}) };
    for (const tf of ['5m', '15m', '30m', '1h', '6h'] as const) {
      const st = w.status[tf];
      if (!st) continue;
      windowStatus[tf] = st;
      if (st === 'warming' && w.observed?.[tf] !== undefined) windowObserved[tf] = w.observed[tf]!;
      const kept = w.retained?.[tf] ? w.retainedWindow?.[tf] : undefined;
      if (w.retained?.[tf]) windowRetained[tf] = w.retained[tf]!;
      if (kept) windowRetainedAt[tf] = kept.at;
      volume[tf] = st === 'complete' ? (w.volume[tf] ?? null) : null;
      const fee = w.fees[tf];
      if (st === 'complete' && fee) fees[tf] = fee;
      // A held-over value carries ITS OWN interval (the window it was verified for), never the current one.
      const e = kept ? kept.end : end;
      if (st === 'complete') windows[tf] = { start: Math.floor((e - TIMEFRAME_MS[tf]) / 1000), end: Math.floor(e / 1000), buckets: TIMEFRAME_MS[tf] / BUCKET_MS, partial: true };
    }
    return {
      ...s,
      volume,
      fees,
      windowStatus,
      windowObserved,
      windowRetained,
      ...(Object.keys(windowRetainedAt).length > 0 ? { windowRetainedAt } : {}),
      windowLpAttributed: w.lpAttributed === true,
      windows: Object.keys(windows).length > 0 ? windows : s.windows,
    };
  }

  private lpCache = new Map<Timeframe, LpUniverse>();
  /** Per timeframe and family: was its pool data live at the last ranking? (pool-data readiness has hysteresis). */
  private readonly lpServing = new Map<string, boolean>();
  /** Per `${tf}:${family}`: the last complete ranking, served until a complete replacement or its retained lifetime ends. */
  private readonly published = new Map<string, PublishedRanking>();
  private readonly persistedAt = new Map<string, number>();

  /** After a restart: the checkpointed rankings (served at once while within their lifetime; expired ones say so). */
  restoreRankings(list: readonly LpRanking[]): number {
    let n = 0;
    for (const r of list) {
      // DEX families only (a cross-DEX checkpoint of an earlier version is never served). An empty ranking (no pool
      // traded; or one an earlier version published while the on-chain stream was down) carries no score: not restored.
      if (!(r.tf in LP_RETAIN_MS) || !this.venues.includes(r.family)) continue;
      if (r.universe === 0 && r.pools.length === 0) continue;
      const key = `${r.tf}:${r.family}`;
      const cur = this.published.get(key);
      if (cur && cur.at >= r.at) continue;
      this.published.set(key, publishRanking(r));
      this.persistedAt.set(key, r.at);
      n++;
    }
    this.lpCache.clear();
    return n;
  }

  private persistRanking(r: PublishedRanking, now: number) {
    const key = `${r.tf}:${r.family}`;
    if (!this.deps.saveRanking || now - (this.persistedAt.get(key) ?? 0) < LIVE_TIMING.rankingPersistMs) return;
    this.persistedAt.set(key, now);
    const { tf, family, at, bucket, universe, pools } = r;
    this.deps.saveRanking({ tf, family, at, ...(bucket !== undefined ? { bucket } : {}), universe, pools }).catch((err: unknown) => this.deps.log.warn('lp.ranking_save_failed', { tf, family, error: errorMessage(err) }));
  }

  /** Per `${tf}:${family}`: the last ranking attempt (at a publish) and whether it was complete. */
  private readonly attempts = new Map<string, { at: number; complete: boolean }>();
  /** Last ranking pass (diagnostics): when, how long, the universe assets the pool pass refreshed per source. */
  private rankingPass: { at: number; ms: number; tfs: Timeframe[]; refreshed: Record<string, number> } | null = null;

  /**
   * Is a pool's figure for a bucket timeframe (5M / 15M / 30M / 6H) from the PUBLISHED bucket — the one every row
   * shows and the bucket rankings describe? Yes when its history windows are that bucket's, or when its listing makes
   * the window 0 without history (idle over the last hour / 24 hours). A pool whose history for that bucket could not
   * be fetched keeps the previous bucket's windows (labelled by their bounds): shown, never ranked or sorted with it.
   */
  private bucketCurrent(p: LivePool, tf: Timeframe): boolean {
    const h = HISTORY_WINDOW[tf];
    if (h === undefined || dexFamily(p.dexId) !== 'meteora' || p.missing) return true;
    if (p.volume[h.within] === 0) return true;
    return this.publishedBoundary !== null && p.historyAt === this.publishedBoundary;
  }

  /**
   * Rank one timeframe now, from the published state (called by publish() for every timeframe; tests call it directly;
   * never a request). Per DEX: a ranking is published only from a complete universe (≥ 90 % of the DEX's pools live
   * with the timeframe's window, and ≤ 10 % of its on-chain windows pending) and replaces the previous one whole; an
   * incomplete universe publishes nothing and leaves the previous ranking in place. There is no cross-DEX ranking.
   * Meteora's bucket timeframes rank the PUBLISHED bucket (with current TVL): the ranking records that bucket, so it
   * reads "ranked" for the current bucket and "refreshing" while the next bucket's history is still being fetched.
   */
  rankNow(tf: Timeframe, now = this.deps.now()): void {
    const min = this.deps.lpMinUniverse ?? LP_MIN_UNIVERSE_POOLS;
    const complete: Record<string, boolean> = {};
    for (const family of this.venues) complete[family] = this.universeCoverage(tf, now, family) >= LIVE_TIMING.universeReadyShare && this.pendingShare(tf, now, family) <= (this.deps.lpPendingMax ?? LP_PENDING_MAX);
    const { inputsByFamily } = this.liveInputs(tf, now, complete);
    const publish = (key: string, ranking: PublishedRanking) => {
      this.published.set(key, ranking);
      this.persistRanking(ranking, now);
    };
    const bucketTf = HISTORY_TFS.includes(tf);
    for (const family of this.venues) {
      const key = `${tf}:${family}`;
      // Meteora's bucket timeframes need a published bucket (none yet after a restart: the checkpoint is served).
      const bucket = family === LP_UNIVERSE_FAMILY && bucketTf ? this.publishedBoundary : null;
      if (family === LP_UNIVERSE_FAMILY && bucketTf && bucket === null) continue;
      this.attempts.set(key, { at: now, complete: complete[family]! });
      if (!complete[family]) continue;
      const list = inputsByFamily.get(family) ?? [];
      const ranking = rankingFrom(tf, family, now, activeUniverseSize(list), list, scoreUniverse(list, family, min));
      publish(key, bucket === null ? ranking : { ...ranking, bucket });
    }
    this.lpCache.delete(tf);
  }

  /**
   * A published ranking as a request serves it: within its retained lifetime, or null; "ranked" while the latest
   * background attempt published it (within two cadences — a stalled loop shows as refreshing), "refreshing" while the
   * previous complete ranking is served, "expired" past its lifetime, "warming" if never ranked.
   */
  /**
   * Best pool per asset, DEX family and quote among the pools `keep` admits, from the same served rankings and scores
   * (the same choice as the ranking's own best — highest score, then volume — over fewer pools; never a re-score).
   */
  private bestByVenueWhere(tf: Timeframe, now: number, keep: (address: string) => boolean): Record<string, Record<string, Partial<Record<QuoteKind, BestPool>>>> {
    const out: Record<string, Record<string, Partial<Record<QuoteKind, BestPool>>>> = {};
    for (const family of this.venues) {
      const { ranking } = this.served(tf, family, now);
      if (!ranking) continue;
      for (const p of ranking.pools) {
        if (!p.quote || !keep(p.address)) continue;
        const slot = ((out[p.assetMint] ??= {})[family] ??= {});
        const b = slot[p.quote];
        if (!b || p.score.score > b.score.score || (p.score.score === b.score.score && p.score.volumeUsd > b.score.volumeUsd)) slot[p.quote] = { address: p.address, dexId: p.dexId, score: p.score };
      }
    }
    return out;
  }

  private served(tf: Timeframe, scope: string, now: number): { ranking: PublishedRanking | null; state: LpRankingState } {
    const key = `${tf}:${scope}`;
    const prev = this.published.get(key);
    // Meteora's bucket timeframes (5M / 15M / 30M / 6H) describe one 5-minute bucket: the ranking is "ranked" for the
    // current bucket, "refreshing" while the next bucket's pass runs (the rows show that same previous bucket), and not
    // served once it is older than that (the rows no longer show its bucket either) — never a stale score next to
    // figures from another interval, and never "ranked" for a bucket that is no longer the current one.
    // Every ranking: served only while the pool rows it was ranked from can still be shown (LP_RETAIN_MS = the 15-minute
    // row lifetime), "ranked" while it is the latest complete attempt and as fresh as live rows (≤ 60 s), else
    // "refreshing" (the last complete ranking, while rows are stale or the latest attempt was incomplete).
    const last = this.attempts.get(key);
    const latest = (r: PublishedRanking) => last?.complete === true && last.at === r.at && now - r.at <= LIVE_MAX_AGE_MS;
    if (scope === LP_UNIVERSE_FAMILY && HISTORY_TFS.includes(tf)) {
      const current = historyRange(now).boundary;
      const bucketOf = prev ? (prev.bucket ?? historyRange(prev.at).boundary) : null;
      const ranking = prev && bucketOf !== null && bucketOf >= current - BUCKET_S && now - prev.at <= LP_RETAIN_MS[tf] ? prev : null;
      return { ranking, state: { status: ranking ? (bucketOf === current && latest(ranking) ? 'ranked' : 'refreshing') : prev ? 'expired' : 'warming', rankedAt: prev?.at ?? null } };
    }
    const ranking = prev && now - prev.at <= LP_RETAIN_MS[tf] ? prev : null;
    return { ranking, state: { status: ranking ? (latest(ranking) ? 'ranked' : 'refreshing') : prev ? 'expired' : 'warming', rankedAt: prev?.at ?? null } };
  }

  /** LP inputs per family from live (≤ 60 s) displayable pools of the families flagged live, and Meteora TVL per asset. */
  private liveInputs(tf: Timeframe, now: number, liveByVenue: Readonly<Record<string, boolean>>): { inputsByFamily: Map<string, LpInput[]>; liquidity: Record<string, number> } {
    const inputsByFamily = new Map<string, LpInput[]>();
    const liquidity: Record<string, number> = {};
    for (const p of this.pools.values()) {
      if (p.missing || now - p.at > LIVE_MAX_AGE_MS) continue;
      const family = dexFamily(p.dexId);
      if (!this.venues.includes(family) || !liveByVenue[family]) continue;
      // Same rule as the pool list: dust with no volume is not displayed, so not ranked.
      if ((p.liquidityUsd ?? 0) < 100 && !((p.volume['24h'] ?? 0) > 0) && !((p.volume[tf] ?? 0) > 0)) continue;
      // Current TVL per asset (the liquidity sort key): the same ≤ 60 s pool state the rows show — Meteora pools, as before.
      if (p.liquidityUsd !== null && family === LP_UNIVERSE_FAMILY) {
        const mint = QUOTES.has(p.baseMint) ? p.quoteMint : p.baseMint;
        liquidity[mint] = (liquidity[mint] ?? 0) + p.liquidityUsd;
      }
      // A bucket timeframe ranks only figures of the published bucket (never a mix of two buckets).
      if (!this.bucketCurrent(p, tf)) continue;
      const v = this.viewOf(p);
      // A held-over on-chain value (last verified window while the current one is checked) describes an earlier
      // interval than its neighbours': shown with its own bounds, never ranked against current windows.
      if (v.windowRetained?.[tf]) continue;
      const input = lpInputFor(v, tf);
      if (input) {
        const list = inputsByFamily.get(family);
        if (list) list.push(input);
        else inputsByFamily.set(family, [input]);
      }
    }
    return { inputsByFamily, liquidity };
  }

  /**
   * What a request serves for a timeframe: the published LP Score rankings (ranked in the background — a request never
   * ranks, refreshes a universe or triggers RPC here) and the live pool-data maps (sorts, fees). Per DEX the ranking is
   * "ranked" while the latest background attempt published it, "refreshing" while the previous complete ranking is
   * served because the latest attempt was incomplete (or none ran yet since a restart), "expired" once that ranking
   * outlived its timeframe's retained lifetime (lp-rankings.ts), and "warming" if that DEX was never ranked.
   * Cached for 1 s so concurrent requests see one view.
   */
  lpUniverse(tf: Timeframe, now = this.deps.now()): LpUniverse {
    const hit = this.lpCache.get(tf);
    if (hit && now - hit.at < 1_000) return hit;
    // Per DEX family: is its pool data live (hysteresis), for the pool-data maps — independent of the ranking.
    const liveByVenue: Record<string, boolean> = {};
    for (const family of this.venues) {
      const key = `${tf}:${family}`;
      const cov = this.universeCoverage(tf, now, family);
      const r = cov >= LIVE_TIMING.universeReadyShare || ((this.lpServing.get(key) ?? false) && cov >= LIVE_TIMING.universeHoldShare);
      this.lpServing.set(key, r);
      liveByVenue[family] = r;
    }
    const coverage = this.universeCoverage(tf, now, LP_UNIVERSE_FAMILY);
    const poolDataReady = liveByVenue[LP_UNIVERSE_FAMILY] ?? false;
    const { inputsByFamily, liquidity } = this.liveInputs(tf, now, liveByVenue);
    const inputs = inputsByFamily.get(LP_UNIVERSE_FAMILY) ?? [];
    // Highest selected-timeframe pool volume per asset and quote (the SOL / USDC pool-volume sort keys): the same live
    // (≤ 60 s) figure the pool rows display, over the same displayable Meteora pools; independent of LP readiness.
    const poolVolume: Record<string, Partial<Record<QuoteKind, number>>> = {};
    // …and the highest per-pool Vol/TVL per asset and quote (the SOL / USDC Vol/TVL sort keys): each pool's own
    // volume / current TVL with ≥ $100 of liquidity, exactly as its row shows it; maxima, never sums.
    const volTvlByQuote: Record<string, Partial<Record<QuoteKind, number>>> = {};
    // The same maxima per DEX family (venue sorts): Meteora's slice equals the two maps above.
    const poolVolumeByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>> = {};
    const volTvlByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>> = {};
    const bump = (map: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>, mint: string, family: string, quote: QuoteKind, value: number) => {
      const r = ((map[mint] ??= {})[family] ??= {});
      if (r[quote] === undefined || value > r[quote]) r[quote] = value;
    };
    // The same per-pool figures, every pool kept: a request takes the single highest among its selected DEXes (and,
    // with a minimum-fees filter, among the pools that reach it).
    const metricEntries: MetricEntry[] = [];
    const win = (mint: string, quote: QuoteKind, metric: keyof PoolMetricWinners, value: number, address: string, dexId: string) => {
      metricEntries.push({ mint, family: dexFamily(dexId), quote, metric, value, address, dexId });
    };
    for (const p of this.pools.values()) {
      if (p.missing || now - p.at > LIVE_MAX_AGE_MS) continue;
      const family = dexFamily(p.dexId);
      if (!this.venues.includes(family)) continue;
      if ((p.liquidityUsd ?? 0) < 100 && !((p.volume['24h'] ?? 0) > 0) && !((p.volume[tf] ?? 0) > 0)) continue;
      // Bucket timeframes compare one bucket across assets: the published one (a pool still on the previous bucket is
      // shown with its bounds, but sorts with no key rather than against another interval's figures).
      if (!this.bucketCurrent(p, tf)) continue;
      const quoteMint = QUOTES.has(p.baseMint) ? p.baseMint : p.quoteMint;
      const quote: QuoteKind | null = quoteMint === USDC_MINT ? 'USDC' : quoteMint === WSOL_MINT ? 'SOL' : null;
      const volume = this.viewOf(p).volume[tf];
      if (quote === null || volume === null) continue;
      const mint = QUOTES.has(p.baseMint) ? p.quoteMint : p.baseMint;
      bump(poolVolumeByVenue, mint, family, quote, volume);
      win(mint, quote, 'poolVolume', volume, p.address, p.dexId);
      if (family === LP_UNIVERSE_FAMILY) {
        const cur = (poolVolume[mint] ??= {});
        if (cur[quote] === undefined || volume > cur[quote]) cur[quote] = volume;
      }
      if (p.liquidityUsd !== null && p.liquidityUsd >= MIN_SCORE_LIQUIDITY_USD) {
        const ratio = volume / p.liquidityUsd;
        bump(volTvlByVenue, mint, family, quote, ratio);
        win(mint, quote, 'volTvl', ratio, p.address, p.dexId);
        if (family === LP_UNIVERSE_FAMILY) {
          const r = (volTvlByQuote[mint] ??= {});
          if (r[quote] === undefined || ratio > r[quote]) r[quote] = ratio;
        }
      }
    }
    // Highest LP-attributable fees per asset, DEX and quote among scoreable pools (the LP-fees venue sort).
    const lpFeesByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>> = {};
    for (const [family, list] of inputsByFamily) {
      for (const p of list) {
        if (!isScoreable(p) || !p.quote) continue;
        bump(lpFeesByVenue, p.assetMint, family, p.quote, p.lpFees!.usd);
        win(p.assetMint, p.quote, 'lpFees', p.lpFees!.usd, p.address, p.dexId);
      }
    }
    const feesByPool: Record<string, number> = {};
    for (const list of inputsByFamily.values()) for (const p of list) if (isScoreable(p)) feesByPool[p.address] = p.lpFees!.usd;
    // Scores: the published ranking per DEX family (Meteora, Raydium and Orca each among their own pools), never a
    // partial one; the previous complete ranking while its replacement is prepared, within its retained lifetime.
    const scores = new Map<string, LpScore>();
    const readyByVenue: Record<string, boolean> = {};
    const stateByVenue: Record<string, LpRankingState> = {};
    const universeByVenue: Record<string, number> = {};
    const bestByVenue: Record<string, Record<string, Partial<Record<QuoteKind, BestPool>>>> = {};
    let best: Record<string, Partial<Record<QuoteKind, BestPool>>> = {};
    for (const family of this.venues) {
      const { ranking, state } = this.served(tf, family, now);
      const shortWindows = this.shortWindows(tf, now, family);
      stateByVenue[family] = shortWindows ? { ...state, shortWindows } : state;
      readyByVenue[family] = ranking !== null;
      universeByVenue[family] = ranking?.universe ?? 0;
      if (!ranking) continue;
      for (const [address, sc] of ranking.scores) scores.set(address, sc);
      for (const [mint, b] of ranking.best) (bestByVenue[mint] ??= {})[family] = b;
      if (family === LP_UNIVERSE_FAMILY) best = Object.fromEntries(ranking.best);
    }
    const ready = readyByVenue[LP_UNIVERSE_FAMILY] ?? false;
    const turnover = Object.fromEntries(maxTurnoverByAsset(inputs));
    const entry: LpUniverse = { at: now, ready, poolDataReady, readyByVenue, stateByVenue, universeByVenue, feesByPool, coverage, scores, best, bestByVenue, metricEntries, turnover, liquidity, poolVolume, volTvlByQuote, poolVolumeByVenue, volTvlByVenue, lpFeesByVenue };
    this.lpCache.set(tf, entry);
    return entry;
  }

  /**
   * Share of one family's live on-chain tracked pools whose window for the timeframe is still pending (warming or
   * unverified, with no retained verified value): a ranking over them would rank a partial population.
   */
  private pendingShare(tf: Timeframe, now: number, family: string): number {
    const h = this.windowHealth(tf, now, family);
    return h.tracked === 0 ? 0 : h.pending / h.tracked;
  }

  /**
   * One family's on-chain windows for a timeframe over its live universe pools in the observation set: how many are
   * tracked, pending (warming, unverified, or no window at all) and down (no window view: the stream is down). A
   * tracked pool without a view is pending, never skipped: an outage must not make a ranking over zero windows
   * "complete" (it would publish an empty population and replace the last valid ranking).
   */
  private windowHealth(tf: Timeframe, now: number, family: string): { tracked: number; pending: number; down: number } {
    const h = { tracked: 0, pending: 0, down: 0 };
    if (!this.universe || !this.deps.windows || tf === '24h') return h;
    for (const a of this.universe) {
      for (const r of a.pools) {
        if (dexFamily(r.dexId) !== family) continue;
        const p = this.pools.get(r.address);
        if (!p || p.missing || now - p.at > LIVE_MAX_AGE_MS) continue;
        const view = this.deps.windows(r.address, now);
        const st = view?.status[tf];
        if (st === undefined) {
          if (!view && this.deps.windowTracked?.(r.address)) {
            h.tracked++;
            h.pending++;
            h.down++;
          }
          continue;
        }
        h.tracked++;
        // A held-over (last verified) value is not ranked against current windows, so it counts as pending too.
        if (st !== 'complete' || view?.retained?.[tf]) h.pending++;
      }
    }
    return h;
  }

  /** Why a family's windows cannot be ranked now (LpRankingState.shortWindows), or undefined when they can. */
  private shortWindows(tf: Timeframe, now: number, family: string): LpRankingState['shortWindows'] {
    const h = this.windowHealth(tf, now, family);
    const max = this.deps.lpPendingMax ?? LP_PENDING_MAX;
    if (h.tracked === 0) return undefined;
    return h.down / h.tracked > max ? 'unavailable' : h.pending / h.tracked > max ? 'warming' : undefined;
  }

  /**
   * Share of one family's universe pools answered (live, or confirmed gone) within 60 s — for a bucket timeframe, with
   * the published bucket's window (or asked for it in that bucket's pass without success: answered, unscoreable).
   */
  private universeCoverage(tf: Timeframe, now: number, family: string = LP_UNIVERSE_FAMILY): number {
    if (!this.universe) return 0;
    let total = 0;
    let ok = 0;
    for (const a of this.universe) {
      for (const r of a.pools) {
        if (dexFamily(r.dexId) !== family) continue;
        total++;
        const p = this.pools.get(r.address);
        if (!p || now - p.at > LIVE_MAX_AGE_MS) continue;
        if (!this.bucketCurrent(p, tf) && !this.publishedFailed.has(r.address)) continue;
        ok++;
      }
    }
    return total === 0 ? 1 : ok / total;
  }

  /**
   * Owner diagnostics (/api/live/diagnostics): why eligible pools of the ranking universe have no LP Score right now,
   * per timeframe and DEX family, from the state already in memory — nothing is fetched, written or scheduled, and a
   * request never calls it. Each pool counts once, under the first condition that stops it, in the order the ranking
   * applies them (liveInputs → lpInputFor → isScoreable → scoreUniverse), so a family's counts add up to its universe:
   *   notLoaded      not fetched since the object started, or the DEX reports it missing
   *   stale          last refresh older than 60 s (not live)
   *   dust           under $100 of liquidity with no volume at all (not displayed, so not ranked)
   *   bucketPending  bucket timeframe (5M / 15M / 30M / 6H) whose current-bucket history is not in yet (shown, never ranked)
   *   noVolume       no timeframe volume (an on-chain window not complete, or no figure)
   *   noFees         no LP fee input: a dynamic fee with no reported figure, or a fixed fee whose LP share is unknown
   *   lowLiquidity   active, but under the $100 scoring floor (liquidity withdrawn: ratios against it would be meaningless)
   *   idle           scoreable but no trade in the timeframe: scores 0, outside the percentile population
   *   active         scoreable and traded: the percentile population, scored once it reaches minPopulation
   * populationShort: active < minPopulation, so no pool of that family and timeframe is published; ranking = the
   * state a request is served (ranked / refreshing / warming / expired).
   */
  lpCoverage(now = this.deps.now()): Record<Timeframe, Record<string, LpCoverageCounts>> {
    const min = this.deps.lpMinUniverse ?? LP_MIN_UNIVERSE_POOLS;
    const out = {} as Record<Timeframe, Record<string, LpCoverageCounts>>;
    for (const tf of TIMEFRAMES) {
      const families: Record<string, LpCoverageCounts> = {};
      for (const family of this.venues) {
        families[family] = { universe: 0, notLoaded: 0, stale: 0, dust: 0, bucketPending: 0, noVolume: 0, noFees: 0, lowLiquidity: 0, idle: 0, active: 0, populationShort: false, minPopulation: min, ranking: this.served(tf, family, now).state };
      }
      const seen = new Set<string>();
      for (const a of this.universe ?? []) {
        for (const r of a.pools) {
          const c = families[dexFamily(r.dexId)];
          if (!c || seen.has(r.address)) continue;
          seen.add(r.address);
          c.universe++;
          const p = this.pools.get(r.address);
          if (!p || p.missing) c.notLoaded++;
          else if (now - p.at > LIVE_MAX_AGE_MS) c.stale++;
          else if ((p.liquidityUsd ?? 0) < 100 && !((p.volume['24h'] ?? 0) > 0) && !((p.volume[tf] ?? 0) > 0)) c.dust++;
          else if (!this.bucketCurrent(p, tf)) c.bucketPending++;
          else {
            const input = lpInputFor(this.viewOf(p), tf);
            if (!input || input.volumeUsd === null || !Number.isFinite(input.volumeUsd)) c.noVolume++;
            else if (input.lpFees === null || !Number.isFinite(input.lpFees.usd)) c.noFees++;
            else if (input.liquidityUsd === null || !(input.liquidityUsd >= MIN_SCORE_LIQUIDITY_USD)) c.lowLiquidity++;
            else if (!isScoreable(input)) c.noFees++; // a negative figure from the source: never scored
            else if (input.volumeUsd > 0) c.active++;
            else c.idle++;
          }
        }
      }
      for (const c of Object.values(families)) c.populationShort = c.active < min;
      out[tf] = families;
    }
    return out;
  }

  /** Counters for diagnostics: cache sizes, the central pool and history passes, freshness. */
  stats() {
    const now = this.deps.now();
    const pools = [...this.pools.values()].filter((p) => !p.missing);
    return {
      tokens: this.tokens.size,
      pools: this.pools.size,
      stalePools: pools.filter((p) => now - p.at > LIVE_MAX_AGE_MS && now - p.at <= POOL_STALE_MAX_MS).length,
      expiredPools: pools.filter((p) => now - p.at > POOL_STALE_MAX_MS).length,
      universe: {
        assets: this.universe?.length ?? null,
        pools: this.universe?.reduce((n, a) => n + a.pools.length, 0) ?? null,
        lastPass: this.poolPass,
        adopted: this.adoptStats,
        coveragePct: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, Math.round(this.universeCoverage(tf, now) * 1000) / 10])),
      },
      // The published snapshot: generation, last publish (why, how long ranking every timeframe took), its bucket.
      publish: { ...this.lastPublish, publishedBucket: this.publishedBoundary, staging: this.staging !== null },
      // Meteora's shared request gate: current spacing and how often it backed off.
      meteoraGate: { spacingMs: this.deps.historyGate?.spacingMs ?? null, ...(this.deps.historyGate?.stats ?? {}) },
      history: {
        ...this.historyStats,
        cached: this.historyCache.size,
        currentBucket: [...this.historyCache.values()].filter((h) => h.boundary === historyRange(now).boundary).length,
        pending: this.historyPass?.jobs.length ?? 0,
        bucketPools: this.historyPass?.total ?? 0,
      },
      // Published LP Score rankings: age and population per timeframe and DEX (and whether the last attempt was complete).
      rankings: Object.fromEntries([...this.published].map(([k, r]) => [k, { ageSec: Math.round((this.deps.now() - r.at) / 1000), universe: r.universe, scored: r.pools.length, lastAttempt: this.attempts.get(k)?.complete ?? null }])),
      // Raydium / Orca on-chain windows per timeframe: tracked live pools, pending (incl. down) and down (stream).
      windows: Object.fromEntries((['5m', '15m', '30m', '1h', '6h'] as const).flatMap((tf) => this.venues.filter((f) => f !== LP_UNIVERSE_FAMILY).map((f) => [`${tf}:${f}`, this.windowHealth(tf, this.deps.now(), f)]))),
      rankingPass: this.rankingPass,
      inflight: this.inflight.size,
    };
  }
}

/** One DEX family's LP coverage for a timeframe (lpCoverage): every universe pool under exactly one count. */
export interface LpCoverageCounts {
  universe: number;
  notLoaded: number;
  stale: number;
  dust: number;
  bucketPending: number;
  noVolume: number;
  noFees: number;
  lowLiquidity: number;
  idle: number;
  active: number;
  populationShort: boolean;
  minPopulation: number;
  ranking: LpRankingState;
}

/** DEX family behind the headline SOL / USDC LP Scores and the existing score sorts (unchanged: Meteora). */
export const LP_UNIVERSE_FAMILY = 'meteora';
/** DEX families kept live for scoring, each ranked within its own universe. */
export const LP_UNIVERSE_FAMILIES: readonly string[] = LP_VENUES;

interface LpUniverse {
  at: number;
  ready: boolean;
  poolDataReady: boolean;
  readyByVenue: Record<string, boolean>;
  stateByVenue: Record<string, LpRankingState>;
  universeByVenue: Record<string, number>;
  feesByPool: Record<string, number>;
  coverage: number;
  scores: Map<string, LpScore>;
  best: Record<string, Partial<Record<QuoteKind, BestPool>>>;
  bestByVenue: Record<string, Record<string, Partial<Record<QuoteKind, BestPool>>>>;
  /** Every pool's volume, Vol/TVL and LP fees figure for the timeframe (a request picks the winners for its DEXes and filters). */
  metricEntries: MetricEntry[];
  turnover: Record<string, number>;
  liquidity: Record<string, number>;
  poolVolume: Record<string, Partial<Record<QuoteKind, number>>>;
  volTvlByQuote: Record<string, Partial<Record<QuoteKind, number>>>;
  poolVolumeByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
  volTvlByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
  lpFeesByVenue: Record<string, Record<string, Partial<Record<QuoteKind, number>>>>;
}

/** One pool's figure for one pool metric. */
interface MetricEntry {
  mint: string;
  family: string;
  quote: QuoteKind;
  metric: keyof PoolMetricWinners;
  value: number;
  address: string;
  dexId: string;
}

const QUOTES = new Set([USDC_MINT, WSOL_MINT]);

/** The time-ordered samples within [start, end] (binary search: a page's trends never scan 24 h of samples per token). */
export function windowSlice<T extends readonly [number, number]>(s: readonly T[], start: number, end: number): readonly T[] {
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (s[mid]![0] < start) lo = mid + 1;
    else hi = mid;
  }
  let j = lo;
  while (j < s.length && s[j]![0] <= end) j++;
  return s.slice(lo, j);
}
/** Timeframes built from Meteora's 5-minute history (one call serves all four). */
const HISTORY_TFS = TIMEFRAMES.filter((tf) => HISTORY_WINDOW[tf] !== undefined);
const numOr = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The fee model a live pool's enrichment reports (a fixed rate in percent, or dynamic), as poolFees / estimateLpFees read it. */
export function feeModelOf(info: Record<string, unknown>): FeeModel | null {
  return info['feeModel'] === 'fixed' || info['feeModel'] === 'dynamic' ? { kind: info['feeModel'], ratePct: numOr(info['feeRatePct']) } : null;
}

/**
 * Meteora's observed LP share for a pool (its reported 24 h LP fees ÷ (LP + protocol fees), meteora-pools.ts); null
 * until observed. The share a ≈ estimate applies — reported Meteora fees are LP-only already and never scaled.
 */
export function meteoraLpShare(p: LivePool): number | null {
  return numOr(p.enrichment?.metadata?.['lpFeeShare']);
}

/**
 * LP Activity Score inputs for one live pool and timeframe, using the best
 * available LP fee figure:
 *   1. Raydium / Orca 5m·1h·6h measured on-chain (complete, verified window): Raydium
 *      trade fees × the pool's LP share (1 − (protocol + fund) / 1e6; a CPMM creator fee
 *      is a separate bucket and never counted); Orca the exact lp_fee each Traded event
 *      emits. A tracked window that is not complete gives no fee — never an estimate.
 *   2. Native DEX figure: Meteora `fees` are already LP-only (protocol fees are
 *      reported separately) — rolling 1h / 24h, and 5m / 6h collected in its history
 *      buckets; Raydium `day.volumeFee` / Orca `stats.fees` are totals × LP share.
 *   3. Fixed-fee estimate: volume × fixed rate × LP share (≈). Dynamic / adaptive fees: none.
 * Liquidity is the pool's total current liquidity (TVL) for every DEX.
 */
export function lpInputFor(p: LivePool, tf: Timeframe): LpInput | null {
  const assetMint = QUOTES.has(p.baseMint) ? p.quoteMint : p.baseMint;
  const family = dexFamily(p.dexId);
  const volume = p.volume[tf];
  const fee = p.fees?.[tf] ?? null;
  const info = p.enrichment?.feeInfo ?? {};
  let lpFees: LpInput['lpFees'] = null;
  // The ≈ estimate the pool rows show (estimateLpFees): one function, so the figure displayed is the score's input.
  const estimate = (share: number | null): LpInput['lpFees'] => {
    const e = estimateLpFees(volume, feeModelOf(info), share);
    return e ? { usd: e.usd, source: 'estimate', estimated: true } : null;
  };
  if (family === 'raydium' || family === 'orca') {
    const share = numOr(info.lpFeeShare);
    const status = p.windowStatus?.[tf];
    if (status !== undefined) {
      // A window whose fee has an estimated component (truncated-log fallback at the pool's realised rate) is exact only
      // for a fixed-fee pool; a dynamic / adaptive fee may have varied, so such a window is not scoreable.
      // Orca windows carry the exact lp_fee emitted per swap (already LP-attributable); Raydium windows carry the
      // trade fee, of which LPs keep the pool's LP share (protocol and fund excluded; the CPMM creator fee never enters).
      const exact = p.windowLpAttributed === true;
      if (status === 'complete' && fee && (exact || share !== null) && (!fee.estimated || info.feeModel === 'fixed')) lpFees = { usd: exact ? fee.usd : fee.usd * share!, source: 'onchain', estimated: fee.estimated };
    } else if (fee && !fee.estimated) lpFees = share !== null ? { usd: fee.usd * share, source: 'native', estimated: false } : null;
    else lpFees = estimate(share);
  } else if (family === 'meteora') {
    if (fee && !fee.estimated) lpFees = { usd: fee.usd, source: 'native', estimated: false };
    else lpFees = estimate(meteoraLpShare(p));
  }
  const quoteMint = QUOTES.has(p.baseMint) ? p.baseMint : p.quoteMint;
  const quote: QuoteKind | null = quoteMint === USDC_MINT ? 'USDC' : quoteMint === WSOL_MINT ? 'SOL' : null;
  return { address: p.address, assetMint, dexId: p.dexId, volumeUsd: volume, lpFees, liquidityUsd: p.liquidityUsd, window: p.windows?.[tf] ?? null, quote, activity: activityFor(p, tf) };
}

/**
 * The trading-consistency line of a Meteora pool for a timeframe, from the history bucket its row shows: the last 12
 * intervals for 5M (an hour of context: one interval says little) and 1H, 3 / 6 / 72 for 15M / 30M / 6H, and 72 (the
 * last 6 hours — all the history Meteora serves) for 24H. null without history.
 */
export function activityFor(p: Pick<LivePool, 'activity'>, tf: Timeframe): TradingActivity | null {
  const a = p.activity;
  if (!a) return null;
  const n = ACTIVITY_INTERVALS[tf];
  const c = a.counts[n];
  if (!c) return null;
  return { intervals: n, known: c.known, active: c.active, start: a.end - n * BUCKET_S, end: a.end };
}
