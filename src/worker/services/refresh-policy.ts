/**
 * How often the background job persists each pool's market state to D1. These
 * values drive discovery, liveness ("is this pool alive?") and summaries only;
 * displayed values come from the live service (≤ 60 s), so this can be slow.
 */
import type { PoolMarketData } from '../providers/market/types';

export const REFRESH_INTERVALS = {
  hot: 5 * 60_000, // ≥ $1k/24h or created in the last 48h
  warm: 15 * 60_000, // any volume in 24h
  cold: 60 * 60_000, // no volume
  missing: 60 * 60_000, // provider did not return the pool
} as const;

export function refreshTier(market: Pick<PoolMarketData, 'volume'> | null, poolCreatedAt: number | null, now: number): keyof typeof REFRESH_INTERVALS {
  const v24 = market?.volume['24h'] ?? 0;
  if (v24 >= 1_000 || (poolCreatedAt !== null && now - poolCreatedAt < 48 * 3_600_000)) return 'hot';
  if (v24 > 0) return 'warm';
  return 'cold';
}

export function nextRefreshAt(market: Pick<PoolMarketData, 'volume'> | null, poolCreatedAt: number | null, now: number): number {
  return now + REFRESH_INTERVALS[refreshTier(market, poolCreatedAt, now)] - 5_000;
}
