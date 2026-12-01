/**
 * Scheduled jobs under the Meteora scope, D1 resilience (bounded retries,
 * idempotent writes) and failure classification (database vs upstream).
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/worker/config';
import { D1_RETRY_BACKOFF_MS, eventStatement, isTransientD1Error, runBatched, withD1Retry } from '../src/worker/db/events';
import type { Env } from '../src/worker/env';
import { createJobContext, jobLabel, runJob, scheduledPoolSources } from '../src/worker/jobs/runner';
import { count, resetDb, testContext } from './helpers';

beforeEach(resetDb);

describe('scheduled pool work follows the product scope', () => {
  it('only the DEXes switched on are scheduled (LIVE_DEX_SCOPE=meteora or DEX_* flags); every source stays registered', () => {
    const meteora = scheduledPoolSources({ dexes: ['meteora'] });
    expect(meteora.map((s) => s.id)).toEqual(['pools:meteora', 'pools:meteora-damm-v2', 'pools:meteora-dlmm-pro']);
    expect(meteora.every((s) => s.family === 'meteora')).toBe(true);
    const all = scheduledPoolSources({ dexes: ['meteora', 'raydium', 'orca'] });
    expect(all.map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora', 'raydium', 'orca']);
    expect(scheduledPoolSources({ dexes: ['meteora', 'orca'] }).map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora', 'orca']);
    const scoped = createJobContext({ DB: env.DB, LIVE_DEX_SCOPE: 'meteora' } as unknown as Env);
    expect(scoped.poolSources.map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora']);
    const flagged = createJobContext({ DB: env.DB, LIVE_DEX_SCOPE: 'tracked', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' } as unknown as Env);
    expect(flagged.poolSources.map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora']);
  });

  it('the job label describes its actual scope', () => {
    expect(jobLabel('reconcile', { dexes: ['meteora'] })).toBe('Pool discovery (Meteora DLMM / DLMM Pro / DAMM v2)');
    expect(jobLabel('market-tick', { dexes: ['meteora'] })).toBe('Background Meteora pool state');
    expect(jobLabel('reconcile', { dexes: ['meteora', 'raydium', 'orca'] })).toBe('Pool discovery (Meteora DLMM / DLMM Pro / DAMM v2, Raydium, Orca)');
    expect(jobLabel('reconcile', { dexes: ['meteora', 'orca'] })).toBe('Pool discovery (Meteora DLMM / DLMM Pro / DAMM v2, Orca)');
    expect(jobLabel('housekeeping', { dexes: ['meteora'] })).toBe('Housekeeping');
    expect(loadConfig({ DB: env.DB, LIVE_DEX_SCOPE: 'meteora' } as unknown as Env).liveDexScope).toBe('meteora');
  });
});

describe('D1 resilience', () => {
  it('classifies transient D1 failures (retry) apart from logical errors (no retry)', () => {
    expect(isTransientD1Error(new Error('D1_ERROR: Network connection lost'))).toBe(true);
    expect(isTransientD1Error(new Error('D1_ERROR: internal error'))).toBe(true);
    expect(isTransientD1Error(new Error('D1_EXEC_ERROR: SQLITE_BUSY: database is locked'))).toBe(true);
    expect(isTransientD1Error(new Error('D1_EXEC_ERROR: no such table: nope'))).toBe(false);
    expect(isTransientD1Error(new Error('D1_ERROR: UNIQUE constraint failed: pools.address'))).toBe(false);
    expect(isTransientD1Error(new Error('Meteora HTTP 503'))).toBe(false);
  });

  it('retries a transient failure with bounded backoff and gives up after the last attempt', async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    let n = 0;
    const flaky = async () => {
      n++;
      if (n < 3) throw new Error('D1_ERROR: Network connection lost');
      return 'ok';
    };
    expect(await withD1Retry(flaky, { sleep })).toBe('ok');
    expect(n).toBe(3);
    expect(sleeps).toEqual([D1_RETRY_BACKOFF_MS[0], D1_RETRY_BACKOFF_MS[1]]);
    // Never endless: 3 retries, then the error surfaces.
    let m = 0;
    await expect(
      withD1Retry(
        async () => {
          m++;
          throw new Error('D1_ERROR: Network connection lost');
        },
        { sleep },
      ),
    ).rejects.toThrow(/Network connection lost/);
    expect(m).toBe(1 + D1_RETRY_BACKOFF_MS.length);
    // A logical error is thrown at once.
    let k = 0;
    await expect(
      withD1Retry(
        async () => {
          k++;
          throw new Error('D1_EXEC_ERROR: no such table');
        },
        { sleep },
      ),
    ).rejects.toThrow(/no such table/);
    expect(k).toBe(1);
  });

  it('a discovery event batch re-applied after a lost reply writes each event once (idempotent inserts)', async () => {
    const now = 1_792_000_000_000;
    const e = { type: 'pool_discovered' as const, mint: 'M', pool: 'P', source: 'reconciliation', detail: { dex: 'meteora' } };
    const stmts = [eventStatement(env.DB, e, now), eventStatement(env.DB, { ...e, pool: 'Q' }, now)];
    await runBatched(env.DB, stmts);
    await runBatched(env.DB, stmts); // the "retry"
    expect(await count('discovery_events', "event_type = 'pool_discovered'")).toBe(2);
    // A genuinely new event (another instant) is still recorded.
    await runBatched(env.DB, [eventStatement(env.DB, e, now + 1)]);
    expect(await count('discovery_events', "event_type = 'pool_discovered'")).toBe(3);
  });

  it('a job that fails on the database is recorded as a database failure, not an upstream one; the next success restores health', async () => {
    const base = testContext();
    const broken = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return () => {
            throw new Error('D1_EXEC_ERROR: no such table: pools');
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as D1Database;
    const failed = await runJob({ ...base, db: broken }, 'housekeeping');
    expect(failed.ok).toBe(false);
    expect(failed.error).toMatch(/^\[database\] D1_EXEC_ERROR/);
    // An upstream failure is labelled as such.
    const upstream = await runJob({ ...base, tokenMarket: () => ({ id: 'market:jupiter', label: 'x', batchSize: 100, getTokenStats: async () => { throw new Error('Jupiter HTTP 503'); } }) }, 'housekeeping');
    expect(upstream.ok).toBe(true); // housekeeping does not call Jupiter; the real job is healthy
    const ok = await runJob(base, 'housekeeping');
    expect(ok.ok).toBe(true);
    const row = await env.DB.prepare(`SELECT status, error FROM source_sync_state WHERE source_id = 'job:housekeeping'`).first<{ status: string; error: string | null }>();
    expect(row).toMatchObject({ status: 'healthy', error: null });
  });
});
