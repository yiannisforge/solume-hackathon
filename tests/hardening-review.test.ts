/**
 * Adversarial review of the launch-hardening branch: cache-key canonicalisation and fragmentation, owner responses
 * never entering the shared cache under any spelling, the maintenance switch with a warm cache and with the cron,
 * unusual methods on owner routes, cron-persistence overlap / failure / recovery, manual-refresh bypass, 429 shape.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { CACHE_HEADER, CACHE_PARAMS, REFRESH_HEADER, cacheKeyUrl, createApp } from '../src/worker/api/app';
import type { Env } from '../src/worker/env';
import { runMarketTick } from '../src/worker/jobs/market-tick';
import { persistLiveUniverse } from '../src/worker/services/live-persist';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { USDC, addr, count, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';

beforeEach(resetDb);

const on = { ...env, EDGE_CACHE: 'on' } as unknown as Env;
const uniq = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`;

function countingApp() {
  let liveCalls = 0;
  const core = liveCore();
  const original = core.request.bind(core);
  core.request = async (req) => {
    liveCalls++;
    return original(req);
  };
  return { app: createApp({ live: () => core }), core, calls: () => liveCalls };
}

describe('cache keys', () => {
  it('canonical key: only the route parameters, sorted, empty dropped; junk and reordering cannot fragment or select an entry', () => {
    const base = 'https://solume.fun/api/assets';
    expect(cacheKeyUrl(`${base}?sort=volume&timeframe=1h`, CACHE_PARAMS.assets)).toBe(`${base}?sort=volume&timeframe=1h`);
    expect(cacheKeyUrl(`${base}?timeframe=1h&sort=volume`, CACHE_PARAMS.assets)).toBe(`${base}?sort=volume&timeframe=1h`);
    expect(cacheKeyUrl(`${base}?timeframe=1h&sort=volume&junk=${Math.random()}&utm_source=x&Timeframe=5m`, CACHE_PARAMS.assets)).toBe(`${base}?sort=volume&timeframe=1h`);
    expect(cacheKeyUrl(`${base}?timeframe=1h&search=`, CACHE_PARAMS.assets)).toBe(`${base}?timeframe=1h`);
    expect(cacheKeyUrl(`${base}?timeframe=5m`, CACHE_PARAMS.assets)).not.toBe(cacheKeyUrl(`${base}?timeframe=1h`, CACHE_PARAMS.assets));
    expect(cacheKeyUrl('https://solume.fun/api/filters?anything=1', CACHE_PARAMS.none)).toBe('https://solume.fun/api/filters');
    // Every parameter a handler reads is in the whitelist (a response-affecting parameter outside it would be a bug).
    expect(CACHE_PARAMS.pools).toEqual(['timeframe', 'dex', 'minFees']);
    expect(CACHE_PARAMS.asset).toEqual(['timeframe']);
  });

  it('junk parameters and parameter order share one cached answer; a whitelisted parameter change is a new entry', async () => {
    const { app, calls } = countingApp();
    const tag = uniq();
    const a = await app.request(`/api/assets?timeframe=1h&markets=all&search=${tag}`, {}, on);
    const b = await app.request(`/api/assets?markets=all&search=${tag}&timeframe=1h&junk=${uniq()}`, {}, on);
    const c = await app.request(`/api/assets?search=${tag}&timeframe=1h&markets=all&utm_campaign=x`, {}, on);
    expect([a.headers.get(CACHE_HEADER), b.headers.get(CACHE_HEADER), c.headers.get(CACHE_HEADER)]).toEqual(['miss', 'hit', 'hit']);
    expect(calls()).toBe(1);
    const d = await app.request(`/api/assets?timeframe=6h&markets=all&search=${tag}`, {}, on);
    expect(d.headers.get(CACHE_HEADER)).toBe('miss');
    expect(calls()).toBe(2);
    // The cached body is byte-identical, so generatedAt / freshUntil travel unchanged: freshness is judged by the client's clock, never reset by the cache.
    expect(await b.text()).toBe(await a.text());
  });

  it('a manual refresh bypasses the shared copy and renews it for everyone', async () => {
    const { app, calls } = countingApp();
    const path = `/api/assets?timeframe=1h&markets=all&search=${uniq()}`;
    await app.request(path, {}, on);
    const manual = await app.request(path, { headers: { [REFRESH_HEADER]: '1' } }, on);
    expect(manual.headers.get(CACHE_HEADER)).toBe('bypass');
    expect(manual.headers.get('cache-control')).toBe('no-store');
    expect(calls()).toBe(2);
    const after = await app.request(path, {}, on);
    expect(after.headers.get(CACHE_HEADER)).toBe('hit');
    expect(calls()).toBe(2);
  });
});

describe('owner responses and the public cache', () => {
  const OWNER = addr('rev-ttwo');
  async function seeded() {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(OWNER, 'TTWO')])] });
    await syncRwaSources(ctx);
    return ctx;
  }

  it('no owner route spelling is cached, and an unauthenticated spelling learns nothing even when the owner just fetched it', async () => {
    await seeded();
    const { app } = countingApp();
    const owner = { ...on, ADMIN_TOKEN: 'tok' } as unknown as Env;
    const auth = { authorization: 'Bearer tok' };
    for (const path of ['/api/status', '/api/%73tatus', '/api//status', '/api/assets/../status', '/api/candidates', '/api/live/diagnostics']) {
      const ok = await app.request(path, { headers: auth }, owner);
      expect([200, 404], path).toContain(ok.status); // 404: Hono does not route the doubled slash (still owner-only first)
      expect(ok.headers.get(CACHE_HEADER), path).toBeNull();
      expect(ok.headers.get('cache-control')).toBe('no-store');
      const anon = await app.request(path, {}, owner);
      expect(anon.status, path).toBe(401);
      expect(await anon.text()).not.toMatch(/generatedAt|counts|sources|coverage/);
    }
  });

  it('unusual methods on owner routes fail closed too', async () => {
    const { app } = countingApp();
    const owner = { ...env, ADMIN_TOKEN: 'tok' } as unknown as Env;
    for (const method of ['HEAD', 'DELETE', 'PATCH', 'TRACE', 'PROPFIND']) {
      for (const path of ['/api/status', '/api/admin/jobs/housekeeping', '/api/admin/live/restart']) {
        const res = await app.request(path, { method }, owner);
        expect([401, 404, 405], `${method} ${path}`).toContain(res.status);
        const unset = await app.request(path, { method }, env);
        expect([404, 405], `${method} ${path} (no token)`).toContain(unset.status);
      }
    }
  });

  it('PUBLIC_ACCESS=off answers 503 even for a request whose cached copy is warm, and the cron persistence keeps running', async () => {
    const ctx = await seeded();
    const { app, core } = countingApp();
    const path = `/api/assets?timeframe=1h&markets=all&search=${uniq()}`;
    expect((await app.request(path, {}, on)).headers.get(CACHE_HEADER)).toBe('miss');
    expect((await app.request(path, {}, on)).headers.get(CACHE_HEADER)).toBe('hit');
    const paused = { ...on, PUBLIC_ACCESS: 'off' } as unknown as Env;
    const res = await app.request(path, {}, paused);
    expect(res.status).toBe(503);
    expect(res.headers.get(CACHE_HEADER)).toBeNull();
    // Background work does not consult the switch: the market tick's structure pass runs as before.
    const tick = await runMarketTick({ ...ctx, config: { ...ctx.config, publicAccess: false }, live: core, poolSources: [] });
    expect(tick['livePersist']).toMatchObject({ assets: 1 });
  });
});

describe('cron persistence: overlap, failure, recovery', () => {
  const TTWO = addr('cron-ttwo');
  const KNOWN = addr('cron-known');
  const NEW = addr('cron-new');
  async function seeded() {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO')])] });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [pool(KNOWN, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 }))], { via: 'reconciliation', backfill: () => true });
    await recomputeSummaries(ctx, [TTWO]);
    const fetchFn = dexApis({
      dlmm: {
        [TTWO]: [
          meteoraPoolJson({ address: KNOWN, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 100, '24h': 1_000 }, tvl: 10_000 }),
          meteoraPoolJson({ address: NEW, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 500, '24h': 5_000 }, tvl: 20_000 }),
        ],
      },
    });
    const core = liveCore({ fetchFn });
    await core.runCentralJobs(['meteora']);
    return { ctx, core };
  }

  it('overlapping passes store the discovered pool once and neither throws; a missed tick loses nothing (the list waits)', async () => {
    const { ctx, core } = await seeded();
    // "Missed" ticks: several visitor requests in between consume nothing.
    const app = createApp({ live: () => core });
    for (let i = 0; i < 3; i++) expect((await app.request(`/api/assets/${TTWO}/pools?timeframe=1h`, {}, env)).status).toBe(200);
    expect(await count('pools', 'address = ?1', NEW)).toBe(0);
    const [a, b] = await Promise.all([persistLiveUniverse(ctx, core, [TTWO]), persistLiveUniverse(ctx, core, [TTWO])]);
    expect(a.error ?? b.error).toBeUndefined();
    expect(a.discovered + b.discovered).toBeGreaterThanOrEqual(1);
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
    // The next pass has nothing new and changes nothing.
    expect(await persistLiveUniverse(ctx, core, [TTWO])).toMatchObject({ assets: 1, discovered: 0 });
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
  });

  it('a live-service failure is reported, never thrown, and the pass recovers on the next tick', async () => {
    const { ctx, core } = await seeded();
    const original = core.request.bind(core);
    let fail = true;
    core.request = async (req) => {
      if (fail) throw new Error('Durable Object overloaded');
      return original(req);
    };
    const failed = await persistLiveUniverse(ctx, core, [TTWO]);
    expect(failed).toMatchObject({ assets: 1, discovered: 0, error: 'Durable Object overloaded' });
    expect(await count('pools', 'address = ?1', NEW)).toBe(0);
    fail = false;
    expect(await persistLiveUniverse(ctx, core, [TTWO])).toMatchObject({ discovered: 1 });
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
  });

  it('after a restart (fresh object) the central pass rediscovers a pool D1 does not hold yet, so nothing is lost for good', async () => {
    const { ctx, core } = await seeded();
    // The first object learnt NEW but was replaced before a tick persisted it: a fresh object lists it again.
    const fresh = liveCore({ fetchFn: dexApis({ dlmm: { [TTWO]: [meteoraPoolJson({ address: KNOWN, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 100, '24h': 1_000 }, tvl: 10_000 }), meteoraPoolJson({ address: NEW, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 500, '24h': 5_000 }, tvl: 20_000 })] } }) });
    await fresh.runCentralJobs(['meteora']);
    expect(core).toBeTruthy();
    expect(await persistLiveUniverse(ctx, fresh, [TTWO])).toMatchObject({ discovered: 1 });
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
  });
});

describe('manual-refresh bypass', () => {
  it('is rate-limited like any other request and causes no upstream provider request (the live service only serves its cache)', async () => {
    const TTWO = addr('bypass-ttwo');
    const KNOWN = addr('bypass-known');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO')])] });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [pool(KNOWN, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 }))], { via: 'reconciliation', backfill: () => true });
    await recomputeSummaries(ctx, [TTWO]);
    const upstream: string[] = [];
    const core = liveCore({ fetchFn: dexApis({ dlmm: { [TTWO]: [meteoraPoolJson({ address: KNOWN, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 100, '24h': 1_000 }, tvl: 10_000 })] } }, upstream) });
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false; // the harness must not run the central jobs on our behalf during the requests below
    const app = createApp({ live: () => core });
    const before = upstream.length;
    const headers = { [REFRESH_HEADER]: '1', 'cf-connecting-ip': '203.0.113.50' };
    for (const path of [`/api/assets?timeframe=1h&markets=all`, `/api/assets/${TTWO}?timeframe=1h`, `/api/assets/${TTWO}/pools?timeframe=1h`]) {
      const res = await app.request(path, { headers }, on);
      expect(res.status, path).toBe(200);
      expect(res.headers.get(CACHE_HEADER), path).toBe('bypass');
    }
    expect(upstream.length).toBe(before); // Meteora / Jupiter were not called by any request, bypass or not
    // The limiter runs before the cache: a bypass from a limited client is a 429 like any other request.
    const limited = { ...on, API_RL: { limit: async () => ({ success: false }) } } as unknown as Env;
    expect((await app.request('/api/assets?timeframe=1h', { headers }, limited)).status).toBe(429);
  });
});

describe('429 shape', () => {
  it('a limited response is small, no-store, carries retry-after and the security headers, and never reaches the live service', async () => {
    const { app, calls } = countingApp();
    const limited = { ...env, API_RL: { limit: async () => ({ success: false }) } } as unknown as Env;
    const res = await app.request('/api/assets?timeframe=1h', { headers: { 'cf-connecting-ip': '198.51.100.7' } }, limited);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('10');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect((await res.text()).length).toBeLessThan(200);
    expect(calls()).toBe(0);
  });
});
