/**
 * On-chain price samples: every token-market refresh (the only source of the token price Solume shows) leaves one
 * [time, price] sample per token in this in-memory rolling store, so the selected timeframe's high and low can be
 * read from what was actually observed. After a restart the store is seeded from the stored sparkline series
 * (fine for the last 6 h, one point per 15 minutes before that), so a long window reads as partial rather than
 * empty until the object has observed it itself.
 *
 * These are SAMPLES of the provider's price (about one a minute for listed assets), not trade-by-trade candles: an
 * extreme between two samples is not captured, and every figure says so. Nothing here is estimated or interpolated.
 */
import type { OnchainRangeView, RangeReason } from '../../shared/ranges';

/** Samples older than this are dropped (the longest timeframe plus slack). */
export const SAMPLE_RETENTION_MS = 24 * 3_600_000 + 10 * 60_000;
/** A sample stands for the time until the next one, up to this long: beyond it the window has a gap. */
export const SAMPLE_MAX_GAP_MS = 3 * 60_000;
/** Gaps this long or longer come from the coarse stored series (15-minute buckets beyond 6 h). */
const COARSE_GAP_MS = 10 * 60_000;
/** Coverage at or above this is complete; below SPARSE the figure is withheld. */
export const SAMPLE_COMPLETE_SHARE = 0.97;
export const SAMPLE_SPARSE_SHARE = 0.25;
/** The newest sample is stale when it is older than this, or than twice the sampling interval. */
const STALE_AFTER_MS = 3 * 60_000;
/** Hard bound per token (24 h at the fastest cadence is ≈ 1,600). */
const MAX_SAMPLES = 2_400;
/**
 * A sampled price change (Jupiter 15M / 30M) uses the held sample nearest to (fetch time − window) only if it lies within
 * this much of that instant (samples arrive about once a minute): otherwise there is a gap and no figure is shown.
 */
export const CHANGE_TOLERANCE_MS = 90_000;

/** A price change between two observed prices: percent, and the two sample times (unix ms) it compares. */
export interface SampledChange {
  pct: number;
  start: number;
  end: number;
}

export class PriceSampleStore {
  private readonly series = new Map<string, [number, number][]>();
  /** Nominal interval of the schedule feeding the store (listed assets), for the figure's label. */
  nominalIntervalMs = 60_000;

  /** One observed price at its fetch time. Out-of-order or invalid samples are ignored. */
  add(mint: string, t: number, price: number | null | undefined): void {
    if (price === null || price === undefined || !Number.isFinite(price) || price <= 0 || !Number.isFinite(t)) return;
    const s = this.series.get(mint) ?? [];
    const last = s[s.length - 1];
    if (last && t <= last[0]) return;
    s.push([t, price]);
    this.prune(s, t);
    this.series.set(mint, s);
  }

  /** Stored points (from the sparkline series) older than what is held, merged in ascending order. */
  seed(mint: string, points: readonly (readonly [number, number])[], now: number): number {
    const have = this.series.get(mint) ?? [];
    const first = have[0]?.[0] ?? Number.POSITIVE_INFINITY;
    const older = points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]) && p[1] > 0 && p[0] < first && now - p[0] <= SAMPLE_RETENTION_MS).sort((a, b) => a[0] - b[0]);
    if (older.length === 0) return 0;
    const merged = [...older.map(([t, p]) => [t, p] as [number, number]), ...have];
    this.prune(merged, now);
    this.series.set(mint, merged);
    return older.length;
  }

  private prune(s: [number, number][], now: number): void {
    const cutoff = now - SAMPLE_RETENTION_MS;
    let drop = 0;
    while (drop < s.length && s[drop]![0] < cutoff) drop++;
    if (s.length - drop > MAX_SAMPLES) drop = s.length - MAX_SAMPLES;
    if (drop > 0) s.splice(0, drop);
  }

  samples(mint: string): readonly (readonly [number, number])[] {
    return this.series.get(mint) ?? [];
  }

  /** Tokens with at least one sample. */
  size(): number {
    return this.series.size;
  }

  /** Samples held in all (memory diagnostics). */
  count(): number {
    let n = 0;
    for (const s of this.series.values()) n += s.length;
    return n;
  }

  /**
   * Price change over `windowMs` ending at `end` (the current snapshot's fetch time, with its price `price`): against the
   * held sample nearest to end − windowMs, which must lie within CHANGE_TOLERANCE_MS of it — never interpolated, never
   * a sample from another window. ((price / reference) − 1) × 100, with both actual sample times. Null on a gap, before
   * enough history has been observed (or seeded after a restart), or without a valid current price.
   */
  change(mint: string, end: number, price: number | null | undefined, windowMs: number, toleranceMs = CHANGE_TOLERANCE_MS): SampledChange | null {
    if (price === null || price === undefined || !Number.isFinite(price) || price <= 0 || !Number.isFinite(end)) return null;
    const s = this.series.get(mint);
    if (!s || s.length === 0) return null;
    const target = end - windowMs;
    // Binary search for the first sample at or after the target, then compare it with its predecessor.
    let lo = 0;
    let hi = s.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]![0] < target) lo = mid + 1;
      else hi = mid;
    }
    let ref: [number, number] | undefined;
    for (const c of [s[lo - 1], s[lo]]) {
      if (!c || c[0] >= end) continue;
      if (!ref || Math.abs(c[0] - target) < Math.abs(ref[0] - target)) ref = c;
    }
    if (!ref || Math.abs(ref[0] - target) > toleranceMs) return null;
    return { pct: (price / ref[1] - 1) * 100, start: ref[0], end };
  }

  /** Oldest sample held per token (diagnostics / coverage reporting). */
  oldest(mint: string): number | null {
    return this.series.get(mint)?.[0]?.[0] ?? null;
  }

  /** The highest and lowest sample in [start, end], with how completely the samples cover that window. */
  range(mint: string, start: number, end: number, now = end): OnchainRangeView {
    const s = this.series.get(mint) ?? [];
    const intervalSec = Math.round(this.nominalIntervalMs / 1000);
    const base = { source: 'samples' as const, intervalSec, window: { start, end }, high: null, low: null, highAt: null, lowAt: null, asOf: null, stale: false };
    const inWindow = s.filter((p) => p[0] >= start && p[0] <= end);
    const asOf = s[s.length - 1]?.[0] ?? null;
    const stale = asOf !== null && now - asOf > Math.max(STALE_AFTER_MS, 2 * this.nominalIntervalMs);
    if (inWindow.length < 2) return { ...base, status: 'unavailable', coverage: 0, observations: inWindow.length, asOf, stale, reason: 'too_few_samples' };
    let high = inWindow[0]!;
    let low = inWindow[0]!;
    let covered = Math.min(inWindow[0]![0] - start, SAMPLE_MAX_GAP_MS);
    let coarse = false;
    for (let i = 0; i < inWindow.length; i++) {
      const p = inWindow[i]!;
      if (p[1] > high[1]) high = p;
      if (p[1] < low[1]) low = p;
      const next = i + 1 < inWindow.length ? inWindow[i + 1]![0] : end;
      const span = next - p[0];
      covered += Math.min(span, SAMPLE_MAX_GAP_MS);
      // A long gap between two held samples is the coarse stored series; any other gap is a missed refresh.
      if (span >= COARSE_GAP_MS && i + 1 < inWindow.length) coarse = true;
    }
    const length = Math.max(1, end - start);
    const coverage = Math.min(1, covered / length);
    const observations = inWindow.length;
    let status: OnchainRangeView['status'] = coverage >= SAMPLE_COMPLETE_SHARE ? 'complete' : coverage >= SAMPLE_SPARSE_SHARE ? 'partial' : 'unavailable';
    let reason: RangeReason | null = null;
    if (status === 'unavailable') reason = 'sparse_samples';
    else if (status === 'partial') reason = coarse ? 'coarse_samples' : 'sample_gap';
    // A withheld figure carries no value (never a number presented as the window's extreme).
    if (status === 'unavailable') return { ...base, status, coverage, observations, asOf, stale, reason };
    // Coarse stored samples make a window complete in time but not in resolution: say so.
    if (status === 'complete' && coarse) {
      status = 'partial';
      reason = 'coarse_samples';
    }
    return { ...base, high: high[1], low: low[1], highAt: high[0], lowAt: low[0], status, coverage, observations, asOf, stale, reason };
  }
}
