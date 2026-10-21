/**
 * Quote → USD conversion at the time of each swap. USDC is taken at $1. WSOL
 * uses the SOL/USD sample (Jupiter, refreshed every ~20 s) nearest to the
 * swap's time — never one final price applied to hours of accumulated SOL.
 */
export const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const MAX_PRICE_DISTANCE_MS = 120_000;
/** Samples are ~20 s apart; across a longer outage the swap is not valued. */
const MAX_INTERPOLATION_SPAN_MS = 3 * 60_000;
const KEEP_MS = 6 * 3_600_000 + 10 * 60_000;

export class QuotePrices {
  /** [timeMs, solUsd], ascending. */
  private samples: [number, number][] = [];

  addSol(tMs: number, usd: number) {
    if (!(usd > 0) || !Number.isFinite(usd)) return;
    const last = this.samples[this.samples.length - 1];
    if (last && tMs <= last[0]) return;
    this.samples.push([tMs, usd]);
    const cutoff = tMs - KEEP_MS;
    while (this.samples.length > 0 && this.samples[0]![0] < cutoff) this.samples.shift();
  }

  /** SOL/USD at `tMs`: interpolated between neighbours ≤ 3 min apart, or the nearest sample within 2 minutes. */
  solAt(tMs: number): number | null {
    const s = this.samples;
    if (s.length === 0) return null;
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid]![0] < tMs) lo = mid + 1;
      else hi = mid;
    }
    const after = s[lo]!;
    const before = lo > 0 ? s[lo - 1]! : null;
    if (before && after[0] >= tMs && after[0] - before[0] <= MAX_INTERPOLATION_SPAN_MS) {
      const w = (tMs - before[0]) / (after[0] - before[0] || 1);
      return before[1] + (after[1] - before[1]) * w;
    }
    const nearest = before && Math.abs(before[0] - tMs) < Math.abs(after[0] - tMs) ? before : after;
    return Math.abs(nearest[0] - tMs) <= MAX_PRICE_DISTANCE_MS ? nearest[1] : null;
  }

  latestAt(): number | null {
    return this.samples.length > 0 ? this.samples[this.samples.length - 1]![0] : null;
  }

  /** USD value of a raw quote amount at `tMs`, or null when no fresh SOL price covers that time. */
  usd(quote: 'USDC' | 'SOL', raw: number, decimals: number, tMs: number): number | null {
    const units = raw / 10 ** decimals;
    if (quote === 'USDC') return units;
    const p = this.solAt(tMs);
    return p === null ? null : units * p;
  }

  /** Minute samples for persistence. */
  serialize(): [number, number][] {
    const out: [number, number][] = [];
    let lastMinute = -1;
    for (const [t, p] of this.samples) {
      const m = Math.floor(t / 60_000);
      if (m !== lastMinute) {
        out.push([t, p]);
        lastMinute = m;
      }
    }
    return out;
  }

  restore(samples: [number, number][]) {
    for (const [t, p] of samples) this.addSol(t, p);
  }
}
