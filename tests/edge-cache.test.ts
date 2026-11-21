/**
 * Shared edge cache in front of the public GET routes: identical polls within the TTL cost one live read, the client
 * keeps receiving the live routes' no-store, owner routes and errors are never cached, EDGE_CACHE=off bypasses it.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { CACHE_HEADER, createApp } from '../src/worker/api/app';
import type { Env } from '../src/worker/env';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { addr, liveCore, resetDb, rwaAsset, staticSource, testContext } from './helpers';

beforeEach(resetDb);

function countingApp() {
  let liveCalls = 0;
  const core = liveCore();
  const original = core.request.bind(core);
  core.request = async (req) => {
    liveCalls++;
    return original(req);
  };
  return { app: createApp({ live: () => core }), calls: () => liveCalls };
}

const on = { ...env, EDGE_CACHE: 'on' } as unknown as Env;
const off = { ...env, EDGE_CACHE: 'off' } as unknown as Env;
/** Unique values of a parameter the route reads (keys are canonical: unknown parameters do not separate entries); the Workers cache persists across tests of one run. */
const uniq = () => `search=${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe('edge cache', () => {
  it('identical public GETs within the TTL are served once from the live service; the client still gets no-store', async () => {
    const { app, calls } = countingApp();
    const path = `/api/assets?timeframe=1h&markets=all&${uniq()}`;
    const first = await app.request(path, {}, on);
    expect(first.status).toBe(200);
    expect(first.headers.get(CACHE_HEADER)).toBe('miss');
    expect(first.headers.get('cache-control')).toBe('no-store');
    const second = await app.request(path, {}, on);
    expect(second.status).toBe(200);
    expect(second.headers.get(CACHE_HEADER)).toBe('hit');
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(second.headers.get('x-solume-client-cache')).toBeNull();
    expect(second.headers.get('x-content-type-options')).toBe('nosniff');
    expect(await second.json()).toEqual(await first.json());
    expect(calls()).toBe(1);
    // A different query string is a different key.
    const third = await app.request(`/api/assets?timeframe=1h&markets=all&${uniq()}`, {}, on);
    expect(third.headers.get(CACHE_HEADER)).toBe('miss');
    expect(calls()).toBe(2);
  });

  it('structural routes cache too, with their own client cache headers preserved', async () => {
    const { app } = countingApp();
    // Parameter-less routes have one key each; another test may already have warmed it, so only the second request is asserted.
    const status = '/api/markets/status';
    const a = await app.request(status, {}, on);
    const b = await app.request(status, {}, on);
    expect(['miss', 'hit']).toContain(a.headers.get(CACHE_HEADER));
    expect(b.headers.get(CACHE_HEADER)).toBe('hit');
    expect(b.headers.get('cache-control')).toBe('public, max-age=15');
    const config = '/api/config';
    await app.request(config, {}, on);
    const c2 = await app.request(config, {}, on);
    expect(c2.headers.get(CACHE_HEADER)).toBe('hit');
    expect(c2.headers.get('cache-control')).toBe('no-store');
  });

  it('errors are not cached; owner routes never pass through the cache; EDGE_CACHE=off bypasses it', async () => {
    const { app, calls } = countingApp();
    const missing = `/api/assets/${addr('nobody')}?timeframe=1h`;
    expect((await app.request(missing, {}, on)).status).toBe(404);
    const again = await app.request(missing, {}, on);
    expect(again.status).toBe(404);
    expect(again.headers.get(CACHE_HEADER)).toBeNull();
    // Owner route: two authenticated requests, two live reads, no cache header.
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(addr('cache-ttwo'), 'TTWO')])] });
    await syncRwaSources(ctx);
    const owner = { ...on, ADMIN_TOKEN: 'tok' } as unknown as Env;
    const deltas: number[] = [];
    const statusPath = '/api/status';
    for (let i = 0; i < 2; i++) {
      const before = calls();
      const res = await app.request(statusPath, { headers: { authorization: 'Bearer tok' } }, owner);
      expect(res.status).toBe(200);
      expect(res.headers.get(CACHE_HEADER)).toBeNull();
      deltas.push(calls() - before);
    }
    expect(deltas[0]).toBeGreaterThan(0);
    expect(deltas[1]).toBe(deltas[0]); // the second identical request did the same live work: nothing was cached
    // Off: every request reaches the live service.
    const path = `/api/assets?timeframe=1h&markets=all&${uniq()}`;
    const start = calls();
    const r1 = await app.request(path, {}, off);
    const afterFirst = calls() - start;
    const r2 = await app.request(path, {}, off);
    expect([r1.headers.get(CACHE_HEADER), r2.headers.get(CACHE_HEADER)]).toEqual(['off', 'off']);
    expect(afterFirst).toBeGreaterThan(0);
    expect(calls() - start).toBe(2 * afterFirst); // the second request repeated every live read
  });
});
