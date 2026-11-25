import { useEffect, useState, useSyncExternalStore } from 'react';
import { LIVE_MAX_AGE_MS, POOL_STALE_MAX_MS } from '../../shared/domain';
import { clockNow } from '../lib/clock';

/** Current time (server-corrected, lib/clock.ts), re-rendering every `intervalMs` so "43s ago" labels keep counting. */
export function useNow(intervalMs = 5_000): number {
  const [now, setNow] = useState(() => clockNow());
  useEffect(() => {
    const id = window.setInterval(() => setNow(clockNow()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

// One shared 1 s clock for the many small "Updated 16s" labels (one interval, not one per label).
const listeners = new Set<() => void>();
let tick = clockNow();
let timer: number | null = null;
function subscribe(l: () => void) {
  listeners.add(l);
  if (timer === null && typeof window !== 'undefined') {
    timer = window.setInterval(() => {
      tick = clockNow();
      listeners.forEach((f) => f());
    }, 1_000);
  }
  return () => {
    listeners.delete(l);
    if (listeners.size === 0 && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
}
/** Current time from the shared 1 s clock: only the component using it re-renders each second. */
export function useSecond(): number {
  return useSyncExternalStore(
    subscribe,
    () => tick,
    () => clockNow(),
  );
}

/**
 * The card's clock: re-renders when one of these pool fetch times passes the 60 s live limit or the 15-minute stale
 * limit (or one of the extra deadlines passes — e.g. a token snapshot's scheduled freshness), so a card marks a stale
 * value, or withdraws an expired one, on time without ticking every second — and whenever new data arrives (the key
 * changes), so every "… ago" in its tooltips is measured against the time of the data shown, never a clock frozen at
 * mount. Server-corrected (lib/clock.ts).
 */
export function useLiveExpiry(times: readonly (number | null | undefined)[], deadlines: readonly (number | null | undefined)[] = []): number {
  const [now, setNow] = useState(() => clockNow());
  const key = `${times.join(',')}|${deadlines.join(',')}`;
  const [seenKey, setSeenKey] = useState(key);
  if (seenKey !== key) {
    // New data: advance the clock in the same render (the documented derived-state pattern; no extra effect pass).
    setSeenKey(key);
    setNow(clockNow());
  }
  useEffect(() => {
    const t = clockNow();
    const fetched = times.filter((x): x is number => typeof x === 'number');
    const next = [...fetched.map((x) => x + LIVE_MAX_AGE_MS + 1), ...fetched.map((x) => x + POOL_STALE_MAX_MS + 1), ...deadlines.filter((x): x is number => typeof x === 'number').map((x) => x + 1)].filter((x) => x > t);
    if (next.length === 0) return;
    const id = window.setTimeout(() => setNow(clockNow()), Math.min(...next) - t);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, now]);
  return now;
}
