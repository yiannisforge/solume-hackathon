/**
 * Market tick (every minute) — background collection only:
 *   1. Jupiter token-level refresh into D1 (ranking, sparklines, quiet assets).
 *   2. Background pool state from the free DEX-native sources (discovery
 *      liveness, which pools are alive); slow cadence.
 *   3. Summaries (pool counts, DEX lists, sparklines) and enrichment of new pools.
 *
 * Nothing written here is shown as a current market value: what the user sees
 * comes from the live service (src/worker/live), refreshed within 60 s.
 */
import { admittedAssetsByMints } from '../db/assets';
import { enrichPools } from '../services/enrichment';
import { refreshFreePools } from '../services/free-pools';
import { recomputeSummaries } from '../services/summaries';
import { refreshTokenMarkets } from '../services/token-markets';
import type { JobContext } from './context';

/** Jupiter calls per tick: ~4 for active assets plus a rotating slice of quiet ones. */
const JUPITER_CALLS_PER_TICK = 8;

export async function runMarketTick(ctx: JobContext): Promise<Record<string, unknown>> {
  const result: Record<string, unknown> = {};
  const touched = new Set<string>();

  // 1. Headline token-level data (Jupiter) for ranking and history.
  const headline = await refreshTokenMarkets(ctx, ctx.tokenMarket(JUPITER_CALLS_PER_TICK), JUPITER_CALLS_PER_TICK);
  result['headline'] = headline;
  result['providerHealth'] = headline.stopped === 'error' || (headline.stopped === 'rate_limited' && headline.calls === 0) ? 'failing' : 'ok';

  // 2. Background pool state on DEXes with free APIs.
  const free = await refreshFreePools(ctx);
  free.touched.forEach((m) => touched.add(m));
  result['freePools'] = { refreshed: free.refreshed, missing: free.missing, errors: free.errors };

  // 3. Summaries for assets whose pools changed, plus any asset with eligible
  //    pools but no summary yet (self-healing after migrations).
  const { results: missing } = await ctx.db
    .prepare(
      `SELECT DISTINCT p.rwa_mint AS mint FROM pools p LEFT JOIN asset_market_summary s ON s.mint = p.rwa_mint
       WHERE p.eligible = 1 AND (s.mint IS NULL OR s.pool_count = 0) LIMIT 200`,
    )
    .all<{ mint: string }>();
  missing.forEach((m) => touched.add(m.mint));
  if (touched.size > 0) {
    const admitted = await admittedAssetsByMints(ctx.db, [...touched]);
    result['summaries'] = await recomputeSummaries(ctx, admitted.keys());
  }
  result['enrichment'] = await enrichPools(ctx, { limit: 10, includeRefresh: false });
  return result;
}
