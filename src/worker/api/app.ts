/**
 * Public read-only API (GET /api/*) plus one authenticated maintenance route.
 *
 *   collection (jobs/) ──► D1 ◄── read-model ◄── routes ◄── accessControl ◄── request
 *
 * Authentication/entitlements for a future paid tier slot into `accessControl`
 * without touching collection code.
 */
import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import type { ApiErrorBody, AssetDetailResponse } from '../../shared/api-types';
import { loadConfig } from '../config';
import { createJobContext, JOB_NAMES, runJob, type JobName } from '../jobs/runner';
import { createLogger, errorMessage } from '../lib/log';
import { createRwaSources } from '../providers/rwa/registry';
import { tokenLinks } from './links';
import { accessControl, tokensEqual } from './access';
import { getAsset, getAssetPools, getEvidence, getFilters, getStatus, getUniverse, listAssets, listCandidates, listNew, mapAssetItem } from './read-model';
import { assetListQuery, candidateListQuery, mintParam, newListingsQuery, timeframeQuery } from './schemas';
import { ApiError, type AppEnv } from './types';

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin',
};

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.join('.') || 'input';
    throw new ApiError(400, 'invalid_request', `${where}: ${issue?.message ?? 'invalid'}`);
  }
  return result.data;
}

const query = (c: Context<AppEnv>) => c.req.query();

export function createApp() {
  const app = new Hono<AppEnv>();

  app.use('/api/*', async (c, next) => {
    c.set('config', loadConfig(c.env));
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
    if (c.req.method === 'GET' && c.res.status === 200 && !c.res.headers.has('cache-control')) {
      c.header('cache-control', 'public, max-age=15');
    }
  });
  app.use('/api/*', accessControl);

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/assets', async (c) => {
    const q = parse(assetListQuery, query(c));
    return c.json(await listAssets(c.env.DB, q, c.get('config'), Date.now()));
  });

  app.get('/api/assets/:mint', async (c) => {
    const mint = parse(mintParam, c.req.param('mint'));
    const tf = parse(timeframeQuery, c.req.query('timeframe'));
    const config = c.get('config');
    const row = await getAsset(c.env.DB, mint);
    if (!row) throw new ApiError(404, 'not_found', 'Asset not found');
    const labels = new Map(createRwaSources(config).map((s) => [s.id, s.label]));
    labels.set('heuristic:pool-screen', 'Market-activity heuristics');
    const now = Date.now();
    const body: AssetDetailResponse = {
      asset: {
        ...mapAssetItem(row, tf, config, now),
        isin: row.isin,
        verificationSource: row.verification_source,
        verifiedAt: row.verified_at,
        links: tokenLinks(row.mint),
      },
      evidence: await getEvidence(c.env.DB, mint, labels),
      timeframe: tf,
    };
    return c.json(body);
  });

  app.get('/api/assets/:mint/pools', async (c) => {
    const mint = parse(mintParam, c.req.param('mint'));
    const tf = parse(timeframeQuery, c.req.query('timeframe'));
    const exists = await c.env.DB.prepare(`SELECT 1 AS x FROM assets WHERE mint = ?1`).bind(mint).first();
    if (!exists) throw new ApiError(404, 'not_found', 'Asset not found');
    return c.json(await getAssetPools(c.env.DB, mint, tf, c.get('config'), Date.now()));
  });

  app.get('/api/candidates', async (c) => {
    const q = parse(candidateListQuery, query(c));
    return c.json(await listCandidates(c.env.DB, q));
  });

  app.get('/api/new', async (c) => {
    const q = parse(newListingsQuery, query(c));
    return c.json(await listNew(c.env.DB, q.timeframe, c.get('config'), Date.now()));
  });

  app.get('/api/filters', async (c) => c.json(await getFilters(c.env.DB)));

  app.get('/api/universe', async (c) => {
    c.header('cache-control', 'public, max-age=600');
    return c.json(await getUniverse(c.env.DB));
  });

  app.get('/api/status', async (c) => {
    c.header('cache-control', 'public, max-age=10');
    return c.json(await getStatus(c.env.DB, c.get('config'), Date.now()));
  });

  // Maintenance: run a job on demand. Disabled unless ADMIN_TOKEN is set.
  app.post('/api/admin/jobs/:job', async (c) => {
    const config = c.get('config');
    if (!config.adminToken) throw new ApiError(404, 'not_found', 'Not found');
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token || !tokensEqual(token, config.adminToken)) throw new ApiError(401, 'unauthorized', 'Unauthorized');
    const job = c.req.param('job');
    if (!(JOB_NAMES as readonly string[]).includes(job)) throw new ApiError(400, 'invalid_request', 'Unknown job');
    const ctx = createJobContext(c.env);
    const result = await runJob(ctx, job as JobName);
    c.header('cache-control', 'no-store');
    return c.json(result, result.ok ? 200 : 500);
  });

  app.all('/api/*', (c) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    throw new ApiError(404, 'not_found', 'Not found');
  });

  app.onError((err, c) => {
    if (err instanceof ApiError) {
      return c.json<ApiErrorBody>({ error: { code: err.code, message: err.message } }, err.status);
    }
    const config = loadConfig(c.env);
    createLogger(config.logLevel).error('api.unhandled', { path: c.req.path, error: errorMessage(err) });
    const message = config.isProduction ? 'Internal error' : errorMessage(err);
    return c.json<ApiErrorBody>({ error: { code: 'internal', message } }, 500);
  });

  return app;
}
