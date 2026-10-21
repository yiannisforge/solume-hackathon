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
    if (prev && prev.oldestAt === part.oldestAt && prev.refreshing === part.refreshing) return;
    parts.set(key, part);
  }
  emit();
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

/** "Live · 23s" or "Refreshing…" for a set of parts at `now`. */
export function liveLabel(list: LivePart[], now: number): { live: boolean; label: string } {
  const oldest = list.reduce<number | null>((m, p) => (p.oldestAt === null ? m : m === null ? p.oldestAt : Math.min(m, p.oldestAt)), null);
  if (oldest === null || list.some((p) => p.refreshing) || !isLiveAt(oldest, now)) return { live: false, label: 'Refreshing…' };
  return { live: true, label: `Live · ${Math.max(0, Math.floor((now - oldest) / 1000))}s` };
}

/** A pool's current values only while they are ≤ 60 s old; structure is kept. */
export function liveOnly(p: PoolView, now: number): PoolView {
  if (isLiveAt(p.liveAt, now)) return p;
  return {
    ...p,
    liveAt: null,
    volumes: { '5m': null, '1h': null, '6h': null, '24h': null },
    fees: { '5m': null, '1h': null, '6h': null, '24h': null },
    lp1h: null,
    lp24h: null,
    priceUsd: null,
    liquidityUsd: null,
  };
}
