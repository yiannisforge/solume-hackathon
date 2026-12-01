/**
 * Customer-facing pool eligibility, shared by the Worker (aggregation/API) and
 * the browser, so both apply the same rule.
 *
 * A pool is eligible for an asset only when:
 *   - one side is exactly the asset's mint, and
 *   - the other side is exactly canonical USDC or wrapped SOL (mint match, never symbol), and
 *   - the DEX is not part of the Pump.fun family.
 */

export const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';

export type QuoteKind = 'USDC' | 'SOL';

export const CANONICAL_QUOTES: Readonly<Record<string, QuoteKind>> = {
  [USDC_MINT]: 'USDC',
  [WSOL_MINT]: 'SOL',
};

/**
 * Pump.fun bonding curves ("pump-fun") and Pump.fun's own AMM ("pumpswap") are
 * excluded from every customer-facing figure. Ids are as reported by the pool
 * pool data (common spellings of the Pump.fun family).
 */
export const EXCLUDED_DEX_IDS: ReadonlySet<string> = new Set(['pump-fun', 'pumpfun', 'pump_fun', 'pumpswap', 'pump-swap']);

export function isExcludedDex(dexId: string): boolean {
  return EXCLUDED_DEX_IDS.has(dexId.toLowerCase());
}

export interface PoolSides {
  baseMint: string;
  quoteMint: string;
  dexId: string;
}

/** Quote kind if the pool is eligible for `assetMint`, else null. */
export function eligibleQuote(pool: PoolSides, assetMint: string): QuoteKind | null {
  if (isExcludedDex(pool.dexId)) return null;
  if (pool.baseMint === assetMint) return CANONICAL_QUOTES[pool.quoteMint] ?? null;
  if (pool.quoteMint === assetMint) return CANONICAL_QUOTES[pool.baseMint] ?? null;
  return null;
}

export function isEligiblePool(pool: PoolSides, assetMint: string): boolean {
  return eligibleQuote(pool, assetMint) !== null;
}

/**
 * The tokenized-asset side of an eligible pool, given a predicate for admitted
 * mints. A pool whose two sides are both assets is never eligible (the other
 * side must be USDC or WSOL).
 */
export function eligibleAssetSide(pool: PoolSides, isAsset: (mint: string) => boolean): string | null {
  if (isAsset(pool.baseMint) && eligibleQuote(pool, pool.baseMint)) return pool.baseMint;
  if (isAsset(pool.quoteMint) && eligibleQuote(pool, pool.quoteMint)) return pool.quoteMint;
  return null;
}

/** Display symbol by exact mint: WSOL shows as SOL, canonical USDC as USDC. */
export function displaySymbol(mint: string, symbol: string | null | undefined): string {
  const canonical = CANONICAL_QUOTES[mint];
  if (canonical) return canonical;
  return symbol ?? '?';
}

/**
 * "MSFTx / SOL": the asset first, labelled from its own exact-mint record when
 * given; the other side named by exact mint (WSOL → SOL). Pool-reported symbols
 * are only a fallback, and a canonical-quote name on a non-canonical mint (a
 * provider listing the sides in the other order) is never trusted.
 */
export function displayPair(
  pool: { baseMint: string; quoteMint: string; baseSymbol: string | null; quoteSymbol: string | null },
  assetMint: string | null,
  assetSymbol?: string | null,
): string {
  const label = (mint: string, symbol: string | null) => {
    if (CANONICAL_QUOTES[mint]) return CANONICAL_QUOTES[mint];
    if (assetMint && mint === assetMint && assetSymbol) return assetSymbol;
    return symbol && !QUOTE_NAMES.has(symbol.toUpperCase()) ? symbol : shortMint(mint);
  };
  const base = label(pool.baseMint, pool.baseSymbol);
  const quote = label(pool.quoteMint, pool.quoteSymbol);
  if (assetMint && pool.quoteMint === assetMint) return `${quote} / ${base}`;
  return `${base} / ${quote}`;
}

const QUOTE_NAMES: ReadonlySet<string> = new Set(['SOL', 'WSOL', 'USDC']);
const shortMint = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

/** Human DEX names for known ids; unknown ids are title-cased ("some-new-dex" → "Some New Dex"). */
const DEX_NAMES: Record<string, string> = {
  meteora: 'Meteora',
  'meteora-dlmm-pro': 'Meteora DLMM Pro',
  'meteora-damm-v2': 'Meteora DAMM v2',
  'meteora-damm': 'Meteora DAMM',
  raydium: 'Raydium',
  'raydium-clmm': 'Raydium (CLMM)',
  'raydium-cpmm': 'Raydium (CPMM)',
  orca: 'Orca',
  manifest: 'Manifest',
  zerofi: 'ZeroFi',
  fluxbeam: 'FluxBeam',
  byreal: 'Byreal',
  hadron: 'Hadron',
  'pancakeswap-v3-solana': 'PancakeSwap v3',
};

export function dexDisplayName(dexId: string, providerName?: string | null): string {
  if (providerName && providerName.trim() !== '' && providerName !== dexId) return providerName;
  return DEX_NAMES[dexId] ?? dexId.split(/[-_]/).map((w) => (w ? w[0]!.toUpperCase() + w.slice(1) : w)).join(' ');
}

/**
 * DEX family: the venue a user thinks of ("Meteora", "Raydium"), grouping a DEX's
 * pool programs. Volume shares, "Top DEX" and NEW POOL ("first pool for this
 * asset on this DEX") work per family. Unknown DEX ids are their own family.
 */
export function dexFamily(dexId: string): string {
  const id = dexId.toLowerCase();
  if (id === 'meteora' || id.startsWith('meteora-')) return 'meteora';
  if (id === 'raydium' || id.startsWith('raydium-')) return 'raydium';
  if (id === 'orca' || id.startsWith('orca-')) return 'orca';
  return id;
}

const FAMILY_NAMES: Record<string, string> = { meteora: 'Meteora', raydium: 'Raydium', orca: 'Orca' };

export function dexFamilyName(family: string): string {
  return FAMILY_NAMES[family] ?? dexDisplayName(family);
}

/** SQL equivalent of dexFamily() for a column (keep in sync). */
export function dexFamilySql(column: string): string {
  return `CASE WHEN ${column} = 'meteora' OR ${column} LIKE 'meteora-%' THEN 'meteora'
               WHEN ${column} = 'raydium' OR ${column} LIKE 'raydium-%' THEN 'raydium'
               WHEN ${column} = 'orca' OR ${column} LIKE 'orca-%' THEN 'orca'
               ELSE LOWER(${column}) END`;
}
