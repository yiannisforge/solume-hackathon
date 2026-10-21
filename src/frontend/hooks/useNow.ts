import { useEffect, useState, useSyncExternalStore } from 'react';
import { LIVE_MAX_AGE_MS } from '../../shared/domain';

/** Current time, re-rendering every `intervalMs` so "43s ago" labels keep counting. */
export function useNow(intervalMs = 5_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs]);
  return now;
}

// One shared 1 s clock for the many small "Updated 16s" labels (one interval, not one per label).
const listeners = new Set<() => void>();
let tick = Date.now();
let timer: number | null = null;
function subscribe(l: () => void) {
  listeners.add(l);
  if (timer === null && typeof window !== 'undefined') {
    timer = window.setInterval(() => {
      tick = Date.now();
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
    () => Date.now(),
  );
}

/**
 * Re-render exactly when one of these fetch times passes the 60 s live limit (and not otherwise),
 * so a card hides an expired value on time without ticking every second.
 */
export function useLiveExpiry(times: readonly (number | null | undefined)[]): number {
  const [now, setNow] = useState(() => Date.now());
  const key = times.join(',');
  useEffect(() => {
    const t = Date.now();
    const next = times.filter((x): x is number => typeof x === 'number').map((x) => x + LIVE_MAX_AGE_MS + 1).filter((x) => x > t);
    if (next.length === 0) return;
    const id = window.setTimeout(() => setNow(Date.now()), Math.min(...next) - t);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, now]);
  return now;
}
