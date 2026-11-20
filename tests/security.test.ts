/**
 * Secret exposure and public-surface audit: no private key or token in any public
 * response; operational data only behind the owner token; retired internal UI
 * routes answer 404; the support configuration carries only public values.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { SupportConfigResponse } from '../src/shared/api-types';
import { createApp } from '../src/worker/api/app';
import { loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import worker, { RETIRED_UI_ROUTES } from '../src/worker/index';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { addr, liveCore, resetDb, rwaAsset, staticSource, testContext } from './helpers';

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
