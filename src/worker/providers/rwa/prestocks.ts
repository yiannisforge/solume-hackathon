/**
 * PreStocks — pre-IPO / private-company exposure tokens.
 * GET https://prestocks.com/api/prestocks (public JSON on the issuer's own
 * domain; undocumented, so treated as first-party but monitored closely).
 */
import { z } from 'zod';
import { clampString, isSolanaAddress, num } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const URL = 'https://prestocks.com/api/prestocks';

const tokenSchema = z.object({
  name: z.string(),
  symbol: z.string(),
  contract_address: z.string(),
  image: z.string().nullish(),
  external_url: z.string().nullish(),
  impliedValuation: z.union([z.number(), z.string()]).nullish(),
});

export function normalizePreStocksToken(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.contract_address)) return null;
  const t = parsed.data;
  const company = t.name.replace(/\s*PreStocks?$/i, '').trim();
  return {
    mint: t.contract_address,
    symbol: clampString(t.symbol, 40) ?? t.symbol,
    name: clampString(t.name, 120) ?? t.name,
    issuerId: 'prestocks',
    issuerName: 'PreStocks',
    assetType: 'private_equity',
    underlyingSymbol: null,
    underlyingName: clampString(company, 120),
    isin: null,
    logoUrl: t.image && t.image.startsWith('https://') ? t.image : null,
    listingActive: true,
    marketHintUsd: null,
    sourceReference: t.external_url && t.external_url.startsWith('https://') ? t.external_url : URL,
    metadata: { impliedValuationUsd: num(t.impliedValuation) },
  };
}

export const preStocksAdapter: RwaSourceAdapter = {
  id: 'rwa:prestocks',
  label: 'PreStocks public token API',
  sourceType: 'issuer_api',
  strength: 'first_party',
  corroborationWeight: 0,
  minSyncIntervalMs: 55 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http }) {
    const json = await http.getJson(URL, { provider: 'rwa:prestocks', timeoutMs: 20_000 });
    if (!Array.isArray(json)) throw new Error('PreStocks: unexpected response shape');
    return json.map(normalizePreStocksToken).filter((a): a is DiscoveredRwaAsset => a !== null);
  },
};
