/**
 * tokens.xyz (Solana Foundation) canonical asset registry — official keyed API.
 * GET https://api.tokens.xyz/v2/registry?group=RWA&limit=5000  (header x-api-key)
 *
 * Optional: enabled only when TOKENS_XYZ_API_KEY is set. The registry's own
 * GitHub data is TypeScript source rather than a data file, so it is not parsed.
 * Third-party, but curated by the Solana Foundation data team, so it carries
 * enough weight on its own to CORROBORATE.
 */
import { z } from 'zod';
import { classifyAssetType, isStablecoin } from '../../services/classify';
import { clampString, isSolanaAddress, num } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const URL = 'https://api.tokens.xyz/v2/registry?group=RWA&limit=5000';

const itemSchema = z.object({
  mint: z.string(),
  symbol: z.string().nullish(),
  name: z.string().nullish(),
  group: z.string().nullish(),
  category: z.string().nullish(),
  assetClass: z.string().nullish(),
  rwaClass: z.string().nullish(),
  marketCapUsd: z.number().nullish(),
});

export function normalizeTokensXyzItem(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = itemSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.mint)) return null;
  const t = parsed.data;
  if (/stablecoin/i.test(`${t.category ?? ''} ${t.assetClass ?? ''} ${t.rwaClass ?? ''}`)) return null;
  if (isStablecoin({ mint: t.mint, symbol: t.symbol })) return null;
  const name = clampString(t.name, 120) ?? clampString(t.symbol, 40) ?? t.mint;
  return {
    mint: t.mint,
    symbol: clampString(t.symbol, 40) ?? '?',
    name,
    issuerId: 'unattributed',
    issuerName: 'Unattributed',
    assetType: classifyAssetType({ name, typeHint: t.assetClass ?? t.rwaClass ?? null }),
    underlyingSymbol: null,
    underlyingName: null,
    isin: null,
    logoUrl: null,
    listingActive: true,
    marketHintUsd: num(t.marketCapUsd),
    sourceReference: `https://tokens.xyz/token/${t.mint}`,
    metadata: { category: t.category ?? null, assetClass: t.assetClass ?? null, rwaClass: t.rwaClass ?? null },
  };
}

export function createTokensXyzAdapter(apiKey: string | null): RwaSourceAdapter {
  return {
    id: 'rwa:tokens-xyz',
    label: 'tokens.xyz registry (Solana Foundation)',
    sourceType: 'independent_registry',
    strength: 'third_party',
    corroborationWeight: 2,
    minSyncIntervalMs: 6 * 60 * MINUTE,
    disabledReason: () => (apiKey ? null : 'TOKENS_XYZ_API_KEY not configured'),

    async discoverAssets({ http }) {
      if (!apiKey) return [];
      const json = await http.getJson<{ items?: unknown[] }>(URL, {
        provider: 'rwa:tokens-xyz',
        headers: { 'x-api-key': apiKey },
        timeoutMs: 30_000,
      });
      if (!json || !Array.isArray(json.items)) throw new Error('tokens.xyz registry: unexpected response shape');
      return json.items.map(normalizeTokensXyzItem).filter((a): a is DiscoveredRwaAsset => a !== null);
    },
  };
}
