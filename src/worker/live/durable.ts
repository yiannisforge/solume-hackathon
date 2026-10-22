/**
 * LiveMarket Durable Object: one instance holds the live service in memory.
 * Requests (from the API Worker) register interest and get ≤ 60 s values; an
 * alarm loop keeps refreshing whatever is still being looked at every few
 * seconds and stops by itself once nobody is viewing. Live refreshes cost no
 * D1 writes.
 *
 * It also hosts the on-chain collector (ONCHAIN_WINDOWS = shadow | on): a
 * free Solana WebSocket stream of Raydium / Orca swap events giving exact
 * 5m/1h/6h volume and fees. While enabled the alarm runs every 10 s even with
 * no viewer (the stream must be continuous for windows to be complete), and
 * the cron pings the object every minute so it restarts after a deploy.
 * Its rolling buckets are checkpointed to this object's own storage (one
 * record per minute), never to D1.
 */
import { DurableObject } from 'cloudflare:workers';
import { WSOL_MINT } from '../../shared/eligibility';
import { loadConfig, type AppConfig } from '../config';
import type { Env } from '../env';
import { createHttpClient } from '../lib/http';
import { createLogger, errorMessage, type Logger } from '../lib/log';
import { OnchainCollector, type SocketLike } from '../onchain/collector';
import { loadCandidates, resolvePools, selectPools, type PoolCandidate } from '../onchain/registry';
import { createHeliusPool, heliusConfig, type HeliusPool, type UsageRecord } from '../onchain/helius';
import { createRpcClient, rpcEndpoints, withHeliusLane, type RpcClient } from '../onchain/rpc';
import type { TrackedPool } from '../onchain/turnover';
import { createJupiterMarketProvider } from '../providers/market/jupiter-tokens';
import { createSpacingGate, LiveMarketCore, type LiveRequest, type LiveResponse } from './core';
import { loadLiveUniverse } from './universe';

export const LIVE_OBJECT_NAME = 'global';

const ONCHAIN_TICK_MS = 10_000;
const SOL_PRICE_EVERY_MS = 20_000;
const REGISTRY_EVERY_MS = 10 * 60_000;
const PRIORITY_CHECK_MS = 15_000;
/** An asset stays in the observed set this long after it was last expanded / visible (no churn while scrolling). */
const INTEREST_GRACE_MS = 10 * 60_000;
/** Recent history recovered for pools added because someone is looking at their asset (1h available at once; ≤ 600 transactions). */
const ON_DEMAND_BACKFILL_MS = 65 * 60_000;
/** LP score universe (all displayable eligible pools) reloaded from D1 this often while in use. */
const UNIVERSE_EVERY_MS = 10 * 60_000;

/** Outbound WebSocket from a Worker: fetch with Upgrade, then accept. */
async function connectWebSocket(url: string): Promise<SocketLike> {
  const resp = await fetch(url.replace(/^ws/, 'http'), { headers: { Upgrade: 'websocket' } });
  const ws = resp.webSocket;
  if (!ws) throw new Error(`WebSocket upgrade refused (HTTP ${resp.status})`);
  ws.accept();
  return ws as unknown as SocketLike;
}

export class LiveMarket extends DurableObject<Env> {
  private readonly core: LiveMarketCore;
  private readonly config: AppConfig;
  private readonly log: Logger;
  private readonly collector: OnchainCollector | null = null;
  private readonly rpc: RpcClient | null = null;
  /** Optional Helius Free lane (one key, one budget; the key only from a secret). */
  private readonly helius: HeliusPool | null = null;
  private lastUsageSave = 0;
  private universeAt = 0;
  private universeAttempt = 0;
  private universeLoading: Promise<void> | null = null;
  private candidates: { onchain: PoolCandidate[]; marketsRank: string[] } | null = null;
  /** Mint → interest kind and when it lapses (sticky for INTEREST_GRACE_MS). */
  private readonly sticky = new Map<string, { kind: 'expanded' | 'visible'; until: number }>();
  private lastSelection: { counts: Record<string, number>; tracked: number; auditRate: number } | null = null;
  private readonly resolved = new Map<string, TrackedPool | null>();
  private lastRegistry = 0;
  private lastRegistryAttempt = 0;
  private lastPriorityCheck = 0;
  private lastSolPrice = 0;
  private priorityKey = '';
  /** Object lifetime and alarm-loop health, for diagnostics. */
  private readonly loop = { startedAt: Date.now(), alarms: 0, lastAlarmAt: 0, lastAlarmMs: 0, maxAlarmMs: 0, coreMs: 0, onchainMs: 0, lastError: null as string | null };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.config = loadConfig(env);
    this.log = createLogger(this.config.logLevel, { app: 'solume', component: 'live' });
    const http = createHttpClient(this.log);
    const now = Date.now;
    if (this.config.onchainWindows !== 'off') {
      const endpoints = rpcEndpoints(env);
      const hc = heliusConfig(env as unknown as Record<string, unknown>);
      this.helius = hc.key !== null && hc.mode !== 'off' ? createHeliusPool(hc, this.log, now) : null;
      this.rpc = withHeliusLane(createRpcClient(http, endpoints, this.log, now), this.helius);
      this.collector = new OnchainCollector({
        now,
        log: this.log,
        rpc: this.rpc,
        connect: connectWebSocket,
        wsUrls: endpoints.map((e) => e.ws).filter((u): u is string => !!u),
        storage: ctx.storage,
      });
      const collector = this.collector;
      const helius = this.helius;
      void ctx.blockConcurrencyWhile(async () => {
        await collector.restore();
        // Credit usage survives restarts, so the guard cannot be reset by a deploy.
        if (helius) helius.restoreUsage(await ctx.storage.get<UsageRecord>('helius:usage'));
      });
    }
    const collector = this.collector;
    this.core = new LiveMarketCore({
      http,
      log: this.log,
      now,
      jupiter: createJupiterMarketProvider({
        http,
        apiKey: this.config.jupiterApiKey,
        now,
        // keyless ≈ 0.5 req/s per IP; a free key allows 1 req/s per organisation
        gate: createSpacingGate(this.config.jupiterApiKey ? 1_100 : 2_100, now),
      }),
      // Meteora history calls (5m / 6h on screen): ≤ 20 per second in total (Meteora's Data API allows 30).
      historyGate: createSpacingGate(50, now),
      // Authoritative only when switched on; in shadow mode values are collected and compared, not shown.
      ...(collector && this.config.onchainWindows === 'on' ? { windows: (address: string, t: number) => collector.windows(address, t) } : {}),
    });
  }

  async request(req: LiveRequest): Promise<LiveResponse> {
    const res = await this.core.request(req);
    void this.refreshUniverse();
    await this.ensureLoop();
    return res;
  }

  async stats() {
    return { ...this.core.stats(), onchain: this.collector ? this.config.onchainWindows : 'off' };
  }

  /** Admin restart (validation of restart recovery): flush the checkpoint, then reset the object. */
  async restart(): Promise<void> {
    await this.collector?.flush();
    if (this.helius) await this.ctx.storage.put('helius:usage', this.helius.usage());
    this.ctx.abort('admin restart');
  }

  /** Cron ping (every minute): keeps the collector running across deploys and evictions. */
  async ensureCollector(): Promise<string> {
    await this.ensureLoop();
    return this.config.onchainWindows;
  }

  /** Diagnostics for /api/live/onchain: stream health and per-pool windows (also in shadow mode). */
  async onchain(addresses: string[], series = 0, watch = false) {
    if (!this.collector) return { mode: 'off' as const };
    await this.ensureLoop();
    const now = Date.now();
    if (watch) this.collector.watch(addresses, now);
    return {
      mode: this.config.onchainWindows,
      now,
      object: { ...this.loop, uptimeSec: Math.round((now - this.loop.startedAt) / 1000), alarmPending: await this.ctx.storage.getAlarm() },
      selection: this.lastSelection,
      live: this.core.stats(),
      interest: Object.fromEntries([...this.sticky].map(([m, v]) => [m, { kind: v.kind, lapsesInSec: Math.round((v.until - now) / 1000) }])),
      ...this.collector.diagnostics(addresses, series),
      day: Object.fromEntries(addresses.map((a) => [a, this.collector!.window24h(a, now)])),
      // Aggregates only (never key material).
      helius: this.helius ? this.helius.stats() : { mode: heliusConfig(this.env as unknown as Record<string, unknown>).mode, configured: false },
      freeProvider: this.rpc?.health().map((h) => ({ name: h.name, ok: h.ok, failed: h.failed })),
      ...(series > 0 ? { swaps: Object.fromEntries(addresses.map((a) => [a, this.collector!.watchLog(a)])) } : {}),
    };
  }

  override async alarm() {
    let next: number | null = null;
    const t0 = Date.now();
    this.loop.alarms++;
    this.loop.lastAlarmAt = t0;
    try {
      await this.refreshUniverse();
      const timed = async <T>(p: () => Promise<T>, key: 'coreMs' | 'onchainMs') => {
        const s0 = Date.now();
        try {
          return await p();
        } finally {
          this.loop[key] = Date.now() - s0;
        }
      };
      const [core, onchain] = await Promise.allSettled([timed(() => this.core.tick(), 'coreMs'), timed(() => this.onchainTick(), 'onchainMs')]);
      next = core.status === 'fulfilled' ? core.value : 5_000;
      const failed = [core, onchain].find((r) => r.status === 'rejected');
      if (failed) this.loop.lastError = errorMessage((failed as PromiseRejectedResult).reason).slice(0, 200);
    } finally {
      this.loop.lastAlarmMs = Date.now() - t0;
      this.loop.maxAlarmMs = Math.max(this.loop.maxAlarmMs, this.loop.lastAlarmMs);
      if (this.collector) next = Math.min(next ?? ONCHAIN_TICK_MS, ONCHAIN_TICK_MS);
      if (next !== null) await this.ctx.storage.setAlarm(Date.now() + next);
    }
  }

  /** Reload the LP score universe from D1 while Solume is in use (every 10 min; a failure is retried after a minute). */
  private refreshUniverse(): Promise<void> {
    const now = Date.now();
    if (!this.core.universeActive(now) || this.universeLoading) return this.universeLoading ?? Promise.resolve();
    if (this.core.hasUniverse() && now - this.universeAt < UNIVERSE_EVERY_MS) return Promise.resolve();
    if (now - this.universeAttempt < 60_000) return Promise.resolve();
    this.universeAttempt = now;
    this.universeLoading = loadLiveUniverse(this.env.DB)
      .then((u) => {
        this.core.setUniverse(u);
        this.universeAt = now;
      })
      .catch((err: unknown) => this.log.warn('live.universe_failed', { error: errorMessage(err) }))
      .finally(() => {
        this.universeLoading = null;
      });
    return this.universeLoading;
  }

  private async ensureLoop() {
    if (!this.core.hasInterest() && !this.collector) return;
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + 2_000);
  }

  private async onchainTick() {
    const collector = this.collector;
    if (!collector) return;
    const now = Date.now();
    try {
      await this.updateRegistry(now);
    } catch (err) {
      this.log.warn('onchain.registry_failed', { error: errorMessage(err) });
    }
    if (now - this.lastSolPrice >= SOL_PRICE_EVERY_MS) {
      this.lastSolPrice = now;
      await this.core.refreshTokens([WSOL_MINT]);
      const sol = this.core.tokens.get(WSOL_MINT);
      if (sol?.stats?.priceUsd) collector.addSolPrice(sol.at, sol.stats.priceUsd);
    }
    await collector.tick();
    if (this.helius) {
      await this.helius.probe();
      if (now - this.lastUsageSave >= 60_000) {
        this.lastUsageSave = now;
        await this.ctx.storage.put('helius:usage', this.helius.usage());
      }
    }
  }

  /**
   * Pools to observe: re-selected from D1 every 10 minutes, and within ~15 s
   * when the set of expanded / visible assets changes. Interest is sticky for
   * 10 minutes, so scrolling or re-opening rows does not churn subscriptions.
   */
  private async updateRegistry(now: number) {
    const collector = this.collector!;
    const live = this.core.interest();
    for (const m of live.visible)
      if (this.sticky.get(m)?.kind !== 'expanded' || this.sticky.get(m)!.until <= now) this.sticky.set(m, { kind: 'visible', until: now + INTEREST_GRACE_MS });
    for (const m of live.expanded) this.sticky.set(m, { kind: 'expanded', until: now + INTEREST_GRACE_MS });
    for (const [m, v] of this.sticky) if (v.until <= now) this.sticky.delete(m);
    const interest = {
      expanded: [...this.sticky]
        .filter(([, v]) => v.kind === 'expanded')
        .map(([m]) => m)
        .sort(),
      visible: [...this.sticky]
        .filter(([, v]) => v.kind === 'visible')
        .map(([m]) => m)
        .sort(),
    };
    const key = `${interest.expanded.join(',')}|${interest.visible.join(',')}`;
    // A failed refresh is retried after a minute (not every tick, not after 10 minutes).
    const due = (!this.candidates || now - this.lastRegistry >= REGISTRY_EVERY_MS) && now - this.lastRegistryAttempt >= 60_000;
    const interestChanged = !due && key !== this.priorityKey && now - this.lastPriorityCheck >= PRIORITY_CHECK_MS;
    if (!due && !interestChanged) return;
    if (interestChanged) this.lastPriorityCheck = now;
    if (due) {
      this.lastRegistryAttempt = now;
      this.candidates = await loadCandidates(this.env.DB);
    }
    const selection = selectPools(this.candidates!.onchain, this.candidates!.marketsRank, interest);
    const pools = await resolvePools(this.rpc!, selection.pools, this.resolved);
    const first = collector.trackedPools().length === 0;
    // Pools added on demand get their recent history backfilled (1h available at once); not the initial set.
    const tracked = new Set(collector.trackedPools());
    const backfill = new Map(first ? [] : pools.filter((p) => !tracked.has(p.address)).map((p) => [p.address, ON_DEMAND_BACKFILL_MS] as const));
    collector.setPools(pools, backfill, selection.auditMs);
    this.priorityKey = key;
    if (due) this.lastRegistry = now;
    this.lastSelection = { counts: selection.counts, tracked: pools.length, auditRate: selection.auditRate };
    this.log.info('onchain.registry', {
      ...selection.counts,
      tracked: pools.length,
      expandedAssets: interest.expanded.length,
      visibleAssets: interest.visible.length,
    });
  }
}
