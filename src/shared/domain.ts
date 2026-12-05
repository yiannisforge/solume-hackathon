/**
 * Domain vocabulary shared by the Worker and the frontend.
 * Keep this file free of runtime dependencies so both bundles can import it.
 */

export const TIMEFRAMES = ['5m', '15m', '30m', '1h', '6h', '24h'] as const;
export type Timeframe = (typeof TIMEFRAMES)[number];
export const DEFAULT_TIMEFRAME: Timeframe = '1h';

export const TIMEFRAME_LABEL_SHORT: Record<Timeframe, string> = { '5m': '5M', '15m': '15M', '30m': '30M', '1h': '1H', '6h': '6H', '24h': '24H' };

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 60 * 60_000,
  '6h': 6 * 60 * 60_000,
  '24h': 24 * 60 * 60_000,
};

/**
 * The windows Jupiter's Tokens API (stats5m / stats1h / stats6h / stats24h) exposes. With Jupiter as the token-market
 * source, token volume and token price change exist only for these; at any other timeframe they are unavailable —
 * never estimated, interpolated or taken from another window.
 */
export const TOKEN_MARKET_TIMEFRAMES = ['5m', '1h', '6h', '24h'] as const satisfies readonly Timeframe[];
export type TokenTimeframe = (typeof TOKEN_MARKET_TIMEFRAMES)[number];

/**
 * Token-market providers (token price, token-wide volume, token price change). Exactly one is active
 * (TOKEN_MARKET_PROVIDER); the other stays in the code, makes no requests and is never blended in or used as a fallback.
 *   gmgn    — GMGN OpenAPI: 5M / 1H / 6H / 24H from the token's rolling windows, 15M / 30M from its 5-minute candles
 *   jupiter — Jupiter Tokens API: volume and price change for 5M / 1H / 6H / 24H; at 15M / 30M the price change is
 *             computed by Solume from its own samples of Jupiter's price (two observed prices, real timestamps) and the
 *             token volume is unavailable (no permitted source; never estimated from overlapping 5M windows)
 *   coingecko — CoinGecko API as the price source, per token: its on-chain price (÷ the mint's UI multiplier),
 *             CoinGecko's 24H price change and shorter changes from Solume's samples. Token-wide volume (5M / 1H / 6H /
 *             24H) stays Jupiter's, read in the same batch; 15M / 30M volume — windows Jupiter does not have — is the
 *             sum over the token's CoinGecko-covered pools, labelled as such with its coverage. A token whose CoinGecko
 *             price cannot stand is served by Jupiter instead, whole and labelled (its snapshot's source is
 *             market:jupiter, with the reason). Every metric names its one source; none is a blend.
 */
export const TOKEN_MARKET_PROVIDERS = ['gmgn', 'jupiter', 'coingecko'] as const;
export type TokenMarketProviderId = (typeof TOKEN_MARKET_PROVIDERS)[number];
/** Unset TOKEN_MARKET_PROVIDER = Jupiter (works from Cloudflare Workers; GMGN is implemented but dormant: Nov 2026). */
export const DEFAULT_TOKEN_MARKET_PROVIDER: TokenMarketProviderId = 'jupiter';
/**
 * Per provider: `timeframes` = the windows the provider itself reports (token volume, and the price change it reports);
 * `changeTimeframes` = where a token price change is shown — the provider's own windows plus, for Jupiter, 15M / 30M
 * computed from Solume's price samples (see priceChangeFromSamples).
 */
export const TOKEN_MARKET_INFO: Record<TokenMarketProviderId, { label: string; source: string; timeframes: readonly Timeframe[]; changeTimeframes: readonly Timeframe[] }> = {
  gmgn: { label: 'GMGN', source: 'market:gmgn', timeframes: TIMEFRAMES, changeTimeframes: TIMEFRAMES },
  jupiter: { label: 'Jupiter', source: 'market:jupiter', timeframes: TOKEN_MARKET_TIMEFRAMES, changeTimeframes: TIMEFRAMES },
  coingecko: { label: 'CoinGecko', source: 'market:coingecko', timeframes: TIMEFRAMES, changeTimeframes: TIMEFRAMES },
};
/** The provider that serves a token the selected one cannot (CoinGecko → Jupiter); null = the provider has no fallback. */
export const TOKEN_MARKET_FALLBACK: Record<TokenMarketProviderId, TokenMarketProviderId | null> = { gmgn: null, jupiter: null, coingecko: 'jupiter' };
/**
 * Under a provider with a fallback (CoinGecko): the windows whose volume is the fallback's TOKEN-WIDE figure for every
 * asset, and those only the provider's covered pools can fill (CoinGecko-priced assets only).
 */
export const tokenWideVolumeTimeframes = (provider: TokenMarketProviderId): readonly Timeframe[] => {
  const fallback = TOKEN_MARKET_FALLBACK[provider];
  return fallback ? TOKEN_MARKET_INFO[fallback].timeframes : TOKEN_MARKET_INFO[provider].timeframes;
};
export const isPoolVolumeTimeframe = (tf: Timeframe, provider: TokenMarketProviderId): boolean => TOKEN_MARKET_FALLBACK[provider] !== null && !tokenWideVolumeTimeframes(provider).includes(tf);
/** Every source id a provider's snapshots may carry: its own and its fallback's. */
export const tokenMarketSources = (provider: TokenMarketProviderId): string[] => {
  const fallback = TOKEN_MARKET_FALLBACK[provider];
  return fallback ? [TOKEN_MARKET_INFO[provider].source, TOKEN_MARKET_INFO[fallback].source] : [TOKEN_MARKET_INFO[provider].source];
};
/** Does the token-market provider report token VOLUME for this timeframe (its own window)? */
export const hasTokenMarket = (tf: Timeframe, provider: TokenMarketProviderId): boolean => TOKEN_MARKET_INFO[provider].timeframes.includes(tf);
/** Is a token PRICE CHANGE shown for this timeframe (the provider's own window, or one computed from Solume's samples)? */
export const hasTokenChange = (tf: Timeframe, provider: TokenMarketProviderId): boolean => TOKEN_MARKET_INFO[provider].changeTimeframes.includes(tf);
/** A price change Solume computes from its own samples of the provider's price (Jupiter 15M / 30M), not one the provider reports. */
export const isSampledChange = (tf: Timeframe, provider: TokenMarketProviderId): boolean => hasTokenChange(tf, provider) && !hasTokenMarket(tf, provider);

/**
 * Meteora short windows built from complete 5-minute history buckets ending at the last bucket boundary: 5M = 1,
 * 15M = 3, 30M = 6 buckets. Fixed intervals that ended 0–5 min before the fetch, not rolling windows.
 */
export const BUCKET_WINDOWS = { '5m': 1, '15m': 3, '30m': 6 } as const satisfies Partial<Record<Timeframe, number>>;
export type BucketTimeframe = keyof typeof BUCKET_WINDOWS;
export const isBucketWindow = (tf: Timeframe): tf is BucketTimeframe => tf in BUCKET_WINDOWS;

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

/**
 * Venue sorts: one of the asset's pools on ONE DEX and ONE quote, by its selected-timeframe LP Score, pool volume,
 * Vol/TVL or LP fees. Key format `kind:quote:family` (e.g. `lp:usdc:raydium`, `lp_fees:sol:orca`); the older
 * Meteora-only names (`lp_sol`, `sol_pool_volume`, `lp_usdc_raydium`, …) are aliases and keep working in saved URLs.
 * A venue sort never compares across DEXes: each key reads one DEX's own figures.
 */
export const VENUE_SORT_KINDS = ['lp', 'pool_volume', 'vol_tvl', 'lp_fees'] as const;
export type VenueSortKind = (typeof VENUE_SORT_KINDS)[number];
export interface VenueSort {
  kind: VenueSortKind;
  quote: 'SOL' | 'USDC';
  family: 'meteora' | 'raydium' | 'orca';
}
const VENUE_SORT_RE = /^(lp|pool_volume|vol_tvl|lp_fees):(sol|usdc):(meteora|raydium|orca)$/;
const LEGACY_VENUE_SORTS: Record<string, VenueSort> = {
  lp_sol: { kind: 'lp', quote: 'SOL', family: 'meteora' },
  lp_usdc: { kind: 'lp', quote: 'USDC', family: 'meteora' },
  lp_sol_raydium: { kind: 'lp', quote: 'SOL', family: 'raydium' },
  lp_usdc_raydium: { kind: 'lp', quote: 'USDC', family: 'raydium' },
  lp_sol_orca: { kind: 'lp', quote: 'SOL', family: 'orca' },
  lp_usdc_orca: { kind: 'lp', quote: 'USDC', family: 'orca' },
  sol_pool_volume: { kind: 'pool_volume', quote: 'SOL', family: 'meteora' },
  usdc_pool_volume: { kind: 'pool_volume', quote: 'USDC', family: 'meteora' },
  sol_vol_tvl: { kind: 'vol_tvl', quote: 'SOL', family: 'meteora' },
  usdc_vol_tvl: { kind: 'vol_tvl', quote: 'USDC', family: 'meteora' },
};
export function venueSortKey(s: VenueSort): string {
  return `${s.kind}:${s.quote.toLowerCase()}:${s.family}`;
}
/** The venue sort a key names (generic or legacy), or null for an asset-level sort. */
export function parseVenueSort(value: string | null | undefined): VenueSort | null {
  if (!value) return null;
  const legacy = LEGACY_VENUE_SORTS[value];
  if (legacy) return legacy;
  const m = VENUE_SORT_RE.exec(value);
  return m ? { kind: m[1] as VenueSortKind, quote: m[2]!.toUpperCase() as 'SOL' | 'USDC', family: m[3] as VenueSort['family'] } : null;
}
/**
 * Pool-metric sorts (`lp:usdc`, `lp_fees:sol`, `pool_volume:usdc`, `vol_tvl:sol`): one quote's pool metric over the
 * SELECTED DEXes — the scanner's DEX filter is the universe. lp = the asset's BEST pool: the highest existing venue
 * LP Score among the selected DEXes' pools of the quote (each scored within its own DEX; one DEX = its venue score; no
 * cross-DEX ranking); the other three = the highest single eligible pool's figure among the selected DEXes (never a
 * sum or an average).
 * The earlier All-DEXes keys (`lp:usdc:overall`, …) read the same way.
 */
export interface PoolSort {
  kind: VenueSortKind;
  quote: 'SOL' | 'USDC';
}
const POOL_SORT_RE = /^(lp|pool_volume|vol_tvl|lp_fees):(sol|usdc)(?::overall)?$/;
export function poolSortKey(s: PoolSort): string {
  return `${s.kind}:${s.quote.toLowerCase()}`;
}
/** The selected-DEX pool sort a key names (`lp:usdc`, or the older `lp:usdc:overall`), or null. */
export function parsePoolSort(value: string | null | undefined): PoolSort | null {
  const m = value ? POOL_SORT_RE.exec(value) : null;
  return m ? { kind: m[1] as VenueSortKind, quote: m[2]!.toUpperCase() as 'SOL' | 'USDC' } : null;
}
/** The pool metric and quote any pool sort names — including a one-DEX venue key (`lp:usdc:raydium`, `lp_usdc`) — or null. */
export function poolSortOf(value: string | null | undefined): PoolSort | null {
  const vs = parseVenueSort(value);
  return vs ? { kind: vs.kind, quote: vs.quote } : parsePoolSort(value);
}
export function isValidSort(value: string | null | undefined): value is string {
  return !!value && ((SORT_FIELDS as readonly string[]).includes(value) || VENUE_SORT_RE.test(value) || POOL_SORT_RE.test(value));
}

export type SortDirection = 'asc' | 'desc';

export type SourceHealth = 'healthy' | 'degraded' | 'failing' | 'disabled' | 'unknown';

/**
 * The live rule: pool state (volume, fees, TVL, volume shares) is current when refreshed within the last 60 seconds
 * (Solume's background jobs refresh it every 30 s). When a refresh fails, the last successful snapshot is still served,
 * marked stale with its fetch time, for up to POOL_STALE_MAX_MS; after that it is unavailable (—). Token-market
 * values carry their own freshness (fetch time and status) from the token-market schedule.
 */
export const LIVE_MAX_AGE_MS = 60_000;
export const POOL_STALE_MAX_MS = 15 * 60_000;

export function isLive(at: number | null | undefined, now: number): boolean {
  return at !== null && at !== undefined && now - at <= LIVE_MAX_AGE_MS;
}

/** Customer-facing names: "corroborated" stays the backend status. */
export const STATUS_DISPLAY: Record<AssetStatus, string> = {
  verified: 'Verified',
  corroborated: 'Verified (independent)',
  rejected: 'Rejected',
};
