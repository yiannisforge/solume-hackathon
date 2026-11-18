/**
 * Owner-only diagnostic probe of Meteora's per-pool candle endpoint (DLMM and DAMM v2 Data APIs):
 *
 *   GET {base}/pools/{address}/ohlcv?timeframe=5m&start_time=<unix s>&end_time=<unix s>
 *
 * It is NOT a data source yet: nothing here is scheduled, cached or shown on a card. The probe answers the two
 * questions an implementation of genuine on-chain highs / lows depends on — does the endpoint honour a time range
 * (or serve only the newest candles), and are the candle prices in USD or in the pool's quote token — by comparing
 * the newest close with the pool's own listed prices from the live cache. Every result is a summary (counts, field
 * names, a few sample candles), never a feed.
 */
import { z } from 'zod';
import type { HttpClient } from '../../lib/http';
import { errorMessage } from '../../lib/log';
import { num } from '../../lib/util';

export const OHLCV_TIMEFRAMES = ['5m', '30m', '1h', '2h', '4h', '12h', '24h'] as const;
export type OhlcvTimeframe = (typeof OHLCV_TIMEFRAMES)[number];
const TIMEFRAME_S: Record<OhlcvTimeframe, number> = { '5m': 300, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400, '12h': 43200, '24h': 86400 };

/** Tolerated distance between the newest close and a listed price for the units to be called matched. */
const UNIT_TOLERANCE = 0.2;

const candleSchema = z.object({ timestamp: z.number(), open: z.number().nullish(), high: z.number().nullish(), low: z.number().nullish(), close: z.number().nullish(), volume: z.number().nullish() }).passthrough();
const bodySchema = z.object({ data: z.array(z.unknown()) }).passthrough();

/** The pool as the live cache lists it (Meteora's own USD prices for both tokens), for the unit check. */
export interface ListedPoolPrices {
  baseMint: string;
  quoteMint: string;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  listedAt: number;
}

export interface OhlcvProbeResult {
  status: 'ok' | 'empty' | 'not_found' | 'unexpected_shape' | 'error';
  requested: { base: string; address: string; timeframe: OhlcvTimeframe; start: number; end: number };
  /** Candles returned, and the raw field names of the first one. */
  candles: number;
  fields: string[];
  /** Newest / oldest candle timestamps (unix s). */
  first: number | null;
  last: number | null;
  /** Median spacing between candles (s) against the timeframe asked for. */
  spacingS: number | null;
  /** The newest candle lies within one timeframe of `end` and the oldest within one of `start` (the range was honoured). */
  rangeHonoured: boolean | null;
  /** Candles that fail basic sanity (high < low, non-positive prices). */
  invalid: number;
  /** A few raw candles (two oldest, two newest). */
  sample: unknown[];
  listed: ListedPoolPrices | null;
  /** Newest close over the listed base USD price, and over the listed base / quote ratio; which one is near 1. */
  units: { closeOverBaseUsd: number | null; closeOverBasePerQuote: number | null; guess: 'usd' | 'quote_per_base' | 'unknown' } | null;
  error: string | null;
}

export function probeUrl(base: string, address: string, timeframe: OhlcvTimeframe, startS: number, endS: number): string {
  return `${base}/pools/${address}/ohlcv?timeframe=${timeframe}&start_time=${startS}&end_time=${endS}`;
}

/** Summarise one raw response (pure; the fetch is the caller's). */
export function summarizeOhlcv(json: unknown, requested: OhlcvProbeResult['requested'], listed: ListedPoolPrices | null): OhlcvProbeResult {
  const base: OhlcvProbeResult = { status: 'error', requested, candles: 0, fields: [], first: null, last: null, spacingS: null, rangeHonoured: null, invalid: 0, sample: [], listed, units: null, error: null };
  if (json === null) return { ...base, status: 'not_found' };
  const body = bodySchema.safeParse(json);
  if (!body.success) return { ...base, status: 'unexpected_shape', error: 'no data array', fields: json && typeof json === 'object' ? Object.keys(json as object) : [] };
  const raw = body.data.data;
  if (raw.length === 0) return { ...base, status: 'empty' };
  const fields = raw[0] && typeof raw[0] === 'object' ? Object.keys(raw[0] as object) : [];
  const parsed = raw.map((c) => candleSchema.safeParse(c)).filter((p) => p.success).map((p) => p.data);
  if (parsed.length === 0) return { ...base, status: 'unexpected_shape', fields, error: 'candles without timestamp / OHLC numbers', sample: raw.slice(0, 2) };
  const sorted = [...parsed].sort((a, b) => a.timestamp - b.timestamp);
  const first = sorted[0]!.timestamp;
  const last = sorted[sorted.length - 1]!.timestamp;
  const gaps = sorted.slice(1).map((c, i) => c.timestamp - sorted[i]!.timestamp).sort((a, b) => a - b);
  const spacingS = gaps.length > 0 ? gaps[Math.floor(gaps.length / 2)]! : null;
  const tfS = TIMEFRAME_S[requested.timeframe];
  const rangeHonoured = first >= requested.start - tfS && first <= requested.start + 2 * tfS && last >= requested.end - 2 * tfS && last <= requested.end + tfS;
  const invalid = sorted.filter((c) => !(num(c.high) ?? 0) || !(num(c.low) ?? 0) || (num(c.high) ?? 0) < (num(c.low) ?? 0)).length;
  const close = num(sorted[sorted.length - 1]!.close);
  let units: OhlcvProbeResult['units'] = null;
  if (listed && close !== null && close > 0) {
    const overUsd = listed.basePriceUsd ? close / listed.basePriceUsd : null;
    const overRatio = listed.basePriceUsd && listed.quotePriceUsd ? close / (listed.basePriceUsd / listed.quotePriceUsd) : null;
    const near = (r: number | null) => r !== null && Math.abs(r - 1) <= UNIT_TOLERANCE;
    units = { closeOverBaseUsd: overUsd, closeOverBasePerQuote: overRatio, guess: near(overUsd) ? 'usd' : near(overRatio) ? 'quote_per_base' : 'unknown' };
  }
  return { ...base, status: 'ok', candles: parsed.length, fields, first, last, spacingS, rangeHonoured, invalid, sample: [...raw.slice(0, 2), ...raw.slice(-2)], units };
}

/** One probe call (no retries, 8 s timeout); a transport / HTTP failure is reported in the result, never thrown. */
export async function probeMeteoraOhlcv(http: HttpClient, base: string, address: string, timeframe: OhlcvTimeframe, startMs: number, endMs: number, listed: ListedPoolPrices | null): Promise<OhlcvProbeResult> {
  const requested = { base, address, timeframe, start: Math.floor(startMs / 1000), end: Math.floor(endMs / 1000) };
  try {
    const json = await http.getJson(probeUrl(base, address, timeframe, requested.start, requested.end), { provider: 'probe:meteora-ohlcv', timeoutMs: 8_000, retries: 0, allowNotFound: true });
    return summarizeOhlcv(json, requested, listed);
  } catch (err) {
    return { status: 'error', requested, candles: 0, fields: [], first: null, last: null, spacingS: null, rangeHonoured: null, invalid: 0, sample: [], listed, units: null, error: errorMessage(err) };
  }
}
