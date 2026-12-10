import { describe, expect, it } from 'vitest';
import { ProviderLimiter } from '../src/worker/lib/provider-limiter';
import { silentLogger } from '../src/worker/lib/log';
import { TOKEN_SCHEDULES, TokenScheduler } from '../src/worker/live/token-scheduler';
import type { TokenMarketProvider } from '../src/worker/providers/market/types';
import { addr } from './helpers';

describe('token schedule: a provider’s call group', () => {
  const run = async (grouped: boolean) => {
    const clock = { t: Date.UTC(2026, 11, 10) };
    const now = () => clock.t;
    const sleep = async (ms: number) => {
      clock.t += ms;
    };
    const mints = Array.from({ length: 150 }, (_, i) => addr(`group-${i}`));
    // Every third token is one the provider must read on each batch (50 of 150: they fit in one call of 100).
    const first = new Set(mints.filter((_, i) => i % 3 === 0));
    const batches: string[][] = [];
    const provider: TokenMarketProvider = {
      id: 'market:test',
      label: 'test',
      batchSize: 100,
      async getTokenStats(batch) {
        batches.push(batch);
        return [];
      },
      ...(grouped ? { callGroup: (mint: string) => (first.has(mint) ? 0 : 1) } : {}),
    };
    const limiter = new ProviderLimiter({ provider: 'coingecko', ratePerSec: 10, burst: 10, now, sleep });
    const scheduler = new TokenScheduler({ provider, providerKey: 'coingecko', schedule: TOKEN_SCHEDULES.coingecko, limiter, store: new Map(), log: silentLogger, now, configured: true });
    scheduler.setUniverse(mints.map((mint) => ({ mint, hasPools: true })));
    scheduler.setListed(mints);
    await scheduler.runSlice(clock.t + 5_000);
    return { batches, first };
  };

  it('puts the tokens of the first group in one call; every due token is still fetched', async () => {
    const { batches, first } = await run(true);
    expect(batches.map((b) => b.length)).toEqual([100, 50]);
    expect(batches[0]!.filter((m) => first.has(m)).length).toBe(50);
    expect(batches[1]!.filter((m) => first.has(m)).length).toBe(0);
    expect(new Set(batches.flat()).size).toBe(150);
  });

  it('changes nothing for a provider that names no group', async () => {
    const { batches, first } = await run(false);
    expect(batches.map((b) => b.length)).toEqual([100, 50]);
    expect(batches[1]!.filter((m) => first.has(m)).length).toBeGreaterThan(0);
  });
});
