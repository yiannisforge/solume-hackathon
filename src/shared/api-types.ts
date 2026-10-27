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
import type { AssetStatus, AssetType, CandidateStatus, SourceHealth, Timeframe } from './domain';
import type { LpScore } from './lp-score';
import type { VolumeSplit } from './markets';
import type { FeeModel, FeeValue } from './pools';
import type { UnderlyingView } from './underlying';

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

/** Highest LP Opportunity Score among an asset's eligible Meteora pools for the selected timeframe. */
export interface BestLpView {
  address: string;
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
  /** When the headline (Jupiter token-level) values were fetched; null = not live. */
  headlineAt: number | null;
  /** live; refreshing = requested but not refreshed within 60 s; none = Jupiter has no data for this token. */
  headlineStatus: 'live' | 'refreshing' | 'none';
  /** Headline values for the selected timeframe (null unless live). */
  priceUsd: number | null;
  priceChange: number | null;
  volume: number | null;
  /** Number of eligible SOL/USDC pools (structural). */
  poolCount: number;
  dexes: DexPresence[];
  /** Live volume split for the selected timeframe; null when not requested (beyond the visible page). */
  split: VolumeSplitView | null;
  sparkline: SparkPoint[];
  transferFee: TransferFeeView | null;
  /** Best LP Opportunity Score among the asset's SOL-quoted Meteora pools for the selected timeframe; null = none scoreable. */
  bestLpSol: BestLpView | null;
  /** Best LP Opportunity Score among the asset's canonical-USDC-quoted Meteora pools for the selected timeframe; null = none scoreable. */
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
  /** Token links (explorers, GMGN). */
  links: ExternalLink[];
  isNew: boolean;
  hasNewPool: boolean;
  /** Underlying market intelligence: labelled reference price, session and token / underlying divergence (never a signal). */
  underlying: UnderlyingView;
}

export interface AssetListResponse {
  timeframe: Timeframe;
  generatedAt: number;
  total: number;
  limit: number;
  offset: number;
  items: AssetListItem[];
  /** Σ live headline volume for the timeframe over matching assets (only those with live data). */
  totalVolume: number;
  /** Matching assets whose headline is live. */
  liveCount: number;
  /** LP scores are ranked (false while the scoring universe is warming up: every score is —). */
  lpReady: boolean;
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
  /** When the current values were fetched (≤ 60 s); null = not live (values are null). */
  liveAt: number | null;
  volumes: TimeframeValues<number | null>;
  fees: TimeframeValues<FeeValue | null>;
  /** Timeframes whose volume and fees are measured on-chain from the pool's swap events (Raydium, Orca 5m/1h/6h). */
  onchain: Timeframe[];
  /** On-chain timeframes whose window is not yet fully observed (shown as warming up, never extrapolated). */
  warming: Timeframe[];
  /** On-chain timeframes observed in full but not currently verified against the chain (shown as —). */
  unverified: Timeframe[];
  feeModel: FeeModel | null;
  /** LP Opportunity Score for the selected timeframe (relative to every scoreable Meteora pool); null = not scoreable now. */
  lp: LpScore | null;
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
  /** Eligible pools, Meteora first, each group by selected-timeframe volume (desc). */
  pools: PoolView[];
  /** Meteora selection by selected-timeframe volume (addresses into `pools`). */
  meteora: { usdc: string | null; sol: string | null; others: string[] };
  split: VolumeSplitView;
  /** LP scores are ranked (false while the scoring universe is warming up). */
  lpReady: boolean;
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

export interface ApiErrorBody {
  error: { code: string; message: string };
}
