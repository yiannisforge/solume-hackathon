/**
 * Solume Worker entry point.
 *  - fetch:     /api/* (everything else is served by Workers Static Assets); the retired
 *               operational pages (/status, /candidates) answer 404 here so they are not
 *               reachable through the SPA fallback
 *  - scheduled: Cron Triggers → background collection jobs (see jobs/runner.ts)
 *  - LiveMarket: Durable Object serving current (≤ 60 s) market values
 */
import { createApp } from './api/app';
import { loadConfig } from './config';
import type { Env } from './env';
import { runResearchJob } from './jobs/research';
import { runScheduled } from './jobs/runner';
import { LIVE_OBJECT_NAME } from './live/durable';

export { LiveMarket } from './live/durable';

const app = createApp();

/** Former internal UI routes: not public any more (owner data is behind the authenticated API). */
export const RETIRED_UI_ROUTES = /^\/(status|candidates)\/?$/;

export default {
  fetch: (request, env, ctx) => {
    const path = new URL(request.url).pathname;
    if (RETIRED_UI_ROUTES.test(path)) {
      return new Response('Not found', {
        status: 404,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY' },
      });
    }
    return app.fetch(request, env, ctx);
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, controller.cron, { live: env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME)) }));
    // Underlying research capture: every 5 minutes (5-minute buckets), independent of the market tick.
    if (controller.cron === '* * * * *' && new Date(controller.scheduledTime).getUTCMinutes() % 5 === 0) {
      ctx.waitUntil(runResearchJob(env).catch(() => undefined));
    }
    // Keep the central jobs (LiveMarket: pool state, Meteora history, token market, rankings) running after deploys and
    // evictions — and the on-chain collector when it is on (not while Raydium and Orca are both switched off).
    if (controller.cron === '* * * * *') {
      const live = env.LIVE.get(env.LIVE.idFromName(LIVE_OBJECT_NAME));
      ctx.waitUntil((loadConfig(env).onchainWindows !== 'off' ? live.ensureCollector() : live.ensureScheduler()).catch(() => undefined));
    }
  },
} satisfies ExportedHandler<Env>;
