/**
 * GET /api/assets/:mint/activity — the Market Activity view of what the LiveMarket object holds for an asset.
 * Pure: no upstream call, no D1 write. The figures describe CoinGecko-covered pools and say how complete they are.
 */
import type { MarketActivityResponse } from '../../shared/api-types';
import type { Timeframe } from '../../shared/domain';
import { computeMarketActivity } from '../../shared/market-activity';
import { ACTIVITY_TIMING, type HeldActivity } from '../live/market-activity';

/** The oldest pool snapshot a current view may hold: the slowest refresh interval plus one missed round. */
export const ACTIVITY_STALE_MS = ACTIVITY_TIMING.warmMs * 2;

export const COINGECKO_ATTRIBUTION = { label: 'Data by CoinGecko API', url: 'https://www.coingecko.com/en/api/' } as const;

/** Where the API reads Market Activity from (the LiveMarket object; tests inject one). */
export interface ActivitySource {
  marketActivity(mint: string): Promise<HeldActivity>;
}

export const ACTIVITY_OFF = (now: number): HeldActivity => ({ enabled: false, known: false, now, snapshot: null });

export function marketActivityResponse(asset: { mint: string; symbol: string }, timeframe: Timeframe, held: HeldActivity): MarketActivityResponse {
  const base = { mint: asset.mint, symbol: asset.symbol, timeframe, generatedAt: held.now, attribution: COINGECKO_ATTRIBUTION };
  if (!held.enabled) return { ...base, status: 'off', stale: false, activity: null, coverage: null };
  const s = held.snapshot;
  if (!held.known || !s) return { ...base, status: 'pending', stale: false, activity: null, coverage: null, collection: { state: 'unavailable', resumesAt: null } };
  if (s.status === 'pending') return { ...base, status: 'pending', stale: false, activity: null, coverage: null, collection: s.pending ?? { state: 'queued', resumesAt: null } };
  if (s.status === 'no_pools') return { ...base, status: 'no_pools', stale: false, activity: null, coverage: { trackedPools: 0, discoveredPools: 0, truncated: false, trackedVolume24h: null, tokenVolume24h: s.tokenVolume24h?.usd ?? null, share: null, discoveredAt: s.discoveredAt } };
  const activity = computeMarketActivity(s.pools, asset.mint, timeframe);
  const tracked24 = s.pools.reduce((sum, p) => sum + (p.volume['24h'] ?? 0), 0);
  const reference = s.tokenVolume24h && s.tokenVolume24h.usd > 0 ? s.tokenVolume24h.usd : null;
  return {
    ...base,
    status: s.status === 'ready' ? 'ok' : 'warming',
    ...(held.limited ? { limited: true } : {}),
    stale: activity.asOf !== null && held.now - activity.asOf.oldest > ACTIVITY_STALE_MS,
    activity,
    coverage: {
      trackedPools: s.pools.length,
      discoveredPools: s.discoveredPools,
      truncated: s.truncated,
      trackedVolume24h: tracked24,
      tokenVolume24h: reference,
      // Tracked 24h volume against CoinGecko's own token-level 24h volume, fetched at different moments: can read
      // slightly above 100 %. It is a completeness check, not a market figure.
      share: reference !== null ? tracked24 / reference : null,
      discoveredAt: s.discoveredAt,
    },
  };
}
