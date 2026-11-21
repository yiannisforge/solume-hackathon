/**
 * Underlying research capture job (every 5 minutes from the minute cron): asks the
 * LiveMarket object to snapshot every mapped asset against its underlying
 * reference into D1, and records the job's health like any other job. A failure
 * here is logged and recorded; it can never affect the live Markets path.
 */
import { recordAttempt, recordFailure, recordSuccess } from '../db/sync-state';
import type { Env } from '../env';
import { loadConfig } from '../config';
import { createLogger, errorMessage } from '../lib/log';
import { LIVE_OBJECT_NAME } from '../live/durable';
import type { JobResult } from './context';

export const RESEARCH_JOB_ID = 'job:underlying-research';
export const RESEARCH_JOB_LABEL = 'Underlying research snapshots (5-minute)';

export async function runResearchJob(env: Env, now = Date.now()): Promise<JobResult> {
  const config = loadConfig(env);
  const log = createLogger(config.logLevel, { app: 'solume', job: 'underlying-research' });
  const t0 = Date.now();
  // Switched off or not configured: nothing to capture and nothing to record as a failure.
  if (!config.alpaca) return { job: 'underlying-research', ok: true, durationMs: 0, stats: { skipped: config.underlyingMarketData ? 'underlying market data not configured' : 'underlying market data switched off' } };
  try {
    await recordAttempt(env.DB, RESEARCH_JOB_ID, 'job', RESEARCH_JOB_LABEL, now);
    const result = await env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME)).researchTick();
    const stats: Record<string, unknown> = { ...result };
    const durationMs = Date.now() - t0;
    await recordSuccess(env.DB, RESEARCH_JOB_ID, 'job', RESEARCH_JOB_LABEL, now, { ...stats, durationMs }, result.ok ? 'healthy' : 'degraded');
    log.info('job.completed', { durationMs, ...stats });
    return { job: 'underlying-research', ok: true, durationMs, stats };
  } catch (err) {
    const durationMs = Date.now() - t0;
    const error = errorMessage(err);
    log.error('job.failed', { durationMs, error });
    try {
      await recordFailure(env.DB, RESEARCH_JOB_ID, 'job', RESEARCH_JOB_LABEL, now, error);
    } catch {
      // Database unavailable: nothing more to record.
    }
    return { job: 'underlying-research', ok: false, durationMs, stats: {}, error };
  }
}
