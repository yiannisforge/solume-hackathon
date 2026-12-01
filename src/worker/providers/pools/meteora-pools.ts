/**
 * Meteora pools from Meteora's official Data APIs (free, keyless, 30 req/s):
 *
 *   DLMM     https://dlmm.datapi.meteora.ag
 *   DAMM v2  https://damm-v2.datapi.meteora.ag
 *   DLMM Pro https://dlmm-pro.datapi.meteora.ag
 *
 * All three expose the same listing and history shape:
 *   GET /pools?query=<mint>&page_size=100        all pools containing a mint
 *   GET /pools?filter_by=token_x=[m1,m2,…]       all pools whose X (or Y) token is one of many mints — measured
 *                                                2026-10-26: comma-separated lists work, the documented "|" does not;
 *                                                page_size up to 1000, paginated (`pages`)
 *   GET /pools/{address}                         one pool
 *   GET /pools/{address}/ohlcv?timeframe=5m...   5-minute candles
 *
 *   GET /pools/{address}/volume/history?timeframe=5m&start_time&end_time
 *                                                per-bucket volume, LP fees and protocol fees
 *
 * Meteora's own windows are 30m/1h/2h/4h/12h/24h for volume and fees, so 1h and
 * 24h are native rolling figures (its rolling 30m is deliberately not used). 5m,
 * 15m, 30m and 6h come from the pool's 5-minute history buckets, which carry the
 * fees actually collected in each bucket (LP `fees`, `protocol_fees` separately):
 * 5m / 15m / 30m = the last 1 / 3 / 6 complete buckets, 6h = the 72 complete
 * buckets before them plus the in-progress one — volume and fees over the same
 * interval, with explicit start/end. Nothing is estimated from a fee rate for a
 * dynamic-fee pool (every DLMM pool); a fixed-fee DAMM v2 pool with a volume but
 * no reported fee for a window shows volume × rate (labelled ≈) on the row, and
 * the LP Score uses that estimate × the pool's observed LP share.
 *
 * Boundary semantics (measured 2026-10-22): both `start_time` and `end_time`
 * snap down to a bucket boundary. Buckets are whole: a mid-bucket start returns
 * the entire first bucket, so a window can never begin mid-bucket. The bucket at
 * the snapped `end_time` counts trades only up to that instant, so with
 * end_time = E (the start of the in-progress bucket) the bucket at E reads 0,
 * while with end_time = E + 300 the bucket at E carries the in-progress bucket's
 * cumulative volume and fees, updated within seconds (it moved in step with the
 * pool endpoint's rolling 30m figure at every 10-second poll). The sum of the 12
 * complete 5-minute buckets of an hour equals that hour's 1h bucket exactly.
 *
 * Consequences: 6h = the 72 complete buckets before E plus the in-progress one —
 * a window [E − 6 h, fetch time] that contains the last six hours and is current
 * to the fetch. 5m cannot be rolling (the oldest bucket cannot be trimmed), so it
 * is the last COMPLETE 5-minute interval [E − 5 min, E), which ended 0–5 minutes
 * before the fetch; it is labelled as such everywhere.
 *
 * DLMM Pro (ticks, not bins; every pool also takes limit orders) reports fees in two ways (its OpenAPI description,
 * confirmed on live pools 2026-12-01: a window whose only fees came from limit orders has fees = limit_order_fees on
 * the pool endpoint while its history buckets read fees 0): the pool endpoint's rolling `fees` are "LP and limit-order
 * maker fees … (protocol share excluded)" with `limit_order_fees` "already included", whereas a history bucket's `fees`
 * are the LP fees alone, its `limit_order_fees` beside them. Solume's fee figures are LP fees, so the rolling 1h / 24h
 * figures of a Pro pool are fees − limit_order_fees and the bucket figures are taken as they are: all six timeframes
 * carry the same thing, and neither the protocol share nor limit-order maker fees are ever counted.
 */
import { z } from 'zod';
import { BUCKET_WINDOWS, type Timeframe } from '../../../shared/domain';
import { eligibleQuote } from '../../../shared/eligibility';
import type { FeeValue } from '../../../shared/pools';
import type { HttpClient } from '../../lib/http';
import { mapWithConcurrency, num } from '../../lib/util';
import type { PoolEnrichment } from '../dex/types';
import type { NormalizedPool, WindowBounds } from '../market/types';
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
  /** DLMM Pro only: limit-order maker fees per window, already included in `fees`. */
  limit_order_fees: z.record(z.string(), z.number().nullish()).nullish(),
  pool_config: z
    .object({
      bin_step: z.number().nullish(),
      // One flavour's label fields stay lenient (they are checked where they are used): the three APIs share this
      // schema, and an unexpected value here must not make a pool unreadable.
      tick_spacing: z.number().nullish(),
      base_fee_mode: z.number().nullish(),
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
const listSchema = z.object({ data: z.array(z.unknown()), pages: z.number().nullish(), total: z.number().nullish() });
const historySchema = z.object({
  data: z.array(z.object({ timestamp: z.number(), volume: z.number().nullish(), fees: z.number().nullish(), protocol_fees: z.number().nullish() })),
});

export type MeteoraPool = z.infer<typeof poolSchema>;

interface Flavor {
  id: string;
  label: string;
  base: string;
  /** Solume dex id ("meteora" = DLMM, matching the id used since V1). */
  dexId: string;
  poolType: 'DLMM' | 'DAMM v2' | 'DLMM Pro';
  /** Batched listing calls: per-call timeout and in-request retries (default 15 s, 2 retries). */
  list?: { timeoutMs: number; retries: number };
}

export const DLMM: Flavor = { id: 'pools:meteora', label: 'Meteora DLMM Data API (pools)', base: 'https://dlmm.datapi.meteora.ag', dexId: 'meteora', poolType: 'DLMM' };
export const DAMM_V2: Flavor = {
  id: 'pools:meteora-damm-v2',
  label: 'Meteora DAMM v2 Data API (pools)',
  base: 'https://damm-v2.datapi.meteora.ag',
  dexId: 'meteora-damm-v2',
  poolType: 'DAMM v2',
};
export const DLMM_PRO: Flavor = {
  id: 'pools:meteora-dlmm-pro',
  label: 'Meteora DLMM Pro Data API (pools)',
  base: 'https://dlmm-pro.datapi.meteora.ag',
  dexId: 'meteora-dlmm-pro',
  poolType: 'DLMM Pro',
  // One short attempt per listing call. The live pool pass publishes every Meteora pool together when its slowest
  // source has answered, and the discovery sweep lists each batch on every source in turn: with the default 3 × 15 s a
  // slow Pro API would hold both for the few pools it serves. A failed batch keeps its last snapshots (live pass, asked
  // again 30 s later) or is retried at the end of the run (sweep).
  list: { timeoutMs: 6_000, retries: 0 },
};
export const METEORA_POOLS_ID = DLMM.id;

/**
 * A rolling window's LP fees as the pool endpoint reports them: `fees` (the protocol share is reported separately
 * and excluded) — for DLMM Pro less the limit-order maker fees it includes (never below 0).
 */
function rollingLpFees(p: MeteoraPool, window: '1h' | '24h', flavor: Flavor): number | null {
  const fees = num(p.fees?.[window]);
  if (fees === null || flavor.poolType !== 'DLMM Pro') return fees;
  return Math.max(0, fees - (num(p.limit_order_fees?.[window]) ?? 0));
}

/**
 * LP fees per window: Meteora's rolling 1h / 24h `fees` (LP share; `protocol_fees`
 * are reported separately and excluded, and so are DLMM Pro's limit-order maker fees), the 5m / 15m / 30m / 6h fees
 * collected in the history buckets, and 0 wherever the pool had no volume.
 */
export function meteoraFees(p: MeteoraPool, volume: Record<Timeframe, number | null>, windows?: MeteoraWindows | null, flavor: Flavor = DLMM): Partial<Record<Timeframe, FeeValue>> | null {
  const out: Partial<Record<Timeframe, FeeValue>> = {};
  const h1 = rollingLpFees(p, '1h', flavor);
  const d1 = rollingLpFees(p, '24h', flavor);
  if (h1 !== null) out['1h'] = { usd: h1, estimated: false };
  if (d1 !== null) out['24h'] = { usd: d1, estimated: false };
  if (windows?.m5 && windows.m5.fees !== null) out['5m'] = { usd: windows.m5.fees, estimated: false };
  if (windows?.m15 && windows.m15.fees !== null) out['15m'] = { usd: windows.m15.fees, estimated: false };
  if (windows?.m30 && windows.m30.fees !== null) out['30m'] = { usd: windows.m30.fees, estimated: false };
  if (windows?.h6 && windows.h6.fees !== null) out['6h'] = { usd: windows.h6.fees, estimated: false };
  for (const tf of ['5m', '15m', '30m', '6h'] as const) if (!out[tf] && volume[tf] === 0) out[tf] = { usd: 0, estimated: false };
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Share of trading fees kept by LPs, as observed on this pool: the Data API reports `fees` (LP) and
 * `protocol_fees` separately (verified: fee_tvl_ratio = fees / tvl; protocol / (fees + protocol) ≈ 10 %).
 * The configured protocol_fee_pct does not reliably match the observed split, so it is not used.
 */
function observedLpShare(p: MeteoraPool, flavor: Flavor = DLMM): number | null {
  const lp = rollingLpFees(p, '24h', flavor);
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
  if (flavor.poolType === 'DLMM Pro') {
    // Pro is a tick-based concentrated-liquidity pool, not DLMM bins: tick spacing (1–256), never a bin step. Its LP
    // fees are reported (see meteoraFees), so a missing figure is never estimated from a rate: the fee model is
    // 'dynamic' (a volatility fee on top of the base fee, or a base-fee schedule) or left unknown — never 'fixed'.
    const variable = c.dynamic_fee_initialized !== false || c.base_fee_mode !== 0;
    const tickSpacing = num(c.tick_spacing);
    return {
      source: flavor.id,
      status: 'ok',
      poolType: 'DLMM Pro',
      binStep: null,
      feeInfo: {
        tickSpacing: tickSpacing !== null && Number.isInteger(tickSpacing) && tickSpacing > 0 ? tickSpacing : null,
        feeRatePct: base,
        feeModel: variable ? 'dynamic' : null,
        variableFee: variable ? 'dynamic' : null,
        baseFeePct: base,
        protocolFeePct: num(c.protocol_fee_pct),
      },
      metadata: { name: p.name ?? null, dynamicFeePct: num(p.dynamic_fee_pct), lpFeeShare: observedLpShare(p, flavor) },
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

export function normalizeMeteoraPool(p: MeteoraPool, capturedAt: number, windows?: MeteoraWindows | null, flavor: Flavor = DLMM): NormalizedPool {
  // 15M / 30M: complete history buckets only (Meteora's own rolling 30m listing figure is not used, so 5M / 15M / 30M
  // share one construction).
  const volume: Record<Timeframe, number | null> = {
    '5m': windows?.m5?.volume ?? null,
    '15m': windows?.m15?.volume ?? null,
    '30m': windows?.m30?.volume ?? null,
    '1h': num(p.volume?.['1h']),
    '6h': windows?.h6?.volume ?? null,
    '24h': num(p.volume?.['24h']),
  };
  // No volume over a longer window means none in the shorter ones (15M / 30M end at most 5 min before now: inside 1H).
  if (volume['24h'] === 0) {
    volume['5m'] = 0;
    volume['15m'] = 0;
    volume['30m'] = 0;
    volume['1h'] = 0;
    volume['6h'] = 0;
  } else if (volume['1h'] === 0) {
    volume['5m'] = 0;
    volume['15m'] = 0;
    volume['30m'] = 0;
  }
  const bounds: Partial<Record<Timeframe, WindowBounds>> = {};
  if (windows?.m5) bounds['5m'] = { start: windows.m5.start, end: windows.m5.end, buckets: 1, partial: false };
  if (windows?.m15) bounds['15m'] = { start: windows.m15.start, end: windows.m15.end, buckets: BUCKET_WINDOWS['15m'], partial: false };
  if (windows?.m30) bounds['30m'] = { start: windows.m30.start, end: windows.m30.end, buckets: BUCKET_WINDOWS['30m'], partial: false };
  if (windows?.h6) bounds['6h'] = { start: windows.h6.start, end: windows.h6.end, buckets: windows.h6.buckets, partial: true };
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
      priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
      liquidityUsd: num(p.tvl),
      fdvUsd: null,
      transactions: null,
      fees: meteoraFees(p, volume, windows, flavor),
      windows: Object.keys(bounds).length > 0 ? bounds : null,
    },
    source: flavor.id,
    enrichment: meteoraEnrichment(p, flavor),
  };
}

// ---- 5m / 6h from the pool's 5-minute history (volume + collected fees, same interval) ----

export const BUCKET_S = 300;
/** A rolling 6 h window is 72 consecutive complete 5-minute buckets. */
export const H6_BUCKETS = 72;

export interface HistoryBucket {
  timestamp: number;
  volume?: number | null;
  fees?: number | null;
  protocol_fees?: number | null;
}

export interface MeteoraWindows {
  /** The last COMPLETE 5-minute bucket [end − 5 min, end): it ended 0–5 min before the fetch. fees = LP fees collected in it (null if the API omitted them). */
  m5: { volume: number; fees: number | null; start: number; end: number } | null;
  /** The last 3 / 6 COMPLETE 5-minute buckets [end − 15 / 30 min, end) — the same construction as m5 (never rolling). */
  m15: { volume: number; fees: number | null; start: number; end: number } | null;
  m30: { volume: number; fees: number | null; start: number; end: number } | null;
  /**
   * [start, end] = [E − 6 h, fetch time]: Σ volume and Σ LP fees of the 72 complete buckets before E plus the
   * in-progress bucket at E (current to the fetch). `buckets` = complete buckets found (missing ones of a dense series count as 0).
   */
  h6: { volume: number; fees: number | null; start: number; end: number; buckets: number } | null;
  /**
   * Trading consistency over the last n complete buckets before `end` (n = 3, 6, 12, 72): how many have history
   * (`known`; Meteora serves a dense series with explicit zeros, so a missing bucket is unknown) and how many of
   * those traded (volume > 0). Not a scoring input.
   */
  activity?: BucketActivity | null;
}

export interface BucketActivity {
  /** The bucket boundary the counts end at (unix s). */
  end: number;
  counts: Record<number, { known: number; active: number }>;
}

/** Bucket counts the activity line uses (see ACTIVITY_INTERVALS in shared/lp-score.ts). */
export const ACTIVITY_SPANS = [3, 6, 12, 72] as const;

/**
 * The interval to ask for. `boundary` (E) is the start of the current, in-progress
 * 5-minute bucket; `start` is 6 h before it; `requestEnd` = E + 5 min makes the API
 * include the in-progress bucket's cumulative figures (with end_time = E it reads 0).
 */
export function historyRange(nowMs: number): { start: number; boundary: number; requestEnd: number } {
  const boundary = Math.floor(nowMs / 1000 / BUCKET_S) * BUCKET_S;
  return { start: boundary - H6_BUCKETS * BUCKET_S, boundary, requestEnd: boundary + BUCKET_S };
}

/**
 * 5m / 15m / 30m / 6h windows from history buckets. 5m = the last complete bucket [E − 5 min, E); 15m and 30m = the
 * last 3 and 6 complete buckets [E − 15 / 30 min, E), summed like 6h (a missing bucket of the dense series counts as 0).
 * 6h = the 72 complete buckets in [E − 6 h, E) plus the in-progress bucket at E, i.e.
 * [E − 6 h, now]. Anything outside the interval or off the 5-minute grid is ignored.
 * The newest complete bucket must be present (the API serves a dense series): when it
 * is not, the history is lagging and no window is produced rather than a short one.
 * An absent in-progress bucket counts as 0 (nothing traded yet in it).
 */
export function windowsFromHistory(buckets: readonly HistoryBucket[], nowMs: number): MeteoraWindows {
  const { start, boundary } = historyRange(nowMs);
  const byTs = new Map<number, HistoryBucket>();
  let partial: HistoryBucket | null = null;
  for (const b of buckets) {
    if (!Number.isInteger(b.timestamp) || b.timestamp % BUCKET_S !== 0 || b.timestamp < start || b.timestamp > boundary) continue;
    if (b.timestamp === boundary) partial = b;
    else byTs.set(b.timestamp, b);
  }
  const last = byTs.get(boundary - BUCKET_S);
  if (!last) return { m5: null, m15: null, m30: null, h6: null };
  const vol = (b: HistoryBucket) => num(b.volume) ?? 0;
  // The last n complete buckets [E − n × 5 min, E): Σ volume, Σ LP fees (null when any bucket's fees are missing).
  const complete = (n: number) => {
    let v = 0;
    let f: number | null = 0;
    for (let i = 1; i <= n; i++) {
      const b = byTs.get(boundary - i * BUCKET_S);
      if (!b) continue;
      v += vol(b);
      const bf = num(b.fees);
      if (bf === null) f = null;
      else if (f !== null) f += bf;
    }
    return { volume: v, fees: f, start: boundary - n * BUCKET_S, end: boundary };
  };
  let volume = 0;
  let fees: number | null = 0;
  const add = (b: HistoryBucket) => {
    volume += vol(b);
    const f = num(b.fees);
    if (f === null) fees = null;
    else if (fees !== null) fees += f;
  };
  for (const b of byTs.values()) add(b);
  if (partial) add(partial);
  const counts: BucketActivity['counts'] = {};
  for (const n of ACTIVITY_SPANS) {
    let known = 0;
    let active = 0;
    for (let i = 1; i <= n; i++) {
      const b = byTs.get(boundary - i * BUCKET_S);
      if (!b) continue; // no history for this interval: unknown, not idle
      known++;
      if (vol(b) > 0) active++;
    }
    counts[n] = { known, active };
  }
  return {
    m5: { volume: vol(last), fees: num(last.fees), start: boundary - BUCKET_S, end: boundary },
    m15: complete(BUCKET_WINDOWS['15m']),
    m30: complete(BUCKET_WINDOWS['30m']),
    h6: { volume, fees, start, end: Math.floor(nowMs / 1000), buckets: byTs.size },
    activity: { end: boundary, counts },
  };
}

/** 5m / 15m / 30m / 6h volume + fees for one pool from Meteora's 5-minute history (no windows if unavailable). */
export async function fetchHistoryWindows(http: HttpClient, flavor: Flavor, address: string, now: number): Promise<MeteoraWindows> {
  const { start, requestEnd } = historyRange(now);
  const json = await http.getJson(`${flavor.base}/pools/${address}/volume/history?timeframe=5m&start_time=${start}&end_time=${requestEnd}`, {
    provider: flavor.id,
    timeoutMs: 8_000,
    retries: 0,
    allowNotFound: true,
  });
  const parsed = historySchema.safeParse(json);
  if (!parsed.success) return { m5: null, m15: null, m30: null, h6: null };
  return windowsFromHistory(parsed.data.data, now);
}

/** Put history windows (volume, fees, bounds) on a pool normalised without them. */
export function applyMeteoraWindows(p: NormalizedPool, w: MeteoraWindows): void {
  const m = p.market;
  if (!m) return;
  if (w.m5) {
    if (m.volume['24h'] !== 0 && m.volume['1h'] !== 0) m.volume['5m'] = w.m5.volume;
    if (w.m5.fees !== null) m.fees = { ...(m.fees ?? {}), '5m': { usd: m.volume['5m'] === 0 ? 0 : w.m5.fees, estimated: false } };
    m.windows = { ...(m.windows ?? {}), '5m': { start: w.m5.start, end: w.m5.end, buckets: 1, partial: false } };
  }
  for (const [tf, x] of [['15m', w.m15], ['30m', w.m30]] as const) {
    if (!x) continue;
    if (m.volume['24h'] !== 0 && m.volume['1h'] !== 0) m.volume[tf] = x.volume;
    if (x.fees !== null) m.fees = { ...(m.fees ?? {}), [tf]: { usd: m.volume[tf] === 0 ? 0 : x.fees, estimated: false } };
    m.windows = { ...(m.windows ?? {}), [tf]: { start: x.start, end: x.end, buckets: BUCKET_WINDOWS[tf], partial: false } };
  }
  if (w.activity) m.activity = w.activity;
  if (w.h6) {
    if (m.volume['24h'] !== 0) m.volume['6h'] = w.h6.volume;
    if (w.h6.fees !== null) m.fees = { ...(m.fees ?? {}), '6h': { usd: m.volume['6h'] === 0 ? 0 : w.h6.fees, estimated: false } };
    m.windows = { ...(m.windows ?? {}), '6h': { start: w.h6.start, end: w.h6.end, buckets: w.h6.buckets, partial: true } };
  }
}

/** One pool by address (null = Meteora no longer lists it). */
export async function fetchMeteoraPool(http: HttpClient, flavor: Flavor, address: string, capturedAt: number): Promise<NormalizedPool | null> {
  const json = await http.getJson(`${flavor.base}/pools/${address}`, { provider: flavor.id, allowNotFound: true, timeoutMs: 8_000, retries: 0 });
  if (json === null) return null;
  const p = poolSchema.safeParse(json);
  if (!p.success) throw new Error(`${flavor.label}: unexpected pool response shape`);
  return normalizeMeteoraPool(p.data, capturedAt, undefined, flavor);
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

/** Mints per batched list call (≈ 45 chars each: the filter stays far below URL limits). */
export const MINTS_PER_LIST_CALL = 40;
const LIST_PAGE_SIZE = 1000;
const MAX_LIST_PAGES = 5;

/**
 * Every pool whose X or Y token is one of `mints` (two filtered list calls per batch, paginated), deduplicated by
 * address. Callers keep the pools pairing a mint with canonical USDC / WSOL (eligibleQuote) exactly as the per-asset
 * listing does; the union of the X and Y sides equals the per-asset `query=` results.
 */
export async function listMeteoraPoolsForMints(http: HttpClient, flavor: Flavor, mints: string[], capturedAt: number, onCall?: () => void | Promise<void>): Promise<NormalizedPool[]> {
  const out = new Map<string, NormalizedPool>();
  if (mints.length === 0) return [];
  for (const side of ['token_x', 'token_y'] as const) {
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      // Counts the call; the discovery sweep's hook also paces it (awaited only then: the live listing stays synchronous here).
      const paced = onCall?.();
      if (paced) await paced;
      const filter = encodeURIComponent(`${side}=[${mints.join(',')}]`);
      const json = await http.getJson(`${flavor.base}/pools?filter_by=${filter}&page_size=${LIST_PAGE_SIZE}&page=${page}`, { provider: flavor.id, timeoutMs: flavor.list?.timeoutMs ?? 15_000, retries: flavor.list?.retries ?? 2 });
      const parsed = listSchema.safeParse(json);
      if (!parsed.success) throw new Error(`${flavor.label}: unexpected response shape`);
      for (const raw of parsed.data.data) {
        const p = poolSchema.safeParse(raw);
        if (!p.success || p.data.is_blacklisted) continue;
        const pool = normalizeMeteoraPool(p.data, capturedAt, undefined, flavor);
        out.set(pool.address, pool);
      }
      if (parsed.data.data.length < LIST_PAGE_SIZE || (parsed.data.pages !== null && parsed.data.pages !== undefined && page >= parsed.data.pages)) break;
    }
  }
  return [...out.values()];
}

function createSource(flavor: Flavor): PoolSource {
  return {
    id: flavor.id,
    label: flavor.label,
    family: 'meteora',
    refreshPerTick: 40, // background persistence only; live values come from the live service
    refreshes: (pool) => pool.dexId === flavor.dexId,
    discoverEligiblePools: (assetMint, { http, now }) => listEligibleMeteoraPools(http, flavor, assetMint, now()),
    discoveryBatchSize: MINTS_PER_LIST_CALL,
    async discoverForMints(mints, { http, now }, onCall) {
      // The same eligibility as the per-asset listing: a pool pairing one of the mints with canonical USDC / WSOL.
      const listed = await listMeteoraPoolsForMints(http, flavor, mints, now(), onCall);
      return listed.filter((pool) => mints.some((m) => eligibleQuote({ baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: flavor.dexId }, m) !== null));
    },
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
export const meteoraProPoolSource = createSource(DLMM_PRO);
