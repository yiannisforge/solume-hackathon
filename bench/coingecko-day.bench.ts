/**
 * A UTC day of CoinGecko calls, run through the real code: the token schedule, the CoinGecko market provider, the Market
 * Activity collector and the call budget, on a virtual clock, against a scripted CoinGecko and Jupiter shaped like the
 * hackathon deployment's universe (bench/fixtures: sampled from its public API on Thursday 10 December 2026).
 *
 *   npm run bench:coingecko
 *
 * Nothing here makes a request. It prints one JSON line per scenario (prefix BENCH): calls by lane and endpoint,
 * refusals, how old pool figures were through the day, and how much of the day each asset had its panel.
 *
 * What is measured and what is assumed is stated in docs/COINGECKO_BUDGET_REVIEW.md. In short: the universe (tokens by
 * what CoinGecko can say about them, assets, their pools, which traded in the last hour) is measured; how much busier
 * the pools are while the US market is open (`ACTIVITY`) is a scenario until it is measured; restarts are placed by hand.
 *
 * The file runs unchanged on earlier commits of this branch (it feature-detects stored state and pacing), which is how
 * the original implementation is compared.
 */
import { describe, expect, it } from 'vitest';
import { ProviderLimiter } from '../src/worker/lib/provider-limiter';
import { silentLogger } from '../src/worker/lib/log';
import { ACTIVITY_TIMING, MarketActivityService } from '../src/worker/live/market-activity';
import { TOKEN_SCHEDULES, TokenScheduler } from '../src/worker/live/token-scheduler';
import { CallBudget, type CallLane } from '../src/worker/providers/coingecko/budget';
import type { CoinGeckoClient, CoinGeckoPool } from '../src/worker/providers/coingecko/client';
import { createCoinGeckoMarketProvider } from '../src/worker/providers/market/coingecko-tokens';
import type { TokenMarketProvider, TokenMarketStats } from '../src/worker/providers/market/types';
import { addr } from '../tests/helpers';
import fixture from './fixtures/universe-2026-12-10.json';

// Present only on commits that have market-aware pacing.
const paceModules = import.meta.glob('../src/worker/providers/coingecko/market-pace.ts', { eager: true }) as Record<string, { clockSession?: (ms: number) => string; marketWeight?: (s: (ms: number) => null) => (ms: number) => number }>;
const marketPace = Object.values(paceModules)[0] ?? null;

const DAY = 86_400_000;
const MIN = 60_000;
/** Thursday 10 December 2026, 00:00 UTC: a US trading day (New York is UTC−5). */
const THURSDAY = Date.UTC(2026, 11, 10);
/** The day being run: that Thursday unless the scenario names another (set at the start of each run; runs are sequential). */
let DAY_START = THURSDAY;
const USDC = addr('bench-usdc');

type Session = 'overnight' | 'pre_market' | 'core' | 'after_hours';
/** The US session by the UTC clock of that Thursday (the bench does not depend on the code under test for it). */
function sessionAt(ms: number): Session {
  const h = ((ms - DAY_START) % DAY) / 3_600_000;
  if (new Date(DAY_START).getUTCDay() === 6) return 'overnight'; // Saturday: the market is shut all day
  if (h < 1) return 'after_hours'; // Wednesday's, until 20:00 New York
  if (h < 9) return 'overnight';
  if (h < 14.5) return 'pre_market';
  if (h < 21) return 'core';
  return 'after_hours';
}

/** How many pools are busy (≥ $100 in the last hour) in each session, relative to the overnight level that was measured. */
const ACTIVITY: Record<string, Record<Session, number>> = {
  /** The measured overnight level all day: a floor, not a forecast. */
  flat: { overnight: 1, pre_market: 1, core: 1, after_hours: 1 },
  /** An ordinary US trading day (estimate). */
  weekday: { overnight: 1, pre_market: 1.15, core: 1.5, after_hours: 1.25 },
  /** A heavy day: more than twice the overnight level while the market is open (estimate). */
  busy: { overnight: 1.2, pre_market: 1.5, core: 2.2, after_hours: 1.8 },
};
/** Share of the pools that traded in the last hour whose volume was at least the busy threshold (estimate; Saturday's measured busy count agrees). */
const BUSY_SHARE = 0.8;

interface Scenario {
  name: string;
  activity: keyof typeof ACTIVITY;
  /** Minutes after 00:00 UTC at which the Durable Object restarts. */
  restarts: number[];
  /** none = the whole cap from 00:00 (as before pacing); linear; market = by session. */
  pace: 'none' | 'linear' | 'market';
  /** Panels held open between these UTC hours: `count` assets, the ones with the most pools or ordinary ones (about 15 pools each). */
  readers?: { count: number; pick: 'largest' | 'typical'; from: number; to: number };
  /**
   * Other visitors, all day, polling every 15 s like a panel does. heavy: one visitor keeps the two assets with the most
   * pools open. single: one client polls every listed asset's panel. rotating: 60 identifiers, two assets each.
   */
  others?: 'heavy' | 'single' | 'rotating';
  /** The window in which any trade makes a pool "busy" (ACTIVITY_TIMING.recentWindow); undefined = the code's own setting. */
  recent?: '5m' | '15m' | null;
  dailyCap?: number;
  /**
   * The order the listed assets are handed to the collector in (its discovery order). mint: by mint address, as
   * loadLiveUniverse returns them. activity: by trades in the last hour. Default: the fixture's own order.
   */
  order?: 'mint' | 'activity';
  /** A first start (nothing stored) at this minute of the day, onto a counter the previous code left behind. */
  cold?: { atMinute: number; used: number };
  /**
   * The validation monitor, one address. opening: as first run on 10 December (three busiest polled twice 12 s apart,
   * a fixed set after it, every listed asset each 15 minutes). passive: each asset asked once per round at most.
   */
  monitor?: 'opening' | 'passive';
  /** Unexpected activity: the busy-pool level is multiplied by `factor` between these UTC hours, whatever the session. */
  surge?: { from: number; to: number; factor: number };
  /** The UTC day run (default: Thursday 10 December 2026). saturday = 12 December 2026: the market is shut, the pace flat. */
  day?: 'friday' | 'saturday';
  /**
   * New pools through the day: every `everyHours`, each asset with at least 20 pools gets one more traded pool holding
   * `share` of its volume. Only a re-discovery finds it, so the tracked share of the token-level volume (the panel's
   * coverage) falls until the asset is discovered again. An assumption, sized to the erosion measured on 11 December.
   */
  drift?: { everyHours: number; share: number };
}

interface ListedRow { cls: string; jup1h: boolean; jup24h: boolean; pools: number; discovered: number; traded1h: number; traded30m: number; traded5m: number; meteora: number; share: number | null }

interface Token { mint: string; cls: 'live' | 'dormant' | 'none'; jup: '1h' | '24h' | 'priced' | 'unknown'; listed: number | null; extraPools: number }

function buildWorld() {
  const rows = (fixture as unknown as { listed: ListedRow[]; others: Record<string, number> }).listed;
  const tokens: Token[] = [];
  rows.forEach((r, i) => tokens.push({ mint: addr(`bench-listed-${i}`), cls: r.cls as Token['cls'], jup: r.jup1h ? '1h' : r.jup24h ? '24h' : 'priced', listed: i, extraPools: 0 }));
  let n = 0;
  for (const [key, count] of Object.entries((fixture as unknown as { others: Record<string, number> }).others)) {
    const [cls, jup] = key.split('|') as [Token['cls'], Token['jup']];
    // A token that is not listed and trades (CoinGecko reports volume for it) has its pools tracked too: two each.
    for (let k = 0; k < count; k++) tokens.push({ mint: addr(`bench-other-${n++}`), cls, jup, listed: null, extraPools: cls !== 'none' && (jup === '1h' || jup === '24h') ? 2 : 0 });
  }
  return { rows, tokens, byMint: new Map(tokens.map((t) => [t.mint, t])) };
}

const tfs = ['5m', '15m', '30m', '1h', '6h', '24h'] as const;
const windows = (f: (tf: (typeof tfs)[number]) => number | null) => Object.fromEntries(tfs.map((tf) => [tf, f(tf)])) as Record<(typeof tfs)[number], number | null>;
/** Deterministic pseudo-random in [0, 1) from two integers. */
const rand = (a: number, b: number): number => {
  let h = (a * 374_761_393 + b * 668_265_263) >>> 0;
  h = ((h ^ (h >>> 13)) * 1_274_126_177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4_294_967_296;
};

async function runDay(sc: Scenario) {
  DAY_START = sc.day === 'saturday' ? Date.UTC(2026, 11, 12) : sc.day === 'friday' ? Date.UTC(2026, 11, 11) : THURSDAY;
  const world = buildWorld();
  const clock = { t: DAY_START };
  const now = () => clock.t;
  const sleep = async (ms: number) => {
    clock.t += ms;
  };
  const paceWeight = sc.pace === 'market' && marketPace?.marketWeight ? marketPace.marketWeight(() => null) : undefined;
  const budget = new CallBudget({ dailyCap: sc.dailyCap ?? 18_000, now, sleep, ...(sc.pace === 'none' ? { paceLead: 1 } : {}), ...(paceWeight ? { paceWeight } : {}) } as ConstructorParameters<typeof CallBudget>[0]);

  // ---- the scripted market --------------------------------------------------------------
  const factor = () => {
    const h = (clock.t - DAY_START) / 3_600_000;
    return ACTIVITY[sc.activity]![sessionAt(clock.t)] * (sc.surge && h >= sc.surge.from && h < sc.surge.to ? sc.surge.factor : 1);
  };
  const busyCount = (r: ListedRow) => Math.min(r.pools, Math.round(r.traded1h * BUSY_SHARE * factor()));
  /** Is the asset trading in the current five minutes, as Jupiter's 5-minute volume would show. */
  const tradingNow = (t: Token): boolean => {
    const bucket = Math.floor(clock.t / (5 * MIN));
    if (t.listed === null) return t.cls === 'live' || (t.cls === 'dormant' && t.jup === '1h');
    const r = world.rows[t.listed]!;
    if (r.traded5m > 0) return true;
    for (let j = 0; j < r.pools; j++) if (tradedIn(r, t.listed, j, bucket)) return true;
    return false;
  };
  const poolAddr = (mint: string, j: number) => addr(`bench-pool-${mint.slice(0, 12)}-${j}`);
  const poolOwner = new Map<string, { t: Token; j: number }>();
  /** Every pool CoinGecko lists for a token, by 24h volume: the pools worth tracking hold 99.6 % of it, a tail holds the rest. */
  const poolsOf = (t: Token): { n: number; d: number } => (t.listed !== null ? { n: world.rows[t.listed]!.pools, d: Math.max(world.rows[t.listed]!.pools, world.rows[t.listed]!.discovered) } : { n: t.extraPools, d: t.extraPools });
  /**
   * Did the pool trade in 5-minute bucket `b`. The counts follow the measured ones (pools of the asset that traded in
   * the last 5 minutes, 30 minutes, hour); which pool trades when is drawn per bucket, so quiet pools start and stop.
   */
  const tradedIn = (r: ListedRow, listed: number, j: number, b: number): boolean => {
    const f = factor();
    if (j < r.traded5m * f) return true;
    return rand(listed * 257 + j, b) < (j < r.traded30m * f ? 0.25 : j < r.traded1h * f ? 0.1 : 0.005);
  };
  const poolRow = (t: Token, j: number): CoinGeckoPool => {
    const { n, d } = poolsOf(t);
    const r = t.listed !== null ? world.rows[t.listed]! : null;
    const h24 = j >= BORN ? bornUsd() : j < n ? (996_000 / n) * (1 + (n - j) * 1e-6) : 4_000 / Math.max(1, d - n);
    const busy = r ? j < busyCount(r) : t.cls === 'live' && j === 0 && sessionAt(clock.t) === 'core';
    const b = Math.floor(clock.t / (5 * MIN));
    const trades = (k: number): number => {
      let c = 0;
      if (r && j < n) for (let i = 0; i < k; i++) if (tradedIn(r, t.listed!, j, b - i)) c++;
      return c;
    };
    // A busy pool has at least $1,000 in the hour; any other stays under the $100 threshold however often it trades.
    const per = busy ? 100 : 8;
    const short = { '5m': per * trades(1), '15m': per * trades(3), '30m': per * trades(6) };
    const h1 = busy ? Math.max(1_000, per * trades(12)) : per * trades(12);
    const address = poolAddr(t.mint, j);
    return { address, dexId: r && j < r.meteora ? 'meteora' : 'orca', name: 'A / USDC', baseMint: t.mint, quoteMint: USDC, volume: windows((tf) => (tf === '24h' ? h24 : tf === '6h' ? h24 / 4 : tf === '1h' ? h1 : short[tf])), buys: windows(() => 1), sells: windows(() => 1), buyUsd: windows(() => 0), sellUsd: windows(() => 0), reserveUsd: 50_000, basePriceUsd: 100, quotePriceUsd: 1, at: clock.t };
  };
  for (const t of world.tokens) for (let j = 0; j < poolsOf(t).d; j++) poolOwner.set(poolAddr(t.mint, j), { t, j });
  // Pools that appear during the day (sc.drift): index BORN + k, listed first by CoinGecko (they trade more than the tail).
  const BORN = 10_000;
  const drifts = (t: Token) => sc.drift !== undefined && t.listed !== null && world.rows[t.listed]!.pools >= 20;
  const born = (t: Token) => (drifts(t) ? Math.floor((clock.t - DAY_START) / (sc.drift!.everyHours * 3_600_000)) : 0);
  const bornUsd = () => 1_000_000 * sc.drift!.share;
  if (sc.drift) for (const t of world.tokens) if (drifts(t)) for (let k = 0; k < Math.ceil(24 / sc.drift.everyHours); k++) poolOwner.set(poolAddr(t.mint, BORN + k), { t, j: BORN + k });
  const tokenVolume = (t: Token): number | null => {
    if (t.cls === 'none') return null;
    if (t.listed === null) return t.extraPools > 0 ? 1_000_000 : 0;
    const r = world.rows[t.listed]!;
    return (r.pools === 0 ? 0 : r.share ? 996_000 / r.share : 1_000_000) + born(t) * (sc.drift ? bornUsd() : 0);
  };

  // ---- discovery, as the monitor of the deployment sees it and as only a bench can ------------------
  const hourNow = () => Math.min(23, Math.floor((clock.t - DAY_START) / 3_600_000));
  const disc = { calls: [] as number[], done: [] as number[], doneMulti: [] as number[], wasted: [] as number[], refusedStarts: 0 };
  /** Calls of the discovery attempt under way per asset, and the `discoveredAt` it would replace. */
  const attempt = new Map<string, { calls: number; before: number | null }>();
  let snapshotOf: (mint: string) => { discoveredAt: number | null } = () => ({ discoveredAt: null });
  const isMulti = (mint: string) => { const t = world.byMint.get(mint); return !!t && poolsOf(t).d > 20; };
  /** Close the asset's attempt: completed if `discoveredAt` moved since it began, else its calls bought nothing. */
  const settle = (mint: string) => {
    const a = attempt.get(mint);
    if (!a) return;
    attempt.delete(mint);
    const h = hourNow();
    if (snapshotOf(mint).discoveredAt !== a.before) {
      disc.done[h] = (disc.done[h] ?? 0) + 1;
      if (isMulti(mint)) disc.doneMulti[h] = (disc.doneMulti[h] ?? 0) + 1;
    } else disc.wasted[h] = (disc.wasted[h] ?? 0) + a.calls;
  };
  const noteDiscoveryCall = (mint: string, page: number) => {
    if (page === 1) {
      settle(mint);
      attempt.set(mint, { calls: 0, before: snapshotOf(mint).discoveredAt });
    }
    const a = attempt.get(mint);
    if (a) a.calls++;
  };

  const spend = async (lane: CallLane, endpoint: string) => {
    await budget.acquire(lane);
    budget.succeeded(lane, endpoint);
  };
  const batchSizes: Record<string, number[]> = { onchain_price: [], coin_price: [], pools_multi: [] };
  const client = {
    configured: true,
    budget,
    async tokenPools(mint: string, page: number, lane: CallLane) {
      noteDiscoveryCall(mint, page);
      await spend(lane, 'token_pools');
      disc.calls[hourNow()] = (disc.calls[hourNow()] ?? 0) + 1;
      const t = world.byMint.get(mint);
      const d = t ? poolsOf(t).d : 0;
      const b = t ? born(t) : 0;
      const from = (page - 1) * 20;
      // The pools born today first, then the fixture's own.
      const index = (i: number) => (i < b ? BORN + i : i - b);
      const pools = t ? Array.from({ length: Math.max(0, Math.min(20, d + b - from)) }, (_, k) => poolRow(t, index(from + k))) : [];
      return { pools, full: pools.length >= 20 };
    },
    async poolsMulti(addresses: readonly string[], lane: CallLane) {
      await spend(lane, 'pools_multi');
      batchSizes['pools_multi']!.push(addresses.length);
      return addresses.flatMap((a) => {
        const o = poolOwner.get(a);
        return o ? [poolRow(o.t, o.j)] : [];
      });
    },
    async onchainPrices(mints: readonly string[], lane: CallLane) {
      await spend(lane, 'onchain_price');
      batchSizes['onchain_price']!.push(mints.length);
      const out = new Map();
      for (const m of mints) {
        const t = world.byMint.get(m);
        if (!t || t.cls === 'none') continue;
        out.set(m, { priceUsd: 100, volume24hUsd: tokenVolume(t), change24hPct: 1, reserveUsd: 1_000_000, lastTradeAt: t.cls === 'live' ? clock.t - MIN : DAY_START - 3 * 3_600_000 });
      }
      return out;
    },
    async coinPrices(mints: readonly string[], lane: CallLane) {
      await spend(lane, 'coin_price');
      batchSizes['coin_price']!.push(mints.length);
      return new Map(mints.map((m) => [m, { priceUsd: 100, updatedAt: clock.t - MIN }]));
    },
    async keyUsage() {
      await spend('usage', 'key');
      return { plan: 'Analyst', ratePerMinute: 500, monthlyCredit: 500_000, usedThisMonth: 20_000, remainingThisMonth: 480_000 };
    },
  } as unknown as CoinGeckoClient;

  let jupiterCalls = 0;
  const jupiter: TokenMarketProvider = {
    id: 'market:jupiter',
    label: 'scripted Jupiter',
    batchSize: 100,
    async getTokenStats(mints: string[]) {
      jupiterCalls++;
      const out: TokenMarketStats[] = [];
      for (const m of mints) {
        const t = world.byMint.get(m);
        if (!t || t.jup === 'unknown') continue;
        const v5 = tradingNow(t) ? 10 : 0;
        out.push({ mint: m, capturedAt: clock.t, providerUpdatedAt: clock.t - 30_000, priceUsd: 100, liquidityUsd: 10_000, volume: { '5m': v5, '15m': null, '30m': null, '1h': t.jup === '1h' ? 50 : v5, '6h': t.jup === 'priced' ? 0 : 200, '24h': t.jup === 'priced' ? 0 : 500 }, priceChange: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 } });
      }
      return out;
    },
  };

  // ---- the code under test, rebuilt at every restart ----------------------------------------
  const listedMints = world.tokens.filter((t) => t.listed !== null).map((t) => t.mint);
  let service!: MarketActivityService;
  let scheduler!: TokenScheduler;
  let extras: () => string[] = () => [];
  let stored: unknown = null;
  const canStore = () => typeof (service as unknown as { exportState?: unknown }).exportState === 'function';
  const start = (restoring: boolean) => {
    service = new MarketActivityService({ client, log: silentLogger, now });
    snapshotOf = (mint) => service.snapshot(mint);
    if (restoring && stored && canStore()) (service as unknown as { importState(s: unknown): number }).importState(stored);
    const inner = createCoinGeckoMarketProvider({ client, jupiter, activity: service, multipliers: { get: () => 1, due: () => [], refresh: async () => 0 }, log: silentLogger, now });
    extras = () => inner.tradedTokens();
    const limiter = new ProviderLimiter({ provider: 'coingecko', ratePerSec: TOKEN_SCHEDULES.coingecko.limit.ratePerSec, burst: TOKEN_SCHEDULES.coingecko.limit.burst, now, sleep });
    const provider: TokenMarketProvider = { ...inner, async getTokenStats(mints) { await limiter.acquire(1); return inner.getTokenStats(mints); } };
    scheduler = new TokenScheduler({ provider, providerKey: 'coingecko', schedule: TOKEN_SCHEDULES.coingecko, limiter, store: new Map(), log: silentLogger, now, configured: true });
    scheduler.setUniverse(world.tokens.map((t) => ({ mint: t.mint, hasPools: t.listed !== null })));
    scheduler.setListed(listedMints);
    service.setUniverse(world.tokens.map((t) => t.mint));
  };
  const byActivity = [...listedMints].sort((a, b) => world.rows[world.byMint.get(b)!.listed!]!.traded1h - world.rows[world.byMint.get(a)!.listed!]!.traded1h);
  const ordered = sc.order === 'mint' ? [...listedMints].sort((a, b) => a.localeCompare(b)) : sc.order === 'activity' ? byActivity : listedMints;
  const setAssets = () => {
    const listed = new Set(listedMints);
    service.setAssets([...ordered, ...extras().filter((m) => !listed.has(m)).slice(0, 150)]);
  };
  const startStep = sc.cold ? sc.cold.atMinute * 12 : 0;
  if (sc.cold) {
    clock.t = DAY_START + sc.cold.atMinute * MIN;
    // What the previous code spent, in its usual proportions.
    budget.restore({ day: new Date(DAY_START).toISOString().slice(0, 10), used: sc.cold.used, byLane: { price: Math.round(sc.cold.used * 0.2), pools_hot: Math.round(sc.cold.used * 0.6), discovery: Math.round(sc.cold.used * 0.1), pools_warm: Math.round(sc.cold.used * 0.1) }, byEndpoint: {} } as Parameters<typeof budget.restore>[0]);
  }
  const discoveredAtMin = new Map<string, number>();
  start(false);
  setAssets();

  // ---- the day ----------------------------------------------------------------------------
  const restarts = new Set(sc.restarts);
  const watched = sc.readers ? [...world.rows.map((r, i) => ({ i, pools: r.pools }))].sort((a, b) => b.pools - a.pools).slice(sc.readers.pick === 'largest' ? 0 : 25, (sc.readers.pick === 'largest' ? 0 : 25) + sc.readers.count).map((x) => listedMints[x.i]!) : [];
  const withPools = listedMints.filter((_, i) => world.rows[i]!.pools > 0);
  const ages = { busy: [] as number[], quiet: [] as number[] };
  let panelMinutes = 0;
  let panelMinutesReady = 0;
  let limitedMinutes = 0;
  const hourly: number[] = [];
  const discHourly: { overdue: number; overdueMulti: number; oldestH: number; covMin: number | null; covMean: number | null; under90: number }[] = [];
  const blockedMinutes: Partial<Record<CallLane, number>> = {};
  const openAges: number[] = [];
  const largest = [...world.rows.map((r, i) => ({ i, pools: r.pools }))].sort((a, b) => b.pools - a.pools).map((x) => listedMints[x.i]!);
  const watch = (mint: string, visitor: string) => (service as unknown as { watch(m: string, v?: string): boolean }).watch(mint, visitor);
  const fixedSet = [0, 1, 3, 10, 25, 50, 75, 90, 98].map((i) => byActivity[Math.min(i, byActivity.length - 1)]!);
  const pollMonitor = (step: number) => {
    const s = step % 60; // a round every five minutes
    const sweep = Math.floor(step / 60) % 3 === 0;
    if (sc.monitor === 'passive') {
      if (s === 0) for (const m of new Set([...byActivity.slice(0, 3), ...fixedSet])) watch(m, 'monitor');
      if (s === 1 && sweep) { const done = new Set([...byActivity.slice(0, 3), ...fixedSet]); for (const m of listedMints) if (!done.has(m)) watch(m, 'monitor'); }
    } else if (sc.monitor === 'opening') {
      if (s === 0 || s === 3) for (const m of byActivity.slice(0, 3)) watch(m, 'monitor');
      if (s === 4) for (const m of fixedSet) watch(m, 'monitor');
      if (sweep && s >= 5 && s < 17) listedMints.forEach((m, i) => { if (i % 12 === s - 5) watch(m, 'monitor'); });
    }
  };
  const pollOthers = () => {
    if (sc.others === 'heavy') for (const m of largest.slice(0, 2)) watch(m, 'heavy');
    else if (sc.others === 'single') for (const m of listedMints) watch(m, 'single-client');
    else if (sc.others === 'rotating') for (let v = 0; v < 60; v++) for (const m of [listedMints[(v * 2) % listedMints.length]!, listedMints[(v * 2 + 1) % listedMints.length]!]) watch(m, `rotating-${v}`);
  };
  // Short-window freshness of what a panel would show (listed assets, once a minute), and what it would not show at all.
  const windowStats = { '5m': { fresh: 0, partial: 0, stale: 0, held: 0, late: 0, real: 0, unseen: 0 }, '15m': { fresh: 0, partial: 0, stale: 0, held: 0, late: 0, real: 0, unseen: 0 } };
  const LIMIT = { '5m': 5 * MIN, '15m': 15 * MIN } as const;
  if (sc.recent !== undefined) (ACTIVITY_TIMING as unknown as { recentWindow: string | null }).recentWindow = sc.recent;
  let savedAt = 0;
  for (let step = startStep; step * 5_000 < DAY; step++) {
    const tick = DAY_START + step * 5_000;
    if (clock.t < tick) clock.t = tick;
    const minute = step / 12;
    if (step % 12 === 0) {
      if (restarts.has(minute)) {
        start(true);
        setAssets();
      }
      if (minute % 10 === 0) setAssets();
      if (canStore() && clock.t - savedAt >= 3 * MIN && (service as unknown as { takeDirty(): boolean }).takeDirty()) {
        stored = structuredClone((service as unknown as { exportState(): unknown }).exportState());
        savedAt = clock.t;
      }
      // Freshness, once a minute: how old the figures of each listed asset's pools are, and whether its panel exists.
      for (const mint of withPools) {
        const snap = service.snapshot(mint);
        panelMinutes++;
        if (snap.status === 'ready' || snap.status === 'warming') panelMinutesReady++;
        if (minute % 5 === 0) for (const p of snap.pools) (p.volume['1h'] !== null && p.volume['1h'] >= 100 ? ages.busy : ages.quiet).push((clock.t - p.at) / MIN);
        if (snap.status !== 'ready' || minute % 2 !== 0) continue;
        for (const tf of ['5m', '15m'] as const) {
          const w = windowStats[tf];
          let held = 0;
          let late = 0;
          let overdue = false;
          for (const p of snap.pools) {
            const v = p.volume[tf] ?? 0;
            const old = clock.t - p.at > LIMIT[tf];
            if (clock.t - p.at > 40 * MIN) overdue = true;
            held += v;
            if (old) late += v;
            // What is really trading now in a pool whose held figure is older than the window and shows nothing: missing, and unmarked.
            const o = poolOwner.get(p.address)!;
            const real = poolRow(o.t, o.j).volume[tf] ?? 0;
            w.real += real;
            if (old && v === 0) w.unseen += real;
          }
          w.held += held;
          w.late += late;
          const material = late > Math.max(1, held * 0.01);
          w[overdue || (material && late >= held * 0.5) ? 'stale' : material ? 'partial' : 'fresh']++;
        }
      }
      const limited = (service as unknown as { limited?: () => boolean }).limited;
      if (limited ? limited.call(service) : !budget.allows('pools_hot')) limitedMinutes++;
      for (const lane of ['discovery', 'watch', 'pools_hot', 'pools_warm', 'price'] as CallLane[]) if (!budget.allows(lane)) blockedMinutes[lane] = (blockedMinutes[lane] ?? 0) + 1;
      // Opened panels: the age of the oldest pool figure of each, once a minute while it is open (after its first minute).
      const h = minute / 60;
      if (sc.readers && h >= sc.readers.from + 1 / 60 && h < sc.readers.to) for (const m of watched) openAges.push(Math.max(...service.snapshot(m).pools.map((p) => clock.t - p.at)) / 1000);
      if (minute % 60 === 0) hourly.push(budget.stats().used);
      if (minute % 60 === 59) {
        // At the end of each hour: pool lists overdue (as the monitor counts them: older than 6.25 h) and coverage.
        for (const m of [...attempt.keys()]) if (snapshotOf(m).discoveredAt !== attempt.get(m)!.before) settle(m);
        let overdue = 0;
        let overdueMulti = 0;
        let oldest = 0;
        const shares: number[] = [];
        for (const m of withPools) {
          const snap = service.snapshot(m);
          if (!snap.discoveredAt) continue;
          const age = (clock.t - snap.discoveredAt) / 3_600_000;
          oldest = Math.max(oldest, age);
          if (age > 6.25) { overdue++; if (isMulti(m)) overdueMulti++; }
          const t = world.byMint.get(m)!;
          if (drifts(t)) {
            // The true volume, now, of the pools the collector tracks ÷ the true token-level volume.
            const held = snap.pools.reduce((s, p) => { const o = poolOwner.get(p.address); return s + (o ? poolRow(o.t, o.j).volume['24h'] ?? 0 : 0); }, 0);
            shares.push(held / tokenVolume(t)!);
          }
        }
        shares.sort((a, b) => a - b);
        discHourly.push({ overdue, overdueMulti, oldestH: Math.round(oldest * 10) / 10, covMin: shares.length ? Math.round(shares[0]! * 1000) / 10 : null, covMean: shares.length ? Math.round((shares.reduce((a, b) => a + b, 0) / shares.length) * 1000) / 10 : null, under90: shares.filter((x) => x < 0.9).length });
      }
      for (const m of withPools) if (!discoveredAtMin.has(m) && service.snapshot(m).status !== 'pending') discoveredAtMin.set(m, minute - startStep / 12);
    }
    // Panels poll every 15 seconds; each reader is a visitor of their own with one panel open.
    if (step % 3 === 0) {
      const h = (tick - DAY_START) / 3_600_000;
      if (sc.readers && h >= sc.readers.from && h < sc.readers.to) watched.forEach((m, i) => watch(m, `reader-${i}`));
      pollOthers();
    }
    if (sc.monitor) pollMonitor(step);
    await scheduler.runSlice(tick + 5_000);
    await service.runSlice(tick + 5_000);
  }
  const stats = budget.stats();
  const q = (xs: number[], p: number) => (xs.length === 0 ? null : Math.round([...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * p))]! * 10) / 10);
  const mean = (xs: number[]) => (xs.length === 0 ? null : Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10);
  return {
    scenario: sc.name,
    activity: sc.activity,
    pace: sc.pace,
    restarts: sc.restarts.length,
    readers: sc.readers ?? null,
    cap: stats.dailyCap,
    used: stats.used,
    byLane: stats.byLane,
    byEndpoint: stats.byEndpoint,
    refused: stats.refused,
    jupiterCalls,
    meanBatch: { onchain_price: mean(batchSizes['onchain_price']!), coin_price: mean(batchSizes['coin_price']!), pools_multi: mean(batchSizes['pools_multi']!) },
    busyPoolAgeMin: { p50: q(ages.busy, 0.5), p95: q(ages.busy, 0.95), max: q(ages.busy, 1) },
    quietPoolAgeMin: { p50: q(ages.quiet, 0.5), p95: q(ages.quiet, 0.95), max: q(ages.quiet, 1) },
    panelAvailability: Math.round((panelMinutesReady / panelMinutes) * 1000) / 10,
    limitedMinutes,
    blockedMinutes,
    others: sc.others ?? null,
    recent: sc.recent === undefined ? 'default' : sc.recent,
    windows: Object.fromEntries(Object.entries(windowStats).map(([tf, w]) => { const n = w.fresh + w.partial + w.stale; const pct = (x: number, of: number) => (of > 0 ? Math.round((x / of) * 10_000) / 100 : null); return [tf, { freshPct: pct(w.fresh, n), partialPct: pct(w.partial, n), stalePct: pct(w.stale, n), lateVolumePct: pct(w.late, w.held), unseenVolumePct: pct(w.unseen, w.real) }]; })),
    openPanelOldestPoolSec: { p50: q(openAges, 0.5), p95: q(openAges, 0.95), max: q(openAges, 1), within45s: openAges.length ? Math.round((openAges.filter((x) => x <= 45).length / openAges.length) * 1000) / 10 : null },
    usedByHour: hourly,
    // Discovery by hour: calls, completed discoveries (all / of assets needing more than one page), calls of attempts
    // that did not complete, and at the end of each hour the overdue pool lists and the coverage of the drifting assets.
    discovery: (() => {
      const fill = (xs: number[]) => Array.from({ length: 24 }, (_, h) => xs[h] ?? 0);
      const sum = (xs: number[]) => xs.reduce((a, b) => a + (b ?? 0), 0);
      const from18 = (xs: number[]) => sum(fill(xs).slice(18));
      return { calls: sum(disc.calls), completed: sum(disc.done), completedMulti: sum(disc.doneMulti), wastedCalls: sum(disc.wasted), evening: { calls: from18(disc.calls), completed: from18(disc.done), completedMulti: from18(disc.doneMulti), wastedCalls: from18(disc.wasted) }, callsByHour: fill(disc.calls), completedByHour: fill(disc.done), completedMultiByHour: fill(disc.doneMulti), wastedByHour: fill(disc.wasted), endOfHour: discHourly, failures: (service.diagnostics() as unknown as { discoveryFailures?: number }).discoveryFailures ?? null };
    })(),
    order: sc.order ?? 'fixture',
    cold: sc.cold ?? null,
    monitor: sc.monitor ?? null,
    // Minutes from the start until the panels of the listed assets with pools had data.
    discoveryMin: (() => {
      const at = (ms: string[]) => ms.map((m) => discoveredAtMin.get(m) ?? null);
      const all = at(withPools);
      const done = all.filter((x): x is number => x !== null);
      const top = at(byActivity.filter((m) => withPools.includes(m)).slice(0, 10));
      return { assets: withPools.length, never: all.length - done.length, top10Last: top.includes(null) ? null : Math.max(...(top as number[])), p50: q(done, 0.5), p90: q(done, 0.9), last: q(done, 1) };
    })(),
    assets: service.diagnostics().assets,
    pools: service.diagnostics().pools.tracked,
    storedBytes: canStore() ? JSON.stringify((service as unknown as { exportState(): unknown }).exportState()).length : null,
    hasStoredState: canStore(),
    hasMarketPace: marketPace !== null,
  };
}

/** Three restarts a day, at the times of day they were seen on the deployment (9 and 10 December 2026) and one in US hours. */
const RESTARTS = [7 * 60 + 15, 18 * 60 + 40, 23 * 60 + 22];
/** Three ordinary panels open from 13:00 to 23:00 UTC (08:00 to 18:00 New York). */
const READERS = { count: 3, pick: 'typical', from: 13, to: 23 } as const;
/** The three assets with the most pools (about 240 pools together) open for eight hours: more than the opened-panel lane's daily share. */
const HEAVY_READERS = { count: 3, pick: 'largest', from: 14, to: 22 } as const;

const scenarios = (): Scenario[] => {
  const paces: Scenario['pace'][] = marketPace ? ['none', 'linear', 'market'] : ['none'];
  const out: Scenario[] = [];
  for (const pace of paces) {
    out.push({ name: 'weekday', activity: 'weekday', restarts: [], pace });
    out.push({ name: 'weekday + 3 restarts', activity: 'weekday', restarts: RESTARTS, pace });
    out.push({ name: 'weekday + 3 restarts + readers', activity: 'weekday', restarts: RESTARTS, pace, readers: READERS });
    out.push({ name: 'busy day + 3 restarts + readers', activity: 'busy', restarts: RESTARTS, pace, readers: READERS });
    out.push({ name: 'busy day + 3 restarts + largest panels', activity: 'busy', restarts: RESTARTS, pace, readers: HEAVY_READERS });
  }
  // Unexpected overnight activity: busy pools at 2.2 times the overnight level from 01:00 to 09:00 UTC, an ordinary day after.
  out.push({ name: 'overnight surge then weekday', activity: 'weekday', restarts: RESTARTS, pace: paces.at(-1)!, surge: { from: 1, to: 9, factor: 2.2 }, readers: READERS });
  const last = paces.at(-1)!;
  // Judging: many visitors at once, each on a different asset. 10 and 25 ordinary panels held open for six hours.
  out.push({ name: 'weekday + 10 panels 15-21h', activity: 'weekday', restarts: RESTARTS, pace: last, readers: { count: 10, pick: 'typical', from: 15, to: 21 } });
  out.push({ name: 'weekday + 25 panels 15-21h', activity: 'weekday', restarts: RESTARTS, pace: last, readers: { count: 25, pick: 'typical', from: 15, to: 21 } });
  // The three ordinary readers, with someone else at work all day.
  out.push({ name: 'readers + heavy visitor (2 largest, all day)', activity: 'weekday', restarts: RESTARTS, pace: last, readers: READERS, others: 'heavy' });
  out.push({ name: 'readers + one client polling every panel', activity: 'weekday', restarts: RESTARTS, pace: last, readers: READERS, others: 'single' });
  out.push({ name: 'readers + 60 rotating identifiers', activity: 'weekday', restarts: RESTARTS, pace: last, readers: READERS, others: 'rotating' });
  // What promoting recently traded pools costs and buys: off, 5-minute window, 15-minute window.
  for (const recent of [null, '5m', '15m'] as const) out.push({ name: `recent-trade window ${recent ?? 'off'}`, activity: 'weekday', restarts: RESTARTS, pace: last, readers: READERS, recent });
  out.push({ name: 'overnight level all day', activity: 'flat', restarts: [], pace: paces.at(-1)! });
  // Discovery after a first start, and what the validation monitor costs.
  for (const order of ['mint', 'activity'] as const) {
    out.push({ name: `discovery: first start 00:00, order ${order}`, activity: 'weekday', restarts: [], pace: last, order });
    out.push({ name: `discovery: first start 11:47 on 11,000 used, order ${order}`, activity: 'weekday', restarts: [], pace: last, order, cold: { atMinute: 707, used: 11_000 } });
  }
  for (const monitor of [undefined, 'passive', 'opening'] as const) out.push({ name: `monitor: ${monitor ?? 'none'}`, activity: 'weekday', restarts: [], pace: last, order: 'mint', ...(monitor ? { monitor } : {}) });
  // The evening re-discovery stall (docs/DISCOVERY_STALL_PROPOSAL.md): the two days it was measured on, shaped as they
  // were (the passive monitor all day; Friday a trading day with a restart at the 11:05 deployment, Saturday shut),
  // with new pools appearing through the day. The cap variants bracket what the deployment's effective cap may be.
  const DRIFT = { everyHours: 2, share: 0.022 };
  for (const dailyCap of [18_000, 16_000, 14_000, 11_000]) {
    out.push({ name: `evening: friday 11 Dec, cap ${dailyCap}`, activity: 'weekday', restarts: [665], pace: last, order: 'activity', monitor: 'passive', day: 'friday', drift: DRIFT, dailyCap });
    out.push({ name: `evening: saturday 12 Dec, cap ${dailyCap}`, activity: 'flat', restarts: [], pace: last, order: 'activity', monitor: 'passive', day: 'saturday', drift: DRIFT, dailyCap });
  }
  return out;
};

describe('a UTC day of CoinGecko calls', () => {
  // VITE_BENCH_ONLY=<regular expression> runs the matching scenarios only.
  const only = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_BENCH_ONLY;
  for (const sc of scenarios().filter((x) => !only || new RegExp(only).test(x.name))) {
    it(`${sc.name} (pace: ${sc.pace})`, { timeout: 900_000 }, async () => {
      const result = await runDay(sc);
      console.log(`BENCH ${JSON.stringify(result)}`);
      expect(result.used).toBeLessThanOrEqual(result.cap);
    });
  }
});
