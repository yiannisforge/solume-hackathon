/**
 * Raydium pools from Raydium's public v3 API (free, keyless).
 *
 *   GET /pools/info/mint?mint1=<asset>&mint2=<USDC|WSOL>   exact-pair pool list
 *   GET /pools/info/ids?ids=<a,b,...>                      batch refresh
 *
 * Raydium reports 24h ("day") volume, TVL and 24h fees but no 5m/1h/6h windows;
 * those stay null (shown as —; no free source publishes them).
 *
 * Fee configuration: `feeRate` is the pool's configured trade fee (fraction),
 * `hasDynamicFee` marks pools whose rate varies, `config.tickSpacing` is the
 * CLMM tick spacing. `day.volumeFee` is Raydium's reported 24h trading fees.
 * For dynamic-fee pools it reflects the fees actually charged (measured: the
 * fee/volume ratio sits above the base rate and varies per pool), so it is
 * shown as reported; only fixed-fee pools get short-window estimates.
 * LaunchLab-migrated CPMM pools (possible creator fees) get no fee figure.
 */
import { z } from 'zod';
import { USDC_MINT, WSOL_MINT, eligibleQuote } from '../../../shared/eligibility';
import { chunk, num } from '../../lib/util';
import type { NormalizedPool } from '../market/types';
import type { PoolSource } from './types';

const BASE = 'https://api-v3.raydium.io';
export const RAYDIUM_POOLS_ID = 'pools:raydium';
const IDS_BATCH = 50;

/** Raydium program ids → DEX identity (ids stable since V1). */
const PROGRAMS: Record<string, { id: string; name: string; poolType: string }> = {
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: { id: 'raydium-clmm', name: 'Raydium (CLMM)', poolType: 'CLMM' },
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: { id: 'raydium-cpmm', name: 'Raydium (CPMM)', poolType: 'CPMM' },
  '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8': { id: 'raydium', name: 'Raydium', poolType: 'AMM v4' },
};
const RAYDIUM_DEX_IDS = new Set(Object.values(PROGRAMS).map((p) => p.id));

/**
 * Share of the trade fee kept by LPs: protocol and fund fees are fractions (per 1e6) of the trade fee. A
 * CPMM creator fee (LaunchLab-migrated pools) is a separate bucket on top of the trade fee — it neither
 * reaches LPs nor changes how the trade fee itself is split, so it does not affect the share.
 */
function lpFeeShare(protocol: number | null | undefined, fund: number | null | undefined): number | null {
  if (typeof protocol !== 'number' || typeof fund !== 'number') return null;
  const share = 1 - (protocol + fund) / 1_000_000;
  return share > 0 && share <= 1 ? share : null;
}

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
  day: z.object({ volume: z.number().nullish(), volumeFee: z.number().nullish() }).nullish(),
  hasDynamicFee: z.boolean().nullish(),
  launchMigratePool: z.boolean().nullish(),
  config: z
    .object({ tickSpacing: z.number().nullish(), tradeFeeRate: z.number().nullish(), protocolFeeRate: z.number().nullish(), fundFeeRate: z.number().nullish() })
    .nullish(),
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
  const feeRatePct = num(p.feeRate) !== null ? Number((num(p.feeRate)! * 100).toPrecision(10)) : null;
  // LaunchLab-migrated CPMM pools charge a creator fee on top of the trade fee, and the API's `feeRate` is the
  // swapper's total (trade + creator): never usable for a volume × rate LP-fee estimate, so no fixed model there.
  const fixed = p.hasDynamicFee === false && feeRatePct !== null && !p.launchMigratePool;
  const tickSpacing = dex.poolType === 'CLMM' ? num(p.config?.tickSpacing) : null;
  const fees24h = num(p.day?.volumeFee);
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
      volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': num(p.day?.volume) },
      priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvl),
      fdvUsd: null,
      transactions: null,
      // `day.volumeFee` is the trade-fee bucket only (volumeFee / volume = the config trade rate, also on
      // creator-fee pools — verified against the live API), so it is a valid total-trade-fee figure for every pool.
      fees: feeRatePct !== null && fees24h !== null ? { '24h': { usd: fees24h, estimated: false } } : null,
    },
    source: RAYDIUM_POOLS_ID,
    enrichment: {
      source: RAYDIUM_POOLS_ID,
      status: 'ok',
      poolType: dex.poolType,
      binStep: null,
      feeInfo: {
        feeRatePct,
        feeModel: fixed ? 'fixed' : p.hasDynamicFee ? 'dynamic' : null,
        variableFee: p.hasDynamicFee ? 'dynamic' : null,
        tickSpacing,
        // Share of the trade fee kept by LPs (Raydium `spilt_fees`); independent of any creator fee.
        lpFeeShare: lpFeeShare(p.config?.protocolFeeRate, p.config?.fundFeeRate),
      },
      metadata: { programId: p.programId, type: p.type ?? null },
    },
  };
}

export const raydiumPoolSource: PoolSource = {
  id: RAYDIUM_POOLS_ID,
  label: 'Raydium public API (pools)',
  family: 'raydium',
  refreshPerTick: 100, // 2 batch calls of 50 (Raydium reports 24h figures only)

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
