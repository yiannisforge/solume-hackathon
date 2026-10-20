/**
 * LiveMarket Durable Object: one instance holds the live service in memory.
 * Requests (from the API Worker) register interest and get ≤ 60 s values; an
 * alarm loop keeps refreshing whatever is still being looked at every few
 * seconds and stops by itself once nobody is viewing. Nothing is written to
 * storage except the alarm, so live refreshes cost no D1 writes.
 */
import { DurableObject } from 'cloudflare:workers';
import { loadConfig } from '../config';
import type { Env } from '../env';
import { createHttpClient } from '../lib/http';
import { createLogger } from '../lib/log';
import { createJupiterMarketProvider } from '../providers/market/jupiter-tokens';
import { createSpacingGate, LiveMarketCore, type LiveRequest, type LiveResponse } from './core';

export const LIVE_OBJECT_NAME = 'global';

export class LiveMarket extends DurableObject<Env> {
  private readonly core: LiveMarketCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const config = loadConfig(env);
    const log = createLogger(config.logLevel, { app: 'solume', component: 'live' });
    const http = createHttpClient(log);
    const now = Date.now;
    this.core = new LiveMarketCore({
      http,
      log,
      now,
      jupiter: createJupiterMarketProvider({
        http,
        apiKey: config.jupiterApiKey,
        now,
        // keyless ≈ 0.5 req/s per IP; a free key allows 1 req/s per organisation
        gate: createSpacingGate(config.jupiterApiKey ? 1_100 : 2_100, now),
      }),
    });
  }

  async request(req: LiveRequest): Promise<LiveResponse> {
    const res = await this.core.request(req);
    await this.ensureLoop();
    return res;
  }

  async stats() {
    return this.core.stats();
  }

  override async alarm() {
    const next = await this.core.tick();
    if (next !== null) await this.ctx.storage.setAlarm(Date.now() + next);
  }

  private async ensureLoop() {
    if (!this.core.hasInterest()) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 2_000);
  }
}
