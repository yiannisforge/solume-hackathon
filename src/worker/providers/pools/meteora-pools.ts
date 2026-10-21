/**
 * Meteora pools from Meteora's official Data APIs (free, keyless, 30 req/s):
 *
 *   DLMM     https://dlmm.datapi.meteora.ag
 *   DAMM v2  https://damm-v2.datapi.meteora.ag
 *
 * Both expose the same shape:
 *   GET /pools?query=<mint>&page_size=100        all pools containing a mint
 *   GET /pools/{address}                         one pool
 *   GET /pools/{address}/ohlcv?timeframe=5m...   5-minute candles
 *
 * Meteora's own windows are 30m/1h/2h/4h/12h/24h for volume and fees, so 1h and
 * 24h are native. 5m (last complete 5-minute candle) and 6h volume are summed
 * from candles. Fees: 1h and 24h are Meteora-reported (dynamic fee included);
 * 5m and 6h have no reported window and DLMM fees are dynamic, so they are only
 * known when the pool had no volume (0). Fixed-fee DAMM v2 pools can be
 * estimated from volume × rate by the shared fee rule (labelled ≈).
 */
import { z } from 'zod';
import type { Timeframe } from '../../../shared/domain';
import { eligibleQuote } from '../../../shared/eligibility';
import type { FeeValue } from '../../../shared/pools';
import type { HttpClient } from '../../lib/http';
import { mapWithConcurrency, num } from '../../lib/util';
import type { PoolEnrichment } from '../dex/types';
import type { NormalizedPool } from '../market/types';
import type { KnownPool, PoolSource } from './types';

const tokenSchema = z.object({ address: z.string(), symbol: z.string().nullish(), name: z.string().nullish(), price: z.number().nullish() });
const poolSchema = z.object({
  address: z.string(),
  name: z.string().nullish(),
  token_x: tokenSchema,
  token_y: tokenSchema,
  created_at: z.number().nullish(),
  tvl: z.number().nullish(),
  volume: z.record(z.string(), z.number().nullish()).nullish(),
  fees: z.record(z.string(), z.number().nullish()).nullish(),
  protocol_fees: z.record(z.string(), z.number().nullish()).nullish(),
  pool_config: z
    .object({
      bin_step: z.number().nullish(),
      base_fee_pct: z.number().nullish(),
      max_fee_pct: z.number().nullish(),
      protocol_fee_pct: z.number().nullish(),
      dynamic_fee_initialized: z.boolean().nullish(),
      has_fee_scheduler: z.boolean().nullish(),
      is_fee_scheduler_active: z.boolean().nullish(),
      concentrated_liquidity: z.boolean().nullish(),
    })
    .nullish(),
  dynamic_fee_pct: z.number().nullish(),
  is_blacklisted: z.boolean().nullish(),
});
const listSchema = z.object({ data: z.array(z.unknown()) });
const ohlcvSchema = z.object({ data: z.array(z.object({ timestamp: z.number(), volume: z.number().nullish() })) });

export type MeteoraPool = z.infer<typeof poolSchema>;

interface Flavor {
  id: string;
  label: string;
  base: string;
  /** Solume dex id ("meteora" = DLMM, matching the id used since V1). */
  dexId: string;
  poolType: 'DLMM' | 'DAMM v2';
}

export const DLMM: Flavor = { id: 'pools:meteora', label: 'Meteora DLMM Data API (pools)', base: 'https://dlmm.datapi.meteora.ag', dexId: 'meteora', poolType: 'DLMM' };
export const DAMM_V2: Flavor = {
  id: 'pools:meteora-damm-v2',
  label: 'Meteora DAMM v2 Data API (pools)',
  base: 'https://damm-v2.datapi.meteora.ag',
  dexId: 'meteora-damm-v2',
  poolType: 'DAMM v2',
};
export const METEORA_POOLS_ID = DLMM.id;

/** Reported fees: Meteora's 1h and 24h windows; 0 where the pool had no volume. */
export function meteoraFees(p: MeteoraPool, volume: Record<Timeframe, number | null>): Partial<Record<Timeframe, FeeValue>> | null {
  const out: Partial<Record<Timeframe, FeeValue>> = {};
  const h1 = num(p.fees?.['1h']);
  const d1 = num(p.fees?.['24h']);
  if (h1 !== null) out['1h'] = { usd: h1, estimated: false };
  if (d1 !== null) out['24h'] = { usd: d1, estimated: false };
  for (const tf of ['5m', '6h'] as const) if (volume[tf] === 0) out[tf] = { usd: 0, estimated: false };
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Share of trading fees kept by LPs, as observed on this pool: the Data API reports `fees` (LP) and
 * `protocol_fees` separately (verified: fee_tvl_ratio = fees / tvl; protocol / (fees + protocol) ≈ 10 %).
 * The configured protocol_fee_pct does not reliably match the observed split, so it is not used.
 */
function observedLpShare(p: MeteoraPool): number | null {
  const lp = num(p.fees?.['24h']);
  const protocol = num(p.protocol_fees?.['24h']);
  if (lp === null || protocol === null || lp <= 0) return null;
  const share = lp / (lp + protocol);
  return share > 0 && share <= 1 ? share : null;
}

export function meteoraEnrichment(p: MeteoraPool, flavor: Flavor = DLMM): PoolEnrichment | null {
  const c = p.pool_config;
  if (!c) return null;
  const base = num(c.base_fee_pct);
  if (flavor.poolType === 'DLMM') {
    if (c.bin_step === null || c.bin_step === undefined) return null;
    return {
      source: flavor.id,
      status: 'ok',
      poolType: 'DLMM',
      binStep: c.bin_step,
      feeInfo: { feeRatePct: base, feeModel: 'dynamic', variableFee: 'dynamic', baseFeePct: base, maxFeePct: num(c.max_fee_pct), protocolFeePct: num(c.protocol_fee_pct) },
      // Changes with every swap, so it is kept out of fee_info (whose changes trigger a rewrite).
      metadata: { name: p.name ?? null, dynamicFeePct: num(p.dynamic_fee_pct), lpFeeShare: observedLpShare(p) },
    };
  }
  // DAMM v2: a dynamic-fee component or an active fee scheduler makes the rate variable.
  const dynamic = c.dynamic_fee_initialized === true || c.is_fee_scheduler_active === true;
  return {
    source: flavor.id,
    status: 'ok',
    poolType: 'DAMM v2',
    binStep: null,
    feeInfo: {
      feeRatePct: base,
      feeModel: base === null ? null : dynamic ? 'dynamic' : 'fixed',
      variableFee: dynamic ? 'dynamic' : null,
      protocolFeePct: num(c.protocol_fee_pct),
      concentrated: c.concentrated_liquidity ?? null,
    },
    // Kept out of fee_info: it moves with every refresh (fee_info changes trigger a D1 rewrite).
    metadata: { name: p.name ?? null, lpFeeShare: observedLpShare(p) },
  };
}

export function normalizeMeteoraPool(p: MeteoraPool, capturedAt: number, windows?: { m5: number | null; h6: number | null }, flavor: Flavor = DLMM): NormalizedPool {
  const volume = { '5m': windows?.m5 ?? null, '1h': num(p.volume?.['1h']), '6h': windows?.h6 ?? null, '24h': num(p.volume?.['24h']) };
  // No volume over a longer window means none in the shorter ones.
  if (volume['24h'] === 0) {
    volume['5m'] = 0;
    volume['1h'] = 0;
    volume['6h'] = 0;
  } else if (volume['1h'] === 0) volume['5m'] = 0;
  return {
    network: 'solana',
    address: p.address,
    dexId: flavor.dexId,
    dexName: 'Meteora',
    name: p.name ?? null,
    base: { mint: p.token_x.address, symbol: p.token_x.symbol ?? null, name: p.token_x.name ?? null },
    quote: { mint: p.token_y.address, symbol: p.token_y.symbol ?? null, name: p.token_y.name ?? null },
    poolCreatedAt: num(p.created_at),
    market: {
      capturedAt,
      basePriceUsd: num(p.token_x.price),
      quotePriceUsd: num(p.token_y.price),
      volume,
      priceChange: { '5m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvl),
      fdvUsd: null,
      transactions: null,
      fees: meteoraFees(p, volume),
    },
    source: flavor.id,
    enrichment: meteoraEnrichment(p, flavor),
  };
}

/** 5m = last complete 5-minute candle; 1h/6h = candles starting within the window. */
export function windowsFromCandles(candles: { timestamp: number; volume?: number | null }[], nowMs: number) {
  const nowS = Math.floor(nowMs / 1000);
  const completeBefore = Math.floor(nowS / 300) * 300; // start of the current (partial) candle
  const sum = (fromS: number) => candles.filter((c) => c.timestamp >= fromS).reduce((s, c) => s + (c.volume ?? 0), 0);
  const last = candles.filter((c) => c.timestamp === completeBefore - 300)[0];
  return { m5: candles.length > 0 ? (last?.volume ?? 0) : null, h1: sum(nowS - 3600), h6: sum(nowS - 21600) };
}

/** 5m and 6h volume for one pool from its 5-minute candles (null if unavailable). */
export async function fetchCandleWindows(http: HttpClient, flavor: Flavor, address: string, now: number): Promise<{ m5: number | null; h6: number | null }> {
  const endS = Math.floor(now / 1000);
  const json = await http.getJson(`${flavor.base}/pools/${address}/ohlcv?timeframe=5m&start_time=${endS - 6 * 3600 - 600}&end_time=${endS}`, {
    provider: flavor.id,
    timeoutMs: 8_000,
    retries: 0,
    allowNotFound: true,
  });
  const parsed = ohlcvSchema.safeParse(json);
  if (!parsed.success) return { m5: null, h6: null };
  const w = windowsFromCandles(parsed.data.data, now);
  return { m5: w.m5, h6: w.h6 };
}

/** Eligible pools of `assetMint` from one list call (all pools Meteora knows for the mint). */
export async function listEligibleMeteoraPools(http: HttpClient, flavor: Flavor, assetMint: string, capturedAt: number, timeoutMs = 15_000): Promise<NormalizedPool[]> {
  const json = await http.getJson(`${flavor.base}/pools?query=${assetMint}&page_size=100`, { provider: flavor.id, timeoutMs, retries: timeoutMs < 10_000 ? 0 : 2 });
  const parsed = listSchema.safeParse(json);
  if (!parsed.success) throw new Error(`${flavor.label}: unexpected response shape`);
  const out: NormalizedPool[] = [];
  for (const raw of parsed.data.data) {
    const p = poolSchema.safeParse(raw);
    if (!p.success || p.data.is_blacklisted) continue;
    const pool = normalizeMeteoraPool(p.data, capturedAt, undefined, flavor);
    if (eligibleQuote({ baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: flavor.dexId }, assetMint)) out.push(pool);
  }
  return out;
}

function createSource(flavor: Flavor): PoolSource {
  return {
    id: flavor.id,
    label: flavor.label,
    refreshPerTick: 40, // background persistence only; live values come from the live service
    refreshes: (pool) => pool.dexId === flavor.dexId,
    discoverEligiblePools: (assetMint, { http, now }) => listEligibleMeteoraPools(http, flavor, assetMint, now()),
    async refreshPools(pools, { http, now }) {
      const results = await mapWithConcurrency(pools, 4, async (known: KnownPool) => {
        const json = await http.getJson(`${flavor.base}/pools/${known.address}`, { provider: flavor.id, allowNotFound: true, timeoutMs: 10_000 });
        if (json === null) return null;
        const p = poolSchema.safeParse(json);
        return p.success ? normalizeMeteoraPool(p.data, now(), undefined, flavor) : null;
      });
      return results.filter((p): p is NormalizedPool => p !== null);
    },
  };
}

export const meteoraPoolSource = createSource(DLMM);
export const meteoraDammPoolSource = createSource(DAMM_V2);
