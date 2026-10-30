/**
 * Rolling short-window volume/fee store for on-chain observed pools.
 *
 * - 10-second buckets per pool for the last 6 h (typed-array ring buffers).
 * - Coverage: the time intervals during which the pool was actually observed
 *   (subscription confirmed and connection healthy, or a gap backfilled). A
 *   window is complete only if coverage spans all of it — a pool that started
 *   being observed 12 minutes ago has a complete 5m window but no 1h window yet.
 * - Windows [now − w, now) are exact bucket sums; a bucket cut by either edge
 *   is counted pro rata (the collector uses bucket-aligned ends, so none is).
 * - Persistence: one record per minute (bucket totals at 1-minute resolution)
 *   plus coverage, restored after a restart.
 */
export const BUCKET_MS = 10_000;
export const RETAIN_MS = 6 * 3_600_000 + 5 * 60_000;
const SLOTS = Math.ceil(RETAIN_MS / BUCKET_MS);

export interface WindowValue {
  volumeUsd: number;
  feesUsd: number;
  /** Some fees in the window were estimated (truncated-log fallback). */
  feesEstimated: boolean;
  trades: number;
  /** Coverage spans the whole window. */
  complete: boolean;
}

/** Minute record for persistence: pool → [volumeUsd, feesUsd, estimatedFeeTrades, trades]. */
export type MinuteRecord = Record<string, [number, number, number, number]>;

type Interval = [number, number];

class PoolSeries {
  readonly slot = new Int32Array(SLOTS).fill(-1);
  readonly vol = new Float64Array(SLOTS);
  readonly fee = new Float64Array(SLOTS);
  readonly est = new Uint16Array(SLOTS);
  readonly n = new Uint32Array(SLOTS);
  /** Closed coverage intervals (ms), merged and sorted. */
  covered: Interval[] = [];
  /** Start of the currently open observation interval, if observing. */
  openSince: number | null = null;

  private at(s: number): number {
    const i = ((s % SLOTS) + SLOTS) % SLOTS;
    if (this.slot[i] !== s) {
      this.slot[i] = s;
      this.vol[i] = 0;
      this.fee[i] = 0;
      this.est[i] = 0;
      this.n[i] = 0;
    }
    return i;
  }

  add(tMs: number, usd: number, feeUsd: number, estimated: boolean, trades = 1) {
    const i = this.at(Math.floor(tMs / BUCKET_MS));
    this.vol[i]! += usd;
    this.fee[i]! += feeUsd;
    if (estimated) this.est[i]! += 1;
    this.n[i]! += trades;
  }

  bucket(s: number) {
    const i = ((s % SLOTS) + SLOTS) % SLOTS;
    return this.slot[i] === s ? { vol: this.vol[i]!, fee: this.fee[i]!, est: this.est[i]!, n: this.n[i]! } : null;
  }
}

export class RollingVolumes {
  private readonly series = new Map<string, PoolSeries>();

  private get(pool: string): PoolSeries {
    let s = this.series.get(pool);
    if (!s) {
      s = new PoolSeries();
      this.series.set(pool, s);
    }
    return s;
  }

  pools(): string[] {
    return [...this.series.keys()];
  }

  /** Record one swap (USD values already converted at the swap's time). */
  addTrade(pool: string, tMs: number, usd: number, feeUsd: number, feeEstimated = false) {
    if (!Number.isFinite(usd) || usd < 0 || !Number.isFinite(feeUsd) || feeUsd < 0) return;
    this.get(pool).add(tMs, usd, feeUsd, feeEstimated);
  }

  /** The pool is observed from `tMs` on (subscription confirmed). */
  openCoverage(pool: string, tMs: number) {
    const s = this.get(pool);
    if (s.openSince === null) s.openSince = tMs;
  }

  /** Observation stopped at `tMs` (disconnect, unsubscribe). */
  closeCoverage(pool: string, tMs: number) {
    const s = this.series.get(pool);
    if (!s || s.openSince === null) return;
    this.addCovered(pool, s.openSince, tMs);
    s.openSince = null;
  }

  /** A gap [from, to] was recovered (backfilled) or restored from persistence. */
  addCovered(pool: string, fromMs: number, toMs: number) {
    if (!(toMs > fromMs)) return;
    const s = this.get(pool);
    const all = [...s.covered, [fromMs, toMs] as Interval].sort((a, b) => a[0] - b[0]);
    const merged: Interval[] = [];
    for (const iv of all) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1] + 1_000) last[1] = Math.max(last[1], iv[1]);
      else merged.push([iv[0], iv[1]]);
    }
    s.covered = merged;
  }

  /** Remove coverage around `tMs` (e.g. a swap that could not be priced). */
  punchHole(pool: string, fromMs: number, toMs: number) {
    const s = this.series.get(pool);
    if (!s) return;
    if (s.openSince !== null && s.openSince < toMs) {
      this.addCovered(pool, s.openSince, fromMs);
      s.openSince = toMs;
    }
    const out: Interval[] = [];
    for (const [a, b] of s.covered) {
      if (b <= fromMs || a >= toMs) out.push([a, b]);
      else {
        if (a < fromMs) out.push([a, fromMs]);
        if (b > toMs) out.push([toMs, b]);
      }
    }
    s.covered = out;
  }

  isCovered(pool: string, fromMs: number, toMs: number): boolean {
    const s = this.series.get(pool);
    if (!s) return false;
    const ivs: Interval[] = [...s.covered, ...(s.openSince !== null ? [[s.openSince, Number.POSITIVE_INFINITY] as Interval] : [])].sort((a, b) => a[0] - b[0]);
    let cursor = fromMs;
    for (const [a, b] of ivs) {
      if (a > cursor + 1_000) break;
      if (b > cursor) cursor = b;
      if (cursor >= toMs) return true;
    }
    return cursor >= toMs;
  }

  /** Milliseconds of [fromMs, toMs) that are covered (observed or backfilled), for warming progress. */
  coveredMs(pool: string, fromMs: number, toMs: number): number {
    const s = this.series.get(pool);
    if (!s || !(toMs > fromMs)) return 0;
    const ivs: Interval[] = [...s.covered, ...(s.openSince !== null ? [[s.openSince, toMs] as Interval] : [])];
    let total = 0;
    for (const [a, b] of ivs) {
      const lo = Math.max(a, fromMs);
      const hi = Math.min(b, toMs);
      if (hi > lo) total += hi - lo;
    }
    // Intervals are merged and disjoint except the open one, which may overlap a restored interval: cap at the span.
    return Math.min(total, toMs - fromMs);
  }

  /** Observed-since time of the current uninterrupted coverage ending now (null if not observing). */
  observedSince(pool: string, nowMs: number): number | null {
    const s = this.series.get(pool);
    if (!s || s.openSince === null) return null;
    let since = s.openSince;
    for (let i = s.covered.length - 1; i >= 0; i--) {
      const [a, b] = s.covered[i]!;
      if (b >= since - 1_000 && a < since) since = a;
    }
    return Math.min(since, nowMs);
  }

  window(pool: string, windowMs: number, nowMs: number): WindowValue {
    const s = this.series.get(pool);
    const empty = { volumeUsd: 0, feesUsd: 0, feesEstimated: false, trades: 0, complete: false };
    if (!s) return empty;
    const start = nowMs - windowMs;
    const first = Math.floor(start / BUCKET_MS);
    // End is exclusive: the bucket starting exactly at nowMs is not part of the window.
    const last = Math.ceil(nowMs / BUCKET_MS) - 1;
    let vol = 0;
    let fee = 0;
    let est = 0;
    let n = 0;
    for (let b = first; b <= last; b++) {
      const v = s.bucket(b);
      if (!v) continue;
      // Pro rata for a bucket cut by the window's start or end (swaps assumed uniform within 10 s).
      const lo = Math.max(start, b * BUCKET_MS);
      const hi = Math.min(nowMs, (b + 1) * BUCKET_MS);
      const f = (hi - lo) / BUCKET_MS;
      vol += v.vol * f;
      fee += v.fee * f;
      est += v.est;
      n += v.n;
    }
    return { volumeUsd: vol, feesUsd: fee, feesEstimated: est > 0, trades: n, complete: this.isCovered(pool, start, nowMs) };
  }

  /** Drop coverage older than the retention window. */
  prune(nowMs: number) {
    const cutoff = nowMs - RETAIN_MS;
    for (const s of this.series.values()) s.covered = s.covered.filter(([, b]) => b > cutoff).map(([a, b]) => [Math.max(a, cutoff), b] as Interval);
  }

  /** Totals for one minute (epoch minute) at 1-minute resolution, for persistence. */
  minuteRecord(minute: number): MinuteRecord {
    const rec: MinuteRecord = {};
    const per = 60_000 / BUCKET_MS;
    for (const [pool, s] of this.series) {
      let v = 0;
      let f = 0;
      let e = 0;
      let n = 0;
      for (let k = 0; k < per; k++) {
        const b = s.bucket(minute * per + k);
        if (!b) continue;
        v += b.vol;
        f += b.fee;
        e += b.est;
        n += b.n;
      }
      if (n > 0) rec[pool] = [round6(v), round6(f), e, n];
    }
    return rec;
  }

  /** Restore a persisted minute (spread evenly over its six 10-second buckets). */
  restoreMinute(minute: number, rec: MinuteRecord) {
    const per = 60_000 / BUCKET_MS;
    for (const [pool, [v, f, e, n]] of Object.entries(rec)) {
      const s = this.get(pool);
      for (let k = 0; k < per; k++) s.add((minute * per + k) * BUCKET_MS, v / per, f / per, false, 0);
      // Counts are kept on the first bucket so they are not multiplied.
      s.add(minute * 60_000, 0, 0, false, n);
      if (e > 0) s.add(minute * 60_000, 0, 0, true, 0);
    }
  }

  /** [epochMinute, volumeUsd, trades] per minute in [fromMinute, toMinute] (diagnostics). */
  minuteSeries(pool: string, fromMinute: number, toMinute: number): [number, number, number][] {
    const out: [number, number, number][] = [];
    for (let m = fromMinute; m <= toMinute; m++) {
      const r = this.minuteRecord(m)[pool];
      out.push([m, r ? r[0] : 0, r ? r[3] : 0]);
    }
    return out;
  }

  coverage(pool: string): Interval[] {
    const s = this.series.get(pool);
    return s ? s.covered.map(([a, b]) => [a, b]) : [];
  }

  isObserving(pool: string): boolean {
    return this.series.get(pool)?.openSince !== null && this.series.has(pool);
  }
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
