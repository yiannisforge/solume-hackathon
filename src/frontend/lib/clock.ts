/**
 * The page's clock, corrected for the device clock's offset from Solume's server.
 *
 * Every age the page shows ("live · 14s", "last ranked 2m ago", "ended 3m 10s ago", "stale since …") compares a SERVER
 * timestamp with "now". A device clock a minute behind would make everything look fresher than it is (clamped at 0 s);
 * one a minute ahead would mark live values stale. Each API answer carries the server's time (HTTP Date + Age), so
 * the offset is measured on every response and applied once it is larger than the Date header's 1 s resolution can
 * explain. Nothing else changes: values are never re-timestamped, only compared against a better "now".
 */

/** Below this the offset is measurement noise (Date has 1 s resolution, plus network time): no correction. */
const NOISE_MS = 2_000;

let offset = 0;
let samples = 0;

/** "now" on the server's clock (the device clock when no response has been seen or the offset is negligible). */
export function clockNow(): number {
  return Date.now() + offset;
}

/** The offset currently applied (server − device, ms); for diagnostics and tests. */
export function clockOffset(): number {
  return offset;
}

/**
 * Record the server's time from one response: `serverMs` (Date header, 1 s resolution) + `ageS` (seconds the answer
 * spent in a shared cache), observed between `sentAt` and `receivedAt` on the device clock.
 */
export function noteServerTime(serverMs: number, ageS: number, sentAt: number, receivedAt: number): void {
  if (!Number.isFinite(serverMs) || serverMs <= 0) return;
  const server = serverMs + Math.max(0, ageS) * 1_000 + 500; // the Date header truncates to the second
  const measured = server - (sentAt + receivedAt) / 2;
  // Network time bounds the error; a slow answer (> 5 s round trip) says too little to correct anything.
  if (receivedAt - sentAt > 5_000) return;
  samples++;
  const next = Math.abs(measured) < NOISE_MS ? 0 : measured;
  // Smooth over answers (cache hits, jitter) but converge fast after the first ones.
  offset = samples <= 2 ? next : Math.round(offset * 0.7 + next * 0.3);
  if (Math.abs(offset) < NOISE_MS) offset = 0;
}

/** Tests only. */
export function resetClock(): void {
  offset = 0;
  samples = 0;
}
