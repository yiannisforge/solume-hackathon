/**
 * Public read-only API (GET /api/*) plus authenticated owner routes.
 *
 *   collection (jobs/) ──► D1 ◄── read-model ◄── routes ◄── accessControl ◄── request
 *
 * Public:  /api/assets, /api/assets/:mint, /api/assets/:mint/pools, /api/filters, /api/support, /api/health,
 *          /api/markets/status (global market-status strip), /api/badge/v1/* (the same Markets data in the compact
 *          form the Solana Breakpoint badge app reads: shared/badge.ts).
 * Owner (Bearer ADMIN_TOKEN; 404 when none is configured): /api/status (provider and job health),
 * /api/candidates, /api/live/onchain (collector diagnostics), /api/underlying/diagnostics, POST /api/admin/*.
 *
 * Authentication/entitlements for a future paid tier slot into `accessControl`
 * without touching collection code.
 */
import { ShortCache } from './short-cache';
import { clientNetwork } from '../lib/client-network';
import { Hono, type Context } from 'hono';
import type { z } from 'zod';
import type { ApiErrorBody, AppConfigResponse, AssetDetailResponse, StatusResponse, SupportConfigResponse } from '../../shared/api-types';
import type { MarketStatusResponse } from '../../shared/underlying';
import { BADGE_APP_ID } from '../../shared/badge';
import { LIVE_MAX_AGE_MS, TOKEN_MARKET_FALLBACK, TOKEN_MARKET_INFO } from '../../shared/domain';
import { USDC_MINT } from '../../shared/eligibility';
import { SUPPORT_LABEL, SUPPORT_MESSAGE } from '../../shared/support';
import { parseDexParam } from '../../shared/venues';
import { loadConfig, type AppConfig } from '../config';
import { heliusConfig, heliusEndpoints } from '../onchain/helius';
import type { Env } from '../env';
import { createJobContext, JOB_NAMES, runJob, type JobName } from '../jobs/runner';
import { runResearchJob } from '../jobs/research';
import { loadResearchAssets } from '../underlying/capture';
import { allMarketStatus } from '../underlying/exchanges';
import { mapUnderlying, mappingCoverage } from '../underlying/mapping';
import { createLogger, errorMessage } from '../lib/log';
import type { LiveResponse } from '../live/core';
import { LIVE_OBJECT_NAME } from '../live/durable';
import { OHLCV_TIMEFRAMES, type OhlcvTimeframe } from '../providers/pools/meteora-ohlcv';
import type { PoolWithStateRow } from '../db/pools';
import { ACTIVITY_OFF, marketActivityResponse, type ActivitySource, visitorKey } from './market-activity';
import { createRwaSources } from '../providers/rwa/registry';
import { tokenLinks } from './links';
import { accessControl, tokensEqual } from './access';
import { badgeAsset, badgeMarkets } from './badge';
import { createBadgeVerifier, type BadgeVerifier } from './badge-auth';
import { assetItemLive, assetPoolsLive, listAssetsLive, type LiveService } from './live-view';
import { getAsset, getEvidence, getFilters, getStatusBase, listCandidates, statusView } from './read-model';
import { assetListQuery, badgeAssetQuery, badgeMarketsQuery, candidateListQuery, mintParam, timeframeQuery } from './schemas';
import { ApiError, type AppEnv } from './types';

export const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
  'cross-origin-resource-policy': 'same-origin',
  // Six months, no subdomains, no preload: the site is only ever served over HTTPS behind Cloudflare.
  'strict-transport-security': 'max-age=15552000',
  // API responses are data, never pages to index.
  'x-robots-tag': 'noindex, nofollow',
};

/** Longest request URL accepted (every public query fits in a few hundred bytes). */
export const MAX_URL_LENGTH = 2048;

/** The heavier public routes (asset detail, an asset's pools, its market activity) get their own, lower ceiling. */
export const HEAVY_PATH = /^\/api\/assets\/[1-9A-HJ-NP-Za-km-z]{32,44}(\/pools|\/activity)?$/;
/** The badge API (v1), and its asset detail (an asset and its pools: the heavier ceiling, like the web's). */
export const BADGE_PATH = /^\/api\/badge\/v1\//;
export const BADGE_HEAVY_PATH = /^\/api\/badge\/v1\/assets\/[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Seconds a limited client is told to wait (the limiter's own window is 60 s; a poll retries after that anyway). */
export const RATE_LIMIT_RETRY_AFTER = '10';

/**
 * Shared edge cache TTLs (seconds) for the public GET routes. Live routes: 5 s — many viewers polling the same view
 * cost one Durable Object read per data centre per 5 s, and every value inside keeps its own fetch time, so the
 * ≤ 60 s live rule is unchanged. Structural / configuration routes: longer.
 */
/** Symbols of assets whose panel is being polled (a failed or unknown lookup is not kept). */
const symbolCache = new ShortCache<{ symbol: string }>(60_000, 4_000);
export const EDGE_TTL = { live: 5, status: 15, filters: 30, config: 60 } as const;
/** Diagnostic header on public GET responses: hit | miss | bypass | off. */
export const CACHE_HEADER = 'x-solume-cache';
const CLIENT_CACHE_HEADER = 'x-solume-client-cache';
/** Sent by the Live pill's manual refresh: answer from the live service now, and refresh the shared copy for everyone. */
export const REFRESH_HEADER = 'x-solume-refresh';

/** The query parameters each cached route actually reads (everything else is ignored by its handler). */
export const CACHE_PARAMS = {
  assets: ['timeframe', 'sort', 'direction', 'type', 'issuer', 'dex', 'quote', 'status', 'search', 'markets', 'minFees', 'fee', 'new', 'limit', 'offset'],
  asset: ['timeframe'],
  pools: ['timeframe', 'dex', 'minFees'],
  activity: ['timeframe'],
  badgeMarkets: ['tf', 's', 'o', 'n'],
  badgeAsset: ['tf', 'o', 'n', 'pool'],
  none: [],
} as const;

/**
 * Canonical cache key: origin + path + only the parameters the route reads, sorted, empty values dropped. Unknown or
 * reordered parameters therefore share the cached answer instead of forcing a fresh Durable Object read each
 * (cache-key fragmentation), and nothing a client sends outside those parameters can select or poison an entry.
 */
export function cacheKeyUrl(url: string, allowed: readonly string[]): string {
  const u = new URL(url);
  const params = new URLSearchParams();
  for (const k of [...allowed].sort()) {
    const v = u.searchParams.get(k);
    if (v !== null && v !== '') params.set(k, v);
  }
  const q = params.toString();
  return `${u.origin}${u.pathname}${q ? `?${q}` : ''}`;
}

/** Which ceiling a path falls under: owner routes, heavy public routes, every other public route (health: none). */
export function rateLimitBucket(path: string, owner: boolean): 'admin' | 'heavy' | 'api' | null {
  if (path === '/api/health') return null;
  if (owner) return 'admin';
  return HEAVY_PATH.test(path) || BADGE_HEAVY_PATH.test(path) ? 'heavy' : 'api';
}

/**
 * Owner-only paths (bearer ADMIN_TOKEN). Matched on the normalised, percent-decoded path in the /api/* middleware as
 * well as inside each handler, so an encoded, doubled-slash or dot-segment spelling of an owner route can never reach
 * a handler without the check — and the check fails closed (404 without a configured token, 401 without the bearer).
 */
export const OWNER_PATH = /^\/api\/(status|candidates|live\/(onchain|meteora-ohlcv|diagnostics)|underlying\/diagnostics|admin)(\/|$)/;

/** Percent-decode and normalise a pathname (collapsed slashes, resolved "." / ".." segments); null when undecodable. */
export function normalizePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  // Encoded line terminators and other control characters have no place in a path.
  // eslint-disable-next-line no-control-regex -- the point is to reject control characters
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(decoded)) return null;
  const out: string[] = [];
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return `/${out.join('/')}`;
}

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

export interface AppOptions {
  /** Live market service; defaults to the LiveMarket Durable Object. Tests inject the core directly. */
  live?: (env: Env) => LiveService;
  /** Market-status source; defaults to the LiveMarket object (Alpaca calendar). Tests may omit it (embedded calendars only). */
  marketStatus?: (env: Env) => Promise<MarketStatusResponse>;
  /** Verifies the badge server's request signature for the rate limiter (api/badge-auth.ts). Tests inject one. */
  badgeVerifier?: BadgeVerifier;
  /** Market Activity source; defaults to the LiveMarket object. Asked only when Market Activity is switched on. */
  activity?: (env: Env) => ActivitySource;
}

const durableLive = (env: Env): LiveService => env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME));
const durableMarketStatus = (env: Env): Promise<MarketStatusResponse> => env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME)).marketStatus();
const durableActivity = (env: Env): ActivitySource => env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME));

/**
 * The optional integrations in use, for the page's provider attribution: the Alpaca underlying layer (switched on and
 * holding its credentials), and Helius (its key configured with the lane on, and something reading through it — the
 * Token-2022 multipliers under the CoinGecko provider, or the on-chain windows). Nothing when neither is, so the
 * response of an installation without them is unchanged.
 */
export function integrationsField(config: AppConfig, env: Record<string, unknown>): Pick<AppConfigResponse, 'integrations'> {
  const underlying = config.alpaca !== null;
  const helius = (config.tokenMarketProvider === 'coingecko' || config.onchainWindows !== 'off') && heliusEndpoints(heliusConfig(env)).length > 0;
  if (!underlying && !helius) return {};
  return { integrations: { ...(underlying ? { underlying: true } : {}), ...(helius ? { helius: true } : {}) } };
}

export function createApp(opts: AppOptions = {}) {
  const app = new Hono<AppEnv>();
  const liveFor = opts.live ?? durableLive;
  const verifyBadge = opts.badgeVerifier ?? createBadgeVerifier();
  const marketStatusFor = opts.marketStatus ?? (opts.live ? async () => ({ generatedAt: Date.now(), markets: allMarketStatus(null, Date.now()), us: null }) : durableMarketStatus);

  /**
   * Public requests write nothing to D1: the structure the live sources report is persisted by the market-tick cron
   * (services/live-persist.ts), not after a visitor's response.
   */
  const noPersist = (_live: LiveResponse, _rows: Map<string, PoolWithStateRow[]>) => undefined;

  // Owner routes: 404 unless ADMIN_TOKEN is configured, 401 without the bearer token.
  const requireAdmin = (c: Context<AppEnv>) => {
    const config = c.get('config');
    if (!config.adminToken) throw new ApiError(404, 'not_found', 'Not found');
    const auth = c.req.header('authorization') ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (!token || !tokensEqual(token, config.adminToken)) throw new ApiError(401, 'unauthorized', 'Unauthorized');
  };

  app.use('/api/*', async (c, next) => {
    if (c.req.url.length > MAX_URL_LENGTH) throw new ApiError(414, 'uri_too_long', 'Request URL too long');
    const config = loadConfig(c.env);
    c.set('config', config);
    const path = normalizePath(new URL(c.req.url).pathname);
    if (path === null) throw new ApiError(400, 'invalid_request', 'Malformed path');
    const owner = OWNER_PATH.test(path);
    // Per-IP ceilings before any Durable Object or D1 work (bindings absent → no limiting, e.g. local tests).
    const bucket = rateLimitBucket(path, owner);
    const limiter = bucket === 'admin' ? c.env.ADMIN_RL : bucket === 'heavy' ? c.env.API_RL_HEAVY : bucket === 'api' ? c.env.API_RL : undefined;
    if (limiter) {
      // Counted per client network (an IPv4 address, an IPv6 /64) — except a badge, which reaches Solume through the badge server like every other badge:
      // a request that server signed is counted under its own badge id (api/badge-auth.ts), anything else per IP.
      // Only on /api/badge/v1/*, and never for an owner route: no other path looks at a badge header.
      // How verification fares is logged without any id, at most once a minute per outcome: it tells whether the badge
      // server's signatures verify here at all (were they not to, every badge would share one IP ceiling).
      const caller =
        !owner && config.badgeApi && BADGE_PATH.test(path) && c.req.header('x-badge-signature')
          ? await verifyBadge(c.req.raw, BADGE_APP_ID, (outcome) => createLogger(config.logLevel).info('badge.signature', { outcome }))
          : null;
      const { success } = await limiter.limit({ key: caller ? `badge:${caller.badge}` : clientNetwork(c.req.header('cf-connecting-ip')) });
      if (!success) {
        c.header('retry-after', RATE_LIMIT_RETRY_AFTER);
        throw new ApiError(429, 'rate_limited', 'Too many requests. Please slow down and try again shortly.');
      }
    }
    // Defence in depth: every spelling of an owner path is authenticated here, before any handler (fail closed).
    if (owner) requireAdmin(c);
    // Emergency switch (PUBLIC_ACCESS=off): the public API is paused; the owner routes keep working.
    else if (!config.publicAccess) {
      c.header('retry-after', '300');
      throw new ApiError(503, 'maintenance', 'Solume is temporarily unavailable. Please try again later.');
    }
    // The badge API's own switch (BADGE_API=off): paused by itself, every other route as it was.
    else if (!config.badgeApi && BADGE_PATH.test(path)) {
      c.header('retry-after', '300');
      throw new ApiError(503, 'maintenance', 'The Solume badge API is paused. Please try again later.');
    }
    await next();
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
    if (c.req.method === 'GET' && c.res.status === 200 && !c.res.headers.has('cache-control')) {
      // Live values must not be served from a cache.
      c.header('cache-control', 'no-store');
    }
  });
  app.use('/api/*', accessControl);

  /**
   * Answer a public GET from the data centre's shared cache when an identical request was answered within `ttl`
   * seconds; otherwise produce it and store a copy. The client always receives the handler's own cache-control (the
   * live routes' no-store), so browsers never cache live values; only Cloudflare's edge coalesces identical polls.
   * Only 200 responses are stored; owner routes never pass through here.
   */
  const cached = async (c: Context<AppEnv>, ttl: number, allowed: readonly string[], produce: () => Promise<Response>): Promise<Response> => {
    if (!c.get('config').edgeCache || c.req.method !== 'GET') {
      const res = await produce();
      res.headers.set(CACHE_HEADER, 'off');
      return res;
    }
    const cache = (caches as unknown as { default: Cache }).default;
    const key = new Request(cacheKeyUrl(c.req.url, allowed), { method: 'GET' });
    const manual = c.req.header(REFRESH_HEADER) === '1';
    const hit = manual ? undefined : await cache.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set('cache-control', hit.headers.get(CLIENT_CACHE_HEADER) ?? 'no-store');
      res.headers.delete(CLIENT_CACHE_HEADER);
      res.headers.set(CACHE_HEADER, 'hit');
      return res;
    }
    const res = await produce();
    if (res.status === 200) {
      const copy = new Response(res.clone().body, res);
      copy.headers.set(CLIENT_CACHE_HEADER, res.headers.get('cache-control') ?? 'no-store');
      copy.headers.set('cache-control', `public, max-age=0, s-maxage=${ttl}`);
      const put = cache.put(key, copy);
      try {
        c.executionCtx.waitUntil(put);
      } catch {
        await put; // no execution context (tests)
      }
    }
    res.headers.set(CACHE_HEADER, manual ? 'bypass' : 'miss');
    return res;
  };

  app.get('/api/health', (c) => c.json({ ok: true }));

  app.get('/api/assets', (c) =>
    cached(c, EDGE_TTL.live, CACHE_PARAMS.assets, async () => {
      const q = parse(assetListQuery, query(c));
      // Where the request's time went (database reads, the two live reads), for the browser's network panel.
      const timings: Record<string, number> = {};
      const started = Date.now();
      const body = await listAssetsLive(c.env.DB, liveFor(c.env), q, c.get('config'), Date.now(), noPersist, timings);
      c.header('server-timing', [...Object.entries(timings), ['total', Date.now() - started] as const].map(([k, ms]) => `${k};dur=${ms}`).join(', '));
      return c.json(body);
    }),
  );

  app.get('/api/assets/:mint', (c) => cached(c, EDGE_TTL.live, CACHE_PARAMS.asset, async () => {
    const mint = parse(mintParam, c.req.param('mint'));
    const tf = parse(timeframeQuery, c.req.query('timeframe'));
    const config = c.get('config');
    const row = await getAsset(c.env.DB, mint, Date.now());
    if (!row) throw new ApiError(404, 'not_found', 'Asset not found');
    const labels = new Map(createRwaSources(config).map((s) => [s.id, s.label]));
    labels.set('heuristic:pool-screen', 'Market-activity heuristics');
    const body: AssetDetailResponse = {
      asset: {
        ...(await assetItemLive(c.env.DB, liveFor(c.env), row, tf, config)),
        isin: row.isin,
        verificationSource: row.verification_source,
        verifiedAt: row.verified_at,
        links: tokenLinks(row.mint),
      },
      evidence: await getEvidence(c.env.DB, mint, labels),
      timeframe: tf,
    };
    return c.json(body);
  }));

  app.get('/api/assets/:mint/pools', (c) => cached(c, EDGE_TTL.live, CACHE_PARAMS.pools, async () => {
    const mint = parse(mintParam, c.req.param('mint'));
    const tf = parse(timeframeQuery, c.req.query('timeframe'));
    const asset = await c.env.DB.prepare(`SELECT symbol FROM assets WHERE mint = ?1`).bind(mint).first<{ symbol: string }>();
    if (!asset) throw new ApiError(404, 'not_found', 'Asset not found');
    const minFees = Math.min(10_000_000, Math.max(0, Number(c.req.query('minFees') ?? 0) || 0));
    const config = c.get('config');
    return c.json(await assetPoolsLive(c.env.DB, liveFor(c.env), mint, asset.symbol, tf, noPersist, config, parseDexParam(c.req.query('dex'), config.dexes), minFees));
  }));

  // Market Activity: the asset's CoinGecko-covered pools as the LiveMarket object holds them (never an upstream call
  // here). Opening it only tells the object that the asset is being looked at, at most once per edge-cache interval.
  app.get('/api/assets/:mint/activity', (c) => cached(c, EDGE_TTL.live, CACHE_PARAMS.activity, async () => {
    const mint = parse(mintParam, c.req.param('mint'));
    const tf = parse(timeframeQuery, c.req.query('timeframe'));
    // An asset's symbol does not change between polls: one database read a minute per asset instead of one per poll.
    const lookup = () => c.env.DB.prepare(`SELECT symbol FROM assets WHERE mint = ?1`).bind(mint).first<{ symbol: string }>();
    const asset = c.get('config').environment === 'test' ? await lookup() : await symbolCache.get(mint, Date.now(), async () => (await lookup()) ?? Promise.reject(new ApiError(404, 'not_found', 'Asset not found')));
    if (!asset) throw new ApiError(404, 'not_found', 'Asset not found');
    const held = c.get('config').marketActivity ? await (opts.activity ?? durableActivity)(c.env).marketActivity(mint, visitorKey(c.req.header('cf-connecting-ip'))) : ACTIVITY_OFF(Date.now());
    return c.json(marketActivityResponse({ mint, symbol: asset.symbol }, tf, held));
  }));

  // Badge API (shared/badge.ts): the Markets list, and an asset with its Meteora pools, in the compact form a Solana
  // Breakpoint badge can receive (under 3 KB, paginated). Public and read-only like the routes above, behind the same
  // maintenance switch, ceilings and edge cache; it reads the same cached values and adds no upstream call or D1 write.
  app.get('/api/badge/v1/markets', (c) =>
    cached(c, EDGE_TTL.live, CACHE_PARAMS.badgeMarkets, async () => {
      const q = parse(badgeMarketsQuery, query(c));
      return c.json(await badgeMarkets(c.env.DB, liveFor(c.env), q, c.get('config'), Date.now()));
    }),
  );

  app.get('/api/badge/v1/assets/:mint', (c) =>
    cached(c, EDGE_TTL.live, CACHE_PARAMS.badgeAsset, async () => {
      const mint = parse(mintParam, c.req.param('mint'));
      const q = parse(badgeAssetQuery, query(c));
      const body = await badgeAsset(c.env.DB, liveFor(c.env), mint, q, c.get('config'), Date.now());
      if (!body) throw new ApiError(404, 'not_found', 'Asset not found');
      return c.json(body);
    }),
  );

  /** Public support configuration: intentionally public values only (Payment Link, receiving address, USDC mint). */
  app.get('/api/support', (c) => {
    const s = c.get('config').support;
    const body: SupportConfigResponse = { stripeUrl: s.stripeUrl, solanaAddress: s.solanaAddress, usdcMint: USDC_MINT, label: SUPPORT_LABEL, message: SUPPORT_MESSAGE };
    c.header('cache-control', 'public, max-age=300');
    return c.json(body);
  });

  app.get('/api/candidates', async (c) => {
    requireAdmin(c);
    const q = parse(candidateListQuery, query(c));
    return c.json(await listCandidates(c.env.DB, q));
  });

  // On-chain short-window layer diagnostics (owner-only): stream health and per-pool windows.
  app.get('/api/live/onchain', async (c) => {
    requireAdmin(c);
    const pools = (c.req.query('pools') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s))
      .slice(0, 25);
    // Validation extras for ≤ 5 pools: per-minute series (series=1 → 70 min, or N ≤ 370 min) and a swap watch.
    const few = pools.length <= 5;
    const n = Number(c.req.query('series') ?? 0);
    const series = few && n > 0 ? Math.min(370, n === 1 ? 70 : Math.floor(n)) : 0;
    const watch = few && c.req.query('watch') === '1';
    return c.json(await c.env.LIVE.get(c.env.LIVE.idFromName(LIVE_OBJECT_NAME)).onchain(pools, series, watch));
  });

  app.get('/api/filters', (c) => cached(c, EDGE_TTL.filters, CACHE_PARAMS.none, async () => c.json(await getFilters(c.env.DB, c.get('config')))));

  // Product configuration the browser needs before rendering: the DEXes switched on, the token-market provider and
  // which optional integrations are in use (public, no secrets: booleans only).
  app.get('/api/config', (c) =>
    cached(c, EDGE_TTL.config, CACHE_PARAMS.none, async () => {
      const config = c.get('config');
      const info = TOKEN_MARKET_INFO[config.tokenMarketProvider];
      const fallback = TOKEN_MARKET_FALLBACK[config.tokenMarketProvider];
      const body: AppConfigResponse = {
        dexes: config.dexes,
        tokenMarket: {
          provider: config.tokenMarketProvider,
          label: info.label,
          timeframes: [...info.timeframes],
          changeTimeframes: [...info.changeTimeframes],
          ...(fallback ? { fallback: { provider: fallback, label: TOKEN_MARKET_INFO[fallback].label, timeframes: [...TOKEN_MARKET_INFO[fallback].timeframes] } } : {}),
        },
        ...(config.marketActivity ? { marketActivity: true } : {}),
        ...integrationsField(config, c.env as unknown as Record<string, unknown>),
      };
      return c.json(body, 200, { 'cache-control': 'no-store' });
    }),
  );

  // Owner-only, read-only probe of Meteora's per-pool OHLCV candles (feasibility of genuine on-chain highs / lows):
  // one upstream call per request, rate-limited inside the LiveMarket object, never scheduled, never shown on a card.
  app.get('/api/live/meteora-ohlcv', async (c) => {
    requireAdmin(c);
    const pool = (c.req.query('pool') ?? '').trim();
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(pool)) throw new ApiError(400, 'invalid_request', 'pool: a Solana pool address is required');
    const flavor = c.req.query('flavor') === 'damm-v2' ? 'damm-v2' : 'dlmm';
    const tf = c.req.query('timeframe') ?? '5m';
    if (!(OHLCV_TIMEFRAMES as readonly string[]).includes(tf)) throw new ApiError(400, 'invalid_request', `timeframe: one of ${OHLCV_TIMEFRAMES.join(', ')}`);
    const hours = Math.min(48, Math.max(1, Math.floor(Number(c.req.query('hours') ?? 6) || 6)));
    c.header('cache-control', 'no-store');
    return c.json(await c.env.LIVE.get(c.env.LIVE.idFromName(LIVE_OBJECT_NAME)).probeOhlcv(pool, flavor, tf as OhlcvTimeframe, hours));
  });

  // Central-fetch diagnostics (owner-only): token-market provider health, 429s, stale data, Meteora pool / history passes.
  app.get('/api/live/diagnostics', async (c) => {
    requireAdmin(c);
    c.header('cache-control', 'no-store');
    return c.json(await c.env.LIVE.get(c.env.LIVE.idFromName(LIVE_OBJECT_NAME)).diagnostics());
  });

  /** Global market-status strip: no secrets, no per-user data; a short shared cache keeps it cheap. */
  app.get('/api/markets/status', (c) =>
    cached(c, EDGE_TTL.status, CACHE_PARAMS.none, async () => {
      const body = await marketStatusFor(c.env);
      c.header('cache-control', 'public, max-age=15');
      return c.json(body);
    }),
  );

  // Provider / job health and counts: owner-only (not part of the public product).
  app.get('/api/status', async (c) => {
    requireAdmin(c);
    const base = await getStatusBase(c.env.DB);
    // Headline liveness of the assets with markets (the live service refreshes them if needed).
    const live = await liveFor(c.env).request({ tf: '24h', tokens: base.trackedMints, assets: [], mode: 'visible' });
    const ats = Object.values(live.tokens).filter((t) => t.stats !== null).map((t) => t.at);
    const body: StatusResponse = {
      generatedAt: live.now,
      environment: c.get('config').environment,
      counts: base.counts,
      live: {
        headlineAsOf: ats.length > 0 ? Math.min(...ats) : null,
        liveAssets: ats.length,
        trackedAssets: base.trackedMints.length,
        maxAgeSeconds: LIVE_MAX_AGE_MS / 1000,
      },
      sources: base.states.filter((s) => s.kind !== 'job').map(statusView),
      jobs: base.states.filter((s) => s.kind === 'job').map(statusView),
    };
    return c.json(body);
  });

  // Underlying market intelligence diagnostics (owner-only): mapping coverage, feeds, sanitised quote components, selection trace.
  app.get('/api/underlying/diagnostics', async (c) => {
    requireAdmin(c);
    const symbols = (c.req.query('symbols') ?? '')
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter((s) => /^[A-Z][A-Z0-9.]{0,7}$/.test(s))
      .slice(0, 50);
    const assets = await loadResearchAssets(c.env.DB);
    const mappings = assets.map(mapUnderlying);
    const diag = await c.env.LIVE.get(c.env.LIVE.idFromName(LIVE_OBJECT_NAME)).underlyingDiagnostics(symbols);
    c.header('cache-control', 'no-store');
    const body: Record<string, unknown> = {
      coverage: mappingCoverage(mappings),
      mappings: mappings.map((m) => ({ mint: m.mint, symbol: assets.find((a) => a.mint === m.mint)?.symbol, type: m.type, providerSymbol: m.providerSymbol, market: m.market, priced: m.priced, reason: m.reason, provenance: m.provenance, listedFrom: m.listedFrom })),
      ...(diag as object),
    };
    return c.json(body);
  });

  // Maintenance: restart the LiveMarket object (restart-recovery validation; picks up a new deploy at once).
  app.post('/api/admin/live/restart', async (c) => {
    requireAdmin(c);
    await c.env.LIVE.get(c.env.LIVE.idFromName(LIVE_OBJECT_NAME))
      .restart()
      .catch(() => undefined); // the object resets while answering
    c.header('cache-control', 'no-store');
    return c.json({ restarted: true, at: Date.now() });
  });

  app.post('/api/admin/jobs/:job', async (c) => {
    requireAdmin(c);
    const job = c.req.param('job');
    if (job === 'underlying-research') {
      const result = await runResearchJob(c.env);
      c.header('cache-control', 'no-store');
      return c.json(result, result.ok ? 200 : 500);
    }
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
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) c.header(k, v);
    c.header('cache-control', 'no-store');
    if (err instanceof ApiError) {
      return c.json<ApiErrorBody>({ error: { code: err.code, message: err.message } }, err.status);
    }
    const config = loadConfig(c.env);
    createLogger(config.logLevel).error('api.unhandled', { path: c.req.path, error: errorMessage(err) });
    // The exception's text (it can quote a query, a binding or an upstream answer) is shown on a developer's own
    // machine only: every deployed environment, the preview included, answers with the generic message. It is logged above.
    const message = config.environment === 'development' ? errorMessage(err) : 'Internal error';
    return c.json<ApiErrorBody>({ error: { code: 'internal', message } }, 500);
  });

  return app;
}
