/**
 * Slot → block time. Notifications carry the slot, not the block time, and
 * arrive ~1–5 s after the block (measured p50 1.8 s, p99 4.1 s). Stamping
 * swaps with receive time would shift every window by that delay; instead a
 * linear fit time = a + b·slot over recent references (one getBlockTime call
 * per minute) gives each swap its block time, consistent with what explorers
 * and DEX aggregators use. Without references yet, receive time minus the
 * typical delay is used.
 */
const KEEP_REFS_MS = 30 * 60_000;
const TYPICAL_DELAY_MS = 1_800;
/** Nominal slot duration; only used with a single reference. */
const NOMINAL_SLOT_MS = 400;

export class SlotClock {
  /** [slot, blockTimeMs], ascending by slot. */
  private refs: [number, number][] = [];
  private fit: { a: number; b: number } | null = null;
  /** Highest slot seen in a notification (to choose the next reference). */
  latestSlot = 0;

  observe(slot: number) {
    if (slot > this.latestSlot) this.latestSlot = slot;
  }

  /** A reference from getBlockTime(slot) (seconds resolution). */
  addReference(slot: number, blockTimeSec: number, nowMs: number) {
    if (!(slot > 0) || !(blockTimeSec > 0)) return;
    this.refs = [...this.refs.filter(([s]) => s !== slot), [slot, blockTimeSec * 1000 + 500] as [number, number]].sort((x, y) => x[0] - y[0]).filter(([, t]) => nowMs - t <= KEEP_REFS_MS);
    this.fit = null;
    if (this.refs.length >= 2) {
      // Least squares over the references (1 s resolution each; many of them average it out).
      const n = this.refs.length;
      const s0 = this.refs[0]![0];
      let sx = 0;
      let sy = 0;
      let sxx = 0;
      let sxy = 0;
      for (const [s, t] of this.refs) {
        const x = s - s0;
        sx += x;
        sy += t;
        sxx += x * x;
        sxy += x * t;
      }
      const den = n * sxx - sx * sx;
      const b = den > 0 ? (n * sxy - sx * sy) / den : NOMINAL_SLOT_MS;
      // A plausible slot duration only (Solana: ~380–450 ms); otherwise keep the nominal one.
      const slope = b > 300 && b < 600 ? b : NOMINAL_SLOT_MS;
      this.fit = { a: (sy - slope * sx) / n - slope * s0, b: slope };
    }
  }

  /** Block time estimate for a transaction in `slot` received at `receivedMs` (never after receipt). */
  timeOf(slot: number | undefined, receivedMs: number): number {
    if (!slot || this.refs.length === 0) return receivedMs - TYPICAL_DELAY_MS;
    const est = this.fit ? this.fit.a + this.fit.b * slot : this.refs[0]![1] + (slot - this.refs[0]![0]) * NOMINAL_SLOT_MS;
    // Clamp to a sane band around receipt (a bad reference must not move swaps by minutes).
    return Math.min(receivedMs, Math.max(receivedMs - 30_000, est));
  }

  get references(): number {
    return this.refs.length;
  }
}
