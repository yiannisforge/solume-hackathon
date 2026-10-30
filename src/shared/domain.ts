/**
 * Domain vocabulary shared by the Worker and the frontend.
 * Keep this file free of runtime dependencies so both bundles can import it.
 */

export const TIMEFRAMES = ['5m', '1h', '6h', '24h'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const DEFAULT_TIMEFRAME: Timeframe = '1h';

export const TIMEFRAME_LABEL_SHORT: Record<Timeframe, string> = { '5m': '5M', '1h': '1H', '6h': '6H', '24h': '24H' };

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

/**
 * lp_sol / lp_usdc = the selected timeframe's SOL / USDC Meteora LP Score (unchanged); lp_sol_raydium / lp_usdc_raydium /
 * lp_sol_orca / lp_usdc_orca = the same per venue, each ranked within that DEX only. vol_tvl = the asset's highest selected-timeframe
 * Vol/TVL among its eligible Meteora pools. lp (and its older aliases lp_1h / lp_24h / best_lp) = the better of the
 * two quote scores, kept for saved URLs only.
 */
export const SORT_FIELDS = ['volume', 'price', 'change', 'liquidity', 'pools', 'symbol', 'name', 'first_seen', 'lp_sol', 'lp_usdc', 'vol_tvl', 'sol_vol_tvl', 'usdc_vol_tvl', 'sol_pool_volume', 'usdc_pool_volume', 'lp', 'lp_1h', 'lp_24h', 'best_lp', 'lp_sol_raydium', 'lp_usdc_raydium', 'lp_sol_orca', 'lp_usdc_orca'] as const;
export type AssetSortField = (typeof SORT_FIELDS)[number];
export const LP_SORT_ALIASES: ReadonlySet<AssetSortField> = new Set<AssetSortField>(['lp', 'lp_1h', 'lp_24h', 'best_lp']);

/** Quote-pool filter: which quote currency an asset's eligible Meteora pools must include. */
export const QUOTE_FILTERS = ['all', 'sol', 'usdc', 'both'] as const;
export type QuoteFilter = (typeof QUOTE_FILTERS)[number];

export type SortDirection = 'asc' | 'desc';

export type SourceHealth = 'healthy' | 'degraded' | 'failing' | 'disabled' | 'unknown';

/**
 * The live rule: a current market value (price, change, volume, fees, volume
 * shares) is shown only if it was refreshed within the last 60 seconds.
 * Anything older is unavailable (—), never "stale" or "delayed".
 */
export const LIVE_MAX_AGE_MS = 60_000;

export function isLive(at: number | null | undefined, now: number): boolean {
  return at !== null && at !== undefined && now - at <= LIVE_MAX_AGE_MS;
}

/** Customer-facing names: "corroborated" stays the backend status. */
export const STATUS_DISPLAY: Record<AssetStatus, string> = {
  verified: 'Verified',
  corroborated: 'Verified (independent)',
  rejected: 'Rejected',
};
