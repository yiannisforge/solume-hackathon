/**
 * Shapes returned by Solume's public Worker API. The frontend depends only on
 * these types, never on any third-party provider response format.
 *
 * Current market values (price, change, volume, fees, liquidity, volume shares)
 * are only present when refreshed within the last 60 s; each carries the time
 * it was fetched (`…At`) so the browser can also stop showing it once it ages
 * past 60 s. Structural data (identity, DEX, pool type, bin/tick, configured
 * fee, creation time) has no such limit.
 */
import type { AssetStatus, AssetType, CandidateStatus, SourceHealth, Timeframe, TokenMarketProviderId } from './domain';
import type { MarketActivity } from './market-activity';
import type { LpRankingState, LpRankingStatus, LpScore } from './lp-score';
import type { VolumeSplit } from './markets';
import type { FeeModel, FeeValue } from './pools';
import type { PriceRangesView } from './ranges';
import type { UnderlyingView } from './underlying';
import type { TrackedFamily } from './venues';

export type TimeframeValues<T> = Record<Timeframe, T>;

/** [unix ms, price usd] */
export type SparkPoint = [number, number];

/** Token-2022 transfer-fee configuration read from the mint account. */
export interface TransferFeeView {
  tokenProgram: 'spl-token' | 'token-2022' | 'unknown' | null;
  hasTransferFee: boolean;
  currentBps: number;
  /** Raw u64 maximum fee in base units, or "unlimited". */
  maxFee: string | null;
  pendingBps: number | null;
  pendingEpoch: number | null;
  /** A fee-config authority exists, so the fee can be changed. */
  mutable: boolean;
  extensions: string[];
  checkedAt: number | null;
}

/** Structural: which DEXes have eligible pools for an asset (no market values). */
export interface DexPresence {
  dexId: string;
  dexName: string;
  poolCount: number;
}

/** Highest LP Activity Score among an asset's eligible Meteora pools for the selected timeframe. */
export interface BestLpView {
  address: string;
  /** DEX family the score ranks within (meteora | raydium | orca). */
  family: string;
  dexName: string;
  /** "TTWO / USDC". */
  pair: string | null;
  /** "DLMM · Bin 5 · 0.02%": tells two pools of the same pair apart (an asset often has several TTWO / USDC pools). */
  info: string | null;
  lp: LpScore;
}

/** Where the asset's live eligible pool volume trades, for the selected timeframe. */
export interface VolumeSplitView extends VolumeSplit {
  /** Oldest fetch time among the pool values used (null when not computed). */
  asOf: number | null;
}

export interface AssetListItem {
  mint: string;
  symbol: string;
  name: string;
  issuer: string | null;
  issuerId: string | null;
  assetType: AssetType;
  underlyingSymbol: string | null;
  underlyingName: string | null;
  status: AssetStatus;
  logoUrl: string | null;
  /** When the headline (token-market provider) values were fetched by Solume's central schedule; null = no snapshot. */
  headlineAt: number | null;
  /**
   * live = within its scheduled refresh; stale = the latest valid snapshot, served while its refresh is late or failing
   * (headlineAt says when it was fetched); refreshing = not fetched yet; none = the provider has no data for this token.
   */
  headlineStatus: 'live' | 'stale' | 'refreshing' | 'none';
  /** The snapshot counts as live until this time (its next scheduled refresh + grace); null without a snapshot. */
  headlineFreshUntil?: number | null;
  /** The interval behind a candle-built figure for the selected timeframe (GMGN 15M / 30M: complete 5-minute candles). */
  headlineWindow?: { start: number; end: number; buckets: number } | null;
  /**
   * The provider's own update time for this token (Jupiter `updatedAt`): its rolling windows end there, not at
   * headlineAt (Solume's fetch) and not at the viewer's clock. Null when the provider reports none.
   */
  headlineSourceAt?: number | null;
  /**
   * A price change Solume computed from its own samples of the provider's price (Jupiter 15M / 30M): the two sample times
   * it compares (unix ms; start = the reference price, end = the current snapshot). Null for the provider's own windows,
   * and when no figure could be computed (not enough history yet, or a gap in the samples).
   */
  headlineChangeWindow?: { start: number; end: number } | null;
  /** Headline values for the selected timeframe (null without a snapshot, or when the provider has no such window). */
  priceUsd: number | null;
  priceChange: number | null;
  volume: number | null;
  /**
   * Why `volume` is null although the headline is live: Jupiter's nested window figures contradicted each other, or its
   * figure for the window came from an update older than the window (withheld, never corrected).
   */
  volumeIssue?: 'source_inconsistent' | 'source_stale' | 'no_window' | 'source_unavailable' | PoolVolumeIssueView | null;
  /** Why the selected timeframe's price change is withheld: the provider's figure describes an interval that has ended. */
  changeIssue?: 'source_stale' | null;
  /**
   * Under the CoinGecko token-market provider only: the source of this asset's PRICE and price change, and for
   * Jupiter, why CoinGecko's price could not stand (null after a restart, until the next refresh says). Absent under
   * the other providers, and without a snapshot.
   */
  headlineSource?: { id: 'coingecko' | 'jupiter'; label: string; fallback: TokenFallbackReasonView | null } | null;
  /**
   * Under the CoinGecko provider only: the source of the selected timeframe's `volume`. `kind` token = that source's
   * token-wide rolling window (Jupiter: 5M / 1H / 6H / 24H); pools = the sum over the asset's CoinGecko-covered pools
   * (15M / 30M; see volumeCoverage) — never token-wide volume. `at` = when Solume fetched it (pools: the oldest pool
   * figure), `sourceAt` = the source's own update time; both null after a restart until the next refresh.
   * `carried` = the source did not answer the last refresh and its previous figure is shown. Null = the asset has no
   * volume source for this timeframe (see volumeIssue).
   */
  volumeSource?: { id: 'coingecko' | 'jupiter'; label: string; kind: 'token' | 'pools'; at: number | null; sourceAt: number | null; carried?: boolean } | null;
  /**
   * Covered-pool volume only (volumeSource.kind = pools): the pools tracked, their share of CoinGecko's own token-level
   * 24h volume (null = it reports none) and the fetch time of the oldest pool figure. Null / absent otherwise.
   */
  volumeCoverage?: { pools: number; share: number | null; asOf: number } | null;
  /** Number of eligible SOL/USDC pools (structural). */
  poolCount: number;
  dexes: DexPresence[];
  /** Live volume split for the selected timeframe; null when not requested (beyond the visible page). */
  split: VolumeSplitView | null;
  sparkline: SparkPoint[];
  /** The time window the sparkline is drawn on ([now − timeframe, now], ms): points sit at their real times, a gap stays a gap. */
  sparklineWindow?: { start: number; end: number };
  transferFee: TransferFeeView | null;
  /** Best LP Activity Score among the asset's SOL-quoted Meteora pools for the selected timeframe; null = none scoreable. */
  bestLpSol: BestLpView | null;
  /** Best LP Activity Score among the asset's canonical-USDC-quoted Meteora pools for the selected timeframe; null = none scoreable. */
  bestLpUsdc: BestLpView | null;
  /** Sort key: the highest selected-timeframe Vol/TVL among the asset's eligible Meteora pools (live volume, liquidity ≥ $100); null = none. */
  volTvl: number | null;
  /** Sort keys: the highest selected-timeframe volume among the asset's live eligible Meteora SOL-quoted / USDC-quoted pools (the pool rows' own figure, never a sum); null = no such pool with a live volume. */
  solPoolVolume: number | null;
  usdcPoolVolume: number | null;
  /** Sort keys: the highest per-pool selected-timeframe Vol/TVL (each pool's own volume / its current TVL, ≥ $100 of liquidity) among the asset's live eligible Meteora SOL-quoted / USDC-quoted pools — the pool rows' own ratio, never summed; 0 is a value, null = no such pool. */
  solVolTvl: number | null;
  usdcVolTvl: number | null;
  /** The asset's main Meteora pools for the selected timeframe (by volume), and how many others it has; null = not requested (beyond the page). */
  meteora: { usdc: PoolView | null; sol: PoolView | null; otherCount: number } | null;
  /** Per tracked venue (Meteora, Raydium, Orca) in scope: the top USDC and SOL pool by selected-timeframe volume; empty = not requested. */
  venues: VenueView[];
  /**
   * Best LP Score per venue and quote (each venue ranked within its own DEX only; never a cross-DEX winner).
   * Meteora's entries equal bestLpSol / bestLpUsdc. Empty while nothing is scoreable or outside scope.
   */
  lpVenues: LpVenueView[];
  /**
   * BEST per quote (two or three DEXes selected): the asset's single pool with the highest venue LP Score among the
   * selected DEXes — a real pool (shown in the card's top rows) with its own venue score, never a separate cross-DEX
   * ranking; with the highest single-pool LP fees, volume and Vol/TVL among them. null for a single DEX (its venue row
   * is the answer), outside the tracked scope and from older responses.
   */
  lpBest?: LpBestView | null;
  /** Token links (explorers, GMGN). */
  links: ExternalLink[];
  isNew: boolean;
  hasNewPool: boolean;
  /** Underlying market intelligence: labelled reference price, session and token / underlying divergence (never a signal). */
  underlying: UnderlyingView;
  /**
   * The selected timeframe's highest and lowest observed prices: on-chain (token price samples) and on the underlying's
   * market (1-minute bars over the window's US trading sessions), each with coverage and freshness; null in older
   * responses / when not computed.
   */
  ranges?: PriceRangesView | null;
}

/** GET /api/config: public product configuration the UI renders from. */
export interface AppConfigResponse {
  /** Tracked DEX families switched on (feature flags), in Meteora, Raydium, Orca order. */
  dexes: TrackedFamily[];
  /**
   * The token-market provider (TOKEN_MARKET_PROVIDER): the timeframes it reports token volume for (`timeframes`) and
   * those with a token price change (`changeTimeframes`: its own windows plus the ones Solume computes from its samples).
   */
  tokenMarket?: {
    provider: TokenMarketProviderId;
    label: string;
    timeframes: Timeframe[];
    changeTimeframes?: Timeframe[];
    /**
     * The provider's second source (CoinGecko → Jupiter), with the windows IT reports: it supplies the token-wide volume
     * of every asset at those windows, and the whole headline of the assets the provider cannot price. At the other
     * windows volume exists only as the provider's covered-pool sum.
     */
    fallback?: { provider: TokenMarketProviderId; label: string; timeframes: Timeframe[] };
  };
  /** Market Activity (CoinGecko on-chain pools) is switched on and configured: the card offers its panel. Absent / false = it does not exist. */
  marketActivity?: boolean;
  /**
   * Optional integrations that are enabled AND configured, so the page credits only the providers actually in use:
   * `underlying` = the Alpaca underlying-market layer; `helius` = on-chain reads through the Helius key. Absent = none.
   */
  integrations?: { underlying?: boolean; helius?: boolean };
}

/** Why an asset's price (and whole headline) comes from the fallback source under the CoinGecko provider (see TokenFallbackReason). */
export type TokenFallbackReasonView = 'coingecko_unavailable' | 'budget' | 'no_price' | 'stale_price' | 'multiplier_unknown' | 'thin_liquidity' | 'price_disagrees' | 'price_unconfirmed';
/** Why a CoinGecko-priced asset's covered-pool volume (15M / 30M) is withheld (see PoolVolumeIssue). */
export type PoolVolumeIssueView = 'no_pools' | 'pools_pending' | 'pools_stale' | 'low_coverage';

/**
 * GET /api/assets/:mint/activity: where the asset trades across Solana DEXes, from CoinGecko's on-chain pool data.
 * Every figure describes the pools CoinGecko indexes for the asset (not the whole of Solana); none of it enters the
 * LP Score or the pool listings.
 */
export interface MarketActivityResponse {
  mint: string;
  symbol: string;
  timeframe: Timeframe;
  generatedAt: number;
  /**
   * ok = every tracked pool has current figures; warming = pools found, their first refresh is under way (buy / sell
   * volume not complete yet); pending = not fetched yet; no_pools = CoinGecko lists no pool of the asset that traded in
   * the last 24 hours; off = Market Activity is switched off.
   */
  status: 'ok' | 'warming' | 'pending' | 'no_pools' | 'off';
  /**
   * The selected window's figures are not current: a pool figure is older than its refresh schedule allows, or half or
   * more of the window's volume comes from figures fetched longer ago than the window is long (CoinGecko unreachable,
   * or the call budget spent). A smaller late part is `activity.freshness.state === 'partial'`.
   */
  stale: boolean;
  /**
   * Present and true while pool refreshes are waiting on Solume's CoinGecko request allowance: the figures are being
   * refreshed less often than their schedule (busy pools every 2.5 minutes) right now. Never set silently: the panel says so.
   */
  limited?: boolean;
  activity: MarketActivity | null;
  /**
   * How complete the pool set is: pools tracked against pools seen trading at discovery, and the tracked 24h volume
   * against CoinGecko's own token-level 24h volume (`share`; null when CoinGecko reports none).
   */
  coverage: {
    trackedPools: number;
    discoveredPools: number;
    /** More pool pages existed than were read (assets with hundreds of small pools). */
    truncated: boolean;
    trackedVolume24h: number | null;
    tokenVolume24h: number | null;
    share: number | null;
    discoveredAt: number | null;
  } | null;
  /**
   * Only while `status` is pending: why nothing is held yet, and when collection can go on (unix ms; null = now or
   * unknown). queued = being fetched or next in line; allowance = Solume's own CoinGecko request allowance has nothing
   * for it right now; paused = CoinGecko rate-limited or failed, calls resume at `resumesAt`; retrying = this token's
   * last fetch failed; unavailable = the collector does not know the token (it has just restarted, or the token is
   * not one it collects).
   */
  collection?: { state: 'queued' | 'allowance' | 'paused' | 'retrying' | 'unavailable'; resumesAt: number | null };
  /** Required attribution, shown wherever these figures are. */
  attribution: { label: string; url: string };
}

/**
 * The SOL/USD reference for the USD/SOL display currency: SOL's price from the token-market source (Jupiter), kept in
 * the same central cache and schedule as every token price. Always a USD price; display conversion only.
 */
export interface SolReferenceView {
  priceUsd: number;
  /** When Solume fetched it (ms). */
  at: number;
  /** The provider's own update time for SOL (ms), when it reports one. */
  sourceAt: number | null;
  /** Current until this time (its scheduled refresh + grace); later it must not be used for conversion. */
  freshUntil: number;
  source: string;
}

export interface AssetListResponse {
  timeframe: Timeframe;
  generatedAt: number;
  /** SOL/USD reference from the same read as the page (null: not fetched yet). Absent in older responses. */
  solReference?: SolReferenceView | null;
  total: number;
  limit: number;
  offset: number;
  items: AssetListItem[];
  /** Σ live headline volume for the timeframe over matching assets (only those with live data). */
  /** null at a timeframe the token-market source has no window for (15M / 30M): unavailable, never estimated. */
  totalVolume: number | null;
  /**
   * How many assets totalVolume sums: matching assets with a current snapshot AND a figure for the window. A withheld or
   * unavailable figure is left out (never counted as $0). Absent in responses of earlier versions.
   */
  volumeCount?: number;
  /** Matching assets whose headline is live. */
  liveCount: number;
  /** LP scores are ranked (false while the scoring universe is warming up: every score is —). */
  lpReady: boolean;
  /** Per DEX family: its scoring universe is ranked (Meteora's entry equals lpReady). */
  lpReadyByVenue: Record<string, boolean>;
  /** Per DEX family: scoreable pools that traded in the timeframe (the percentile population); below LP_MIN_UNIVERSE_POOLS no score is published. */
  lpUniverseByVenue: Record<string, number>;
  /** Per DEX family: ranking state (ranked / refreshing with the previous ranking / warming / expired) and when it was ranked. */
  lpStateByVenue?: Record<string, LpRankingState>;
}

/** One quote's BEST pool among the selected DEXes for an asset. */
export interface LpBestQuoteView {
  /**
   * The pool with the highest venue LP Score of this quote among the selected DEXes (family = its DEX; lp = its own
   * venue score, ranked within that DEX only — the same pool and score as that DEX's cell); null = none scored.
   */
  best: BestLpView | null;
  /** Selected DEXes with no ranking served right now (warming up / expired): their pools are not among the candidates. */
  unranked: string[];
  /** The single pool with the highest selected-timeframe LP fees / pool volume / Vol/TVL of this quote among the selected DEXes (never a sum); null = none. */
  lpFees?: PoolMetricView | null;
  poolVolume?: PoolMetricView | null;
  volTvl?: PoolMetricView | null;
}

/** One selected-DEX pool metric: its value and the pool it comes from. */
export interface PoolMetricView {
  value: number;
  address: string;
  /** DEX family of the winning pool, and its display name. */
  family: string;
  dexName: string;
  /** "TTWO / USDC". */
  pair: string | null;
}

export interface LpBestView {
  /** The selected DEX families BEST is taken among (two or three, in Meteora, Raydium, Orca order). */
  scope: string[];
  sol: LpBestQuoteView;
  usdc: LpBestQuoteView;
}

/** An asset's best scoreable SOL and USDC pool on one DEX (scores are relative to that DEX's pools only). */
export interface LpVenueView {
  family: string;
  name: string;
  /** That venue has a ranking to serve: current, or the previous one while it refreshes (false = warming / expired: no scores). */
  ready: boolean;
  /** ranked / refreshing (previous complete ranking still served) / warming (never ranked) / expired. */
  status?: LpRankingStatus;
  /** When the served ranking was computed (expired: the last one); null = never ranked. */
  rankedAt?: number | null;
  /** Scoreable pools of that venue that traded in the timeframe (the percentile population); below LP_MIN_UNIVERSE_POOLS no score is published. */
  universe: number;
  /**
   * Raydium / Orca short windows: the DEX's on-chain windows cannot be ranked now ('unavailable' = stream down,
   * 'warming' = not yet observed / verified). While set, `universe` is not a current population: never "insufficient".
   */
  shortWindows?: 'unavailable' | 'warming';
  sol: BestLpView | null;
  usdc: BestLpView | null;
}

/** One tracked venue's main pools for the selected timeframe. */
export interface VenueView {
  family: string;
  name: string;
  usdc: PoolView | null;
  sol: PoolView | null;
  otherCount: number;
  /** Σ live selected-timeframe volume over the venue's eligible pools (null = none live). */
  volume: number | null;
}

export interface PoolEnrichmentView {
  source: string;
  /** "DLMM", "DAMM v2", "CLMM", "CPMM", "AMM v4", "Whirlpool", "Splash". */
  poolType: string | null;
  binStep: number | null;
  tickSpacing: number | null;
  /** Configured (base) fee rate in percent. */
  feeRatePct: number | null;
  variableFee: 'dynamic' | 'adaptive' | null;
  /** "DLMM · Bin 10 · 0.10%". */
  summary: string | null;
}

export interface PoolView {
  network: string;
  address: string;
  dexId: string;
  dexName: string;
  /** DEX family ("meteora", "raydium", …) and its display name. */
  family: string;
  familyName: string;
  baseMint: string;
  quoteMint: string;
  /** "TTWO / SOL": asset first, WSOL shown as SOL. */
  pair: string;
  quoteKind: 'USDC' | 'SOL' | null;
  /** A free live source measures this DEX (Meteora, Raydium, Orca). */
  measured: boolean;
  /** When the values were fetched; null = no snapshot within 15 minutes (values are null). */
  liveAt: number | null;
  /** The values are the last successful snapshot, older than 60 s (a refresh is late or failing). */
  stale?: boolean;
  volumes: TimeframeValues<number | null>;
  /** LP-attributable fees per timeframe (Raydium / Orca totals scaled by the LP share; null when that share is unknown). */
  fees: TimeframeValues<FeeValue | null>;
  /**
   * Share of the swap fee kept by LPs for this pool: Raydium / Orca the configured share, applied to their total
   * figures; Meteora the share it reports for the pool (LP fees ÷ (LP + protocol fees)), applied to a ≈ estimate only —
   * reported Meteora fees are LP-only already. null = unknown (no estimate is shown then).
   */
  lpFeeShare: number | null;
  /** Timeframes whose fees are the exact LP-attributable amount emitted per swap (Orca lp_fee), not a share of a total. */
  lpFeeExact?: Timeframe[];
  /**
   * Where each timeframe's volume comes from: meteora = Meteora's Data API (1H / 24H rolling, 5M / 6H from its
   * five-minute history); onchain = the pool's swap events (rolling, ending on a 10-second boundary behind the fetch);
   * api = the DEX's own rolling 24 h figure at the last refresh. null = no value.
   */
  windowSource: TimeframeValues<'meteora' | 'onchain' | 'api' | null>;
  /** Timeframes whose volume and fees are measured on-chain from the pool's swap events (Raydium, Orca 5m/1h/6h). */
  onchain: Timeframe[];
  /** On-chain timeframes whose window is not yet fully observed (shown as warming up, never extrapolated). */
  warming: Timeframe[];
  /** In the on-chain observation set, but its stream is down: no short window can be measured now (not "outside the set"). */
  windowsDown: boolean;
  /** On-chain timeframes observed in full but not currently verified against the chain (shown as —). */
  unverified: Timeframe[];
  feeModel: FeeModel | null;
  /** LP Activity Score for the selected timeframe, relative to the scoreable pools of this pool's own DEX; null = not scoreable now. */
  lp: LpScore | null;
  /** Why there is no score right now (null when `lp` is set). */
  lpReason: string | null;
  /** On-chain timeframes still warming up: milliseconds of the window observed so far ("warming up · 38m / 1h"). */
  warmingObservedMs: Partial<Record<Timeframe, number>>;
  /**
   * On-chain timeframes whose shown values are the LAST VERIFIED window while the current one is being observed or
   * audited (stale-while-revalidate): 'being verified' | 'window being observed' | 'reconnecting'. Values are real,
   * verified figures, replaced atomically when the new window verifies.
   */
  retained: Partial<Record<Timeframe, string>>;
  /** For those held-over windows: when the value shown was verified (ms); its interval is in `windows`. Absent in older responses. */
  retainedAt?: Partial<Record<Timeframe, number>>;
  /**
   * Exact interval (unix seconds) behind a window built from Meteora's 5-minute history buckets.
   * 5m: the last COMPLETE bucket [start, end) — it ended 0–5 min before the fetch (partial = false).
   * 6h: [start, end] = the 72 complete buckets before the in-progress one plus the in-progress bucket,
   * end = the fetch time (partial = true). Volume and fees of that timeframe cover exactly this interval.
   */
  windows: Partial<Record<Timeframe, { start: number; end: number; buckets: number; partial: boolean }>> | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  /** On-chain creation time (structural). */
  poolCreatedAt: number | null;
  /** First eligible pool ever observed for this asset on this DEX, within 24 h. */
  isNew: boolean;
  enrichment: PoolEnrichmentView | null;
  links: ExternalLink[];
}

export interface ExternalLink {
  label: string;
  url: string;
  /** The pool's own page on its DEX. */
  native?: boolean;
}

export interface EvidenceView {
  sourceId: string;
  sourceLabel: string;
  sourceType: string;
  strength: string;
  evidenceType: string;
  reference: string | null;
  issuerId: string | null;
  firstObservedAt: number;
  observedAt: number;
}

export interface AssetDetailResponse {
  asset: AssetListItem & {
    isin: string | null;
    verificationSource: string | null;
    verifiedAt: number | null;
    links: ExternalLink[];
  };
  evidence: EvidenceView[];
  timeframe: Timeframe;
}

export interface AssetPoolsResponse {
  mint: string;
  symbol: string;
  timeframe: Timeframe;
  generatedAt: number;
  solReference?: SolReferenceView | null;
  /** Eligible pools, Meteora first, each group by selected-timeframe volume (desc). */
  pools: PoolView[];
  /** Meteora selection by selected-timeframe volume (addresses into `pools`). */
  meteora: { usdc: string | null; sol: string | null; others: string[] };
  /** Per tracked venue: top USDC / SOL pool and the rest (addresses into `pools`), venues by live volume. */
  venues: { family: string; name: string; usdc: string | null; sol: string | null; others: string[]; volume: number | null }[];
  split: VolumeSplitView;
  /** LP scores are ranked (false while the scoring universe is warming up). */
  lpReady: boolean;
  /** Per DEX family: its scoring universe is ranked. */
  lpReadyByVenue: Record<string, boolean>;
  /** Per DEX family: scoreable pools that traded in the timeframe (the percentile population); below LP_MIN_UNIVERSE_POOLS no score is published. */
  lpUniverseByVenue: Record<string, number>;
  /** Per DEX family: ranking state and when it was ranked. */
  lpStateByVenue?: Record<string, LpRankingState>;
}

export interface CandidateView {
  mint: string;
  symbol: string | null;
  name: string | null;
  firstSeen: number;
  lastSeen: number;
  sourceDex: string | null;
  sourcePool: string | null;
  reason: string;
  score: number;
  status: CandidateStatus;
  evidence: unknown;
}

export interface CandidateListResponse {
  total: number;
  items: CandidateView[];
}

export interface SourceStatusView {
  id: string;
  label: string;
  kind: string;
  status: SourceHealth;
  lastAttempt: number | null;
  lastSuccess: number | null;
  error: string | null;
  stats: Record<string, unknown> | null;
}

export interface StatusResponse {
  generatedAt: number;
  environment: string;
  counts: {
    verified: number;
    corroborated: number;
    rejected: number;
    candidates: number;
    pools: number;
    assetsWithMarkets: number;
    dexes: number;
  };
  live: {
    /** Oldest live headline among assets with eligible markets (null = none live). */
    headlineAsOf: number | null;
    liveAssets: number;
    trackedAssets: number;
    maxAgeSeconds: number;
  };
  sources: SourceStatusView[];
  jobs: SourceStatusView[];
}

export interface FiltersResponse {
  issuers: { id: string; name: string; count: number }[];
  assetTypes: { id: AssetType; count: number }[];
  dexes: { id: string; name: string; poolCount: number }[];
}

/**
 * Public support configuration. Everything here is intentionally public: a Stripe hosted
 * Payment Link, a receiving wallet address and the canonical USDC mint. No secret is involved.
 */
export interface SupportConfigResponse {
  /** Stripe hosted Payment Link (card / Apple Pay / Google Pay); null = not configured. */
  stripeUrl: string | null;
  /** Public Solana address that receives SOL and USDC support; null = not configured. */
  solanaAddress: string | null;
  /** Canonical Solana mainnet USDC mint (for Solana Pay `spl-token`). */
  usdcMint: string;
  /** Label and message shown in wallets for a Solana Pay transfer request (public metadata; no memo). */
  label: string;
  message: string;
}

export type { MarketStatusResponse, MarketStatusView, UnderlyingView } from './underlying';
export type { OnchainRangeView, PriceRangesView, UnderlyingRangeView } from './ranges';

export interface ApiErrorBody {
  error: { code: string; message: string };
}
