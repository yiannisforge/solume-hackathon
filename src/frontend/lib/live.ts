/**
 * Live indicator state: each visible part of the Markets view (the table, an
 * expanded asset) reports the oldest fetch time among the current values it
 * shows, or that some required value is being refreshed. The header shows
 * "Live · 23s" only while every reported part is within 60 s.
 */
import { useSyncExternalStore } from 'react';
import { LIVE_MAX_AGE_MS } from '../../shared/domain';
import type { PoolView } from '../../shared/api-types';

export interface LivePart {
  /** Oldest fetch time of the current values shown (null = nothing live shown). */
  oldestAt: number | null;
  /** A value this part needs is not live yet (being refreshed). */
  refreshing: boolean;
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
    if (prev && prev.oldestAt === part.oldestAt && prev.refreshing === part.refreshing && (prev.window?.end ?? null) === (part.window?.end ?? null)) return;
    parts.set(key, part);
  }
  emit();
}

/** "14:30–14:35 UTC" */
export const utcRange = (startS: number, endS: number) => `${new Date(startS * 1000).toISOString().slice(11, 16)}–${new Date(endS * 1000).toISOString().slice(11, 16)} UTC`;

/** The measurement window to show beside the indicator (the first part reporting one). */
export function windowLabel(list: LivePart[]): string | null {
  const w = list.find((p) => p.window)?.window;
  return w ? `${w.label} ${utcRange(w.start, w.end)}` : null;
}

export function useLiveParts(): LivePart[] {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
  );
  return [...parts.values()];
}

export const isLiveAt = (at: number | null | undefined, now: number): boolean => at !== null && at !== undefined && now - at <= LIVE_MAX_AGE_MS;

/**
 * "Live · 23s" while every visible current value is ≤ 60 s old; "Updating…" while some
 * value on screen has no live replacement yet (still-fresh values stay visible meanwhile).
 */
export function liveLabel(list: LivePart[], now: number): { live: boolean; label: string } {
  const oldest = list.reduce<number | null>((m, p) => (p.oldestAt === null ? m : m === null ? p.oldestAt : Math.min(m, p.oldestAt)), null);
  if (oldest === null || list.some((p) => p.refreshing) || !isLiveAt(oldest, now)) return { live: false, label: 'Updating…' };
  return { live: true, label: `Live · ${Math.max(0, Math.floor((now - oldest) / 1000))}s` };
}

/** A pool's current values only while they are ≤ 60 s old; structure is kept. */
export function liveOnly(p: PoolView, now: number): PoolView {
  if (isLiveAt(p.liveAt, now)) return p;
  return {
    ...p,
    liveAt: null,
    volumes: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
    fees: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
    lp: null,
    windows: null,
    priceUsd: null,
    liquidityUsd: null,
  };
}
