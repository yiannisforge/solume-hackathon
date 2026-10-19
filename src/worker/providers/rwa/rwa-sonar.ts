/**
 * RWA Sonar — independent, MIT-licensed tokenized-asset registry for Solana.
 * Public JSON API: https://rwasonar.com/api/tokens?limit=&offset=
 * Third-party: contributes corroboration weight only, never VERIFIED.
 */
import { z } from 'zod';
import { classifyAssetType, normalizeIssuer } from '../../services/classify';
import { clampString, isSolanaAddress, num } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const BASE = 'https://rwasonar.com/api/tokens';
const PAGE_SIZE = 500;
const MAX_PAGES = 20;

const itemSchema = z.object({
  mint: z.string(),
  symbol: z.string().nullish(),
  name: z.string().nullish(),
  issuer_slug: z.string().nullish(),
  issuer_name: z.string().nullish(),
  underlying_ticker: z.string().nullish(),
  instrument_type: z.string().nullish(),
  liquidity_usd: z.union([z.number(), z.string()]).nullish(),
  last_traded_at: z.string().nullish(),
});

const pageSchema = z.object({ total: z.number(), items: z.array(z.unknown()) });

export function normalizeSonarItem(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = itemSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.mint)) return null;
  const t = parsed.data;
  const issuer = normalizeIssuer(t.issuer_slug ?? t.issuer_name) ?? { id: 'unattributed', name: 'Unattributed' };
  const name = clampString(t.name, 120) ?? clampString(t.symbol, 40) ?? t.mint;
  return {
    mint: t.mint,
    symbol: clampString(t.symbol, 40) ?? '?',
    name,
    issuerId: issuer.id,
    issuerName: issuer.name,
    assetType: classifyAssetType({ name, underlyingSymbol: t.underlying_ticker, typeHint: t.instrument_type }),
    underlyingSymbol: clampString(t.underlying_ticker, 20),
    underlyingName: null,
    isin: null,
    logoUrl: null,
    listingActive: true,
    marketHintUsd: num(t.liquidity_usd),
    sourceReference: `https://rwasonar.com/api/tokens/${t.mint}`,
    metadata: { issuerSlug: t.issuer_slug ?? null, instrumentType: t.instrument_type ?? null, lastTradedAt: t.last_traded_at ?? null },
  };
}

export const rwaSonarAdapter: RwaSourceAdapter = {
  id: 'rwa:rwa-sonar',
  label: 'RWA Sonar registry (independent)',
  sourceType: 'independent_registry',
  strength: 'third_party',
  corroborationWeight: 1,
  minSyncIntervalMs: 6 * 60 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http }) {
    const out: DiscoveredRwaAsset[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const json = await http.getJson(`${BASE}?limit=${PAGE_SIZE}&offset=${page * PAGE_SIZE}`, {
        provider: 'rwa:rwa-sonar',
        timeoutMs: 20_000,
      });
      const parsed = pageSchema.safeParse(json);
      if (!parsed.success) throw new Error('RWA Sonar: unexpected response shape');
      for (const item of parsed.data.items) {
        const asset = normalizeSonarItem(item);
        if (asset) out.push(asset);
      }
      if ((page + 1) * PAGE_SIZE >= parsed.data.total || parsed.data.items.length === 0) break;
    }
    return out;
  },
};
