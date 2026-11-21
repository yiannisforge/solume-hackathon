/**
 * Secret exposure and public-surface audit: no private key or token in any public
 * response; operational data only behind the owner token; retired internal UI
 * routes answer 404; the support configuration carries only public values.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SupportConfigResponse } from '../src/shared/api-types';
import { MAX_URL_LENGTH, OWNER_PATH, SECURITY_HEADERS, createApp, normalizePath } from '../src/worker/api/app';
import { loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import worker, { RETIRED_UI_ROUTES } from '../src/worker/index';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { persistLiveUniverse } from '../src/worker/services/live-persist';
import { USDC, addr, count, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { recomputeSummaries } from '../src/worker/services/summaries';

const SECRETS = {
  JUPITER_API_KEY: 'jup-sk-SECRET-0001',
  TOKENS_XYZ_API_KEY: 'txyz-SECRET-0002',
  ADMIN_TOKEN: 'admin-SECRET-0003',
  HELIUS_API_KEY_1: 'helius-SECRET-0004',
  SOLANA_RPC_URL: 'https://rpc.example/private-SECRET-0006',
  ALPACA_API_KEY_ID: 'alpaca-key-SECRET-0007',
  ALPACA_API_SECRET_KEY: 'alpaca-secret-SECRET-0008',
};
const PUBLIC = { SUPPORT_STRIPE_URL: 'https://buy.stripe.com/test_9AQabc123', SUPPORT_SOLANA_ADDRESS: addr('support-wallet') };
const withSecrets = { ...env, ...SECRETS, ...PUBLIC } as unknown as Env;
const app = createApp({ live: () => liveCore() });

const leaks = (text: string) => Object.values(SECRETS).filter((s) => text.includes(s));

beforeEach(resetDb);

describe('API-key / secret exposure', () => {
  it('no public response (body or headers) contains a configured secret; the support config is the only public configuration', async () => {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(addr('sec-ttwo'), 'TTWO')])] });
    await syncRwaSources(ctx);
    const auth = { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` };
    const publicPaths = ['/api/health', '/api/assets?timeframe=1h&markets=all', `/api/assets/${addr('sec-ttwo')}`, `/api/assets/${addr('sec-ttwo')}/pools`, '/api/filters', '/api/support', '/api/markets/status', '/api/nope', '/api/assets?timeframe=7d'];
    for (const path of publicPaths) {
      const res = await app.request(path, {}, withSecrets);
      const body = await res.text();
      expect(leaks(body), path).toEqual([]);
      expect(leaks([...res.headers.entries()].map(([k, v]) => `${k}:${v}`).join('\n')), path).toEqual([]);
      expect(body, path).not.toMatch(/HELIUS_API_KEY|ADMIN_TOKEN|JUPITER_API_KEY|TOKENS_XYZ_API_KEY|ALPACA_API|APCA-API|"env"/);
    }
    // Owner responses carry aggregates and labels, never key material either.
    for (const path of ['/api/status', '/api/candidates']) {
      const res = await app.request(path, { headers: auth }, withSecrets);
      expect(res.status, path).toBe(200);
      expect(leaks(await res.text()), path).toEqual([]);
    }
    const support = (await (await app.request('/api/support', {}, withSecrets)).json()) as SupportConfigResponse;
    expect(support).toEqual({ stripeUrl: PUBLIC.SUPPORT_STRIPE_URL, solanaAddress: PUBLIC.SUPPORT_SOLANA_ADDRESS, usdcMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', label: 'Solume', message: 'Support Solume' });
  });

  it('operational endpoints are owner-only: 404 without a configured token, 401 without / with a wrong bearer token', async () => {
    for (const path of ['/api/status', '/api/candidates', '/api/live/onchain', '/api/live/diagnostics', '/api/underlying/diagnostics']) {
      expect((await app.request(path, {}, env)).status, `${path} (no ADMIN_TOKEN)`).toBe(404);
      expect((await app.request(path, {}, withSecrets)).status, `${path} (no bearer)`).toBe(401);
      expect((await app.request(path, { headers: { authorization: 'Bearer wrong' } }, withSecrets)).status, `${path} (wrong bearer)`).toBe(401);
    }
    expect((await app.request('/api/admin/jobs/housekeeping', { method: 'POST' }, withSecrets)).status).toBe(401);
    expect((await app.request('/api/admin/live/restart', { method: 'POST' }, env)).status).toBe(404);
  });

  it('retired internal UI routes (/status, /candidates) are 404 at the Worker, before the SPA fallback', async () => {
    for (const path of ['/status', '/candidates', '/status/', '/candidates/']) {
      expect(RETIRED_UI_ROUTES.test(path), path).toBe(true);
      const res = await worker.fetch(new Request(`https://solume.example${path}`) as never, withSecrets, {} as ExecutionContext);
      expect(res.status, path).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(RETIRED_UI_ROUTES.test('/about')).toBe(false);
    expect(RETIRED_UI_ROUTES.test('/support')).toBe(false);
    expect(RETIRED_UI_ROUTES.test('/')).toBe(false);
  });

  it('support configuration accepts only a Stripe hosted Payment Link and a well-formed Solana address (never used as a secret)', () => {
    const base = { DB: env.DB } as unknown as Env;
    expect(loadConfig({ ...base, ...PUBLIC }).support).toEqual({ stripeUrl: PUBLIC.SUPPORT_STRIPE_URL, solanaAddress: PUBLIC.SUPPORT_SOLANA_ADDRESS });
    expect(loadConfig({ ...base, SUPPORT_STRIPE_URL: 'https://evil.example/pay', SUPPORT_SOLANA_ADDRESS: 'not-an-address' }).support).toEqual({ stripeUrl: null, solanaAddress: null });
    expect(loadConfig({ ...base, SUPPORT_STRIPE_URL: 'https://donate.stripe.com/abc_DEF-123' }).support.stripeUrl).toBe('https://donate.stripe.com/abc_DEF-123');
    expect(loadConfig(base).support).toEqual({ stripeUrl: null, solanaAddress: null });
  });
});

describe('Owner-route authorisation cannot be bypassed by path spelling or method', () => {
  const OWNER = addr('sec-ttwo');
  const spellings = ['/api/status', '/api/status/', '/api//status', '/api/./status', '/api/x/../status', '/api/%73tatus', '/api/status%0A', '/api/candidates?status=candidate', '/api/live/onchain', '/api/live/diagnostics', '/api/live/meteora-ohlcv?pool=x', '/api/underlying/diagnostics', '/api/admin/jobs/housekeeping', '/api/admin/live/restart'];

  it('normalizePath resolves encoded, doubled and dot segments and rejects control characters', () => {
    expect(normalizePath('/api/%73tatus')).toBe('/api/status');
    expect(normalizePath('/api//status/')).toBe('/api/status');
    expect(normalizePath('/api/x/../status')).toBe('/api/status');
    expect(normalizePath('/api/status%0A')).toBeNull();
    expect(normalizePath('/api/%ZZ')).toBeNull();
    for (const p of ['/api/status', '/api/candidates', '/api/live/onchain', '/api/live/diagnostics', '/api/live/meteora-ohlcv', '/api/underlying/diagnostics', '/api/admin', '/api/admin/jobs/x']) expect(OWNER_PATH.test(p), p).toBe(true);
    for (const p of ['/api/assets', '/api/statuses', '/api/live', '/api/health', '/api/config', '/api/support', '/api/markets/status']) expect(OWNER_PATH.test(p), p).toBe(false);
  });

  it('every spelling of an owner route fails closed: 404 without a configured token, 401 without the bearer, never a body', async () => {
    for (const path of spellings) {
      for (const method of ['GET', 'HEAD', 'POST', 'OPTIONS', 'PUT']) {
        const unset = await app.request(path, { method }, env);
        expect([400, 404], `${method} ${path} (no ADMIN_TOKEN)`).toContain(unset.status);
        const set = await app.request(path, { method }, withSecrets);
        expect([400, 401], `${method} ${path} (no bearer)`).toContain(set.status);
        expect(await set.text()).not.toMatch(/generatedAt|counts|sources|mappings/);
      }
    }
    expect(OWNER).toBeTruthy();
  });

  it('security headers are on every /api response, including errors, and live GETs are no-store', async () => {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(addr('sec-ttwo'), 'TTWO')])] });
    await syncRwaSources(ctx);
    const cases: [string, RequestInit, number[]][] = [
      ['/api/health', {}, [200]],
      ['/api/assets?timeframe=1h&markets=all', {}, [200]],
      ['/api/nope', {}, [404]],
      ['/api/assets?timeframe=7d', {}, [400]],
      ['/api/health', { method: 'POST' }, [405]],
      ['/api/status', {}, [404]],
      ['/api/status%0A', {}, [400]],
    ];
    for (const [path, init, statuses] of cases) {
      const res = await app.request(path, init, env);
      expect(statuses, path).toContain(res.status);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(k), `${path} ${k}`).toBe(v);
      expect(res.headers.get('strict-transport-security')).toMatch(/max-age=\d+/);
      if (res.status === 200 && path.startsWith('/api/assets')) expect(res.headers.get('cache-control')).toBe('no-store');
      if (res.status !== 200) expect(res.headers.get('cache-control')).toBe('no-store');
    }
  });

  it('over-long URLs are refused before any work (414)', async () => {
    const res = await app.request(`/api/assets?search=${'a'.repeat(MAX_URL_LENGTH)}`, {}, env);
    expect(res.status).toBe(414);
  });

  it('PUBLIC_ACCESS=off pauses the public API (503, retry-after) while owner routes keep working', async () => {
    const paused = { ...withSecrets, PUBLIC_ACCESS: 'off' } as unknown as Env;
    for (const path of ['/api/health', '/api/assets?timeframe=1h', '/api/filters', '/api/support', '/api/config', '/api/markets/status']) {
      const res = await app.request(path, {}, paused);
      expect(res.status, path).toBe(503);
      expect(res.headers.get('retry-after')).toBe('300');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('maintenance');
    }
    const owner = await app.request('/api/status', { headers: { authorization: `Bearer ${SECRETS.ADMIN_TOKEN}` } }, paused);
    expect(owner.status).toBe(200);
    const anon = await app.request('/api/status', {}, paused);
    expect(anon.status).toBe(401);
  });
});

describe('Public requests write nothing to D1; the market tick persists what the live service learnt', () => {
  it('a visitor request leaves pools, discovery events and market state untouched even when the live service reports a new pool', async () => {
    const TTWO = addr('persist-ttwo');
    const NEW = addr('persist-new-pool');
    const KNOWN = addr('persist-known-pool');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO')])] });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [pool(KNOWN, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 }))], { via: 'reconciliation', backfill: () => true });
    await recomputeSummaries(ctx, [TTWO]);
    // The live service's central pass lists the known pool and a second Meteora pool that D1 has never seen.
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
    const live = createApp({ live: () => core });
    const before = { pools: await count('pools'), events: await count('discovery_events'), state: await count('pool_market_state') };
    const res = await live.request(`/api/assets/${TTWO}/pools?timeframe=1h&markets=all`, {}, env);
    expect(res.status).toBe(200);
    await live.request('/api/assets?timeframe=1h&markets=all', {}, env);
    await new Promise((r) => setTimeout(r, 30));
    expect({ pools: await count('pools'), events: await count('discovery_events'), state: await count('pool_market_state') }).toEqual(before);
    // The cron's bounded pass stores it (structure only), from the same cached live values.
    const stored = await persistLiveUniverse(ctx, core, [TTWO]);
    expect(stored).toMatchObject({ assets: 1, discovered: 1 });
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
  });
});
