/**
 * Server-side pool coverage from free DEX-native APIs (Meteora, Raydium, Orca), which
 * work from Cloudflare Workers.
 *
 * Discovery on sources with a batched listing (Meteora DLMM / DAMM v2) sweeps every
 * verified / corroborated asset about once an hour, whether or not Jupiter shows it
 * trading; assets active in the last hour are listed on every run as well. Sources
 * scanned one asset at a time (Raydium, Orca) stay adaptive: assets that Jupiter shows
 * trading are re-scanned every 30 minutes, quieter ones every 6 hours, dormant ones
 * never (until they trade).
 * Background D1 refresh follows each pool's own tier (refresh-policy.ts: hot every 5 min, warm 15, cold 60); the
 * live values on screen come from the Durable Object's central 30 s pass, not from here.
 */
import { runBatched, withD1Retry } from '../db/events';
import { marketStateStatement, refreshScheduleStatement, sourceEnrichmentStatement } from '../db/pools';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { errorMessage } from '../lib/log';
import { chunk, safeJsonParse, sleep } from '../lib/util';
import type { NormalizedPool } from '../providers/market/types';
import type { KnownPool, PoolSource } from '../providers/pools/types';
import type { JobContext } from '../jobs/context';
import { ingestPools } from './pool-ingest';
import { recomputeSummaries } from './summaries';
import { nextRefreshAt, REFRESH_INTERVALS } from './refresh-policy';

export const FREE_DISCOVERY_INTERVALS = { active: 30 * 60_000, quiet: 6 * 3_600_000 };

/**
 * The full-universe sweep of batched sources. The reconcile job runs every 15 minutes, so each run lists the next
 * quarter of the universe (in mint order, from a stored cursor; the universe is counted once per sweep): every asset
 * once an hour. A run lists at most `maxAssetsPerRun` swept assets and stops at its deadline; the next run continues
 * from the cursor, so a slow run only stretches the sweep and never queues extra work. `spacingMs` paces upstream calls (Meteora allows 30 req/s).
 * The lease keeps two runs from sweeping at once (a crashed run's lease expires). Active = traded in the last hour
 * by a figure captured within `activeWithinMs`.
 */
export const DISCOVERY_SWEEP = { runsPerSweep: 4, maxAssetsPerRun: 2_000, spacingMs: 400, leaseMs: 10 * 60_000, activeWithinMs: 2 * 3_600_000 };
/** The sweep's cursor and lease live in the reconcile job's sync-state row (its `cursor` column; health columns untouched). */
const SWEEP_STATE_ID = 'job:reconcile';

interface SweepState {
  /** Last mint of the last swept batch (mint order); null = the next run starts a new sweep. */
  after: string | null;
  sweepStartedAt: number | null;
  /** Duration of the last complete sweep (diagnostics). */
  lastSweepMs: number | null;
  /** Assets in the universe when this sweep started (sizes its runs). */
  universe: number | null;
  leaseUntil: number;
}

export interface SweepReport {
  skipped?: 'running';
  universe?: number;
  /** Assets of this run's slice of the sweep, and recently active assets outside it listed too. */
  sliceAssets?: number;
  activeAssets?: number;
  batches?: number;
  failedBatches?: number;
  /** Upstream list calls (pages included). */
  calls?: number;
  /** Live pools listed that were not stored as displayable yet, stored now. */
  stored?: number;
  completedSweep?: boolean;
  lastSweepMs?: number | null;
  ms?: number;
}

interface DiscoveryStats {
  assets: number;
  poolsFound: number;
  newPools: number;
  errors: Record<string, number>;
  touched: Set<string>;
  /** Discovery requests that succeeded (per-asset scans and batched listings). */
  ok: number;
  sweep?: SweepReport;
}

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
async function sourceIntroductions(ctx: JobContext, now: number, sources: PoolSource[]): Promise<Map<string, number>> {
  const { db } = ctx;
  await db.batch(
    sources.map((s) =>
      db
        .prepare(
          `INSERT INTO source_sync_state (source_id, kind, label, cursor) VALUES (?1, 'market_provider', ?2, ?3)
           ON CONFLICT (source_id) DO UPDATE SET cursor = COALESCE(source_sync_state.cursor, excluded.cursor)`,
        )
        .bind(s.id, s.label, String(now)),
    ),
  );
  const ids = sources.map((s) => s.id);
  if (ids.length === 0) return new Map();
  const { results } = await db
    .prepare(`SELECT source_id, cursor FROM source_sync_state WHERE source_id IN (${ids.map((_, i) => `?${i + 1}`).join(',')})`)
    .bind(...ids)
    .all<{ source_id: string; cursor: string | null }>();
  return new Map(results.map((r) => [r.source_id, Number(r.cursor) || now]));
}

/**
 * Discover eligible pools on every free source: the full-universe sweep on batched sources, then the busiest assets
 * (by Jupiter volume) one at a time on the others (`maxAssets` bounds those scans).
 */
export async function discoverFreePools(ctx: JobContext, opts: { maxAssets: number; deadline: number; spacingMs?: number }): Promise<DiscoveryStats> {
  const stats: DiscoveryStats = { assets: 0, poolsFound: 0, newPools: 0, errors: {}, touched: new Set<string>(), ok: 0 };
  const okBySource = new Map<string, number>();
  const batched = ctx.poolSources.filter((s) => s.discoverForMints);
  const perAsset = ctx.poolSources.filter((s) => !s.discoverForMints);
  if (batched.length > 0) stats.sweep = await sweepBatchedSources(ctx, batched, opts, stats, okBySource);
  if (perAsset.length > 0) await discoverPerAsset(ctx, perAsset, opts, stats, okBySource);
  stats.ok = [...okBySource.values()].reduce((a, b) => a + b, 0);
  await recordSourceHealth(ctx, okBySource, stats.errors, ctx.now());
  return stats;
}

/**
 * Pools a live listing or the sweep found, stored at once when live (liquidity >= $100 or 24 h volume; dust is never
 * stored). Idempotent: one row per pool address, existing rows, state and history kept. Eligibility is re-checked on
 * ingest (verified / corroborated asset, its exact mint against canonical USDC / WSOL, no Pump.fun). Not flagged NEW
 * unless the pool was created recently.
 */
export async function persistDiscoveredPools(ctx: JobContext, pools: readonly NormalizedPool[]): Promise<{ attached: number; newPools: number; assets: Set<string> }> {
  const alive = pools.filter(isLivePool);
  if (alive.length === 0) return { attached: 0, newPools: 0, assets: new Set() };
  const r = await ingestPools(ctx, alive, { via: 'reconciliation', backfill: () => true, screenCandidates: false });
  if (r.attachedAssetMints.size > 0) await recomputeSummaries(ctx, r.attachedAssetMints);
  return { attached: r.poolsAttached, newPools: r.newPools, assets: r.attachedAssetMints };
}

/** Eligible pools among `addresses` already stored as displayable (liquidity >= $100 or 24 h volume in their stored state). */
async function displayablePoolAddresses(db: D1Database, addresses: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  for (const part of chunk([...new Set(addresses)], 90)) {
    const { results } = await db
      .prepare(
        `SELECT p.address FROM pools p LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
          WHERE p.network = 'solana' AND p.eligible = 1 AND p.address IN (${part.map((_, i) => `?${i + 1}`).join(',')})
            AND (COALESCE(s.liquidity_usd, 0) >= ${MIN_DISCOVERY_LIQUIDITY_USD} OR COALESCE(s.volume_24h, 0) > 0)`,
      )
      .bind(...part)
      .all<{ address: string }>();
    for (const r of results) out.add(r.address);
  }
  return out;
}

/** Take the sweep lease and return the stored sweep state; null while another run holds the lease. */
async function acquireSweepLease(db: D1Database, now: number): Promise<SweepState | null> {
  const until = now + DISCOVERY_SWEEP.leaseMs;
  const res = await withD1Retry(() =>
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, cursor) VALUES (?1, 'job', json_object('leaseUntil', ?3))
         ON CONFLICT (source_id) DO UPDATE SET
           cursor = json_set(CASE WHEN json_valid(source_sync_state.cursor) THEN source_sync_state.cursor ELSE '{}' END, '$.leaseUntil', ?3)
         WHERE COALESCE(json_extract(CASE WHEN json_valid(source_sync_state.cursor) THEN source_sync_state.cursor END, '$.leaseUntil'), 0) <= ?2`,
      )
      .bind(SWEEP_STATE_ID, now, until)
      .run(),
  );
  if ((res.meta.changes ?? 0) === 0) return null;
  const row = await db.prepare(`SELECT cursor FROM source_sync_state WHERE source_id = ?1`).bind(SWEEP_STATE_ID).first<{ cursor: string | null }>();
  const c = safeJsonParse<Partial<SweepState>>(row?.cursor ?? null, {});
  return {
    after: typeof c.after === 'string' ? c.after : null,
    sweepStartedAt: c.sweepStartedAt ?? null,
    lastSweepMs: c.lastSweepMs ?? null,
    universe: c.universe ?? null,
    leaseUntil: until,
  };
}

async function saveSweepState(db: D1Database, state: SweepState): Promise<void> {
  await withD1Retry(() => db.prepare(`UPDATE source_sync_state SET cursor = ?2 WHERE source_id = ?1`).bind(SWEEP_STATE_ID, JSON.stringify(state)).run());
}

const SWEPT_STATUSES = `verification_status IN ('verified', 'corroborated')`;

/** Swept assets that traded in the last hour by Jupiter or by one of their stored eligible pools (recent figures only), in mint order. */
async function recentlyActiveAssets(db: D1Database, now: number): Promise<string[]> {
  const { results } = await db
    .prepare(
      `SELECT a.mint FROM assets a
        WHERE a.${SWEPT_STATUSES}
          AND a.mint IN (SELECT mint FROM token_market_state WHERE COALESCE(volume_1h, 0) > 0 AND captured_at >= ?1
                         UNION
                         SELECT p.rwa_mint FROM pools p JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
                          WHERE p.eligible = 1 AND p.rwa_mint IS NOT NULL AND COALESCE(s.volume_1h, 0) > 0 AND s.captured_at >= ?1)
        ORDER BY a.mint`,
    )
    .bind(now - DISCOVERY_SWEEP.activeWithinMs)
    .all<{ mint: string }>();
  return results.map((r) => r.mint);
}

/**
 * One run of the full-universe sweep on the batched sources: recently active assets outside this run's slice first
 * (a few batches), then the slice, each batch listed on every batched source (paced). Live pools not yet stored as
 * displayable are stored at once; stored displayable pools are left to the refresh pipelines (no rewrite). A failed
 * batch is retried once at the end of the run; the cursor moves on regardless, so a failing batch never stalls the
 * sweep (its assets are listed again next hour).
 */
async function sweepBatchedSources(
  ctx: JobContext,
  sources: PoolSource[],
  opts: { deadline: number; spacingMs?: number },
  stats: DiscoveryStats,
  ok: Map<string, number>,
): Promise<SweepReport> {
  const { db } = ctx;
  const t0 = ctx.now();
  const state = await acquireSweepLease(db, t0);
  if (!state) return { skipped: 'running' };
  const report: SweepReport = { batches: 0, failedBatches: 0, calls: 0, stored: 0, completedSweep: false };
  try {
    // A new sweep counts the universe (sizing its runs); the runs read only their own slice (primary-key range).
    if (state.after === null || state.universe === null) {
      const n = await db.prepare(`SELECT COUNT(*) AS n FROM assets WHERE ${SWEPT_STATUSES}`).first<{ n: number }>();
      state.universe = n?.n ?? 0;
      state.sweepStartedAt = t0;
    }
    report.universe = state.universe;
    const perRun = Math.min(DISCOVERY_SWEEP.maxAssetsPerRun, Math.max(1, Math.ceil(state.universe / DISCOVERY_SWEEP.runsPerSweep)));
    // `+verification_status`: keeps SQLite on the primary-key range (reads ~ one slice) instead of the status index (every row).
    const { results } = await db
      .prepare(`SELECT mint FROM assets WHERE mint > ?1 AND +${SWEPT_STATUSES} ORDER BY mint LIMIT ?2`)
      .bind(state.after ?? '', perRun + 1)
      .all<{ mint: string }>();
    const slice = results.slice(0, perRun).map((r) => r.mint);
    // Nothing after this slice: the run ends the sweep (the next one starts again from the first asset).
    const endsSweep = results.length <= perRun;
    const inSlice = new Set(slice);
    const active = (await recentlyActiveAssets(db, t0)).filter((m) => !inSlice.has(m));
    report.sliceAssets = slice.length;
    report.activeAssets = active.length;
    const size = Math.min(...sources.map((s) => s.discoveryBatchSize ?? 40));
    const sliceBatches = chunk(slice, size);
    const queue: { mints: string[]; slice: boolean; last?: boolean; retried?: boolean }[] = [
      ...chunk(active, size).map((mints) => ({ mints, slice: false })),
      ...sliceBatches.map((mints, i) => ({ mints, slice: true, last: endsSweep && i === sliceBatches.length - 1 })),
    ];
    if (slice.length === 0 && endsSweep) finishSweep(state, report, t0); // e.g. the remaining assets were removed
    const spacing = opts.spacingMs ?? DISCOVERY_SWEEP.spacingMs;
    let nextCallAt = 0;
    const pace = async () => {
      report.calls!++;
      const wait = nextCallAt - ctx.now();
      nextCallAt = Math.max(ctx.now(), nextCallAt) + spacing;
      if (wait > 0) await sleep(wait);
    };
    const swept = new Set<string>();
    while (queue.length > 0 && ctx.now() <= opts.deadline) {
      const batch = queue.shift()!;
      const found: NormalizedPool[] = [];
      let failed = false;
      for (const source of sources) {
        try {
          found.push(...(await source.discoverForMints!(batch.mints, sourceCtx(ctx), pace)));
          ok.set(source.id, (ok.get(source.id) ?? 0) + 1);
        } catch (err) {
          failed = true;
          stats.errors[source.id] = (stats.errors[source.id] ?? 0) + 1;
          ctx.log.warn('free_pools.sweep_failed', { source: source.id, mints: batch.mints.length, error: errorMessage(err) });
        }
      }
      report.batches!++;
      if (failed) {
        report.failedBatches!++;
        if (!batch.retried) queue.push({ ...batch, retried: true });
      }
      const live = found.filter(isLivePool);
      const stored = await displayablePoolAddresses(db, live.map((p) => p.address));
      const r = await persistDiscoveredPools(ctx, live.filter((p) => !stored.has(p.address)));
      report.stored! += r.attached;
      stats.poolsFound += r.attached;
      stats.newPools += r.newPools;
      r.assets.forEach((m) => stats.touched.add(m));
      batch.mints.forEach((m) => swept.add(m));
      // The cursor follows the slice in mint order (a retried batch has been passed already).
      if (batch.slice && !batch.retried) {
        if (batch.last) finishSweep(state, report, ctx.now());
        else state.after = batch.mints[batch.mints.length - 1]!;
        await saveSweepState(db, state);
      }
    }
    stats.assets += swept.size;
    report.lastSweepMs = state.lastSweepMs;
    return report;
  } finally {
    report.ms = ctx.now() - t0;
    state.leaseUntil = 0;
    await saveSweepState(db, state).catch((err: unknown) => ctx.log.warn('free_pools.sweep_state_failed', { error: errorMessage(err) }));
  }
}

function finishSweep(state: SweepState, report: SweepReport, now: number) {
  report.completedSweep = true;
  state.lastSweepMs = now - (state.sweepStartedAt ?? now);
  state.after = null;
  state.universe = null;
  state.sweepStartedAt = null;
}

/** Per-asset discovery (sources without a batched listing): the busiest assets by Jupiter volume, adaptive rescans. */
async function discoverPerAsset(ctx: JobContext, sources: PoolSource[], opts: { maxAssets: number; deadline: number }, stats: DiscoveryStats, okBySource: Map<string, number>) {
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

  const introduced = assets.length > 0 ? await sourceIntroductions(ctx, now, sources) : new Map<string, number>();
  for (const asset of assets) {
    if (ctx.now() > opts.deadline) break;
    const found: NormalizedPool[] = [];
    for (const source of sources) {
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
