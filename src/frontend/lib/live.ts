/**
 * Live indicator state: each visible part of the Markets view (the table, an
 * expanded asset) reports the oldest fetch time among the pool values it
 * shows, that some required value has not been fetched yet, or that some value
 * is stale. The header shows "Live · 23s" only while every reported part is
 * within 60 s.
 */
import { useSyncExternalStore } from 'react';
import { LIVE_MAX_AGE_MS, POOL_STALE_MAX_MS } from '../../shared/domain';
import type { PoolView } from '../../shared/api-types';

export interface LivePart {
  /** Oldest fetch time of the current values shown (null = nothing live shown). */
  oldestAt: number | null;
  /** A value this part needs is not live yet (being refreshed). */
  refreshing: boolean;
  /** A value shown is the last valid snapshot of a late or failing refresh. */
  stale?: boolean;
  /** This part's last refresh FAILED (its values are the last valid answer): since when, and the next automatic attempt. */
  failing?: { since: number; retryAt: number | null } | null;
  /** The part shows no pool at all (e.g. "include assets without matching pools" with none): it carries no age. */
  empty?: boolean;
  /**
   * The measurement window of the visible timeframe when it is NOT rolling to the fetch (Meteora 5M = the last
   * complete 5-minute interval): shown beside "Live · Xs" so fetch freshness is not mistaken for window recency.
   */
  window?: { label: string; start: number; end: number } | null;
}

const parts = new Map<string, LivePart>();
let version = 0;
const listeners = new Set<() => void>();
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};

export function reportLive(key: string, part: LivePart | null): void {
  const prev = parts.get(key);
  if (part === null) {
    if (!prev) return;
    parts.delete(key);
  } else {
    if (
      prev &&
      prev.oldestAt === part.oldestAt &&
      prev.refreshing === part.refreshing &&
      (prev.stale ?? false) === (part.stale ?? false) &&
      (prev.empty ?? false) === (part.empty ?? false) &&
      (prev.failing?.since ?? null) === (part.failing?.since ?? null) &&
      (prev.failing?.retryAt ?? null) === (part.failing?.retryAt ?? null) &&
      (prev.window?.end ?? null) === (part.window?.end ?? null)
    )
      return;
    parts.set(key, part);
  }
  emit();
}

/** "14:30–14:35 UTC" */
export const utcRange = (startS: number, endS: number) => `${new Date(startS * 1000).toISOString().slice(11, 16)}–${new Date(endS * 1000).toISOString().slice(11, 16)} UTC`;

/** The measurement window beside the indicator (the first part reporting one): "5M pools measure 13:00–13:05 UTC". */
export function windowLabel(list: LivePart[]): string | null {
  const w = windowParts(list);
  return w ? `${w.what} measure ${w.when}` : null;
}

/** The same window as its two parts ("5M pools", "13:00–13:05 UTC"), for the pill's two-line phone layout. */
export function windowParts(list: LivePart[]): { what: string; when: string } | null {
  const w = list.find((p) => p.window)?.window;
  return w ? { what: w.label, when: utcRange(w.start, w.end) } : null;
}

export function useLiveParts(): LivePart[] {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
  return [...parts.values()];
}

export const isLiveAt = (at: number | null | undefined, now: number): boolean => at !== null && at !== undefined && now - at <= LIVE_MAX_AGE_MS;

/**
 * "Live · 23s" while every visible pool value is ≤ 60 s old; "Updating…" while some value on screen has not been
 * fetched yet; "Stale · 2m" while a refresh is late (the last valid values stay visible meanwhile); "Refresh failed ·
 * 40s" while a request for what is on screen keeps failing (whatever the age of the values it left). A view showing no
 * pool at all reads "Live" without an age. `failing` carries when the failures began and the next attempt.
 */
export function liveLabel(all: LivePart[], now: number): { live: boolean; label: string; failing: { since: number; retryAt: number | null } | null } {
  const failing = all.reduce<{ since: number; retryAt: number | null } | null>((m, p) => (!p.failing ? m : !m || p.failing.since < m.since ? p.failing : m), null);
  const list = all.filter((p) => !p.empty);
  const oldest = list.reduce<number | null>((m, p) => (p.oldestAt === null ? m : m === null ? p.oldestAt : Math.min(m, p.oldestAt)), null);
  const age = oldest !== null ? ageText(Math.max(0, now - oldest)) : null;
  if (failing) return { live: false, label: age ? `Refresh failed · ${age}` : 'Refresh failed', failing };
  if (list.length === 0 && all.length > 0) return { live: true, label: 'Live', failing: null };
  if (list.some((p) => p.refreshing) && oldest === null) return { live: false, label: 'Updating…', failing: null };
  if (list.some((p) => p.stale) || (oldest !== null && !isLiveAt(oldest, now))) return { live: false, label: oldest !== null && !isLiveAt(oldest, now) ? `Stale · ${age}` : 'Stale', failing: null };
  if (oldest === null || list.some((p) => p.refreshing)) return { live: false, label: 'Updating…', failing: null };
  return { live: true, label: `Live · ${Math.max(0, Math.floor((now - oldest) / 1000))}s`, failing: null };
}

const ageText = (ms: number) => (ms < 120_000 ? `${Math.floor(ms / 1000)}s` : `${Math.floor(ms / 60_000)}m`);

/**
 * A pool's values while its last snapshot is served: live ≤ 60 s, then stale (the last valid values, marked) up to
 * 15 minutes; after that only its structure is kept.
 */
export function liveOnly(p: PoolView, now: number): PoolView {
  if (p.liveAt !== null && now - p.liveAt <= POOL_STALE_MAX_MS) return isLiveAt(p.liveAt, now) ? p : { ...p, stale: true };
  return {
    ...p,
    liveAt: null,
    stale: false,
    volumes: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
    fees: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
    lp: null,
    windows: null,
    priceUsd: null,
    liquidityUsd: null,
  };
}
