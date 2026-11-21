/**
 * Persistence of what the live sources taught us (structure only): newly discovered eligible pools and native
 * enrichment that differs from D1. Market values are never persisted from here.
 *
 * Runs from the market-tick cron (every minute, for the live universe) — never from a public request: a visitor's
 * request reads the LiveMarket object's cache and writes nothing to D1.
 */
import { dexFamily, isEligiblePool } from '../../shared/eligibility';
import { runBatched } from '../db/events';
import { poolsForMints, presentFeeInfo, sourceEnrichmentStatement, type PoolWithStateRow } from '../db/pools';
import type { JobContext } from '../jobs/context';
import { safeJsonParse } from '../lib/util';
import { liveSourceFor, type LiveAssetRequest, type LiveRequest, type LiveResponse } from '../live/core';
import { isLivePool } from './free-pools';
import { ingestPools } from './pool-ingest';

/** The live service as the jobs see it: cached values only (a request never refreshes anything upstream). */
export interface LiveReader {
  request(req: LiveRequest): Promise<LiveResponse>;
}

/** Eligible pools per asset (structure from D1). */
export async function eligiblePoolsByAsset(db: D1Database, mints: string[]): Promise<Map<string, PoolWithStateRow[]>> {
  const out = new Map<string, PoolWithStateRow[]>(mints.map((m) => [m, []]));
  if (mints.length === 0) return out;
  const rows = await poolsForMints(db, mints);
  for (const r of rows) {
    for (const m of [r.base_mint, r.quote_mint]) {
      if (out.has(m) && isEligiblePool({ baseMint: r.base_mint, quoteMint: r.quote_mint, dexId: r.dex_id }, m)) out.get(m)!.push(r);
    }
  }
  return out;
}

/**
 * Newly discovered eligible pools are stored; native enrichment that differs
 * from D1 is written (sourceEnrichmentStatement only writes on change). Market
 * values are never persisted from here.
 */
export async function persistLiveStructure(ctx: JobContext, live: LiveResponse, rowsByAsset: Map<string, PoolWithStateRow[]>): Promise<void> {
  // Same liveness rule as scheduled discovery: abandoned pools (dust liquidity, no volume) are not stored.
  const alive = live.discovered.filter(isLivePool);
  if (alive.length > 0) await ingestPools(ctx, alive, { via: 'reconciliation', backfill: () => true, screenCandidates: false });
  const stmts: D1PreparedStatement[] = [];
  for (const rows of rowsByAsset.values()) {
    for (const r of rows) {
      const e = live.pools[r.address]?.enrichment;
      if (!e) continue;
      // Skip when the merge would change nothing (the statement also guards this).
      const merged = { ...safeJsonParse<Record<string, unknown>>(r.fee_info, {}), ...JSON.parse(presentFeeInfo(e.feeInfo)) };
      const sameFee = r.fee_info !== null && JSON.stringify(merged) === JSON.stringify(safeJsonParse<Record<string, unknown>>(r.fee_info, {}));
      if (r.enrichment_status === 'ok' && sameFee && (e.poolType ?? r.pool_type) === r.pool_type && (e.binStep ?? r.bin_step) === r.bin_step) continue;
      stmts.push(sourceEnrichmentStatement(ctx.db, r.network, r.address, e, live.now));
    }
  }
  if (stmts.length > 0) await runBatched(ctx.db, stmts);
}


/** Assets persisted per tick at most (one bounded live read of their cached pools). */
export const PERSIST_MAX_ASSETS = 400;

/** The verified universe's pool references as the live service expects them (the DEXes switched on only). */
async function liveRequests(ctx: JobContext, mints: string[]): Promise<{ assets: LiveAssetRequest[]; rows: Map<string, PoolWithStateRow[]> }> {
  const rows = await eligiblePoolsByAsset(ctx.db, mints);
  const assets = mints.map((mint) => ({
    mint,
    pools: (rows.get(mint) ?? [])
      .filter((p) => liveSourceFor(p.dex_id) !== null && (ctx.config.dexes as readonly string[]).includes(dexFamily(p.dex_id)))
      .map((p) => ({ address: p.address, dexId: p.dex_id, baseMint: p.base_mint, quoteMint: p.quote_mint, poolCreatedAt: p.pool_created_at })),
  }));
  return { assets, rows };
}

/**
 * One bounded pass: ask the live service for the verified assets' cached pools (no upstream call) and persist the
 * structure it has learnt (new pools, native enrichment). Returns counts for the job result; a live-service failure
 * is reported, never thrown. `mints` narrows the pass (tests, maintenance); default = every verified asset.
 */
export async function persistLiveUniverse(ctx: JobContext, live: LiveReader, mints?: string[]): Promise<{ assets: number; discovered: number; error?: string }> {
  const list =
    mints ??
    ((await ctx.db.prepare(`SELECT mint FROM assets WHERE verification_status IN ('verified', 'corroborated') ORDER BY mint`).all<{ mint: string }>()).results ?? []).map((r) => r.mint);
  const chosen = list.slice(0, PERSIST_MAX_ASSETS);
  if (chosen.length === 0) return { assets: 0, discovered: 0 };
  try {
    const { assets, rows } = await liveRequests(ctx, chosen);
    const res = await live.request({ tf: '24h', tokens: [], assets, mode: 'visible', dexes: [...ctx.config.dexes], takeDiscovered: true });
    await persistLiveStructure(ctx, res, rows);
    return { assets: chosen.length, discovered: res.discovered.length };
  } catch (err) {
    return { assets: chosen.length, discovered: 0, error: err instanceof Error ? err.message : String(err) };
  }
}
