/** Run DEX enrichment providers over pools that need (re-)enrichment. */
import { runBatched } from '../db/events';
import { enrichmentStatement } from '../db/pools';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { errorMessage } from '../lib/log';
import { mapWithConcurrency } from '../lib/util';
import type { EnrichablePool } from '../providers/dex/types';
import type { JobContext } from '../jobs/context';

const ERROR_RETRY_MS = 30 * 60_000;

export interface EnrichmentStats {
  provider: string;
  attempted: number;
  ok: number;
  notApplicable: number;
  errors: number;
}

export async function enrichPools(ctx: JobContext, opts: { limit: number; includeRefresh: boolean }): Promise<EnrichmentStats[]> {
  const now = ctx.now();
  const out: EnrichmentStats[] = [];

  for (const provider of ctx.enrichers) {
    if (provider.candidateDexIds.length === 0) continue;
    const ph = provider.candidateDexIds.map((_, i) => `?${i + 4}`).join(',');
    const { results } = await ctx.db
      .prepare(
        `SELECT network, address, dex_id AS dexId, base_mint AS baseMint, quote_mint AS quoteMint FROM pools
         WHERE dex_id IN (${ph}) AND (
           enriched_at IS NULL
           OR (enrichment_status = 'error' AND enriched_at < ?1)
           OR (?2 = 1 AND enriched_at < ?3))
         ORDER BY enriched_at IS NOT NULL, first_seen DESC
         LIMIT ${Math.max(1, Math.min(200, Math.floor(opts.limit)))}`,
      )
      .bind(now - ERROR_RETRY_MS, opts.includeRefresh ? 1 : 0, now - provider.refreshIntervalMs, ...provider.candidateDexIds)
      .all<EnrichablePool>();

    const pools = results.filter((p) => provider.supports(p));
    if (pools.length === 0) continue;
    const stats: EnrichmentStats = { provider: provider.id, attempted: pools.length, ok: 0, notApplicable: 0, errors: 0 };
    const stmts = await mapWithConcurrency(pools, provider.concurrency, async (pool) => {
      try {
        const e = await provider.enrich(pool, { http: ctx.http, log: ctx.log });
        if (e.status === 'ok') stats.ok++;
        else stats.notApplicable++;
        return enrichmentStatement(ctx.db, pool.network, pool.address, e, now);
      } catch (err) {
        stats.errors++;
        ctx.log.warn('enrichment.failed', { provider: provider.id, pool: pool.address, error: errorMessage(err) });
        return enrichmentStatement(ctx.db, pool.network, pool.address, { source: provider.id, status: 'error', error: errorMessage(err) }, now);
      }
    });
    await runBatched(ctx.db, stmts);

    if (stats.errors > 0 && stats.ok + stats.notApplicable === 0) {
      await recordFailure(ctx.db, provider.id, 'dex_enrichment', provider.label, now, `${stats.errors} enrichment errors`);
    } else {
      await recordSuccess(ctx.db, provider.id, 'dex_enrichment', provider.label, now, { ...stats }, stats.errors > 0 ? 'degraded' : 'healthy');
    }
    ctx.log.info('enrichment.run', { ...stats });
    out.push(stats);
  }
  return out;
}
