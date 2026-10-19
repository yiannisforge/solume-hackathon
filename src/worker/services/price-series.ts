/**
 * Bounded price series for sparklines. Points are [unix ms, usd]. Resolution is
 * fine for the most recent 6 hours and coarse (15-minute) up to 25 hours; older
 * points are dropped, so each asset's series has a hard size bound.
 */
import { TIMEFRAMES, TIMEFRAME_MS, type Timeframe } from '../../shared/domain';
import type { SparkPoint } from '../../shared/api-types';

const FINE_WINDOW_MS = 6 * 3_600_000;
const RETENTION_MS = 25 * 3_600_000;
const COARSE_BUCKET_MS = 15 * 60_000;
const MIN_SPACING_MS = 45_000;
export const SPARKLINE_MAX_POINTS = 36;

export function prunePoints(points: readonly SparkPoint[], now: number): SparkPoint[] {
  const out: SparkPoint[] = [];
  let lastCoarseBucket = -1;
  for (const p of [...points].sort((a, b) => a[0] - b[0])) {
    const age = now - p[0];
    if (age > RETENTION_MS || age < -60_000) continue;
    if (age > FINE_WINDOW_MS) {
      const bucket = Math.floor(p[0] / COARSE_BUCKET_MS);
      if (bucket === lastCoarseBucket) {
        out[out.length - 1] = p; // keep the last point in each coarse bucket
        continue;
      }
      lastCoarseBucket = bucket;
    }
    out.push(p);
  }
  return out;
}

export function appendPoint(points: readonly SparkPoint[], ts: number, price: number, now = ts): SparkPoint[] {
  if (!Number.isFinite(price) || price <= 0) return prunePoints(points, now);
  const next = [...points];
  const last = next[next.length - 1];
  if (last && ts - last[0] < MIN_SPACING_MS) next[next.length - 1] = [ts, price];
  else next.push([ts, price]);
  return prunePoints(next, now);
}

/** Downsample the window for `tf` to at most `maxPoints` points (last value per bucket). */
export function sparklineFor(points: readonly SparkPoint[], tf: Timeframe, now: number, maxPoints = SPARKLINE_MAX_POINTS): SparkPoint[] {
  const start = now - TIMEFRAME_MS[tf];
  const inWindow = points.filter((p) => p[0] >= start && p[0] <= now + 60_000);
  if (inWindow.length <= maxPoints) return inWindow.map((p) => [p[0], round(p[1])]);
  const bucketMs = TIMEFRAME_MS[tf] / maxPoints;
  const buckets = new Map<number, SparkPoint>();
  for (const p of inWindow) buckets.set(Math.floor((p[0] - start) / bucketMs), p);
  return [...buckets.values()].sort((a, b) => a[0] - b[0]).map((p) => [p[0], round(p[1])]);
}

export function allSparklines(points: readonly SparkPoint[], now: number): Record<Timeframe, SparkPoint[]> {
  return Object.fromEntries(TIMEFRAMES.map((tf) => [tf, sparklineFor(points, tf, now)])) as Record<Timeframe, SparkPoint[]>;
}

function round(price: number): number {
  return Number(price.toPrecision(7));
}
