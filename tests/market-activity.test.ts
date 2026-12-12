/**
 * Market Activity (CoinGecko on-chain pools): the calculations, Solume's own call budget, the API client, the central
 * collector and the public route. No test makes a real request: CoinGecko is scripted, and the feature is off unless
 * both its switch and its key are set.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppConfigResponse, MarketActivityResponse } from '../src/shared/api-types';
import { TIMEFRAMES, type Timeframe } from '../src/shared/domain';
import {
  MOVEMENT,
  computeMarketActivity,
  coveredVolumes,
  dedupePools,
  dexLabel,
  isDlmm,
  isMeteora,
  orientedTrades,
  shareMovement,
  type ActivityPool,
} from '../src/shared/market-activity';
import { CACHE_PARAMS, HEAVY_PATH, OWNER_PATH, cacheKeyUrl, createApp, rateLimitBucket } from '../src/worker/api/app';
import { ACTIVITY_STALE_MS, COINGECKO_ATTRIBUTION, marketActivityResponse, visitorKey } from '../src/worker/api/market-activity';
import { createHttpClient, RateLimitedError, type FetchFn } from '../src/worker/lib/http';
import { silentLogger, type LogFields, type Logger } from '../src/worker/lib/log';
import { ACTIVITY_STATE_PREFIX, loadActivityState, saveActivityState, type ActivityStorage } from '../src/worker/live/activity-storage';
import { ACTIVITY_TIMING, byTradingActivity, MarketActivityService, type ActivitySnapshot, type HeldActivity } from '../src/worker/live/market-activity';
import { CallBudget, CallBudgetError, DAILY_CALLS_RANGE, DEFAULT_DAILY_CALLS, LANE_CEILING, LANE_RESERVE, PACE_LEAD, PLAN_RESERVE_CALLS, RESERVE_CEILING, dailyCallCap, daysLeftInMonth, type CallLane } from '../src/worker/providers/coingecko/budget';
import { SESSION_WEIGHT, clockSession, marketWeight } from '../src/worker/providers/coingecko/market-pace';
import { COINGECKO_BASE, CoinGeckoClient, CoinGeckoUnconfiguredError, POOLS_PER_CALL, normalizePool, poolBatches } from '../src/worker/providers/coingecko/client';
import { syncRwaSources } from '../src/worker/services/source-sync';
import nvdaxFixture from './fixtures/market-activity-nvdax.json';
import onycFixture from './fixtures/market-activity-onyc.json';
import tslaxFixture from './fixtures/market-activity-tslax.json';
import { USDC, addr, liveCore, resetDb, rwaAsset, staticSource, testContext } from './helpers';

interface Fixture {
  response1h: MarketActivityResponse;
  response24h: MarketActivityResponse;
  pools: ActivityPool[];
}
/** Real CoinGecko pool snapshots (5 Dec 2026) and the responses computed from them. */
const FIXTURES: Record<string, Fixture> = { ONYC: onycFixture as unknown as Fixture, NVDAx: nvdaxFixture as unknown as Fixture, TSLAx: tslaxFixture as unknown as Fixture };

const ASSET = addr('ma-asset');
const OTHER = addr('ma-other');
const KEY = 'CG-test-key-never-logged';
/** Midday UTC: nothing in a test crosses a UTC day unless it means to. */
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);

type Windows = Partial<Record<Timeframe, number | null>>;
const windows = (w: Windows = {}): Record<Timeframe, number | null> => Object.fromEntries(TIMEFRAMES.map((tf) => [tf, w[tf] ?? null])) as Record<Timeframe, number | null>;

function ap(label: string, dexId: string, o: { base?: string; quote?: string; v?: Windows; buys?: Windows; sells?: Windows; buyUsd?: Windows; sellUsd?: Windows; reserve?: number | null; at?: number } = {}): ActivityPool {
  return {
    address: addr(`ma-pool-${label}`),
    dexId,
    name: label,
    baseMint: o.base ?? ASSET,
    quoteMint: o.quote ?? USDC,
    volume: windows(o.v),
    buys: windows(o.buys),
    sells: windows(o.sells),
    buyUsd: windows(o.buyUsd),
    sellUsd: windows(o.sellUsd),
    reserveUsd: o.reserve ?? null,
    at: o.at ?? T0,
  };
}

// ---- Calculations ---------------------------------------------------------------------

describe('market activity calculations', () => {
  it('counts each pool once and keeps its newest snapshot', () => {
    const pools = [ap('p1', 'orca', { v: { '1h': 100, '24h': 1_000 }, at: 1 }), ap('p1', 'orca', { v: { '1h': 300, '24h': 1_200 }, at: 2 }), ap('p2', 'meteora', { v: { '1h': 100, '24h': 800 }, at: 1 })];
    expect(dedupePools(pools).map((p) => [p.name, p.at])).toEqual([['p1', 2], ['p2', 1]]);
    const a = computeMarketActivity(pools, ASSET, '1h');
    expect(a).toMatchObject({ pools: 2, tradedPools: 2, tradedPools24h: 2, missingWindow: 0, asOf: { oldest: 1, newest: 2 } });
    expect(a.totals.volume).toBe(400);
    expect(a.dexes.map((d) => [d.dexId, d.pools, d.volume, d.share])).toEqual([['orca', 1, 300, 0.75], ['meteora', 1, 100, 0.25]]);
    // The same pool listed twice changes nothing in the share movement either.
    expect(shareMovement(pools)).toEqual(shareMovement(dedupePools(pools)));
  });

  it('reads buys and sells from the asset’s side: swapped where the asset is the quote token', () => {
    const quoted = ap('q', 'raydium-clmm', { base: OTHER, quote: ASSET, v: { '1h': 120, '24h': 500 }, buys: { '1h': 10 }, sells: { '1h': 2 }, buyUsd: { '1h': 100 }, sellUsd: { '1h': 20 } });
    expect(orientedTrades(quoted, OTHER, '1h')).toEqual({ buys: 10, sells: 2, buyUsd: 100, sellUsd: 20 });
    expect(orientedTrades(quoted, ASSET, '1h')).toEqual({ buys: 2, sells: 10, buyUsd: 20, sellUsd: 100 });
    expect(orientedTrades(quoted, addr('ma-third'), '1h')).toBeNull();
    // A window the source did not report counts as nothing here (it stays null in the pool).
    expect(orientedTrades(quoted, ASSET, '5m')).toEqual({ buys: 0, sells: 0, buyUsd: 0, sellUsd: 0 });

    const based = ap('b', 'orca', { v: { '1h': 80, '24h': 400 }, buys: { '1h': 4 }, sells: { '1h': 1 }, buyUsd: { '1h': 60 }, sellUsd: { '1h': 20 } });
    // A pool the asset is no side of is not the asset's activity.
    const stranger = ap('x', 'orca', { base: OTHER, quote: USDC, v: { '1h': 999, '24h': 999 }, buys: { '1h': 50 }, sells: { '1h': 50 } });
    const a = computeMarketActivity([quoted, based, stranger], ASSET, '1h');
    expect(a.pools).toBe(2);
    expect(a.totals).toMatchObject({ volume: 200, buys: 6, sells: 11, buyUsd: 80, sellUsd: 120 });
    expect(a.dexes.find((d) => d.dexId === 'raydium-clmm')).toMatchObject({ buys: 2, sells: 10, buyUsd: 20, sellUsd: 100 });
  });

  it('says whether the selected window is current, partly late or stale: a figure fetched longer ago than its window is never passed off as current', () => {
    const now = T0;
    const clock = { now, maxAgeMs: 40 * 60_000 };
    const min = 60_000;
    // A busy DLMM pool read 2 minutes ago, a quiet Orca pool read 12 minutes ago that showed a trade then, another quiet one that showed none.
    const busy = ap('f-busy', 'meteora', { v: { '5m': 900, '15m': 2_000, '30m': 3_000, '1h': 5_000, '24h': 50_000 }, at: now - 2 * min });
    const lateOne = ap('f-late', 'orca', { v: { '5m': 100, '15m': 100, '30m': 100, '1h': 100, '24h': 900 }, at: now - 12 * min });
    const idle = ap('f-idle', 'raydium', { v: { '5m': 0, '15m': 0, '30m': 0, '1h': 0, '24h': 400 }, at: now - 18 * min });

    // Without the time nothing is added (stored responses and other callers are unchanged).
    expect(computeMarketActivity([busy, lateOne, idle], ASSET, '5m').freshness).toBeUndefined();

    // 5M: the Orca figure describes five minutes that ended seven minutes ago. Counted, and said: 10 % of the volume.
    const m5 = computeMarketActivity([busy, lateOne, idle], ASSET, '5m', clock);
    expect(m5.totals.volume).toBe(1_000);
    expect(m5.freshness).toEqual({ state: 'partial', limitMs: 5 * min, lateVolume: 100, lateShare: 0.1, latePools: 1 });
    expect(m5.dexes.map((d) => [d.dexId, d.lateVolume ?? 0])).toEqual([['meteora', 0], ['orca', 100], ['raydium', 0]]);
    // A quiet pool that showed no trade is not "late volume": it adds no warning (its zero is what the signals watch).
    expect(computeMarketActivity([busy, idle], ASSET, '5m', clock).freshness).toMatchObject({ state: 'fresh', lateVolume: 0, latePools: 0 });
    // The same figures in the windows that are long enough for them are current.
    expect(computeMarketActivity([busy, lateOne, idle], ASSET, '15m', clock).freshness).toMatchObject({ state: 'fresh', limitMs: 15 * min, lateVolume: 0 });
    expect(computeMarketActivity([busy, lateOne, idle], ASSET, '1h', clock).freshness).toMatchObject({ state: 'fresh', limitMs: 40 * min });
    // Under the asset list's threshold (1 % of the window, and a dollar) it is not worth a mark.
    const dust = ap('f-dust', 'orca', { v: { '5m': 5, '24h': 900 }, at: now - 12 * min });
    expect(computeMarketActivity([busy, dust], ASSET, '5m', clock).freshness).toMatchObject({ state: 'fresh', lateVolume: 5 });
    // Half or more of the window from late figures: stale, not partly late.
    const bigLate = ap('f-biglate', 'orca', { v: { '5m': 2_000, '24h': 9_000 }, at: now - 6 * min });
    expect(computeMarketActivity([busy, bigLate], ASSET, '5m', clock).freshness).toMatchObject({ state: 'stale', latePools: 1 });
    // A pool figure older than any refresh schedule: stale in every window, whatever it shows.
    const overdue = ap('f-overdue', 'orca', { v: { '5m': 0, '1h': 0, '24h': 100 }, at: now - 41 * min });
    for (const tf of ['5m', '1h', '24h'] as const) expect(computeMarketActivity([busy, overdue], ASSET, tf, clock).freshness?.state).toBe('stale');
    // DLMM breakdown: a late DLMM figure is marked on the pool-type rows it enters.
    const lateDlmm = ap('f-late-dlmm', 'meteora', { v: { '5m': 300, '24h': 5_000 }, at: now - 9 * min });
    const withDlmm = computeMarketActivity([busy, lateDlmm], ASSET, '5m', clock);
    expect([withDlmm.meteora.dlmm.lateVolume, withDlmm.meteora.dlmmCombined.lateVolume, withDlmm.meteora.dammV2.lateVolume]).toEqual([300, 300, undefined]);
    expect(withDlmm.freshness).toMatchObject({ state: 'partial', lateVolume: 300, lateShare: 0.25 });
    // No pools at all: nothing to call fresh.
    expect(computeMarketActivity([], ASSET, '5m', clock).freshness).toBeNull();

    // The API: `stale` only for stale; partly late travels in `activity.freshness`.
    const held = (pools: ActivityPool[]) => ({ enabled: true, known: true, now, snapshot: { status: 'ready' as const, pools, discoveredAt: now - min, discoveredPools: pools.length, truncated: false, tokenVolume24h: null } });
    expect(marketActivityResponse({ mint: ASSET, symbol: 'A' }, '5m', held([busy, lateOne, idle]))).toMatchObject({ status: 'ok', stale: false, activity: { freshness: { state: 'partial' } } });
    expect(marketActivityResponse({ mint: ASSET, symbol: 'A' }, '5m', held([busy, bigLate]))).toMatchObject({ status: 'ok', stale: true });
    expect(marketActivityResponse({ mint: ASSET, symbol: 'A' }, '15m', held([busy, lateOne, idle]))).toMatchObject({ stale: false, activity: { freshness: { state: 'fresh' } } });
  });

  it('keeps an unreported window unknown and gives no share when nothing traded', () => {
    const a = ap('a', 'orca', { v: { '15m': null, '1h': 10, '24h': 100 } });
    const b = ap('b', 'meteora', { v: { '5m': 0, '15m': 5, '1h': 20, '24h': 200 } });
    const m15 = computeMarketActivity([a, b], ASSET, '15m');
    expect(m15).toMatchObject({ missingWindow: 1, tradedPools: 1, tradedPools24h: 2 });
    expect(m15.totals.volume).toBe(5);
    // Orca traded in the last 24 hours, so it is listed, with nothing in this window.
    expect(m15.dexes.map((d) => [d.dexId, d.volume, d.share])).toEqual([['meteora', 5, 1], ['orca', 0, 0]]);

    const m5 = computeMarketActivity([a, b], ASSET, '5m');
    expect(m5.totals.volume).toBe(0);
    expect(m5.dexes.map((d) => d.share)).toEqual([null, null]);
    expect(Object.values(m5.meteora).map((k) => k.share)).toEqual([null, null, null, null]);

    expect(coveredVolumes([a, b], ASSET)).toEqual({ '5m': 0, '15m': 5, '30m': null, '1h': 30, '6h': null, '24h': 300 });
    expect(coveredVolumes([], ASSET)['24h']).toBeNull();
    expect(computeMarketActivity([], ASSET, '1h')).toMatchObject({ pools: 0, dexes: [], asOf: null, movement: { status: 'no_trades', pools: 0, excluded: 0 } });
  });

  it('takes liquidity only from pools that traded in the last 24 hours', () => {
    // An untraded pool's reserve is valued from stale prices (seen live: $88.5M on a pool with no trades).
    const dormant = ap('dormant', 'stonkfun', { v: { '1h': 0, '24h': 0 }, reserve: 88_500_000 });
    const live = ap('live', 'meteora', { v: { '1h': 50, '24h': 500 }, reserve: 10_000 });
    const a = computeMarketActivity([dormant, live], ASSET, '1h');
    expect(a).toMatchObject({ pools: 2, tradedPools24h: 1 });
    expect(a.totals.liquidityUsd).toBe(10_000);
    expect(a.dexes.map((d) => [d.dexId, d.liquidityUsd, d.liquidityShare])).toEqual([['meteora', 10_000, 1]]);
  });

  it('breaks Meteora down by pool type; combined DLMM is DLMM plus DLMM Pro only', () => {
    const pools = [
      ap('dlmm', 'meteora', { v: { '1h': 300, '24h': 3_000 }, reserve: 30 }),
      ap('pro', 'meteora-dlmm-pro', { v: { '1h': 100, '24h': 1_000 }, reserve: 10 }),
      ap('damm2', 'meteora-damm-v2', { v: { '1h': 50, '24h': 500 }, reserve: 5 }),
      ap('damm1', 'meteora-damm', { v: { '1h': 25, '24h': 250 }, reserve: 2 }),
      ap('orca', 'orca', { v: { '1h': 525, '24h': 5_250 }, reserve: 53 }),
    ];
    const a = computeMarketActivity(pools, ASSET, '1h');
    expect(a.totals.volume).toBe(1_000);
    expect(a.meteora.dlmm).toEqual({ pools: 1, volume: 300, share: 0.3, liquidityUsd: 30 });
    expect(a.meteora.dlmmPro).toEqual({ pools: 1, volume: 100, share: 0.1, liquidityUsd: 10 });
    expect(a.meteora.dammV2).toEqual({ pools: 1, volume: 50, share: 0.05, liquidityUsd: 5 });
    expect(a.meteora.dlmmCombined).toEqual({ pools: 2, volume: 400, share: 0.4, liquidityUsd: 40 });
    expect(a.dexes.find((d) => d.dexId === 'meteora-damm')).toMatchObject({ meteora: true, label: 'Meteora DAMM v1', volume: 25 });
    expect([isDlmm('meteora'), isDlmm('meteora-dlmm-pro'), isDlmm('meteora-damm-v2'), isDlmm('orca')]).toEqual([true, true, false, false]);
    expect([isMeteora('meteora'), isMeteora('meteora-damm-v2'), isMeteora('meteora-dbc'), isMeteora('raydium'), isMeteora('meteorax')]).toEqual([true, true, true, false, false]);
  });

  it('names DEXes: known labels, and a readable fallback for an id it has never seen', () => {
    expect([dexLabel('meteora'), dexLabel('meteora-dlmm-pro'), dexLabel('raydium-clmm'), dexLabel('pump-fun')]).toEqual(['Meteora DLMM', 'Meteora DLMM Pro', 'Raydium CLMM', 'Pump.fun']);
    expect([dexLabel('some-new-dex'), dexLabel('ab-swap')]).toEqual(['Some New Dex', 'AB Swap']);
  });
});

describe('DLMM share movement (last hour against the preceding 23 hours)', () => {
  const dlmm = (h1: number | null, h24: number | null, label = 'dlmm') => ap(label, 'meteora', { v: { '1h': h1, '24h': h24 } });
  const rest = (h1: number | null, h24: number | null, label = 'rest') => ap(label, 'orca', { v: { '1h': h1, '24h': h24 } });

  it('measures the share in both periods from the same pools, the prior period being 24h minus 1h', () => {
    const m = shareMovement([dlmm(1_000, 5_600), rest(1_000, 42_400)]);
    expect(m.lastHour).toEqual({ dlmmUsd: 1_000, totalUsd: 2_000, share: 0.5 });
    expect(m.prior23h).toMatchObject({ dlmmUsd: 4_600, totalUsd: 46_000, share: 0.1, dlmmHourlyUsd: 200, totalHourlyUsd: 2_000 });
    expect(m.changePp).toBeCloseTo(40, 9);
    expect(m).toMatchObject({ status: 'towards', dlmmVolumeRatio: 5, dlmmVolumeTrend: 'above', pools: 2, excluded: 0 });
  });

  it('states the dollar volume separately: a rising share with falling DLMM volume is not called rising volume', () => {
    const m = shareMovement([dlmm(600, 46_600), rest(400, 184_400)]);
    expect(m.lastHour.share).toBeCloseTo(0.6, 12);
    expect(m.prior23h.share).toBeCloseTo(0.2, 12);
    expect(m.status).toBe('towards');
    // DLMM traded $600 in the hour against a $2,000 hourly average: the share rose only because everything else fell more.
    expect(m.prior23h.dlmmHourlyUsd).toBe(2_000);
    expect(m.dlmmVolumeRatio).toBeCloseTo(0.3, 12);
    expect(m.dlmmVolumeTrend).toBe('below');
  });

  it('reads away, stable and in-line from the thresholds', () => {
    const away = shareMovement([dlmm(200, 23_200), rest(1_800, 24_800)]);
    expect(away.lastHour.share).toBeCloseTo(0.1, 12);
    expect(away.prior23h.share).toBeCloseTo(0.5, 12);
    expect(away).toMatchObject({ status: 'away', dlmmVolumeTrend: 'below' });

    const stable = shareMovement([dlmm(210, 4_810), rest(1_790, 43_190)]);
    expect(stable.changePp).toBeCloseTo(0.5, 9);
    expect(stable).toMatchObject({ status: 'stable', dlmmVolumeTrend: 'in_line' });
    expect(stable.dlmmVolumeRatio).toBeCloseTo(1.05, 12);

    // A shift needs 5 percentage points: just over counts, just under does not.
    expect(shareMovement([dlmm(302, 4_902), rest(1_698, 43_098)]).status).toBe('towards'); // 15.1 % against 10 %
    expect(shareMovement([dlmm(298, 4_898), rest(1_702, 43_102)]).status).toBe('stable'); // 14.9 % against 10 %
    expect(MOVEMENT).toMatchObject({ shiftPp: 5, minHourlyUsd: 1_000, volumeBand: 0.1 });
  });

  it('does not read a share from too little volume, and says when nothing traded', () => {
    // $999 in the last hour: a single trade could move the share.
    expect(shareMovement([dlmm(900, 5_500), rest(99, 41_499)])).toMatchObject({ status: 'thin' });
    // Under $1,000 an hour over the preceding 23.
    expect(shareMovement([dlmm(1_000, 3_000), rest(1_000, 21_000)])).toMatchObject({ status: 'thin' });
    // The last hour traded, the preceding 23 did not: no prior share, so no change either.
    const fresh = shareMovement([dlmm(5_000, 5_000), rest(5_000, 5_000)]);
    expect(fresh).toMatchObject({ status: 'thin', changePp: null, dlmmVolumeRatio: null, dlmmVolumeTrend: null });
    expect(fresh.prior23h.share).toBeNull();

    const quiet = shareMovement([dlmm(0, 46_000), rest(0, 184_000)]);
    expect(quiet).toMatchObject({ status: 'no_trades', changePp: null, pools: 2 });
    expect(quiet.lastHour).toEqual({ dlmmUsd: 0, totalUsd: 0, share: null });
    expect(quiet.prior23h.share).toBeCloseTo(0.2, 12);
  });

  it('leaves a pool with a missing or contradictory window out of BOTH periods', () => {
    const good = [dlmm(1_000, 5_600), rest(1_000, 42_400)];
    const base = shareMovement(good);
    const m = shareMovement([
      ...good,
      ap('h1-above-h24', 'meteora', { v: { '1h': 500, '24h': 100 } }),
      ap('no-h24', 'orca', { v: { '1h': 500 } }),
      ap('no-h1', 'orca', { v: { '24h': 90_000 } }),
      ap('nothing', 'orca'),
    ]);
    expect(m).toMatchObject({ pools: 2, excluded: 3 });
    expect({ ...m, excluded: 0 }).toEqual(base);
    // Rolling windows are refreshed moments apart: a hair above the containing window is tolerated, and the prior period is never negative.
    const hair = shareMovement([ap('hair', 'meteora', { v: { '1h': 100.05, '24h': 100 } })]);
    expect(hair).toMatchObject({ pools: 1, excluded: 0 });
    expect(hair.prior23h.dlmmUsd).toBe(0);
  });

  it('has no dollar comparison when DLMM did not trade in the preceding 23 hours', () => {
    const m = shareMovement([dlmm(1_000, 1_000), rest(1_000, 47_000)]);
    expect(m.prior23h).toMatchObject({ dlmmUsd: 0, share: 0, dlmmHourlyUsd: 0 });
    expect(m).toMatchObject({ status: 'towards', dlmmVolumeRatio: null, dlmmVolumeTrend: null });
    expect(m.changePp).toBeCloseTo(50, 9);
  });
});

describe('market activity on real CoinGecko pool snapshots', () => {
  it('reproduces the captured responses exactly', () => {
    for (const [symbol, f] of Object.entries(FIXTURES)) {
      expect(computeMarketActivity(f.pools, f.response1h.mint, '1h'), symbol).toEqual(f.response1h.activity);
      expect(computeMarketActivity(f.pools, f.response24h.mint, '24h'), symbol).toEqual(f.response24h.activity);
    }
    // Three different readings: stable share with DLMM volume above its average; towards with volume below; away.
    expect(FIXTURES['ONYC']!.response1h.activity!.movement).toMatchObject({ status: 'stable', dlmmVolumeTrend: 'above' });
    expect(FIXTURES['NVDAx']!.response1h.activity!.movement).toMatchObject({ status: 'towards', dlmmVolumeTrend: 'below' });
    expect(FIXTURES['TSLAx']!.response1h.activity!.movement).toMatchObject({ status: 'away', dlmmVolumeTrend: 'below' });
  });

  it('adds up in every timeframe: no pool twice, shares sum to one, buys plus sells equal volume', () => {
    for (const [symbol, f] of Object.entries(FIXTURES)) {
      const mint = f.response1h.mint;
      expect(new Set(f.pools.map((p) => p.address)).size, symbol).toBe(f.pools.length);
      // The asset is the quote token in many of its pools (other tokens are launched against it).
      expect(f.pools.some((p) => p.quoteMint === mint) && f.pools.some((p) => p.baseMint === mint), symbol).toBe(true);
      for (const tf of TIMEFRAMES) {
        const a = computeMarketActivity(f.pools, mint, tf);
        const label = `${symbol} ${tf}`;
        const sum = (pick: (d: (typeof a.dexes)[number]) => number) => a.dexes.reduce((s, d) => s + pick(d), 0);
        expect(sum((d) => d.volume), label).toBeCloseTo(a.totals.volume, 4);
        expect(sum((d) => d.liquidityUsd), label).toBeCloseTo(a.totals.liquidityUsd, 4);
        expect(sum((d) => d.buys), label).toBe(a.totals.buys);
        expect(sum((d) => d.sells), label).toBe(a.totals.sells);
        expect(sum((d) => d.pools), label).toBeLessThanOrEqual(a.pools);
        if (a.totals.volume > 0) {
          expect(sum((d) => d.share ?? 0), label).toBeCloseTo(1, 9);
          // CoinGecko's buy and sell USD volume add up to the pool's volume, whichever side the asset is on.
          expect(Math.abs(a.totals.buyUsd + a.totals.sellUsd - a.totals.volume), label).toBeLessThanOrEqual(a.totals.volume * 1e-6 + 0.01);
        }
        expect(a.meteora.dlmmCombined.volume, label).toBeCloseTo(a.meteora.dlmm.volume + a.meteora.dlmmPro.volume, 6);
        expect(a.meteora.dlmmCombined.pools, label).toBe(a.meteora.dlmm.pools + a.meteora.dlmmPro.pools);
        // The movement never depends on the selected timeframe.
        expect(a.movement, label).toEqual(f.response1h.activity!.movement);
      }
      // No window contradicts the window that contains it.
      const order: Timeframe[] = ['5m', '15m', '30m', '1h', '6h', '24h'];
      for (const p of f.pools) for (let i = 1; i < order.length; i++) {
        const [small, large] = [p.volume[order[i - 1]!], p.volume[order[i]!]];
        if (small !== null && large !== null) expect(small, `${symbol} ${p.address} ${order[i]}`).toBeLessThanOrEqual(large * MOVEMENT.nestedRatio + MOVEMENT.nestedUsd);
      }
    }
  });
});

// ---- Call budget ---------------------------------------------------------------------

describe('CoinGecko call budget', () => {
  const LANES = Object.keys(LANE_CEILING) as CallLane[];
  /** Unpaced unless a test is about the pace: the whole cap from the first minute, as at the end of a UTC day. */
  function make(dailyCap: number, at = T0, paceLead = 1) {
    const clock = { t: at };
    const budget = new CallBudget({ dailyCap, now: () => clock.t, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined, paceLead });
    const spend = (n: number, lane: CallLane = 'price') => {
      for (let i = 0; i < n; i++) budget.succeeded(lane, 'x');
    };
    const open = () => LANES.filter((l) => budget.allows(l)).sort();
    /** Spend every lane's own reserve of a cap (LANE_RESERVE), so that only the ceilings decide afterwards. */
    const reserves = (cap: number) => {
      // The watch lane's reserve is its whole share (LANE_SHARE_MAX): once spent, that lane stands at its own cap.
      for (const [lane, share] of Object.entries(LANE_RESERVE)) spend(Math.round(cap * share), lane as CallLane);
    };
    return { clock, budget, spend, open, reserves };
  }

  it('reads COINGECKO_DAILY_CALLS within hard bounds', () => {
    expect([dailyCallCap(undefined), dailyCallCap(''), dailyCallCap('abc'), dailyCallCap('0'), dailyCallCap('-5')]).toEqual(Array(5).fill(DEFAULT_DAILY_CALLS));
    expect([dailyCallCap('100'), dailyCallCap('2000.4'), dailyCallCap(' 12000 '), dailyCallCap('9999999')]).toEqual([DAILY_CALLS_RANGE.min, 2_000, 12_000, DAILY_CALLS_RANGE.max]);
    // The default alone would overspend a full month of the plan's 500,000 credits: the plan cap (below) is what
    // keeps the month whole.
    expect(DEFAULT_DAILY_CALLS).toBe(18_000);
  });

  it('lowers the day’s cap to what the plan’s remaining credits allow until the month ends, and lifts it again', () => {
    const noon5Dec = Date.UTC(2026, 11, 5, 12);
    expect([daysLeftInMonth(noon5Dec), daysLeftInMonth(Date.UTC(2026, 11, 31, 23, 59)), daysLeftInMonth(Date.UTC(2027, 1, 1))]).toEqual([27, 1, 28]);
    const { budget, spend, open, reserves } = make(18_000, noon5Dec);
    expect(budget.stats()).toMatchObject({ dailyCap: 18_000, effectiveCap: 18_000, plan: null });

    // Plenty left: 487,000 spendable over 27 days is more than the configured cap, which stays in force.
    budget.notePlanRemaining(492_000);
    expect(budget.stats()).toMatchObject({ effectiveCap: 18_000, plan: { remaining: 492_000, daysLeft: 27, dailyCap: Math.floor((492_000 - PLAN_RESERVE_CALLS) / 27) } });

    // Something else spent from the key: 140,000 left, 135,000 spendable, 5,000 a day until the month ends.
    budget.notePlanRemaining(140_000);
    expect(budget.stats()).toMatchObject({ dailyCap: 18_000, effectiveCap: 5_000, remainingToday: 5_000, plan: { dailyCap: 5_000 } });
    reserves(5_000);
    spend(4_249 - 1_750);
    // Opened panels have had their whole share of the cap in force (15 %): that lane waits, the others go on.
    expect(open()).toEqual(LANES.filter((l) => l !== 'watch').sort());
    spend(1); // 85 % of the cap in force
    expect(budget.blocked('discovery')).toBe('daily_cap');
    expect(budget.allows('pools_hot')).toBe(true);
    spend(750);
    // Prices stop at the plan's cap. Reading the plan's counters stays possible: it is what can lift the cap.
    expect(open()).toEqual(['usage']);
    expect(budget.stats()).toMatchObject({ used: 5_000, remainingToday: 0 });

    // A later reading counts what this day already spent as part of the day's share, not on top of it.
    budget.notePlanRemaining(135_000);
    expect(budget.stats().plan).toMatchObject({ dailyCap: Math.floor((135_000 + 5_000 - PLAN_RESERVE_CALLS) / 27) });
    expect(budget.allows('price')).toBe(false);

    // The credits were topped up, or the counters are unknown: the configured cap is back.
    budget.notePlanRemaining(480_000);
    expect(budget.stats().effectiveCap).toBe(Math.floor((480_000 + 5_000 - PLAN_RESERVE_CALLS) / 27));
    expect(budget.allows('price')).toBe(true);
    budget.notePlanRemaining(null);
    expect(budget.stats()).toMatchObject({ effectiveCap: 18_000, plan: null });
  });

  it('never plans to spend the reserve: with nothing spendable left the cap is zero', () => {
    const { budget } = make(18_000, Date.UTC(2026, 11, 31, 9));
    budget.notePlanRemaining(PLAN_RESERVE_CALLS + 1_200);
    expect(budget.stats()).toMatchObject({ effectiveCap: 1_200, plan: { daysLeft: 1 } });
    budget.notePlanRemaining(PLAN_RESERVE_CALLS - 1);
    expect(budget.stats().effectiveCap).toBe(0);
    expect(budget.allows('price')).toBe(false);
    expect(budget.allows('usage')).toBe(true);
  });

  it('sheds the least valuable work first as the day’s spend nears the cap', () => {
    const { budget, spend, open, reserves } = make(1_000);
    // Every lane has had its own reserve (35 % of the cap together): from here only the ceilings decide.
    reserves(1_000);
    spend(849 - 350);
    expect(open()).toEqual(LANES.filter((l) => l !== 'watch').sort());
    spend(1);
    expect(open()).toEqual(['crosscheck', 'pools_hot', 'price', 'usage']);
    expect(budget.blocked('discovery')).toBe('daily_cap');
    spend(50);
    expect(open()).toEqual(['pools_hot', 'price', 'usage']);
    spend(50);
    expect(open()).toEqual(['price', 'usage']);
    spend(49);
    expect(open()).toEqual(['price', 'usage']);
    spend(1);
    expect(open()).toEqual([]);
    expect(budget.stats()).toMatchObject({ used: 1_000, dailyCap: 1_000, remainingToday: 0, byLane: { price: 650, discovery: 80, pools_warm: 80, watch: 150, crosscheck: 40 } });
  });

  it('caps reader-driven work on its own, and refuses without counting a call', async () => {
    const { budget, spend } = make(1_000);
    spend(150, 'watch');
    expect(budget.blocked('watch')).toBe('lane_cap');
    expect(budget.allows('pools_hot')).toBe(true);
    await expect(budget.acquire('watch')).rejects.toMatchObject({ name: 'CallBudgetError', lane: 'watch', reason: 'lane_cap' });
    await expect(budget.acquire('watch')).rejects.toBeInstanceOf(CallBudgetError);
    expect(budget.stats()).toMatchObject({ used: 150, refused: { watch: 2 } });
    await budget.acquire('price');
    expect(budget.stats().used).toBe(150); // acquiring is not spending: only an answered call is counted
  });

  it('counts per UTC day', () => {
    const { clock, budget, spend } = make(1_000, Date.UTC(2026, 11, 5, 23, 59, 59));
    spend(1_000);
    expect(budget.allows('price')).toBe(false);
    expect(budget.takeDirty()).toBe(true);
    expect(budget.takeDirty()).toBe(false);
    clock.t += 2_000;
    expect(budget.allows('price')).toBe(true);
    expect(budget.stats()).toMatchObject({ day: '2026-12-06', used: 0, byLane: {}, remainingToday: 1_000 });
    expect(budget.takeDirty()).toBe(true);
  });

  it('keeps the day’s spend across a restart: restoring can neither reset the cap nor refill it', () => {
    const first = make(1_000);
    first.spend(700);
    first.budget.succeeded('discovery', 'token_pools');
    const stored = first.budget.snapshot();
    expect(stored).toEqual({ day: '2026-12-05', used: 701, byLane: { price: 700, discovery: 1 }, byEndpoint: { x: 700, token_pools: 1 } });

    const restarted = make(1_000);
    restarted.budget.restore(stored);
    expect(restarted.budget.stats()).toMatchObject({ used: 701, remainingToday: 299 });
    // An older or smaller record, another day's, or garbage never lowers what is already counted.
    restarted.budget.restore({ ...stored, used: 10 });
    restarted.budget.restore({ ...stored, day: '2026-12-04', used: 5_000 });
    restarted.budget.restore(null);
    restarted.budget.restore({ day: '2026-12-05', used: Number.NaN, byLane: {}, byEndpoint: {} });
    expect(restarted.budget.stats().used).toBe(701);
  });

  it('stops everything after a 429 until the reset time', async () => {
    const { clock, budget } = make(1_000);
    budget.rateLimited(60_000);
    expect(LANES.map((l) => budget.blocked(l))).toEqual(LANES.map(() => 'paused'));
    expect(budget.pausedUntil()).toBe(T0 + 60_000);
    await expect(budget.acquire('price')).rejects.toMatchObject({ reason: 'paused' });
    clock.t += 59_000;
    expect(budget.allows('price')).toBe(false);
    clock.t += 1_000;
    expect(budget.allows('price')).toBe(true);
    expect(budget.pausedUntil()).toBeNull();
  });
});

describe('CoinGecko call budget: the pace through the UTC day', () => {
  const DAY = 86_400_000;
  const midnight = Date.UTC(2026, 11, 9);
  function make(dailyCap: number, at: number) {
    const clock = { t: at };
    const budget = new CallBudget({ dailyCap, now: () => clock.t, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined });
    const spend = (n: number, lane: CallLane = 'price') => {
      for (let i = 0; i < n; i++) budget.succeeded(lane, 'x');
    };
    return { clock, budget, spend };
  }

  it('releases a tenth of the cap at 00:00 UTC and the rest evenly until 24:00', () => {
    const { clock, budget, spend } = make(10_000, midnight);
    expect(PACE_LEAD).toBe(0.1);
    expect(budget.stats().pace).toMatchObject({ share: 0.1, spendable: 1_000, load: 0 });
    spend(999);
    expect(budget.allows('price')).toBe(true);
    spend(1);
    // The day's cap is far away; what is released so far is spent: "not yet", not "nothing more today".
    expect(budget.blocked('price')).toBe('pace');
    expect(budget.stats()).toMatchObject({ remainingToday: 9_000, pace: { load: 1 } });
    clock.t = midnight + DAY / 2;
    expect(budget.stats().pace).toMatchObject({ share: 0.55, spendable: 5_500 });
    expect(budget.allows('price')).toBe(true);
    clock.t = midnight + DAY - 1;
    expect(budget.stats().pace.spendable).toBe(9_999);
  });

  it('cannot run dry before the day ends: a day that wants twice the cap is served at an even rate to the last hour', () => {
    const { clock, budget, spend } = make(2_400, midnight);
    const perHour: number[] = [];
    for (let h = 0; h < 24; h++) {
      let served = 0;
      // 200 calls an hour are wanted (4,800 a day against a cap of 2,400), spread over the hour.
      for (let i = 0; i < 200; i++) {
        clock.t = midnight + h * 3_600_000 + i * 18_000;
        if (budget.allows('price')) {
          spend(1);
          served++;
        }
      }
      perHour.push(served);
    }
    expect(budget.stats().used).toBeLessThanOrEqual(2_400);
    expect(budget.stats().used).toBeGreaterThan(2_300);
    // The first hour has the lead; every later hour, the last included, gets the same share (90 an hour).
    expect(perHour[0]).toBeGreaterThan(200 * 0.9);
    expect(Math.min(...perHour.slice(3))).toBeGreaterThanOrEqual(89);
    expect(perHour[23]).toBeGreaterThanOrEqual(89);
  });

  it('keeps a reserve for discovery, opened panels, quiet pools and cross-checks that busy pools cannot take', () => {
    const { clock, budget, spend } = make(10_000, midnight + DAY / 2); // 5,500 released
    // Busy pools and prices have taken the spend to 95 % of what is released: without a reserve nothing below would run.
    spend(3_000, 'price');
    spend(2_225, 'pools_hot');
    expect(budget.blocked('pools_hot')).toBe('pace');
    expect((['discovery', 'pools_warm', 'watch', 'crosscheck'] as CallLane[]).map((l) => budget.blocked(l))).toEqual([null, null, null, null]);
    // Reserved work stops at 98 % of what is released: the rest is the prices'.
    spend(Math.ceil(5_500 * RESERVE_CEILING) - 5_225, 'discovery');
    expect((['discovery', 'pools_warm', 'watch', 'crosscheck'] as CallLane[]).map((l) => budget.blocked(l))).toEqual(['pace', 'pace', 'pace', 'pace']);
    expect(budget.allows('price')).toBe(true);
    // A lane that has had its reserve is held to its ceiling again.
    clock.t = midnight + DAY - 1;
    spend(Math.round(10_000 * LANE_RESERVE.discovery!), 'discovery');
    spend(8_500 - budget.stats().used, 'price');
    expect(budget.blocked('discovery')).toBe('daily_cap');
    expect(budget.blocked('pools_warm')).toBeNull();
  });

  it('releases the cap by the market’s sessions when given their weights: more per hour while the US market is open, never nothing', () => {
    // Thursday 10 December 2026 (New York is UTC−5): overnight to 09:00 UTC, pre-market to 14:30, open to 21:00, after-hours to 01:00.
    const thursday = Date.UTC(2026, 11, 10);
    const at = (h: number, m = 0) => thursday + h * 3_600_000 + m * 60_000;
    expect([at(3), at(9, 30), at(14, 0), at(14, 30), at(20, 59), at(21, 0), at(23)].map(clockSession)).toEqual(['overnight', 'pre_market', 'pre_market', 'core', 'core', 'after_hours', 'after_hours']);
    // Saturday: closed all day; Sunday evening New York (Monday 01:00 UTC): overnight before Monday's session.
    expect([Date.UTC(2026, 11, 12, 15), Date.UTC(2026, 11, 13, 15), Date.UTC(2026, 11, 14, 1, 30), Date.UTC(2026, 11, 12, 2)].map(clockSession)).toEqual(['closed', 'closed', 'overnight', 'closed']);

    const clock = { t: thursday };
    const budget = new CallBudget({ dailyCap: 10_000, now: () => clock.t, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined, paceWeight: marketWeight(() => null) });
    const share = (h: number, m = 0) => {
      clock.t = at(h, m);
      return budget.stats().pace.share;
    };
    expect(share(0)).toBeCloseTo(PACE_LEAD, 6);
    expect(share(23, 59)).toBeGreaterThan(0.998);
    // Per hour: the open market gets 1.6 times an overnight hour, the pre-market 1.2, after-hours 1.3.
    const perHour = (h: number) => share(h + 1) - share(h);
    expect(perHour(16) / perHour(3)).toBeCloseTo(SESSION_WEIGHT.core / SESSION_WEIGHT.overnight, 2);
    expect(perHour(11) / perHour(3)).toBeCloseTo(SESSION_WEIGHT.pre_market, 2);
    expect(perHour(22) / perHour(3)).toBeCloseTo(SESSION_WEIGHT.after_hours, 2);
    expect(Math.min(...Array.from({ length: 23 }, (_, h) => perHour(h)))).toBeGreaterThan(0.02);
    // Less is released before the open than a linear pace would have (0.1 + 0.9 × 14.5 / 24), and it is made up by the close.
    expect(share(14, 30)).toBeLessThan(0.1 + (0.9 * 14.5) / 24);
    expect(share(21)).toBeGreaterThan(0.1 + (0.9 * 21) / 24 - 0.005);
    // A UTC day the market is shut throughout (Sunday) is released evenly.
    clock.t = Date.UTC(2026, 11, 13, 12);
    expect(budget.stats().pace.share).toBeCloseTo(0.55, 6);

    // The calendar's session wins over the clock when it is known (a holiday: closed all day).
    const holiday = new CallBudget({ dailyCap: 10_000, now: () => clock.t, paceWeight: marketWeight(() => 'closed') });
    clock.t = at(18);
    expect(holiday.stats().pace.share).toBeCloseTo(0.1 + 0.9 * 0.75, 6);
    // A weight function that throws or returns nonsense cannot stall the pace: it counts as even.
    const broken = new CallBudget({ dailyCap: 10_000, now: () => clock.t, paceWeight: (ms) => (ms % 2 === 0 ? Number.NaN : -1) });
    expect(broken.stats().pace.share).toBeCloseTo(0.1 + 0.9 * 0.75, 6);
    const throwing = new CallBudget({ dailyCap: 10_000, now: () => clock.t, paceWeight: () => { throw new Error('no calendar'); } });
    expect(throwing.stats().pace.share).toBeCloseTo(0.1 + 0.9 * 0.75, 6);
  });

  it('says when a weighted pace lets a blocked lane go on, to the minute', () => {
    const thursday = Date.UTC(2026, 11, 10);
    const clock = { t: thursday + 12 * 3_600_000 };
    const budget = new CallBudget({ dailyCap: 10_000, now: () => clock.t, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined, paceWeight: marketWeight(() => null) });
    const spendable = budget.stats().pace.spendable;
    for (let i = 0; i < Math.round(spendable * 0.08); i++) budget.succeeded('discovery', 'x');
    for (let i = budget.stats().used; i < spendable * 0.93; i++) budget.succeeded('price', 'x');
    expect(budget.blocked('discovery')).toBe('pace');
    const resumes = budget.resumesAt('discovery')!;
    expect(resumes).toBeGreaterThan(clock.t);
    clock.t = resumes - 5 * 60_000;
    expect(budget.allows('discovery')).toBe(false);
    clock.t = resumes + 1_000;
    expect(budget.allows('discovery')).toBe(true);
  });

  it('says when a blocked lane can go on: after a pause, when the pace releases enough, or at the next UTC midnight', () => {
    const { clock, budget, spend } = make(10_000, midnight + DAY / 2);
    expect(budget.resumesAt('discovery')).toBeNull();
    spend(5_500 * 0.08, 'discovery');
    spend(5_000 - budget.stats().used, 'price'); // 5,000 of 5,500 released: above discovery's 85 %
    expect(budget.blocked('discovery')).toBe('pace');
    const at = budget.resumesAt('discovery')!;
    expect(at).toBeGreaterThan(clock.t);
    expect(at).toBeLessThan(midnight + DAY);
    // At that moment (nothing else spent meanwhile) the lane is open again; a second before, it is not.
    clock.t = at - 2_000;
    expect(budget.allows('discovery')).toBe(false);
    clock.t = at + 1_000;
    expect(budget.allows('discovery')).toBe(true);
    // Nothing the rest of the day releases would be enough: the next UTC midnight.
    clock.t = midnight + DAY - 60_000;
    spend(10_000 - budget.stats().used, 'price');
    expect(budget.blocked('discovery')).toBe('daily_cap');
    expect(budget.resumesAt('discovery')).toBe(midnight + DAY);
    expect(budget.resumesAt('price')).toBe(midnight + DAY);
    clock.t = midnight + DAY + 1;
    budget.rateLimited(90_000);
    expect(budget.resumesAt('price')).toBe(clock.t + 90_000);
  });
});

const HOT = ACTIVITY_TIMING.hotMs;
const WARM = ACTIVITY_TIMING.warmMs;
/** How long a due pool waits for its call to fill (see ACTIVITY_TIMING.fillWait). */
const HOT_FILL = HOT * ACTIVITY_TIMING.fillWait;
const WARM_FILL = WARM * ACTIVITY_TIMING.fillWait;

// ---- Scripted CoinGecko ----------------------------------------------------------------

interface RawSpec {
  address: string;
  dex: string;
  base: string;
  quote: string;
  h24: number;
  h1?: number;
  /** Volume in the last 5 / 15 minutes (the 30-minute figure follows the 15-minute one). */
  m5?: number;
  m15?: number;
  reserve?: number;
  buys1h?: number;
  sells1h?: number;
}

/** A pool row in CoinGecko's shape (numbers as strings, ids prefixed with the network); `breakdown` as /pools/multi adds it. */
function rawPool(s: RawSpec, breakdown: boolean): unknown {
  const h1 = s.h1 ?? 0;
  const per = (f: number) => ({ m5: String((s.m5 ?? 0) * f), m15: String((s.m15 ?? 0) * f), m30: String((s.m15 ?? 0) * f), h1: String(h1 * f), h6: String(Math.max(h1, s.h24 / 4) * f), h24: String(s.h24 * f) });
  return {
    id: `solana_${s.address}`,
    type: 'pool',
    attributes: {
      address: s.address,
      name: 'A / B',
      base_token_price_usd: '2.5',
      quote_token_price_usd: '1.0',
      reserve_in_usd: String(s.reserve ?? 1_000),
      volume_usd: per(1),
      ...(breakdown ? { buy_volume_usd: per(0.6), sell_volume_usd: per(0.4), net_buy_volume_usd: per(0.2) } : {}),
      transactions: { m5: { buys: 0, sells: 0 }, h1: { buys: s.buys1h ?? 0, sells: s.sells1h ?? 0, buyers: 1, sellers: 1 }, h24: { buys: 10, sells: 10 } },
    },
    relationships: { base_token: { data: { id: `solana_${s.base}`, type: 'token' } }, quote_token: { data: { id: `solana_${s.quote}`, type: 'token' } }, dex: { data: { id: s.dex, type: 'dex' } } },
  };
}

class FakeCoinGecko {
  readonly requests: { kind: 'token_pools' | 'pools_multi' | 'onchain_price' | 'key' | 'other'; path: string; search: string; url: string; key: string | null; ids: string[] }[] = [];
  /** mint → its pool pages, as the token-pools endpoint serves them. */
  readonly pages = new Map<string, RawSpec[][]>();
  /** address → what /pools/multi answers for it now. */
  readonly rows = new Map<string, RawSpec>();
  /** mint → CoinGecko's token-level 24h volume. */
  readonly volumes = new Map<string, number>();
  /** Answer every request with this status instead (an outage, or a 429 with Retry-After: 60). */
  allStatus: number | null = null;
  multiStatus = 200;
  /** Tokens whose pool search fails (500) while everything else answers. */
  readonly failing = new Set<string>();

  setPools(mint: string, pages: RawSpec[][]): void {
    this.pages.set(mint, pages);
    for (const p of pages.flat()) this.rows.set(p.address, p);
  }

  of(kind: FakeCoinGecko['requests'][number]['kind']) {
    return this.requests.filter((r) => r.kind === kind);
  }

  readonly fetch: FetchFn = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v3/, '');
    const key = (init?.headers as Record<string, string> | undefined)?.['x-cg-pro-api-key'] ?? null;
    const record = (kind: FakeCoinGecko['requests'][number]['kind'], ids: string[] = []) => this.requests.push({ kind, path, search: u.search, url, key, ids });
    const pools = /^\/onchain\/networks\/solana\/tokens\/([^/]+)\/pools$/.exec(path);
    const multi = /^\/onchain\/networks\/solana\/pools\/multi\/(.+)$/.exec(path);
    const price = /^\/onchain\/simple\/networks\/solana\/token_price\/(.+)$/.exec(path);
    if (pools) record('token_pools', [pools[1]!]);
    else if (multi) record('pools_multi', multi[1]!.split(','));
    else if (price) record('onchain_price', price[1]!.split(','));
    else record(path === '/key' ? 'key' : 'other');
    if (this.allStatus !== null) return new Response('{}', { status: this.allStatus, headers: this.allStatus === 429 ? { 'retry-after': '60' } : {} });
    if (pools && this.failing.has(pools[1]!)) return new Response('{}', { status: 500 });
    if (pools) {
      const pages = this.pages.get(pools[1]!);
      if (!pages) return new Response('{"errors":[{"status":"404","title":"Not Found"}]}', { status: 404 });
      return Response.json({ data: (pages[Number(u.searchParams.get('page') ?? '1') - 1] ?? []).map((s) => rawPool(s, false)) });
    }
    if (multi) {
      if (this.multiStatus !== 200) return new Response('{}', { status: this.multiStatus });
      return Response.json({ data: multi[1]!.split(',').map((a) => this.rows.get(a)).filter((s): s is RawSpec => s !== undefined).map((s) => rawPool(s, true)) });
    }
    if (price) {
      const known = price[1]!.split(',').filter((m) => this.volumes.has(m));
      const map = (f: (m: string) => string) => Object.fromEntries(known.map((m) => [m, f(m)]));
      return Response.json({ data: { id: 'x', type: 'simple_token_price', attributes: { token_prices: map(() => '1.0'), h24_volume_usd: map((m) => String(this.volumes.get(m))), h24_price_change_percentage: map(() => '0.5'), total_reserve_in_usd: map(() => '100000') } } });
    }
    if (path === '/key') return Response.json({ plan: 'Analyst', rate_limit_request_per_minute: 500, monthly_call_credit: 500_000, current_total_monthly_calls: 4_321, current_remaining_monthly_calls: 495_679 });
    return new Response('not found', { status: 404 });
  };
}

function rig(opts: { dailyCap?: number; apiKey?: string | null; log?: Logger; paceLead?: number } = {}) {
  const cg = new FakeCoinGecko();
  const clock = { t: T0 };
  const now = () => clock.t;
  const budget = new CallBudget({ dailyCap: opts.dailyCap ?? 5_000, now, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined, paceLead: opts.paceLead ?? 1 });
  const client = new CoinGeckoClient({ http: createHttpClient(opts.log ?? silentLogger, cg.fetch, async () => undefined), apiKey: opts.apiKey === undefined ? KEY : opts.apiKey, budget, now });
  const service = new MarketActivityService({ client, log: opts.log ?? silentLogger, now });
  /** Run slices at the current instant until nothing is left to do; returns the upstream requests made. */
  const settle = async (): Promise<number> => {
    const before = cg.requests.length;
    for (let i = 0; i < 40; i++) {
      const r = await service.runSlice(clock.t + 20_000);
      if (r.calls === 0 || r.stoppedBy !== null) break;
    }
    return cg.requests.length - before;
  };
  return { cg, clock, budget, client, service, settle };
}

const spec = (label: string, dex: string, h24: number, o: Partial<RawSpec> & { mint: string }): RawSpec => {
  const { mint, ...rest } = o;
  return { address: addr(`cg-pool-${label}`), dex, base: mint, quote: USDC, h24, ...rest };
};
const many = (prefix: string, n: number, dex: string, h24: number, mint: string): RawSpec[] => Array.from({ length: n }, (_, i) => spec(`${prefix}-${String(i).padStart(3, '0')}`, dex, h24, { mint }));

// ---- Client ---------------------------------------------------------------------------

describe('CoinGecko client', () => {
  const A = addr('cgc-a');
  const B = addr('cgc-b');

  it('sends the key in a header only, asks for pools by 24h volume, and never retries on its own', async () => {
    const { cg, client, budget } = rig();
    cg.setPools(A, [many('c1', 20, 'orca', 100, A), many('c2', 3, 'orca', 50, A)]);
    const page1 = await client.tokenPools(A, 1, 'discovery');
    const page2 = await client.tokenPools(A, 2, 'discovery');
    expect([page1.pools.length, page1.full, page2.pools.length, page2.full]).toEqual([20, true, 3, false]);
    expect(cg.requests.map((r) => r.url)).toEqual([
      `${COINGECKO_BASE}/onchain/networks/solana/tokens/${A}/pools?sort=h24_volume_usd_desc&page=1`,
      `${COINGECKO_BASE}/onchain/networks/solana/tokens/${A}/pools?sort=h24_volume_usd_desc&page=2`,
    ]);
    expect(cg.requests.every((r) => r.key === KEY && !r.url.includes(KEY))).toBe(true);
    expect(budget.stats()).toMatchObject({ used: 2, byLane: { discovery: 2 }, byEndpoint: { token_pools: 2 } });
    // A token CoinGecko does not know has no pools (and no error).
    expect(await client.tokenPools(B, 1, 'discovery')).toEqual({ pools: [], full: false });
    await expect(client.tokenPools('not-a-mint', 1, 'discovery')).rejects.toThrow('invalid mint');
    expect(cg.requests.length).toBe(3);

    // One attempt per call: a failure costs no credit and is not repeated behind the schedule's back.
    cg.allStatus = 500;
    await expect(client.tokenPools(A, 1, 'discovery')).rejects.toThrow();
    expect(cg.requests.length).toBe(4);
    expect(budget.stats()).toMatchObject({ used: 3, failedAttempts: 1 });
  });

  it('reads pools 50 a call with the buy / sell breakdown, each address once', async () => {
    const { cg, client } = rig();
    const specs = many('m', 60, 'meteora', 100, A);
    cg.setPools(A, [specs]);
    const rows = await client.poolsMulti([...specs.map((s) => s.address), specs[0]!.address, 'not-an-address'], 'pools_hot');
    expect(rows.length).toBe(POOLS_PER_CALL);
    expect(cg.requests.length).toBe(1);
    expect(cg.requests[0]).toMatchObject({ kind: 'pools_multi', search: '?include_volume_breakdown=true', key: KEY });
    expect(new Set(cg.requests[0]!.ids).size).toBe(50);
    expect(rows[0]).toMatchObject({ dexId: 'meteora', baseMint: A, quoteMint: USDC, basePriceUsd: 2.5, quotePriceUsd: 1, reserveUsd: 1_000, at: T0 });
    expect(rows[0]!.volume['24h']).toBe(100);
    expect(rows[0]!.buyUsd['24h']! + rows[0]!.sellUsd['24h']!).toBeCloseTo(100, 9);
    expect(poolBatches(specs.map((s) => s.address)).map((b) => b.length)).toEqual([50, 10]);
    expect(await client.poolsMulti([], 'pools_hot')).toEqual([]);
    expect(cg.requests.length).toBe(1);
  });

  it('normalises a pool row and rejects what it cannot trust', () => {
    const good = rawPool({ address: addr('n-pool'), dex: 'meteora-dlmm-pro', base: A, quote: USDC, h24: 800, h1: 40, reserve: 1234.5, buys1h: 7, sells1h: 3 }, true);
    const p = normalizePool(good, 42)!;
    expect(p).toMatchObject({ address: addr('n-pool'), dexId: 'meteora-dlmm-pro', baseMint: A, quoteMint: USDC, reserveUsd: 1234.5, at: 42 });
    expect(p.volume).toMatchObject({ '5m': 0, '1h': 40, '24h': 800 });
    expect([p.buys['1h'], p.sells['1h'], p.buys['15m'], p.buyUsd['1h'], p.sellUsd['1h']]).toEqual([7, 3, null, 24, 16]);

    const edit = (f: (row: { attributes: Record<string, unknown>; relationships: Record<string, { data: { id: string } }> }) => void) => {
      const row = JSON.parse(JSON.stringify(good)) as { attributes: Record<string, unknown>; relationships: Record<string, { data: { id: string } }> };
      f(row);
      return normalizePool(row, 1);
    };
    // Missing or negative figures are unknown, never zero.
    const sparse = edit((r) => {
      r.attributes['volume_usd'] = { h1: '-5', h24: null };
      r.attributes['reserve_in_usd'] = null;
      delete r.attributes['buy_volume_usd'];
    })!;
    expect([sparse.volume['1h'], sparse.volume['24h'], sparse.volume['5m'], sparse.reserveUsd, sparse.buyUsd['1h']]).toEqual([null, null, null, null, null]);
    // Not a Solana pool row.
    expect(edit((r) => (r.attributes['address'] = '0xabc'))).toBeNull();
    expect(edit((r) => (r.relationships['base_token']!.data.id = 'eth_0xabc'))).toBeNull();
    expect(normalizePool({ attributes: {} }, 1)).toBeNull();
    expect(normalizePool(null, 1)).toBeNull();
  });

  it('parses token-level prices, coin-level prices and the usage counters', async () => {
    const clock = { t: T0 };
    const urls: string[] = [];
    const fetchFn: FetchFn = async (url) => {
      urls.push(url);
      if (url.includes('/onchain/simple/')) return Response.json({ data: { attributes: { token_prices: { [A]: '1.5', [B]: null, [OTHER]: '9' }, h24_volume_usd: { [A]: '1000.5' }, h24_price_change_percentage: { [A]: '-2.5' }, last_trade_timestamp: { [A]: '1796469000' }, total_reserve_in_usd: { [A]: '50000' } } } });
      if (url.includes('/simple/token_price/solana')) return Response.json({ [A]: { usd: 2.5, last_updated_at: 1_796_470_000 }, [B]: { usd: null }, [OTHER]: { usd: 1 } });
      return Response.json({ plan: 'Analyst', rate_limit_request_per_minute: 500, monthly_call_credit: 500_000, current_total_monthly_calls: 10, current_remaining_monthly_calls: 499_990 });
    };
    const budget = new CallBudget({ now: () => clock.t, ratePerSec: 1_000, burst: 1_000 });
    const client = new CoinGeckoClient({ http: createHttpClient(silentLogger, fetchFn, async () => undefined), apiKey: KEY, budget, now: () => clock.t });

    const onchain = await client.onchainPrices([A, B, A, 'junk'], 'price');
    // Only what was asked for; a token without an active pool has no price (not zero).
    expect([...onchain.keys()]).toEqual([A, B]);
    expect(onchain.get(A)).toEqual({ priceUsd: 1.5, volume24hUsd: 1000.5, change24hPct: -2.5, reserveUsd: 50_000, lastTradeAt: 1_796_469_000_000 });
    expect(onchain.get(B)).toEqual({ priceUsd: null, volume24hUsd: null, change24hPct: null, reserveUsd: null, lastTradeAt: null });
    expect(urls[0]).toBe(`${COINGECKO_BASE}/onchain/simple/networks/solana/token_price/${A},${B}?include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true&include_inactive_source=true`);

    const coin = await client.coinPrices([A, B], 'crosscheck');
    expect(coin.get(A)).toEqual({ priceUsd: 2.5, updatedAt: 1_796_470_000_000 });
    expect(coin.get(B)).toEqual({ priceUsd: null, updatedAt: null });
    expect(coin.has(OTHER)).toBe(false);

    expect(await client.keyUsage()).toEqual({ plan: 'Analyst', ratePerMinute: 500, monthlyCredit: 500_000, usedThisMonth: 10, remainingThisMonth: 499_990 });
    expect(budget.stats()).toMatchObject({ used: 3, byLane: { price: 1, crosscheck: 1, usage: 1 }, byEndpoint: { onchain_price: 1, coin_price: 1, key: 1 } });
    expect(urls.every((u) => !u.includes(KEY))).toBe(true);
  });

  it('makes no request without a key, and none while paused after a 429', async () => {
    const off = rig({ apiKey: null });
    expect(off.client.configured).toBe(false);
    await expect(off.client.tokenPools(A, 1, 'discovery')).rejects.toBeInstanceOf(CoinGeckoUnconfiguredError);
    await expect(off.client.keyUsage()).rejects.toBeInstanceOf(CoinGeckoUnconfiguredError);
    expect(await off.service.runSlice(T0 + 20_000)).toEqual({ calls: 0, stoppedBy: 'not_configured' });
    expect(off.cg.requests.length).toBe(0);

    const { cg, client, budget, clock } = rig();
    cg.allStatus = 429;
    await expect(client.keyUsage()).rejects.toBeInstanceOf(RateLimitedError);
    expect(budget.pausedUntil()).toBe(T0 + 60_000);
    cg.allStatus = null;
    await expect(client.keyUsage()).rejects.toBeInstanceOf(CallBudgetError);
    expect(cg.requests.length).toBe(1);
    expect(budget.stats().used).toBe(0); // a 429 costs no credit
    clock.t += 60_000;
    expect((await client.keyUsage()).plan).toBe('Analyst');
  });

  it('never writes the key to a log line', async () => {
    const lines: string[] = [];
    const record = (event: string, fields?: LogFields) => void lines.push(JSON.stringify({ event, ...fields }));
    const log: Logger = { debug: record, info: record, warn: record, error: record, child: () => log };
    const { cg, service } = rig({ log });
    service.setAssets([A, B]);
    cg.allStatus = 500;
    await service.runSlice(T0 + 20_000);
    cg.allStatus = 429;
    await service.runSlice(T0 + 20_000);
    expect(cg.requests.length).toBeGreaterThan(0);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).not.toContain(KEY);
    expect(JSON.stringify(service.diagnostics())).not.toContain(KEY);
  });
});

// ---- Collector ------------------------------------------------------------------------

describe('market activity collector', () => {
  const A = addr('col-a');
  const B = addr('col-b');
  const C = addr('col-c');
  const D = addr('col-d');
  const E = addr('col-e');

  /** Five assets, one per paging rule. */
  function script(cg: FakeCoinGecko) {
    const a1 = many('a1', 20, 'orca', 1_000, A);
    const small = spec('a-small', 'orca', 10, { mint: A });
    const damm = spec('a-damm', 'meteora-damm-v2', 5, { mint: A });
    const stranger = spec('a-stranger', 'orca', 9_999, { mint: OTHER });
    // Page 2 is not full: the last page. It repeats a page-1 pool and carries a pool of another token.
    cg.setPools(A, [a1, [...many('a2', 4, 'raydium-clmm', 500, A), small, damm, a1[0]!, stranger]]);
    // One pool holds everything: a further full page could add less than 0.2 %.
    cg.setPools(B, [[spec('b-big', 'raydium-clmm', 1_000_000, { mint: B }), ...many('b1', 19, 'pump-fun', 1, B)]]);
    // Sorted by volume, the first idle pool ends the list.
    cg.setPools(C, [[...many('c1', 10, 'orca', 100, C), ...many('c0', 10, 'pump-fun', 0, C)]]);
    // Hundreds of evenly small pools: five pages are read and the rest is declared.
    cg.setPools(D, Array.from({ length: 7 }, (_, i) => many(`d${i}`, 20, 'pump-fun', 1_000, D)));
    // E: unknown to CoinGecko (404).
    cg.volumes.set(A, 22_015);
    return { small, damm, stranger };
  }

  it('discovers by 24h volume until the rest cannot matter, tracks what holds the volume, and refreshes it', async () => {
    const { cg, service, settle, budget } = rig();
    const { small, damm, stranger } = script(cg);
    service.setUniverse([A, B, C, D, E]);
    service.setAssets([A, B, C, D, E]);
    expect(service.snapshot(A)).toMatchObject({ status: 'pending', pools: [], discoveredAt: null });
    await settle();

    // Pages read per asset, in the owner's order: A 2 (short page), B 1 (tail), C 1 (idle pool), D 5 (the limit), E 1 (unknown).
    expect(cg.of('token_pools').map((r) => `${[A, B, C, D, E].indexOf(r.ids[0]!)}${r.search.slice(-7)}`)).toEqual(['0&page=1', '0&page=2', '1&page=1', '2&page=1', '3&page=1', '3&page=2', '3&page=3', '3&page=4', '3&page=5', '4&page=1']);

    const a = service.snapshot(A);
    // 26 traded pools seen once each; the $10 pool beyond 99.5 % of the volume is not tracked, the $5 Meteora pool is.
    expect(a).toMatchObject({ status: 'ready', discoveredPools: 26, truncated: false, discoveredAt: T0, tokenVolume24h: { usd: 22_015, at: T0 } });
    expect(a.pools.length).toBe(25);
    const tracked = new Set(a.pools.map((p) => p.address));
    expect([tracked.has(small.address), tracked.has(damm.address), tracked.has(stranger.address)]).toEqual([false, true, false]);
    expect(new Set(a.pools.map((p) => p.address)).size).toBe(25);

    expect(service.snapshot(B)).toMatchObject({ status: 'ready', discoveredPools: 20, truncated: false });
    expect(service.snapshot(B).pools.length).toBe(ACTIVITY_TIMING.minPools);
    expect(service.snapshot(C)).toMatchObject({ status: 'ready', discoveredPools: 10 });
    expect(service.snapshot(C).pools.every((p) => (p.volume['24h'] ?? 0) > 0)).toBe(true);
    expect(service.snapshot(D)).toMatchObject({ status: 'ready', discoveredPools: 100, truncated: true });
    expect(service.snapshot(D).pools.length).toBe(100);
    expect(service.snapshot(E)).toMatchObject({ status: 'no_pools', pools: [], discoveredPools: 0, discoveredAt: T0 });

    // Every tracked pool was re-read with the buy / sell breakdown, at most 50 a call, none twice in a call.
    const multi = cg.of('pools_multi');
    expect(multi.every((r) => r.ids.length <= POOLS_PER_CALL && new Set(r.ids).size === r.ids.length)).toBe(true);
    expect(new Set(multi.flatMap((r) => r.ids)).size).toBe(25 + 3 + 10 + 100);
    expect(a.pools.every((p) => p.buyUsd['24h'] !== null)).toBe(true);
    // The coverage reference: one call for every asset held, not one per asset. The account counters: once.
    expect(cg.of('onchain_price').map((r) => r.ids.length)).toEqual([5]);
    expect(cg.of('key').length).toBe(1);
    expect(cg.requests.every((r) => r.key === KEY && !r.url.includes(KEY))).toBe(true);
    expect(budget.stats().used).toBe(cg.requests.length);

    // Nothing more to do: no request until something is due.
    expect(await settle()).toBe(0);
    const d = service.diagnostics();
    expect(d.assets).toMatchObject({ total: 5, listed: 5, discovered: 5, withoutPools: 1, truncated: 1, discoveryDue: 0 });
    expect(d).toMatchObject({ configured: true, discoveries: 5, discoveryFailures: 0, refreshFailures: 0, account: { plan: 'Analyst', remainingThisMonth: 495_679 } });
    expect(d.pools.tracked).toBe(138);
    expect(d.coverage).toMatchObject({ assets: 1 });
    expect(d.coverage.min).toBeCloseTo(22_005 / 22_015, 9);

    // The token-market view: covered volume per timeframe, only once every pool is refreshed.
    expect(service.coveredVolumes(A)).toMatchObject({ pools: 25, oldestAt: T0, volume: { '24h': 22_005, '5m': 0 } });
    expect(service.coveredVolumes(E)).toBeNull();
  });

  it('refreshes busy pools, quiet pools and an opened asset’s pools each at their own interval, and re-discovers on schedule', async () => {
    const { cg, clock, service, settle, budget } = rig();
    const hot = spec('s-hot', 'meteora', 50_000, { mint: A, h1: 5_000 });
    const quiet = spec('s-quiet', 'orca', 100, { mint: A, h1: 0 });
    cg.setPools(A, [[hot, quiet]]);
    cg.volumes.set(A, 50_100);
    service.setUniverse([A]);
    service.setAssets([A]);
    expect(await settle()).toBe(4); // coverage reference, discovery, first refresh, account counters
    const multiIds = () => cg.of('pools_multi').map((r) => [...r.ids].sort());

    clock.t = T0 + HOT - 1_000;
    expect(await settle()).toBe(0);
    // Due, but alone: it waits a fifth of its interval for other pools to fall due, so that calls go out full.
    clock.t = T0 + HOT + 1_000;
    expect(await settle()).toBe(0);
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    expect(await settle()).toBe(1);
    expect(multiIds().at(-1)).toEqual([hot.address]);
    expect(service.snapshot(A).pools.map((p) => p.at).sort()).toEqual([T0, T0 + HOT + HOT_FILL + 1_000]);

    // One quiet interval on, the quiet pool is due too: it rides in the same call as the busy one.
    clock.t = T0 + WARM + 1_000;
    await settle();
    expect(multiIds().at(-1)).toEqual([hot.address, quiet.address].sort());
    expect(cg.of('token_pools').length).toBe(1); // coverage is fine: no early re-discovery

    // A reader opens the asset: its pools are refreshed every 30 seconds for a while, on the reader lane.
    const before = cg.requests.length;
    expect(service.watch(A)).toBe(true);
    expect(cg.requests.length).toBe(before); // opening the panel is never a call
    // One request alone accelerates nothing; the panel's next poll (it polls every 15 s) makes it an opened panel.
    clock.t += 10_000;
    expect(await settle()).toBe(0);
    expect(service.diagnostics().assets).toMatchObject({ watched: 0, requested: 1 });
    service.watch(A);
    expect(service.diagnostics().assets).toMatchObject({ watched: 1, requested: 1 });
    clock.t += 19_000;
    expect(await settle()).toBe(0);
    clock.t += 2_000;
    expect(await settle()).toBe(1);
    expect(multiIds().at(-1)).toEqual([hot.address, quiet.address].sort());
    expect(budget.stats().byLane.watch).toBe(1);
    // …and stops being prioritised 90 seconds after the last request for it.
    clock.t += 100_000;
    await settle();
    expect(budget.stats().byLane.watch).toBe(1);

    clock.t = T0 + ACTIVITY_TIMING.discoveryMs + 1_000;
    await settle();
    expect(cg.of('token_pools').length).toBe(2);
    expect(service.snapshot(A)).toMatchObject({ status: 'ready', discoveredAt: T0 + ACTIVITY_TIMING.discoveryMs + 1_000 });
  });

  it('lets pools that fall due in small groups merge into one call instead of one part-empty call per group', async () => {
    const { cg, clock, service, settle } = rig();
    cg.setPools(A, [[spec('g-a', 'meteora', 50_000, { mint: A, h1: 5_000 })]]);
    cg.setPools(B, [[spec('g-b', 'orca', 40_000, { mint: B, h1: 4_000 })]]);
    const reads = () => cg.of('pools_multi').map((r) => r.ids.length);
    service.setUniverse([A, B]);
    service.setAssets([A]);
    await settle();
    // B's pool is first read 20 seconds after A's: two groups, each due at its own moment.
    clock.t = T0 + 20_000;
    service.setAssets([A, B]);
    await settle();
    expect(reads()).toEqual([1, 1]);

    // A's pool falls due, then B's: neither is fetched alone…
    clock.t = T0 + HOT + 1_000;
    await settle();
    clock.t = T0 + HOT + 21_000;
    await settle();
    expect(reads()).toEqual([1, 1]);
    // …and once A's has waited its share, one call carries both. From then on they fall due together.
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    await settle();
    expect(reads()).toEqual([1, 1, 2]);
    clock.t += HOT + HOT_FILL + 1_000;
    await settle();
    expect(reads()).toEqual([1, 1, 2, 2]);
  });

  it('sends a full call at once: only the remainder waits', async () => {
    const { cg, clock, service, settle } = rig();
    cg.setPools(A, [0, 1, 2].map((page) => Array.from({ length: 20 }, (_, i) => spec(`full-${page}-${i}`, 'meteora', 1_000, { mint: A, h1: 500 }))));
    service.setUniverse([A]);
    service.setAssets([A]);
    await settle();
    expect(service.diagnostics().pools.tracked).toBe(60);
    const reads = () => cg.of('pools_multi').map((r) => r.ids.length);
    const first = reads().length;

    clock.t = T0 + HOT + 1_000;
    await settle();
    expect(reads().slice(first)).toEqual([POOLS_PER_CALL]);
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    await settle();
    expect(reads().slice(first)).toEqual([POOLS_PER_CALL, 60 - POOLS_PER_CALL]);
  });

  it('keeps one snapshot of a pool shared by two assets, read from each asset’s side', async () => {
    const { cg, clock, service, settle } = rig();
    const pair = spec('pair', 'meteora', 1_000, { mint: A, quote: B, h1: 200, buys1h: 7, sells1h: 3 });
    cg.setPools(A, [[pair, spec('a-usdc', 'orca', 500, { mint: A, h1: 100 })]]);
    cg.setPools(B, [[pair, spec('b-usdc', 'orca', 400, { mint: B, h1: 50 })]]);
    service.setUniverse([A, B]);
    service.setAssets([A, B]);
    await settle();
    expect(service.diagnostics().pools).toMatchObject({ tracked: 3, shared: 1 });
    expect(cg.of('pools_multi').every((r) => r.ids.filter((id) => id === pair.address).length <= 1)).toBe(true);

    const fromA = computeMarketActivity(service.snapshot(A).pools, A, '1h');
    const fromB = computeMarketActivity(service.snapshot(B).pools, B, '1h');
    const meteora = (a: typeof fromA) => a.dexes.find((d) => d.dexId === 'meteora')!;
    // In the pair A is the base token and B the quote token: buying A there is selling B.
    expect(meteora(fromA)).toMatchObject({ volume: 200, buys: 7, sells: 3 });
    expect(meteora(fromB)).toMatchObject({ volume: 200, buys: 3, sells: 7 });
    expect([meteora(fromA).buyUsd, meteora(fromA).sellUsd, meteora(fromB).buyUsd, meteora(fromB).sellUsd].map((n) => Math.round(n))).toEqual([120, 80, 80, 120]);
    expect([fromA.totals.volume, fromB.totals.volume]).toEqual([300, 250]);

    // An asset that leaves the list is kept for half an hour (back within it, it costs no rediscovery)…
    service.setAssets([B]);
    expect(service.snapshot(A).status).toBe('ready');
    service.setAssets([A, B]);
    const discoveries = cg.of('token_pools').length;
    await settle();
    expect(cg.of('token_pools').length).toBe(discoveries);
    // …and an empty list is a failed read, not a reason to forget everything.
    service.setAssets([]);
    expect(service.diagnostics().assets).toMatchObject({ listed: 2, discovered: 2 });
    // Dropping one owner for good keeps the pool for the other.
    service.setAssets([B]);
    clock.t += ACTIVITY_TIMING.transientTtlMs + 1;
    service.setAssets([B]);
    expect(service.diagnostics().pools).toMatchObject({ tracked: 2, shared: 0 });
    expect(service.snapshot(B).pools.length).toBe(2);
    expect(service.snapshot(A).status).toBe('pending');
  });

  it('keeps the last good figures, with their age, when CoinGecko fails; and recovers', async () => {
    const { cg, clock, service, settle, budget } = rig();
    const hot = spec('f-hot', 'meteora', 50_000, { mint: A, h1: 5_000 });
    cg.setPools(A, [[hot, spec('f-quiet', 'orca', 100, { mint: A })]]);
    service.setAssets([A]);
    await settle();
    const held = JSON.stringify(service.snapshot(A));
    const used = budget.stats().used;

    cg.multiStatus = 500;
    cg.rows.set(hot.address, { ...hot, h1: 9_000 });
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    // One attempt, then the pool waits twice its interval: a failing provider is not hammered.
    expect(await settle()).toBe(1);
    expect(await settle()).toBe(0);
    expect(JSON.stringify(service.snapshot(A))).toBe(held);
    expect(budget.stats()).toMatchObject({ used, failedAttempts: 1 });
    expect(service.diagnostics()).toMatchObject({ refreshFailures: 1, lastFailure: { what: 'pools_hot', at: T0 + HOT + HOT_FILL + 1_000 } });

    // The API says how old the figures are instead of presenting them as current.
    const view = (now: number) => marketActivityResponse({ mint: A, symbol: 'A' }, '1h', { enabled: true, known: true, now, snapshot: service.snapshot(A) });
    expect(view(T0 + HOT + 1_000)).toMatchObject({ status: 'ok', stale: false });
    expect(view(T0 + ACTIVITY_STALE_MS + 1)).toMatchObject({ status: 'ok', stale: true, activity: { asOf: { oldest: T0, newest: T0 } } });

    cg.multiStatus = 200;
    clock.t = T0 + 2 * HOT - 1_000;
    expect(await settle()).toBe(0);
    clock.t = T0 + 2 * HOT + HOT_FILL + 1_000;
    const reads = cg.of('pools_multi').length;
    await settle(); // (the coverage reference may be due at the same moment: count the pool reads)
    expect(cg.of('pools_multi').length).toBe(reads + 1);
    expect(service.snapshot(A).pools.find((p) => p.address === hot.address)).toMatchObject({ at: T0 + 2 * HOT + HOT_FILL + 1_000, volume: { '1h': 9_000 } });
  });

  it('stops after three failed attempts in an outage, and at once on a 429, without blanking anything', async () => {
    const down = rig();
    script(down.cg);
    down.service.setAssets([A, B, C, D, E]);
    down.cg.allStatus = 500;
    expect(await down.service.runSlice(T0 + 20_000)).toEqual({ calls: 3, stoppedBy: 'paused' });
    expect(await down.service.runSlice(T0 + 20_000)).toEqual({ calls: 0, stoppedBy: 'paused' });
    expect(down.cg.requests.length).toBe(3);
    expect(down.service.snapshot(A).status).toBe('pending');
    down.cg.allStatus = null;
    down.clock.t += 10_001;
    expect(await down.settle()).toBeGreaterThan(10);
    expect(down.service.snapshot(A).status).toBe('ready');

    const limited = rig();
    script(limited.cg);
    limited.service.setAssets([A]);
    await limited.settle();
    const held = JSON.stringify(limited.service.snapshot(A));
    limited.cg.allStatus = 429;
    limited.clock.t = T0 + WARM + 1_000;
    const before = limited.cg.requests.length;
    expect(await limited.service.runSlice(limited.clock.t + 20_000)).toEqual({ calls: 1, stoppedBy: 'paused' });
    limited.clock.t += 59_000;
    expect(await limited.settle()).toBe(0);
    expect(limited.cg.requests.length).toBe(before + 1);
    expect(JSON.stringify(limited.service.snapshot(A))).toBe(held);
    limited.cg.allStatus = null;
    limited.clock.t += 1_000;
    expect(await limited.settle()).toBeGreaterThan(0);
  });

  it('never spends past the daily cap: work stops lane by lane, what is held stays, and the next UTC day resumes', async () => {
    // (11: the plan's counters are read first, then the ten calls this test is about.)
    const { cg, clock, service, settle, budget } = rig({ dailyCap: 11 });
    script(cg);
    service.setAssets([A, B, C, D, E]);
    await settle();
    expect(cg.of('key').length).toBe(1);
    expect(cg.requests.length).toBeLessThanOrEqual(11);
    expect(budget.stats()).toMatchObject({ used: cg.requests.length, dailyCap: 11 });
    // Discovery was cut off part-way through the fourth asset: it is not shown half-discovered.
    expect([A, B, C].map((m) => service.snapshot(m).status)).toEqual(['ready', 'ready', 'ready']);
    expect(service.snapshot(A).pools.length).toBe(25);
    expect([D, E].map((m) => service.snapshot(m).status)).toEqual(['pending', 'pending']);
    expect(budget.stats().refused.discovery).toBeGreaterThanOrEqual(1);

    // Hours later, still the same day: everything is due, nothing is sent beyond the cap.
    clock.t = T0 + 6 * 3_600_000;
    await settle();
    expect(cg.requests.length).toBeLessThanOrEqual(11);
    expect(service.snapshot(A).pools.length).toBe(25);

    const spent = cg.requests.length;
    clock.t = T0 + 13 * 3_600_000; // 01:00 UTC the next day
    await settle();
    expect(cg.requests.length).toBeGreaterThan(spent);
    expect(budget.stats()).toMatchObject({ day: '2026-12-06' });
    expect(budget.stats().used).toBeLessThanOrEqual(11);
  });

  it('resumes from stored state after a restart: nothing is rediscovered, nothing is "not fetched yet", old figures keep their age', async () => {
    const first = rig();
    script(first.cg);
    first.service.setAssets([A, B, C]);
    await first.settle();
    expect(first.service.takeDirty()).toBe(true);
    expect(first.service.takeDirty()).toBe(false);
    // Through storage: what comes back is plain data.
    const stored = JSON.parse(JSON.stringify(first.service.exportState())) as ReturnType<MarketActivityService['exportState']>;
    expect(stored).toMatchObject({ v: 1, at: T0 });
    expect(stored.assets.map((a) => a.mint).sort()).toEqual([A, B, C].sort());
    const before = [A, B, C].map((m) => first.service.snapshot(m));

    // The restarted object, ten minutes later, at a moment its budget has nothing for discovery or opened panels.
    const second = rig({ dailyCap: 1_000 });
    script(second.cg);
    second.clock.t = T0 + 10 * 60_000;
    for (let i = 0; i < 990; i++) second.budget.succeeded('price', 'x');
    expect([second.budget.allows('discovery'), second.budget.allows('watch')]).toEqual([false, false]);
    expect(second.service.importState(stored)).toBe(3);
    // Before the owner has even said which assets it lists, an opened panel has its figures.
    expect(second.service.watch(A)).toBe(true);
    const after = [A, B, C].map((m) => second.service.snapshot(m));
    expect(after.map((x) => x.status)).toEqual(['ready', 'ready', 'ready']);
    expect(after.map((x) => x.pools.length)).toEqual(before.map((x) => x.pools.length));
    expect(after[0]!.pools.every((p) => p.at === T0)).toBe(true);
    expect(after.map((x) => x.discoveredAt)).toEqual(before.map((x) => x.discoveredAt));
    second.service.setAssets([A, B, C]);
    await second.settle();
    expect(second.cg.of('token_pools').length).toBe(0);
    expect(second.service.diagnostics()).toMatchObject({ restoredAssets: 3, restoredAt: T0 + 10 * 60_000, assets: { discovered: 3 } });

    // With budget, the restored pools are simply refreshed when due; discovery waits for its own schedule.
    const third = rig();
    script(third.cg);
    third.clock.t = T0 + WARM * 1.5;
    third.service.importState(stored);
    third.service.setAssets([A, B, C]);
    await third.settle();
    expect(third.cg.of('token_pools').length).toBe(0);
    expect(third.cg.of('pools_multi').length).toBeGreaterThan(0);
    expect(third.service.snapshot(A).pools.every((p) => p.at === third.clock.t)).toBe(true);

    // Not into a collector that already holds discoveries, not a state from another day, not something malformed.
    expect(third.service.importState(stored)).toBe(0);
    const late = rig();
    late.clock.t = T0 + ACTIVITY_TIMING.restoreMaxAgeMs + 1;
    expect(late.service.importState(stored)).toBe(0);
    expect([null, undefined, {}, { v: 2, at: T0, assets: [], pools: [] }, { v: 1, at: T0, assets: 'x', pools: [] }].map((x) => rig().service.importState(x as never))).toEqual([0, 0, 0, 0, 0]);
    const odd = rig();
    expect(odd.service.importState({ ...stored, pools: [null as never, ...stored.pools.slice(0, 3)], assets: [null as never, ...stored.assets] })).toBe(3);
    expect(odd.service.snapshot(B).status).not.toBe('pending');
  });

  it('stores its state in chunks in one write and reads it back whole; a smaller state leaves no old chunk behind', async () => {
    const map = new Map<string, unknown>();
    const puts: number[] = [];
    const storage: ActivityStorage = {
      get: (async (k: string | string[]) => (Array.isArray(k) ? new Map(k.filter((x) => map.has(x)).map((x) => [x, structuredClone(map.get(x))])) : structuredClone(map.get(k)))) as ActivityStorage['get'],
      put: async (entries) => {
        puts.push(Object.keys(entries).length);
        for (const [k, v] of Object.entries(entries)) map.set(k, structuredClone(v));
      },
      delete: async (keys) => keys.filter((k) => map.delete(k)).length,
    };
    expect(await loadActivityState(storage)).toBeNull();

    // An asset with 620 tracked pools (every Meteora pool seen is tracked): three chunks.
    const { cg, service, settle } = rig();
    cg.setPools(D, Array.from({ length: 5 }, (_, i) => many(`big${i}`, 20, 'meteora', 1_000, D)));
    cg.setPools(A, [many('sm', 5, 'orca', 100, A)]);
    service.setAssets([D, A]);
    await settle();
    const state = service.exportState();
    const padded = { ...state, pools: Array.from({ length: 620 }, (_, i) => ({ ...state.pools[i % state.pools.length]!, pool: { ...state.pools[i % state.pools.length]!.pool, address: addr(`pad-${i}`) } })) };
    expect(await saveActivityState(storage, padded, 0)).toBe(3);
    expect(puts).toEqual([4]);
    expect([...map.keys()].sort()).toEqual([`${ACTIVITY_STATE_PREFIX}:meta`, `${ACTIVITY_STATE_PREFIX}:pools:0`, `${ACTIVITY_STATE_PREFIX}:pools:1`, `${ACTIVITY_STATE_PREFIX}:pools:2`]);
    // A full chunk of real pool snapshots is far below the 2 MB a stored value may hold.
    expect(JSON.stringify(map.get(`${ACTIVITY_STATE_PREFIX}:pools:0`)).length).toBeLessThan(500_000);
    const back = await loadActivityState(storage);
    expect(back?.chunks).toBe(3);
    expect(back?.state.pools.map((p) => p.pool.address)).toEqual(padded.pools.map((p) => p.pool.address));

    // The real, smaller state replaces it: one chunk, the other two removed, and a restarted collector takes it.
    expect(await saveActivityState(storage, state, 3)).toBe(1);
    expect([...map.keys()].sort()).toEqual([`${ACTIVITY_STATE_PREFIX}:meta`, `${ACTIVITY_STATE_PREFIX}:pools:0`]);
    const restarted = rig();
    expect(restarted.service.importState((await loadActivityState(storage))!.state)).toBe(2);
    expect([D, A].map((m) => restarted.service.snapshot(m).pools.length)).toEqual([D, A].map((m) => service.snapshot(m).pools.length));
    // Nothing usable stored.
    map.set(`${ACTIVITY_STATE_PREFIX}:meta`, { v: 1, at: T0, assets: [], chunks: -1 });
    expect(await loadActivityState(storage)).toBeNull();
  });

  it('says why an asset is not collected yet: queued, out of allowance (with the time), paused, or retrying', async () => {
    // Queued: budget is there, the fetch is next.
    const q = rig();
    script(q.cg);
    q.service.setAssets([A]);
    expect(q.service.snapshot(A)).toMatchObject({ status: 'pending', pending: { state: 'queued', resumesAt: null } });
    await q.settle();
    expect(q.service.snapshot(A).pending).toBeUndefined();

    // Out of allowance for the whole day: the next UTC midnight, for an opened asset too.
    const d = rig({ dailyCap: 1_000 });
    script(d.cg);
    for (let i = 0; i < 990; i++) d.budget.succeeded('price', 'x');
    d.service.setAssets([A]);
    d.service.watch(A);
    await d.settle();
    expect(d.cg.of('token_pools').length).toBe(0);
    expect(d.service.snapshot(A)).toMatchObject({ status: 'pending', pending: { state: 'allowance', resumesAt: Date.UTC(2026, 11, 6) } });

    // Held back by the pace only: a time later the same day; an opened asset goes first when its lane is open.
    const p = rig({ dailyCap: 1_000, paceLead: 0.1 }); // noon: 550 released
    script(p.cg);
    for (let i = 0; i < 44; i++) p.budget.succeeded('discovery', 'x');
    for (let i = 0; i < 28; i++) p.budget.succeeded('watch', 'x');
    for (let i = 0; i < 430; i++) p.budget.succeeded('price', 'x');
    p.service.setAssets([A]);
    const waiting = p.service.snapshot(A).pending!;
    expect(waiting.state).toBe('allowance');
    expect(waiting.resumesAt).toBeGreaterThan(T0);
    expect(waiting.resumesAt).toBeLessThan(Date.UTC(2026, 11, 6));
    p.clock.t = waiting.resumesAt! + 1_000;
    expect(p.service.snapshot(A).pending).toMatchObject({ state: 'queued' });

    // CoinGecko said wait.
    const r = rig();
    script(r.cg);
    r.service.setAssets([A]);
    r.cg.allStatus = 429;
    await r.settle();
    expect(r.service.snapshot(A).pending).toMatchObject({ state: 'paused', resumesAt: r.budget.pausedUntil() });

    // This asset's own fetch failed: the next attempt is a minute later.
    const f = rig();
    script(f.cg);
    f.service.setAssets([A]);
    await f.service.runSlice(T0 + 20_000); // the plan's counters, then discovery
    const fresh = rig();
    fresh.cg.allStatus = 500;
    fresh.service.setAssets([A]);
    await fresh.service.runSlice(T0 + 20_000);
    const state = fresh.service.snapshot(A).pending!;
    expect(['retrying', 'paused']).toContain(state.state);
    expect(state.resumesAt).toBeGreaterThan(T0);
  });

  it('never lengthens a refresh interval to save calls: under load a busy pool is read on schedule until its lane is shut, and then says so', async () => {
    const { cg, clock, budget, service, settle } = rig({ dailyCap: 10_000, paceLead: 0.1 }); // noon: 5,500 released
    cg.setPools(A, [[spec('hot-1', 'meteora', 50_000, { mint: A, h1: 5_000 })]]);
    service.setAssets([A]);
    await settle();
    const multi = () => cg.of('pools_multi').length;
    // 90 % of what is released is spent: busy pools (ceiling 95 %) are still read at their 2.5 minutes.
    for (let i = budget.stats().used; i < 5_500 * 0.9; i++) budget.succeeded('price', 'x');
    expect(service.limited()).toBe(false);
    const read = multi();
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    await settle();
    expect(multi()).toBe(read + 1);
    expect(service.snapshot(A).pools[0]!.at).toBe(clock.t);
    // Past 98 % (busy pools' own ceiling is 95 %, the quiet-pool reserve carries any due pool up to 98 %): nothing is
    // sent, the figures keep their age and the collector reports it.
    for (let i = budget.stats().used; i < budget.stats().pace.spendable * 0.99; i++) budget.succeeded('price', 'x');
    const held = clock.t;
    clock.t += HOT * 2;
    for (let i = budget.stats().used; i < budget.stats().pace.spendable * 0.99; i++) budget.succeeded('price', 'x');
    const before = multi();
    await settle();
    expect(multi()).toBe(before);
    expect(service.snapshot(A).pools[0]!.at).toBe(held);
    expect(service.limited()).toBe(true);
    expect(service.diagnostics()).toMatchObject({ limited: true });
    expect('hotStretch' in service.diagnostics()).toBe(false);
  });

  it('does not look again every 15 minutes at an asset CoinGecko’s pool list cannot cover: each fruitless search doubles the wait', async () => {
    const { cg, clock, service, settle } = rig({ dailyCap: 100_000 });
    cg.setPools(A, [[spec('thin-1', 'orca', 1_000, { mint: A }), spec('thin-2', 'orca', 500, { mint: A })]]);
    cg.volumes.set(A, 10_000); // the token trades far more than its listed pools show: 15 % coverage, whatever is tracked
    service.setAssets([A]);
    await settle();
    const searches: number[] = [];
    let seen = cg.of('token_pools').length;
    // Five hours in one-minute steps (the token-level volume is re-read every five minutes, pools when due).
    for (let m = 1; m <= 300; m++) {
      clock.t = T0 + m * 60_000;
      await settle();
      const n = cg.of('token_pools').length;
      if (n > seen) searches.push(m);
      seen = n;
    }
    // Before: one search every 15 minutes (about 20 in five hours). Now after 15, then 30, 60, 120 minutes more.
    expect(searches.length).toBeLessThanOrEqual(5);
    expect(searches.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < searches.length; i++) expect(searches[i]! - searches[i - 1]!).toBeGreaterThan((searches[i - 1]! - (searches[i - 2] ?? 0)) * 1.5);
    // The regular six-hourly search is untouched, and a search that restores coverage resets the wait.
    cg.volumes.set(A, 1_500);
    clock.t = T0 + ACTIVITY_TIMING.discoveryMs + 301 * 60_000;
    await settle();
    expect(cg.of('token_pools').length).toBeGreaterThan(seen);
    expect(service.exportState().assets.find((a) => a.mint === A)!.thinStreak).toBe(0);
  });

  it('re-reads a quiet asset’s pools at once when Jupiter shows the token trading; a busy asset and a just-read one are left to their schedule', async () => {
    const { cg, clock, service, settle } = rig();
    cg.setPools(A, [[spec('quiet-1', 'orca', 400, { mint: A, h1: 0 }), spec('quiet-2', 'meteora', 300, { mint: A, h1: 10 })]]);
    cg.setPools(B, [[spec('busy-1', 'orca', 9_000, { mint: B, h1: 900 })]]);
    cg.volumes.set(A, 700);
    cg.volumes.set(B, 9_000);
    service.setAssets([A, B]);
    await settle();
    const multi = () => cg.of('pools_multi').length;
    // Just read: the signal changes nothing.
    service.noteTrading(A, clock.t + 1_000);
    clock.t += 30_000;
    const base = multi();
    await settle();
    expect(multi()).toBe(base);
    // Five minutes later (quiet pools would wait 20): a trade seen by Jupiter makes them due now, without waiting to fill a call.
    clock.t = T0 + 5 * 60_000;
    service.noteTrading(B, clock.t);
    service.noteTrading(addr('ma-not-held'), clock.t);
    await settle();
    const idle = multi();
    service.noteTrading(A, clock.t);
    await settle();
    expect(multi()).toBe(idle + 1);
    expect(cg.of('pools_multi').at(-1)!.ids).toEqual(expect.arrayContaining(service.snapshot(A).pools.map((p) => p.address)));
    expect(service.snapshot(A).pools.every((p) => p.at === clock.t)).toBe(true);

    // The signal repeating with every token batch (Jupiter's 5-minute volume stays above zero for five minutes after
    // one trade, and for as long as dust trades go on) reads the asset's pools once per busy interval, never more:
    // an hour of it costs what a busy pool costs.
    const before = multi();
    const from = clock.t;
    for (let t = from + 5_000; t <= from + 60 * 60_000; t += 5_000) {
      clock.t = t;
      service.noteTrading(A, t);
      await service.runSlice(t + 4_000);
    }
    const reads = cg.of('pools_multi').slice(before).filter((c) => c.ids.includes(service.snapshot(A).pools[0]!.address)).length;
    expect(reads).toBeLessThanOrEqual(Math.ceil((60 * 60_000) / ACTIVITY_TIMING.hotMs));
    expect(reads).toBeGreaterThanOrEqual(20);
  });

  it('opens only verified assets on request, never calls for a request itself, and forgets an unlisted asset nobody looks at', async () => {
    const { cg, clock, service, settle, budget } = rig();
    script(cg);
    const W = addr('col-w');
    cg.setPools(W, [[spec('w-1', 'meteora', 700, { mint: W, h1: 70 }), spec('w-2', 'orca', 300, { mint: W, h1: 30 })]]);
    service.setUniverse([A, W]);
    service.setAssets([A]);
    await settle();
    const before = cg.requests.length;

    // A mint outside Solume's verified assets: nothing is created, nothing will ever be fetched for it.
    expect(service.watch(addr('col-unknown'))).toBe(false);
    expect(service.watch(B)).toBe(false);
    expect(service.snapshot(B).status).toBe('pending');
    // A verified asset that is not listed: held while someone looks.
    expect(service.watch(W)).toBe(true);
    expect(service.snapshot(W).status).toBe('pending');
    expect(cg.requests.length).toBe(before);
    expect(service.diagnostics().assets).toMatchObject({ total: 2, listed: 1, watched: 0, requested: 1 });
    // A single request starts no search for an asset nobody lists (a crawler asking for every token costs nothing)…
    await settle();
    expect(cg.requests.length).toBe(before);
    expect(service.snapshot(W)).toMatchObject({ status: 'pending', pending: { state: 'queued' } });
    // …the panel's next poll does.
    clock.t += 15_000;
    service.watch(W);
    expect(service.diagnostics().assets).toMatchObject({ watched: 1 });

    await settle();
    expect(service.snapshot(W)).toMatchObject({ status: 'ready', discoveredPools: 2 });
    expect(service.snapshot(W).pools.length).toBe(2);
    expect(cg.of('token_pools').map((r) => r.ids[0])).not.toContain(B);
    // Its discovery and first refresh were paid from the reader lane, which has its own ceiling.
    expect(budget.stats().byLane.watch).toBe(2);

    clock.t += ACTIVITY_TIMING.transientTtlMs + 1_000;
    await settle();
    expect(service.diagnostics().assets).toMatchObject({ total: 1, listed: 1 });
    expect(service.snapshot(W).status).toBe('pending');
    expect(service.diagnostics().pools.tracked).toBe(25);
    expect(service.snapshot(A).status).toBe('ready');
  });

  it('reads a pool at the busy cadence while its last figures show a trade in the last 15 minutes, and when Solume’s Meteora data shows it trading', async () => {
    const { cg, clock, service, settle } = rig();
    // Three quiet pools (under $100 in the hour): one traded in the last 5 minutes, one in the last 15, one not at all.
    const now5 = spec('rc-5m', 'orca', 400, { mint: A, h1: 20 });
    const now15 = spec('rc-15m', 'orca', 300, { mint: A, h1: 20 });
    const idle = spec('rc-idle', 'meteora', 300, { mint: A, h1: 0 });
    cg.setPools(A, [[now5, now15, idle]]);
    cg.volumes.set(A, 1_000);
    const short = (address: string, m5: number, m15: number) => Object.assign(cg.rows.get(address)!, { m5, m15 });
    short(now5.address, 12, 12);
    short(now15.address, 0, 9);
    short(idle.address, 0, 0);
    service.setAssets([A]);
    await settle();
    const reads = (address: string) => cg.of('pools_multi').filter((c) => c.ids.includes(address)).length;
    const base = [now5, now15, idle].map((p) => reads(p.address));
    // One busy interval later the two that traded recently are read again; the idle one waits its 20 minutes.
    clock.t = T0 + HOT + HOT_FILL + 1_000;
    await settle();
    expect([now5, now15, idle].map((p, i) => reads(p.address) - base[i]!)).toEqual([1, 1, 0]);
    // Once their figures show no trade in the last 15 minutes they are quiet pools again.
    short(now5.address, 0, 0);
    short(now15.address, 0, 0);
    clock.t += HOT + HOT_FILL + 1_000;
    await settle();
    const quietFrom = [now5, now15, idle].map((p) => reads(p.address));
    clock.t += HOT + HOT_FILL + 1_000;
    await settle();
    expect([now5, now15, idle].map((p, i) => reads(p.address) - quietFrom[i]!)).toEqual([0, 0, 0]);

    // Solume's own Meteora data shows the idle Meteora pool trading: it is due now, alone, without waiting to fill a call.
    const before = cg.of('pools_multi').length;
    service.notePoolTrading(idle.address, clock.t);
    service.notePoolTrading(addr('rc-not-tracked'), clock.t);
    await settle();
    expect(cg.of('pools_multi').length).toBe(before + 1);
    expect(cg.of('pools_multi').at(-1)!.ids).toContain(idle.address);
    // Repeating the signal every few seconds reads it at most once per busy interval.
    const from = reads(idle.address);
    for (let i = 0; i < 60; i++) {
      clock.t += 5_000;
      service.notePoolTrading(idle.address, clock.t);
      await service.runSlice(clock.t + 4_000);
    }
    expect(reads(idle.address) - from).toBeLessThanOrEqual(2);
  });

  it('counts a visitor by network, hashed: an IPv6 client cannot rotate inside its own /64, and no address is kept', () => {
    const a = visitorKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(visitorKey('2001:DB8:1:2:1111:2222:3333:4444')).toBe(a);
    expect(visitorKey('2001:db8:1:3:aaaa:bbbb:cccc:dddd')).not.toBe(a);
    expect(visitorKey('203.0.113.7')).not.toBe(visitorKey('203.0.113.8'));
    expect([visitorKey(undefined), visitorKey(''), visitorKey(null)]).toEqual(['unknown', 'unknown', 'unknown']);
    for (const key of [a, visitorKey('203.0.113.7')]) expect(key).toMatch(/^v[0-9a-z]+$/);
    expect(a).not.toContain('2001');
  });

  it('opened panels: one visitor accelerates at most two assets, however many they poll or switch between', async () => {
    const { cg, clock, service, settle, budget } = rig();
    const mints = Array.from({ length: 12 }, (_, i) => addr(`guard-${i}`));
    for (const m of mints) {
      cg.setPools(m, [[spec(`g-${m.slice(0, 6)}`, 'orca', 500, { mint: m, h1: 0 })]]);
      cg.volumes.set(m, 500);
    }
    service.setAssets(mints);
    await settle();
    // A client polls every asset's panel every 15 seconds for ten minutes.
    const start = budget.stats().byLane.watch ?? 0;
    for (let t = 0; t < 10 * 60_000; t += 5_000) {
      clock.t += 5_000;
      if (t % 15_000 === 0) for (const m of mints) service.watch(m, 'visitor-1');
      await service.runSlice(clock.t + 4_000);
    }
    expect(service.diagnostics().assets).toMatchObject({ watched: ACTIVITY_TIMING.watchPerVisitor, requested: 12 });
    // Two pools at the opened cadence: one call per 30 seconds, not six times that.
    expect((budget.stats().byLane.watch ?? 0) - start).toBeLessThanOrEqual(21);
    // A second visitor's panel is opened alongside, and both visitors' assets are served.
    service.watch(mints[5]!, 'visitor-2');
    clock.t += 15_000;
    service.watch(mints[5]!, 'visitor-2');
    for (const m of mints) service.watch(m, 'visitor-1');
    expect(service.diagnostics().assets.watched).toBe(ACTIVITY_TIMING.watchPerVisitor + 1);
    // Many visitors on the same asset count once.
    for (let v = 0; v < 30; v++) service.watch(mints[5]!, `crowd-${v}`);
    clock.t += 15_000;
    for (let v = 0; v < 30; v++) service.watch(mints[5]!, `crowd-${v}`);
    expect(service.diagnostics().assets.watched).toBeLessThanOrEqual(ACTIVITY_TIMING.watchPerVisitor + 1);
  });

  it('opened panels: rotating identifiers cannot accelerate more than the global bound, and never evict a panel being read', async () => {
    const { cg, clock, service, settle } = rig();
    const mints = Array.from({ length: 30 }, (_, i) => addr(`rot-${i}`));
    for (const m of mints) {
      cg.setPools(m, [Array.from({ length: 20 }, (_, k) => spec(`r-${m.slice(0, 5)}-${k}`, 'orca', 100, { mint: m, h1: 0 }))]);
      cg.volumes.set(m, 2_000);
    }
    service.setAssets(mints);
    await settle();
    const size = (m: string) => service.snapshot(m).pools.length;
    // A reader has one panel open…
    service.watch(mints[29]!, 'reader');
    clock.t += 15_000;
    service.watch(mints[29]!, 'reader');
    // …then 29 other identifiers each open a different asset and keep polling.
    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 29; i++) service.watch(mints[i]!, `rotating-${i}`);
      service.watch(mints[29]!, 'reader');
      clock.t += 15_000;
    }
    for (let i = 0; i < 29; i++) service.watch(mints[i]!, `rotating-${i}`);
    const due: string[] = [];
    // What the collector would refresh at the opened cadence: read from its next calls.
    const before = cg.of('pools_multi').length;
    clock.t += 31_000;
    for (let i = 0; i < 29; i++) service.watch(mints[i]!, `rotating-${i}`);
    service.watch(mints[29]!, 'reader');
    await settle();
    for (const c of cg.of('pools_multi').slice(before)) due.push(...c.ids);
    expect(due.length).toBeLessThanOrEqual(ACTIVITY_TIMING.watchMaxPools);
    expect(service.diagnostics().assets.watched).toBeLessThanOrEqual(Math.floor(ACTIVITY_TIMING.watchMaxPools / size(mints[0]!)));
    // The reader's panel, open first, is among them.
    expect(due).toEqual(expect.arrayContaining(service.snapshot(mints[29]!).pools.map((p) => p.address)));
  });

  it('opened panels: when the lane is short, the visitor who asks for little is served before the one who asks for most', async () => {
    const { cg, clock, service, settle } = rig();
    const big = [addr('fair-big-1'), addr('fair-big-2')];
    const small = addr('fair-small');
    for (const m of big) {
      cg.setPools(m, [Array.from({ length: 40 }, (_, k) => spec(`fb-${m.slice(0, 5)}-${k}`, 'orca', 100, { mint: m, h1: 0 }))]);
      cg.volumes.set(m, 4_000);
    }
    cg.setPools(small, [[spec('fs-1', 'orca', 500, { mint: small, h1: 0 }), spec('fs-2', 'meteora', 500, { mint: small, h1: 0 })]]);
    cg.volumes.set(small, 1_000);
    service.setAssets([...big, small]);
    await settle();
    const poll = () => {
      for (const m of big) service.watch(m, 'heavy');
      service.watch(small, 'light');
    };
    poll();
    clock.t += 15_000;
    poll();
    clock.t += 31_000;
    poll();
    const before = cg.of('pools_multi').length;
    // 82 opened pools are due; the first call (50 pools) carries the light visitor's two.
    await service.runSlice(clock.t + 1);
    const firstCall = cg.of('pools_multi')[before]!;
    expect(firstCall.ids).toEqual(expect.arrayContaining(service.snapshot(small).pools.map((p) => p.address)));
  });

  it('re-discovers early when tracked pools stop covering the token’s volume, and keeps a pool whose identity changed', async () => {
    const { cg, clock, service, settle } = rig();
    const only = spec('r-only', 'meteora', 1_000, { mint: A, h1: 10 });
    cg.setPools(A, [[only]]);
    cg.volumes.set(A, 1_000);
    service.setAssets([A]);
    await settle();
    expect(service.diagnostics().coverage.min).toBeCloseTo(1, 9);

    // A new pool starts taking most of the volume: coverage of CoinGecko's token-level volume drops to 10 %.
    const newcomer = spec('r-new', 'raydium-clmm', 9_000, { mint: A, h1: 900 });
    cg.setPools(A, [[newcomer, only]]);
    cg.volumes.set(A, 10_000);
    clock.t = T0 + 16 * 60_000;
    await settle();
    expect(cg.of('token_pools').length).toBe(2); // 16 minutes in, not at the regular interval
    expect(service.snapshot(A).pools.map((p) => p.address).sort()).toEqual([newcomer.address, only.address].sort());
    expect(service.diagnostics().coverage.min).toBeCloseTo(1, 9);
    expect(await settle()).toBe(0);

    // A row for the same address that claims another DEX is not this pool's data: the held snapshot stays.
    cg.rows.set(only.address, { ...only, dex: 'orca', h24: 123_456 });
    clock.t += WARM + 60_000;
    const before = cg.of('pools_multi').length;
    await settle();
    expect(cg.of('pools_multi').length - before).toBeLessThanOrEqual(2); // asked once (twice with the early re-discovery), never in a loop
    const kept = service.snapshot(A).pools.find((p) => p.address === only.address);
    if (kept) expect(kept).toMatchObject({ dexId: 'meteora', volume: { '24h': 1_000 } });
    expect(service.diagnostics().identityMismatches).toBeGreaterThanOrEqual(1);
  });

  it('re-reads a quiet asset’s pools at the busy interval once its token-level volume rises', async () => {
    const { cg, clock, service, settle } = rig();
    const quiet = spec('k-quiet', 'meteora', 1_000, { mint: A, h1: 0 });
    cg.setPools(A, [[quiet]]);
    service.setAssets([A]);
    service.noteTokenVolume(A, 1_000, T0);
    await settle();
    const reads = () => cg.of('pools_multi').length;
    const before = reads();

    // A rise too small to be a trade worth a call changes nothing: the pool keeps its quiet interval.
    clock.t = T0 + HOT + 1_000;
    service.noteTokenVolume(A, 1_000 + ACTIVITY_TIMING.pokeMinUsd, clock.t);
    await settle();
    expect(reads()).toBe(before);

    // A real rise means trades the held pool figures do not show yet: the pool is read now, not a quiet interval later.
    cg.rows.set(quiet.address, { ...quiet, h24: 1_600, h1: 50 });
    service.noteTokenVolume(A, 1_600, clock.t);
    await settle();
    expect(reads()).toBe(before + 1);
    expect(service.snapshot(A).pools[0]).toMatchObject({ at: clock.t, volume: { '24h': 1_600, '1h': 50 } });

    // Once: the refresh answers the rise, and the still-quiet pool is back on its quiet interval.
    clock.t += HOT + 1_000;
    await settle();
    expect(reads()).toBe(before + 1);
    clock.t = T0 + HOT + WARM + 2_000;
    await settle();
    expect(reads()).toBe(before + 1); // due, waiting for its call to fill
    clock.t = T0 + HOT + WARM + WARM_FILL + 2_000;
    await settle();
    expect(reads()).toBe(before + 2);
  });

  it('uses a token-level volume supplied from elsewhere instead of calling for it', async () => {
    const { cg, clock, service, settle } = rig();
    cg.setPools(A, [[spec('n-1', 'meteora', 1_000, { mint: A })]]);
    cg.volumes.set(A, 777);
    service.setAssets([A]);
    service.noteTokenVolume(A, 5_000, T0);
    service.noteTokenVolume(addr('col-not-held'), 1, T0);
    await settle();
    expect(cg.of('onchain_price').length).toBe(0);
    expect(service.snapshot(A).tokenVolume24h).toEqual({ usd: 5_000, at: T0 });
    // An unusable figure is ignored, not stored.
    service.noteTokenVolume(A, Number.NaN, T0 + 1);
    service.noteTokenVolume(A, null, T0 + 2);
    expect(service.snapshot(A).tokenVolume24h).toEqual({ usd: 5_000, at: T0 });
    // If that feed stops, the collector asks for the reference itself.
    clock.t = T0 + ACTIVITY_TIMING.tokenVolumeMs * 2 + 2_000;
    await settle();
    expect(cg.of('onchain_price').length).toBe(1);
    expect(service.snapshot(A).tokenVolume24h).toEqual({ usd: 777, at: clock.t });
  });
});

// ---- API ------------------------------------------------------------------------------

describe('GET /api/assets/:mint/activity', () => {
  beforeEach(resetDb);

  const F = FIXTURES['NVDAx']!;
  const MINT = F.response1h.mint;
  const ON = { MARKET_ACTIVITY: 'on', COINGECKO_API_KEY: 'test-key-never-sent' };
  const path = (mint = MINT, query = '?timeframe=1h') => `/api/assets/${mint}/activity${query}`;

  const snapshot = (over: Partial<ActivitySnapshot> = {}): ActivitySnapshot => ({
    status: 'ready',
    pools: F.pools,
    discoveredAt: F.response1h.coverage!.discoveredAt,
    discoveredPools: F.response1h.coverage!.discoveredPools,
    truncated: F.response1h.coverage!.truncated,
    tokenVolume24h: { usd: F.response1h.coverage!.tokenVolume24h!, at: F.response1h.generatedAt },
    ...over,
  });

  async function setup(held: (mint: string) => HeldActivity) {
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(MINT, 'NVDAx')])] }));
    const asked: string[] = [];
    const app = createApp({
      live: () => liveCore(),
      activity: () => ({
        marketActivity: async (mint) => {
          asked.push(mint);
          return held(mint);
        },
      }),
    });
    const get = async <T>(p: string, vars: Record<string, string> = {}): Promise<{ status: number; body: T; text: string }> => {
      const res = await app.request(p, {}, { ...env, ...vars });
      const text = await res.text();
      return { status: res.status, body: JSON.parse(text) as T, text };
    };
    return { asked, get };
  }

  it('does not exist unless it is switched on: no answer from the collector is even asked for', async () => {
    const { asked, get } = await setup(() => {
      throw new Error('the collector must not be asked');
    });
    const off = await get<MarketActivityResponse>(path());
    expect(off.status).toBe(200);
    expect(off.body).toMatchObject({ mint: MINT, symbol: 'NVDAx', timeframe: '1h', status: 'off', stale: false, activity: null, coverage: null });
    // The switch alone, or the key alone, is still off.
    expect((await get<MarketActivityResponse>(path(), { MARKET_ACTIVITY: 'on' })).body.status).toBe('off');
    expect((await get<MarketActivityResponse>(path(), { COINGECKO_API_KEY: 'k' })).body.status).toBe('off');
    expect(asked).toEqual([]);
    // The app's configuration says nothing about it when off (the same response as before the feature existed).
    expect(Object.keys((await get<AppConfigResponse>('/api/config')).body).sort()).toEqual(['dexes', 'tokenMarket']);
    const on = await get<AppConfigResponse>('/api/config', ON);
    expect(on.body.marketActivity).toBe(true);
    expect(on.text).not.toContain(ON.COINGECKO_API_KEY);
  });

  it('serves what the collector holds, for the requested timeframe, with coverage and attribution', async () => {
    const { asked, get } = await setup(() => ({ enabled: true, known: true, now: F.response1h.generatedAt, snapshot: snapshot() }));
    const h1 = await get<MarketActivityResponse>(path(), ON);
    expect(h1.status).toBe(200);
    // The stored figures, unchanged, plus the freshness of the selected window (the pools were all read seconds before).
    const fresh = (r: MarketActivityResponse) => ({ ...r, activity: { ...r.activity, freshness: { state: 'fresh', limitMs: ACTIVITY_STALE_MS, lateVolume: 0, lateShare: 0, latePools: 0 } } });
    expect(h1.body).toEqual(fresh(F.response1h));
    expect((await get<MarketActivityResponse>(path(MINT, '?timeframe=24h'), ON)).body).toEqual(fresh({ ...F.response24h, generatedAt: F.response1h.generatedAt }));
    // No timeframe = the default, 1h; every supported timeframe answers.
    expect((await get<MarketActivityResponse>(path(MINT, ''), ON)).body.timeframe).toBe('1h');
    for (const tf of TIMEFRAMES) expect((await get<MarketActivityResponse>(path(MINT, `?timeframe=${tf}`), ON)).body.activity!.timeframe).toBe(tf);
    expect(asked.every((m) => m === MINT)).toBe(true);

    expect(h1.body.attribution).toEqual({ label: 'Data by CoinGecko API', url: 'https://www.coingecko.com/en/api/' });
    expect(COINGECKO_ATTRIBUTION).toEqual(h1.body.attribution);
    // Coverage is stated, not assumed: tracked pools against discovered, tracked volume against CoinGecko's token-level figure.
    expect(h1.body.coverage).toMatchObject({ trackedPools: 61, discoveredPools: 100, truncated: false });
    expect(h1.body.coverage!.share).toBeCloseTo(0.9921, 4);
    expect(h1.text).not.toContain(ON.COINGECKO_API_KEY);
  });

  it('says pending, warming or no pools instead of showing zeros', async () => {
    let held: HeldActivity = { enabled: true, known: false, now: T0, snapshot: null };
    const { get } = await setup(() => held);
    const status = async () => (await get<MarketActivityResponse>(path(), ON)).body;
    // A mint the collector does not hold (outside the verified universe).
    expect(await status()).toMatchObject({ status: 'pending', activity: null, coverage: null, stale: false, collection: { state: 'unavailable', resumesAt: null } });
    held = { enabled: true, known: true, now: T0, snapshot: snapshot({ status: 'pending', pools: [], discoveredAt: null, discoveredPools: 0 }) };
    expect(await status()).toMatchObject({ status: 'pending', activity: null, coverage: null, collection: { state: 'queued', resumesAt: null } });
    // Why it is waiting, and until when, exactly as the collector reports it.
    held = { enabled: true, known: true, now: T0, snapshot: snapshot({ status: 'pending', pools: [], discoveredAt: null, discoveredPools: 0, pending: { state: 'allowance', resumesAt: T0 + 3_600_000 } }) };
    expect(await status()).toMatchObject({ status: 'pending', collection: { state: 'allowance', resumesAt: T0 + 3_600_000 } });
    held = { enabled: true, known: true, now: T0, snapshot: snapshot({ status: 'no_pools', pools: [], discoveredPools: 0, tokenVolume24h: null }) };
    expect(await status()).toMatchObject({ status: 'no_pools', activity: null, coverage: { trackedPools: 0, discoveredPools: 0, share: null, tokenVolume24h: null } });
    held = { enabled: true, known: true, now: F.response1h.generatedAt, snapshot: snapshot({ status: 'warming' }) };
    expect(await status()).toMatchObject({ status: 'warming', stale: false, activity: { pools: 61 } });
    // No token-level reference: the coverage share is unknown, not 100 %.
    held = { enabled: true, known: true, now: F.response1h.generatedAt, snapshot: snapshot({ tokenVolume24h: null }) };
    expect((await status()).coverage).toMatchObject({ tokenVolume24h: null, share: null, trackedPools: 61 });
    // Figures older than two slow refresh rounds are marked.
    held = { enabled: true, known: true, now: F.response1h.activity!.asOf!.oldest + ACTIVITY_STALE_MS + 1, snapshot: snapshot() };
    expect(await status()).toMatchObject({ status: 'ok', stale: true });
  });

  it('validates its input and is rate-limited and cached like the other asset routes', async () => {
    const { asked, get } = await setup(() => ({ enabled: true, known: true, now: T0, snapshot: snapshot() }));
    expect((await get(path(addr('ma-not-an-asset')), ON)).status).toBe(404);
    expect((await get(path('not-a-mint'), ON)).status).toBe(400);
    expect((await get(path(MINT, '?timeframe=2h'), ON)).status).toBe(400);
    expect(asked).toEqual([]);

    expect(HEAVY_PATH.test(`/api/assets/${MINT}/activity`)).toBe(true);
    expect(OWNER_PATH.test(`/api/assets/${MINT}/activity`)).toBe(false);
    expect(rateLimitBucket(`/api/assets/${MINT}/activity`, false)).toBe('heavy');
    expect(HEAVY_PATH.test(`/api/assets/${MINT}/activity/x`)).toBe(false);
    expect(CACHE_PARAMS.activity).toEqual(['timeframe']);
    const base = `https://solume.fun/api/assets/${MINT}/activity`;
    expect(cacheKeyUrl(`${base}?junk=1&timeframe=6h&utm_source=x`, CACHE_PARAMS.activity)).toBe(`${base}?timeframe=6h`);
  });
});

describe('discovery order and passive monitoring', () => {
  it('orders the listed assets by trading, not by mint address', () => {
    const [A, B, C, D] = ['Xs-busy', 'AAA-quiet', 'MMM-day-only', 'BBB-unknown'];
    const volume = new Map<string, { '1h'?: number | null; '24h'?: number | null }>([
      [A, { '1h': 90_000, '24h': 2_000_000 }],
      [B, { '1h': 10, '24h': 500 }],
      [C, { '1h': null, '24h': 40_000 }],
    ]);
    expect(byTradingActivity([B, D, C, A], (m) => volume.get(m))).toEqual([A, B, C, D]);
    // Nothing known yet (a first start): the stable order by mint.
    expect(byTradingActivity([C, A, B], () => null)).toEqual([B, C, A]);
  });

  it('first discovers in the order given, so the busiest asset is not left to the end', async () => {
    const { cg, service, settle } = rig();
    const mints = ['a', 'b', 'c', 'd'].map((x) => addr(`order-${x}`));
    for (const m of mints) cg.setPools(m, [many(`o-${m.slice(0, 6)}`, 4, 'orca', 100, m)]);
    service.setUniverse(mints);
    service.setAssets([mints[3]!, mints[0]!, mints[2]!, mints[1]!]);
    await settle();
    expect(cg.of('token_pools').map((r) => mints.indexOf(r.ids[0]!))).toEqual([3, 0, 2, 1]);
  });

  it('with a rationed allowance and an order that keeps changing, every listed asset is discovered and none waits behind a failing one', async () => {
    // 150 calls for the day, released along the day: discovery gets a call now and then, never a full pass.
    const { cg, clock, service, settle } = rig({ dailyCap: 150, paceLead: 0.1 });
    const mints = Array.from({ length: 14 }, (_, i) => addr(`starve-${String(i).padStart(2, '0')}`));
    for (const m of mints) cg.setPools(m, [many(`s-${m.slice(0, 8)}`, 2, 'orca', 50, m)]);
    const broken = mints[0]!; // the busiest asset's search fails all day
    cg.failing.add(broken);
    service.setUniverse(mints);
    // Trading volume: asset i trades 1,000 x (14 - i) with a swing that reshuffles neighbours every ten minutes.
    const volume = (round: number) => (m: string) => ({ '1h': 1_000 * (14 - mints.indexOf(m)) + ((mints.indexOf(m) * 7 + round * 5) % 11) * 300, '24h': null });
    const pending = () => mints.filter((m) => service.snapshot(m).status === 'pending');
    let doneAtMinute: number | null = null;
    for (let minute = 0; minute < 24 * 60; minute++) {
      if (minute % 10 === 0) service.setAssets(byTradingActivity(mints, volume(minute / 10)));
      await settle();
      if (doneAtMinute === null && pending().length <= 1) doneAtMinute = minute;
      clock.t += 60_000;
    }
    // Everything but the failing asset has data, the quietest included; the failing one is still being retried.
    expect(pending()).toEqual([broken]);
    expect(doneAtMinute).not.toBeNull();
    const searched = cg.of('token_pools').map((r) => mints.indexOf(r.ids[0]!));
    expect(new Set(searched).size).toBe(14);
    expect(searched.filter((i) => i === 0).length).toBeGreaterThan(1);
    // The quietest was first searched before the day was half over, and the busy ones before it.
    const first = (i: number) => searched.indexOf(i);
    expect(first(1)).toBeLessThan(first(13));
    expect(doneAtMinute!).toBeLessThan(12 * 60);
  });

  /** An hour of the collector with a monitor asking every asset's panel each five minutes. */
  async function hour(pattern: 'none' | 'burst' | 'repeat') {
    const { cg, clock, service, settle, budget } = rig();
    const mints = ['a', 'b', 'c'].map((x) => addr(`mon-${x}`));
    for (const m of mints) cg.setPools(m, [many(`m-${m.slice(0, 6)}`, 6, 'orca', 5_000, m)]);
    service.setUniverse(mints);
    service.setAssets(mints);
    await settle();
    for (let step = 0; step < 240; step++) {
      clock.t += 15_000;
      const s = step % 20;
      if (pattern !== 'none' && s === 0) for (const m of mints) for (let k = 0; k < 3; k++) service.watch(m, 'monitor'); // three windows at once
      if (pattern === 'repeat' && s === 1) for (const m of mints) service.watch(m, 'monitor'); // again 15 s later: an opened panel
      await settle();
    }
    return { calls: cg.requests.length, watch: budget.stats().byLane.watch ?? 0, order: cg.of('token_pools').map((r) => r.ids[0]) };
  }

  it('a monitor that asks each asset in one burst per round costs no call and changes no order', async () => {
    const none = await hour('none');
    const burst = await hour('burst');
    const repeat = await hour('repeat');
    expect(burst.calls).toBe(none.calls);
    expect(burst.watch).toBe(0);
    expect(burst.order).toEqual(none.order);
    // The pattern the first monitor used: a second request 15 s later opens the panels and is paid for.
    expect(repeat.watch).toBeGreaterThan(0);
    expect(repeat.calls).toBeGreaterThan(none.calls);
  });
});

// ---- Discovery under a short budget (the evening stall of 11 and 12 December 2026) ---------------

describe('CoinGecko call budget: room for several calls in a row', () => {
  const DAY = '2026-12-05';
  const at = (used: number, byLane: Partial<Record<CallLane, number>>, dailyCap = 1_000) => {
    const budget = new CallBudget({ dailyCap, now: () => T0, ratePerSec: 1_000, burst: 1_000, sleep: async () => undefined, paceLead: 1 });
    budget.restore({ day: DAY, used, byLane, byEndpoint: {} });
    return budget;
  };

  it('tests every limit as it will stand before the last call, and asks nothing new of a single call', () => {
    // Under the 85 % ceiling: four more calls end below it, five would not (and discovery is past its reserve).
    const free = at(846, { price: 346, discovery: 500 });
    expect([1, 4, 5].map((n) => free.allows('discovery', n))).toEqual([true, true, false]);
    // Past the ceiling, on the reserve (8 % of 1,000): three calls are left of it.
    const reserve = at(900, { price: 823, discovery: 77 });
    expect([1, 2, 3, 4].map((n) => reserve.allows('discovery', n))).toEqual([true, true, true, false]);
    expect(reserve.blocked('discovery', 4)).not.toBeNull();
    // The reserve ends at 98 % of what is spendable, for a run of calls as for one.
    const late = at(978, { price: 968, discovery: 10 });
    expect([1, 2, 3].map((n) => late.allows('discovery', n))).toEqual([true, true, false]);
    // A lane with a daily share of its own (opened panels: 15 %).
    const readers = at(400, { price: 252, watch: 148 });
    expect([1, 2, 3].map((n) => readers.allows('watch', n))).toEqual([true, true, false]);
    // One call, or none named, is the rule as it always was.
    for (const b of [free, reserve, late, readers]) for (const lane of ['price', 'pools_hot', 'watch', 'crosscheck', 'discovery', 'pools_warm', 'usage'] as CallLane[]) {
      expect(b.allows(lane, 1)).toBe(b.allows(lane));
      expect(b.blocked(lane, 0)).toBe(b.blocked(lane));
    }
  });

  it('is never more permissive for more calls, and a run it allows is then granted call by call', async () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) >>> 0) / 4_294_967_296);
    for (let i = 0; i < 400; i++) {
      const used = Math.floor(rnd() * 1_000);
      const mine = Math.floor(rnd() * Math.min(used, 200));
      const lane = (['discovery', 'pools_warm', 'watch', 'crosscheck', 'pools_hot', 'price'] as CallLane[])[Math.floor(rnd() * 6)]!;
      const budget = at(used, { price: used - mine, [lane]: mine });
      let last = true;
      for (let n = 1; n <= 6; n++) {
        const ok = budget.allows(lane, n);
        if (ok) expect(last).toBe(true); // allowed for n means allowed for every smaller run
        last = ok;
      }
      const n = [5, 4, 3, 2, 1].find((k) => budget.allows(lane, k));
      if (!n) continue;
      for (let k = 0; k < n; k++) {
        await budget.acquire(lane);
        budget.succeeded(lane, 'x');
      }
    }
  });
});

describe('discovery when the budget is short', () => {
  const DAY = '2026-12-05';
  const CAP = 4_000;
  /** Pools of equal volume: 45 are read in three calls (20, 20, 5), 85 in five, 10 in one. */
  const asset = (label: string, pools: number) => {
    const mint = addr(`short-${label}`);
    return { mint, pages: (n = pools) => Array.from({ length: Math.ceil(n / 20) }, (_, p) => many(`sh-${label}-${p}`, Math.min(20, n - p * 20), 'orca', 100, mint)) };
  };
  /**
   * The evening as it was measured: the day's spend above 85 % of what the pace has released, so discovery lives on
   * its reserve (8 % of what is released), of which `room` calls are left now. The reserve grows as the day goes on:
   * here by one call every five minutes.
   */
  const squeeze = (budget: CallBudget, room: number) => {
    const line = CAP * budget.paceShare();
    const mine = Math.ceil(line * LANE_RESERVE.discovery!) - room;
    const used = Math.max(Math.floor(line * 0.96), budget.stats().used + 1);
    budget.restore({ day: DAY, used, byLane: { ...budget.stats().byLane, price: used - mine, discovery: mine }, byEndpoint: {} });
    expect([budget.allows('discovery', room), budget.allows('discovery', room + 1)]).toEqual([true, false]);
  };
  const short = () => rig({ dailyCap: CAP, paceLead: PACE_LEAD });
  type Rig = ReturnType<typeof short>;
  const searched = (r: Rig) => r.cg.of('token_pools').map((q) => q.ids[0]!);
  /** Let time pass in steps of 30 s, the collector working at each; returns the pool searches made meanwhile. */
  const pass = async (r: Rig, ms: number) => {
    const before = searched(r).length;
    for (let t = 0; t < ms; t += 30_000) {
      r.clock.t += 30_000;
      await r.settle();
    }
    return searched(r).slice(before);
  };
  /** Wait (at most three hours) until the lane has room for `calls`, without the collector running. */
  const untilRoom = (r: Rig, calls: number) => {
    for (let i = 0; i < 360 && !r.budget.allows('discovery', calls); i++) r.clock.t += 30_000;
    expect(r.budget.allows('discovery', calls)).toBe(true);
  };

  it('a refusal between two pages is not a failure: nothing backs off, nothing loops, and the next attempt waits for room for the pages it needs', async () => {
    const r = short();
    const big = asset('refused', 45);
    r.cg.setPools(big.mint, big.pages());
    r.service.setUniverse([big.mint]);
    r.service.setAssets([big.mint]);
    squeeze(r.budget, 2);
    await r.settle();
    // Never discovered, so nothing says it needs three calls: two are made, the third is refused.
    expect(searched(r)).toEqual([big.mint, big.mint]);
    expect(r.service.diagnostics()).toMatchObject({ discoveries: 0, discoveryFailures: 0, discoveryRefusals: 1 });
    const snap = r.service.snapshot(big.mint);
    expect(snap.status).toBe('pending');
    expect(snap.pending?.state).not.toBe('retrying');
    // The reserve releases a call every five minutes. Before the change each was spent on page 1 again; now none is
    // spent until there is room for three.
    expect(await pass(r, 9 * 60_000)).toEqual([]);
    untilRoom(r, 3);
    await r.settle();
    expect(searched(r).length).toBe(5);
    expect(r.service.snapshot(big.mint)).toMatchObject({ discoveredPools: 45 });
    expect(r.service.diagnostics()).toMatchObject({ discoveries: 1, discoveryFailures: 0, discoveryRefusals: 1 });
  });

  it('does not start a re-discovery the lane cannot finish, and completes it in one go once it can', async () => {
    const r = short();
    const big = asset('whole', 45);
    r.cg.setPools(big.mint, big.pages());
    r.service.setUniverse([big.mint]);
    r.service.setAssets([big.mint]);
    await r.settle();
    expect(searched(r).length).toBe(3);
    r.clock.t += ACTIVITY_TIMING.discoveryMs + 60_000;
    squeeze(r.budget, 2);
    // Room for two of the three pages it read last time: not one call is made for it.
    expect(await pass(r, 4 * 60_000)).toEqual([]);
    expect(r.service.diagnostics().discoveryRefusals).toBe(0);
    untilRoom(r, 3);
    const before = r.service.snapshot(big.mint).discoveredAt!;
    await r.settle();
    expect(searched(r).length).toBe(6);
    expect(r.service.snapshot(big.mint).discoveredAt!).toBeGreaterThan(before);
    expect(r.service.diagnostics()).toMatchObject({ discoveries: 2, discoveryFailures: 0, discoveryRefusals: 0 });
  });

  it('small assets wait with a large one first in line, but never longer than the hold; the large one then gets its turn', async () => {
    const r = short();
    const big = asset('head', 85);
    const smalls = ['s1', 's2', 's3'].map((x) => asset(x, 10));
    r.cg.setPools(big.mint, big.pages());
    for (const s of smalls) r.cg.setPools(s.mint, s.pages());
    r.service.setUniverse([big.mint, ...smalls.map((s) => s.mint)]);
    r.service.setAssets([big.mint]);
    await r.settle();
    r.clock.t += 60_000;
    r.service.setAssets([big.mint, ...smalls.map((s) => s.mint)]);
    await r.settle();
    expect(searched(r).length).toBe(5 + 3);
    // Six hours on all four are due, the large one the longest. One call of room, one more every five minutes.
    r.clock.t += ACTIVITY_TIMING.discoveryMs + 60_000;
    const due = r.clock.t;
    squeeze(r.budget, 1);
    const log: { mint: string; min: number }[] = [];
    let seen = searched(r).length;
    for (let t = 0; t < 90 * 60_000; t += 30_000) {
      r.clock.t += 30_000;
      await r.settle();
      for (const mint of searched(r).slice(seen)) log.push({ mint, min: (r.clock.t - due) / 60_000 });
      seen = searched(r).length;
    }
    const first = (mint: string) => log.find((x) => x.mint === mint)!.min;
    // Before the change the small assets took each call as it was released and the large one never read its five pages.
    // Now: nothing for the length of the hold (the room is saved for the large one)...
    expect(log[0]!.min).toBeGreaterThanOrEqual(ACTIVITY_TIMING.discoveryHoldMs / 60_000);
    // ...then one small asset, since five calls of room had not gathered: it was not held longer than the hold.
    expect(log[0]!.mint).toBe(smalls[0]!.mint);
    expect(log[0]!.min).toBeLessThanOrEqual(ACTIVITY_TIMING.discoveryHoldMs / 60_000 + 1);
    // The large one is read whole, in one run, before the hold would let a second small one pass.
    expect(log.filter((x) => x.mint === big.mint).length).toBe(5);
    expect(new Set(log.filter((x) => x.mint === big.mint).map((x) => x.min)).size).toBe(1);
    expect(first(big.mint)).toBeLessThan(first(smalls[1]!.mint));
    // Everything due was discovered, each small asset with one call; nothing failed and nothing was refused half-way.
    expect(log.length).toBe(5 + 3);
    expect(r.service.diagnostics()).toMatchObject({ discoveries: 8, discoveryFailures: 0, discoveryRefusals: 0 });
  });

  it('an asset that grew needs more pages than last time: read at once when there is room, and with a short budget never more than once per extra page for nothing', async () => {
    // With room: the longer discovery simply happens.
    const free = short();
    const a = asset('grew-free', 10);
    free.cg.setPools(a.mint, a.pages());
    free.service.setUniverse([a.mint]);
    free.service.setAssets([a.mint]);
    await free.settle();
    free.cg.setPools(a.mint, a.pages(45));
    free.clock.t += ACTIVITY_TIMING.discoveryMs + 60_000;
    await free.settle();
    expect(searched(free).length).toBe(1 + 3);
    expect(free.service.snapshot(a.mint)).toMatchObject({ discoveredPools: 45 });
    expect(free.service.diagnostics()).toMatchObject({ discoveryFailures: 0, discoveryRefusals: 0 });

    // On the reserve: it starts with room for the one page it needed, learns at each refusal how many it needs now,
    // and keeps showing what it holds meanwhile.
    const r = short();
    const b = asset('grew-short', 10);
    r.cg.setPools(b.mint, b.pages());
    r.service.setUniverse([b.mint]);
    r.service.setAssets([b.mint]);
    await r.settle();
    r.cg.setPools(b.mint, b.pages(45));
    r.clock.t += ACTIVITY_TIMING.discoveryMs + 60_000;
    squeeze(r.budget, 1);
    const made = await pass(r, 60 * 60_000);
    // 1 (refused at page 2) + 2 (refused at page 3) + 3 (complete): six calls, three of them for nothing, then no more.
    expect(made.length).toBe(6);
    expect(r.service.snapshot(b.mint)).toMatchObject({ discoveredPools: 45 });
    expect(r.service.diagnostics()).toMatchObject({ discoveries: 2, discoveryFailures: 0, discoveryRefusals: 2 });
    // The next re-discovery knows it needs three (and starts only with room for them: see the tests above).
    expect((r.service.exportState().assets[0] as unknown as { discoveryPages: number }).discoveryPages).toBe(3);
  });

  it('remembers across a restart how many pages an asset needs, and estimates it for state stored before the change', async () => {
    const first = short();
    const big = asset('stored', 45);
    first.cg.setPools(big.mint, big.pages());
    first.service.setUniverse([big.mint]);
    first.service.setAssets([big.mint]);
    await first.settle();
    const stored = structuredClone(first.service.exportState());
    expect((stored.assets[0] as unknown as { discoveryPages: number }).discoveryPages).toBe(3);
    for (const legacy of [false, true]) {
      const state = structuredClone(stored);
      if (legacy) delete (state.assets[0] as unknown as { discoveryPages?: number }).discoveryPages;
      const r = short();
      r.cg.setPools(big.mint, big.pages());
      r.service.setUniverse([big.mint]);
      expect(r.service.importState(state)).toBe(1);
      r.service.setAssets([big.mint]);
      r.clock.t += ACTIVITY_TIMING.discoveryMs + 60_000;
      squeeze(r.budget, 2);
      expect(await pass(r, 4 * 60_000)).toEqual([]);
      untilRoom(r, 3);
      await r.settle();
      expect(searched(r).length).toBe(3);
      expect(r.service.diagnostics()).toMatchObject({ discoveryFailures: 0, discoveryRefusals: 0 });
    }
  });

  it('a real failure still backs off as before, and a budget refusal on the first page costs nothing', async () => {
    const r = short();
    const a = asset('failing', 10);
    r.cg.setPools(a.mint, a.pages());
    r.cg.failing.add(a.mint);
    r.service.setUniverse([a.mint]);
    r.service.setAssets([a.mint]);
    await r.settle();
    expect(r.service.diagnostics()).toMatchObject({ discoveryFailures: 1, discoveryRefusals: 0 });
    expect(r.service.snapshot(a.mint).pending).toMatchObject({ state: 'retrying', resumesAt: r.clock.t + ACTIVITY_TIMING.discoveryRetryMs });
    // No room at all: no request is made, and no failure or refusal is counted.
    const none = short();
    const b = asset('no-room', 10);
    none.cg.setPools(b.mint, b.pages());
    none.service.setUniverse([b.mint]);
    none.service.setAssets([b.mint]);
    squeeze(none.budget, 1);
    await none.budget.acquire('discovery');
    none.budget.succeeded('discovery', 'x');
    expect(none.budget.allows('discovery')).toBe(false);
    await none.settle();
    expect(searched(none)).toEqual([]);
    expect(none.service.diagnostics()).toMatchObject({ discoveryFailures: 0, discoveryRefusals: 0 });
  });
});
