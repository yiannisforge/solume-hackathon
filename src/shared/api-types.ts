/**
 * Shapes returned by Solume's public Worker API. The frontend depends only on
 * these types, never on any third-party provider response format.
 */
import type {
  AssetStatus,
  AssetType,
  CandidateStatus,
  SourceHealth,
  Timeframe,
} from './domain';

export type TimeframeValues<T> = Record<Timeframe, T>;

export interface DexVolume {
  dexId: string;
  dexName: string;
  volume: number;
  poolCount: number;
}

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
  /** Headline (Jupiter token-level) values for the selected timeframe. */
  priceUsd: number | null;
  priceChange: number | null;
  volume: number;
  volumes: TimeframeValues<number>;
  changes: TimeframeValues<number | null>;
  headlineAsOf: number | null;
  /** Sum over eligible SOL/USDC pools (pool-level; need not equal the headline). */
  poolVolume: number;
  liquidityUsd: number | null;
  poolCount: number;
  dexes: DexVolume[];
  sparkline: SparkPoint[];
  transferFee: TransferFeeView | null;
  isNew: boolean;
  hasNewPool: boolean;
  firstSeen: number;
  dataAsOf: number | null;
  stale: boolean;
}

export interface AssetListResponse {
  timeframe: Timeframe;
  generatedAt: number;
  total: number;
  limit: number;
  offset: number;
  items: AssetListItem[];
  /** Sum of headline volume for the selected timeframe over all matching assets. */
  totalVolume: number;
  marketDataAsOf: number | null;
  marketDataStale: boolean;
}

export interface PoolEnrichmentView {
  source: string;
  poolType: string | null;
  binStep: number | null;
  baseFeePct: number | null;
  maxFeePct: number | null;
  summary: string | null;
}

export interface PoolView {
  network: string;
  address: string;
  dexId: string;
  dexName: string;
  name: string | null;
  baseMint: string;
  quoteMint: string;
  baseSymbol: string | null;
  quoteSymbol: string | null;
  /** True when the asset is the quote side of this pool. */
  assetIsQuote: boolean;
  /** "TTWO / SOL": asset first, WSOL shown as SOL. */
  pair: string;
  quoteKind: 'USDC' | 'SOL' | null;
  volumes: TimeframeValues<number | null>;
  priceUsd: number | null;
  liquidityUsd: number | null;
  poolCreatedAt: number | null;
  firstSeen: number;
  isNew: boolean;
  capturedAt: number | null;
  stale: boolean;
  enrichment: PoolEnrichmentView | null;
  links: ExternalLink[];
}

export interface ExternalLink {
  label: string;
  url: string;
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
  timeframe: Timeframe;
  totalVolume: number;
  pools: PoolView[];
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

export interface NewPoolItem {
  pool: PoolView;
  assetMint: string;
  assetSymbol: string;
  assetName: string;
}

export interface NewListingsResponse {
  thresholdHours: number;
  assets: AssetListItem[];
  pools: NewPoolItem[];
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
  marketTier: string;
  counts: {
    verified: number;
    corroborated: number;
    rejected: number;
    candidates: number;
    pools: number;
    assetsWithMarkets: number;
    dexes: number;
  };
  marketData: {
    lastSuccess: number | null;
    oldestActiveCapture: number | null;
    stale: boolean;
    staleAfterMinutes: number;
  };
  sources: SourceStatusView[];
  jobs: SourceStatusView[];
}

export interface FiltersResponse {
  issuers: { id: string; name: string; count: number }[];
  assetTypes: { id: AssetType; count: number }[];
  dexes: { id: string; name: string; poolCount: number }[];
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}
