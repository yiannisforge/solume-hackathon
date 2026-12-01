/**
 * Meteora DLMM enrichment via Meteora's official indexed Data API (no RPC).
 * Docs: https://docs.meteora.ag/developer-guides/dlmm/api-reference/overview
 * GET https://dlmm.datapi.meteora.ag/pools/{address}   (30 req/s, keyless)
 *
 * Solume labels Meteora DLMM pools with the dex id "meteora" (DAMM and
 * DBC pools use "meteora-damm-v2", "meteora-dbc", ...). A 404 from the DLMM API
 * means the pool is not a DLMM pool, so no bin step is recorded for it.
 */
import { z } from 'zod';
import { num } from '../../lib/util';
import type { DexEnrichmentProvider, EnrichablePool, PoolEnrichment } from './types';

const BASE = 'https://dlmm.datapi.meteora.ag';
export const METEORA_ENRICHMENT_ID = 'dex:meteora-dlmm';

const poolSchema = z.object({
  address: z.string(),
  name: z.string().nullish(),
  token_x: z.object({ address: z.string() }),
  token_y: z.object({ address: z.string() }),
  created_at: z.number().nullish(),
  pool_config: z.object({
    bin_step: z.number(),
    base_fee_pct: z.number().nullish(),
    max_fee_pct: z.number().nullish(),
    protocol_fee_pct: z.number().nullish(),
  }),
  dynamic_fee_pct: z.number().nullish(),
  tvl: z.number().nullish(),
  is_blacklisted: z.boolean().nullish(),
  launchpad: z.string().nullish(),
  has_farm: z.boolean().nullish(),
  tags: z.array(z.string()).nullish(),
});

export function parseMeteoraDlmmPool(json: unknown, pool: EnrichablePool): PoolEnrichment {
  const parsed = poolSchema.safeParse(json);
  if (!parsed.success) throw new Error('Meteora DLMM API: unexpected response shape');
  const p = parsed.data;
  const mints = new Set([p.token_x.address, p.token_y.address]);
  if (p.address !== pool.address || !mints.has(pool.baseMint) || !mints.has(pool.quoteMint)) {
    throw new Error('Meteora DLMM API: pool identity mismatch');
  }
  return {
    source: METEORA_ENRICHMENT_ID,
    status: 'ok',
    poolType: 'DLMM',
    binStep: p.pool_config.bin_step,
    feeInfo: {
      feeRatePct: num(p.pool_config.base_fee_pct),
      feeModel: 'dynamic',
      variableFee: 'dynamic',
      baseFeePct: num(p.pool_config.base_fee_pct),
      maxFeePct: num(p.pool_config.max_fee_pct),
      protocolFeePct: num(p.pool_config.protocol_fee_pct),
    },
    metadata: {
      dynamicFeePct: num(p.dynamic_fee_pct),
      name: p.name ?? null,
      tvlUsd: num(p.tvl),
      createdAt: num(p.created_at),
      isBlacklisted: p.is_blacklisted ?? null,
      launchpad: p.launchpad || null,
      hasFarm: p.has_farm ?? null,
      tags: p.tags ?? [],
    },
  };
}

export const meteoraDlmmEnrichment: DexEnrichmentProvider = {
  id: METEORA_ENRICHMENT_ID,
  label: 'Meteora DLMM Data API',
  refreshIntervalMs: 12 * 60 * 60_000,
  concurrency: 4,
  candidateDexIds: ['meteora'],

  supports(pool) {
    return pool.network === 'solana' && (pool.dexId === 'meteora' || (pool.dexId.startsWith('meteora-dlmm') && pool.dexId !== 'meteora-dlmm-pro'));
  },

  async enrich(pool, { http }) {
    const json = await http.getJson(`${BASE}/pools/${pool.address}`, {
      provider: METEORA_ENRICHMENT_ID,
      allowNotFound: true,
      timeoutMs: 10_000,
    });
    if (json === null) {
      return { source: METEORA_ENRICHMENT_ID, status: 'not_applicable', poolType: null, binStep: null, feeInfo: null, metadata: {} };
    }
    return parseMeteoraDlmmPool(json, pool);
  },
};
