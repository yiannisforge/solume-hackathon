/**
 * GMGN OpenAPI (official: https://openapi.gmgn.ai, API key in the X-APIKEY header from the GMGN_API_KEY secret):
 * token-level market data, one Solana token per request.
 *
 *   GET /v1/token/info?chain=sol&address=<mint>&timestamp=<s>&client_id=<uuid>                          weight 2
 *     price.price (USD); price.price_{5m,1h,6h,24h} = the price at the start of each rolling window;
 *     price.volume_{5m,1h,6h,24h} = USD volume in the window; liquidity; logo
 *   GET /v1/market/token_kline?chain=sol&address=<mint>&resolution=5m&from=<ms>&to=<ms>&timestamp&client_id  weight 3
 *     data.list[] = { time (candle open, unix ms), open, close, high, low, volume, amount }
 *
 * Measured 2026-11-03 (NVDAx): a candle's `volume` is its USD value and `amount` its token units (amount × price ≈
 * volume; the twelve 5-minute candles of the last hour summed to token info's volume_1h within 1 %). GMGN's own docs
 * describe the two fields both ways, so every response is checked against its own prices before use (usdField).
 *
 * Rate limits: a plan-based leaky bucket (Free: X-RateLimit-Limit 5 = bucket capacity, refilling ≈ 5 units/s). The route
 * weights MEASURED with Solume's key on 2026-11-03 from X-RateLimit-Remaining (each from a full bucket) are higher than
 * GMGN's published ones: token/info costs 2 units (published: 1) and token_kline 3 (published: 2). A request that does
 * not fit answers 429 (RATE_LIMIT_EXCEEDED); requests during the cooldown escalate to an IP ban (RATE_LIMIT_BANNED,
 * "IP is temporarily banned due to repeated rate limit violations", up to 5 minutes, extended by each request). So a
 * 429 surfaces at once (no in-request retry) and the caller stops every GMGN request until X-RateLimit-Reset.
 */
import { z } from 'zod';
import type { Timeframe } from '../../../shared/domain';
import { ProviderError, type HttpClient } from '../../lib/http';
import { isSolanaAddress, num } from '../../lib/util';
import type { CandleWindowProvider, CandleWindows, TokenMarketProvider, TokenMarketStats, WindowBounds } from './types';

export const GMGN_MARKET_ID = 'market:gmgn';
export const GMGN_BASE = 'https://openapi.gmgn.ai';
/** Rate-limit weight per request (GMGN's published route weights). */
export const GMGN_WEIGHT = { info: 2, kline: 3 } as const;
export const CANDLE_MS = 5 * 60_000;
/** Candles asked per kline call: two hours, so the price before a quiet window's first trade is known. */
export const KLINE_SPAN_MS = 2 * 3_600_000;

const numeric = z.union([z.string(), z.number()]).nullish();
const envelopeSchema = z.object({ code: z.number(), message: z.string().nullish(), error: z.string().nullish(), data: z.unknown().nullish() });
const infoSchema = z.object({
  address: z.string(),
  logo: z.string().nullish(),
  liquidity: numeric,
  price: z
    .object({
      price: numeric,
      price_5m: numeric,
      price_1h: numeric,
      price_6h: numeric,
      price_24h: numeric,
      volume_5m: numeric,
      volume_1h: numeric,
      volume_6h: numeric,
      volume_24h: numeric,
    })
    .nullish(),
});
const candleSchema = z.object({ time: z.number(), open: numeric, close: numeric, high: numeric, low: numeric, volume: numeric, amount: numeric });
const klineSchema = z.object({ list: z.array(candleSchema).nullish() });
export type GmgnCandle = z.infer<typeof candleSchema>;

/** GMGN's rolling windows (price at the window start + USD volume in the window). */
const ROLLING = ['5m', '1h', '6h', '24h'] as const satisfies readonly Timeframe[];
/** Windows built from complete 5-minute candles: the last 3 / 6. */
export const GMGN_CANDLE_WINDOWS = { '15m': 3, '30m': 6 } as const satisfies Partial<Record<Timeframe, number>>;

const NOT_FOUND = /not.?found|not.?exist|no.?data|invalid.?(token|address)|unsupported.?token/i;

/** Percent change from the price at a window's start to the price at its end (null without both prices). */
export function pctChange(start: number | null, end: number | null): number | null {
  if (start === null || end === null || start <= 0) return null;
  return (end / start - 1) * 100;
}

/**
 * One token-info response → TokenMarketStats. 5M / 1H / 6H / 24H: GMGN's own rolling windows (USD volume; change from
 * the price at the window's start to the current price). 15M / 30M come from candles (windowsFromCandles) — except that
 * no volume over the last hour means none in the last 15 / 30 minutes (and, with GMGN's 1H start price equal to the
 * current price, no change either).
 */
export function normalizeGmgnInfo(raw: unknown, capturedAt: number): TokenMarketStats | null {
  const parsed = infoSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.address)) return null;
  const t = parsed.data;
  const p = t.price ?? null;
  const price = num(p?.price);
  if (p === null || price === null) return null;
  const volume: Record<Timeframe, number | null> = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };
  const priceChange: Record<Timeframe, number | null> = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };
  for (const tf of ROLLING) {
    volume[tf] = num(p[`volume_${tf}`]);
    priceChange[tf] = pctChange(num(p[`price_${tf}`]), price);
  }
  if (volume['1h'] === 0) {
    volume['15m'] = 0;
    volume['30m'] = 0;
    if (num(p.price_1h) === price) {
      priceChange['15m'] = 0;
      priceChange['30m'] = 0;
    }
  }
  return {
    mint: t.address,
    capturedAt,
    providerUpdatedAt: null,
    priceUsd: price,
    liquidityUsd: num(t.liquidity),
    volume,
    priceChange,
    source: GMGN_MARKET_ID,
    iconUrl: t.logo && /^https:\/\/\S+$/.test(t.logo) ? t.logo : null,
  };
}

/**
 * Which candle field is the USD value: `volume` when volume / amount is a price inside the candle's [low, high]
 * (± 5 %), `amount` when amount / volume is. Decided per response by the candles that traded; a response where
 * neither reading fits its own prices is rejected rather than guessed.
 */
export function usdField(list: readonly GmgnCandle[]): 'volume' | 'amount' {
  let volumeFits = 0;
  let amountFits = 0;
  let traded = 0;
  for (const c of list) {
    const v = num(c.volume) ?? 0;
    const a = num(c.amount) ?? 0;
    const lo = num(c.low);
    const hi = num(c.high);
    if (v <= 0 || a <= 0 || lo === null || hi === null || lo <= 0) continue;
    traded++;
    const inside = (px: number) => px >= lo * 0.95 && px <= hi * 1.05;
    if (inside(v / a)) volumeFits++;
    if (inside(a / v)) amountFits++;
  }
  if (traded === 0) return 'volume';
  if (volumeFits >= traded * 0.8 && volumeFits >= amountFits) return 'volume';
  if (amountFits >= traded * 0.8) return 'amount';
  throw new ProviderError('GMGN kline: candle USD volume does not match its prices', GMGN_MARKET_ID, null);
}

/**
 * 15M / 30M from 5-minute candles ending at `boundary` (unix ms, the start of the in-progress candle): the last 3 / 6
 * COMPLETE candles [boundary − n × 5 min, boundary).
 *   volume = Σ USD volume of those candles (a candle GMGN does not list had no trade: 0);
 *   change = close of the last complete candle ÷ the price at the window's start − 1, where the start price is the open
 *            of the candle at the window's start, else the close of the last candle before it (no trade at the start),
 *            else the open of the window's first candle (nothing earlier within the two hours fetched).
 * Candles at or after the boundary (in progress), before the fetched span or off the 5-minute grid are ignored.
 * null = no candle at all in the span.
 */
export function windowsFromCandles(list: readonly GmgnCandle[], boundary: number): CandleWindows | null {
  const field = usdField(list);
  const candles = list
    .filter((c) => Number.isInteger(c.time) && c.time % CANDLE_MS === 0 && c.time < boundary && c.time >= boundary - KLINE_SPAN_MS)
    .map((c) => ({ time: c.time, open: num(c.open), close: num(c.close), usd: num(field === 'volume' ? c.volume : c.amount) ?? 0 }))
    .sort((a, b) => a.time - b.time);
  if (candles.length === 0) return null;
  const last = candles[candles.length - 1]!;
  const out: CandleWindows = { boundary, volume: {}, priceChange: {}, windows: {} };
  for (const [tf, n] of Object.entries(GMGN_CANDLE_WINDOWS) as [keyof typeof GMGN_CANDLE_WINDOWS, number][]) {
    const start = boundary - n * CANDLE_MS;
    const inWindow = candles.filter((c) => c.time >= start);
    const before = candles.filter((c) => c.time < start);
    const first = inWindow[0];
    const startPrice = first && first.time === start ? first.open : before.length > 0 ? before[before.length - 1]!.close : (first?.open ?? null);
    out.volume[tf] = inWindow.reduce((s, c) => s + c.usd, 0);
    out.priceChange[tf] = pctChange(startPrice, last.close);
    out.windows[tf] = { start: start / 1000, end: boundary / 1000, buckets: n, partial: false } satisfies WindowBounds;
  }
  return out;
}

export interface GmgnMarketOptions {
  http: HttpClient;
  /** null = not configured: every call fails (GMGN selected without a key is unavailable — never another provider instead). */
  apiKey: string | null;
  /** Called before every request with its rate-limit weight (the scheduler's limiter). */
  acquire: (weight: number) => Promise<void>;
  now?: () => number;
  /** Request id per call (GMGN's client_id); tests pin it. */
  clientId?: () => string;
}

export function createGmgnMarketProvider(opts: GmgnMarketOptions): TokenMarketProvider & CandleWindowProvider {
  const now = opts.now ?? Date.now;
  const clientId = opts.clientId ?? (() => crypto.randomUUID());
  async function call(path: string, query: Record<string, string | number>, weight: number): Promise<unknown> {
    if (!opts.apiKey) throw new ProviderError('GMGN not configured (GMGN_API_KEY missing)', GMGN_MARKET_ID, null);
    await opts.acquire(weight);
    const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(query).map(([k, v]) => [k, String(v)])), timestamp: String(Math.floor(now() / 1000)), client_id: clientId() });
    // One attempt per request: every request passes the limiter, and a 429 is never retried into a longer ban.
    const json = await opts.http.getJson(`${GMGN_BASE}${path}?${q.toString()}`, { provider: GMGN_MARKET_ID, headers: { 'X-APIKEY': opts.apiKey }, retries: 0, maxRetryWaitMs: 0, timeoutMs: 10_000, allowNotFound: true });
    if (json === null) return null;
    const env = envelopeSchema.safeParse(json);
    if (!env.success) throw new ProviderError('GMGN: unexpected response shape', GMGN_MARKET_ID, null);
    if (env.data.code !== 0) {
      const why = `${env.data.error ?? ''} ${env.data.message ?? ''}`.trim();
      if (NOT_FOUND.test(why)) return null;
      throw new ProviderError(`GMGN error ${env.data.code}${why ? ` (${why.slice(0, 80)})` : ''}`, GMGN_MARKET_ID, null);
    }
    return env.data.data ?? null;
  }
  return {
    id: GMGN_MARKET_ID,
    label: 'GMGN OpenAPI',
    batchSize: 1,
    async getTokenStats(mints) {
      const valid = [...new Set(mints.filter(isSolanaAddress))];
      const out: TokenMarketStats[] = [];
      for (const mint of valid) {
        const data = await call('/v1/token/info', { chain: 'sol', address: mint }, GMGN_WEIGHT.info);
        const s = data === null ? null : normalizeGmgnInfo(data, now());
        // Attributed by the exact mint GMGN returns, never by position.
        if (s && s.mint === mint) out.push(s);
      }
      return out;
    },
    async candleWindows(mint, boundary) {
      if (!isSolanaAddress(mint)) return null;
      const data = await call('/v1/market/token_kline', { chain: 'sol', address: mint, resolution: '5m', from: boundary - KLINE_SPAN_MS, to: boundary }, GMGN_WEIGHT.kline);
      const parsed = klineSchema.safeParse(data);
      if (data === null || !parsed.success) return null;
      return windowsFromCandles(parsed.data.list ?? [], boundary);
    },
  };
}
