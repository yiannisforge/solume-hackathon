/**
 * Job registry, cron dispatch and the per-invocation JobContext factory.
 */
import { loadConfig } from '../config';
import { recordAttempt, recordFailure, recordSuccess } from '../db/sync-state';
import type { Env } from '../env';
import { createHttpClient, type FetchFn } from '../lib/http';
import { createLogger, errorMessage, type Logger } from '../lib/log';
import { createD1RateGate } from '../lib/rate-budget';
import { dexEnrichmentProviders } from '../providers/dex/registry';
import { createGeckoTerminalProvider, GECKOTERMINAL_PROVIDER_ID } from '../providers/market/geckoterminal';
import { createRwaSources } from '../providers/rwa/registry';
import { createJupiterMarketProvider, JUPITER_MARKET_ID } from '../providers/market/jupiter-tokens';
import { freePoolSources } from '../providers/pools/registry';
import { inspectTransferFees } from '../services/transfer-fees';
import { enrichPools } from '../services/enrichment';
import { syncRwaSources } from '../services/source-sync';
import type { JobContext, JobResult } from './context';
import { runHousekeeping } from './housekeeping';
import { runMarketTick } from './market-tick';
import { runReconcile } from './reconcile';

export const JOB_NAMES = ['market-tick', 'source-sync', 'reconcile', 'housekeeping'] as const;
export type JobName = (typeof JOB_NAMES)[number];

export const JOB_LABELS: Record<JobName, string> = {
  'market-tick': 'Jupiter token refresh + pool refresh + new-pool discovery',
  'source-sync': 'Tokenized-asset source sync + DEX enrichment + transfer fees',
  reconcile: 'Pool discovery (Meteora, Raydium, GeckoTerminal)',
  housekeeping: 'Housekeeping',
};

/** Must match wrangler.jsonc triggers.crons. */
export const CRON_JOBS: Record<string, JobName[]> = {
  '* * * * *': ['market-tick'],
  '*/15 * * * *': ['source-sync'],
  '5,20,35,50 * * * *': ['reconcile'],
  '40 * * * *': ['housekeeping'],
};

export function createJobContext(env: Env, opts: { fetchFn?: FetchFn; log?: Logger; now?: () => number } = {}): JobContext {
  const config = loadConfig(env);
  const log = opts.log ?? createLogger(config.logLevel, { app: 'solume' });
  const http = createHttpClient(log, opts.fetchFn);
  const now = opts.now ?? Date.now;
  return {
    db: env.DB,
    config,
    http,
    log,
    now,
    rwaSources: createRwaSources(config),
    enrichers: dexEnrichmentProviders,
    poolSources: freePoolSources,
    tokenMarket: (maxCalls) =>
      createJupiterMarketProvider({
        http,
        apiKey: config.jupiterApiKey,
        now,
        gate: createD1RateGate(env.DB, {
          provider: JUPITER_MARKET_ID,
          limitPerMinute: config.jupiterCallsPerMinute,
          // keyless ~0.5 req/s per IP; a free key allows 1 req/s per organisation
          minSpacingMs: config.jupiterApiKey ? 1_100 : 2_100,
          maxCalls,
          log,
          now,
        }),
      }),
    market: (budget) =>
      createGeckoTerminalProvider({
        http,
        tier: config.market.tier,
        apiKey: config.market.apiKey,
        maxBatchSize: config.market.multiBatchSize,
        now,
        gate: createD1RateGate(env.DB, {
          provider: GECKOTERMINAL_PROVIDER_ID,
          lane: `${GECKOTERMINAL_PROVIDER_ID}:${budget.lane}`,
          limitPerMinute: config.market.lanes[budget.lane],
          minSpacingMs: config.market.minSpacingMs,
          ...(config.market.dailyLanes ? { dailyLimit: config.market.dailyLanes[budget.lane] } : {}),
          ...(budget.maxCalls !== undefined ? { maxCalls: budget.maxCalls } : {}),
          ...(budget.waitUntil !== undefined ? { waitUntil: budget.waitUntil } : {}),
          log,
          now,
        }),
      }),
  };
}

const JOBS: Record<JobName, (ctx: JobContext) => Promise<Record<string, unknown>>> = {
  'market-tick': async (ctx) => {
    // Bootstrap: a fresh deployment has no assets until the first source sync.
    const synced = await ctx.db
      .prepare(`SELECT last_success, last_attempt FROM source_sync_state WHERE source_id = 'job:source-sync'`)
      .first<{ last_success: number | null; last_attempt: number | null }>();
    const attemptInFlight = synced?.last_attempt !== null && synced?.last_attempt !== undefined && ctx.now() - synced.last_attempt < 10 * 60_000;
    if (!synced?.last_success) {
      // Until the universe exists every mint looks unknown, so screening pools
      // now would only create spurious candidates. Bootstrap first.
      if (attemptInFlight) return { skipped: 'bootstrap source sync in progress' };
      ctx.log.info('market_tick.bootstrap_source_sync', {});
      const sync = await runJob(ctx, 'source-sync');
      if (!sync.ok) return { skipped: 'bootstrap source sync failed' };
    }
    return runMarketTick(ctx);
  },
  'source-sync': async (ctx) => {
    const report = await syncRwaSources(ctx);
    const enrichment = await enrichPools(ctx, { limit: 100, includeRefresh: true });
    const transferFees = await inspectTransferFees(ctx);
    return { ...report, enrichment, transferFees };
  },
  reconcile: (ctx) => runReconcile(ctx),
  housekeeping: (ctx) => runHousekeeping(ctx),
};

export async function runJob(ctx: JobContext, name: JobName): Promise<JobResult> {
  const started = ctx.now();
  const t0 = Date.now();
  const jobId = `job:${name}`;
  try {
    await recordAttempt(ctx.db, jobId, 'job', JOB_LABELS[name], started);
    const stats = await JOBS[name](ctx);
    const durationMs = Date.now() - t0;
    // A job that ran but whose provider calls failed is "degraded", not healthy.
    const providerProblem = stats['providerHealth'] === 'failing' || stats['stopped'] === 'rate_limited' || stats['stopped'] === 'error';
    await recordSuccess(ctx.db, jobId, 'job', JOB_LABELS[name], started, { ...stats, durationMs }, providerProblem ? 'degraded' : 'healthy');
    ctx.log.info('job.completed', { job: name, durationMs, ...stats });
    return { job: name, ok: true, durationMs, stats };
  } catch (err) {
    const durationMs = Date.now() - t0;
    const error = errorMessage(err);
    ctx.log.error('job.failed', { job: name, durationMs, error });
    try {
      await recordFailure(ctx.db, jobId, 'job', JOB_LABELS[name], started, error);
    } catch {
      // Database unavailable: nothing more we can record.
    }
    return { job: name, ok: false, durationMs, stats: {}, error };
  }
}

export async function runScheduled(env: Env, cron: string): Promise<JobResult[]> {
  const jobs = CRON_JOBS[cron];
  const ctx = createJobContext(env);
  if (!jobs) {
    ctx.log.warn('cron.unknown', { cron });
    return [];
  }
  const results: JobResult[] = [];
  for (const job of jobs) results.push(await runJob(ctx, job));
  return results;
}
