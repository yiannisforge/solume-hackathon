/**
 * Server-side pool coverage from free DEX-native APIs (Meteora, Raydium, Orca), which
 * work from Cloudflare Workers.
 *
 * Discovery is adaptive: assets that Jupiter shows trading are re-scanned every
 * 30 minutes, quieter ones every 6 hours, dormant ones never (until they trade).
 * Refresh follows each pool's own refresh tier (busy pools every minute).
 */
import { runBatched, withD1Retry } from '../db/events';
import { marketStateStatement, refreshScheduleStatement, sourceEnrichmentStatement } from '../db/pools';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { errorMessage } from '../lib/log';
import type { NormalizedPool } from '../providers/market/types';
import type { KnownPool, PoolSource } from '../providers/pools/types';
import type { JobContext } from '../jobs/context';
import { ingestPools } from './pool-ingest';
import { recomputeSummaries } from './summaries';
import { nextRefreshAt, REFRESH_INTERVALS } from './refresh-policy';

export const FREE_DISCOVERY_INTERVALS = { active: 30 * 60_000, quiet: 6 * 3_600_000 };

/** DEX APIs list abandoned pools too; keep only pools with some liquidity or recent volume. */
export const MIN_DISCOVERY_LIQUIDITY_USD = 100;
export function isLivePool(p: NormalizedPool): boolean {
  const m = p.market;
  if (!m) return true;
  return (m.liquidityUsd ?? 0) >= MIN_DISCOVERY_LIQUIDITY_USD || (m.volume['24h'] ?? 0) > 0;
}

interface PriorityAsset {
  mint: string;
  free_pool_sync_at: number | null;
  volume_1h: number | null;
}

const sourceCtx = (ctx: JobContext) => ({ http: ctx.http, log: ctx.log, now: ctx.now });

/**
 * When each pool source was introduced (kept in its sync-state `cursor`,
 * written once). A pool with no reported creation time that a source finds on
 * an asset's first scan *since that source existed* is existing history, not a
 * NEW POOL; adding a source must not flag all its pools as new.
 */
async function sourceIntroductions(ctx: JobContext, now: number): Promise<Map<string, number>> {
  const { db } = ctx;
  await db.batch(
    ctx.poolSources.map((s) =>
      db
        .prepare(
          `INSERT INTO source_sync_state (source_id, kind, label, cursor) VALUES (?1, 'market_provider', ?2, ?3)
           ON CONFLICT (source_id) DO UPDATE SET cursor = COALESCE(source_sync_state.cursor, excluded.cursor)`,
        )
        .bind(s.id, s.label, String(now)),
    ),
  );
  const ids = ctx.poolSources.map((s) => s.id);
  if (ids.length === 0) return new Map();
  const { results } = await db
    .prepare(`SELECT source_id, cursor FROM source_sync_state WHERE source_id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})`)
    .bind(...ids)
    .all<{ source_id: string; cursor: string | null }>();
  return new Map(results.map((r) => [r.source_id, Number(r.cursor) || now]));
}

/** Discover eligible pools for the busiest assets (by Jupiter volume) on every free source. */
export async function discoverFreePools(ctx: JobContext, opts: { maxAssets: number; deadline: number }) {
  const { db } = ctx;
  const now = ctx.now();
  const { results: assets } = await db
    .prepare(
      `SELECT a.mint, a.free_pool_sync_at, t.volume_1h FROM assets a
       JOIN token_market_state t ON t.mint = a.mint
       WHERE a.verification_status IN ('verified','corroborated')
         AND (COALESCE(t.volume_24h, 0) > 0 OR COALESCE(t.liquidity_usd, 0) > 0)
         AND (a.free_pool_sync_at IS NULL
              OR (COALESCE(t.volume_1h, 0) > 0 AND a.free_pool_sync_at < ?1)
              OR a.free_pool_sync_at < ?2)
       ORDER BY (a.free_pool_sync_at IS NULL) DESC, COALESCE(t.volume_24h, 0) DESC
       LIMIT ?3`,
    )
    .bind(now - FREE_DISCOVERY_INTERVALS.active, now - FREE_DISCOVERY_INTERVALS.quiet, opts.maxAssets)
    .all<PriorityAsset>();

  const stats = { assets: 0, poolsFound: 0, newPools: 0, errors: {} as Record<string, number>, touched: new Set<string>() };
  const okBySource = new Map<string, number>();
  const introduced = assets.length > 0 ? await sourceIntroductions(ctx, now) : new Map<string, number>();
  for (const asset of assets) {
    if (ctx.now() > opts.deadline) break;
    const found: NormalizedPool[] = [];
    for (const source of ctx.poolSources) {
      try {
        found.push(...(await source.discoverEligiblePools(asset.mint, sourceCtx(ctx))).filter(isLivePool));
        okBySource.set(source.id, (okBySource.get(source.id) ?? 0) + 1);
      } catch (err) {
        stats.errors[source.id] = (stats.errors[source.id] ?? 0) + 1;
        ctx.log.warn('free_pools.discover_failed', { source: source.id, mint: asset.mint, error: errorMessage(err) });
      }
    }
    const lastScan = asset.free_pool_sync_at;
    // Backfill = existing history (pools created recently are exempted by ingestPools):
    //   - anything on the asset's first scan;
    //   - a pool with a known creation time (it was created before the NEW window);
    //   - creation unknown: the asset's first scan since this source existed.
    const backfill = (pool: NormalizedPool) =>
      lastScan === null || pool.poolCreatedAt !== null || lastScan < (introduced.get(pool.source) ?? now);
    const r = await ingestPools(ctx, found, { via: 'reconciliation', backfill, screenCandidates: false });
    // Discovery writes fresh market state; keep the asset's pool summary in step with it right away.
    if (r.attachedAssetMints.size > 0) await recomputeSummaries(ctx, r.attachedAssetMints);
    await withD1Retry(() => db.prepare(`UPDATE assets SET free_pool_sync_at = ?2 WHERE mint = ?1`).bind(asset.mint, ctx.now()).run());
    stats.assets++;
    stats.poolsFound += r.poolsAttached;
    stats.newPools += r.newPools;
    r.attachedAssetMints.forEach((m) => stats.touched.add(m));
  }
  await recordSourceHealth(ctx, okBySource, stats.errors, now);
  return stats;
}

/**
 * Refresh due eligible pools whose DEX has a free source, most overdue first
 * (so busy pools, due again every minute, cannot starve quieter ones), up to
 * each source's per-tick capacity (`maxPools` caps it further, e.g. in tests).
 */
export async function refreshFreePools(ctx: JobContext, opts: { maxPools?: number } = {}) {
  const { db } = ctx;
  const now = ctx.now();
  const { results: due } = await db
    .prepare(
      `SELECT p.address, p.dex_id AS dexId, p.base_mint AS baseMint, p.quote_mint AS quoteMint, p.pool_created_at AS poolCreatedAt, p.rwa_mint AS rwaMint
       FROM pools p
       JOIN assets a ON a.mint = p.rwa_mint AND a.verification_status IN ('verified', 'corroborated')
       LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
       WHERE p.eligible = 1 AND p.next_market_refresh_at <= ?1
       ORDER BY (s.captured_at IS NULL) DESC, p.next_market_refresh_at ASC, COALESCE(s.volume_24h, 0) DESC
       LIMIT ?2`,
    )
    .bind(now, 1_000)
    .all<KnownPool & { rwaMint: string }>();

  const stats = { refreshed: 0, missing: 0, errors: {} as Record<string, number>, touched: new Set<string>() };
  const okBySource = new Map<string, number>();
  const bySource = new Map<PoolSource, (KnownPool & { rwaMint: string })[]>();
  for (const pool of due) {
    const source = ctx.poolSources.find((s) => s.refreshes(pool));
    if (!source) continue; // no free source for this DEX: structural only
    const list = bySource.get(source) ?? [];
    if (list.length < Math.min(source.refreshPerTick, opts.maxPools ?? Infinity)) list.push(pool);
    bySource.set(source, list);
  }

  for (const [source, pools] of bySource) {
    let fresh: NormalizedPool[];
    try {
      fresh = await source.refreshPools(pools, sourceCtx(ctx));
      okBySource.set(source.id, (okBySource.get(source.id) ?? 0) + 1);
    } catch (err) {
      stats.errors[source.id] = (stats.errors[source.id] ?? 0) + 1;
      ctx.log.warn('free_pools.refresh_failed', { source: source.id, error: errorMessage(err) });
      continue;
    }
    const byAddress = new Map(fresh.map((p) => [p.address, p]));
    const stmts: D1PreparedStatement[] = [];
    for (const known of pools) {
      const p = byAddress.get(known.address);
      if (!p?.market) {
        stats.missing++;
        stmts.push(refreshScheduleStatement(db, 'solana', known.address, now, now + REFRESH_INTERVALS.missing, `not returned by ${source.id}`));
        continue;
      }
      const state = marketStateStatement(db, p);
      if (state) stmts.push(state);
      if (p.enrichment) stmts.push(sourceEnrichmentStatement(db, 'solana', known.address, p.enrichment, now));
      stmts.push(refreshScheduleStatement(db, 'solana', known.address, now, nextRefreshAt(p.market, known.poolCreatedAt, now), null));
      stats.refreshed++;
      stats.touched.add(known.rwaMint);
    }
    await runBatched(db, stmts);
  }
  await recordSourceHealth(ctx, okBySource, stats.errors, now);
  return stats;
}

async function recordSourceHealth(ctx: JobContext, ok: Map<string, number>, errors: Record<string, number>, now: number) {
  for (const source of ctx.poolSources) {
    const good = ok.get(source.id) ?? 0;
    const bad = errors[source.id] ?? 0;
    if (good === 0 && bad === 0) continue;
    if (good === 0) await recordFailure(ctx.db, source.id, 'market_provider', source.label, now, `${bad} request(s) failed`);
    else await recordSuccess(ctx.db, source.id, 'market_provider', source.label, now, { ok: good, failed: bad }, bad > 0 ? 'degraded' : 'healthy');
  }
}
