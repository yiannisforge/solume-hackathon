/**
 * Customer-facing pool eligibility, shared by the Worker (aggregation/API) and
 * the browser (on-demand GeckoTerminal pools), so both apply the same rule.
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
 * providers (GeckoTerminal style and DexPaprika style spellings).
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

/** "TTWO / USDC" with the asset first and canonical quote naming. */
export function displayPair(pool: { baseMint: string; quoteMint: string; baseSymbol: string | null; quoteSymbol: string | null }, assetMint: string | null): string {
  const base = displaySymbol(pool.baseMint, pool.baseSymbol);
  const quote = displaySymbol(pool.quoteMint, pool.quoteSymbol);
  if (assetMint && pool.quoteMint === assetMint) return `${quote} / ${base}`;
  return `${base} / ${quote}`;
}

/** Human DEX names for known ids; unknown ids are title-cased ("some-new-dex" → "Some New Dex"). */
const DEX_NAMES: Record<string, string> = {
  meteora: 'Meteora',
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
