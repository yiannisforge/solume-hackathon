/**
 * Raydium pools from Raydium's public v3 API (free, keyless).
 *
 *   GET /pools/info/mint?mint1=<asset>&mint2=<USDC|WSOL>   exact-pair pool list
 *   GET /pools/info/ids?ids=<a,b,...>                      batch refresh
 *
 * Raydium reports 24h ("day") volume and TVL but no 5m/1h/6h windows; those stay
 * null server-side (the browser fills them from GeckoTerminal on demand).
 */
import { z } from 'zod';
import { USDC_MINT, WSOL_MINT, eligibleQuote } from '../../../shared/eligibility';
import { chunk, num } from '../../lib/util';
import type { NormalizedPool } from '../market/types';
import type { PoolSource } from './types';

const BASE = 'https://api-v3.raydium.io';
export const RAYDIUM_POOLS_ID = 'pools:raydium';
const IDS_BATCH = 50;

/** Raydium program ids → DEX identity (ids match GeckoTerminal's where it has them). */
const PROGRAMS: Record<string, { id: string; name: string }> = {
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: { id: 'raydium-clmm', name: 'Raydium (CLMM)' },
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: { id: 'raydium-cpmm', name: 'Raydium (CPMM)' },
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': { id: 'raydium', name: 'Raydium' },
};
const RAYDIUM_DEX_IDS = new Set(Object.values(PROGRAMS).map((p) => p.id));

const mintSchema = z.object({ address: z.string(), symbol: z.string().nullish(), name: z.string().nullish() });
const poolSchema = z.object({
  id: z.string(),
  type: z.string().nullish(),
  programId: z.string(),
  mintA: mintSchema,
  mintB: mintSchema,
  price: z.number().nullish(),
  tvl: z.number().nullish(),
  feeRate: z.number().nullish(),
  openTime: z.union([z.string(), z.number()]).nullish(),
  day: z.object({ volume: z.number().nullish() }).nullish(),
});

export function normalizeRaydiumPool(raw: unknown, capturedAt: number): NormalizedPool | null {
  const parsed = poolSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const dex = PROGRAMS[p.programId];
  if (!dex) return null;
  const open = num(p.openTime);
  // `price` is mintA priced in mintB; only convertible to USD when mintB is USDC.
  const basePriceUsd = p.mintB.address === USDC_MINT ? num(p.price) : null;
  return {
    network: 'solana',
    address: p.id,
    dexId: dex.id,
    dexName: dex.name,
    name: `${p.mintA.symbol ?? '?'} / ${p.mintB.symbol ?? '?'}`,
    base: { mint: p.mintA.address, symbol: p.mintA.symbol ?? null, name: p.mintA.name ?? null },
    quote: { mint: p.mintB.address, symbol: p.mintB.symbol ?? null, name: p.mintB.name ?? null },
    poolCreatedAt: open && open > 0 ? open * 1000 : null,
    market: {
      capturedAt,
      basePriceUsd,
      quotePriceUsd: p.mintB.address === USDC_MINT ? 1 : null,
      volume: { '5m': null, '1h': null, '6h': null, '24h': num(p.day?.volume) },
      priceChange: { '5m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvl),
      fdvUsd: null,
      transactions: null,
    },
    source: RAYDIUM_POOLS_ID,
  };
}

export const raydiumPoolSource: PoolSource = {
  id: RAYDIUM_POOLS_ID,
  label: 'Raydium public API (pools)',

  refreshes: (pool) => RAYDIUM_DEX_IDS.has(pool.dexId),

  async discoverEligiblePools(assetMint, { http, now }) {
    const out: NormalizedPool[] = [];
    for (const quote of [USDC_MINT, WSOL_MINT]) {
      const json = await http.getJson<{ success?: boolean; data?: { data?: unknown[] } }>(
        `${BASE}/pools/info/mint?mint1=${assetMint}&mint2=${quote}&poolType=all&poolSortField=default&sortType=desc&pageSize=100&page=1`,
        { provider: RAYDIUM_POOLS_ID, timeoutMs: 15_000 },
      );
      if (!json?.success || !Array.isArray(json.data?.data)) throw new Error('Raydium pools: unexpected response shape');
      const t = now();
      for (const raw of json.data.data) {
        const pool = normalizeRaydiumPool(raw, t);
        if (pool && eligibleQuote({ baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: pool.dexId }, assetMint)) out.push(pool);
      }
    }
    return out;
  },

  async refreshPools(pools, { http, now }) {
    const out: NormalizedPool[] = [];
    for (const part of chunk(pools, IDS_BATCH)) {
      const json = await http.getJson<{ success?: boolean; data?: unknown[] }>(`${BASE}/pools/info/ids?ids=${part.map((p) => p.address).join(',')}`, {
        provider: RAYDIUM_POOLS_ID,
        timeoutMs: 15_000,
      });
      if (!json?.success || !Array.isArray(json.data)) throw new Error('Raydium ids: unexpected response shape');
      const t = now();
      for (const raw of json.data) {
        const pool = raw ? normalizeRaydiumPool(raw, t) : null;
        if (pool) out.push(pool);
      }
    }
    return out;
  },
};
