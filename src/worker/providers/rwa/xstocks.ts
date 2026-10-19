/**
 * xStocks (Backed Finance) — official public integrator API.
 * Docs: https://docs.xstocks.fi/developers/quickstart
 * GET https://api.xstocks.fi/api/v2/public/assets?page=N  (100 per page, page from 0)
 * Each asset lists chain deployments; Solana entries carry the exact SPL mint.
 */
import { z } from 'zod';
import { classifyAssetType } from '../../services/classify';
import { clampString, isSolanaAddress } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const BASE = 'https://api.xstocks.fi/api/v2/public/assets';
const MAX_PAGES = 60;

const assetSchema = z.object({
  id: z.string(),
  name: z.string(),
  symbol: z.string(),
  isin: z.string().nullish(),
  underlyingSymbol: z.string().nullish(),
  underlyingIsin: z.string().nullish(),
  underlying: z
    .object({
      symbol: z.string().nullish(),
      type: z.string().nullish(),
      exchange: z.object({ mic: z.string().nullish(), name: z.string().nullish() }).nullish(),
    })
    .nullish(),
  description: z.string().nullish(),
  logo: z.string().nullish(),
  isTradingHalted: z.boolean().nullish(),
  deployments: z.array(z.object({ address: z.string(), network: z.string() })).default([]),
});

const pageSchema = z.object({
  nodes: z.array(z.unknown()),
  page: z.object({ currentPage: z.number(), hasNextPage: z.boolean() }),
});

export function normalizeXStocksAsset(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = assetSchema.safeParse(raw);
  if (!parsed.success) return null;
  const a = parsed.data;
  const sol = a.deployments.find((d) => d.network.toLowerCase() === 'solana');
  if (!sol || !isSolanaAddress(sol.address)) return null;
  const underlyingName = a.name.replace(/\s*xStock$/i, '').trim();
  return {
    mint: sol.address,
    symbol: clampString(a.symbol, 40) ?? a.symbol,
    name: clampString(a.name, 120) ?? a.name,
    issuerId: 'xstocks',
    issuerName: 'xStocks',
    assetType: classifyAssetType({
      name: underlyingName,
      underlyingSymbol: a.underlyingSymbol ?? a.underlying?.symbol ?? null,
      typeHint: a.underlying?.type ?? null,
    }),
    underlyingSymbol: clampString(a.underlyingSymbol ?? a.underlying?.symbol, 20),
    underlyingName: clampString(underlyingName, 120),
    isin: clampString(a.isin, 20),
    logoUrl: a.logo && a.logo.startsWith('https://') ? a.logo : null,
    listingActive: true,
    marketHintUsd: null,
    sourceReference: `${BASE}#${a.id}`,
    metadata: {
      xstocksId: a.id,
      underlyingIsin: a.underlyingIsin ?? null,
      exchangeMic: a.underlying?.exchange?.mic ?? null,
      tradingHalted: a.isTradingHalted ?? null,
    },
  };
}

export const xStocksAdapter: RwaSourceAdapter = {
  id: 'rwa:xstocks',
  label: 'xStocks (Backed) public API',
  sourceType: 'issuer_api',
  strength: 'first_party',
  corroborationWeight: 0,
  minSyncIntervalMs: 14 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http }) {
    const out: DiscoveredRwaAsset[] = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      // Pages are ~600 KB; allow for a slow upstream before retrying.
      const json = await http.getJson(`${BASE}?page=${page}`, { provider: 'rwa:xstocks', timeoutMs: 45_000, retries: 2 });
      const parsed = pageSchema.safeParse(json);
      if (!parsed.success) throw new Error(`xStocks page ${page}: unexpected response shape`);
      for (const node of parsed.data.nodes) {
        const asset = normalizeXStocksAsset(node);
        if (asset) out.push(asset);
      }
      if (!parsed.data.page.hasNextPage) return out;
    }
    throw new Error(`xStocks pagination exceeded ${MAX_PAGES} pages`);
  },
};
