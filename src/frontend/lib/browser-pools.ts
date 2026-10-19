/**
 * Shared browser-side pool store: on-demand GeckoTerminal pools per asset and
 * newly created eligible pools seen while Solume is open. Components subscribe
 * via useSyncExternalStore, so the table and expanded rows share one cache.
 */
import { useEffect, useSyncExternalStore } from 'react';
import type { DexVolume, PoolView } from '../../shared/api-types';
import type { Timeframe } from '../../shared/domain';
import { fetchEligiblePools, fetchNewEligiblePools, type BrowserPool } from './gecko';

const REFRESH_MS = 60_000;
const NEW_POOL_TTL_MS = 24 * 3_600_000;
const FIRST_SEEN_KEY = 'solume.firstSeen.v1';
const NEW_POOLS_KEY = 'solume.newPools.v1';

interface Entry {
  pools: BrowserPool[];
  at: number;
  error: string | null;
  pending: boolean;
}

const entries = new Map<string, Entry>();
let newPools: { assetMint: string; pool: BrowserPool; seenAt: number }[] = loadJson(NEW_POOLS_KEY, []);
let version = 0;
const listeners = new Set<() => void>();
const emit = () => {
  version++;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function saveJson(key: string, value: unknown) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // storage unavailable (private mode): the in-memory copy still works
  }
}

/** When this browser first saw each pool (for pools the server does not know). */
let firstSeen: Record<string, number> = loadJson(FIRST_SEEN_KEY, {});
function rememberFirstSeen(pools: BrowserPool[]) {
  let changed = false;
  for (const p of pools) {
    if (!firstSeen[p.address]) {
      firstSeen[p.address] = p.capturedAt ?? Date.now();
      changed = true;
    }
    p.firstSeen = firstSeen[p.address]!;
  }
  if (changed) {
    const all = Object.entries(firstSeen);
    if (all.length > 3_000) firstSeen = Object.fromEntries(all.slice(all.length - 3_000)); // keep it bounded
    saveJson(FIRST_SEEN_KEY, firstSeen);
  }
}

export function requestPools(mint: string, priority = 0): void {
  const e = entries.get(mint);
  if (e && (e.pending || Date.now() - e.at < REFRESH_MS)) return;
  entries.set(mint, { pools: e?.pools ?? [], at: e?.at ?? 0, error: null, pending: true });
  emit();
  fetchEligiblePools(mint, priority)
    .then((pools) => {
      rememberFirstSeen(pools);
      entries.set(mint, { pools, at: Date.now(), error: null, pending: false });
    })
    .catch((err: unknown) => {
      entries.set(mint, { pools: e?.pools ?? [], at: Date.now(), error: err instanceof Error ? err.message : 'request failed', pending: false });
    })
    .finally(emit);
}

/** Subscribe to browser pools for `mints`, refreshing every minute while visible. */
export function useBrowserPools(mints: readonly string[], priority = 0): ReadonlyMap<string, Entry> {
  useSyncExternalStore(subscribe, () => version);
  const key = mints.join(',');
  useEffect(() => {
    if (!key) return;
    const list = key.split(',');
    const run = () => {
      if (document.visibilityState === 'visible') list.forEach((m) => requestPools(m, priority));
    };
    run();
    const id = window.setInterval(run, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [key, priority]);
  return entries;
}

export function getBrowserEntry(mint: string): Entry | undefined {
  return entries.get(mint);
}

// ---- New-pool watcher ----------------------------------------------------------

export function newPoolsFor(mint: string): BrowserPool[] {
  const cutoff = Date.now() - NEW_POOL_TTL_MS;
  return newPools.filter((n) => n.assetMint === mint && n.seenAt >= cutoff).map((n) => n.pool);
}

export function useNewPoolsVersion(): number {
  return useSyncExternalStore(subscribe, () => version);
}

/** Poll GeckoTerminal's newest-pools feed while Solume is open (1 call/min). */
export function useNewPoolWatcher(universe: ReadonlyMap<string, string> | null): void {
  useEffect(() => {
    if (!universe || universe.size === 0) return;
    const run = () => {
      if (document.visibilityState !== 'visible') return;
      fetchNewEligiblePools(universe)
        .then((found) => {
          if (found.length === 0) return;
          const known = new Set(newPools.map((n) => n.pool.address));
          const cutoff = Date.now() - NEW_POOL_TTL_MS;
          newPools = [...newPools.filter((n) => n.seenAt >= cutoff), ...found.filter((f) => !known.has(f.pool.address)).map((f) => ({ ...f, seenAt: Date.now() }))];
          saveJson(NEW_POOLS_KEY, newPools);
          emit();
        })
        .catch(() => undefined);
    };
    run();
    const id = window.setInterval(run, REFRESH_MS);
    return () => window.clearInterval(id);
  }, [universe]);
}

// ---- Merging server and browser views -------------------------------------------

/**
 * Union by pool address. Server rows keep identity, enrichment (bin step) and
 * first-seen; fresher browser data supplies the market numbers.
 */
export function mergePools(server: readonly PoolView[], browser: readonly PoolView[]): PoolView[] {
  const byAddress = new Map<string, PoolView>();
  for (const p of server) byAddress.set(p.address, p);
  for (const b of browser) {
    const s = byAddress.get(b.address);
    if (!s) {
      byAddress.set(b.address, b);
      continue;
    }
    const browserFresher = (b.capturedAt ?? 0) > (s.capturedAt ?? 0);
    byAddress.set(b.address, {
      ...s,
      volumes: browserFresher ? b.volumes : s.volumes,
      liquidityUsd: browserFresher ? (b.liquidityUsd ?? s.liquidityUsd) : s.liquidityUsd,
      priceUsd: browserFresher ? (b.priceUsd ?? s.priceUsd) : s.priceUsd,
      capturedAt: browserFresher ? b.capturedAt : s.capturedAt,
      stale: browserFresher ? false : s.stale,
      poolCreatedAt: s.poolCreatedAt ?? b.poolCreatedAt,
      isNew: s.isNew || b.isNew,
    });
  }
  return [...byAddress.values()];
}

export function sortByVolume(pools: PoolView[], tf: Timeframe): PoolView[] {
  return [...pools].sort((a, b) => (b.volumes[tf] ?? -1) - (a.volumes[tf] ?? -1) || (b.liquidityUsd ?? 0) - (a.liquidityUsd ?? 0));
}

export function dexBreakdown(pools: readonly PoolView[], tf: Timeframe): DexVolume[] {
  const byDex = new Map<string, DexVolume>();
  for (const p of pools) {
    const d = byDex.get(p.dexId) ?? { dexId: p.dexId, dexName: p.dexName, volume: 0, poolCount: 0 };
    d.volume += p.volumes[tf] ?? 0;
    d.poolCount += 1;
    byDex.set(p.dexId, d);
  }
  return [...byDex.values()].sort((a, b) => b.volume - a.volume || b.poolCount - a.poolCount);
}
