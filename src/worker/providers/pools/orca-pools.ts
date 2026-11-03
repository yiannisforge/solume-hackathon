/**
 * Orca Whirlpools from Orca's public API (free, keyless, works from Workers).
 *
 *   GET /v2/solana/pools?tokensBothOf=<asset>,<USDC|WSOL>   exact-pair pool list
 *   GET /v2/solana/pools?addresses=<a,b,...>               batch refresh
 *
 * Orca reports 24h volume, TVL and 24h fees (actual fees, adaptive surcharge
 * included) but no 5m/1h/6h windows; those stay null server-side.
 *
 * Fee configuration: \`feeRate\` is the base fee in millionths (3000 = 0.30%).
 * Pools with \`adaptiveFeeEnabled\` charge a variable surcharge on top, so for
 * them only Orca's reported fees are used, never volume × rate.
 */
import { z } from 'zod';
import { USDC_MINT, WSOL_MINT, eligibleQuote } from '../../../shared/eligibility';
import { chunk, num } from '../../lib/util';
import type { NormalizedPool } from '../market/types';
import type { PoolSource } from './types';

const BASE = 'https://api.orca.so/v2/solana';
export const ORCA_POOLS_ID = 'pools:orca';
const DEX_ID = 'orca'; // Solume's id for Orca Whirlpools (stable since V1)
const ADDRESSES_BATCH = 40;

const tokenSchema = z.object({ address: z.string(), symbol: z.string().nullish(), name: z.string().nullish() });
const numeric = z.union([z.string(), z.number()]).nullish();
const poolSchema = z.object({
  address: z.string(),
  poolType: z.string().nullish(),
  tickSpacing: z.number().nullish(),
  feeRate: z.number().nullish(),
  tokenMintA: z.string(),
  tokenMintB: z.string(),
  tokenA: tokenSchema,
  tokenB: tokenSchema,
  price: numeric,
  tvlUsdc: numeric,
  stats: z.record(z.string(), z.object({ volume: numeric, fees: numeric }).partial().nullish()).nullish(),
  adaptiveFeeEnabled: z.boolean().nullish(),
  protocolFeeRate: z.number().nullish(),
  hasWarning: z.boolean().nullish(),
});
const listSchema = z.object({ data: z.array(z.unknown()) });

const POOL_TYPES: Record<string, string> = { whirlpool: 'Whirlpool', splashpool: 'Splash' };

export function normalizeOrcaPool(raw: unknown, capturedAt: number): NormalizedPool | null {
  const parsed = poolSchema.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  if (p.tokenA.address !== p.tokenMintA || p.tokenB.address !== p.tokenMintB) return null;
  const feeRatePct = num(p.feeRate) !== null ? num(p.feeRate)! / 10_000 : null;
  const adaptive = p.adaptiveFeeEnabled === true;
  const fixed = p.adaptiveFeeEnabled === false && feeRatePct !== null;
  const day = p.stats?.['24h'];
  const fees24h = num(day?.fees);
  // Orca reports null for a window with no trades (measured: pools with 30d volume but none in 7d/24h show null).
  const volume24h = day ? (num(day.volume) ?? 0) : null;
  // `price` is token B per token A (decimal-adjusted).
  const price = num(p.price);
  const basePriceUsd = p.tokenMintB === USDC_MINT ? price : null;
  const quotePriceUsd = p.tokenMintB === USDC_MINT ? 1 : p.tokenMintA === USDC_MINT && price ? 1 / price : null;
  const poolType = POOL_TYPES[p.poolType ?? ''] ?? (p.poolType || null);
  return {
    network: 'solana',
    address: p.address,
    dexId: DEX_ID,
    dexName: 'Orca',
    name: `${p.tokenA.symbol ?? '?'} / ${p.tokenB.symbol ?? '?'}`,
    base: { mint: p.tokenMintA, symbol: p.tokenA.symbol ?? null, name: p.tokenA.name ?? null },
    quote: { mint: p.tokenMintB, symbol: p.tokenB.symbol ?? null, name: p.tokenB.name ?? null },
    poolCreatedAt: null, // not reported by Orca's API
    market: {
      capturedAt,
      basePriceUsd: p.tokenMintA === USDC_MINT ? 1 : basePriceUsd,
      quotePriceUsd,
      volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': volume24h },
      priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvlUsdc),
      fdvUsd: null,
      transactions: null,
      // Zero volume reports null fees; that is zero fees, not unknown.
      fees: fees24h !== null ? { '24h': { usd: fees24h, estimated: false } } : volume24h === 0 ? { '24h': { usd: 0, estimated: false } } : null,
    },
    source: ORCA_POOLS_ID,
    enrichment: {
      source: ORCA_POOLS_ID,
      status: 'ok',
      poolType,
      binStep: null,
      feeInfo: {
        feeRatePct,
        feeModel: fixed ? 'fixed' : adaptive ? 'dynamic' : null,
        variableFee: adaptive ? 'adaptive' : null,
        tickSpacing: poolType === 'Splash' ? null : num(p.tickSpacing),
        // Share of the fee kept by LPs: the protocol takes protocolFeeRate / 10 000 of it (Traded.lp_fee / protocol_fee).
        lpFeeShare: typeof p.protocolFeeRate === 'number' && p.protocolFeeRate >= 0 && p.protocolFeeRate < 10_000 ? 1 - p.protocolFeeRate / 10_000 : null,
      },
      metadata: { hasWarning: p.hasWarning ?? null },
    },
  };
}

function parseList(json: unknown, label: string): unknown[] {
  const parsed = listSchema.safeParse(json);
  if (!parsed.success) throw new Error(`Orca ${label}: unexpected response shape`);
  return parsed.data.data;
}

export const orcaPoolSource: PoolSource = {
  id: ORCA_POOLS_ID,
  label: 'Orca public API (pools)',
  family: 'orca',
  refreshPerTick: 80, // 2 batch calls of 40

  refreshes: (pool) => pool.dexId === DEX_ID,

  async discoverEligiblePools(assetMint, { http, now }) {
    const out: NormalizedPool[] = [];
    for (const quote of [USDC_MINT, WSOL_MINT]) {
      const json = await http.getJson(`${BASE}/pools?tokensBothOf=${assetMint},${quote}`, { provider: ORCA_POOLS_ID, timeoutMs: 15_000 });
      const t = now();
      for (const raw of parseList(json, 'pools')) {
        const pool = normalizeOrcaPool(raw, t);
        if (pool && eligibleQuote({ baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: DEX_ID }, assetMint)) out.push(pool);
      }
    }
    return out;
  },

  async refreshPools(pools, { http, now }) {
    const out: NormalizedPool[] = [];
    for (const part of chunk(pools, ADDRESSES_BATCH)) {
      const json = await http.getJson(`${BASE}/pools?addresses=${part.map((p) => p.address).join(',')}`, { provider: ORCA_POOLS_ID, timeoutMs: 15_000 });
      const t = now();
      for (const raw of parseList(json, 'addresses')) {
        const pool = normalizeOrcaPool(raw, t);
        if (pool) out.push(pool);
      }
    }
    return out;
  },
};
