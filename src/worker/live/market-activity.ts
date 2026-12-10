/**
 * Market Activity collector: CoinGecko's on-chain pools for each asset, kept current centrally.
 *
 * It runs inside the LiveMarket Durable Object's alarm loop (one fetcher, one budget). A reader's request only reads
 * what is held here and, at most, marks an asset as being looked at; it never causes a CoinGecko call of its own.
 *
 * Two kinds of work, both through the CallBudget:
 *   discovery — per asset, its pools by 24h volume (20 a page) until the rest cannot matter: the page is not full, a
 *               pool without 24h volume appears, the next page could add less than 0.2 %, or 5 pages were read. The
 *               pools holding 99.5 % of that volume (and every Meteora DLMM / DLMM Pro / DAMM v2 pool seen) are tracked.
 *   refresh   — tracked pools re-read 50 a call: pools of an asset someone has open every 30 s, pools trading in the
 *               last hour every 2.5 minutes, the rest every 20 minutes (at once when a quiet asset's token-level
 *               volume shows it trading again). One snapshot per pool, shared by both assets of an asset-to-asset pair.
 * The cadence is what the plan's 500,000 monthly calls allow with the token prices read every minute: about 15,000
 * calls a day in all for ~1,800 pools of ~190 assets (measured 5 Dec 2026), under the 18,000 daily cap.
 * A failed or refused call leaves the last snapshot in place with its fetch time; nothing is blanked or zeroed.
 * The intervals are never lengthened to save calls: when the budget has nothing for a lane, its work waits and the
 * collector says so (`limited`), so a reader is told that figures are arriving late rather than left to assume.
 * What is held (assets, their pools, the last snapshots) is exported for the owner's storage and imported after a
 * restart: a deploy costs no rediscovery, and a panel collected once is never "not fetched yet" again.
 * Coverage is measured, not assumed: tracked 24h volume against CoinGecko's own token-level 24h volume.
 */
import { coveredVolumes, isMeteora, type ActivityPool } from '../../shared/market-activity';
import type { Timeframe } from '../../shared/domain';
import { errorMessage, type Logger } from '../lib/log';
import { CallBudgetError, type CallLane } from '../providers/coingecko/budget';
import { POOLS_PER_CALL, POOLS_PER_PAGE, TOKENS_PER_CALL, type CoinGeckoClient, type CoinGeckoPool, type KeyUsage } from '../providers/coingecko/client';

export const ACTIVITY_TIMING = {
  /**
   * Re-discover an asset's pools this often (new pools, pools that started or stopped trading). A pool that starts to
   * matter sooner is found by the coverage check below, within `rediscoverMinMs`.
   */
  discoveryMs: 6 * 3_600_000,
  /** After a failed discovery: 1 minute doubling, at most the regular interval. */
  discoveryRetryMs: 60_000,
  /** An asset whose tracked pools fall below this share of CoinGecko's token-level 24h volume is re-discovered early… */
  rediscoverBelow: 0.9,
  /** …but not more often than this. */
  rediscoverMinMs: 15 * 60_000,
  maxPages: 5,
  /** Stop paging once another full page could add less than this share of the volume already seen. */
  tailShare: 0.002,
  /** Track the pools holding this share of the discovered 24h volume (at least `minPools`). */
  coverageTarget: 0.995,
  minPools: 3,
  /** Refresh intervals: an opened asset's pools, pools trading in the last hour, the rest. */
  watchedMs: 30_000,
  hotMs: 150_000,
  warmMs: 20 * 60_000,
  /**
   * A due pool waits up to this share of its own interval (hot: 30 s, quiet: 4 min) for its call to fill. Pools
   * fall due in small groups (each asset's pools were first read together); without the wait every group gets a call
   * of its own, less than half full — measured, that more than doubled the calls a day. Waiting lets groups merge
   * into full calls. Pools never read, and pools of an opened asset, do not wait.
   */
  fillWait: 0.2,
  /** A stored state older than this is not imported after a restart: its figures would describe another day. */
  restoreMaxAgeMs: 24 * 3_600_000,
  /** A pool is "hot" from this much volume in the last hour. */
  hotMinUsd: 100,
  /** A quiet asset whose token-level 24h volume rises by more than this (and 0.1 %) is trading again: its pools are re-read at once. */
  pokeMinUsd: 25,
  /** An opened asset stays prioritised this long after the last request for it. */
  watchMs: 90_000,
  /** Assets held only because someone opened them are dropped after this long without a request. */
  transientTtlMs: 30 * 60_000,
  maxTransient: 24,
  /** CoinGecko's token-level 24h volume (the coverage reference) is refreshed this often unless something else supplies it. */
  tokenVolumeMs: 5 * 60_000,
  /** The account's monthly usage counters are read this often (one credit each). */
  usageMs: 6 * 3_600_000,
  /** At most this many calls per slice: the alarm loop is never held by one provider. */
  maxCallsPerSlice: 12,
} as const;

export type ActivityStatus = 'ready' | 'warming' | 'pending' | 'no_pools';

/** Why an asset's pools are not held yet, and when collection can go on (unix ms; null = now, or not known). */
export interface PendingCollection {
  /**
   * queued = the fetch is under way or next in line; allowance = Solume's own CoinGecko call budget has nothing for
   * it right now; paused = CoinGecko rate-limited or failed repeatedly, calls resume at `resumesAt`; retrying = this
   * asset's last fetch failed, the next attempt is at `resumesAt`.
   */
  state: 'queued' | 'allowance' | 'paused' | 'retrying';
  resumesAt: number | null;
}

/** What the collector holds, in a form the owner can store and hand back after a restart (plain data, versioned). */
export interface StoredActivity {
  v: 1;
  at: number;
  assets: Omit<AssetState, 'watchUntil' | 'lastRequestAt'>[];
  pools: { pool: CoinGeckoPool; refreshedAt: number; owners: string[]; failures: number }[];
}

export interface ActivitySnapshot {
  /**
   * ready = every tracked pool has been refreshed at least once; warming = discovered, first refresh under way (buy /
   * sell volume not complete yet); pending = not discovered yet; no_pools = CoinGecko lists no traded pool for the token.
   */
  status: ActivityStatus;
  pools: ActivityPool[];
  discoveredAt: number | null;
  /** Traded pools seen at discovery, and whether more pages existed than were read. */
  discoveredPools: number;
  truncated: boolean;
  /** CoinGecko's token-level 24h volume and its fetch time (the coverage reference); null = not known. */
  tokenVolume24h: { usd: number; at: number } | null;
  /** Only while `status` is pending: why, and when collection can go on. */
  pending?: PendingCollection;
}

/** What the LiveMarket object answers for an asset; `known` = the mint is one of Solume's verified assets. */
export interface HeldActivity {
  enabled: boolean;
  known: boolean;
  now: number;
  snapshot: ActivitySnapshot | null;
  /** Pool refreshes are waiting on Solume's CoinGecko budget right now: the figures held are arriving later than their schedule. */
  limited?: boolean;
}

interface AssetState {
  mint: string;
  /** Kept for as long as the owner lists it (setAssets); false = held only while someone has it open. */
  listed: boolean;
  /** Lower = discovered sooner at equal urgency (the owner's order: busiest first). */
  order: number;
  tracked: string[];
  discoveredAt: number;
  nextDiscoveryAt: number;
  discoveryFailures: number;
  discoveredPools: number;
  truncated: boolean;
  noPools: boolean;
  tokenVolume24h: { usd: number; at: number } | null;
  /**
   * Consecutive discoveries that left the tracked pools below `rediscoverBelow` of the token-level volume: the early
   * re-discovery waits twice as long after each (an asset CoinGecko's pool list cannot cover is not asked every 15 minutes).
   */
  thinStreak: number;
  /** When the reference was last asked for (answered or not). */
  volumeAskedAt: number;
  /** When the token-level volume last showed a quiet asset trading again (its pools are due at the busy cadence since). */
  pokedAt: number;
  watchUntil: number;
  lastRequestAt: number;
}

interface PoolState {
  /** Latest snapshot (from discovery until the first refresh). */
  pool: CoinGeckoPool;
  /** When it was last refreshed through /pools/multi (0 = only seen at discovery). */
  refreshedAt: number;
  owners: Set<string>;
  failures: number;
}

export interface MarketActivityDeps {
  client: CoinGeckoClient;
  log: Logger;
  now: () => number;
}

type Job = { lane: CallLane; run: () => Promise<void> };

export class MarketActivityService {
  private readonly assets = new Map<string, AssetState>();
  private readonly pools = new Map<string, PoolState>();
  private universe: ReadonlySet<string> = new Set();
  private running = false;
  private lastUsageAt = 0;
  private keyUsage: (KeyUsage & { at: number }) | null = null;
  /** Token-level volumes are supplied from outside (the CoinGecko token-market provider) when this is recent. */
  private externalVolumeAt = 0;
  /** Something worth storing changed since the last export. */
  private dirty = false;
  private restoredAt: number | null = null;
  private readonly counters = {
    discoveries: 0,
    discoveryFailures: 0,
    refreshCalls: 0,
    poolsRefreshed: 0,
    refreshFailures: 0,
    identityMismatches: 0,
    volumeCalls: 0,
    lastDiscoveryAt: null as number | null,
    lastRefreshAt: null as number | null,
    lastFailure: null as { at: number; what: string; error: string } | null,
    restoredAssets: 0,
    lastSlice: null as { at: number; ms: number; calls: number; stoppedBy: string | null } | null,
  };

  constructor(private readonly deps: MarketActivityDeps) {}

  get configured(): boolean {
    return this.deps.client.configured;
  }

  /** Every verified asset: the only mints a request may open (nothing else can reach CoinGecko through a request). */
  setUniverse(mints: Iterable<string>): void {
    this.universe = new Set(mints);
  }

  /** The assets kept current whether or not anyone looks (the listed assets), most important first. */
  setAssets(mints: readonly string[]): void {
    // An empty list while assets are held is a failed read, not a market with nothing in it: what is held stays.
    if (mints.length === 0 && this.assets.size > 0) return;
    const now = this.deps.now();
    const wanted = new Set(mints);
    mints.forEach((mint, i) => {
      const a = this.assets.get(mint) ?? this.create(mint);
      a.listed = true;
      a.order = i;
    });
    for (const a of this.assets.values()) {
      if (!a.listed || wanted.has(a.mint)) continue;
      a.listed = false;
      // A collected asset that leaves the list (its volume or liquidity dipped under a threshold) is kept like one
      // somebody just looked at: if it is back within the half hour it costs no rediscovery.
      if (a.discoveredAt > 0) a.lastRequestAt = Math.max(a.lastRequestAt, now);
    }
    this.prune(now);
  }

  private create(mint: string): AssetState {
    const a: AssetState = { mint, listed: false, order: Number.MAX_SAFE_INTEGER, tracked: [], discoveredAt: 0, nextDiscoveryAt: 0, discoveryFailures: 0, discoveredPools: 0, truncated: false, noPools: false, tokenVolume24h: null, thinStreak: 0, volumeAskedAt: 0, pokedAt: 0, watchUntil: 0, lastRequestAt: 0 };
    this.assets.set(mint, a);
    return a;
  }

  /** Drop assets nobody lists or has opened recently, and pools no remaining asset tracks. */
  private prune(now: number): void {
    const transient = [...this.assets.values()].filter((a) => !a.listed);
    transient.sort((a, b) => b.lastRequestAt - a.lastRequestAt);
    transient.forEach((a, i) => {
      if (i >= ACTIVITY_TIMING.maxTransient || now - a.lastRequestAt > ACTIVITY_TIMING.transientTtlMs) this.drop(a);
    });
  }

  private drop(a: AssetState): void {
    for (const address of a.tracked) this.release(address, a.mint);
    this.assets.delete(a.mint);
  }

  private release(address: string, mint: string): void {
    const p = this.pools.get(address);
    if (!p) return;
    p.owners.delete(mint);
    if (p.owners.size === 0) this.pools.delete(address);
  }

  /**
   * A reader opened this asset's panel: its pools are refreshed first for a while. Returns false for a mint outside
   * the verified universe (nothing is created, nothing will be fetched).
   */
  watch(mint: string): boolean {
    const now = this.deps.now();
    let a = this.assets.get(mint);
    if (!a) {
      if (!this.universe.has(mint)) return false;
      a = this.create(mint);
      // Stamped before pruning: the newest request is the last one pruning would drop.
      a.lastRequestAt = now;
      this.prune(now);
    }
    a.watchUntil = now + ACTIVITY_TIMING.watchMs;
    a.lastRequestAt = now;
    return true;
  }

  /** CoinGecko's token-level 24h volume, supplied by another fetch of the same figure (no call is made for it here). */
  noteTokenVolume(mint: string, usd: number | null, at: number): void {
    this.externalVolumeAt = Math.max(this.externalVolumeAt, at);
    const a = this.assets.get(mint);
    if (a && usd !== null && Number.isFinite(usd) && usd >= 0) this.setTokenVolume(a, usd, at);
  }

  /**
   * Store the token-level 24h volume. For an asset none of whose tracked pools is busy, a rise in it means trades the
   * held pool figures do not show yet: its pools become due at the busy cadence (once: a refresh clears it).
   */
  private setTokenVolume(a: AssetState, usd: number, at: number): void {
    const prev = a.tokenVolume24h;
    if (prev && a.discoveredAt > 0 && usd > prev.usd + Math.max(ACTIVITY_TIMING.pokeMinUsd, prev.usd * 0.001)) {
      const quiet = a.tracked.every((address) => (this.pools.get(address)?.pool.volume['1h'] ?? 0) < ACTIVITY_TIMING.hotMinUsd);
      if (quiet) a.pokedAt = at;
    }
    a.tokenVolume24h = { usd, at };
  }

  /**
   * Another source (Jupiter's token-level 5-minute volume, read with every token batch) shows the token trading now.
   * For an asset none of whose tracked pools is busy that is a trade the held pool figures do not show yet: its pools
   * become due at the busy cadence, as when CoinGecko's own token-level volume rises. No call is made here.
   */
  noteTrading(mint: string, at: number): void {
    const a = this.assets.get(mint);
    if (!a || a.discoveredAt === 0 || a.tracked.length === 0) return;
    // At most once per busy interval for an asset, however often the signal repeats (Jupiter's 5-minute volume stays
    // above zero for five minutes after a single trade): the signal can make pools as fresh as busy ones, never fresher.
    if (at - a.pokedAt < ACTIVITY_TIMING.hotMs) return;
    let unread = false;
    for (const address of a.tracked) {
      const p = this.pools.get(address);
      if (!p) continue;
      // An asset with a busy pool is read at the busy cadence already.
      if ((p.pool.volume['1h'] ?? 0) >= ACTIVITY_TIMING.hotMinUsd) return;
      if (at - p.refreshedAt >= ACTIVITY_TIMING.hotMs) unread = true;
    }
    // Pools all read within the busy interval have the trade in their figures (or will at their next read).
    if (unread) a.pokedAt = at;
  }

  /** The budget has nothing right now for busy pools or for opened panels: figures arrive later than their schedule. */
  limited(): boolean {
    const budget = this.deps.client.budget;
    if (budget.pausedUntil() !== null) return false;
    // Background reads, or the 30-second refresh of opened panels (its own lane and daily share).
    return budget.blocked('pools_hot') !== null || budget.blocked('watch') !== null;
  }

  /** What is held for an asset right now (never a call). */
  snapshot(mint: string): ActivitySnapshot {
    const a = this.assets.get(mint);
    if (!a || a.discoveredAt === 0) return { status: 'pending', pools: [], discoveredAt: null, discoveredPools: 0, truncated: false, tokenVolume24h: a?.tokenVolume24h ?? null, pending: this.pendingState(a) };
    const states = a.tracked.map((address) => this.pools.get(address)).filter((p): p is PoolState => p !== undefined);
    const status: ActivityStatus = a.noPools || states.length === 0 ? 'no_pools' : states.every((p) => p.refreshedAt > 0) ? 'ready' : 'warming';
    return { status, pools: states.map((p) => p.pool), discoveredAt: a.discoveredAt, discoveredPools: a.discoveredPools, truncated: a.truncated, tokenVolume24h: a.tokenVolume24h };
  }

  /** Why an undiscovered asset is still waiting: the truth of the budget and of its last attempt, never a guess. */
  private pendingState(a: AssetState | undefined): PendingCollection {
    const now = this.deps.now();
    const budget = this.deps.client.budget;
    const paused = budget.pausedUntil();
    if (paused !== null) return { state: 'paused', resumesAt: paused };
    if (a && a.discoveryFailures > 0 && a.nextDiscoveryAt > now) return { state: 'retrying', resumesAt: a.nextDiscoveryAt };
    // An opened asset is fetched in the reader lane, any other in the discovery lane: waiting only when all are shut.
    const lanes: CallLane[] = a && a.watchUntil > now ? ['watch', 'discovery'] : ['discovery'];
    const resumes = lanes.map((lane) => budget.resumesAt(lane));
    if (resumes.every((at) => at !== null)) return { state: 'allowance', resumesAt: Math.min(...(resumes as number[])) };
    return { state: 'queued', resumesAt: null };
  }

  /** Covered volume per timeframe for an asset whose pools are all refreshed (else null): the token-market view of it. */
  coveredVolumes(mint: string): { volume: Record<Timeframe, number | null>; oldestAt: number; pools: number } | null {
    const s = this.snapshot(mint);
    if (s.status !== 'ready') return null;
    return { volume: coveredVolumes(s.pools, mint), oldestAt: Math.min(...s.pools.map((p) => p.at)), pools: s.pools.length };
  }

  // ---- scheduling ---------------------------------------------------------------

  private interval(p: PoolState, now: number): { kind: 'watched' | 'hot' | 'warm'; every: number } {
    for (const mint of p.owners) if ((this.assets.get(mint)?.watchUntil ?? 0) > now) return { kind: 'watched', every: ACTIVITY_TIMING.watchedMs };
    for (const mint of p.owners) if ((this.assets.get(mint)?.pokedAt ?? 0) > p.refreshedAt) return { kind: 'hot', every: ACTIVITY_TIMING.hotMs };
    return (p.pool.volume['1h'] ?? 0) >= ACTIVITY_TIMING.hotMinUsd ? { kind: 'hot', every: ACTIVITY_TIMING.hotMs } : { kind: 'warm', every: ACTIVITY_TIMING.warmMs };
  }

  /** The most urgent job a lane's budget still allows, or null. */
  private next(now: number, blocked: ReadonlySet<CallLane>): Job | null {
    const allowed = (lane: CallLane) => !blocked.has(lane) && this.deps.client.budget.allows(lane);
    const watched = [...this.assets.values()].filter((a) => a.watchUntil > now);

    // 0. The plan's own counters, first after a start and then a few times a day: they bound what a day may spend.
    if (allowed('usage') && now - this.lastUsageAt >= ACTIVITY_TIMING.usageMs) return { lane: 'usage', run: () => this.refreshUsage() };

    // 1. An opened asset that was never discovered.
    if (allowed('watch')) {
      const a = watched.filter((x) => x.discoveredAt === 0 && x.nextDiscoveryAt <= now).sort((x, y) => y.lastRequestAt - x.lastRequestAt)[0];
      if (a) return { lane: 'watch', run: () => this.discover(a, 'watch') };
    }

    // Pools by how overdue they are (relative to their own interval); never-refreshed pools are due at once.
    const due: { address: string; p: PoolState; kind: 'watched' | 'hot' | 'warm'; every: number; over: number; urgent: boolean }[] = [];
    for (const [address, p] of this.pools) {
      const { kind, every } = this.interval(p, now);
      const at = p.refreshedAt === 0 ? 0 : p.refreshedAt + every * Math.min(8, 2 ** Math.min(p.failures, 3));
      if (at > now) continue;
      // Never read, or its asset's token-level volume just rose (trades the held figures do not show): no waiting.
      let urgent = p.refreshedAt === 0;
      for (const mint of p.owners) if ((this.assets.get(mint)?.pokedAt ?? 0) > p.refreshedAt) urgent = true;
      due.push({ address, p, kind, every, over: p.refreshedAt === 0 ? Number.MAX_SAFE_INTEGER : (now - at) / every, urgent });
    }
    const batch = (pick: (d: (typeof due)[number]) => boolean, wait = true): string[] => {
      const first = due.filter(pick).sort((a, b) => b.over - a.over);
      if (first.length === 0) return [];
      // A call is made when it is full, or once its most overdue pool has waited its share (see `fillWait`).
      if (wait && due.length < POOLS_PER_CALL && first[0]!.over < ACTIVITY_TIMING.fillWait && !first.some((d) => d.urgent)) return [];
      // Spare slots take the other pools already due (most overdue first): fewer, fuller calls.
      const rest = due.filter((d) => !pick(d)).sort((a, b) => b.over - a.over);
      return [...first, ...rest].slice(0, POOLS_PER_CALL).map((d) => d.address);
    };

    // 2. Pools of opened assets: at once, a reader is waiting.
    if (allowed('watch')) {
      const addresses = batch((d) => d.kind === 'watched', false);
      if (addresses.length > 0) return { lane: 'watch', run: () => this.refresh(addresses, 'watch') };
    }
    // 3. Pools trading in the last hour, and pools never refreshed.
    if (allowed('pools_hot')) {
      const addresses = batch((d) => d.kind === 'hot' || d.p.refreshedAt === 0);
      if (addresses.length > 0) return { lane: 'pools_hot', run: () => this.refresh(addresses, 'pools_hot') };
    }
    // 4. The coverage reference (token-level 24h volume), unless it is supplied from outside.
    if (allowed('price') && now - this.externalVolumeAt > ACTIVITY_TIMING.tokenVolumeMs * 2) {
      // Every asset held, discovered yet or not: one call covers a hundred, instead of one per newly discovered asset.
      const stale = [...this.assets.values()].filter((a) => !a.noPools && now - (a.tokenVolume24h?.at ?? a.volumeAskedAt) >= ACTIVITY_TIMING.tokenVolumeMs);
      if (stale.length > 0) {
        const mints = stale.sort((a, b) => (a.tokenVolume24h?.at ?? a.volumeAskedAt) - (b.tokenVolume24h?.at ?? b.volumeAskedAt)).slice(0, TOKENS_PER_CALL).map((a) => a.mint);
        return { lane: 'price', run: () => this.refreshTokenVolumes(mints) };
      }
    }
    // 5. Discovery: assets never discovered first (the owner's order), then the longest overdue.
    if (allowed('discovery')) {
      const a = [...this.assets.values()].filter((x) => x.nextDiscoveryAt <= now).sort((x, y) => Number(x.discoveredAt !== 0) - Number(y.discoveredAt !== 0) || (x.discoveredAt === 0 ? x.order - y.order : x.nextDiscoveryAt - y.nextDiscoveryAt))[0];
      if (a) return { lane: 'discovery', run: () => this.discover(a, 'discovery') };
    }
    // 6. Everything else that is due.
    if (allowed('pools_warm')) {
      const addresses = batch(() => true);
      if (addresses.length > 0) return { lane: 'pools_warm', run: () => this.refresh(addresses, 'pools_warm') };
    }
    return null;
  }

  /** Work until `deadline`, most urgent first, one call at a time. Slices never overlap. */
  async runSlice(deadline: number): Promise<{ calls: number; stoppedBy: string | null }> {
    if (this.running || !this.configured) return { calls: 0, stoppedBy: this.running ? 'running' : 'not_configured' };
    this.running = true;
    const t0 = this.deps.now();
    let calls = 0;
    let stoppedBy: string | null = null;
    const blocked = new Set<CallLane>();
    try {
      this.prune(t0);
      while (this.deps.now() < deadline && calls < ACTIVITY_TIMING.maxCallsPerSlice) {
        if (this.deps.client.budget.pausedUntil() !== null) {
          stoppedBy = 'paused';
          break;
        }
        const job = this.next(this.deps.now(), blocked);
        if (!job) break;
        calls++;
        try {
          await job.run();
        } catch (err) {
          // Solume's own budget refused the lane: leave it for this slice, the other lanes go on.
          if (err instanceof CallBudgetError) blocked.add(job.lane);
          else {
            this.counters.lastFailure = { at: this.deps.now(), what: job.lane, error: errorMessage(err).slice(0, 160) };
            this.deps.log.warn('activity.call_failed', { lane: job.lane, error: errorMessage(err).slice(0, 160) });
          }
        }
      }
    } finally {
      this.running = false;
      this.counters.lastSlice = { at: t0, ms: this.deps.now() - t0, calls, stoppedBy };
    }
    return { calls, stoppedBy };
  }

  // ---- work ---------------------------------------------------------------------

  private async discover(a: AssetState, lane: CallLane): Promise<void> {
    const started = this.deps.now();
    const seen = new Map<string, CoinGeckoPool>();
    let truncated = false;
    try {
      for (let page = 1; page <= ACTIVITY_TIMING.maxPages; page++) {
        const { pools, full } = await this.deps.client.tokenPools(a.mint, page, lane);
        let sawIdle = false;
        for (const p of pools) {
          // Only pools the asset is a side of, counted once, and only those that traded in the last 24 hours.
          if (p.baseMint !== a.mint && p.quoteMint !== a.mint) continue;
          if ((p.volume['24h'] ?? 0) <= 0) {
            sawIdle = true;
            continue;
          }
          if (!seen.has(p.address)) seen.set(p.address, p);
        }
        if (!full || sawIdle) break;
        const total = [...seen.values()].reduce((s, p) => s + (p.volume['24h'] ?? 0), 0);
        const last = pools[pools.length - 1]?.volume['24h'] ?? 0;
        if (last * POOLS_PER_PAGE < total * ACTIVITY_TIMING.tailShare) break;
        if (page === ACTIVITY_TIMING.maxPages) truncated = true;
      }
    } catch (err) {
      a.discoveryFailures++;
      a.nextDiscoveryAt = started + Math.min(ACTIVITY_TIMING.discoveryMs, ACTIVITY_TIMING.discoveryRetryMs * 2 ** (a.discoveryFailures - 1));
      this.counters.discoveryFailures++;
      throw err;
    }
    const now = this.deps.now();
    const traded = [...seen.values()].sort((x, y) => (y.volume['24h'] ?? 0) - (x.volume['24h'] ?? 0) || x.address.localeCompare(y.address));
    const total = traded.reduce((s, p) => s + (p.volume['24h'] ?? 0), 0);
    const keep = new Set<string>();
    let acc = 0;
    for (const p of traded) {
      // The pools holding the coverage target of the volume; every Meteora pool seen (the subject of the breakdown).
      if (keep.size < ACTIVITY_TIMING.minPools || acc < total * ACTIVITY_TIMING.coverageTarget || isMeteora(p.dexId)) keep.add(p.address);
      acc += p.volume['24h'] ?? 0;
    }
    for (const address of a.tracked) if (!keep.has(address)) this.release(address, a.mint);
    for (const p of traded) {
      if (!keep.has(p.address)) continue;
      const cur = this.pools.get(p.address);
      if (cur) cur.owners.add(a.mint);
      else this.pools.set(p.address, { pool: p, refreshedAt: 0, owners: new Set([a.mint]), failures: 0 });
    }
    a.tracked = traded.filter((p) => keep.has(p.address)).map((p) => p.address);
    a.discoveredPools = traded.length;
    a.truncated = truncated;
    a.noPools = traded.length === 0;
    a.discoveredAt = now;
    a.discoveryFailures = 0;
    a.nextDiscoveryAt = now + ACTIVITY_TIMING.discoveryMs;
    // Still short of the token-level volume with everything CoinGecko lists tracked: looking again at once finds the same.
    const share = this.coverage(a);
    a.thinStreak = share !== null && share < ACTIVITY_TIMING.rediscoverBelow ? a.thinStreak + 1 : 0;
    this.counters.discoveries++;
    this.dirty = true;
    this.counters.lastDiscoveryAt = now;
  }

  private async refresh(addresses: string[], lane: CallLane): Promise<void> {
    const started = this.deps.now();
    let rows: CoinGeckoPool[];
    try {
      this.counters.refreshCalls++;
      rows = await this.deps.client.poolsMulti(addresses, lane);
    } catch (err) {
      // The snapshots stay as they are (with their fetch times); a real failure delays the retry.
      if (!(err instanceof CallBudgetError)) {
        this.counters.refreshFailures++;
        for (const address of addresses) {
          const p = this.pools.get(address);
          if (p && p.refreshedAt > 0) p.failures++;
        }
      }
      throw err;
    }
    const now = this.deps.now();
    const byAddress = new Map(rows.map((r) => [r.address, r]));
    for (const address of addresses) {
      const p = this.pools.get(address);
      if (!p) continue;
      const row = byAddress.get(address);
      if (row) {
        // The identity of a pool never changes; a row that disagrees is not this pool's data. The snapshot held is kept
        // (with its own fetch time) and the pool waits like one that failed: it is never asked again in a loop.
        if (row.baseMint !== p.pool.baseMint || row.quoteMint !== p.pool.quoteMint || row.dexId !== p.pool.dexId) {
          p.failures++;
          p.refreshedAt = Math.max(p.refreshedAt, started);
          this.counters.identityMismatches++;
          continue;
        }
        p.pool = row;
        p.failures = 0;
        this.counters.poolsRefreshed++;
      }
      // Answered or not (CoinGecko omits a pool it no longer serves), the pool was asked: it waits its interval again.
      p.refreshedAt = Math.max(p.refreshedAt, row ? now : started);
    }
    this.counters.lastRefreshAt = now;
    this.dirty = true;
    this.rediscoverThin(now);
  }

  private async refreshTokenVolumes(mints: string[]): Promise<void> {
    this.counters.volumeCalls++;
    const prices = await this.deps.client.onchainPrices(mints, 'price');
    const now = this.deps.now();
    for (const mint of mints) {
      const a = this.assets.get(mint);
      if (!a) continue;
      const v = prices.get(mint)?.volume24hUsd ?? null;
      // Asked: a token CoinGecko reports no volume for has no reference (never a stale one), and is asked again next round.
      a.volumeAskedAt = now;
      if (v !== null) this.setTokenVolume(a, v, now);
      else a.tokenVolume24h = null;
    }
    this.rediscoverThin(now);
  }

  /** Coverage fell (a new or newly busy pool is not tracked): bring the asset's next discovery forward. */
  private rediscoverThin(now: number): void {
    for (const a of this.assets.values()) {
      if (a.discoveredAt === 0 || !a.tokenVolume24h || a.tokenVolume24h.usd <= 0) continue;
      if (now - a.discoveredAt < Math.min(ACTIVITY_TIMING.discoveryMs, ACTIVITY_TIMING.rediscoverMinMs * 2 ** Math.min(a.thinStreak, 8)) || a.nextDiscoveryAt <= now) continue;
      const share = this.coverage(a);
      if (share !== null && share < ACTIVITY_TIMING.rediscoverBelow) a.nextDiscoveryAt = now;
    }
  }

  /** Tracked 24h volume ÷ CoinGecko's token-level 24h volume (null when the reference is unknown or zero). */
  private coverage(a: AssetState): number | null {
    if (!a.tokenVolume24h || a.tokenVolume24h.usd <= 0) return null;
    let sum = 0;
    for (const address of a.tracked) sum += this.pools.get(address)?.pool.volume['24h'] ?? 0;
    return sum / a.tokenVolume24h.usd;
  }

  private async refreshUsage(): Promise<void> {
    this.lastUsageAt = this.deps.now();
    const u = await this.deps.client.keyUsage();
    this.keyUsage = { ...u, at: this.deps.now() };
    // The month's remaining credits bound what a day may spend (see CallBudget.notePlanRemaining).
    this.deps.client.budget.notePlanRemaining(u.remainingThisMonth);
  }

  // ---- storage -------------------------------------------------------------------

  /** True once since the last call when something worth storing changed (the owner then stores `exportState()`). */
  takeDirty(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  /** Everything a restart would otherwise lose: the assets' discovery state and every tracked pool's last snapshot. */
  exportState(): StoredActivity {
    return {
      v: 1,
      at: this.deps.now(),
      assets: [...this.assets.values()].filter((a) => a.discoveredAt > 0).map(({ watchUntil: _w, lastRequestAt: _r, ...rest }) => ({ ...rest, tracked: [...rest.tracked] })),
      pools: [...this.pools.values()].map((p) => ({ pool: p.pool, refreshedAt: p.refreshedAt, owners: [...p.owners], failures: p.failures })),
    };
  }

  /**
   * Take back what was stored before a restart. Only into an empty collector, only a state of this version that is
   * recent enough; anything malformed is skipped. The snapshots keep their own fetch times, so figures that are old
   * by now are shown as stale and are the first to be refreshed; discovery timers go on from where they were.
   * Returns the number of assets restored.
   */
  importState(stored: StoredActivity | null | undefined): number {
    const now = this.deps.now();
    if (!stored || typeof stored !== 'object' || stored.v !== 1 || !Array.isArray(stored.assets) || !Array.isArray(stored.pools)) return 0;
    if (!Number.isFinite(stored.at) || now - stored.at > ACTIVITY_TIMING.restoreMaxAgeMs || [...this.assets.values()].some((a) => a.discoveredAt > 0)) return 0;
    const pools = new Map<string, PoolState>();
    for (const p of stored.pools) {
      if (!p || typeof p !== 'object' || !p.pool || typeof p.pool.address !== 'string' || !p.pool.volume || !Array.isArray(p.owners)) continue;
      pools.set(p.pool.address, { pool: p.pool, refreshedAt: Number(p.refreshedAt) || 0, owners: new Set(), failures: 0 });
    }
    let restored = 0;
    for (const s of stored.assets) {
      if (!s || typeof s.mint !== 'string' || !Array.isArray(s.tracked) || !(s.discoveredAt > 0)) continue;
      const a = this.assets.get(s.mint) ?? this.create(s.mint);
      const tracked = s.tracked.filter((address) => pools.has(address));
      // Listed as stored until the owner next says which assets it lists: a restored asset is not pruned meanwhile.
      Object.assign(a, { ...s, tracked, discoveryFailures: 0, thinStreak: Number.isFinite(s.thinStreak) ? s.thinStreak : 0, listed: a.listed || s.listed === true, watchUntil: a.watchUntil, lastRequestAt: Math.max(a.lastRequestAt, now) });
      for (const address of tracked) {
        const p = pools.get(address)!;
        p.owners.add(a.mint);
        this.pools.set(address, p);
      }
      restored++;
    }
    this.restoredAt = now;
    this.counters.restoredAssets = restored;
    return restored;
  }

  diagnostics(now = this.deps.now()) {
    const assets = [...this.assets.values()];
    const ages = (rows: PoolState[]) => {
      const s = rows.filter((p) => p.refreshedAt > 0).map((p) => now - p.refreshedAt).sort((a, b) => a - b);
      const at = (q: number) => (s.length === 0 ? null : Math.round(s[Math.min(s.length - 1, Math.floor(q * s.length))]! / 1000));
      return { pools: rows.length, refreshed: s.length, p50Sec: at(0.5), p95Sec: at(0.95), maxSec: at(1) };
    };
    const all = [...this.pools.values()];
    const hot = all.filter((p) => (p.pool.volume['1h'] ?? 0) >= ACTIVITY_TIMING.hotMinUsd);
    const coverage = assets.map((a) => this.coverage(a)).filter((c): c is number => c !== null).sort((a, b) => a - b);
    return {
      configured: this.configured,
      assets: {
        total: assets.length,
        listed: assets.filter((a) => a.listed).length,
        discovered: assets.filter((a) => a.discoveredAt > 0).length,
        withoutPools: assets.filter((a) => a.noPools).length,
        truncated: assets.filter((a) => a.truncated).length,
        watched: assets.filter((a) => a.watchUntil > now).length,
        discoveryDue: assets.filter((a) => a.nextDiscoveryAt <= now).length,
      },
      pools: { tracked: all.length, shared: all.filter((p) => p.owners.size > 1).length, hot: ages(hot), other: ages(all.filter((p) => !hot.includes(p))) },
      /** Tracked 24h volume as a share of CoinGecko's token-level 24h volume, across assets with a reference. */
      coverage: { assets: coverage.length, min: coverage[0] ?? null, p10: coverage[Math.floor(coverage.length * 0.1)] ?? null, median: coverage[Math.floor(coverage.length * 0.5)] ?? null },
      ...this.counters,
      /** When stored state was last imported (a restart), and how much longer than nominal busy pools wait right now. */
      restoredAt: this.restoredAt,
      /** Pool refreshes are waiting on the budget right now (the panel says so). */
      limited: this.limited(),
      budget: this.deps.client.budget.stats(),
      /** CoinGecko's own monthly counters, as last read (never the key). */
      account: this.keyUsage,
    };
  }
}
