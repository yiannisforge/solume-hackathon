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
  /**
   * A discovery starts only when its lane has room for all the pages it is expected to read (see `next`). While the
   * asset first in line waits for that room, the assets behind it wait with it — for this long at most; then one that
   * fits goes ahead, and the wait starts again. So a large asset is not overtaken by every small one (which is how
   * it never got its turn), and small ones are never held for longer than this by a large one.
   */
  discoveryHoldMs: 15 * 60_000,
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
  /**
   * A pool whose last read shows any trade in this window is read at the busy cadence too, however small the trade:
   * a 5M or 15M figure that is not zero is then never older than the busy interval. (A pool quiet for longer than
   * the window is read every `warmMs`; its figures for the short windows are zero, and the signals below — the
   * token's volume at CoinGecko and at Jupiter, a Meteora pool's own 5-minute volume — bring its next read forward
   * when it trades.) null = off.
   */
  recentWindow: '15m' as '5m' | '15m' | null,
  /** A quiet asset whose token-level 24h volume rises by more than this (and 0.1 %) is trading again: its pools are re-read at once. */
  pokeMinUsd: 25,
  /** An opened asset stays prioritised this long after the last request for it. */
  watchMs: 90_000,
  /**
   * A panel counts as opened once the same visitor has asked for the same asset again at least this long after their
   * first request (the panel polls every 15 s). A single request (a crawler, a link preview, someone clicking through
   * the list) accelerates nothing: it is answered from what is held, like any read.
   */
  watchConfirmMs: 10_000,
  /** A visitor's most recently polled assets that count as opened; older ones fall back to the background schedule. */
  watchPerVisitor: 2,
  /** Pools refreshed at the opened-panel cadence at any one time, over all visitors (8 calls per 30 s). */
  watchMaxPools: 400,
  /** Visitors remembered per asset (the most recent; memory bound). */
  watchMaxVisitors: 64,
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
  assets: Omit<AssetState, 'lastRequestAt'>[];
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
  /**
   * Calls a discovery of this asset needs, as far as known: the pages the last one read, or the page at which the
   * budget stopped one (0 = not known: estimated from the pools found). A discovery starts only with room for these.
   */
  discoveryPages: number;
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
  lastRequestAt: number;
}

interface PoolState {
  /** Latest snapshot (from discovery until the first refresh). */
  pool: CoinGeckoPool;
  /** When it was last refreshed through /pools/multi (0 = only seen at discovery). */
  refreshedAt: number;
  owners: Set<string>;
  failures: number;
  /** When another source last showed this pool trading (notePoolTrading): due at the busy cadence since. */
  signalAt: number;
}

/**
 * The listed assets in the order they are first discovered: the most traded first (last hour, then 24 hours, as the
 * token market reports them), an asset without figures last, ties by mint so the order is stable. After a first start
 * or a lost state the panels people are most likely to open fill first, whatever the mint addresses are.
 */
export function byTradingActivity(mints: readonly string[], volume: (mint: string) => { '1h'?: number | null; '24h'?: number | null } | null | undefined): string[] {
  const key = (m: string): [number, number] => {
    const v = volume(m);
    return [v?.['1h'] ?? -1, v?.['24h'] ?? -1];
  };
  const keys = new Map(mints.map((m) => [m, key(m)]));
  return [...mints].sort((a, b) => keys.get(b)![0] - keys.get(a)![0] || keys.get(b)![1] - keys.get(a)![1] || a.localeCompare(b));
}

/** The visitor a request is counted under when the caller names none (tests, internal reads). */
export const ANONYMOUS_VISITOR = 'anonymous';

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
  /** The asset first in line for discovery that its lane has no room for yet, and since when the others wait with it. */
  private discoveryHold: { mint: string; since: number } | null = null;
  private readonly counters = {
    discoveries: 0,
    discoveryFailures: 0,
    /** Discoveries the budget stopped between two pages (not failures: the asset stays due). */
    discoveryRefusals: 0,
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
    const a: AssetState = { mint, listed: false, order: Number.MAX_SAFE_INTEGER, tracked: [], discoveredAt: 0, nextDiscoveryAt: 0, discoveryFailures: 0, discoveryPages: 0, discoveredPools: 0, truncated: false, noPools: false, tokenVolume24h: null, thinStreak: 0, volumeAskedAt: 0, pokedAt: 0, lastRequestAt: 0 };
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
   * A visitor asked for this asset's panel. Returns false for a mint outside the verified universe (nothing is
   * created, nothing will be fetched). The request itself is always answered from what is held; whether the asset's
   * pools are also refreshed at the opened-panel cadence is decided by `opened()`.
   */
  watch(mint: string, visitor: string = ANONYMOUS_VISITOR): boolean {
    const now = this.deps.now();
    let a = this.assets.get(mint);
    if (!a) {
      if (!this.universe.has(mint)) return false;
      a = this.create(mint);
      // Stamped before pruning: the newest request is the last one pruning would drop.
      a.lastRequestAt = now;
      this.prune(now);
    }
    a.lastRequestAt = now;
    let visitors = this.openers.get(mint);
    if (!visitors) this.openers.set(mint, (visitors = new Map()));
    const seen = visitors.get(visitor);
    if (seen && now - seen.last <= ACTIVITY_TIMING.watchMs) seen.last = now;
    else {
      visitors.delete(visitor);
      visitors.set(visitor, { first: now, last: now });
      // Insertion order is age: past the bound the longest-known visitor of this asset is forgotten.
      if (visitors.size > ACTIVITY_TIMING.watchMaxVisitors) visitors.delete(visitors.keys().next().value!);
    }
    this.openedAt = -1;
    return true;
  }

  /**
   * The assets refreshed at the opened-panel cadence right now, each with the weight its pools are served by when the
   * lane cannot pay for all of them (lower first).
   *
   * - An asset counts once however many visitors have it open.
   * - A visitor's request counts once they have asked again for the same asset (`watchConfirmMs`), and only for
   *   their `watchPerVisitor` most recently polled assets: polling every asset, or switching quickly between them,
   *   opens no more than that.
   * - Over all visitors at most `watchMaxPools` pools are accelerated: assets with the most visitors first, then
   *   those of the visitors who ask for least, then those open the longest. Rotating identifiers therefore cannot
   *   raise the load above that bound; the lane's own share of the day's budget bounds it further.
   * - Weight: the smallest total of pools any one of the asset's visitors has open. When calls are short, the
   *   visitors who ask for little are served in full first and the shortage falls on the largest askers.
   */
  private opened(now: number): Map<string, number> {
    if (this.openedAt === now) return this.openedNow;
    const T = ACTIVITY_TIMING;
    const size = (mint: string) => Math.max(1, this.assets.get(mint)?.tracked.length ?? 0);
    // Each visitor's confirmed assets, most recently polled first.
    const byVisitor = new Map<string, { mint: string; first: number; last: number }[]>();
    for (const [mint, visitors] of this.openers) {
      for (const [visitor, v] of visitors) {
        if (now - v.last > T.watchMs) visitors.delete(visitor);
        else if (v.last - v.first >= T.watchConfirmMs && this.assets.has(mint)) {
          const list = byVisitor.get(visitor) ?? [];
          list.push({ mint, ...v });
          byVisitor.set(visitor, list);
        }
      }
      if (visitors.size === 0) this.openers.delete(mint);
    }
    const candidates = new Map<string, { visitors: number; since: number; weight: number }>();
    for (const list of byVisitor.values()) {
      const mine = list.sort((a, b) => b.last - a.last).slice(0, T.watchPerVisitor);
      const footprint = mine.reduce((sum, x) => sum + size(x.mint), 0);
      for (const x of mine) {
        const c = candidates.get(x.mint);
        if (c) Object.assign(c, { visitors: c.visitors + 1, since: Math.min(c.since, x.first), weight: Math.min(c.weight, footprint) });
        else candidates.set(x.mint, { visitors: 1, since: x.first, weight: footprint });
      }
    }
    const out = new Map<string, number>();
    let pools = 0;
    for (const [mint, c] of [...candidates].sort((a, b) => b[1].visitors - a[1].visitors || a[1].weight - b[1].weight || a[1].since - b[1].since || a[0].localeCompare(b[0]))) {
      // The first asset always fits (one asset is never refused for its size alone).
      if (out.size > 0 && pools + size(mint) > T.watchMaxPools) continue;
      pools += size(mint);
      out.set(mint, c.weight);
    }
    this.openedAt = now;
    this.openedNow = out;
    return out;
  }

  /** Requests per asset and visitor in the last `watchMs` (memory only: never stored, never logged). */
  private readonly openers = new Map<string, Map<string, { first: number; last: number }>>();
  private openedAt = -1;
  private openedNow = new Map<string, number>();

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

  /**
   * Another source shows this very pool trading now (Solume's own Meteora data: the pool's 5-minute volume). A quiet
   * pool not read within the busy interval becomes due at the busy cadence; at most once per busy interval per pool,
   * and never for a pool the collector does not track. No call is made here.
   */
  notePoolTrading(address: string, at: number): void {
    const p = this.pools.get(address);
    if (!p || at - p.refreshedAt < ACTIVITY_TIMING.hotMs || at - p.signalAt < ACTIVITY_TIMING.hotMs) return;
    if (this.busy(p)) return;
    p.signalAt = at;
  }

  /** Read at the busy cadence on its own figures: enough volume in the last hour, or any trade in the recent window. */
  private busy(p: PoolState): boolean {
    if ((p.pool.volume['1h'] ?? 0) >= ACTIVITY_TIMING.hotMinUsd) return true;
    const w = ACTIVITY_TIMING.recentWindow;
    return w !== null && (p.pool.volume[w] ?? 0) > 0;
  }

  /** The budget has nothing right now for busy pools or for opened panels: figures arrive later than their schedule. */
  limited(mint?: string): boolean {
    const budget = this.deps.client.budget;
    if (budget.pausedUntil() !== null) return false;
    if (budget.blocked('pools_hot') !== null) return true;
    // The 30-second refresh of opened panels (its own lane and share): said on the panels it is holding back only, the
    // ones whose pools have waited more than two of their intervals; a panel served in full says nothing.
    if (mint === undefined || budget.blocked('watch') === null) return false;
    const now = this.deps.now();
    if (!this.opened(now).has(mint)) return false;
    return (this.assets.get(mint)?.tracked ?? []).some((address) => now - (this.pools.get(address)?.refreshedAt ?? now) > 2 * ACTIVITY_TIMING.watchedMs);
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
    const lanes: CallLane[] = a && this.opened(now).has(a.mint) ? ['watch', 'discovery'] : ['discovery'];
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

  /** A pool's own schedule, whoever is looking: busy or quiet, by its figures and by the signals that it is trading. */
  private schedule(p: PoolState): { kind: 'hot' | 'warm'; every: number } {
    let hot = p.signalAt > p.refreshedAt || this.busy(p);
    if (!hot) for (const mint of p.owners) if ((this.assets.get(mint)?.pokedAt ?? 0) > p.refreshedAt) hot = true;
    return hot ? { kind: 'hot', every: ACTIVITY_TIMING.hotMs } : { kind: 'warm', every: ACTIVITY_TIMING.warmMs };
  }

  /** The calls a discovery of the asset is expected to make: one per page, as last time (or as far as one got). */
  private pagesNeeded(a: AssetState): number {
    const pages = a.discoveryPages > 0 ? a.discoveryPages : Math.ceil((a.discoveredPools + 1) / POOLS_PER_PAGE);
    return Math.min(ACTIVITY_TIMING.maxPages, Math.max(1, pages));
  }

  /** The most urgent job a lane's budget still allows, or null. */
  private next(now: number, blocked: ReadonlySet<CallLane>): Job | null {
    const allowed = (lane: CallLane) => !blocked.has(lane) && this.deps.client.budget.allows(lane);
    // A discovery is several calls in a row: it starts only when its lane has room for all of them. One the budget
    // stops half-way has spent its first pages for nothing.
    const fits = (a: AssetState, lane: CallLane) => !blocked.has(lane) && this.deps.client.budget.allows(lane, this.pagesNeeded(a));
    const opened = this.opened(now);
    const watched = [...this.assets.values()].filter((a) => opened.has(a.mint));

    // 0. The plan's own counters, first after a start and then a few times a day: they bound what a day may spend.
    if (allowed('usage') && now - this.lastUsageAt >= ACTIVITY_TIMING.usageMs) return { lane: 'usage', run: () => this.refreshUsage() };

    // 1. An opened asset that was never discovered.
    if (allowed('watch')) {
      const a = watched.filter((x) => x.discoveredAt === 0 && x.nextDiscoveryAt <= now && fits(x, 'watch')).sort((x, y) => y.lastRequestAt - x.lastRequestAt)[0];
      if (a) return { lane: 'watch', run: () => this.discover(a, 'watch') };
    }

    // Pools by how overdue they are (relative to their own interval); never-refreshed pools are due at once.
    // `due`: on the pool's own schedule (busy or quiet). `panel`: pools of opened assets, due every 30 seconds in the
    // reader lane. A pool of an opened asset is in `due` only when its own schedule says so: when the reader lane is
    // short, opened panels fall back to the background schedule and never crowd quiet pools out of the other lanes.
    type Due = { address: string; p: PoolState; kind: 'hot' | 'warm'; over: number; urgent: boolean; weight: number };
    const due: Due[] = [];
    const panel: Due[] = [];
    for (const [address, p] of this.pools) {
      const own = this.schedule(p);
      const backoff = Math.min(8, 2 ** Math.min(p.failures, 3));
      const overdue = (every: number): number => (p.refreshedAt === 0 ? Number.MAX_SAFE_INTEGER : (now - (p.refreshedAt + every * backoff)) / every);
      // Never read, or another source shows trades the held figures do not have: no waiting.
      let urgent = p.refreshedAt === 0 || p.signalAt > p.refreshedAt;
      let weight = Number.MAX_SAFE_INTEGER;
      for (const mint of p.owners) {
        if ((this.assets.get(mint)?.pokedAt ?? 0) > p.refreshedAt) urgent = true;
        weight = Math.min(weight, opened.get(mint) ?? Number.MAX_SAFE_INTEGER);
      }
      const entry = { address, p, kind: own.kind, urgent, weight };
      if (overdue(own.every) >= 0) due.push({ ...entry, over: overdue(own.every) });
      if (weight !== Number.MAX_SAFE_INTEGER && overdue(ACTIVITY_TIMING.watchedMs) >= 0) panel.push({ ...entry, over: overdue(ACTIVITY_TIMING.watchedMs) });
    }
    const fill = (first: Due[]): string[] => {
      // Spare slots take the other pools already due on their own schedule (most overdue first): fewer, fuller calls.
      const taken = new Set(first.map((d) => d.address));
      const rest = due.filter((d) => !taken.has(d.address)).sort((a, b) => b.over - a.over);
      // Slots still empty after that go to opened panels' pools: a call that is made anyway carries them for nothing.
      for (const d of rest) taken.add(d.address);
      const spare = panel.filter((d) => !taken.has(d.address)).sort((a, b) => a.weight - b.weight || b.over - a.over);
      return [...first, ...rest, ...spare].slice(0, POOLS_PER_CALL).map((d) => d.address);
    };
    const batch = (pick: (d: Due) => boolean): string[] => {
      const first = due.filter(pick).sort((a, b) => b.over - a.over);
      if (first.length === 0) return [];
      // A call is made when it is full, or once its most overdue pool has waited its share (see `fillWait`).
      if (due.length < POOLS_PER_CALL && first[0]!.over < ACTIVITY_TIMING.fillWait && !first.some((d) => d.urgent)) return [];
      return fill(first);
    };

    // 2. Pools of opened assets: at once, a reader is waiting. The visitors who ask for least first (see opened()).
    if (allowed('watch') && panel.length > 0) {
      const addresses = fill(panel.sort((a, b) => a.weight - b.weight || b.over - a.over));
      return { lane: 'watch', run: () => this.refresh(addresses, 'watch') };
    }
    // 3. Pools trading in the last hour, and pools never refreshed.
    if (allowed('pools_hot')) {
      const addresses = batch((d) => d.kind === 'hot' || d.p.refreshedAt === 0);
      if (addresses.length > 0) return { lane: 'pools_hot', run: () => this.refresh(addresses, 'pools_hot') };
    }
    // 4. The coverage reference (token-level 24h volume), unless it is supplied from outside.
    if (allowed('price') && now - this.externalVolumeAt > ACTIVITY_TIMING.tokenVolumeMs * 2) {
      // Every asset held, discovered yet or not: one call covers a hundred, instead of one per newly discovered asset.
      const stale = [...this.assets.values()].filter((a) => !a.noPools && (a.listed || a.discoveredAt > 0 || opened.has(a.mint)) && now - (a.tokenVolume24h?.at ?? a.volumeAskedAt) >= ACTIVITY_TIMING.tokenVolumeMs);
      if (stale.length > 0) {
        const mints = stale.sort((a, b) => (a.tokenVolume24h?.at ?? a.volumeAskedAt) - (b.tokenVolume24h?.at ?? b.volumeAskedAt)).slice(0, TOKENS_PER_CALL).map((a) => a.mint);
        return { lane: 'price', run: () => this.refreshTokenVolumes(mints) };
      }
    }
    // 5. Discovery: assets never discovered first (the owner's order), then the longest overdue.
    if (!blocked.has('discovery')) {
      // An asset held only because someone asked for it is searched once its panel counts as opened (see opened()):
      // a single request for each of thousands of tokens starts no search.
      const due = [...this.assets.values()].filter((x) => x.nextDiscoveryAt <= now && (x.listed || x.discoveredAt > 0 || opened.has(x.mint))).sort((x, y) => Number(x.discoveredAt !== 0) - Number(y.discoveredAt !== 0) || (x.discoveredAt === 0 ? x.order - y.order : x.nextDiscoveryAt - y.nextDiscoveryAt));
      const head = due[0];
      if (!head) this.discoveryHold = null;
      else if (fits(head, 'discovery')) {
        this.discoveryHold = null;
        return { lane: 'discovery', run: () => this.discover(head, 'discovery') };
      } else if (this.discoveryHold?.mint !== head.mint) {
        // The lane has no room for all of its pages yet: the room grows as the day's allowance is released, and the
        // assets behind it wait with it, so that smaller ones do not take the room as fast as it appears.
        this.discoveryHold = { mint: head.mint, since: now };
      } else if (now - this.discoveryHold.since >= ACTIVITY_TIMING.discoveryHoldMs) {
        // Waited long enough: the first asset behind it that fits goes ahead, and the wait starts again.
        const a = due.find((x) => fits(x, 'discovery'));
        if (a) {
          this.discoveryHold = { mint: head.mint, since: now };
          return { lane: 'discovery', run: () => this.discover(a, 'discovery') };
        }
      }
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
    let page = 1;
    try {
      for (; page <= ACTIVITY_TIMING.maxPages; page++) {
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
      if (err instanceof CallBudgetError) {
        // Solume's own budget said not now: nothing failed, so nothing backs off. The asset stays due, and the next
        // attempt starts only with room for at least the page this one was stopped at — so a refusal can neither
        // loop nor spend the first pages again and again.
        if (page > 1) {
          a.discoveryPages = Math.max(this.pagesNeeded(a), page);
          this.counters.discoveryRefusals++;
        }
        throw err;
      }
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
      else this.pools.set(p.address, { pool: p, refreshedAt: 0, owners: new Set([a.mint]), failures: 0, signalAt: 0 });
    }
    a.tracked = traded.filter((p) => keep.has(p.address)).map((p) => p.address);
    a.discoveredPools = traded.length;
    a.discoveryPages = Math.min(page, ACTIVITY_TIMING.maxPages);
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
      assets: [...this.assets.values()].filter((a) => a.discoveredAt > 0).map(({ lastRequestAt: _r, ...rest }) => ({ ...rest, tracked: [...rest.tracked] })),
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
      pools.set(p.pool.address, { pool: p.pool, refreshedAt: Number(p.refreshedAt) || 0, owners: new Set(), failures: 0, signalAt: 0 });
    }
    let restored = 0;
    for (const s of stored.assets) {
      if (!s || typeof s.mint !== 'string' || !Array.isArray(s.tracked) || !(s.discoveredAt > 0)) continue;
      const a = this.assets.get(s.mint) ?? this.create(s.mint);
      const tracked = s.tracked.filter((address) => pools.has(address));
      // Listed as stored until the owner next says which assets it lists: a restored asset is not pruned meanwhile.
      Object.assign(a, { ...s, tracked, discoveryFailures: 0, discoveryPages: Number.isFinite(s.discoveryPages) && s.discoveryPages > 0 ? Math.min(ACTIVITY_TIMING.maxPages, Math.floor(s.discoveryPages)) : 0, thinStreak: Number.isFinite(s.thinStreak) ? s.thinStreak : 0, listed: a.listed || s.listed === true, lastRequestAt: Math.max(a.lastRequestAt, now) });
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
        watched: this.opened(now).size,
        /** Assets someone asked for in the last 90 s, opened or not (a request alone accelerates nothing). */
        requested: [...this.openers.values()].filter((m) => [...m.values()].some((v) => now - v.last <= ACTIVITY_TIMING.watchMs)).length,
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
