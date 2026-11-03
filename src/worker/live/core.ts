/**
 * Live market service: current market values (≤ 60 s) for what is on screen.
 *
 * Holds the latest Jupiter headline per token and the latest snapshot per pool
 * in memory, each with the time it was fetched. It refreshes only what someone
 * is looking at, in priority order:
 *   1. expanded assets — pools refreshed immediately on request (Meteora
 *      first) and every ~15 s while open;
 *   2. the visible Markets page — headline every ~20 s, pools every ~25 s;
 *   3. the LP score universe — while anyone uses Solume (and 10 minutes after),
 *      every displayable eligible pool of a live source is refreshed every ~40 s
 *      in the background (3 assets at a time), so LP Opportunity Scores rank against
 *      all scoreable pools, not just what is on screen;
 *   4. nothing else: interest expires ~45 s after the last request.
 * Background assets are left to the cron jobs (D1), whose values are never
 * displayed as current.
 *
 * Sources (all free, keyless): Jupiter Tokens API; Meteora DLMM and DAMM v2
 * Data APIs (per asset, plus 5-minute candles for 5m/6h when that timeframe is
 * on screen); Raydium v3 and Orca (batched by pool address).
 */
import { LIVE_MAX_AGE_MS, TIMEFRAMES, TIMEFRAME_MS, type Timeframe } from '../../shared/domain';
import { USDC_MINT, WSOL_MINT, dexFamily, eligibleQuote, type QuoteKind } from '../../shared/eligibility';
import { LP_MIN_UNIVERSE_POOLS, LP_VENUES, MIN_SCORE_LIQUIDITY_USD, activeUniverseSize, canonicalVenues, isScoreable, maxTurnoverByAsset, scoreUniverse, type BestPool, type LpInput, type LpScore } from '../../shared/lp-score';
import type { FeeValue } from '../../shared/pools';
import type { UnderlyingView } from '../../shared/underlying';
import type { UnderlyingMapping } from '../underlying/mapping';
import type { HttpClient } from '../lib/http';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';
import type { RequestGate } from '../lib/rate-budget';
import { windowEnd, type OnchainWindowView, type WindowStatus } from '../onchain/collector';
import { BUCKET_MS } from '../onchain/rolling';
import { chunk, mapWithConcurrency } from '../lib/util';
import { LP_PENDING_MAX, LP_RETAIN_MS, publishRanking, rankingFrom, type LpRanking, type LpRankingState, type PublishedRanking } from './lp-rankings';
import type { PoolEnrichment } from '../providers/dex/types';
import type { TokenMarketProvider, TokenMarketStats } from '../providers/market/jupiter-tokens';
import type { NormalizedPool, WindowBounds } from '../providers/market/types';
import { DAMM_V2, DLMM, MINTS_PER_LIST_CALL, applyMeteoraWindows, fetchHistoryWindows, fetchMeteoraPool, historyRange, listEligibleMeteoraPools, listMeteoraPoolsForMints, type MeteoraWindows } from '../providers/pools/meteora-pools';
import { orcaPoolSource } from '../providers/pools/orca-pools';
import { raydiumPoolSource } from '../providers/pools/raydium-pools';
import type { KnownPool } from '../providers/pools/types';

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
  tokenRefreshAfterMs: 20_000,
  visiblePoolRefreshAfterMs: 25_000,
  expandedPoolRefreshAfterMs: 15_000,
  /** Interest lapses this long after the last request (the browser polls every ~10 s). */
  interestTtlMs: 45_000,
  /** Longest a request waits for a refresh before answering with what it has. */
  waitTimeoutMs: 6_000,
  /** A visible page with no live pool values yet waits this long for the first refresh. */
  coldStartWaitMs: 2_500,
  /** LP score universe: background pool refresh cadence (values stay ≤ 60 s even with the 5m/6h history calls). */
  universeRefreshAfterMs: 30_000,
  /** The universe keeps refreshing this long after the last request. */
  universeTtlMs: 10 * 60_000,
  universeConcurrency: 4,
  /** A DEX's LP Score ranking is (re)published once this share of its universe's pools is live (for the timeframe)… */
  universeReadyShare: 0.9,
  /** …while its pool-data sort keys (liquidity, Vol/TVL) stay served down to this share (no flicker on a transient dip). */
  universeHoldShare: 0.75,
  /**
   * Background LP Score ranking cadence per timeframe, independent of any user session (alarm loop). 5M and 1H move
   * every minute (on-chain windows, 10-second buckets); 6H and 24H are long windows whose ranking barely moves in a
   * minute, so every 5 minutes. A pass refreshes only sources not answered within universeRefreshAfterMs.
   */
  rankingEveryMs: { '5m': 60_000, '15m': 60_000, '30m': 60_000, '1h': 60_000, '6h': 5 * 60_000, '24h': 5 * 60_000 } as Readonly<Record<Timeframe, number>>,
  /** Longest a background ranking pass waits for its pool refresh before ranking what is live (incomplete: retained). */
  rankingRefreshTimeoutMs: 40_000,
  /** With nobody looking, the alarm loop checks this often whether a timeframe's background ranking is due. */
  rankingCheckMs: 10_000,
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
  /** expanded = refresh this asset's pools now and wait for them. */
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
  /** Timeframes whose window (from 5-minute candles) could not be fetched for this snapshot. */
  missingWindows: Timeframe[];
  baseMint: string;
  quoteMint: string;
  volume: Record<Timeframe, number | null>;
  fees: Partial<Record<Timeframe, FeeValue>> | null;
  /** Exact [start, end) behind windows built from the DEX's history buckets (Meteora 5m / 6h). */
  windows: Partial<Record<Timeframe, WindowBounds>> | null;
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
  /** In the on-chain observation set, but no short window can be served (its stream is down): not "outside the set". */
  windowDown?: boolean;
}

export interface LiveToken {
  at: number;
  /** null = Jupiter does not know this token. */
  stats: TokenMarketStats | null;
}

export interface LiveResponse {
  now: number;
  tokens: Record<string, LiveToken>;
  pools: Record<string, LivePool>;
  /** Eligible pools a source listed that the request did not (to store as structure). */
  discovered: NormalizedPool[];
  /** LP Opportunity Score of the requested pools for request.tf, each ranked within its own DEX family's scoreable live pools. */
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
  jupiter: TokenMarketProvider;
  /** On-chain short-window values for a pool (Raydium / Orca), when that layer is authoritative. */
  windows?: (address: string, now: number) => OnchainWindowView | null;
  /** Is the pool in the on-chain observation set? A tracked pool without a window view has its stream down. */
  windowTracked?: (address: string) => boolean;
  /** Spacing for Meteora history calls (one per pool while 5M / 6H is on screen), so bursts stay polite. */
  historyGate?: RequestGate;
  /** Tests: tick() waits for the background universe pass. */
  awaitBackground?: boolean;
  /** Minimum percentile population per DEX and timeframe before scores are published (default LP_MIN_UNIVERSE_POOLS; tests lower it). */
  lpMinUniverse?: number;
  /** Largest share of a DEX's on-chain windows still pending for a ranking to count as complete (default LP_PENDING_MAX; tests with a handful of pools raise it). */
  lpPendingMax?: number;
  /** Checkpoint a complete ranking (Durable Object storage); restored with restoreRankings() after a restart. */
  saveRanking?: (r: LpRanking) => Promise<void>;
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
  listMints?(http: HttpClient, mints: string[], now: number, onCall?: () => void): Promise<NormalizedPool[]>;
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

interface AssetInterest {
  pools: LivePoolRef[];
  until: number;
  expanded: boolean;
  tfs: Map<Timeframe, number>;
  /** LP score universe only (nobody is looking at this asset): slower cadence, no collector priority. */
  background?: boolean;
}

/** Spacing between calls to one provider (Jupiter keyless ≈ 0.5 req/s per IP). */
export function createSpacingGate(minSpacingMs: number, now: () => number = Date.now): RequestGate {
  let next = 0;
  let granted = 0;
  return {
    get granted() {
      return granted;
    },
    async acquire() {
      const t = now();
      const wait = Math.max(0, next - t);
      next = Math.max(t, next) + minSpacingMs;
      granted++;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    },
  };
}

export class LiveMarketCore {
  readonly tokens = new Map<string, LiveToken>();
  readonly pools = new Map<string, LivePool>();
  /** Per asset and source: when that source last answered for the asset. */
  readonly sourceAt = new Map<string, Map<string, number>>();
  private readonly tokenInterest = new Map<string, number>();
  private readonly assetInterest = new Map<string, AssetInterest>();
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly tokenInflight = new Map<string, Promise<void>>();
  private discovered = new Map<string, NormalizedPool>();
  /** LP score universe: every displayable eligible pool of a live source, per asset (from D1). */
  private universe: LiveAssetRequest[] | null = null;
  private universeUntil = 0;
  /** Timeframes the universe must cover: until, and since when (older Meteora snapshots lack that window). */
  private readonly universeTfs = new Map<Timeframe, { until: number; since: number }>();
  private universeRunning = false;
  /** Last background pass: assets refreshed and how long it took (diagnostics). */
  private universePass = { assets: 0, ms: 0, at: 0 };

  constructor(private readonly deps: LiveDeps) {}

  /** LP venues switched on, in LP_VENUES order. */
  private get venues(): readonly string[] {
    const on = this.deps.venues;
    return on ? LP_VENUES.filter((f) => on.includes(f)) : LP_VENUES;
  }

  /** Serve a request: register interest, refresh what must be refreshed, return snapshots. */
  async request(req: LiveRequest): Promise<LiveResponse> {
    const now = this.deps.now();
    const until = now + LIVE_TIMING.interestTtlMs;
    this.universeUntil = now + LIVE_TIMING.universeTtlMs;
    const utf = this.universeTfs.get(req.tf);
    this.universeTfs.set(req.tf, { until: now + LIVE_TIMING.universeTtlMs, since: utf && utf.until > now ? utf.since : now });
    for (const m of req.tokens) this.tokenInterest.set(m, until);
    for (const a of req.assets) {
      const prev = this.assetInterest.get(a.mint);
      const tfs = prev && !prev.background ? prev.tfs : new Map<Timeframe, number>();
      tfs.set(req.tf, until);
      this.assetInterest.set(a.mint, { pools: a.pools, until, expanded: req.mode === 'expanded' || ((prev?.expanded ?? false) && (prev?.until ?? 0) > now), tfs });
    }

    // Headline: a requested token that is not live is fetched before answering.
    const missingTokens = req.tokens.filter((m) => !this.isLiveToken(m, now));
    const waits: Promise<unknown>[] = [];
    if (missingTokens.length > 0) waits.push(this.refreshTokens(missingTokens));
    if (req.mode === 'expanded') {
      // Expanded asset: refresh its pools now (Meteora first), and wait for them.
      for (const a of req.assets) waits.push(this.refreshAsset(a.mint, LIVE_TIMING.expandedPoolRefreshAfterMs, true));
    } else {
      // Visible page: start due refreshes now; wait briefly only on a cold start
      // (no live pool value yet), otherwise answer at once and let them land.
      const started = req.assets.map((a) => this.refreshAsset(a.mint, LIVE_TIMING.visiblePoolRefreshAfterMs, false));
      const cold = req.assets.some((a) => a.pools.length > 0 && !a.pools.some((p) => this.isLivePool(p.address, now)));
      if (cold) waits.push(withTimeout(Promise.allSettled(started), LIVE_TIMING.coldStartWaitMs));
    }
    if (waits.length > 0) await withTimeout(Promise.allSettled(waits), LIVE_TIMING.waitTimeoutMs);
    return this.snapshot(req);
  }

  /** Background pass: refresh everything with live interest that is due. Returns ms until the next pass, or null when idle. */
  async tick(): Promise<number | null> {
    const now = this.deps.now();
    for (const [m, until] of this.tokenInterest) if (until <= now) this.tokenInterest.delete(m);
    for (const [m, a] of this.assetInterest) if (a.until <= now) this.assetInterest.delete(m);
    for (const [tf, u] of this.universeTfs) if (u.until <= now) this.universeTfs.delete(tf);
    this.syncUniverse(now);
    if (this.tokenInterest.size === 0 && this.assetInterest.size === 0) {
      // Nobody is looking: the LP Score rankings keep being refreshed in the background on their own cadence.
      const ranking = this.rankInBackground();
      if (this.deps.awaitBackground) await ranking;
      return this.universe ? LIVE_TIMING.rankingCheckMs : null;
    }

    const dueTokens = [...this.tokenInterest.keys()].filter((m) => (this.tokens.get(m)?.at ?? 0) <= now - LIVE_TIMING.tokenRefreshAfterMs);
    const jobs: Promise<unknown>[] = [];
    if (dueTokens.length > 0) jobs.push(this.refreshTokens(dueTokens));
    // Expanded assets first, then the visible page; the universe in the background (not awaited).
    const assets = [...this.assetInterest.entries()].filter(([, a]) => !a.background).sort((a, b) => Number(b[1].expanded) - Number(a[1].expanded));
    for (const [mint, a] of assets) {
      jobs.push(this.refreshAsset(mint, a.expanded ? LIVE_TIMING.expandedPoolRefreshAfterMs : LIVE_TIMING.visiblePoolRefreshAfterMs, false));
    }
    const universePass = this.refreshUniverse();
    // Background ranking after the universe pass (while Solume is in use it has just made those pools current).
    const ranking = universePass.then(() => this.rankInBackground());
    await Promise.allSettled(jobs);
    if (this.deps.awaitBackground) await ranking;
    return 5_000;
  }

  /**
   * Research capture: make every universe asset's headline and Meteora pools current. Pools come from the batched
   * Meteora listing (every pool of 40 assets per call, X and Y sides) rather than one listing per asset, so an idle
   * capture costs ≈ 10 Meteora calls instead of ≈ 150; assets whose pools are already fresher than the universe
   * cadence (someone is viewing) are not re-fetched at all. Registers no interest, so an idle object goes back to
   * sleep right after the capture instead of running per-asset universe passes. Awaits the whole pass.
   */
  async refreshForResearch(): Promise<{ assets: number; tokens: number; refreshedAssets: number; calls: number; ms: number }> {
    if (!this.universe) return { assets: 0, tokens: 0, refreshedAssets: 0, calls: 0, ms: 0 };
    const now = this.deps.now();
    const mints = this.universe.map((a) => a.mint);
    const staleTokens = mints.filter((m) => !this.isLiveToken(m, now));
    let calls = 0;
    const refreshed = new Set<string>();
    const jobs: Promise<unknown>[] = [this.refreshTokens(staleTokens).then(() => void (calls += Math.ceil(staleTokens.length / this.deps.jupiter.batchSize)))];
    for (const s of LIVE_SOURCES) {
      if (!s.listMints) continue;
      // Assets with a known pool of this source whose last answer from it is older than the universe cadence.
      const due = this.universe.filter((a) => a.pools.some((p) => s.handles(p.dexId)) && (this.sourceAt.get(a.mint)?.get(s.id) ?? 0) <= now - LIVE_TIMING.universeRefreshAfterMs);
      due.forEach((a) => refreshed.add(a.mint));
      jobs.push(this.refreshMints(s, due, () => void calls++));
    }
    await Promise.allSettled(jobs);
    return { assets: mints.length, tokens: staleTokens.length, refreshedAssets: refreshed.size, calls, ms: this.deps.now() - now };
  }

  /**
   * Batched Meteora refresh of many assets: store their eligible pools, re-fetch known pools the listing omitted (bounded).
   * With `tfs` (background ranking), the 5m / 6h history windows too, asked once per 5-minute bucket.
   */
  private async refreshMints(s: Source, assets: LiveAssetRequest[], onCall: () => void, tfs: ReadonlySet<Timeframe> = new Set()): Promise<void> {
    for (const part of chunk(assets, MINTS_PER_LIST_CALL)) {
      const at = this.deps.now();
      let listed: NormalizedPool[];
      try {
        listed = await s.listMints!(this.deps.http, part.map((a) => a.mint), at, onCall);
      } catch (err) {
        this.deps.log.warn('live.batch_list_failed', { source: s.id, mints: part.length, error: errorMessage(err) });
        continue; // the previous snapshots stay and expire by themselves; nothing is blanked
      }
      for (const { mint, pools } of part) {
        const refs = pools.filter((r) => s.handles(r.dexId));
        const known = new Set(refs.map((r) => r.address));
        const mine = listed.filter((p) => eligibleQuote({ baseMint: p.base.mint, quoteMint: p.quote.mint, dexId: p.dexId }, mint) !== null);
        const missingByPool = new Map<string, Timeframe[]>();
        if (tfs.size > 0) await mapWithConcurrency(mine, 4, async (p) => void missingByPool.set(p.address, await this.withHistory(s, p, tfs, at, true)));
        for (const p of mine) {
          this.store(p, at, missingByPool.get(p.address) ?? []);
          if (!known.has(p.address)) this.discovered.set(p.address, p);
        }
        const listedSet = new Set(mine.map((p) => p.address));
        const omitted = refs.filter((r) => !listedSet.has(r.address)).slice(0, LIVE_TIMING.omittedPoolFetches);
        await mapWithConcurrency(omitted, 3, async (r) => {
          try {
            onCall();
            const p = await s.fetchPool!(this.deps.http, r.address, at);
            if (p === null) this.storeMissing(r, s.id, at);
            else this.store(p, at, tfs.size > 0 ? await this.withHistory(s, p, tfs, at, true) : []);
          } catch (err) {
            this.deps.log.warn('live.pool_refetch_failed', { source: s.id, pool: r.address, error: errorMessage(err) });
          }
        });
        this.markSource(mint, s.id, at);
      }
    }
  }

  /** The LP score universe (all displayable eligible pools of live sources, per asset), reloaded from D1 by the caller. */
  setUniverse(assets: LiveAssetRequest[]) {
    this.universe = assets;
    this.lpCache.clear();
  }

  hasUniverse(): boolean {
    return this.universe !== null;
  }

  /** Is the universe wanted (someone used Solume within universeTtlMs)? */
  universeActive(now = this.deps.now()): boolean {
    return this.universeUntil > now;
  }

  /** Background interest for universe assets nobody is looking at. */
  private syncUniverse(now: number) {
    if (!this.universe || !this.universeActive(now)) return;
    const tfs = new Map([...this.universeTfs].map(([tf, u]) => [tf, u.until] as const));
    for (const a of this.universe) {
      const cur = this.assetInterest.get(a.mint);
      if (cur && !cur.background) continue;
      this.assetInterest.set(a.mint, { pools: a.pools, until: this.universeUntil, expanded: false, tfs, background: true });
    }
  }

  /** One background pass over the universe assets that are due, a few at a time. */
  private async refreshUniverse(): Promise<void> {
    if (this.universeRunning) return;
    const due = [...this.assetInterest.entries()].filter(([, a]) => a.background).map(([m]) => m);
    if (due.length === 0) return;
    this.universeRunning = true;
    const t0 = this.deps.now();
    try {
      await mapWithConcurrency(due, LIVE_TIMING.universeConcurrency, (m) => this.refreshAsset(m, LIVE_TIMING.universeRefreshAfterMs, false));
    } finally {
      this.universeRunning = false;
      this.universePass = { assets: due.length, ms: this.deps.now() - t0, at: t0 };
    }
  }

  /** Universe assets (mint + pools) as loaded, for the research capture. */
  universeAssets(): LiveAssetRequest[] {
    return this.universe ?? [];
  }

  /** Assets currently looked at, split by kind (on-chain observation priority; the background universe is not interest). */
  interest(): { expanded: string[]; visible: string[] } {
    const now = this.deps.now();
    const live = [...this.assetInterest.entries()].filter(([, a]) => a.until > now && !a.background);
    return { expanded: live.filter(([, a]) => a.expanded).map(([m]) => m), visible: live.filter(([, a]) => !a.expanded).map(([m]) => m) };
  }

  hasInterest(): boolean {
    return this.tokenInterest.size > 0 || this.assetInterest.size > 0;
  }

  private isLivePool(address: string, now: number): boolean {
    const p = this.pools.get(address);
    return p !== undefined && now - p.at <= LIVE_MAX_AGE_MS;
  }

  private isLiveToken(mint: string, now: number): boolean {
    const t = this.tokens.get(mint);
    return t !== undefined && now - t.at <= LIVE_MAX_AGE_MS;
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

  /** Per mint: when a contradictory Jupiter volume was last logged (at most once per 10 minutes per mint). */
  private readonly inconsistentLogged = new Map<string, number>();
  private noteInconsistent(r: TokenMarketStats, at: number) {
    if (at - (this.inconsistentLogged.get(r.mint) ?? 0) < 10 * 60_000) return;
    this.inconsistentLogged.set(r.mint, at);
    this.deps.log.warn('live.token_volume_inconsistent', { mint: r.mint, withheld: r.volumeInconsistent });
  }

  /** Fetch headline stats (batched by 100); waits for batches already in flight for these mints. */
  refreshTokens(mints: string[]): Promise<void> {
    const waits = new Set<Promise<void>>();
    const toFetch: string[] = [];
    for (const m of new Set(mints)) {
      const running = this.tokenInflight.get(m);
      if (running) waits.add(running);
      else toFetch.push(m);
    }
    for (const batch of chunk(toFetch, this.deps.jupiter.batchSize)) {
      const run = (async () => {
        const at = this.deps.now();
        const rows = await this.deps.jupiter.getTokenStats(batch);
        // Attributed by the exact mint Jupiter returns (never by position or symbol); a mint it did not return has no stats.
        const byMint = new Map(rows.map((r) => [r.mint, r]));
        for (const m of batch) this.tokens.set(m, { at, stats: byMint.get(m) ?? null });
        for (const r of rows) if (r.volumeInconsistent) this.noteInconsistent(r, at);
      })()
        .catch((err: unknown) => this.deps.log.warn('live.tokens_failed', { mints: batch.length, error: errorMessage(err) }))
        .finally(() => batch.forEach((m) => this.tokenInflight.delete(m)));
      for (const m of batch) this.tokenInflight.set(m, run);
      waits.add(run);
    }
    return Promise.allSettled([...waits]).then(() => undefined);
  }

  /**
   * Refresh one asset's pools on every live source that is due (older than
   * `refreshAfterMs`). Meteora sources are started first.
   */
  refreshAsset(mint: string, refreshAfterMs: number, interactive: boolean): Promise<void> {
    const interest = this.assetInterest.get(mint);
    if (!interest) return Promise.resolve();
    const now = this.deps.now();
    const at = this.sourceAt.get(mint);
    const bySource = new Map<Source, LivePoolRef[]>();
    for (const s of LIVE_SOURCES) bySource.set(s, []);
    for (const p of interest.pools) {
      const s = liveSourceFor(p.dexId);
      if (s) bySource.get(s)!.push(p);
    }
    const jobs: Promise<void>[] = [];
    for (const s of [...LIVE_SOURCES].sort((a, b) => a.priority - b.priority)) {
      const refs = bySource.get(s)!;
      // Meteora is listed per asset (which also discovers new pools), so an
      // expanded asset is always asked; batch sources only for known pools.
      if (refs.length === 0 && !(s.kind === 'asset' && interest.expanded)) continue;
      if ((at?.get(s.id) ?? 0) > now - refreshAfterMs && !this.missingWindow(s, refs, interest, now)) continue;
      // Interactive (expanded): only this asset's pools, so the answer is fast.
      jobs.push(s.kind === 'asset' ? this.refreshMeteora(s, mint, refs, interest, interactive) : this.refreshBatch(s, interactive ? mint : null));
    }
    return Promise.allSettled(jobs).then(() => undefined);
  }

  /**
   * A timeframe now on screen (5m / 15m / 30m / 6h come from the history buckets) that the
   * current snapshots of this source lack because it was not wanted when they
   * were fetched: refresh at once instead of waiting. A window the history
   * could not provide (missingWindows) waits for the normal cadence.
   */
  private missingWindow(s: Source, refs: LivePoolRef[], interest: AssetInterest, now: number): boolean {
    if (s.kind !== 'asset') return false;
    const tfs = [...interest.tfs.entries()].filter(([tf, until]) => until > now && HISTORY_WINDOW[tf] !== undefined).map(([tf]) => tf);
    if (tfs.length === 0) return false;
    return refs.some((r) => {
      const p = this.pools.get(r.address);
      return p !== undefined && !p.missing && tfs.some((tf) => p.volume[tf] === null && !p.missingWindows.includes(tf));
    });
  }

  /** Which history windows a pool needs for the timeframes on screen (a pool idle over the longer window needs none: its shorter windows are 0). */
  private static historyNeeded(p: NormalizedPool, tfs: ReadonlySet<Timeframe>): boolean {
    const v = p.market?.volume;
    return [...tfs].some((tf) => {
      const h = HISTORY_WINDOW[tf];
      return h !== undefined && (v?.[h.within] ?? 0) > 0;
    });
  }

  /**
   * Fetch and apply the history windows of one listed pool; returns the timeframes still missing afterwards. `cached`
   * (background ranking): a closed 5-minute bucket never changes, so a pool's windows are asked once per bucket.
   */
  private async withHistory(s: Source, p: NormalizedPool, tfs: ReadonlySet<Timeframe>, at: number, cached = false): Promise<Timeframe[]> {
    if (!LiveMarketCore.historyNeeded(p, tfs)) return [];
    const boundary = historyRange(at).boundary;
    const wanted = [...tfs].filter((tf) => HISTORY_WINDOW[tf] !== undefined);
    const has = (w: MeteoraWindows) => wanted.every((tf) => w[HISTORY_WINDOW[tf]!.key] !== null);
    const hit = cached ? this.historyCache.get(p.address) : undefined;
    let w: MeteoraWindows = { m5: null, m15: null, m30: null, h6: null };
    if (hit && hit.boundary === boundary && has(hit.w)) w = hit.w;
    else {
      try {
        await this.deps.historyGate?.acquire();
        w = await s.history!(this.deps.http, p.address, at);
      } catch (err) {
        this.deps.log.warn('live.history_failed', { source: s.id, pool: p.address, error: errorMessage(err) });
      }
      // A lagging history (no window yet) is asked again next pass.
      if (cached && has(w)) this.historyCache.set(p.address, { boundary, w });
    }
    applyMeteoraWindows(p, w);
    return wanted.filter((tf) => p.market?.volume[tf] === null);
  }

  private refreshMeteora(s: Source, mint: string, refs: LivePoolRef[], interest: AssetInterest, interactive: boolean): Promise<void> {
    return this.once(`${s.id}:${mint}`, async () => {
      const at = this.deps.now();
      const listed = await s.listAsset!(this.deps.http, mint, at, interactive);
      const known = new Set(refs.map((r) => r.address));
      const tfs = new Set([...interest.tfs.entries()].filter(([, until]) => until > at).map(([tf]) => tf));
      // 5m / 15m / 30m / 6h: one history call per active pool while such a timeframe is on screen (one response serves
      // all four; every Meteora pool: the buckets carry the fees actually collected, so dynamic-fee DLMM pools are
      // scored from real figures too).
      const missingByPool = new Map<string, Timeframe[]>();
      await mapWithConcurrency(listed, 4, async (p) => {
        missingByPool.set(p.address, await this.withHistory(s, p, tfs, at));
      });
      for (const p of listed) {
        this.store(p, at, missingByPool.get(p.address) ?? []);
        if (!known.has(p.address)) this.discovered.set(p.address, p);
      }
      // Known pools the listing omitted: ask for each one directly (bounded). A pool that is really gone
      // becomes "missing"; one the search index merely skipped keeps its values; on an error the previous
      // snapshot stays and expires by itself at 60 s — a refresh never blanks a still-valid value.
      const listedSet = new Set(listed.map((p) => p.address));
      const omitted = refs.filter((r) => !listedSet.has(r.address)).slice(0, LIVE_TIMING.omittedPoolFetches);
      await mapWithConcurrency(omitted, 3, async (r) => {
        try {
          const p = await s.fetchPool!(this.deps.http, r.address, at);
          if (p === null) this.storeMissing(r, s.id, at);
          else this.store(p, at, await this.withHistory(s, p, tfs, at));
        } catch (err) {
          this.deps.log.warn('live.pool_refetch_failed', { source: s.id, pool: r.address, error: errorMessage(err) });
        }
      });
      this.markSource(mint, s.id, at);
    });
  }

  /** Raydium / Orca: one batched refresh of every interested pool of the source (or of one asset). */
  private refreshBatch(s: Source, onlyMint: string | null): Promise<void> {
    return this.once(onlyMint ? `${s.id}:${onlyMint}` : s.id, async () => {
      const refs = new Map<string, { ref: LivePoolRef; mint: string }>();
      for (const [mint, a] of this.assetInterest) {
        if (onlyMint && mint !== onlyMint) continue;
        for (const p of a.pools) if (s.handles(p.dexId)) refs.set(p.address, { ref: p, mint });
      }
      await this.refreshPoolsOf(s, refs);
    });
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

  private store(p: NormalizedPool, at: number, missingWindows: Timeframe[]) {
    this.lpCache.clear();
    const m = p.market;
    this.pools.set(p.address, {
      address: p.address,
      dexId: p.dexId,
      source: p.source,
      at,
      missing: false,
      missingWindows,
      baseMint: p.base.mint,
      quoteMint: p.quote.mint,
      volume: m ? { ...m.volume } : { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      fees: m?.fees ?? null,
      windows: m?.windows ?? null,
      liquidityUsd: m?.liquidityUsd ?? null,
      basePriceUsd: m?.basePriceUsd ?? null,
      quotePriceUsd: m?.quotePriceUsd ?? null,
      enrichment: p.enrichment ?? null,
    });
  }

  private storeMissing(r: LivePoolRef, source: string, at: number) {
    this.lpCache.clear();
    this.pools.set(r.address, {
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

  /** Only values refreshed within 60 s leave the service. */
  snapshot(req: LiveRequest): LiveResponse {
    const now = this.deps.now();
    const tokens: Record<string, LiveToken> = {};
    for (const m of req.tokens) {
      const t = this.tokens.get(m);
      if (t && now - t.at <= LIVE_MAX_AGE_MS) tokens[m] = t;
    }
    const pools: Record<string, LivePool> = {};
    for (const a of req.assets) {
      for (const p of a.pools) {
        const s = this.pools.get(p.address);
        if (s && now - s.at <= LIVE_MAX_AGE_MS) pools[p.address] = this.withWindows(s, now);
      }
    }
    const wanted = new Set(req.assets.map((a) => a.mint));
    const discovered = [...this.discovered.values()].filter((p) => wanted.has(p.base.mint) || wanted.has(p.quote.mint));
    for (const p of discovered) this.discovered.delete(p.address);
    // Newly discovered pools are live too.
    for (const p of discovered) {
      const s = this.pools.get(p.address);
      if (s && now - s.at <= LIVE_MAX_AGE_MS) pools[p.address] = s;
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
    return {
      now,
      tokens,
      pools,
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
    // On-chain windows are rolling: [end − window, end) with end on a 10-second bucket boundary a few seconds behind now.
    const end = windowEnd(now);
    const windows: Partial<Record<Timeframe, WindowBounds>> = { ...(s.windows ?? {}) };
    for (const tf of ['5m', '15m', '30m', '1h', '6h'] as const) {
      const st = w.status[tf];
      if (!st) continue;
      windowStatus[tf] = st;
      if (st === 'warming' && w.observed?.[tf] !== undefined) windowObserved[tf] = w.observed[tf]!;
      if (w.retained?.[tf]) windowRetained[tf] = w.retained[tf]!;
      volume[tf] = st === 'complete' ? (w.volume[tf] ?? null) : null;
      const fee = w.fees[tf];
      if (st === 'complete' && fee) fees[tf] = fee;
      if (st === 'complete') windows[tf] = { start: Math.floor((end - TIMEFRAME_MS[tf]) / 1000), end: Math.floor(end / 1000), buckets: TIMEFRAME_MS[tf] / BUCKET_MS, partial: true };
    }
    return { ...s, volume, fees, windowStatus, windowObserved, windowRetained, windowLpAttributed: w.lpAttributed === true, windows: Object.keys(windows).length > 0 ? windows : s.windows };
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
    const { tf, family, at, universe, pools } = r;
    this.deps.saveRanking({ tf, family, at, universe, pools }).catch((err: unknown) => this.deps.log.warn('lp.ranking_save_failed', { tf, family, error: errorMessage(err) }));
  }

  /** Per `${tf}:${family}`: the last ranking attempt (background pass or research capture) and whether it was complete. */
  private readonly attempts = new Map<string, { at: number; complete: boolean }>();
  /** Per timeframe: when its last background ranking pass started (cadence: LIVE_TIMING.rankingEveryMs). */
  private readonly rankingPassAt = new Map<Timeframe, number>();
  private rankingRunning = false;
  /** Last background ranking pass (diagnostics): timeframes ranked, universe assets refreshed per source, duration. */
  private rankingPass: { at: number; ms: number; tfs: Timeframe[]; refreshed: Record<string, number> | 'timeout' } | null = null;
  /** Meteora 5m / 6h history windows per pool for the current 5-minute bucket (background ranking asks once per bucket). */
  private readonly historyCache = new Map<string, { boundary: number; w: MeteoraWindows }>();

  /**
   * Background LP Score ranking (alarm loop): for each timeframe whose cadence is due, make the universe current over
   * the DEXes' own HTTP APIs, then rank it. Runs with or without any user session; consumes the collector's verified
   * windows read-only — it never asks for RPC, an audit or a backfill. A request never starts it.
   */
  private async rankInBackground(): Promise<void> {
    if (!this.universe || this.rankingRunning) return;
    const t0 = this.deps.now();
    const due = TIMEFRAMES.filter((tf) => t0 - (this.rankingPassAt.get(tf) ?? Number.NEGATIVE_INFINITY) >= LIVE_TIMING.rankingEveryMs[tf]);
    if (due.length === 0) return;
    this.rankingRunning = true;
    for (const tf of due) this.rankingPassAt.set(tf, t0);
    try {
      const refreshed = await withTimeout(this.refreshForRanking(due), LIVE_TIMING.rankingRefreshTimeoutMs);
      const now = this.deps.now();
      for (const tf of due) this.rankNow(tf, now);
      this.rankingPass = { at: t0, ms: now - t0, tfs: due, refreshed: refreshed ?? 'timeout' };
    } catch (err) {
      this.deps.log.warn('lp.background_ranking_failed', { error: errorMessage(err) });
    } finally {
      this.rankingRunning = false;
    }
  }

  /**
   * Make every universe pool current for a background ranking, over the DEXes' own free HTTP APIs (the same sources a
   * page refresh uses — never RPC): Meteora by the batched listing (plus its 5m / 15m / 30m / 6h history: one call per
   * pool per 5-minute bucket serves all four),
   * Raydium and Orca by their batched pool endpoints. Assets a source answered within the universe cadence (someone is
   * viewing, or the research capture just ran) are not asked again. Returns assets refreshed per source.
   */
  private async refreshForRanking(tfs: readonly Timeframe[]): Promise<Record<string, number>> {
    const universe = this.universe ?? [];
    const now = this.deps.now();
    const history = new Set(tfs.filter((tf) => HISTORY_WINDOW[tf] !== undefined));
    const boundary = historyRange(now).boundary;
    for (const [address, h] of this.historyCache) if (h.boundary < boundary) this.historyCache.delete(address);
    const refreshed: Record<string, number> = {};
    await Promise.allSettled(
      LIVE_SOURCES.map(async (s) => {
        const due = universe.filter((a) => {
          const refs = a.pools.filter((p) => s.handles(p.dexId));
          if (refs.length === 0) return false;
          return (this.sourceAt.get(a.mint)?.get(s.id) ?? 0) <= now - LIVE_TIMING.universeRefreshAfterMs || (s.kind === 'asset' && this.lacksWindow(refs, history));
        });
        if (due.length === 0) return;
        refreshed[s.id] = due.length;
        if (s.listMints) await this.refreshMints(s, due, () => undefined, history);
        else if (s.refreshPools) {
          const refs = new Map(due.flatMap((a) => a.pools.filter((p) => s.handles(p.dexId)).map((ref) => [ref.address, { ref, mint: a.mint }] as const)));
          await this.once(`${s.id}:ranking`, () => this.refreshPoolsOf(s, refs));
        }
      }),
    );
    return refreshed;
  }

  /** A live Meteora pool of these whose snapshot lacks a wanted history window (not one the history could not provide). */
  private lacksWindow(refs: readonly LivePoolRef[], tfs: ReadonlySet<Timeframe>): boolean {
    if (tfs.size === 0) return false;
    return refs.some((r) => {
      const p = this.pools.get(r.address);
      return p !== undefined && !p.missing && [...tfs].some((tf) => p.volume[tf] === null && !p.missingWindows.includes(tf));
    });
  }

  /**
   * Rank one timeframe now, from in-memory state (background pass, or the research capture right after its refresh;
   * never a request). Per DEX: a ranking is published only from a complete universe (≥ 90 % of the DEX's pools live
   * with the timeframe's window, and ≤ 10 % of its on-chain windows pending) and replaces the previous one whole; an
   * incomplete universe publishes nothing and leaves the previous ranking in place. There is no cross-DEX ranking.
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
    for (const family of this.venues) {
      const key = `${tf}:${family}`;
      this.attempts.set(key, { at: now, complete: complete[family]! });
      if (!complete[family]) continue;
      const list = inputsByFamily.get(family) ?? [];
      publish(key, rankingFrom(tf, family, now, activeUniverseSize(list), list, scoreUniverse(list, family, min)));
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
    const ranking = prev && now - prev.at <= LP_RETAIN_MS[tf] ? prev : null;
    const last = this.attempts.get(key);
    const current = ranking !== null && last?.complete === true && last.at === ranking.at && now - ranking.at <= 2 * LIVE_TIMING.rankingEveryMs[tf];
    return { ranking, state: { status: ranking ? (current ? 'ranked' : 'refreshing') : prev ? 'expired' : 'warming', rankedAt: prev?.at ?? null } };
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
      const input = lpInputFor(this.withWindows(p, now), tf);
      if (input) inputsByFamily.set(family, [...(inputsByFamily.get(family) ?? []), input]);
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
      const quoteMint = QUOTES.has(p.baseMint) ? p.baseMint : p.quoteMint;
      const quote: QuoteKind | null = quoteMint === USDC_MINT ? 'USDC' : quoteMint === WSOL_MINT ? 'SOL' : null;
      const volume = this.withWindows(p, now).volume[tf];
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
        if (st !== 'complete') h.pending++;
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

  /** Share of one family's universe pools answered (live, or confirmed gone) within 60 s, with the timeframe's window. */
  private universeCoverage(tf: Timeframe, now: number, family: string = LP_UNIVERSE_FAMILY): number {
    if (!this.universe) return 0;
    const since = this.universeTfs.get(tf)?.since ?? now;
    let total = 0;
    let ok = 0;
    for (const a of this.universe) {
      for (const r of a.pools) {
        if (dexFamily(r.dexId) !== family) continue;
        total++;
        const p = this.pools.get(r.address);
        if (!p || now - p.at > LIVE_MAX_AGE_MS) continue;
        // Meteora 5m / 6h come from the history fetched only while such a timeframe is wanted: a pool counts
        // once its snapshot carries that window (or was asked for it since the timeframe came on screen).
        if (HISTORY_WINDOW[tf] !== undefined && dexFamily(p.dexId) === 'meteora' && !p.missing && p.volume[tf] === null && !p.missingWindows.includes(tf) && p.at < since) continue;
        ok++;
      }
    }
    return total === 0 ? 1 : ok / total;
  }

  /** Counters for /api/status. */
  stats() {
    return {
      tokens: this.tokens.size,
      pools: this.pools.size,
      interestedTokens: this.tokenInterest.size,
      interestedAssets: [...this.assetInterest.values()].filter((a) => !a.background).length,
      universe: {
        assets: this.universe?.length ?? null,
        pools: this.universe?.reduce((n, a) => n + a.pools.length, 0) ?? null,
        active: this.universeActive(),
        background: [...this.assetInterest.values()].filter((a) => a.background).length,
        lastPass: this.universePass,
        coveragePct: Object.fromEntries([...this.universeTfs.keys()].map((tf) => [tf, Math.round(this.universeCoverage(tf, this.deps.now()) * 1000) / 10])),
      },
      // Published LP Score rankings: age and population per timeframe and DEX (and whether the last attempt was complete).
      rankings: Object.fromEntries([...this.published].map(([k, r]) => [k, { ageSec: Math.round((this.deps.now() - r.at) / 1000), universe: r.universe, scored: r.pools.length, lastAttempt: this.attempts.get(k)?.complete ?? null }])),
      // Raydium / Orca on-chain windows per timeframe: tracked live pools, pending (incl. down) and down (stream).
      windows: Object.fromEntries((['5m', '15m', '30m', '1h', '6h'] as const).flatMap((tf) => this.venues.filter((f) => f !== LP_UNIVERSE_FAMILY).map((f) => [`${tf}:${f}`, this.windowHealth(tf, this.deps.now(), f)]))),
      rankingPass: this.rankingPass,
      inflight: this.inflight.size + this.tokenInflight.size,
    };
  }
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

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([p, new Promise<undefined>((r) => setTimeout(() => r(undefined), ms))]);
}

const QUOTES = new Set([USDC_MINT, WSOL_MINT]);
const numOr = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * LP Opportunity Score inputs for one live pool and timeframe, using the best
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
  const meta = p.enrichment?.metadata ?? {};
  let lpFees: LpInput['lpFees'] = null;
  const estimate = (share: number | null): LpInput['lpFees'] => {
    const rate = numOr(info.feeRatePct);
    if (info.feeModel !== 'fixed' || rate === null || volume === null || share === null) return null;
    return { usd: ((volume * rate) / 100) * share, source: 'estimate', estimated: true };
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
    else lpFees = estimate(numOr(meta.lpFeeShare));
  }
  const quoteMint = QUOTES.has(p.baseMint) ? p.baseMint : p.quoteMint;
  const quote: QuoteKind | null = quoteMint === USDC_MINT ? 'USDC' : quoteMint === WSOL_MINT ? 'SOL' : null;
  return { address: p.address, assetMint, dexId: p.dexId, volumeUsd: volume, lpFees, liquidityUsd: p.liquidityUsd, window: p.windows?.[tf] ?? null, quote };
}
