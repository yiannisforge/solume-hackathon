/**
 * Meteora DLMM pools from Meteora's official Data API (free, keyless, 30 req/s).
 *
 *   GET /pools?query=<mint>&page_size=100        all DLMM pools containing a mint
 *   GET /pools/{address}                         pool state: tvl, prices, 1h/24h volume
 *   GET /pools/{address}/ohlcv?timeframe=5m...   5-minute candles → 5m, 1h, 6h volume
 *
 * Meteora's own volume windows are 30m/1h/2h/4h/12h/24h, so 5m and 6h are summed
 * from 5-minute candles (5m = the most recent complete candle).
 */
import { z } from 'zod';
import { eligibleQuote } from '../../../shared/eligibility';
import { mapWithConcurrency, num } from '../../lib/util';
import type { NormalizedPool } from '../market/types';
import type { KnownPool, PoolSource } from './types';

const BASE = 'https://dlmm.datapi.meteora.ag';
export const METEORA_POOLS_ID = 'pools:meteora';
const DEX_ID = 'meteora'; // GeckoTerminal's id for Meteora DLMM, so pools merge under one DEX

const tokenSchema = z.object({ address: z.string(), symbol: z.string().nullish(), name: z.string().nullish(), price: z.number().nullish() });
const poolSchema = z.object({
  address: z.string(),
  name: z.string().nullish(),
  token_x: tokenSchema,
  token_y: tokenSchema,
  created_at: z.number().nullish(),
  tvl: z.number().nullish(),
  volume: z.record(z.string(), z.number().nullish()).nullish(),
  is_blacklisted: z.boolean().nullish(),
});
const listSchema = z.object({ data: z.array(z.unknown()) });
const ohlcvSchema = z.object({ data: z.array(z.object({ timestamp: z.number(), volume: z.number().nullish() })) });

type MeteoraPool = z.infer<typeof poolSchema>;

export function normalizeMeteoraPool(p: MeteoraPool, capturedAt: number, windows?: { m5: number | null; h6: number | null }): NormalizedPool {
  return {
    network: 'solana',
    address: p.address,
    dexId: DEX_ID,
    dexName: 'Meteora',
    name: p.name ?? null,
    base: { mint: p.token_x.address, symbol: p.token_x.symbol ?? null, name: p.token_x.name ?? null },
    quote: { mint: p.token_y.address, symbol: p.token_y.symbol ?? null, name: p.token_y.name ?? null },
    poolCreatedAt: num(p.created_at),
    market: {
      capturedAt,
      basePriceUsd: num(p.token_x.price),
      quotePriceUsd: num(p.token_y.price),
      volume: { '5m': windows?.m5 ?? null, '1h': num(p.volume?.['1h']), '6h': windows?.h6 ?? null, '24h': num(p.volume?.['24h']) },
      priceChange: { '5m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvl),
      fdvUsd: null,
      transactions: null,
    },
    source: METEORA_POOLS_ID,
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

export const meteoraPoolSource: PoolSource = {
  id: METEORA_POOLS_ID,
  label: 'Meteora DLMM Data API (pools)',

  refreshes: (pool) => pool.dexId === DEX_ID,

  async discoverEligiblePools(assetMint, { http, now }) {
    const json = await http.getJson(`${BASE}/pools?query=${assetMint}&page_size=100`, { provider: METEORA_POOLS_ID, timeoutMs: 15_000 });
    const parsed = listSchema.safeParse(json);
    if (!parsed.success) throw new Error('Meteora pools: unexpected response shape');
    const t = now();
    const out: NormalizedPool[] = [];
    for (const raw of parsed.data.data) {
      const p = poolSchema.safeParse(raw);
      if (!p.success || p.data.is_blacklisted) continue;
      const pool = normalizeMeteoraPool(p.data, t);
      if (eligibleQuote({ baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: DEX_ID }, assetMint)) out.push(pool);
    }
    return out;
  },

  async refreshPools(pools, { http, now }) {
    const results = await mapWithConcurrency(pools, 4, async (known: KnownPool) => {
      const t = now();
      const json = await http.getJson(`${BASE}/pools/${known.address}`, { provider: METEORA_POOLS_ID, allowNotFound: true, timeoutMs: 10_000 });
      if (json === null) return null;
      const p = poolSchema.safeParse(json);
      if (!p.success) return null;
      const startS = Math.floor(t / 1000) - 6 * 3600 - 600;
      const candlesJson = await http.getJson(`${BASE}/pools/${known.address}/ohlcv?timeframe=5m&start_time=${startS}&end_time=${Math.floor(t / 1000)}`, {
        provider: METEORA_POOLS_ID,
        timeoutMs: 10_000,
        allowNotFound: true,
      });
      const candles = ohlcvSchema.safeParse(candlesJson);
      const w = candles.success ? windowsFromCandles(candles.data.data, t) : null;
      const pool = normalizeMeteoraPool(p.data, t, w ? { m5: w.m5, h6: w.h6 } : undefined);
      if (w && pool.market) pool.market.volume['1h'] = w.h1; // same bucketing for 1h as for 6h
      return pool;
    });
    return results.filter((p): p is NormalizedPool => p !== null);
  },
};
