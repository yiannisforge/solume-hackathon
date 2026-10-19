/**
 * Known-asset pool reconciliation (every 15 minutes).
 *
 * First: free DEX-native discovery (Meteora, Raydium) for assets Jupiter shows
 * trading. Then the GeckoTerminal passes below, paced over its call budget.
 *
 * New-pool feeds miss pools created before Solume started, during outages, or
 * that the feed page did not cover. Reconciliation closes that gap:
 *
 *   Presence sweep — batch-check admitted mints (30–50 per call) for any pool;
 *                    attaches each token's top pool immediately.
 *   Pool listing   — for mints with markets, page through every pool the
 *                    provider knows for that exact mint and attach them all.
 *
 * Work is prioritised: never-listed mints with markets, never-checked mints
 * (highest third-party liquidity hint first), then routine re-checks.
 */
import { runBatched } from '../db/events';
import { chunk } from '../lib/util';
import type { MarketDataProvider, NormalizedPool } from '../providers/market/types';
import { ingestPools } from '../services/pool-ingest';
import { discoverFreePools } from '../services/free-pools';
import { recomputeSummaries } from '../services/summaries';
import type { JobContext } from './context';
import { handleProviderError } from './market-tick';

const HOUR = 3_600_000;
/** Stop a run after this many provider failures in a row (cooldowns in between). */
const MAX_CONSECUTIVE_FAILURES = 4;
/** Assets scanned on the free sources per run (3 calls each: Meteora + Raydium USDC/WSOL). */
const FREE_DISCOVERY_ASSETS_PER_RUN = 80;
/** Pages (20 pools each) on a mint's first full listing / on routine re-listings. */
const FIRST_LISTING_PAGES = 5;
const RELISTING_PAGES = 3;

export const RECONCILE_INTERVALS = {
  activeListing: 30 * 60_000, // re-list pools of mints with recent volume
  quietListing: 3 * HOUR, // mints whose pools are all quiet
  presenceActive: 6 * HOUR, // re-check mints without markets (active listing)
  presenceInactive: 24 * HOUR, // issuer reports listing inactive
};

interface AssetDue {
  mint: string;
  pools_reconciled_at: number | null;
  listing_active: number;
  volume_24h: number | null;
}

async function listPoolsForMint(ctx: JobContext, provider: MarketDataProvider, asset: AssetDue) {
  const firstListing = asset.pools_reconciled_at === null;
  const pools: NormalizedPool[] = [];
  const maxPages = firstListing ? FIRST_LISTING_PAGES : RELISTING_PAGES;
  for (let page = 1; page <= maxPages; page++) {
    const res = await provider.getPoolsForToken(asset.mint, page);
    pools.push(...res.pools);
    if (!res.hasMore) break;
  }
  const r = await ingestPools(ctx, pools, { via: 'reconciliation', backfill: () => firstListing });
  const now = ctx.now();
  const interval = (asset.volume_24h ?? 0) > 0 || r.newPools > 0 ? RECONCILE_INTERVALS.activeListing : RECONCILE_INTERVALS.quietListing;
  await ctx.db
    .prepare(`UPDATE assets SET pools_reconciled_at = ?2, next_reconcile_at = ?3, has_markets = CASE WHEN ?4 > 0 THEN 1 ELSE has_markets END WHERE mint = ?1`)
    .bind(asset.mint, now, now + interval, pools.length)
    .run();
  return r;
}

async function presenceSweep(ctx: JobContext, provider: MarketDataProvider, mints: { mint: string; listing_active: number }[]) {
  const presence = await provider.getTokenPresence(mints.map((m) => m.mint));
  const byMint = new Map(presence.map((p) => [p.mint, p]));
  const now = ctx.now();
  const topPools = presence.flatMap((p) => p.topPools);
  const r = await ingestPools(ctx, topPools, { via: 'presence_sweep', backfill: () => true });
  const stmts = mints.map(({ mint, listing_active }) => {
    const found = byMint.get(mint)?.hasPools === true;
    const next = now + (listing_active ? RECONCILE_INTERVALS.presenceActive : RECONCILE_INTERVALS.presenceInactive);
    return ctx.db
      .prepare(
        `UPDATE assets SET presence_checked_at = ?2, next_presence_check_at = ?3,
           has_markets = CASE WHEN ?4 = 1 THEN 1 ELSE has_markets END,
           next_reconcile_at = CASE WHEN ?4 = 1 AND pools_reconciled_at IS NULL THEN 0 ELSE next_reconcile_at END
         WHERE mint = ?1`,
      )
      .bind(mint, now, next, found ? 1 : 0);
  });
  await runBatched(ctx.db, stmts);
  return { checked: mints.length, withPools: presence.filter((p) => p.hasPools).length, attached: r.poolsAttached, newPools: r.newPools, assets: r.attachedAssetMints };
}

type Work =
  | { kind: 'presence'; mints: { mint: string; listing_active: number }[] }
  | { kind: 'listing'; asset: AssetDue }
  | null;

/**
 * Next unit of work, in priority order:
 *   1. presence sweep of never-checked mints that registries suggest are liquid
 *      (attaches each token's top pool at once, so it shows up in the scanner)
 *   2. first full pool listing of mints known to have markets
 *   3. presence sweep of the remaining never-checked mints
 *   4. routine re-listing of mints with markets
 *   5. presence re-checks of mints without markets
 */
async function nextWork(ctx: JobContext, batchSize: number): Promise<Work> {
  const { db } = ctx;
  const now = ctx.now();
  const presence = async (where: string): Promise<Work> => {
    const { results } = await db
      .prepare(
        `SELECT mint, listing_active FROM assets
         WHERE verification_status IN ('verified','corroborated') AND has_markets = 0 AND next_presence_check_at <= ?1 AND ${where}
         ORDER BY listing_active DESC, COALESCE(market_hint_usd, 0) DESC, next_presence_check_at ASC
         LIMIT ?2`,
      )
      .bind(now, batchSize)
      .all<{ mint: string; listing_active: number }>();
    return results.length > 0 ? { kind: 'presence', mints: results } : null;
  };
  const listing = async (where: string): Promise<Work> => {
    const asset = await db
      .prepare(
        `SELECT a.mint, a.pools_reconciled_at, a.listing_active, s.volume_24h FROM assets a
         LEFT JOIN asset_market_summary s ON s.mint = a.mint
         WHERE a.verification_status IN ('verified','corroborated') AND a.has_markets = 1 AND a.next_reconcile_at <= ?1 AND ${where}
         ORDER BY COALESCE(s.volume_24h, 0) DESC
         LIMIT 1`,
      )
      .bind(now)
      .first<AssetDue>();
    return asset ? { kind: 'listing', asset } : null;
  };
  return (
    (await presence('presence_checked_at IS NULL AND market_hint_usd > 0')) ??
    (await listing('a.pools_reconciled_at IS NULL')) ??
    (await presence('presence_checked_at IS NULL')) ??
    (await listing('1 = 1')) ??
    (await presence('1 = 1'))
  );
}

export async function runReconcile(ctx: JobContext, opts: { maxDurationMs?: number } = {}): Promise<Record<string, unknown>> {
  const { config } = ctx;
  const start = ctx.now();
  const deadline = start + (opts.maxDurationMs ?? 11 * 60_000);
  // The reconcile lane has its own per-minute share, so pacing here never
  // starves the market tick. Waits for the next window until the deadline.
  const provider = ctx.market({ lane: 'reconcile', waitUntil: deadline, maxCalls: config.market.lanes.reconcile * 12 });

  const stats = {
    listings: 0,
    presenceBatches: 0,
    presenceChecked: 0,
    withPools: 0,
    poolsAttached: 0,
    newPools: 0,
    rateLimited: 0,
    errors: 0,
    stopped: null as string | null,
  };
  const touched = new Set<string>();
  let consecutiveFailures = 0;

  // Free DEX-native discovery first (works from Workers): eligible Meteora and
  // Raydium pools for the assets Jupiter shows trading.
  const free = await discoverFreePools(ctx, { maxAssets: FREE_DISCOVERY_ASSETS_PER_RUN, deadline: start + 5 * 60_000 });
  free.touched.forEach((m) => touched.add(m));
  const freeStats = { assets: free.assets, poolsFound: free.poolsFound, newPools: free.newPools, errors: free.errors };

  while (ctx.now() < deadline) {
    try {
      const work = await nextWork(ctx, provider.maxBatchSize);
      if (!work) break; // nothing due
      if (work.kind === 'presence') {
        const r = await presenceSweep(ctx, provider, work.mints);
        stats.presenceBatches++;
        stats.presenceChecked += r.checked;
        stats.withPools += r.withPools;
        stats.poolsAttached += r.attached;
        stats.newPools += r.newPools;
        r.assets.forEach((m) => touched.add(m));
      } else {
        const r = await listPoolsForMint(ctx, provider, work.asset);
        stats.listings++;
        stats.poolsAttached += r.poolsAttached;
        stats.newPools += r.newPools;
        r.attachedAssetMints.forEach((m) => touched.add(m));
      }
      consecutiveFailures = 0;
    } catch (err) {
      const kind = await handleProviderError(ctx, provider, err);
      if (kind === 'budget') {
        stats.stopped = 'budget';
        break;
      }
      // A 429 or transient error must not end the run: the provider cooldown is
      // recorded, the gate waits it out (within the deadline), and the same work
      // item is retried because nothing was marked done.
      if (kind === 'rate_limited') stats.rateLimited++;
      else stats.errors++;
      if (++consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
        stats.stopped = kind;
        ctx.log.warn('reconcile.stopped', { reason: kind, consecutiveFailures });
        break;
      }
    }
  }

  for (const part of chunk([...touched], 200)) await recomputeSummaries(ctx, part);
  // Job health follows the free sources; GeckoTerminal has its own health row.
  const freeErrors = Object.values(free.errors).reduce((a, b) => a + b, 0);
  const freeFailed = free.assets > 0 && freeErrors >= free.assets * ctx.poolSources.length;
  return { free: freeStats, geckoterminal: stats, stopped: freeFailed ? 'error' : null, assetsTouched: touched.size };
}
