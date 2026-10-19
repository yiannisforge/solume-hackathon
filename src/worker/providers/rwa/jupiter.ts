/**
 * Jupiter Tokens API v2 — token metadata with curated tags. Jupiter tags
 * verified tokenized assets with "rwa" plus issuer tags ("xstocks", "ondo",
 * "backpack", "prestocks", "tessera", ...).
 *
 * GET https://lite-api.jup.ag/tokens/v2/tag?query=verified   (keyless)
 * GET https://api.jup.ag/tokens/v2/tag?query=verified        (with JUPITER_API_KEY)
 * GET .../tokens/v2/search?query=<mint>                       (single-mint lookup)
 *
 * Third-party: contributes corroboration weight only, never VERIFIED.
 */
import { z } from 'zod';
import type { AssetType } from '../../../shared/domain';
import { classifyAssetType, normalizeIssuer } from '../../services/classify';
import { clampString, isSolanaAddress, num } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const ISSUER_TAGS: Record<string, string> = {
  xstocks: 'xstocks',
  ondo: 'ondo',
  backpack: 'backpack',
  prestocks: 'prestocks',
  tessera: 'tessera',
  shift: 'shift',
  securitize: 'securitize',
  superstate: 'superstate',
};

const tokenSchema = z.object({
  id: z.string(),
  name: z.string().nullish(),
  symbol: z.string().nullish(),
  icon: z.string().nullish(),
  liquidity: z.number().nullish(),
  mcap: z.number().nullish(),
  tags: z.array(z.string()).nullish(),
  isVerified: z.boolean().nullish(),
});

function typeFromTags(tags: string[], name: string): AssetType {
  if (tags.includes('pre-ipo')) return 'private_equity';
  if (tags.includes('commodities')) return 'commodity';
  return classifyAssetType({ name });
}

export function normalizeJupiterToken(raw: unknown, base: string): DiscoveredRwaAsset | null {
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.id)) return null;
  const t = parsed.data;
  const tags = (t.tags ?? []).map((x) => x.toLowerCase());
  if (!tags.includes('rwa')) return null;

  const issuerTag = tags.find((x) => ISSUER_TAGS[x] !== undefined);
  const issuer = issuerTag ? normalizeIssuer(ISSUER_TAGS[issuerTag]) : null;
  const name = clampString(t.name, 120) ?? clampString(t.symbol, 40) ?? t.id;
  return {
    mint: t.id,
    symbol: clampString(t.symbol, 40) ?? '?',
    name,
    issuerId: issuer?.id ?? 'unattributed',
    issuerName: issuer?.name ?? 'Unattributed',
    assetType: typeFromTags(tags, name),
    underlyingSymbol: null,
    underlyingName: null,
    isin: null,
    logoUrl: null,
    listingActive: true,
    marketHintUsd: num(t.liquidity),
    sourceReference: `${base}/tokens/v2/search?query=${t.id}`,
    metadata: { tags, jupiterVerified: t.isVerified ?? null },
  };
}

export function createJupiterAdapter(apiKey: string | null): RwaSourceAdapter {
  const base = apiKey ? 'https://api.jup.ag' : 'https://lite-api.jup.ag';
  const headers: Record<string, string> = apiKey ? { 'x-api-key': apiKey } : {};
  return {
    id: 'rwa:jupiter-tags',
    label: 'Jupiter verified token tags (independent)',
    sourceType: 'independent_registry',
    strength: 'third_party',
    corroborationWeight: 1,
    minSyncIntervalMs: 55 * MINUTE,
    disabledReason: () => null,

    async discoverAssets({ http }) {
      const json = await http.getJson(`${base}/tokens/v2/tag?query=verified`, { provider: 'rwa:jupiter-tags', headers, timeoutMs: 30_000 });
      if (!Array.isArray(json)) throw new Error('Jupiter tag list: unexpected response shape');
      return json.map((t) => normalizeJupiterToken(t, base)).filter((a): a is DiscoveredRwaAsset => a !== null);
    },

    async lookupMint(mint, { http }) {
      if (!isSolanaAddress(mint)) return null;
      const json = await http.getJson(`${base}/tokens/v2/search?query=${mint}`, { provider: 'rwa:jupiter-tags', headers, retries: 0 });
      if (!Array.isArray(json)) return null;
      const match = json.find((t: unknown) => (t as { id?: unknown })?.id === mint);
      return match ? normalizeJupiterToken(match, base) : null;
    },
  };
}
