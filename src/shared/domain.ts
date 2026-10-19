/**
 * Domain vocabulary shared by the Worker and the frontend.
 * Keep this file free of runtime dependencies so both bundles can import it.
 */

export const TIMEFRAMES = ['5m', '1h', '6h', '24h'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const DEFAULT_TIMEFRAME: Timeframe = '1h';

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
};

export const ASSET_TYPES = [
  'stock',
  'etf',
  'private_equity',
  'commodity',
  'treasury',
  'government_bond',
  'corporate_bond',
  'fund',
  'private_credit',
  'other',
] as const;
export type AssetType = (typeof ASSET_TYPES)[number];

export const ASSET_TYPE_LABELS: Record<AssetType, string> = {
  stock: 'Stock',
  etf: 'ETF',
  private_equity: 'Private / Pre-IPO',
  commodity: 'Commodity',
  treasury: 'Treasury',
  government_bond: 'Government Bond',
  corporate_bond: 'Corporate Bond',
  fund: 'Fund',
  private_credit: 'Private Credit',
  other: 'Other Tokenized Asset',
};

/** Statuses an admitted asset can carry. */
export const ASSET_STATUSES = ['verified', 'corroborated', 'rejected'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

/** Full verification vocabulary, including mints that are not admitted. */
export type VerificationStatus = AssetStatus | 'candidate';

export const CANDIDATE_STATUSES = ['candidate', 'review', 'rejected', 'promoted'] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export const SORT_FIELDS = ['volume', 'price', 'change', 'liquidity', 'pools', 'symbol', 'name', 'first_seen'] as const;
export type AssetSortField = (typeof SORT_FIELDS)[number];

export type SortDirection = 'asc' | 'desc';

export type SourceHealth = 'healthy' | 'degraded' | 'failing' | 'disabled' | 'unknown';
