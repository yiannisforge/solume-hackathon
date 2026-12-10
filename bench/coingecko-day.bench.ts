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
import { MarketActivityService } from '../src/worker/live/market-activity';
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
const DAY_START = Date.UTC(2026, 11, 10);
const USDC = addr('bench-usdc');

type Session = 'overnight' | 'pre_market' | 'core' | 'after_hours';
/** The US session by the UTC clock of that Thursday (the bench does not depend on the code under test for it). */
function sessionAt(ms: number): Session {
  const h = ((ms - DAY_START) % DAY) / 3_600_000;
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
  dailyCap?: number;
  /** Unexpected activity: the busy-pool level is multiplied by `factor` between these UTC hours, whatever the session. */
  surge?: { from: number; to: number; factor: number };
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
    return rand(t.listed, bucket) < (r.traded1h > 0 ? 0.1 : 0.01) * factor();
  };
  const poolAddr = (mint: string, j: number) => addr(`bench-pool-${mint.slice(0, 12)}-${j}`);
  const poolOwner = new Map<string, { t: Token; j: number }>();
  /** Every pool CoinGecko lists for a token, by 24h volume: the pools worth tracking hold 99.6 % of it, a tail holds the rest. */
  const poolsOf = (t: Token): { n: number; d: number } => (t.listed !== null ? { n: world.rows[t.listed]!.pools, d: Math.max(world.rows[t.listed]!.pools, world.rows[t.listed]!.discovered) } : { n: t.extraPools, d: t.extraPools });
  const poolRow = (t: Token, j: number): CoinGeckoPool => {
    const { n, d } = poolsOf(t);
    const r = t.listed !== null ? world.rows[t.listed]! : null;
    const h24 = j < n ? (996_000 / n) * (1 + (n - j) * 1e-6) : 4_000 / Math.max(1, d - n);
    const busy = r ? j < busyCount(r) : t.cls === 'live' && j === 0 && sessionAt(clock.t) === 'core';
    const traded = r ? j < r.traded1h * factor() : false;
    const h1 = busy ? 1_000 : traded ? 20 : 0;
    const address = poolAddr(t.mint, j);
    return { address, dexId: r && j < r.meteora ? 'meteora' : 'orca', name: 'A / USDC', baseMint: t.mint, quoteMint: USDC, volume: windows((tf) => (tf === '24h' ? h24 : tf === '6h' ? h24 / 4 : tf === '1h' ? h1 : h1 / 4)), buys: windows(() => 1), sells: windows(() => 1), buyUsd: windows(() => 0), sellUsd: windows(() => 0), reserveUsd: 50_000, basePriceUsd: 100, quotePriceUsd: 1, at: clock.t };
  };
  for (const t of world.tokens) for (let j = 0; j < poolsOf(t).d; j++) poolOwner.set(poolAddr(t.mint, j), { t, j });
  const tokenVolume = (t: Token): number | null => {
    if (t.cls === 'none') return null;
    if (t.listed === null) return t.extraPools > 0 ? 1_000_000 : 0;
    const r = world.rows[t.listed]!;
    return r.pools === 0 ? 0 : r.share ? 996_000 / r.share : 1_000_000;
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
      await spend(lane, 'token_pools');
      const t = world.byMint.get(mint);
      const d = t ? poolsOf(t).d : 0;
      const from = (page - 1) * 20;
      const pools = t ? Array.from({ length: Math.max(0, Math.min(20, d - from)) }, (_, k) => poolRow(t, from + k)) : [];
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
  const setAssets = () => {
    const listed = new Set(listedMints);
    service.setAssets([...listedMints, ...extras().filter((m) => !listed.has(m)).slice(0, 150)]);
  };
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
  const blockedMinutes: Partial<Record<CallLane, number>> = {};
  const openAges: number[] = [];
  let savedAt = 0;
  for (let step = 0; step * 5_000 < DAY; step++) {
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
      }
      const limited = (service as unknown as { limited?: () => boolean }).limited;
      if (limited ? limited.call(service) : !budget.allows('pools_hot')) limitedMinutes++;
      for (const lane of ['discovery', 'watch', 'pools_hot', 'pools_warm', 'price'] as CallLane[]) if (!budget.allows(lane)) blockedMinutes[lane] = (blockedMinutes[lane] ?? 0) + 1;
      // Opened panels: the age of the oldest pool figure of each, once a minute while it is open (after its first minute).
      const h = minute / 60;
      if (sc.readers && h >= sc.readers.from + 1 / 60 && h < sc.readers.to) for (const m of watched) openAges.push(Math.max(...service.snapshot(m).pools.map((p) => clock.t - p.at)) / 1000);
      if (minute % 60 === 0) hourly.push(budget.stats().used);
    }
    if (sc.readers && step % 2 === 0) {
      const h = (tick - DAY_START) / 3_600_000;
      if (h >= sc.readers.from && h < sc.readers.to) for (const m of watched) service.watch(m);
    }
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
    openPanelOldestPoolSec: { p50: q(openAges, 0.5), p95: q(openAges, 0.95), max: q(openAges, 1), within45s: openAges.length ? Math.round((openAges.filter((x) => x <= 45).length / openAges.length) * 1000) / 10 : null },
    usedByHour: hourly,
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
  // Judging: many visitors at once, each on a different asset. 10 and 25 ordinary panels held open for six hours.
  out.push({ name: 'weekday + 10 panels 15-21h', activity: 'weekday', restarts: RESTARTS, pace: paces.at(-1)!, readers: { count: 10, pick: 'typical', from: 15, to: 21 } });
  out.push({ name: 'weekday + 25 panels 15-21h', activity: 'weekday', restarts: RESTARTS, pace: paces.at(-1)!, readers: { count: 25, pick: 'typical', from: 15, to: 21 } });
  out.push({ name: 'overnight level all day', activity: 'flat', restarts: [], pace: paces.at(-1)! });
  return out;
};

describe('a UTC day of CoinGecko calls', () => {
  for (const sc of scenarios()) {
    it(`${sc.name} (pace: ${sc.pace})`, { timeout: 900_000 }, async () => {
      const result = await runDay(sc);
      console.log(`BENCH ${JSON.stringify(result)}`);
      expect(result.used).toBeLessThanOrEqual(result.cap);
    });
  }
});
