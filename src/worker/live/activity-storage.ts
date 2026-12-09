/**
 * Where the Market Activity collector's state lives between restarts: the LiveMarket object's own storage.
 * The assets' discovery state is one value (`:meta`), the pool snapshots are chunks (`:pools:<n>`), written together
 * in one atomic put. A restart or deploy reads them back (live/market-activity.ts, importState) instead of
 * rediscovering every asset: about 330 CoinGecko calls, which the budget cannot give late in a busy UTC day.
 */
import type { StoredActivity } from './market-activity';

export const ACTIVITY_STATE_PREFIX = 'cg:activity:v1';
/** Pool snapshots per stored value (about 0.7 kB each as JSON: far below the 2 MB a value may hold). */
export const ACTIVITY_POOLS_PER_KEY = 250;

type Meta = Omit<StoredActivity, 'pools'> & { chunks: number };

/** The part of DurableObjectStorage used here (tests pass a Map-backed one). */
export interface ActivityStorage {
  get<T>(key: string): Promise<T | undefined>;
  get<T>(keys: string[]): Promise<Map<string, T>>;
  put(entries: Record<string, unknown>): Promise<void>;
  delete(keys: string[]): Promise<number>;
}

const poolKey = (i: number): string => `${ACTIVITY_STATE_PREFIX}:pools:${i}`;

/** Store an exported state; `previousChunks` = how many pool chunks the last write left (surplus ones are removed). Returns the chunks written. */
export async function saveActivityState(storage: ActivityStorage, state: StoredActivity, previousChunks: number): Promise<number> {
  const { pools, ...rest } = state;
  const chunks = Math.ceil(pools.length / ACTIVITY_POOLS_PER_KEY);
  const entries: Record<string, unknown> = { [`${ACTIVITY_STATE_PREFIX}:meta`]: { ...rest, chunks } satisfies Meta };
  for (let i = 0; i < chunks; i++) entries[poolKey(i)] = pools.slice(i * ACTIVITY_POOLS_PER_KEY, (i + 1) * ACTIVITY_POOLS_PER_KEY);
  await storage.put(entries);
  const surplus = Array.from({ length: Math.max(0, previousChunks - chunks) }, (_, i) => poolKey(chunks + i));
  if (surplus.length > 0) await storage.delete(surplus);
  return chunks;
}

/** The stored state and its chunk count, or null when nothing (usable) is stored. */
export async function loadActivityState(storage: ActivityStorage): Promise<{ state: StoredActivity; chunks: number } | null> {
  const meta = await storage.get<Meta>(`${ACTIVITY_STATE_PREFIX}:meta`);
  if (!meta || typeof meta !== 'object' || !Number.isInteger(meta.chunks) || meta.chunks < 0 || meta.chunks > 1_000) return null;
  const keys = Array.from({ length: meta.chunks }, (_, i) => poolKey(i));
  const stored = keys.length > 0 ? await storage.get<StoredActivity['pools']>(keys) : new Map<string, StoredActivity['pools']>();
  const { chunks, ...rest } = meta;
  // In key order; a missing chunk only costs its pools (their assets then track fewer pools until rediscovered).
  return { state: { ...rest, pools: keys.flatMap((k) => stored.get(k) ?? []) }, chunks };
}
