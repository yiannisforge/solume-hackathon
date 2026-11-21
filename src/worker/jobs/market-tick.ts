/**
 * Market tick (every minute) — background collection only:
 *   1. Background pool state from the free DEX-native sources (discovery
 *      liveness, which pools are alive); slow cadence.
 *   2. Summaries (pool counts, DEX lists, sparklines) and enrichment of new pools.
 *
 * Token-level data is not fetched here: the LiveMarket object's central token schedule is the only token-market fetcher
 * (one provider, one limiter) and writes its snapshots and price series to D1 itself. What the user sees comes from the
 * live service's cache (src/worker/live), kept current by those central jobs.
 */
import { admittedAssetsByMints } from '../db/assets';
import { enrichPools } from '../services/enrichment';
import { refreshFreePools } from '../services/free-pools';
import { persistLiveUniverse } from '../services/live-persist';
import { recomputeSummaries } from '../services/summaries';
import type { JobContext } from './context';

export async function runMarketTick(ctx: JobContext): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  const touched = new Set<string>();

  // 0. Structure the live service has learnt (pools it discovered, native enrichment): persisted here, once a minute,
  //    never from a visitor's request (public routes write nothing to D1).
  if (ctx.live) result['livePersist'] = await persistLiveUniverse(ctx, ctx.live);

  // 1. Background pool state on DEXes with free APIs.
  const free = await refreshFreePools(ctx);
  free.touched.forEach((m) => touched.add(m));
  result['freePools'] = { refreshed: free.refreshed, missing: free.missing, errors: free.errors };

  // 2. Summaries for assets whose pools changed, plus any asset with eligible pools whose summary was never computed
  //    (self-healing after migrations). A computed summary always carries its DEX breakdown, even when every pool is
  //    dust (pool_count 0): selecting on pool_count re-selected those assets every minute, for ever.
  const { results: missing } = await ctx.db
    .prepare(
      `SELECT DISTINCT p.rwa_mint AS mint FROM pools p LEFT JOIN asset_market_summary s ON s.mint = p.rwa_mint
       WHERE p.eligible = 1 AND (s.mint IS NULL OR s.dex_breakdown_json IS NULL) LIMIT 200`,
    )
    .all<{ mint: string }>();
  missing.forEach((m) => touched.add(m.mint));
  result['selfHeal'] = missing.length;
  if (touched.size > 0) {
    const admitted = await admittedAssetsByMints(ctx.db, [...touched]);
    result['summaries'] = await recomputeSummaries(ctx, admitted.keys());
  }
  result['enrichment'] = await enrichPools(ctx, { limit: 10, includeRefresh: false });
  return result;
}
