/**
 * Superstate — public instruments API (funds such as USTB/USCC and "Opening
 * Bell" tokenized public equities).
 * OpenAPI: https://api.superstate.com/api-docs/openapi.json (security: [] for these routes)
 * GET https://api.superstate.com/v3/instruments
 */
import { z } from 'zod';
import { classifyAssetType } from '../../services/classify';
import { clampString, isSolanaAddress } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const URL = 'https://api.superstate.com/v3/instruments';

const instrumentSchema = z.object({
  id: z.number(),
  type: z.string(),
  symbol: z.string(),
  name: z.string(),
  logo_url: z.string().nullish(),
  cusip: z.string().nullish(),
  deployments: z.array(z.object({ chain: z.string(), cluster: z.string().nullish(), address: z.string() })).default([]),
});

export function normalizeSuperstateInstrument(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = instrumentSchema.safeParse(raw);
  if (!parsed.success) return null;
  const i = parsed.data;
  if (/\(test\)/i.test(i.name)) return null;
  const sol = i.deployments.find((d) => d.chain.toLowerCase() === 'solana' && (d.cluster ?? 'mainnet_beta') === 'mainnet_beta');
  if (!sol || !isSolanaAddress(sol.address)) return null;
  const isEquity = i.type.toLowerCase() === 'equity';
  return {
    mint: sol.address,
    symbol: clampString(i.symbol, 40) ?? i.symbol,
    name: clampString(i.name, 120) ?? i.name,
    issuerId: 'superstate',
    issuerName: 'Superstate',
    assetType: isEquity ? 'stock' : classifyAssetType({ name: i.name, typeHint: 'fund' }),
    underlyingSymbol: isEquity ? clampString(i.symbol, 20) : null,
    underlyingName: clampString(i.name, 120),
    isin: null,
    logoUrl: i.logo_url && i.logo_url.startsWith('https://') ? i.logo_url : null,
    listingActive: true,
    marketHintUsd: null,
    sourceReference: `${URL}#${i.id}`,
    metadata: { superstateId: i.id, instrumentType: i.type, cusip: i.cusip ?? null },
  };
}

export const superstateAdapter: RwaSourceAdapter = {
  id: 'rwa:superstate',
  label: 'Superstate instruments API',
  sourceType: 'issuer_api',
  strength: 'first_party',
  corroborationWeight: 0,
  minSyncIntervalMs: 55 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http }) {
    const json = await http.getJson<{ items?: unknown[] }>(URL, { provider: 'rwa:superstate', timeoutMs: 20_000 });
    if (!json || !Array.isArray(json.items)) throw new Error('Superstate instruments: unexpected response shape');
    return json.items.map(normalizeSuperstateInstrument).filter((a): a is DiscoveredRwaAsset => a !== null);
  },
};
