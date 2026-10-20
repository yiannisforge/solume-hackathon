/**
 * Solume Worker entry point.
 *  - fetch:     /api/* (everything else is served by Workers Static Assets)
 *  - scheduled: Cron Triggers → background collection jobs (see jobs/runner.ts)
 *  - LiveMarket: Durable Object serving current (≤ 60 s) market values
 */
import { createApp } from './api/app';
import type { Env } from './env';
import { runScheduled } from './jobs/runner';

export { LiveMarket } from './live/durable';

const app = createApp();

export default {
  fetch: (request, env, ctx) => app.fetch(request, env, ctx),
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, controller.cron));
  },
} satisfies ExportedHandler<Env>;
