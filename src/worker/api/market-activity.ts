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
  /** `visitor`: who asked (visitorKey), so that one client cannot have every asset refreshed at the opened-panel cadence. */
  marketActivity(mint: string, visitor?: string): Promise<HeldActivity>;
}

/**
 * The key a panel request is counted under: the caller's address, shortened to its network (an IPv6 /64, which is what
 * one connection is given and could otherwise rotate through freely) and hashed. Held in memory for 90 seconds by the
 * LiveMarket object, never stored and never logged. Requests without an address share one key.
 */
export function visitorKey(ip: string | null | undefined): string {
  const raw = (ip ?? '').trim().toLowerCase();
  if (raw === '') return 'unknown';
  const network = raw.includes(':') ? raw.split(':').slice(0, 4).join(':') : raw;
  let h = 0x811c9dc5;
  for (let i = 0; i < network.length; i++) h = Math.imul(h ^ network.charCodeAt(i), 0x01000193) >>> 0;
  return `v${h.toString(36)}${network.length.toString(36)}`;
}

export const ACTIVITY_OFF = (now: number): HeldActivity => ({ enabled: false, known: false, now, snapshot: null });

export function marketActivityResponse(asset: { mint: string; symbol: string }, timeframe: Timeframe, held: HeldActivity): MarketActivityResponse {
  const base = { mint: asset.mint, symbol: asset.symbol, timeframe, generatedAt: held.now, attribution: COINGECKO_ATTRIBUTION };
  if (!held.enabled) return { ...base, status: 'off', stale: false, activity: null, coverage: null };
  const s = held.snapshot;
  if (!held.known || !s) return { ...base, status: 'pending', stale: false, activity: null, coverage: null, collection: { state: 'unavailable', resumesAt: null } };
  if (s.status === 'pending') return { ...base, status: 'pending', stale: false, activity: null, coverage: null, collection: s.pending ?? { state: 'queued', resumesAt: null } };
  if (s.status === 'no_pools') return { ...base, status: 'no_pools', stale: false, activity: null, coverage: { trackedPools: 0, discoveredPools: 0, truncated: false, trackedVolume24h: null, tokenVolume24h: s.tokenVolume24h?.usd ?? null, share: null, discoveredAt: s.discoveredAt } };
  const activity = computeMarketActivity(s.pools, asset.mint, timeframe, { now: held.now, maxAgeMs: ACTIVITY_STALE_MS });
  const tracked24 = s.pools.reduce((sum, p) => sum + (p.volume['24h'] ?? 0), 0);
  const reference = s.tokenVolume24h && s.tokenVolume24h.usd > 0 ? s.tokenVolume24h.usd : null;
  return {
    ...base,
    status: s.status === 'ready' ? 'ok' : 'warming',
    ...(held.limited ? { limited: true } : {}),
    // Stale for the selected window: a pool figure older than any schedule allows, or half the window's volume from
    // figures older than the window (shared/market-activity.ts, ActivityFreshness). Partly late is `activity.freshness`.
    stale: activity.freshness?.state === 'stale',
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
