/**
 * Market tick (every minute):
 *   1. Jupiter token-level refresh (headline price / change / volume), adaptive.
 *   2. Free DEX-native refresh of due eligible pools (Meteora, Raydium).
 *   3. GeckoTerminal new-pool feed + refresh (opportunistic from Workers).
 *   4. Summaries, then quick enrichment of new pools; candidate lookups.
 */
import { admittedAssetsByMints } from '../db/assets';
import { runBatched } from '../db/events';
import { marketStateStatement, refreshScheduleStatement } from '../db/pools';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { RateLimitedError } from '../lib/http';
import { errorMessage } from '../lib/log';
import { BudgetExhaustedError } from '../lib/rate-budget';
import { chunk } from '../lib/util';
import type { MarketDataProvider } from '../providers/market/types';
import { enrichPools } from '../services/enrichment';
import { ingestPools } from '../services/pool-ingest';
import { nextRefreshAt, REFRESH_INTERVALS } from '../services/refresh-policy';
import { lookupCandidateMints } from '../services/source-sync';
import { recomputeSummaries } from '../services/summaries';
import { refreshFreePools } from '../services/free-pools';
import { refreshTokenMarkets } from '../services/token-markets';
import type { JobContext } from './context';

const MAX_CANDIDATE_LOOKUPS_PER_TICK = 3;

export async function handleProviderError(ctx: JobContext, provider: MarketDataProvider, err: unknown): Promise<'budget' | 'rate_limited' | 'error'> {
  // A cooldown means the provider throttled us recently: that is a provider problem, not our budget.
  if (err instanceof BudgetExhaustedError) return err.reason === 'cooldown' ? 'rate_limited' : 'budget';
  const now = ctx.now();
  if (err instanceof RateLimitedError) {
    await recordFailure(ctx.db, provider.id, 'market_provider', provider.label, now, err.message, now + err.retryAfterMs);
    ctx.log.warn('market.rate_limited', { provider: provider.id, retryAfterMs: err.retryAfterMs });
    return 'rate_limited';
  }
  await recordFailure(ctx.db, provider.id, 'market_provider', provider.label, now, errorMessage(err));
  ctx.log.error('market.provider_error', { provider: provider.id, error: errorMessage(err) });
  return 'error';
}

export async function discoverNewPools(ctx: JobContext, provider: MarketDataProvider, pages: number) {
  const stats = { pages: 0, poolsSeen: 0, poolsAttached: 0, newPools: 0, candidates: 0, assets: new Set<string>(), newCandidates: [] as string[] };
  for (let page = 1; page <= pages; page++) {
    const pools = await provider.getNewPools(page);
    stats.pages++;
    const r = await ingestPools(ctx, pools, { via: 'new_pool_feed' });
    stats.poolsSeen += r.poolsSeen;
    stats.poolsAttached += r.poolsAttached;
    stats.newPools += r.newPools;
    stats.candidates += r.candidatesCreated;
    stats.newCandidates.push(...r.newCandidateMints);
    r.attachedAssetMints.forEach((m) => stats.assets.add(m));
    if (pools.length < 20) break;
  }
  return stats;
}

interface DuePool {
  network: string;
  address: string;
  pool_created_at: number | null;
  base_mint: string;
  quote_mint: string;
}

/** Refresh market state for due pools; returns assets whose summaries need recomputing. */
export async function refreshMarkets(ctx: JobContext, provider: MarketDataProvider, maxCalls: number) {
  const now = ctx.now();
  const stats = { calls: 0, requested: 0, updated: 0, missing: 0, failedBatches: 0, assets: new Set<string>(), stopped: null as string | null };
  if (maxCalls <= 0) return stats;

  const { results: due } = await ctx.db
    .prepare(
      `SELECT p.network, p.address, p.pool_created_at, p.base_mint, p.quote_mint
       FROM pools p
       JOIN assets a ON a.mint = p.rwa_mint AND a.verification_status IN ('verified', 'corroborated')
       LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
       WHERE p.eligible = 1 AND p.next_market_refresh_at <= ?1
       ORDER BY (s.captured_at IS NULL) DESC, COALESCE(s.volume_24h, 0) DESC, p.next_market_refresh_at ASC
       LIMIT ?2`,
    )
    .bind(now, maxCalls * provider.maxBatchSize)
    .all<DuePool>();

  for (const batch of chunk(due, provider.maxBatchSize)) {
    let pools;
    try {
      pools = await provider.getPoolMarketData(batch.map((p) => p.address));
      stats.calls++;
    } catch (err) {
      const kind = await handleProviderError(ctx, provider, err);
      if (kind === 'budget' || kind === 'rate_limited') {
        stats.stopped = kind;
        break;
      }
      stats.failedBatches++;
      // Keep last known values; retry this batch on the next tick.
      await runBatched(
        ctx.db,
        batch.map((p) => refreshScheduleStatement(ctx.db, p.network, p.address, now, now + 55_000, errorMessage(err))),
      );
      continue;
    }

    stats.requested += batch.length;
    const byAddress = new Map(pools.map((p) => [p.address, p]));
    const stmts: D1PreparedStatement[] = [];
    for (const due of batch) {
      const fresh = byAddress.get(due.address);
      if (!fresh) {
        stats.missing++;
        stmts.push(refreshScheduleStatement(ctx.db, due.network, due.address, now, now + REFRESH_INTERVALS.missing, 'not returned by provider'));
        continue;
      }
      const state = marketStateStatement(ctx.db, fresh);
      if (state) stmts.push(state);
      stmts.push(
        ctx.db
          .prepare(
            `UPDATE pools SET dex_name = COALESCE(?3, dex_name), base_symbol = COALESCE(?4, base_symbol), quote_symbol = COALESCE(?5, quote_symbol), last_seen = ?6
             WHERE network = ?1 AND address = ?2`,
          )
          .bind(due.network, due.address, fresh.dexName, fresh.base.symbol, fresh.quote.symbol, now),
      );
      stmts.push(refreshScheduleStatement(ctx.db, due.network, due.address, now, nextRefreshAt(fresh.market, due.pool_created_at, now), null));
      stats.updated++;
      stats.assets.add(due.base_mint);
      stats.assets.add(due.quote_mint);
    }
    await runBatched(ctx.db, stmts);
  }
  return stats;
}

/** Jupiter calls per tick: ~4 for active assets plus a rotating slice of quiet ones. */
const JUPITER_CALLS_PER_TICK = 8;
const FREE_POOL_REFRESH_PER_TICK = 40;

export async function runMarketTick(ctx: JobContext): Promise<Record<string, unknown>> {
  const now = ctx.now();
  const result: Record<string, unknown> = {};
  const touched = new Set<string>();

  // 1. Headline token-level data (Jupiter): price, change, 5m/1h/6h/24h volume.
  const headline = await refreshTokenMarkets(ctx, ctx.tokenMarket(JUPITER_CALLS_PER_TICK), JUPITER_CALLS_PER_TICK);
  result['headline'] = headline;
  result['providerHealth'] = headline.stopped === 'error' || (headline.stopped === 'rate_limited' && headline.calls === 0) ? 'failing' : 'ok';

  // 2. Eligible pools on DEXes with free APIs (Meteora, Raydium).
  const free = await refreshFreePools(ctx, { maxPools: FREE_POOL_REFRESH_PER_TICK });
  free.touched.forEach((m) => touched.add(m));
  result['freePools'] = { refreshed: free.refreshed, missing: free.missing, errors: free.errors };

  // 3. GeckoTerminal (opportunistic from Workers: its keyless quota is shared by
  //    Cloudflare's egress IPs). New-pool feed + remaining due eligible pools.
  const gt = await runGeckoTerminalStep(ctx, now);
  gt.touched.forEach((m) => touched.add(m));
  result['geckoterminal'] = gt.result;

  // 4. Summaries for assets whose pools changed, plus any asset with eligible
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

async function runGeckoTerminalStep(ctx: JobContext, now: number) {
  const limit = ctx.config.market.lanes.tick;
  const provider = ctx.market({ lane: 'tick', maxCalls: limit });
  const result: Record<string, unknown> = {};
  const touched = new Set<string>();
  let providerOk = true;
  let providerUsed = false;

  const newPools = async () => {
    try {
      const d = await discoverNewPools(ctx, provider, ctx.config.market.tier === 'public' ? 1 : 3);
      providerUsed = true;
      d.assets.forEach((m) => touched.add(m));
      result['newPools'] = { pages: d.pages, seen: d.poolsSeen, attached: d.poolsAttached, new: d.newPools, candidates: d.candidates };
      if (d.newCandidates.length > 0) {
        result['candidateLookups'] = await lookupCandidateMints(ctx, d.newCandidates.slice(0, MAX_CANDIDATE_LOOKUPS_PER_TICK));
      }
    } catch (err) {
      const kind = await handleProviderError(ctx, provider, err);
      if (kind !== 'budget') providerOk = false;
      result['newPools'] = { error: kind };
    }
  };
  const marketRefresh = () => refreshMarkets(ctx, provider, Math.max(0, limit - 1));

  // Alternate which step goes first so neither is starved while throttled.
  const minute = Math.floor(now / 60_000);
  const runFeed = ctx.config.market.dailyLanes === null || minute % 4 === 0;
  let r: Awaited<ReturnType<typeof refreshMarkets>>;
  if (runFeed && minute % 2 === 0) {
    await newPools();
    r = await marketRefresh();
  } else {
    r = await marketRefresh();
    if (runFeed) await newPools();
    else result['newPools'] = { skipped: 'paced tier' };
  }
  if (r.calls > 0) providerUsed = true;
  if ((r.failedBatches > 0 && r.updated === 0) || r.stopped === 'rate_limited') providerOk = false;
  r.assets.forEach((m) => touched.add(m));
  result['refresh'] = { calls: r.calls, updated: r.updated, missing: r.missing, failedBatches: r.failedBatches, stopped: r.stopped };
  if (providerUsed && providerOk) {
    await recordSuccess(ctx.db, provider.id, 'market_provider', provider.label, now, { lastTick: result['refresh'] }, r.failedBatches > 0 ? 'degraded' : 'healthy');
  }
  return { result, touched };
}
