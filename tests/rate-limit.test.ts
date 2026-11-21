/**
 * Per-IP request ceilings (Workers rate-limit bindings): the right bucket per route, 429 with retry-after before any
 * live-service work, no limiting without the bindings, the real bindings present in the Workers runtime.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { HEAVY_PATH, RATE_LIMIT_RETRY_AFTER, createApp, rateLimitBucket } from '../src/worker/api/app';
import type { Env } from '../src/worker/env';
import { addr, liveCore, resetDb } from './helpers';

beforeEach(resetDb);

type Call = { key: string };
function stub(success: boolean, calls: Call[] = []): RateLimit & { calls: Call[] } {
  return {
    calls,
    async limit(opts: { key: string }) {
      calls.push({ key: opts.key });
      return { success };
    },
  } as unknown as RateLimit & { calls: Call[] };
}

describe('rate-limit buckets', () => {
  it('routes fall into the expected buckets', () => {
    const mint = addr('rl-mint');
    expect(rateLimitBucket('/api/health', false)).toBeNull();
    expect(rateLimitBucket('/api/assets', false)).toBe('api');
    expect(rateLimitBucket('/api/filters', false)).toBe('api');
    expect(rateLimitBucket(`/api/assets/${mint}`, false)).toBe('heavy');
    expect(rateLimitBucket(`/api/assets/${mint}/pools`, false)).toBe('heavy');
    expect(rateLimitBucket('/api/status', true)).toBe('admin');
    expect(HEAVY_PATH.test('/api/assets')).toBe(false);
  });

  it('a limited client gets 429 with retry-after before the live service is asked; others pass through', async () => {
    let liveCalls = 0;
    const core = liveCore();
    const original = core.request.bind(core);
    core.request = async (req) => {
      liveCalls++;
      return original(req);
    };
    const app = createApp({ live: () => core });
    const limited = stub(false);
    const open = stub(true);
    const mint = addr('rl-mint');
    const headers = { 'cf-connecting-ip': '203.0.113.9' };
    // Public reads limited: 429, no live call, counted under the client IP.
    const res = await app.request('/api/assets?timeframe=1h', { headers }, { ...env, API_RL: limited, API_RL_HEAVY: open, ADMIN_RL: open } as unknown as Env);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe(RATE_LIMIT_RETRY_AFTER);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('rate_limited');
    expect(limited.calls).toEqual([{ key: '203.0.113.9' }]);
    expect(liveCalls).toBe(0);
    // The heavy bucket is separate: assets list passes while the pools route is limited.
    const heavyLimited = stub(false);
    const e2 = { ...env, API_RL: open, API_RL_HEAVY: heavyLimited, ADMIN_RL: open } as unknown as Env;
    expect((await app.request('/api/assets?timeframe=1h', { headers }, e2)).status).toBe(200);
    expect((await app.request(`/api/assets/${mint}/pools?timeframe=1h`, { headers }, e2)).status).toBe(429);
    expect(heavyLimited.calls).toEqual([{ key: '203.0.113.9' }]);
    // Health is never limited; without any binding nothing is limited.
    expect((await app.request('/api/health', { headers }, { ...env, API_RL: limited } as unknown as Env)).status).toBe(200);
    expect((await app.request('/api/filters', { headers }, { ...env, API_RL: undefined } as unknown as Env)).status).toBe(200);
    // Owner routes use their own bucket, checked before authentication (a limited client learns nothing).
    const adminLimited = stub(false);
    const e3 = { ...env, API_RL: open, API_RL_HEAVY: open, ADMIN_RL: adminLimited, ADMIN_TOKEN: 'tok' } as unknown as Env;
    expect((await app.request('/api/status', { headers: { ...headers, authorization: 'Bearer tok' } }, e3)).status).toBe(429);
  });

  it('the real bindings exist in the Workers runtime and answer limit()', async () => {
    const e = env as unknown as Env;
    for (const b of [e.API_RL, e.API_RL_HEAVY, e.ADMIN_RL]) {
      expect(b).toBeDefined();
      expect(await b!.limit({ key: 'test' })).toMatchObject({ success: true });
    }
  });
});
