/**
 * On-chain short-window volume collector (Raydium CLMM / CPMM, Orca) — runs
 * inside the LiveMarket Durable Object.
 *
 * Mechanism: one `logsSubscribe({ mentions: [pool] })` per tracked pool over a
 * free Solana WebSocket; every successful transaction touching the pool is
 * pushed with its logs, and the pool's swap events (Raydium SwapEvent, Orca
 * Traded) give exact quote-side turnover and trading fees per swap. Swaps go
 * into 10-second buckets (RollingVolumes); coverage records when each pool was
 * actually observed, so a window is only reported once it is fully observed.
 *
 * Reliability:
 *   - heartbeats + "no message for 40 s" → reconnect with backoff; coverage
 *     closes at the last sign of life, and the gap is backfilled from
 *     getSignaturesForAddress/getTransaction when it is small (else it stays
 *     uncovered and affected windows are reported as incomplete);
 *   - truncated logs (> 10 KB): the pool's vault balance deltas in the
 *     transaction give the exact quote turnover (fee then estimated, flagged);
 *   - dedupe by signature; failed transactions ignored; absurd values discarded;
 *   - persistence: one record per minute + a small state record, every 15 s,
 *     in Durable Object storage; restored on restart and the downtime gap
 *     backfilled, so the 6 h of windows survive deploys.
 */
import { LIVE_MAX_AGE_MS, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { pubkeyBytes } from '../lib/base58';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';
import { parseLogs } from './events';
import { QuotePrices } from './prices';
import { SlotClock } from './slot-clock';
import { BUCKET_MS, RETAIN_MS, RollingVolumes, type MinuteRecord, type WindowValue } from './rolling';
import { TX_OPTIONS, isRpcBusy, type RpcClient } from './rpc';
import { quoteTurnover, type TrackedPool } from './turnover';

export interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', cb: (ev: { data: unknown }) => void): void;
  addEventListener(type: 'close' | 'error', cb: (ev: unknown) => void): void;
}

export interface CollectorStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  delete(keys: string[]): Promise<unknown>;
  list<T>(opts: { prefix: string }): Promise<Map<string, T>>;
}

export interface CollectorDeps {
  now: () => number;
  log: Logger;
  rpc: RpcClient;
  connect: (wsUrl: string) => Promise<SocketLike>;
  wsUrls: string[];
  storage: CollectorStorage;
}

export const COLLECTOR_LIMITS = {
  /** 300 pools → 4 sockets; busy pools are spread across them. */
  subsPerSocket: 75,
  subscribeBatch: 20,
  subscribeTimeoutMs: 15_000,
  heartbeatMs: 10_000,
  /** No message (notification or heartbeat reply) for this long → the connection is dead. */
  deadAfterMs: 90_000,
  /** A heartbeat unanswered this long → the connection is dead (quiet pools send nothing else). */
  heartbeatTimeoutMs: 30_000,
  /**
   * RPC work stops after this long per tick: the alarm fires every 10 s, and a paced request may still wait up to
   * 1.5 s for its slot (rpc.ts) plus its response, so the last one ends well inside the interval. Paged listings and
   * transaction batches check it too (measured: 8 s let ticks run into the next alarm, which was then canceled).
   */
  workDeadlineMs: 6_500,
  /**
   * Stale-while-revalidate: a pool's last VERIFIED short-window values keep being served for this long while the
   * replacement window is still being observed (restart gap, reconnect, resubscribe) or audited (overdue, repair,
   * lookup or pricing pending). Longer than the slowest audit tier plus its overdue margin (2 × 300 s + 30 s), so a
   * routine audit never blanks a row; a pool that leaves observation drops its retained values at once.
   */
  retainVerifiedMs: 11 * 60_000,
  /** Default audit interval for a tracked pool (the registry sets shorter ones for busy / looked-at pools). */
  auditIntervalMs: 180_000,
  /** A failed or incomplete audit is retried after this long (rate limits are honoured by the RPC client). */
  auditRetryMs: 15_000,
  /** Signature pages (1000 each) an audit may list; a busier interval leaves the pool unverified. */
  auditPages: 5,
  /** A transaction is audited once it is this old (delivered by then: p99 delay 4 s)… */
  auditSettleMs: 20_000,
  /** Audits verify at most this far back (inside the 20-minute dedupe horizon); older unverified time becomes a hole. */
  auditHorizonMs: 15 * 60_000,
  /** Values are only served while the connection showed life this recently. */
  aliveForMs: 45_000,
  flushMs: 15_000,
  /** Gaps longer than this are not backfilled (windows covering them stay incomplete); maxTxPerGap bounds the cost. */
  maxBackfillGapMs: 65 * 60_000,
  /** Signatures listed per gap: up to 5 pages of 1000 (bot-heavy pools list thousands of failed transactions). */
  backfillPages: 5,
  /** More successful transactions than this in one gap → too costly for a free RPC; the gap stays uncovered. */
  maxTxPerGap: 600,
  backfillConcurrency: 3,
  /** Windows end this far behind now, so swaps still in flight (p99 delay 4.1 s) are not missing at the edge. */
  settleMs: 5_000,
  /** One getBlockTime reference per minute keeps the slot clock fitted. */
  clockRefMs: 60_000,
  /**
   * Token bucket for all collector RPC (audits, repairs, backfill, lookups) when the client states no budget of its
   * own: the free keyless providers rate-limit above roughly 1 call/s from one origin. With the keyed endpoint the rate
   * is the client's budgetPerSec() (keyless share + the key's credit refill rate).
   */
  rpcPerSecond: 1,
  /**
   * At least one tick's worth (10 s at 1/s; with the keyed endpoint 10 s at its rate). It used to be 15, refilled
   * during a provider cooldown and spent in one go the moment the cooldown ended, re-triggering the throttle; the
   * per-endpoint pacing in rpc.ts now spaces every request.
   */
  rpcBurst: 10,
  /**
   * More missing swaps than this in one audit (a subscription that silently stopped on a busy pool) are not repaired
   * one getTransaction at a time: their span becomes a hole (windows covering it show as not yet observed, never an
   * undercount) and the pool is resubscribed. Measured 31 Oct 2026: one pool missing 317 swaps queued ~1,200–1,500
   * repairs against ~20 successful keyless calls a minute, starving every other pool's audits for over an hour.
   */
  maxRepairsPerAudit: 20,
  /** The same with the keyed endpoint (credits for a few hundred repairs): a dead subscription's swaps are fetched. */
  maxRepairsPerAuditKeyed: 250,
  /** A gap whose end is older than this can no longer affect any served window (5M / 1H / 6H): dropped. */
  gapRelevantMs: 6 * 3_600_000,
  /** A gap ending within this still affects the 1H window (scheduled ahead of gaps that only affect 6H). */
  gapRecentMs: 3_600_000,
  /** Pools audited this often or faster are expanded-asset pools (scheduled first). */
  expandedAuditMs: 30_000,
  /** A SOL-quoted swap waits this long for a SOL price sample before it becomes a coverage hole. */
  pricingWaitMs: 5 * 60_000,
  dedupeMs: 20 * 60_000,
} as const;

/** Rolling on-chain windows (24H is the DEX's own figure). 15M / 30M come from the same 10-second buckets. */
type OnchainTimeframe = Exclude<Timeframe, '24h'>;
const WINDOWS: Record<OnchainTimeframe, number> = {
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '30m': 30 * 60_000,
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
};

interface PoolEntry extends TrackedPool {
  bytes: Uint8Array;
  quoteMintBytes: Uint8Array;
  assetMintBytes: Uint8Array;
  conn: Connection | null;
  subId: number | null;
  /** When the pool first became observed in this run (for warm-up reporting). */
  trackedSince: number;
  /** Persisted coverage end to backfill from after a restart. */
  resumeFrom: number | null;
  /** When the current subscription was confirmed. */
  subscribedAt: number | null;
  /** Audits never look before this (first subscription of this instance + 5 s; earlier time is restored/backfilled). */
  auditFloor: number | null;
  /** The last audit could not list the whole interval (retried with full pages). */
  lastAuditIncomplete: boolean;
  /** Subscription being replaced (make-before-break resubscribe): unsubscribed once the new one is confirmed. */
  replacingSub: number | null;
  /** Everything up to here has been verified against the chain's signature list. */
  auditedTo: number | null;
  lastAuditOkAt: number | null;
  nextAuditAt: number;
  auditMs: number;
}

interface Connection {
  id: number;
  url: string;
  socket: SocketLike | null;
  state: 'idle' | 'connecting' | 'open';
  openedAt: number;
  lastAliveAt: number;
  lastHeartbeatAt: number;
  /** Time the oldest unanswered heartbeat was sent (null = all answered). */
  heartbeatPendingSince: number | null;
  closes: number;
  lastClose: string | null;
  pools: Set<string>;
  /** Subscribe requests awaiting a reply: id → pool and when it was sent. */
  pendingReq: Map<number, { pool: string; sentAt: number }>;
  subToPool: Map<number, string>;
  queue: string[];
  retryAt: number;
  backoffMs: number;
  messages: number;
  bytes: number;
}

interface Gap {
  pool: string;
  from: number;
  to: number;
  attempts: number;
  lastError?: string;
  /** Listed signatures still to fetch (oldest first); null until listed. */
  todo: { signature: string; blockTime: number }[] | null;
}

interface PendingTrade {
  pool: string;
  t: number;
  quoteRaw: number;
  feeQuoteRaw: number;
  estimated: boolean;
}

/** complete = verified value; warming = window not yet fully observed; unverified = observed but not currently verified. */
export type WindowStatus = 'complete' | 'warming' | 'unverified';

export interface OnchainWindowView {
  /** Last sign of life of the observing connection (≤ 30 s while healthy), or the retained values' verification time. */
  at: number;
  volume: Partial<Record<Timeframe, number | null>>;
  fees: Partial<Record<Timeframe, FeeValue | null>>;
  status: Partial<Record<Timeframe, WindowStatus>>;
  /** For warming windows: milliseconds of the window observed so far (progress, never a value). */
  observed?: Partial<Record<Timeframe, number>>;
  /** fees are already LP-attributable (Orca: the Traded event's exact lp_fee); otherwise the pool's LP share still applies. */
  lpAttributed?: boolean;
  /**
   * Timeframes whose values are the LAST VERIFIED window (stale-while-revalidate) rather than the current one, with
   * why the current one is not ready: 'being verified' (audit overdue / repair / lookup / pricing pending),
   * 'window being observed' (a hole is still being backfilled) or 'reconnecting' (stream down). Status is 'complete'.
   */
  retained?: Partial<Record<Timeframe, string>>;
  /** For those retained timeframes: the kept window's own verification time and end (ms), so it is shown with its interval. */
  retainedWindow?: Partial<Record<Timeframe, { at: number; end: number }>>;
}

/** A verified window value kept for stale-while-revalidate. */
export interface VerifiedWindow {
  /** When it was verified (served for retainVerifiedMs from here). */
  at: number;
  /** Window end (ms) the value covered. */
  end: number;
  volumeUsd: number;
  feesUsd: number;
  feesEstimated: boolean;
}

interface PersistedState {
  v: 1;
  savedAt: number;
  pools: Record<string, { cov: [number, number][]; lastSig: string | null; observing: boolean }>;
  sol: [number, number][];
  /** SOL-quoted swaps not yet priced at save time. */
  pending?: PendingTrade[];
  /** Gaps still being backfilled, and truncated-log lookups still to do. */
  gaps?: [string, number, number][];
  fallbacks?: [string, string, number][];
  /** Last verified short windows per pool (stale-while-revalidate across a restart). */
  verified?: Record<string, Partial<Record<OnchainTimeframe, VerifiedWindow>>>;
}

let reqIds = 1_000_000;

/**
 * Coverage recorded before the completeness fixes (self-audit, socket sweeps,
 * balanced sockets — first live 2026-10-20 22:04:36 UTC) is not trusted: the
 * free stream dropped bursts then and those minutes were marked observed.
 * Windows reaching back before this instant report "warming up" instead.
 */
export const COVERAGE_TRUSTED_FROM = Date.UTC(2026, 9, 20, 22, 4, 36);
/**
 * Orca fee basis changed from (lp_fee + protocol_fee) to the exact lp_fee at this instant: minutes observed
 * before it carry the old basis, so Orca coverage before it is dropped once and those windows warm up again.
 */
export const ORCA_LP_FEE_BASIS_FROM = Date.UTC(2026, 9, 30, 14, 15, 0);

const ZERO_SIGNATURE = /^1{64}$/;

interface Repair {
  pool: string;
  signature: string;
  blockTime: number;
  queuedAt: number;
  attempts: number;
  lastError?: string;
}

interface RepairEvent {
  t: number;
  kind: 'missing' | 'repaired' | 'repair_failed' | 'incomplete' | 'resubscribe';
  pool: string;
  n?: number;
  waitedSec?: number;
  attempts?: number;
  error?: string;
  behindSec?: number;
  fromStartSec?: number;
  toStartSec?: number;
  subscribedAtStartSec?: number | null;
  auditedFromStartSec?: number;
  conn?: number | null;
  queued?: number;
}

const isRateLimited = (err: unknown) => /rate limit|cooling down|429|quota|keyless refusal/i.test(errorMessage(err));

/**
 * Scheme and host of an endpoint URL, for diagnostics and logs: a provider's WebSocket URL can carry an API key in its
 * path, query string or userinfo, so none of those is ever reported. Empty when the URL cannot be parsed.
 */
export function endpointOrigin(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '';
  }
}

/**
 * Windows end on a bucket boundary at least settleMs behind now: every bucket
 * in a window is whole (no pro rata) and swaps still in flight are not missed.
 */
export const windowEnd = (now: number) => Math.floor((now - COLLECTOR_LIMITS.settleMs) / BUCKET_MS) * BUCKET_MS;

export class OnchainCollector {
  readonly volumes = new RollingVolumes();
  readonly prices = new QuotePrices();
  readonly clock = new SlotClock();
  private lastClockRef = 0;
  private rpcTokens: number = COLLECTOR_LIMITS.rpcBurst;
  private lastRefill = 0;
  private readonly pools = new Map<string, PoolEntry>();
  private readonly connections: Connection[] = [];
  private readonly seen = new Map<string, Map<string, number>>();
  /** Newest transaction processed per pool (live or backfilled): backfill starts after it. */
  private readonly lastSig = new Map<string, { signature: string; t: number }>();
  /** Pools to backfill a few minutes for when first subscribed (expanded / visible assets). */
  private backfillOnAdd = new Map<string, number>();
  private readonly pending: PendingTrade[] = [];
  private readonly gaps: Gap[] = [];
  private readonly fallbacks: {
    pool: string;
    signature: string;
    t: number;
    attempts: number;
  }[] = [];
  private readonly dirtyMinutes = new Set<number>();
  private restored = false;
  private lastFlush = 0;
  /** Observation set changed (subscriptions confirmed): checkpoint at the next tick. */
  private stateDirty = false;
  private savedMinutes = new Set<number>();
  private heartbeatId = new Map<number, Connection>();
  readonly stats = {
    notifications: 0,
    failedTx: 0,
    duplicates: 0,
    swaps: 0,
    discarded: 0,
    truncated: 0,
    fallbackSwaps: 0,
    unpriced: 0,
    reconnects: 0,
    subscribeErrors: 0,
    subscribeTimeouts: 0,
    audits: 0,
    rpcBudgetUsed: 0,
    auditFailures: 0,
    auditIncomplete: 0,
    socketAudits: 0,
    auditMissing: 0,
    auditRepaired: 0,
    /** Missing swaps not fetched one by one (too many in one audit): their span is left uncovered instead. */
    repairsAbandoned: 0,
    auditResubscribes: 0,
    /** Audits that found a signature already repaired once (should stay 0). */
    auditRediscovered: 0,
    repairFetchFailures: 0,
    /** Audits that verified (listing complete, whatever was found missing queued for repair). */
    auditOk: 0,
    /** Work skipped because no RPC endpoint could take a request (nothing sent; not a provider failure). */
    rpcBusy: 0,
    /** WebSocket bytes received (stream volume: what a metered stream provider would bill). */
    wsBytes: 0,
    backfillSteps: 0,
    backfillFailures: 0,
    backfilledSwaps: 0,
    backfilledGaps: 0,
    unrecoveredGaps: 0,
    flushes: 0,
    restoredMinutes: 0,
  };

  /** When this instance started (restart-relative timings in diagnostics). */
  private readonly startedAt: number;
  /** Repair-path events (diagnostics only): missing-swap detections, repairs, failures, incomplete audits, resubscribes. */
  private readonly repairLog: RepairEvent[] = [];
  /** Signatures repaired recently (to detect the same transaction being rediscovered). */
  private readonly repairedSigs = new Map<string, number>();

  constructor(private readonly deps: CollectorDeps) {
    this.startedAt = deps.now();
  }

  private logRepair(ev: Omit<RepairEvent, 't'>) {
    this.repairLog.push({ t: this.deps.now(), ...ev });
    if (this.repairLog.length > 400) this.repairLog.splice(0, this.repairLog.length - 400);
  }

  // ---- lifecycle --------------------------------------------------------------

  /** Restore persisted buckets once (idempotent). */
  async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    const now = this.deps.now();
    try {
      const state = await this.deps.storage.get<PersistedState>('oc:state');
      const minutes = await this.deps.storage.list<MinuteRecord>({
        prefix: 'oc:m:',
      });
      const cutoff = Math.floor((now - RETAIN_MS) / 60_000);
      const stale: string[] = [];
      for (const [key, rec] of minutes) {
        const m = Number(key.slice(5));
        if (!Number.isFinite(m) || m < cutoff) {
          stale.push(key);
          continue;
        }
        this.volumes.restoreMinute(m, rec);
        this.savedMinutes.add(m);
        this.stats.restoredMinutes++;
      }
      if (stale.length > 0) await this.deps.storage.delete(stale);
      if (state?.v === 1) {
        this.prices.restore(state.sol);
        for (const [pool, p] of Object.entries(state.pools)) {
          for (const [a, b] of p.cov) if (b > COVERAGE_TRUSTED_FROM) this.volumes.addCovered(pool, Math.max(a, COVERAGE_TRUSTED_FROM), b);
          if (p.lastSig) this.lastSig.set(pool, { signature: p.lastSig, t: state.savedAt });
        }
        for (const p of state.pending ?? []) if (now - p.t < COLLECTOR_LIMITS.pricingWaitMs) this.pending.push(p);
        for (const [pool, from, to] of state.gaps ?? []) this.gaps.push({ pool, from, to, attempts: 0, todo: null });
        for (const [pool, signature, t] of state.fallbacks ?? []) this.fallbacks.push({ pool, signature, t, attempts: 0 });
        // Last verified windows: served through the restart's backfill, within the retention limit.
        for (const [pool, byTf] of Object.entries(state.verified ?? {})) {
          const kept: Partial<Record<OnchainTimeframe, VerifiedWindow>> = {};
          for (const [tf, v] of Object.entries(byTf) as [OnchainTimeframe, VerifiedWindow][]) if (now - v.at <= COLLECTOR_LIMITS.retainVerifiedMs) kept[tf] = v;
          if (Object.keys(kept).length > 0) this.lastVerified.set(pool, kept);
        }
        // Pools that were being observed when the state was saved: the downtime is a gap to backfill.
        this.resumeAfterRestart = new Map(
          Object.entries(state.pools)
            .filter(([, p]) => p.observing)
            .map(([pool]) => [pool, state.savedAt]),
        );
      }
    } catch (err) {
      this.deps.log.warn('onchain.restore_failed', {
        error: errorMessage(err),
      });
    }
  }

  private resumeAfterRestart = new Map<string, number>();
  /** Stale-while-revalidate: the last verified window values per pool and timeframe (see COLLECTOR_LIMITS.retainVerifiedMs). */
  private readonly lastVerified = new Map<string, Partial<Record<OnchainTimeframe, VerifiedWindow>>>();

  /**
   * Set the pools to observe (adds/removes subscriptions). `backfillMs`: pools
   * newly added here get that much recent history recovered over RPC (used for
   * an asset someone is looking at, so its 5m window is available at once).
   */
  setPools(list: TrackedPool[], backfillMs: ReadonlyMap<string, number> = new Map(), auditMs: ReadonlyMap<string, number> = new Map(), tiers?: ReadonlyMap<string, number>): void {
    // Scheduling tiers from the selection; without them, expanded-cadence pools are tier 0 and the rest baseline.
    this.tiers = new Map(list.map((p) => [p.address, tiers?.get(p.address) ?? ((auditMs.get(p.address) ?? COLLECTOR_LIMITS.auditIntervalMs) <= COLLECTOR_LIMITS.expandedAuditMs ? 0 : 2)]));
    // Audit cadence may change for pools already tracked (e.g. their asset was just expanded).
    for (const [a, ms] of auditMs) {
      const e = this.pools.get(a);
      if (e && e.auditMs !== ms) {
        e.nextAuditAt = Math.min(e.nextAuditAt, this.deps.now() + ms);
        e.auditMs = ms;
      }
    }
    for (const [a, ms] of backfillMs) if (!this.pools.has(a)) this.backfillOnAdd.set(a, ms);
    this.priority = new Map(list.map((p, i) => [p.address, i]));
    const now = this.deps.now();
    const wanted = new Map(list.map((p) => [p.address, p]));
    for (const [addr, entry] of this.pools) {
      if (wanted.has(addr)) continue;
      this.unsubscribe(entry);
      this.volumes.closeCoverage(addr, now);
      this.pools.delete(addr);
      this.lastVerified.delete(addr); // left observation: nothing retained
    }
    // Enough sockets up front, so pools (in priority order, busiest first) spread over all of them.
    const target = Math.ceil(list.length / COLLECTOR_LIMITS.subsPerSocket);
    while (this.connections.length < target) this.connections.push(this.newConnection());
    for (const p of list) {
      if (this.pools.has(p.address)) continue;
      const bytes = pubkeyBytes(p.address);
      const quoteMintBytes = pubkeyBytes(p.quoteMint);
      const assetMintBytes = pubkeyBytes(p.assetMint);
      if (!bytes || !quoteMintBytes || !assetMintBytes) continue;
      // One-off: Orca minutes persisted on the old (lp + protocol) fee basis are never mixed with exact lp_fee minutes.
      if (p.kind === 'orca') this.volumes.punchHole(p.address, 0, ORCA_LP_FEE_BASIS_FROM);
      // The restart's downtime is resumed once, and only while it is still backfillable.
      // Resume from where observation last ended (restart, earlier removal, resubscribe) when still
      // backfillable, so windows are not left warming for an hour by a short hole.
      const lastCovered = this.volumes.coverage(p.address).reduce((m, [, b]) => Math.max(m, b), 0);
      const resume = Math.max(this.resumeAfterRestart.get(p.address) ?? 0, lastCovered);
      this.resumeAfterRestart.delete(p.address);
      const resumeFrom = resume > 0 && now - resume <= COLLECTOR_LIMITS.maxBackfillGapMs ? resume : null;
      const entry: PoolEntry = {
        ...p,
        bytes,
        quoteMintBytes,
        assetMintBytes,
        conn: null,
        subId: null,
        trackedSince: now,
        resumeFrom,
        subscribedAt: null,
        auditFloor: null,
        lastAuditIncomplete: false,
        replacingSub: null,
        auditedTo: null,
        lastAuditOkAt: null,
        nextAuditAt: 0,
        auditMs: auditMs.get(p.address) ?? COLLECTOR_LIMITS.auditIntervalMs,
      };
      this.pools.set(p.address, entry);
      this.assign(entry);
    }
  }

  trackedPools(): string[] {
    return [...this.pools.keys()];
  }

  /** The least-loaded socket with room (busy pools end up on different sockets). */
  private assign(entry: PoolEntry) {
    let conn = this.connections.filter((c) => c.pools.size < COLLECTOR_LIMITS.subsPerSocket).sort((a, b) => a.pools.size - b.pools.size)[0];
    if (!conn) {
      conn = this.newConnection();
      this.connections.push(conn);
    }
    conn.pools.add(entry.address);
    entry.conn = conn;
    if (conn.state === 'open') conn.queue.push(entry.address);
  }

  private newConnection(): Connection {
    return {
      id: this.connections.length,
      url: this.deps.wsUrls[0] ?? '',
      socket: null,
      state: 'idle',
      openedAt: 0,
      lastAliveAt: 0,
      lastHeartbeatAt: 0,
      heartbeatPendingSince: null,
      closes: 0,
      lastClose: null,
      pools: new Set(),
      pendingReq: new Map(),
      subToPool: new Map(),
      queue: [],
      retryAt: 0,
      backoffMs: 1_000,
      messages: 0,
      bytes: 0,
    };
  }

  private unsubscribe(entry: PoolEntry) {
    const conn = entry.conn;
    if (!conn) return;
    conn.pools.delete(entry.address);
    if (entry.subId !== null) {
      conn.subToPool.delete(entry.subId);
      if (conn.state === 'open')
        this.send(conn, {
          jsonrpc: '2.0',
          id: reqIds++,
          method: 'logsUnsubscribe',
          params: [entry.subId],
        });
    }
    entry.subId = null;
    entry.conn = null;
  }

  // ---- connections -------------------------------------------------------------

  private async open(conn: Connection) {
    const now = this.deps.now();
    conn.state = 'connecting';
    // Round-robin over endpoints on repeated failures.
    const url = this.deps.wsUrls[(conn.id + this.stats.reconnects) % Math.max(1, this.deps.wsUrls.length)] ?? conn.url;
    conn.url = url;
    try {
      const socket = await this.deps.connect(url);
      conn.socket = socket;
      conn.state = 'open';
      conn.openedAt = now;
      conn.lastAliveAt = this.deps.now();
      conn.backoffMs = 1_000;
      conn.heartbeatPendingSince = null;
      conn.lastHeartbeatAt = now;
      conn.pendingReq.clear();
      conn.subToPool.clear();
      conn.queue = [...conn.pools];
      for (const addr of conn.pools) {
        const e = this.pools.get(addr);
        if (e) e.subId = null;
      }
      socket.addEventListener('message', (ev) => this.onMessage(conn, ev.data));
      socket.addEventListener('close', (ev) => this.onClosed(conn, socket, ev));
      socket.addEventListener('error', (ev) => this.onClosed(conn, socket, ev));
      this.pumpSubscriptions(conn);
    } catch (err) {
      conn.state = 'idle';
      conn.retryAt = this.deps.now() + conn.backoffMs;
      conn.backoffMs = Math.min(conn.backoffMs * 2, 30_000);
      this.deps.log.warn('onchain.connect_failed', {
        url: endpointOrigin(url),
        error: errorMessage(err),
      });
    }
  }

  private onClosed(conn: Connection, socket: SocketLike, ev: unknown) {
    if (conn.socket !== socket) return;
    const e = (ev ?? {}) as {
      code?: number;
      reason?: string;
      message?: string;
      type?: string;
    };
    conn.closes++;
    conn.lastClose = `${e.type ?? 'close'} ${e.code ?? ''} ${e.reason ?? e.message ?? ''}`.trim().slice(0, 120);
    this.deps.log.warn('onchain.connection_closed', {
      conn: conn.id,
      detail: conn.lastClose,
    });
    this.drop(conn, conn.lastAliveAt || this.deps.now());
  }

  /** Close a connection; coverage of its pools ends at the last sign of life. */
  private drop(conn: Connection, coverageEnd: number) {
    const socket = conn.socket;
    conn.socket = null;
    conn.state = 'idle';
    conn.retryAt = this.deps.now() + conn.backoffMs;
    conn.backoffMs = Math.min(conn.backoffMs * 2, 30_000);
    this.stats.reconnects++;
    for (const addr of conn.pools) {
      const e = this.pools.get(addr);
      if (!e) continue;
      if (e.subId !== null) {
        this.volumes.closeCoverage(addr, coverageEnd);
        e.resumeFrom = coverageEnd;
      }
      e.subId = null;
      e.replacingSub = null;
    }
    conn.subToPool.clear();
    conn.pendingReq.clear();
    try {
      socket?.close(1000, 'reconnect');
    } catch {
      // already closed
    }
  }

  private send(conn: Connection, msg: unknown) {
    try {
      conn.socket?.send(JSON.stringify(msg));
    } catch (err) {
      this.deps.log.warn('onchain.send_failed', { error: errorMessage(err) });
    }
  }

  /** Subscriptions are sent in small batches (free endpoints rate-limit bursts). */
  private pumpSubscriptions(conn: Connection) {
    if (conn.state !== 'open') return;
    const batch = conn.queue.splice(0, COLLECTOR_LIMITS.subscribeBatch);
    for (const addr of batch) {
      if (!this.pools.has(addr) || !conn.pools.has(addr)) continue;
      const id = reqIds++;
      conn.pendingReq.set(id, { pool: addr, sentAt: this.deps.now() });
      this.send(conn, {
        jsonrpc: '2.0',
        id,
        method: 'logsSubscribe',
        params: [{ mentions: [addr] }, { commitment: 'confirmed' }],
      });
    }
  }

  private onMessage(conn: Connection, raw: unknown) {
    try {
      this.handleMessage(conn, raw);
    } catch (err) {
      // Never let one bad message take the object down; the stream continues.
      this.stats.discarded++;
      this.deps.log.warn('onchain.message_failed', {
        error: errorMessage(err),
      });
    }
  }

  private handleMessage(conn: Connection, raw: unknown) {
    const now = this.deps.now();
    const text = typeof raw === 'string' ? raw : raw instanceof ArrayBuffer ? new TextDecoder().decode(raw) : String(raw);
    conn.lastAliveAt = now;
    conn.messages++;
    conn.bytes += text.length;
    this.stats.wsBytes += text.length;
    let msg: {
      id?: number;
      result?: unknown;
      error?: unknown;
      method?: string;
      params?: {
        subscription?: number;
        result?: {
          context?: { slot?: number };
          value?: { signature?: string; err?: unknown; logs?: string[] };
        };
      };
    };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id === 'number') {
      if (this.heartbeatId.has(msg.id)) {
        this.heartbeatId.delete(msg.id);
        conn.heartbeatPendingSince = null;
        return;
      }
      const pool = conn.pendingReq.get(msg.id)?.pool;
      if (!pool) return;
      conn.pendingReq.delete(msg.id);
      const entry = this.pools.get(pool);
      if (!entry) return;
      if (typeof msg.result === 'number') {
        if (entry.replacingSub !== null && entry.subId !== null) {
          // Make-before-break: the new subscription is live; drop the old one (notifications on both were deduplicated).
          const old = entry.replacingSub;
          entry.replacingSub = null;
          conn.subToPool.delete(old);
          this.send(conn, { jsonrpc: '2.0', id: reqIds++, method: 'logsUnsubscribe', params: [old] });
          entry.subId = msg.result;
          entry.subscribedAt = now;
          conn.subToPool.set(msg.result, pool);
          if (conn.pendingReq.size === 0) this.pumpSubscriptions(conn);
          return;
        }
        entry.subId = msg.result;
        entry.subscribedAt = now;
        if (entry.auditFloor === null) {
          entry.auditFloor = now + 5_000;
          entry.nextAuditAt = now + COLLECTOR_LIMITS.auditSettleMs + 5_000;
        }
        conn.subToPool.set(msg.result, pool);
        this.volumes.openCoverage(pool, now);
        this.stateDirty = true;
        const initial = this.backfillOnAdd.get(pool);
        this.backfillOnAdd.delete(pool);
        if (entry.resumeFrom !== null) {
          this.gaps.push({
            pool,
            from: entry.resumeFrom,
            to: now,
            attempts: 0,
            todo: null,
          });
          entry.resumeFrom = null;
        } else if (initial && this.volumes.coverage(pool).length === 0) {
          this.gaps.push({
            pool,
            from: now - initial,
            to: now,
            attempts: 0,
            todo: null,
          });
        }
      } else {
        // Rejected (rate limit): retry on this connection later.
        this.stats.subscribeErrors++;
        // A rejected replacement: the old subscription is still live (a later audit decides again).
        if (entry.replacingSub !== null) entry.replacingSub = null;
        else conn.queue.push(pool);
      }
      if (conn.pendingReq.size === 0) this.pumpSubscriptions(conn);
      return;
    }
    if (msg.method !== 'logsNotification') return;
    const pool = conn.subToPool.get(msg.params?.subscription ?? -1);
    const value = msg.params?.result?.value;
    if (!pool || !value?.signature || !Array.isArray(value.logs)) return;
    // The provider occasionally sends a placeholder (all-zero) signature: not a real transaction.
    if (ZERO_SIGNATURE.test(value.signature)) return;
    this.stats.notifications++;
    if (value.err) {
      this.stats.failedTx++;
      return;
    }
    const slot = msg.params?.result?.context?.slot;
    if (slot) this.clock.observe(slot);
    // Stamped with the block's time (slot clock), not the receive time.
    this.ingestLogs(pool, value.signature, value.logs, this.clock.timeOf(slot, now), false);
  }

  /** Process one successful transaction's logs for `pool` (live or backfill). */
  private ingestLogs(pool: string, signature: string, logs: readonly string[], tMs: number, backfill: boolean): boolean {
    const entry = this.pools.get(pool);
    if (!entry) return false;
    const seen = this.seen.get(pool) ?? new Map<string, number>();
    this.seen.set(pool, seen);
    if (seen.has(signature)) {
      this.stats.duplicates++;
      return false;
    }
    seen.set(signature, this.deps.now());
    if (tMs >= (this.lastSig.get(pool)?.t ?? 0)) this.lastSig.set(pool, { signature, t: tMs });
    const parsed = parseLogs(logs, entry.bytes);
    if (parsed.events.length === 0) {
      if (parsed.truncated) {
        this.stats.truncated++;
        this.fallbacks.push({ pool, signature, t: tMs, attempts: 0 });
      }
      return false;
    }
    for (const ev of parsed.events) {
      const t = quoteTurnover(ev, entry, entry.quoteMintBytes);
      if (!t) {
        this.stats.discarded++;
        continue;
      }
      this.record(pool, tMs, t.quoteRaw, t.feeQuoteRaw, false, signature, backfill ? 'backfill' : 'live');
      if (backfill) this.stats.backfilledSwaps++;
      else this.stats.swaps++;
    }
    return true;
  }

  private record(pool: string, tMs: number, quoteRaw: number, feeQuoteRaw: number, estimated: boolean, signature = '', source = 'live') {
    const entry = this.pools.get(pool);
    if (!entry) return;
    const w = this.watched.get(pool);
    if (w && w.log.length < 6_000) w.log.push([signature, Math.round(tMs), quoteRaw, source]);
    const usd = this.prices.usd(entry.quote, quoteRaw, entry.quoteDecimals, tMs);
    if (usd === null) {
      this.pending.push({ pool, t: tMs, quoteRaw, feeQuoteRaw, estimated });
      return;
    }
    const feeUsd = (usd * feeQuoteRaw) / (quoteRaw || 1);
    this.volumes.addTrade(pool, tMs, usd, quoteRaw > 0 ? feeUsd : 0, estimated);
    this.dirtyMinutes.add(Math.floor(tMs / 60_000));
  }

  /** New SOL/USD sample (Jupiter); prices any waiting SOL-quoted swaps. */
  addSolPrice(tMs: number, usd: number) {
    this.prices.addSol(tMs, usd);
    const now = this.deps.now();
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const p = this.pending[i]!;
      const entry = this.pools.get(p.pool);
      const value = entry ? this.prices.usd(entry.quote, p.quoteRaw, entry.quoteDecimals, p.t) : null;
      if (value !== null && entry) {
        this.volumes.addTrade(p.pool, p.t, value, (value * p.feeQuoteRaw) / (p.quoteRaw || 1), p.estimated);
        this.dirtyMinutes.add(Math.floor(p.t / 60_000));
        this.pending.splice(i, 1);
      } else if (now - p.t > COLLECTOR_LIMITS.pricingWaitMs) {
        // Never priced: that moment is not covered rather than guessed.
        this.stats.unpriced++;
        this.volumes.punchHole(p.pool, p.t - 1_000, p.t + 1_000);
        this.pending.splice(i, 1);
      }
    }
  }

  // ---- periodic work -------------------------------------------------------------

  async tick(): Promise<void> {
    await this.restore();
    const now = this.deps.now();
    for (const conn of this.connections) {
      if (conn.pools.size === 0) continue;
      if (conn.state === 'idle' && now >= conn.retryAt) await this.open(conn);
      else if (conn.state === 'open') {
        // Notifications still flowing prove the socket is alive even if a heartbeat reply is slow under load;
        // a subscription that silently stops is caught by the self-audit instead.
        const unanswered =
          conn.heartbeatPendingSince !== null &&
          now - conn.heartbeatPendingSince > COLLECTOR_LIMITS.heartbeatTimeoutMs &&
          now - conn.lastAliveAt > COLLECTOR_LIMITS.heartbeatTimeoutMs;
        if (unanswered || now - conn.lastAliveAt > COLLECTOR_LIMITS.deadAfterMs) {
          this.deps.log.warn('onchain.connection_dead', {
            conn: conn.id,
            silentMs: now - conn.lastAliveAt,
            unanswered,
          });
          this.drop(conn, conn.lastAliveAt);
          continue;
        }
        if (now - conn.lastHeartbeatAt >= COLLECTOR_LIMITS.heartbeatMs) {
          conn.lastHeartbeatAt = now;
          conn.heartbeatPendingSince ??= now;
          const id = reqIds++;
          this.heartbeatId.set(id, conn);
          // Any reply proves the server is answering on this socket.
          this.send(conn, {
            jsonrpc: '2.0',
            id,
            method: 'slotUnsubscribe',
            params: [0],
          });
        }
        // A subscribe reply that never comes must not stall the rest of the queue: retry it.
        for (const [id, r] of conn.pendingReq) {
          if (now - r.sentAt < COLLECTOR_LIMITS.subscribeTimeoutMs) continue;
          conn.pendingReq.delete(id);
          this.stats.subscribeTimeouts++;
          const pe = this.pools.get(r.pool);
          if (pe && pe.replacingSub !== null) pe.replacingSub = null;
          else if (conn.pools.has(r.pool) && pe?.subId === null) conn.queue.push(r.pool);
        }
        // Watchdog: every pool of an open socket is subscribed, queued or awaiting a reply.
        const inFlight = new Set([...conn.queue, ...[...conn.pendingReq.values()].map((r) => r.pool)]);
        for (const addr of conn.pools) if (this.pools.get(addr)?.subId === null && !inFlight.has(addr)) conn.queue.push(addr);
        if (conn.pendingReq.size === 0 && conn.queue.length > 0) this.pumpSubscriptions(conn);
      }
    }
    if (this.heartbeatId.size > 200) this.heartbeatId.clear();
    await this.work(now + COLLECTOR_LIMITS.workDeadlineMs);
    this.pruneSeen(now);
    this.volumes.prune(now);
    if (this.stateDirty || now - this.lastFlush >= COLLECTOR_LIMITS.flushMs) await this.flush(now);
  }

  /** Truncated-log fallbacks first (they hold a pool's windows back), then gap backfill, within an RPC budget per tick. */
  private async work(deadline: number) {
    const now = this.deps.now();
    const rate = this.rpcRate();
    this.rpcTokens = Math.min(Math.max(COLLECTOR_LIMITS.rpcBurst, Math.ceil(rate * 10)), this.rpcTokens + ((now - (this.lastRefill || now)) / 1000) * rate);
    this.lastRefill = now;
    this.tickDeadline = deadline;
    // Never plan more than the healthy endpoints can take before the deadline (none while every endpoint cools).
    const cap = this.deps.rpc.capacity ? this.deps.rpc.capacity(Math.max(0, deadline - now)) : Infinity;
    const start = Math.max(0, Math.min(Math.floor(this.rpcTokens), cap));
    // Every endpoint cooling: the tick does no free-provider work (counted, nothing sent).
    if (cap === 0) this.stats.rpcBusy++;
    let budget = start;
    try {
      budget = await this.workWith(budget, deadline, now);
    } finally {
      this.rpcTokens -= start - budget;
      this.stats.rpcBudgetUsed += start - budget;
    }
  }

  /** One RPC call for a pool's work (the keyed endpoint first, a keyless one when it cannot take it). */
  private rpcCall<T>(method: string, params: unknown[]): Promise<T> {
    return this.deps.rpc.call<T>(method, params);
  }

  /** Requests per second the endpoints sustain (keyless share + keyed credit rates); 1/s for a plain client. */
  private rpcRate(): number {
    return this.deps.rpc.budgetPerSec?.() ?? COLLECTOR_LIMITS.rpcPerSecond;
  }

  private repaired(r: Repair, tx: { meta: { err: unknown; logMessages?: string[] | null } | null }) {
    this.repairedSigs.set(r.signature, this.deps.now());
    // Nothing to ingest (failed / no logs): still remembered as handled, so a later overlapping audit does not
    // report the same transaction as missing again.
    if (!tx.meta || tx.meta.err || !tx.meta.logMessages) {
      const seen = this.seen.get(r.pool) ?? new Map<string, number>();
      seen.set(r.signature, this.deps.now());
      this.seen.set(r.pool, seen);
    }
    this.logRepair({ kind: 'repaired', pool: r.pool, waitedSec: Math.round((this.deps.now() - r.queuedAt) / 1000), attempts: r.attempts, ...(tx.meta?.err ? { error: 'failed tx' } : !tx.meta?.logMessages ? { error: 'no logs' } : {}) });
  }

  private repairFailed(r: Repair, error: string) {
    this.stats.repairFetchFailures++;
    r.lastError = error.slice(0, 120);
    this.logRepair({ kind: 'repair_failed', pool: r.pool, attempts: r.attempts, error: r.lastError });
  }

  /**
   * The free-provider pass, by importance (stops for the tick as soon as no endpoint can take a request):
   *   1. visible / expanded pools: truncated-log lookups and missing-swap repairs (≤ half the budget while audits
   *      are due), then their audits, then their gaps that still affect the 1H window;
   *   2. baseline / fill pools: the same three, in the same order;
   *   3. gaps that only affect the 6H window (lowest: historical repair).
   * Gaps that can no longer affect any served window are dropped instead of repaired.
   */
  private async workWith(budget: number, deadline: number, now: number): Promise<number> {
    this.tickStopped = false;
    this.auditFailedThisTick = false;
    this.gapFailedThisTick = false;
    if (budget > 0 && this.clock.latestSlot > 0 && now - this.lastClockRef >= COLLECTOR_LIMITS.clockRefMs) {
      this.lastClockRef = now;
      budget--;
      // A slot a few seconds old (confirmed, block time recorded).
      const slot = this.clock.latestSlot - 16;
      try {
        const t = await this.deps.rpc.call<number | null>('getBlockTime', [slot]);
        if (t) this.clock.addReference(slot, t, now);
      } catch (err) {
        if (isRpcBusy(err)) {
          budget++;
          this.stopTick();
        }
        // otherwise: next minute
      }
    }
    const hi = (pool: string) => this.tierOf(pool) <= 1;
    const lo = (pool: string) => !hi(pool);
    const recent = (g: Gap) => g.to > now - COLLECTOR_LIMITS.gapRecentMs;
    budget = await this.runFallbacks(budget, deadline, hi);
    budget = await this.runRepairs(budget, deadline, hi);
    budget = await this.runAudits(budget, deadline, hi);
    budget = await this.runGaps(budget, deadline, (g) => hi(g.pool) && recent(g));
    budget = await this.runFallbacks(budget, deadline, lo);
    budget = await this.runRepairs(budget, deadline, lo);
    budget = await this.runAudits(budget, deadline, lo);
    budget = await this.runGaps(budget, deadline, (g) => lo(g.pool) && recent(g));
    budget = await this.runGaps(budget, deadline, (g) => !recent(g));
    return budget;
  }

  /** Set when an RPC call could not be sent (every endpoint cooling / paced out) or failed: no more free-provider work this tick. */
  private tickStopped = false;
  /** This tick's RPC deadline (paged audits / gap listings and transaction batches stop at it; the work stays queued). */
  private tickDeadline = Infinity;
  private pastDeadline(): boolean {
    return this.deps.now() >= this.tickDeadline;
  }
  /** A failed audit / backfill stops further audits / backfills this tick (one failure per tick, not a cascade). */
  private auditFailedThisTick = false;
  private gapFailedThisTick = false;
  private stopTick() {
    this.tickStopped = true;
    this.stats.rpcBusy++;
  }

  private async runFallbacks(budget: number, deadline: number, which: (pool: string) => boolean): Promise<number> {
    for (const f of [...this.fallbacks]) {
      if (budget <= 0 || this.tickStopped || this.deps.now() >= deadline) break;
      if (!which(f.pool)) continue;
      budget--;
      try {
        await this.vaultFallback(f.pool, f.signature, f.t);
        this.fallbacks.splice(this.fallbacks.indexOf(f), 1);
      } catch (err) {
        if (isRpcBusy(err)) {
          budget++;
          this.stopTick();
          break;
        }
        // A rate limit defers the lookup; only real failures (or 5 minutes of waiting) give up.
        if (!isRateLimited(err)) f.attempts++;
        if (f.attempts >= 3 || this.deps.now() - f.t > COLLECTOR_LIMITS.pricingWaitMs) {
          // Unknown turnover at that moment: not covered rather than guessed.
          this.fallbacks.splice(this.fallbacks.indexOf(f), 1);
          this.volumes.punchHole(f.pool, f.t - 1_000, f.t + 1_000);
        }
        break;
      }
    }
    return budget;
  }

  /** Missing-swap repairs of these pools; at most half the budget while their audits are due, so repairs cannot make every other pool overdue. */
  private async runRepairs(budget: number, deadline: number, which: (pool: string) => boolean): Promise<number> {
    const now = this.deps.now();
    const anyDue = [...this.pools.values()].some((e) => which(e.address) && e.subId !== null && e.auditFloor !== null && now >= e.nextAuditAt);
    let repairBudget = anyDue ? Math.ceil(budget / 2) : budget;
    const tried = new Set<Repair>();
    while (budget > 0 && repairBudget > 0 && !this.tickStopped && this.deps.now() < deadline) {
      const r = this.repairs.find((x) => which(x.pool) && !tried.has(x));
      if (!r) break; // every queued repair of these pools tried once this tick
      tried.add(r);
      budget--;
      repairBudget--;
      r.attempts++;
      try {
        const tx = await this.deps.rpc.call<{
          slot?: number;
          blockTime: number | null;
          meta: { err: unknown; logMessages?: string[] | null } | null;
        } | null>('getTransaction', [r.signature, TX_OPTIONS]);
        if (!tx) throw new Error('transaction not available yet');
        this.repairs.splice(this.repairs.indexOf(r), 1);
        this.repaired(r, tx);
        if (!tx.meta || tx.meta.err || !tx.meta.logMessages) continue;
        const bt = (tx.blockTime ?? r.blockTime) * 1000;
        const t = this.clock.references > 0 && tx.slot ? Math.min(bt + 999, Math.max(bt, this.clock.timeOf(tx.slot, bt + 999))) : bt + 500;
        if (this.ingestLogs(r.pool, r.signature, tx.meta.logMessages, t, true)) this.stats.auditRepaired++;
      } catch (err) {
        if (isRpcBusy(err)) {
          budget++;
          r.attempts--;
          this.stopTick();
          break;
        }
        this.repairFailed(r, errorMessage(err));
        // Keep it queued (the pool stays unverified meanwhile), behind the others; retried next tick.
        this.repairs.push(...this.repairs.splice(this.repairs.indexOf(r), 1));
        // A failing / rate-limited RPC: no more calls this tick (the client is cooling down).
        if (!/not available yet/.test(errorMessage(err))) break;
      }
    }
    return budget;
  }

  /** Due audits of these pools: fastest cadence (expanded) first, then strictly oldest-due first (no tier starves another). */
  private async runAudits(budget: number, deadline: number, which: (pool: string) => boolean): Promise<number> {
    const now = this.deps.now();
    const due = [...this.pools.values()]
      .filter((e) => which(e.address) && e.subId !== null && e.auditFloor !== null && now >= e.nextAuditAt)
      .sort((a, b) => Number(b.auditMs <= 30_000) - Number(a.auditMs <= 30_000) || a.nextAuditAt - b.nextAuditAt);
    for (const entry of due) {
      if (budget <= 0 || this.tickStopped || this.auditFailedThisTick || this.deps.now() >= deadline) break;
      const failuresBefore = this.stats.auditFailures;
      const used = await this.auditPool(entry, Math.min(budget, COLLECTOR_LIMITS.auditPages));
      budget -= used;
      // A failing audit: no more audits this tick (the client is cooling that endpoint; other work may still use another).
      if (this.stats.auditFailures > failuresBefore) this.auditFailedThisTick = true;
    }
    return budget;
  }

  /** Gap backfill for the gaps selected, highest-priority pools first (stable for equal priority). */
  private async runGaps(budget: number, deadline: number, which: (g: Gap) => boolean): Promise<number> {
    const now = this.deps.now();
    // Drop what can no longer matter or cannot be recovered, before spending anything.
    for (const gap of [...this.gaps]) {
      const reason = !this.pools.has(gap.pool)
        ? 'untracked'
        : gap.to - gap.from > COLLECTOR_LIMITS.maxBackfillGapMs
          ? 'too-long'
          : gap.attempts >= 3
            ? 'failing'
            : now - gap.to > COLLECTOR_LIMITS.gapRelevantMs
              ? 'irrelevant'
              : null;
      if (!reason) continue;
      this.gaps.splice(this.gaps.indexOf(gap), 1);
      // A pool no longer observed does not need its gap (nothing is shown for it).
      if (reason !== 'untracked') this.noteUnrecovered(gap, reason);
    }
    const queue = this.gaps
      .filter(which)
      .sort((a, b) => (this.priority.get(a.pool) ?? 1e9) - (this.priority.get(b.pool) ?? 1e9) || b.to - a.to);
    for (const gap of queue) {
      if (budget <= 0 || this.tickStopped || this.gapFailedThisTick || this.deps.now() >= deadline) break;
      if (!this.gaps.includes(gap)) continue;
      try {
        this.stats.backfillSteps++;
        const r = await this.backfillStep(gap, budget);
        budget -= r.calls;
        if (r.state === 'busy') {
          this.gaps.splice(this.gaps.indexOf(gap), 1);
          this.noteUnrecovered(gap, `busy:${gap.todo?.length ?? '>5000 signatures'}`);
        } else if (r.state === 'done') this.gaps.splice(this.gaps.indexOf(gap), 1);
        else break; // partial: the budget is spent; continue next tick
      } catch (err) {
        if (isRpcBusy(err)) {
          this.stopTick();
          break;
        }
        this.stats.backfillFailures++;
        // Free endpoints rate-limit bursts: wait for the cooldown without using up the gap's attempts.
        if (!isRateLimited(err)) gap.attempts++;
        gap.lastError = errorMessage(err).slice(0, 120);
        this.deps.log.warn('onchain.backfill_failed', {
          pool: gap.pool,
          error: errorMessage(err),
        });
        budget--;
        this.gapFailedThisTick = true;
        break;
      }
    }
    return budget;
  }

  /** Validation: every counted swap of up to 5 watched pools for an hour ([signature, tMs, quoteRaw, source]). */
  private readonly watched = new Map<string, { until: number; log: [string, number, number, string][] }>();

  watch(pools: string[], now = this.deps.now()) {
    for (const [p, w] of this.watched) if (w.until < now) this.watched.delete(p);
    for (const p of pools.slice(0, 5)) if (!this.watched.has(p) && this.watched.size < 5) this.watched.set(p, { until: now + 3_600_000, log: [] });
  }

  watchLog(pool: string) {
    return this.watched.get(pool)?.log ?? null;
  }

  private readonly unrecovered: {
    pool: string;
    reason: string;
    gapSec: number;
    at: number;
    error: string | null;
  }[] = [];

  private noteUnrecovered(gap: Gap, reason: string) {
    this.stats.unrecoveredGaps++;
    const rec = {
      pool: gap.pool,
      reason,
      gapSec: Math.round((gap.to - gap.from) / 1000),
      at: this.deps.now(),
      error: gap.lastError ?? null,
    };
    this.unrecovered.push(rec);
    if (this.unrecovered.length > 50) this.unrecovered.shift();
    this.deps.log.info('onchain.gap_unrecovered', rec);
  }

  /** Pool → position in the selection (looked-at assets, then by volume): backfill order. */
  private priority = new Map<string, number>();
  /**
   * Pool → importance for scheduling under a constrained RPC: 0 expanded asset, 1 visible asset (its top pools),
   * 2 baseline (busiest pools / top Markets assets), 3 fill. Lower first: current verification of what people are
   * looking at comes before anything else, and old low-value repair comes last.
   */
  private tiers = new Map<string, number>();
  private tierOf(pool: string): number {
    return this.tiers.get(pool) ?? 2;
  }
  private readonly repairs: Repair[] = [];

  /**
   * Verification (the free stream can silently drop notifications on a live
   * socket): each tracked pool is audited on its own cadence — busy and
   * looked-at pools most often. An audit lists the pool's signatures since the
   * last verified point and checks every successful one was received; one that
   * was not is fetched and counted ("repaired"). A loss makes every pool on that
   * socket due for audit at once; a pool missing several is resubscribed. A
   * pool's windows are authoritative only while its last successful audit is
   * recent (see windows()); a failing or rate-limited audit therefore fails
   * closed. Audits never look before this instance's first subscription (+5 s),
   * so a restart (empty dedupe set) cannot double count.
   */
  /** Verify one pool from its last verified point to now − settle; returns RPC calls used. */
  private async auditPool(entry: PoolEntry, maxPages: number): Promise<number> {
    const now = this.deps.now();
    let from = Math.max(entry.auditFloor!, entry.auditedTo ?? 0);
    const horizon = now - COLLECTOR_LIMITS.auditHorizonMs;
    if (from < horizon) {
      // Too long unverified (e.g. RPC outage): that span can no longer be checked → not covered.
      this.volumes.punchHole(entry.address, from, horizon);
      from = horizon;
    }
    const to = now - COLLECTOR_LIMITS.auditSettleMs;
    this.stats.audits++;
    let calls = 0;
    const sigs: { signature: string; err: unknown; blockTime: number | null }[] = [];
    let before: string | undefined;
    let reached = false;
    try {
      for (let page = 0; page < maxPages; page++) {
        if (page > 0 && this.pastDeadline()) {
          // Out of time this tick: the audit stays due and starts over next tick (no failure; nothing half-applied).
          this.tickStopped = true;
          return calls;
        }
        const res = await this.rpcCall<{ signature: string; err: unknown; blockTime: number | null }[]>(
          'getSignaturesForAddress',
          [entry.address, { limit: 1000, ...(before ? { before } : {}), commitment: 'confirmed' }],
        );
        calls++;
        sigs.push(...res);
        const oldest = res[res.length - 1];
        if (res.length < 1000 || !oldest || (oldest.blockTime ?? 0) * 1000 < from - 2_000) {
          reached = true;
          break;
        }
        before = oldest.signature;
      }
    } catch (err) {
      // Nothing could be sent (every endpoint cooling / paced out): the audit stays due; no failure, no log line.
      if (isRpcBusy(err)) {
        this.stopTick();
        return calls;
      }
      this.stats.auditFailures++;
      entry.nextAuditAt = now + COLLECTOR_LIMITS.auditRetryMs;
      this.deps.log.warn('onchain.audit_failed', { pool: entry.address, error: errorMessage(err).slice(0, 120) });
      return Math.max(calls, 1);
    }
    if (!reached) {
      // More signatures than one audit may list: this interval stays unverified (the pool fails closed).
      this.stats.auditIncomplete++;
      entry.lastAuditIncomplete = true;
      this.logRepair({ kind: 'incomplete', pool: entry.address, n: calls, behindSec: Math.round((now - from) / 1000) });
      entry.nextAuditAt = now + COLLECTOR_LIMITS.auditRetryMs;
      return calls;
    }
    const seen = this.seen.get(entry.address);
    for (const x of sigs) if (!seen?.has(x.signature) && this.repairedSigs.has(x.signature)) this.stats.auditRediscovered++;
    const missing = sigs.filter(
      (x) =>
        !x.err &&
        x.blockTime !== null &&
        x.blockTime * 1000 + 999 >= from &&
        x.blockTime * 1000 <= to &&
        !ZERO_SIGNATURE.test(x.signature) &&
        !seen?.has(x.signature) &&
        !this.repairs.some((r) => r.signature === x.signature),
    );
    entry.auditedTo = to;
    entry.lastAuditOkAt = now;
    entry.lastAuditIncomplete = false;
    entry.nextAuditAt = now + entry.auditMs;
    this.stats.auditOk++;
    if (missing.length === 0) return calls;
    this.stats.auditMissing += missing.length;
    const bts = missing.map((m) => m.blockTime! * 1000);
    const repairCap = this.rpcRate() > COLLECTOR_LIMITS.rpcPerSecond ? COLLECTOR_LIMITS.maxRepairsPerAuditKeyed : COLLECTOR_LIMITS.maxRepairsPerAudit;
    if (missing.length > repairCap) {
      // Too many to fetch one by one within the RPC budget: not covered rather than starving every other pool.
      this.stats.repairsAbandoned += missing.length;
      this.volumes.punchHole(entry.address, Math.min(...bts), Math.max(...bts) + 999);
    } else for (const m of missing) this.repairs.push({ pool: entry.address, signature: m.signature, blockTime: m.blockTime!, queuedAt: now, attempts: 0 });
    this.logRepair({
      kind: 'missing',
      pool: entry.address,
      n: missing.length,
      // Block times of the missing swaps, relative to this instance's start and to the pool's current subscription.
      fromStartSec: Math.round((Math.min(...bts) - this.startedAt) / 1000),
      toStartSec: Math.round((Math.max(...bts) - this.startedAt) / 1000),
      subscribedAtStartSec: entry.subscribedAt === null ? null : Math.round((entry.subscribedAt - this.startedAt) / 1000),
      auditedFromStartSec: Math.round((from - this.startedAt) / 1000),
      conn: entry.conn?.id ?? null,
      queued: this.repairs.length,
    });
    this.deps.log.warn('onchain.audit_missing', { pool: entry.address, missing: missing.length });
    const conn = entry.conn;
    if (conn) {
      // Losses come in bursts per socket: every pool on it is audited now.
      this.stats.socketAudits++;
      for (const addr of conn.pools) {
        const e = this.pools.get(addr);
        if (e && e !== entry) e.nextAuditAt = Math.min(e.nextAuditAt, now);
      }
    }
    if (missing.length >= 3 && conn?.state === 'open' && entry.subId !== null && entry.replacingSub === null) {
      // The subscription looks dead: subscribe again, make-before-break — the old subscription keeps streaming
      // until the new one is confirmed (overlap deduplicated), so the switch itself loses no swaps. (Before, the
      // pool was unsubscribed until the next tick; on a busy pool that gap held ≥ 3 swaps, so the next audit
      // resubscribed again: a self-sustaining loop of losses and repairs.)
      this.stats.auditResubscribes++;
      this.logRepair({ kind: 'resubscribe', pool: entry.address, n: missing.length, conn: conn.id });
      entry.replacingSub = entry.subId;
      const id = reqIds++;
      conn.pendingReq.set(id, { pool: entry.address, sentAt: now });
      this.send(conn, { jsonrpc: '2.0', id, method: 'logsSubscribe', params: [{ mentions: [entry.address] }, { commitment: 'confirmed' }] });
    }
    return calls;
  }

  /**
   * Recover the swaps of one gap: list the pool's signatures after the last
   * processed one (or since the gap start), then fetch them oldest first over
   * as many ticks as needed. The gap counts as covered only once all are in.
   */
  private async backfillStep(gap: Gap, budget: number): Promise<{ calls: number; state: 'done' | 'busy' | 'partial' }> {
    let calls = 0;
    if (gap.todo === null) {
      const last = this.lastSig.get(gap.pool)?.signature;
      const until = last && !ZERO_SIGNATURE.test(last) ? last : undefined;
      const sigs: {
        signature: string;
        err: unknown;
        blockTime: number | null;
      }[] = [];
      // Start right after the gap: the first signature seen live after it is a known point on the chain, so a busy
      // pool's listing does not have to walk back through everything that arrived live since. If that anchored
      // listing comes back empty (unknown anchor, or a genuinely quiet gap), list from now as before.
      const anchor = this.anchorAfter(gap.pool, gap.to);
      let before: string | undefined = anchor ?? undefined;
      let anchored = anchor !== null;
      let reachedStart = false;
      for (let page = 0; page < COLLECTOR_LIMITS.backfillPages; page++) {
        if (page > 0 && this.pastDeadline()) {
          // Out of time this tick: listed again next time (the gap stays queued, not counted as failing).
          this.tickStopped = true;
          return { calls, state: 'partial' };
        }
        const res = await this.rpcCall<{ signature: string; err: unknown; blockTime: number | null }[]>(
          'getSignaturesForAddress',
          [
            gap.pool,
            // Newest first, without `until` (cut client-side below): an unknown `until` must not fail or widen the list.
            {
              limit: 1000,
              ...(before ? { before } : {}),
              commitment: 'confirmed',
            },
          ],
        );
        calls++;
        if (anchored && page === 0 && res.length === 0) {
          anchored = false;
          before = undefined;
          page--;
          continue;
        }
        sigs.push(...res);
        const oldest = res[res.length - 1];
        const foundLast = until !== undefined && res.some((x) => x.signature === until);
        if (foundLast || res.length < 1000 || !oldest || (oldest.blockTime ?? 0) * 1000 < gap.from - 30_000) {
          reachedStart = true;
          break;
        }
        before = oldest.signature;
      }
      if (!reachedStart) return { calls, state: 'busy' };
      // Never rely on the provider honouring `until`: cut the list at the last processed signature
      // ourselves; if it is not in the list, keep only the gap's own time range.
      const cut = until ? sigs.findIndex((x) => x.signature === until) : -1;
      const fresh = cut >= 0 ? sigs.slice(0, cut) : sigs.filter((x) => x.blockTime !== null && x.blockTime * 1000 >= gap.from);
      // Only the gap itself (+30 s): later transactions arrived live; already-seen ones are skipped.
      const seenPool = this.seen.get(gap.pool);
      gap.todo = fresh
        .filter((s) => !s.err && s.blockTime !== null && s.blockTime * 1000 <= gap.to + 30_000 && !seenPool?.has(s.signature))
        .map((s) => ({ signature: s.signature, blockTime: s.blockTime! }))
        .reverse();
      if (gap.todo.length > COLLECTOR_LIMITS.maxTxPerGap) return { calls, state: 'busy' };
    }
    type Tx = {
      slot?: number;
      blockTime: number | null;
      meta: { err: unknown; logMessages?: string[] | null } | null;
    } | null;
    while (gap.todo.length > 0 && calls < budget && !this.pastDeadline()) {
      const seen = this.seen.get(gap.pool);
      while (gap.todo.length > 0 && seen?.has(gap.todo[0]!.signature)) gap.todo.shift();
      // A few fetches at a time (oldest first); results are applied in order.
      const batch = gap.todo.slice(0, Math.min(COLLECTOR_LIMITS.backfillConcurrency, budget - calls)).filter((x) => !seen?.has(x.signature));
      if (batch.length === 0) break;
      const txs = await Promise.all(batch.map((x) => this.rpcCall<Tx>('getTransaction', [x.signature, TX_OPTIONS])));
      calls += batch.length;
      for (let i = 0; i < batch.length; i++) {
        const tx = txs[i];
        const sig = batch[i]!;
        if (!tx) throw new Error('transaction not available yet');
        gap.todo.shift();
        if (!tx.meta || tx.meta.err || !tx.meta.logMessages) continue;
        const bt = (tx.blockTime ?? sig.blockTime) * 1000;
        // Same time base as live swaps: slot clock, kept within the block's second.
        const t = this.clock.references > 0 && tx.slot ? Math.min(bt + 999, Math.max(bt, this.clock.timeOf(tx.slot, bt + 999))) : bt + 500;
        this.ingestLogs(gap.pool, sig.signature, tx.meta.logMessages, t, true);
      }
    }
    if (gap.todo.length > 0) return { calls, state: 'partial' };
    this.volumes.addCovered(gap.pool, gap.from, gap.to);
    this.stats.backfilledGaps++;
    return { calls, state: 'done' };
  }

  /**
   * Truncated logs: the event may be missing. The pool's own vault balances in
   * the transaction give the exact quote turnover; quote and asset moving in
   * opposite directions identifies a swap (deposits/withdrawals move both the
   * same way). The fee is estimated from the pool's realised fee rate (flagged).
   */
  private async vaultFallback(pool: string, signature: string, tMs: number) {
    const entry = this.pools.get(pool);
    if (!entry) return;
    if (entry.kind === 'raydium-cpmm') {
      // CPMM vaults belong to a shared authority, not the pool: no per-pool attribution → not covered.
      this.volumes.punchHole(pool, tMs - 1_000, tMs + 1_000);
      return;
    }
    type Bal = {
      owner?: string;
      mint: string;
      uiTokenAmount: { amount: string };
    };
    const tx = await this.rpcCall<{
      meta: {
        err: unknown;
        preTokenBalances?: Bal[];
        postTokenBalances?: Bal[];
      } | null;
    } | null>('getTransaction', [signature, TX_OPTIONS]);
    if (!tx?.meta) throw new Error('transaction not available yet');
    if (tx.meta.err) return;
    const sum = (arr: Bal[] | undefined, mint: string) =>
      (arr ?? []).filter((b) => b.owner === pool && b.mint === mint).reduce((s, b) => s + Number(b.uiTokenAmount.amount), 0);
    const dq = sum(tx.meta.postTokenBalances, entry.quoteMint) - sum(tx.meta.preTokenBalances, entry.quoteMint);
    const da = sum(tx.meta.postTokenBalances, entry.assetMint) - sum(tx.meta.preTokenBalances, entry.assetMint);
    if (dq === 0 || da === 0 || Math.sign(dq) === Math.sign(da)) return; // not a swap
    const w = this.volumes.window(pool, 3_600_000, this.deps.now());
    const feeRate = w.volumeUsd > 0 ? w.feesUsd / w.volumeUsd : 0;
    const quoteRaw = Math.abs(dq);
    this.record(pool, tMs, quoteRaw, quoteRaw * feeRate, true, signature, 'fallback');
    this.stats.fallbackSwaps++;
  }

  /** The earliest signature seen live for this pool at or after `t` (a listing anchor), or null. */
  private anchorAfter(pool: string, t: number): string | null {
    const seen = this.seen.get(pool);
    if (!seen) return null;
    let best: string | null = null;
    let bestT = Infinity;
    for (const [sig, at] of seen) {
      if (at >= t && at < bestT && !ZERO_SIGNATURE.test(sig)) {
        best = sig;
        bestT = at;
      }
    }
    return best;
  }

  /**
   * Per-minute scheduling snapshot for the stats log: queues and, per DEX kind, how many tracked pools are complete,
   * warming or being verified for 5M and 1H right now (retained last-verified values count as complete).
   */
  scheduleSnapshot(now = this.deps.now()) {
    const byKind: Record<string, Record<'5m' | '1h', { complete: number; retained: number; warming: number; unverified: number; down: number }>> = {};
    for (const e of this.pools.values()) {
      const kind = e.kind.startsWith('raydium') ? 'raydium' : e.kind;
      const k = (byKind[kind] ??= { '5m': { complete: 0, retained: 0, warming: 0, unverified: 0, down: 0 }, '1h': { complete: 0, retained: 0, warming: 0, unverified: 0, down: 0 } });
      const w = this.windows(e.address, now);
      for (const tf of ['5m', '1h'] as const) {
        const st = w?.status[tf];
        if (!w || !st) k[tf].down++;
        else if (st === 'complete') {
          k[tf].complete++;
          if (w.retained?.[tf]) k[tf].retained++;
        } else k[tf][st]++;
      }
    }
    const tiers = [0, 0, 0, 0];
    for (const e of this.pools.values()) tiers[Math.min(3, this.tierOf(e.address))]!++;
    return {
      tracked: this.pools.size,
      tiers,
      gaps: this.gaps.length,
      repairs: this.repairs.length,
      fallbacks: this.fallbacks.length,
      auditsDue: [...this.pools.values()].filter((e) => e.subId !== null && e.auditFloor !== null && now >= e.nextAuditAt).length,
      byKind,
    };
  }

  private pruneSeen(now: number) {
    for (const [, m] of this.seen) for (const [sig, t] of m) if (now - t > COLLECTOR_LIMITS.dedupeMs) m.delete(sig);
    for (const [sig, t] of this.repairedSigs) if (now - t > COLLECTOR_LIMITS.dedupeMs) this.repairedSigs.delete(sig);
  }

  // ---- persistence ----------------------------------------------------------------

  async flush(now = this.deps.now()): Promise<void> {
    this.stateDirty = false;
    this.lastFlush = now;
    // One consistent snapshot, taken synchronously before any write: a swap processed while the
    // writes are in flight is in neither the records nor lastSig, so after a restart it is backfilled.
    const minutes = [...this.dirtyMinutes];
    this.dirtyMinutes.clear();
    const records = minutes
      .map((m) => [m, this.volumes.minuteRecord(m)] as const)
      .filter(([m, rec]) => Object.keys(rec).length > 0 || this.savedMinutes.has(m));
    try {
      const pools: PersistedState['pools'] = {};
      for (const addr of new Set([...this.pools.keys(), ...this.volumes.pools()])) {
        const entry = this.pools.get(addr);
        const observing = entry?.subId != null;
        const cov = this.volumes.coverage(addr);
        const since = this.volumes.observedSince(addr, now);
        if (observing && since !== null) cov.push([since, now]);
        if (cov.length === 0 && !this.lastSig.has(addr)) continue;
        pools[addr] = {
          cov,
          lastSig: this.lastSig.get(addr)?.signature ?? null,
          observing,
        };
      }
      const state: PersistedState = {
        v: 1,
        savedAt: now,
        pools,
        sol: this.prices.serialize(),
        pending: [...this.pending],
        gaps: this.gaps.map((g) => [g.pool, g.from, g.to]),
        fallbacks: this.fallbacks.map((x) => [x.pool, x.signature, x.t]),
        verified: Object.fromEntries([...this.lastVerified].filter(([addr]) => this.pools.has(addr))),
      };
      for (const [m, rec] of records) {
        await this.deps.storage.put(`oc:m:${m}`, rec);
        this.savedMinutes.add(m);
      }
      await this.deps.storage.put('oc:state', state);
      const cutoff = Math.floor((now - RETAIN_MS) / 60_000);
      const old = [...this.savedMinutes].filter((m) => m < cutoff);
      if (old.length > 0) {
        await this.deps.storage.delete(old.map((m) => `oc:m:${m}`));
        old.forEach((m) => this.savedMinutes.delete(m));
      }
      this.stats.flushes++;
    } catch (err) {
      for (const m of minutes) this.dirtyMinutes.add(m);
      this.deps.log.warn('onchain.flush_failed', { error: errorMessage(err) });
    }
  }

  // ---- reads ------------------------------------------------------------------------

  /** Is this pool in the observation set? (Tracked with no window view = its stream is down, not "outside the set".) */
  tracks(address: string): boolean {
    return this.pools.has(address);
  }

  /** Healthy = subscription confirmed on a connection that showed life within 30 s. */
  private healthyAt(entry: PoolEntry, now: number): number | null {
    const c = entry.conn;
    if (!c || c.state !== 'open' || entry.subId === null) return null;
    return now - c.lastAliveAt <= COLLECTOR_LIMITS.aliveForMs ? c.lastAliveAt : null;
  }

  /**
   * Why a pool's complete windows may not be shown right now (null = verified):
   * its last successful audit is too old (failing / rate-limited / overdue), or a
   * repair, truncated-log lookup or SOL pricing is still pending. (A gap being
   * backfilled is a coverage hole: only windows spanning it are warming.)
   */
  verification(address: string, now = this.deps.now()): string | null {
    const e = this.pools.get(address);
    if (!e) return 'untracked';
    if (e.lastAuditOkAt === null) return 'not yet audited';
    if (now - e.lastAuditOkAt > 2 * e.auditMs + 30_000) return 'audit overdue';
    if (this.repairs.some((r) => r.pool === address)) return 'repair pending';
    if (this.fallbacks.some((f) => f.pool === address)) return 'lookup pending';
    if (this.pending.some((p) => p.pool === address)) return 'pricing pending';
    return null;
  }

  /**
   * Short-window values for a pool. A value is authoritative only when the
   * socket and subscription are healthy (≤ 45 s), the window was observed in
   * full, and the pool is verified (recent successful audit, nothing pending).
   * Otherwise: 'warming' (not yet observed for the whole window) or
   * 'unverified' (observed, but not currently verified) — never a value.
   */
  windows(address: string, now = this.deps.now()): OnchainWindowView | null {
    const entry = this.pools.get(address);
    if (!entry) return null;
    const healthy = this.healthyAt(entry, now);
    const live = healthy !== null && now - healthy <= LIVE_MAX_AGE_MS;
    const retained = this.lastVerified.get(address);
    const fresh = (v: VerifiedWindow | undefined): v is VerifiedWindow => v !== undefined && now - v.at <= COLLECTOR_LIMITS.retainVerifiedMs;
    if (!live && !Object.values(retained ?? {}).some(fresh)) return null;
    const unverified = live ? this.verification(address, now) : 'reconnecting';
    const view: OnchainWindowView = { at: healthy ?? 0, volume: {}, fees: {}, status: {}, observed: {}, lpAttributed: entry.kind === 'orca' };
    const end = windowEnd(now);
    const empty: WindowValue = { volumeUsd: 0, feesUsd: 0, feesEstimated: false, trades: 0, complete: false };
    for (const [tf, ms] of Object.entries(WINDOWS) as [OnchainTimeframe, number][]) {
      const w: WindowValue = live ? this.volumes.window(address, ms, end) : empty;
      if (live && w.complete && unverified === null) {
        view.volume[tf] = w.volumeUsd;
        view.fees[tf] = { usd: w.feesUsd, estimated: w.feesEstimated };
        view.status[tf] = 'complete';
        // Verified now: this is what the pool keeps showing while the next window is observed / audited.
        this.lastVerified.set(address, { ...(this.lastVerified.get(address) ?? {}), [tf]: { at: now, end, volumeUsd: w.volumeUsd, feesUsd: w.feesUsd, feesEstimated: w.feesEstimated } });
        continue;
      }
      const kept = retained?.[tf];
      if (fresh(kept)) {
        // Stale-while-revalidate: the last verified value stays, replaced atomically once the new window verifies.
        view.volume[tf] = kept.volumeUsd;
        view.fees[tf] = { usd: kept.feesUsd, estimated: kept.feesEstimated };
        view.status[tf] = 'complete';
        (view.retained ??= {})[tf] = !live ? 'reconnecting' : w.complete ? 'being verified' : 'window being observed';
        (view.retainedWindow ??= {})[tf] = { at: kept.at, end: kept.end };
        if (view.at === 0 || kept.at > view.at) view.at = Math.max(view.at, kept.at);
        continue;
      }
      view.volume[tf] = null;
      view.fees[tf] = null;
      view.status[tf] = w.complete ? 'unverified' : 'warming';
      if (!w.complete && live) view.observed![tf] = this.volumes.coveredMs(address, end - ms, end);
    }
    if (!live && !view.retained) return null;
    return view;
  }

  /** Test / diagnostics: the retained (last verified) windows of a pool. */
  retainedWindows(address: string): Partial<Record<OnchainTimeframe, VerifiedWindow>> | undefined {
    return this.lastVerified.get(address);
  }

  /** Our own 24 h figure (for validation against the DEX's native 24 h; not displayed). */
  window24h(address: string, now = this.deps.now()): WindowValue {
    return this.volumes.window(address, 24 * 3_600_000, windowEnd(now));
  }

  diagnostics(addresses: string[] = [], series = 0) {
    const now = this.deps.now();
    const pools = (addresses.length > 0 ? addresses : [...this.pools.keys()].slice(0, 25)).map((a) => {
      const e = this.pools.get(a);
      const w = Object.fromEntries(Object.entries(WINDOWS).map(([tf, ms]) => [tf, this.volumes.window(a, ms, windowEnd(now))]));
      return {
        address: a,
        kind: e?.kind ?? null,
        verification: this.verification(a, now),
        /** What the API would serve now (complete = shown). */
        served: this.windows(a, now)?.status ?? null,
        auditEverySec: e ? Math.round(e.auditMs / 1000) : null,
        lastAuditOkAgoSec: e?.lastAuditOkAt ? Math.round((now - e.lastAuditOkAt) / 1000) : null,
        verifiedLagSec: e?.auditedTo ? Math.round((now - e.auditedTo) / 1000) : null,
        repairsQueued: this.repairs.filter((r) => r.pool === a).length,
        oldestRepairSec: (() => {
          const q = this.repairs.filter((r) => r.pool === a);
          return q.length > 0 ? Math.round((now - Math.min(...q.map((r) => r.queuedAt))) / 1000) : null;
        })(),
        quote: e?.quote ?? null,
        subscribed: e?.subId != null,
        observedSinceSec: (() => {
          const s = this.volumes.observedSince(a, now);
          return s === null ? null : Math.round((now - s) / 1000);
        })(),
        windows: w,
        // Per-minute totals for the last `series` minutes (validation): [epochMinute, volumeUsd, trades].
        minutes: series > 0 ? this.volumes.minuteSeries(a, Math.floor(now / 60_000) - series, Math.floor(now / 60_000)) : undefined,
        // Observed intervals (closed + the open one), for validation of the "complete" claim.
        coverage:
          series > 0
            ? [
                ...this.volumes.coverage(a),
                ...(() => {
                  const since = this.volumes.observedSince(a, now);
                  return since !== null ? [[since, now] as [number, number]] : [];
                })(),
              ]
            : undefined,
      };
    });
    return {
      /** Windows end here (now − settle), in block time. */
      windowEnd: windowEnd(now),
      slotClockRefs: this.clock.references,
      tracked: this.pools.size,
      subscribed: [...this.pools.values()].filter((e) => e.subId !== null).length,
      connections: this.connections.map((c) => ({
        id: c.id,
        // Scheme and host only: the URL itself may carry the provider's API key.
        url: endpointOrigin(c.url),
        state: c.state,
        pools: c.pools.size,
        subs: c.subToPool.size,
        aliveAgoSec: c.lastAliveAt ? Math.round((now - c.lastAliveAt) / 1000) : null,
        openedAgoSec: c.openedAt ? Math.round((now - c.openedAt) / 1000) : null,
        closes: c.closes,
        lastClose: c.lastClose,
        queued: c.queue.length,
        awaiting: c.pendingReq.size,
        messages: c.messages,
        megabytes: Math.round(c.bytes / 1e5) / 10,
      })),
      solPriceAgeSec: this.prices.latestAt() ? Math.round((now - this.prices.latestAt()!) / 1000) : null,
      pendingPricing: this.pending.length,
      gapsQueued: this.gaps.length,
      fallbacksQueued: this.fallbacks.length,
      uptimeSec: Math.round((now - this.startedAt) / 1000),
      repairQueue: {
        total: this.repairs.length,
        oldestSec: this.repairs.length > 0 ? Math.round((now - Math.min(...this.repairs.map((r) => r.queuedAt))) / 1000) : null,
        maxAttempts: this.repairs.reduce((m, r) => Math.max(m, r.attempts), 0),
        errors: [...new Set(this.repairs.map((r) => r.lastError).filter(Boolean))].slice(0, 5),
      },
      // Restart-relative event log (seconds since this instance started); filtered to the requested pools when given.
      repairLog: this.repairLog
        .filter((ev) => addresses.length === 0 || addresses.includes(ev.pool))
        .slice(-150)
        .map((ev) => ({ ...ev, t: Math.round((ev.t - this.startedAt) / 1000) })),
      unrecovered: this.unrecovered.slice(-20),
      stats: { ...this.stats },
      rpc: this.deps.rpc.health(),
      pools,
    };
  }
}
