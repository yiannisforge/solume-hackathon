/**
 * Phase 2: LP Scores per venue. The same 65 / 25 / 10 formula on Meteora, Raydium and Orca,
 * each DEX its own percentile universe (never one cross-DEX distribution); scoreability
 * rules per venue and timeframe; best SOL / USDC per venue; sorts; filter and failure isolation;
 * research snapshots per venue.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssetListItem, AssetListResponse, AssetPoolsResponse } from '../src/shared/api-types';
import { LP_MIN_UNIVERSE_POOLS, LP_OVERALL, LP_WEIGHTS, bestByAssetQuote, bestByAssetVenueQuote, isScoreable, scoreByVenue as scoreByVenueStrict, scoreOverall, scoreUniverse as scoreUniverseStrict, type LpInput } from '../src/shared/lp-score';

/** Small fixtures: the production minimum percentile population (LP_MIN_UNIVERSE_POOLS) is tested separately. */
const scoreUniverse = (inputs: readonly LpInput[], family = 'meteora') => scoreUniverseStrict(inputs, family, 1);
const scoreByVenue = (inputs: readonly LpInput[]) => scoreByVenueStrict(inputs, 1);
import { AssetCard } from '../src/frontend/components/AssetCard';
import { LpVenues } from '../src/frontend/components/LpVenues';
import { lpTitle } from '../src/frontend/components/LpScore';
import { silentLogger } from '../src/worker/lib/log';
import { lpInputFor, type LiveDeps, type LivePool } from '../src/worker/live/core';
import { LP_RETAIN_MS, RANKING_PREFIX, decodeRankings, encodeRanking, type LpRanking } from '../src/worker/live/lp-rankings';
import { normalizeRaydiumPool } from '../src/worker/providers/pools/raydium-pools';
import { loadLiveUniverse } from '../src/worker/live/universe';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { buildResearchRows, sessionOpenFor, venueActivity } from '../src/worker/underlying/capture';
import { dexFamily as dexFamilyOf } from '../src/shared/eligibility';
import { bucketOf, pruneResearch, storeResearch } from '../src/worker/underlying/research';
import { UnderlyingService } from '../src/worker/underlying/service';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  dexApis,
  historyBuckets,
  liveCore,
  market,
  meteoraPoolJson,
  orcaPoolJson,
  pool,
  raydiumPoolJson,
  resetDb,
  rwaAsset,
  staticSource,
  testApp,
  testContext,
  type DexApiScript,
} from './helpers';

beforeEach(resetDb);

// ---- Pure scoring: one formula, one universe per DEX ---------------------------------------

const input = (address: string, dexId: string, volumeUsd: number | null, lpFeesUsd: number | null, liquidityUsd: number | null, quote: 'USDC' | 'SOL' = 'USDC', assetMint = 'A'): LpInput => ({
  address,
  assetMint,
  dexId,
  volumeUsd,
  lpFees: lpFeesUsd === null ? null : { usd: lpFeesUsd, source: 'onchain', estimated: false },
  liquidityUsd,
  quote,
});

describe('per-venue LP Score (pure)', () => {
  it('exact 45 / 20 / 25 / 10 weighting of the fee-efficiency, Vol/TVL, absolute-LP-fee and absolute-volume percentiles within one venue', () => {
    // Equal TVL: turnover ranks like volume (A < B < C); fee yield and absolute fees rank the other way (A > B > C).
    const ray = [input('A', 'raydium-clmm', 1_000, 30, 10_000), input('B', 'raydium-clmm', 2_000, 20, 10_000), input('C', 'raydium-cpmm', 3_000, 10, 10_000)];
    const s = scoreByVenue(ray);
    expect(LP_WEIGHTS).toEqual({ feeYield: 0.45, turnover: 0.2, fees: 0.25, volume: 0.1 });
    expect(s.get('A')).toMatchObject({ family: 'raydium', universe: 3, percentiles: { feeYield: 100, turnover: 0, fees: 100, volume: 0 }, score: 70, feeYield: 0.003, turnover: 0.1 });
    expect(s.get('B')).toMatchObject({ percentiles: { feeYield: 50, turnover: 50, fees: 50, volume: 50 }, score: 50 });
    expect(s.get('C')).toMatchObject({ percentiles: { feeYield: 0, turnover: 100, fees: 0, volume: 100 }, score: Math.round(0.2 * 100 + 0.1 * 100) });
    // The same inputs through the existing Meteora scorer give the same numbers: one formula.
    const met = scoreUniverse(ray.map((p) => ({ ...p, dexId: 'meteora' })));
    for (const a of ['A', 'B', 'C']) expect(met.get(a)!.score).toBe(s.get(a)!.score);
    expect(met.get('A')!.family).toBe('meteora');
  });

  it('absolute LP fees are the fourth component: with equal ratios, the pool that pays LPs more dollars scores higher; zero fees / zero volume stay score 0', () => {
    // Same fee efficiency (0.1 %) and same Vol/TVL (1x) on every pool; only the dollar size differs.
    const sized = Array.from({ length: 25 }, (_, i) => input(`p${i}`, 'orca', 1_000 * (i + 1), 1 * (i + 1), 1_000 * (i + 1)));
    const s = scoreByVenue(sized);
    expect(s.get('p24')!.percentiles).toMatchObject({ fees: 100, volume: 100 });
    expect(s.get('p0')!.percentiles).toMatchObject({ fees: 0, volume: 0 });
    // Ratios tie (every pool mid-rank 50), so the spread is exactly the 25 % + 10 % size components.
    expect(s.get('p24')!.score - s.get('p0')!.score).toBe(Math.round(0.25 * 100 + 0.1 * 100));
    // An idle scoreable pool (no volume, no fees) is score 0 with every percentile 0, and does not lift the others.
    const withIdle = scoreByVenue([...sized, input('idle', 'orca', 0, 0, 5_000)]);
    expect(withIdle.get('idle')).toMatchObject({ score: 0, percentiles: { feeYield: 0, turnover: 0, fees: 0, volume: 0 }, universe: 25 });
    expect(withIdle.get('p24')!.score).toBe(s.get('p24')!.score);
  });

  it('minimum percentile population: 19 traded pools publish nothing, 20 publish; per DEX and timeframe independently; the $100 floor is unchanged', () => {
    const pools = (family: string, n: number) => Array.from({ length: n }, (_, i) => input(`${family}${i}`, family === 'raydium' ? 'raydium-clmm' : family, 1_000 + i * 100, 2 + i * 0.1, 10_000));
    expect(LP_MIN_UNIVERSE_POOLS).toBe(20);
    // 19 active Raydium pools: no Raydium score at all (not even for the best of them); 20: every one scored.
    expect(scoreByVenueStrict(pools('raydium', 19)).size).toBe(0);
    const twenty = scoreByVenueStrict(pools('raydium', 20));
    expect(twenty.size).toBe(20);
    expect([...twenty.values()].every((x) => x.universe === 20 && x.family === 'raydium')).toBe(true);
    // Idle (zero-volume) scoreable pools do not count towards the population: 19 traded + 5 idle is still too few.
    const idle = Array.from({ length: 5 }, (_, i) => input(`idle${i}`, 'raydium-clmm', 0, 0, 10_000));
    expect(scoreByVenueStrict([...pools('raydium', 19), ...idle]).size).toBe(0);
    expect(scoreByVenueStrict([...pools('raydium', 20), ...idle]).size).toBe(25); // 20 ranked + 5 idle at 0
    // Nor do unscoreable pools (dust TVL, missing fees): 19 traded + a $99 pool + a pool without fees stay unpublished.
    expect(scoreByVenueStrict([...pools('raydium', 19), input('dust', 'raydium-clmm', 5_000, 10, 99), input('nofee', 'raydium-clmm', 5_000, null, 10_000)]).size).toBe(0);
    // Exactly at the floor a pool is scoreable and counts: 19 + one $100 pool = 20.
    expect(scoreByVenueStrict([...pools('raydium', 19), input('floor', 'raydium-clmm', 5_000, 10, 100)]).size).toBe(20);
    // Isolation: Raydium with 20 publishes while Orca with 19 and Meteora with 3 do not, in the same call.
    const mixed = scoreByVenueStrict([...pools('raydium', 20), ...pools('orca', 19), ...pools('meteora', 3)]);
    expect([...mixed.values()].map((x) => x.family)).toEqual(Array.from({ length: 20 }, () => 'raydium'));
    // The same Raydium pools score identically whether or not the small Orca / Meteora universes are present.
    for (const [a, sc] of twenty) expect(mixed.get(a)).toEqual(sc);
  });

  it('three separate universes: a pool on one DEX never moves a percentile on another; Meteora alone is unchanged', () => {
    const base = [
      input('m1', 'meteora', 1_000, 1, 10_000),
      input('m2', 'meteora-damm-v2', 4_000, 2, 10_000),
      input('r1', 'raydium-clmm', 500, 5, 10_000),
      input('r2', 'raydium-cpmm', 9_000, 1, 10_000),
      input('o1', 'orca', 2_000, 2, 10_000),
    ];
    const s = scoreByVenue(base);
    expect([...s.values()].map((x) => [x.family, x.universe])).toEqual([
      ['meteora', 2],
      ['meteora', 2],
      ['raydium', 2],
      ['raydium', 2],
      ['orca', 1],
    ]);
    expect(s.get('o1')!.score).toBe(50); // alone in its universe: mid-rank on every metric
    // Meteora scores equal the Meteora-only scorer (unchanged behaviour)…
    const meteoraOnly = scoreUniverse(base.filter((p) => p.dexId.startsWith('meteora')));
    for (const a of ['m1', 'm2']) expect(s.get(a)).toEqual(meteoraOnly.get(a));
    // …and do not move when Raydium / Orca pools with extreme figures are added (and vice versa).
    const extreme = [...base, input('r3', 'raydium-clmm', 10_000_000, 100_000, 10_000), input('o2', 'orca', 0.01, 0.0001, 10_000)];
    const s2 = scoreByVenue(extreme);
    for (const a of ['m1', 'm2']) expect(s2.get(a)).toEqual(s.get(a));
    expect(s2.get('r3')!.score).toBe(100);
    expect(s2.get('r1')!.score).not.toBe(s.get('r1')!.score); // its own venue did change
    expect(s2.get('o1')!.score).toBe(Math.round(0.45 * 100 + 0.2 * 100 + 0.25 * 100 + 0.1 * 100));
    // No cross-DEX distribution: a Raydium 100 and a Meteora 100 come from different populations.
    expect(new Set([...s2.values()].map((x) => x.family)).size).toBe(3);
  });

  it('scoreability per venue: TVL < $100, missing fees or missing volume exclude a pool from its own universe only', () => {
    const inputs = [
      input('ok', 'orca', 1_000, 1, 10_000),
      input('dust', 'orca', 1_000, 1, 99),
      input('nofee', 'orca', 1_000, null, 10_000),
      input('novol', 'orca', null, 1, 10_000),
      input('r', 'raydium-clmm', 1_000, 1, 10_000),
    ];
    expect(inputs.filter(isScoreable).map((p) => p.address)).toEqual(['ok', 'r']);
    const s = scoreByVenue(inputs);
    expect([...s.keys()]).toEqual(['ok', 'r']);
    expect(s.get('ok')!.universe).toBe(1);
  });

  it('best SOL and best USDC per venue: highest score of that venue and quote, never substituted across quotes or venues', () => {
    const inputs = [
      input('m-u', 'meteora', 1_000, 1, 10_000, 'USDC'),
      input('m-u2', 'meteora', 5_000, 9, 10_000, 'USDC'),
      input('r-s', 'raydium-clmm', 1_000, 1, 10_000, 'SOL'),
      input('r-s2', 'raydium-clmm', 100, 0.1, 10_000, 'SOL'),
      input('o-u', 'orca', 1_000, 1, 10_000, 'USDC'),
    ];
    const best = bestByAssetVenueQuote(inputs, scoreByVenue(inputs)).get('A')!;
    expect(best.meteora!.USDC!.address).toBe('m-u2');
    expect(best.meteora!.SOL).toBeUndefined();
    expect(best.raydium!.SOL!.address).toBe('r-s');
    expect(best.raydium!.USDC).toBeUndefined();
    expect(best.orca!.USDC!.address).toBe('o-u');
    expect(best.orca!.SOL).toBeUndefined();
  });
});

// ---- Fee inputs per venue -------------------------------------------------------------------

const livePool = (over: Partial<LivePool>): LivePool => ({
  address: 'p',
  dexId: 'raydium-clmm',
  source: 'pools:raydium',
  at: 1_000,
  missing: false,
  missingWindows: [],
  baseMint: 'ASSET',
  quoteMint: USDC,
  volume: { '5m': 100, '1h': 1_000, '6h': 5_000, '24h': 20_000 },
  fees: { '1h': { usd: 2.5, estimated: false }, '24h': { usd: 50, estimated: false } },
  windows: null,
  liquidityUsd: 10_000,
  basePriceUsd: 1,
  quotePriceUsd: 1,
  enrichment: { source: 'pools:raydium', status: 'ok', poolType: 'CLMM', binStep: null, feeInfo: { feeRatePct: 0.25, feeModel: 'fixed', variableFee: null, tickSpacing: 60, lpFeeShare: 0.84 }, metadata: {} },
  ...over,
});

describe('LP-attributable fee inputs per venue and timeframe', () => {
  it('Raydium short window: exact on-chain swap fees × LP share (protocol + fund excluded); warming / unverified / not monitored → no fee, no score', () => {
    const complete = lpInputFor(livePool({ windowStatus: { '1h': 'complete' } }), '1h')!;
    expect(complete.lpFees).toEqual({ usd: 2.5 * 0.84, source: 'onchain', estimated: false });
    expect(isScoreable(complete)).toBe(true);
    for (const st of ['warming', 'unverified'] as const) {
      const p = lpInputFor(livePool({ windowStatus: { '1h': st }, volume: { '5m': null, '1h': null, '6h': null, '24h': 20_000 }, fees: { '24h': { usd: 50, estimated: false } } }), '1h')!;
      expect(p.lpFees).toBeNull();
      expect(isScoreable(p)).toBe(false);
    }
    // Not monitored: no window status, no 1H figure from the API → never volume × rate.
    const unmonitored = lpInputFor(livePool({ volume: { '5m': null, '1h': null, '6h': null, '24h': 20_000 }, fees: { '24h': { usd: 50, estimated: false } } }), '1h')!;
    expect(unmonitored.lpFees).toBeNull();
    expect(isScoreable(unmonitored)).toBe(false);
  });

  it('a window whose fees are partly estimated is trusted only for a fixed-fee pool; dynamic / adaptive fees make it unscoreable', () => {
    const fixed = lpInputFor(livePool({ windowStatus: { '1h': 'complete' }, fees: { '1h': { usd: 2.5, estimated: true } } }), '1h')!;
    expect(fixed.lpFees).toMatchObject({ usd: 2.5 * 0.84, source: 'onchain', estimated: true });
    const adaptive = lpInputFor(
      livePool({
        dexId: 'orca',
        windowStatus: { '1h': 'complete' },
        fees: { '1h': { usd: 2.5, estimated: true } },
        enrichment: { source: 'pools:orca', status: 'ok', poolType: 'Whirlpool', binStep: null, feeInfo: { feeRatePct: 0.3, feeModel: 'dynamic', variableFee: 'adaptive', tickSpacing: 64, lpFeeShare: 0.87 }, metadata: {} },
      }),
      '1h',
    )!;
    expect(adaptive.lpFees).toBeNull();
  });

  it('Orca: a complete window carries the exact emitted lp_fee (no share applied); 24H from the protocol API × LP share; an unknown LP share → no fee', () => {
    const orca = livePool({ dexId: 'orca', enrichment: { source: 'pools:orca', status: 'ok', poolType: 'Whirlpool', binStep: null, feeInfo: { feeRatePct: 0.04, feeModel: 'fixed', variableFee: null, tickSpacing: 4, lpFeeShare: 0.87 }, metadata: {} } });
    // The collector marks Orca windows as LP-attributed: the figure is used as emitted, not × 0.87.
    expect(lpInputFor({ ...orca, windowStatus: { '1h': 'complete' }, windowLpAttributed: true }, '1h')!.lpFees).toEqual({ usd: 2.5, source: 'onchain', estimated: false });
    // Exact LP fee needs no LP share at all.
    const exactNoShare = { ...orca, windowStatus: { '1h': 'complete' as const }, windowLpAttributed: true, enrichment: { ...orca.enrichment!, feeInfo: { ...orca.enrichment!.feeInfo, lpFeeShare: null } } };
    expect(lpInputFor(exactNoShare, '1h')!.lpFees).toEqual({ usd: 2.5, source: 'onchain', estimated: false });
    expect(lpInputFor(orca, '24h')!.lpFees).toEqual({ usd: 50 * 0.87, source: 'native', estimated: false });
    const noShare = livePool({ windowStatus: { '1h': 'complete' }, enrichment: { source: 'pools:raydium', status: 'ok', poolType: 'CPMM', binStep: null, feeInfo: { feeRatePct: 0.25, feeModel: 'fixed', variableFee: null, tickSpacing: null, lpFeeShare: null }, metadata: {} } });
    expect(lpInputFor(noShare, '1h')!.lpFees).toBeNull();
    expect(lpInputFor(noShare, '24h')!.lpFees).toBeNull();
  });

  it('Raydium CPMM with a creator fee: the API LP share stays the trade-fee split, 24H volumeFee is the trade-fee bucket, no volume × rate estimate; creator fee never raises the score', () => {
    const creator = normalizeRaydiumPool({ ...raydiumPoolJson({ id: 'cp-creator', mintA: 'ASSET', symA: 'A', mintB: USDC, symB: 'USDC', feeRate: 0.0125, dayVolume: 100_000, tvl: 50_000 }), type: 'Standard', programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', launchMigratePool: true, config: { tradeFeeRate: 2_500, protocolFeeRate: 120_000, fundFeeRate: 40_000, creatorFeeRate: 10_000 }, day: { volume: 100_000, volumeFee: 250 } }, 1)!;
    const plain = normalizeRaydiumPool({ ...raydiumPoolJson({ id: 'cp-plain', mintA: 'ASSET', symA: 'A', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 100_000, tvl: 50_000 }), type: 'Standard', programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C', launchMigratePool: false, config: { tradeFeeRate: 2_500, protocolFeeRate: 120_000, fundFeeRate: 40_000, creatorFeeRate: 0 }, day: { volume: 100_000, volumeFee: 250 } }, 1)!;
    expect(creator.dexId).toBe('raydium-cpmm');
    expect(creator.enrichment?.feeInfo).toMatchObject({ lpFeeShare: 0.84, feeModel: null }); // share known; swapper rate 1.25 % is not an LP-fee rate → no estimate
    expect(plain.enrichment?.feeInfo).toMatchObject({ lpFeeShare: 0.84, feeModel: 'fixed' });
    expect(creator.market?.fees?.['24h']).toEqual({ usd: 250, estimated: false }); // the trade-fee bucket (0.25 % of volume), creator fee not in it
    // Same trade-fee basis → identical 24H LP inputs and identical scores, creator fee or not.
    const toLive = (p: typeof creator): LivePool => livePool({ address: p.address, dexId: p.dexId, volume: { '5m': null, '1h': null, '6h': null, '24h': 100_000 }, fees: { '24h': { usd: 250, estimated: false } }, liquidityUsd: 50_000, enrichment: p.enrichment ?? null });
    const inputs = [lpInputFor(toLive(creator), '24h')!, lpInputFor(toLive(plain), '24h')!];
    expect(inputs[0]!.lpFees).toEqual({ usd: 250 * 0.84, source: 'native', estimated: false });
    expect(inputs[0]!.lpFees).toEqual(inputs[1]!.lpFees);
    const s = scoreByVenue(inputs);
    expect(s.get('cp-creator')!.score).toBe(s.get('cp-plain')!.score);
    expect(s.get('cp-creator')!.lpFeesUsd).toBe(210);
    // On-chain: a complete CPMM window's trade fee × share; the creator bucket is excluded at the event level (turnover tests).
    expect(lpInputFor({ ...toLive(creator), volume: { '5m': null, '1h': 1_000, '6h': null, '24h': 100_000 }, fees: { '1h': { usd: 2.5, estimated: false } }, windowStatus: { '1h': 'complete' } }, '1h')!.lpFees).toEqual({ usd: 2.5 * 0.84, source: 'onchain', estimated: false });
  });

  it('an explicit zero volume is scoreable (idle: score 0) while an unavailable volume is not scoreable', () => {
    const idle = lpInputFor(livePool({ volume: { '5m': null, '1h': null, '6h': null, '24h': 0 }, fees: { '24h': { usd: 0, estimated: false } } }), '24h')!;
    expect(isScoreable(idle)).toBe(true);
    const unavailable = lpInputFor(livePool({ volume: { '5m': null, '1h': null, '6h': null, '24h': null }, fees: { '24h': { usd: 0, estimated: false } } }), '24h')!;
    expect(isScoreable(unavailable)).toBe(false);
    const s = scoreByVenue([idle, unavailable, lpInputFor(livePool({ address: 'busy' }), '24h')!]);
    expect(s.get('p')!.score).toBe(0);
    expect(s.get('p')!.universe).toBe(1); // idle pools are not in the ranked population
    expect(s.has('p') && !s.has('unavailable')).toBe(true);
  });

  it('Meteora inputs are untouched: native LP fees as reported, no LP-share scaling', () => {
    const m = livePool({ dexId: 'meteora', enrichment: null });
    expect(lpInputFor(m, '1h')!.lpFees).toEqual({ usd: 2.5, source: 'native', estimated: false });
  });
});

// ---- Live service + API ---------------------------------------------------------------------

const NVDAX = addr('lpv-NVDAx');
const TTWO = addr('lpv-TTWO');
const M_USDC = addr('lpv-m-usdc');
const M_SOL = addr('lpv-m-sol');
const R_USDC = addr('lpv-r-usdc');
const R_SOL = addr('lpv-r-sol');
const R_SOL_SMALL = addr('lpv-r-sol-small');
const O_USDC = addr('lpv-o-usdc');
const T_M_USDC = addr('lpv-t-m-usdc');
const T_R_USDC = addr('lpv-t-r-usdc');
const T_O_SOL = addr('lpv-t-o-sol');

type Windows = NonNullable<LiveDeps['windows']>;
/** Complete on-chain windows per pool (1h volume given; 5m = /12, 6h = ×5; fees 0.25 % of volume, exact). */
const complete =
  (perPool: Record<string, number>, warming: string[] = []): Windows =>
  (address, now) => {
    const v = perPool[address];
    if (v === undefined) return null;
    if (warming.includes(address)) return { at: now - 2_000, volume: {}, fees: {}, status: { '5m': 'warming', '1h': 'warming', '6h': 'warming' }, observed: { '1h': 38 * 60_000, '6h': 2 * 3_600_000 + 12 * 60_000, '5m': 60_000 } };
    const fee = (x: number) => ({ usd: x * 0.0025, estimated: false });
    // Orca pools: the collector hands over the exact lp_fee (already LP-attributable).
    const lpAttributed = address === O_USDC || address === T_O_SOL;
    return { at: now - 2_000, volume: { '5m': v / 12, '1h': v, '6h': v * 5 }, fees: { '5m': fee(v / 12), '1h': fee(v), '6h': fee(v * 5) }, status: { '5m': 'complete', '1h': 'complete', '6h': 'complete' }, lpAttributed };
  };

/**
 * Two assets. NVDAx: Meteora USDC + SOL, Raydium CLMM USDC (big) + two SOL, Orca USDC.
 * TTWO: Meteora USDC, Raydium USDC, Orca SOL. Raydium LP share 0.84, Orca 0.87.
 */
async function seed(opts: { windows?: Windows; script?: Partial<DexApiScript>; vars?: Record<string, string>; now?: () => number; minUniverse?: number; pendingMax?: number; saveRanking?: LiveDeps['saveRanking']; request?: boolean } = {}) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NVDAX, 'NVDAx'), rwaAsset(TTWO, 'TTWO')])] });
  await syncRwaSources(ctx);
  const P = (address: string, mint: string, sym: string, quote: string, dexId: string, v24: number) => pool(address, { mint, symbol: sym }, { mint: quote, symbol: quote === USDC ? 'USDC' : 'SOL' }, dexId, market({ '24h': v24 }));
  await ingestPools(
    ctx,
    [
      P(M_USDC, NVDAX, 'NVDAx', USDC, 'meteora', 300_000),
      P(M_SOL, NVDAX, 'NVDAx', WSOL, 'meteora', 40_000),
      P(R_USDC, NVDAX, 'NVDAx', USDC, 'raydium-clmm', 1_690_000),
      P(R_SOL, NVDAX, 'NVDAx', WSOL, 'raydium-clmm', 409_000),
      P(R_SOL_SMALL, NVDAX, 'NVDAx', WSOL, 'raydium-clmm', 26_000),
      P(O_USDC, NVDAX, 'NVDAx', USDC, 'orca', 814_000),
      P(T_M_USDC, TTWO, 'TTWO', USDC, 'meteora', 100_000),
      P(T_R_USDC, TTWO, 'TTWO', USDC, 'raydium-clmm', 50_000),
      P(T_O_SOL, TTWO, 'TTWO', WSOL, 'orca', 20_000),
    ],
    { via: 'reconciliation', backfill: () => true },
  );
  await recomputeSummaries(ctx, [NVDAX, TTWO]);
  const tokens = new FakeTokenProvider();
  tokens.set(NVDAX, { '5m': 5_000, '1h': 100_000, '6h': 600_000, '24h': 3_500_000 }, 190);
  tokens.set(TTWO, { '5m': 500, '1h': 10_000, '6h': 60_000, '24h': 350_000 }, 205);
  const script: DexApiScript = {
    dlmm: {
      [NVDAX]: [
        meteoraPoolJson({ address: M_USDC, x: NVDAX, xSymbol: 'NVDAx', y: USDC, ySymbol: 'USDC', volume: { '30m': 6_000, '1h': 12_000, '12h': 150_000, '24h': 300_000 }, binStep: 10, baseFeePct: 0.1, tvl: 500_000 }),
        meteoraPoolJson({ address: M_SOL, x: NVDAX, xSymbol: 'NVDAx', y: WSOL, ySymbol: 'SOL', volume: { '30m': 1_000, '1h': 2_000, '12h': 20_000, '24h': 40_000 }, binStep: 20, baseFeePct: 0.2, tvl: 60_000 }),
      ],
      [TTWO]: [meteoraPoolJson({ address: T_M_USDC, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '30m': 2_000, '1h': 4_000, '12h': 50_000, '24h': 100_000 }, binStep: 10, baseFeePct: 0.1, tvl: 20_000 })],
    },
    raydium: [
      raydiumPoolJson({ id: R_USDC, mintA: NVDAX, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 0.001, dayVolume: 1_690_000, tvl: 3_100_000, tickSpacing: 10 }),
      raydiumPoolJson({ id: R_SOL, mintA: WSOL, symA: 'WSOL', mintB: NVDAX, symB: 'NVDAx', feeRate: 0.0025, dayVolume: 409_000, tvl: 262_000 }),
      raydiumPoolJson({ id: R_SOL_SMALL, mintA: NVDAX, symA: 'NVDAx', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 26_000, tvl: 113_000 }),
      raydiumPoolJson({ id: T_R_USDC, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 50_000, tvl: 10_000 }),
    ],
    orca: [
      orcaPoolJson({ address: O_USDC, mintA: NVDAX, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 400, adaptive: false, tvl: 317_000, volume24h: 814_000, fees24h: 3_256 }),
      orcaPoolJson({ address: T_O_SOL, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'SOL', feeRate: 3000, adaptive: false, tvl: 5_000, volume24h: 20_000, fees24h: 60 }),
    ],
    history: {
      [M_USDC]: historyBuckets(Date.now(), { volume: 1_000, fees: 1 }),
      [M_SOL]: historyBuckets(Date.now(), { volume: 100, fees: 0.2 }),
      [T_M_USDC]: historyBuckets(Date.now(), { volume: 300, fees: 0.3 }),
    },
    ...opts.script,
  };
  const calls: string[] = [];
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), awaitBackground: true, ...(opts.windows ? { windows: opts.windows } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.minUniverse ? { lpMinUniverse: opts.minUniverse } : {}), ...(opts.pendingMax !== undefined ? { lpPendingMax: opts.pendingMax } : {}), ...(opts.saveRanking ? { saveRanking: opts.saveRanking } : {}) });
  const families = opts.vars?.LIVE_DEX_SCOPE === 'meteora' ? ['meteora'] : undefined;
  core.setUniverse(await loadLiveUniverse(env.DB, families));
  const api = testApp(core, { LIVE_DEX_SCOPE: 'tracked', ...opts.vars });
  // First use activates the universes (request: false — no user session at all); one background pass ranks them.
  if (opts.request !== false) await api<AssetListResponse>('/api/assets?timeframe=1h&limit=1');
  await core.tick();
  return { ctx, core, api, calls, script, tokens };
}

const ALL_WINDOWS = { [R_USDC]: 60_000, [R_SOL]: 20_000, [R_SOL_SMALL]: 1_000, [O_USDC]: 30_000, [T_R_USDC]: 4_000, [T_O_SOL]: 2_000 };

describe('per-venue LP Scores through the API', () => {
  it('1H: Raydium pools rank among Raydium pools, Orca among Orca, Meteora among Meteora; the Meteora scores equal the Meteora-only run', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(res.lpReadyByVenue).toEqual({ meteora: true, raydium: true, orca: true });
    const by = new Map(res.pools.map((p) => [p.address, p]));
    // Raydium: 4 scoreable Raydium pools across both assets (3 NVDAx + 1 TTWO) form the universe.
    for (const a of [R_USDC, R_SOL, R_SOL_SMALL]) expect(by.get(a)!.lp).toMatchObject({ family: 'raydium', universe: 4, feeSource: 'onchain' });
    expect(by.get(O_USDC)!.lp).toMatchObject({ family: 'orca', universe: 2, feeSource: 'onchain' });
    // Orca: the exact emitted lp_fee is the score input and the displayed fee (no × 0.87); the row says so.
    expect(by.get(O_USDC)!.lp!.lpFeesUsd).toBeCloseTo(30_000 * 0.0025, 9);
    expect(by.get(O_USDC)!.fees['1h']!.usd).toBeCloseTo(30_000 * 0.0025, 9);
    expect(by.get(O_USDC)!.lpFeeExact).toEqual(['5m', '1h', '6h']);
    expect(by.get(R_USDC)!.lpFeeExact).toEqual([]);
    for (const a of [M_USDC, M_SOL]) expect(by.get(a)!.lp).toMatchObject({ family: 'meteora', universe: 3, feeSource: 'native' });
    // Exact inputs: on-chain total fees × LP share; TVL current; fee efficiency and Vol/TVL from them.
    const r = by.get(R_USDC)!.lp!;
    expect(r.volumeUsd).toBe(60_000);
    expect(r.lpFeesUsd).toBeCloseTo(60_000 * 0.0025 * 0.84, 6);
    expect(r.liquidityUsd).toBe(3_100_000);
    expect(r.feeYield).toBeCloseTo(r.lpFeesUsd / r.liquidityUsd, 12);
    expect(r.turnover).toBeCloseTo(60_000 / 3_100_000, 12);
    expect(Math.abs(r.score - (0.45 * r.percentiles.feeYield + 0.2 * r.percentiles.turnover + 0.25 * r.percentiles.fees + 0.1 * r.percentiles.volume))).toBeLessThanOrEqual(1.5); // percentiles are shown rounded
    // Meteora scores are identical with and without any Raydium / Orca window (separate universes).
    await resetDb();
    const plain = await (await seed()).api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const score = (x: AssetPoolsResponse, a: string) => x.pools.find((p) => p.address === a)!.lp;
    for (const a of [M_USDC, M_SOL]) expect(score(plain, a)).toEqual(score(res, a));
    for (const a of [R_USDC, O_USDC]) {
      expect(score(plain, a)).toBeNull();
      expect(plain.pools.find((p) => p.address === a)!.lpReason).toContain('short-window data not currently monitored');
    }
  });

  it('cards expose the best SOL / USDC score per venue; headline tiles and the existing sorts stay Meteora; per-venue sorts rank by that venue only', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpReadyByVenue).toEqual({ meteora: true, raydium: true, orca: true });
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    expect(nv.bestLpUsdc!.family).toBe('meteora');
    expect(nv.bestLpUsdc!.address).toBe(M_USDC);
    const venues = Object.fromEntries(nv.lpVenues.map((v) => [v.family, v]));
    expect(venues.meteora!.usdc!.address).toBe(M_USDC);
    expect(venues.meteora!.usdc!.lp).toEqual(nv.bestLpUsdc!.lp);
    expect(venues.meteora!.sol!.address).toBe(M_SOL);
    expect(venues.raydium!.usdc!.address).toBe(R_USDC);
    expect([R_SOL, R_SOL_SMALL]).toContain(venues.raydium!.sol!.address);
    expect(venues.raydium!.sol!.lp.family).toBe('raydium');
    expect(venues.orca!.usdc!.address).toBe(O_USDC);
    expect(venues.orca!.sol).toBeNull(); // no SOL-quoted Orca pool: never substituted by the USDC one
    const tt = list.items.find((a) => a.mint === TTWO)!;
    expect(Object.fromEntries(tt.lpVenues.map((v) => [v.family, [v.sol?.address ?? null, v.usdc?.address ?? null]]))).toEqual({ meteora: [null, T_M_USDC], raydium: [null, T_R_USDC], orca: [T_O_SOL, null] });
    // Sorts: lp_usdc (Meteora) unchanged; lp_usdc_raydium ranks by the Raydium USDC score; lp_sol_orca puts the asset with an Orca SOL pool first.
    const order = async (sort: string) => (await api<AssetListResponse>(`/api/assets?timeframe=1h&sort=${sort}`)).items.map((a) => a.mint);
    const metUsdc = (a: AssetListItem) => a.bestLpUsdc!.lp.score;
    const byMet = [nv, tt].sort((a, b) => metUsdc(b) - metUsdc(a)).map((a) => a.mint);
    expect(await order('lp_usdc')).toEqual(byMet);
    const rayUsdc = (a: AssetListItem) => a.lpVenues.find((v) => v.family === 'raydium')!.usdc!.lp.score;
    const byRay = [nv, tt].sort((a, b) => rayUsdc(b) - rayUsdc(a) || a.symbol.localeCompare(b.symbol)).map((a) => a.mint);
    expect(await order('lp_usdc_raydium')).toEqual(byRay);
    expect(await order('lp_sol_orca')).toEqual([TTWO, NVDAX]); // NVDAx has no Orca SOL pool → null → last
  });

  it('unscoreable Raydium / Orca pools say exactly why: warming (with progress), not monitored, dust TVL, unknown LP share', async () => {
    // 1 of this fixture's 4 Raydium pools warming is 25 % pending: allowed here to see the pool's own reason (production: ≤ 10 %).
    const { api } = await seed({ windows: complete(ALL_WINDOWS, [R_SOL]), pendingMax: 0.5 });
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const by = new Map(res.pools.map((p) => [p.address, p]));
    expect(by.get(R_SOL)!.lp).toBeNull();
    expect(by.get(R_SOL)!.lpReason).toContain('still warming up');
    expect(by.get(R_SOL)!.warmingObservedMs).toEqual({ '1h': 38 * 60_000, '6h': 2 * 3_600_000 + 12 * 60_000, '5m': 60_000 });
    // The warming pool is outside the Raydium universe: 3 scoreable Raydium pools remain.
    expect(by.get(R_USDC)!.lp!.universe).toBe(3);
    // Dust TVL on Orca (TTWO / SOL TVL $5k → make it $50 via the API): not scoreable, with the reason.
    await resetDb();
    const dust = await seed({ windows: complete(ALL_WINDOWS), script: { orca: [orcaPoolJson({ address: O_USDC, mintA: NVDAX, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 400, adaptive: false, tvl: 317_000, volume24h: 814_000, fees24h: 3_256 }), orcaPoolJson({ address: T_O_SOL, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'SOL', feeRate: 3000, adaptive: false, tvl: 50, volume24h: 20_000, fees24h: 60 })] } });
    const t = await dust.api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const o = t.pools.find((p) => p.address === T_O_SOL)!;
    expect(o.lp).toBeNull();
    expect(o.lpReason).toContain('under $100 of liquidity');
    // A LaunchLab-migrated CPMM pool (creator fee on top of the trade fee): the creator bucket never enters the basis,
    // the trade fee's LP share is known (84 %), so the pool is scored like any other; the swapper's 1.25 % rate is not estimated from.
    await resetDb();
    const launch = await seed({ windows: complete(ALL_WINDOWS), script: { raydium: [{ ...raydiumPoolJson({ id: T_R_USDC, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 0.0125, dayVolume: 50_000, tvl: 10_000 }), launchMigratePool: true, config: { tradeFeeRate: 2_500, protocolFeeRate: 120_000, fundFeeRate: 40_000, creatorFeeRate: 10_000 }, day: { volume: 50_000, volumeFee: 125 } }] } });
    const l = await launch.api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const lr = l.pools.find((p) => p.address === T_R_USDC)!;
    expect(lr.lpFeeShare).toBeCloseTo(0.84, 9);
    expect(lr.fees['1h']!.usd).toBeCloseTo(4_000 * 0.0025 * 0.84, 9); // on-chain trade fee × LP share
    expect(lr.lp).toMatchObject({ family: 'raydium', feeSource: 'onchain' });
    expect(lr.lp!.lpFeesUsd).toBeCloseTo(4_000 * 0.0025 * 0.84, 9);
    expect(lr.lpReason).toBeNull();
    // An unknown LP share (no fee config at all) still means no fee and no score.
    await resetDb();
    const noCfg = await seed({ windows: complete(ALL_WINDOWS), script: { raydium: [{ ...raydiumPoolJson({ id: T_R_USDC, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 50_000, tvl: 10_000 }), config: null }] } });
    const n = await noCfg.api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const nr = n.pools.find((p) => p.address === T_R_USDC)!;
    expect(nr.fees['1h']).toBeNull();
    expect(nr.lp).toBeNull();
    expect(nr.lpReason).toContain('LP share of the swap fee is unknown');
  });

  it('24H: Raydium / Orca scored from the protocol API aggregates × LP share (provenance native), no local observation needed', async () => {
    const { api } = await seed();
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=24h`);
    const by = new Map(res.pools.map((p) => [p.address, p]));
    const r = by.get(R_USDC)!;
    expect(r.windowSource['24h']).toBe('api');
    expect(r.lp).toMatchObject({ family: 'raydium', feeSource: 'native', volumeUsd: 1_690_000, liquidityUsd: 3_100_000 });
    expect(r.lp!.lpFeesUsd).toBeCloseTo(1_690_000 * 0.001 * 0.84, 6);
    const o = by.get(O_USDC)!;
    expect(o.lp).toMatchObject({ family: 'orca', feeSource: 'native', volumeUsd: 814_000 });
    expect(o.lp!.lpFeesUsd).toBeCloseTo(3_256 * 0.87, 6);
    expect(by.get(M_USDC)!.lp).toMatchObject({ family: 'meteora', feeSource: 'native', volumeUsd: 300_000 });
  });

  it('5M: Raydium / Orca score their rolling on-chain window while Meteora scores its last complete 5-minute bucket — honest per venue, never normalised', async () => {
    const { api, core } = await seed({ windows: complete(ALL_WINDOWS) });
    await api<AssetListResponse>('/api/assets?timeframe=5m');
    await core.tick();
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=5m`);
    const by = new Map(res.pools.map((p) => [p.address, p]));
    const r = by.get(R_USDC)!;
    expect(r.lp).toMatchObject({ family: 'raydium', volumeUsd: 5_000, feeSource: 'onchain' });
    expect(r.lp!.window).toMatchObject({ partial: true, buckets: 30 }); // rolling, 10-second buckets
    expect(r.windowSource['5m']).toBe('onchain');
    const m = by.get(M_USDC)!;
    expect(m.lp).toMatchObject({ family: 'meteora', volumeUsd: 1_000, feeSource: 'native' });
    expect(m.lp!.window).toMatchObject({ partial: false, buckets: 1 }); // the last complete 5-minute interval, as before
    expect(m.windowSource['5m']).toBe('meteora');
  });

  it('the DEX × quote selection is presentation plus universe membership, never a re-rank: identical scores whatever is selected', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(pools.pools.find((p) => p.address === R_USDC)!.lp).toEqual(nv.lpVenues.find((v) => v.family === 'raydium')!.usdc!.lp);
    // Every selection that still matches NVDAx returns byte-identical per-venue scores (same universes, same percentiles).
    const strip = (a: AssetListItem) => a.lpVenues.map((v) => ({ family: v.family, sol: v.sol?.lp.score ?? null, usdc: v.usdc?.lp.score ?? null }));
    for (const q of ['dex=raydium', 'dex=orca', 'dex=meteora,orca&quote=usdc', 'dex=raydium&quote=sol', 'quote=sol']) {
      const sel = await api<AssetListResponse>(`/api/assets?timeframe=1h&${q}`);
      const item = sel.items.find((a) => a.mint === NVDAX)!;
      expect(strip(item), q).toEqual(strip(nv));
      expect(item.bestLpUsdc?.lp, q).toEqual(nv.bestLpUsdc?.lp);
    }
    // Orca only: NVDAx has an Orca USDC pool, so it stays; the matrix has one Orca row and the pools block only Orca rows.
    const card = (dexes: ('meteora' | 'raydium' | 'orca')[]) => renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes }));
    const orca = card(['orca']);
    expect(orca).toContain('class="lp-matrix cols-2"');
    expect(orca).toContain('>ORCA<');
    expect(orca).not.toContain('>RAYDIUM<');
    expect(orca).toContain(`>${nv.lpVenues.find((v) => v.family === 'orca')!.usdc!.lp.score}<`);
    expect(orca).not.toContain('class="dex-tag dex-raydium"');
    const all = card(['meteora', 'raydium', 'orca']);
    for (const name of ['METEORA', 'RAYDIUM', 'ORCA']) expect(all).toContain(`>${name}<`);
    expect(all).toContain(`>${nv.lpVenues.find((v) => v.family === 'raydium')!.usdc!.lp.score}<`);
    expect(all).toContain('class="dex-tag dex-raydium"');
    // Orca + SOL: NVDAx has no Orca SOL pool, so it leaves the universe (server side), and the total follows.
    const none = await api<AssetListResponse>('/api/assets?timeframe=1h&dex=orca&quote=sol');
    expect(none.items.map((a) => a.mint)).not.toContain(NVDAX);
    expect(none.total).toBe(none.items.length);
    // Raydium + USDC: both assets have one; Meteora + SOL: NVDAx only; Orca + SOL: TTWO only (its Orca pool is SOL-quoted).
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium&quote=usdc')).items.map((a) => a.mint).sort()).toEqual([NVDAX, TTWO].sort());
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora&quote=sol')).items.map((a) => a.mint)).toEqual([NVDAX]);
    expect(none.items.map((a) => a.mint)).toEqual([TTWO]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora')).items.map((a) => a.mint).sort()).toEqual([NVDAX, TTWO].sort());
    // Default: every tracked DEX, both quotes.
    expect(list.items.map((a) => a.mint).sort()).toEqual([NVDAX, TTWO].sort());
    expect(list.total).toBe(2);
  });

  it('minimum LP fees: server-side on the live selected-timeframe LP-attributable figure, combined with DEX and quote; unavailable fees never qualify; scores unchanged', async () => {
    // 1H LP-attributable fees (complete windows, 0.25 % of volume): NVDAx Raydium USDC 126, Raydium SOL 42 and 2.1,
    // Orca USDC 75 (exact lp_fee), Meteora USDC 12, Meteora SOL 4; TTWO Raydium USDC 8.4, Orca SOL 5, Meteora USDC 4.
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const mints = async (q: string) => (await api<AssetListResponse>(`/api/assets?timeframe=1h&${q}`)).items.map((a) => a.mint).sort();
    expect(await mints('minFees=100')).toEqual([NVDAX]);
    expect(await mints('minFees=5')).toEqual([NVDAX, TTWO].sort());
    expect(await mints('minFees=10')).toEqual([NVDAX]); // TTWO's best is 8.4
    expect(await mints('minFees=5&dex=meteora')).toEqual([NVDAX]); // TTWO Meteora 4 < 5
    expect(await mints('minFees=5&dex=meteora&quote=sol')).toEqual([]); // NVDAx Meteora SOL 4
    expect(await mints('minFees=100&dex=orca')).toEqual([]); // Orca USDC 75
    expect(await mints('minFees=50&dex=orca')).toEqual([NVDAX]);
    expect(await mints('minFees=10&dex=raydium&quote=sol')).toEqual([NVDAX]); // 42
    expect(await mints('minFees=50&dex=raydium&quote=sol')).toEqual([]);
    expect(await mints('minFees=5&quote=sol')).toEqual([NVDAX, TTWO].sort()); // TTWO Orca SOL exactly 5 (>= passes)
    // Counts and pages follow the filtered set.
    const one = await api<AssetListResponse>('/api/assets?timeframe=1h&minFees=100');
    expect(one.total).toBe(1);
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&minFees=5&limit=1&offset=1&sort=symbol&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO]);
    // "Include assets without matching pools" lifts the floor for listing, as for the other pool rules.
    expect(await mints('minFees=5&quote=sol')).toEqual([NVDAX, TTWO].sort()); // TTWO Orca SOL exactly 5 (>= passes)
    // The card's top rows are the top QUALIFYING pools: with a $3 floor on Raydium SOL, the small SOL pool (2.1) is neither shown nor counted.
    const ray = (await api<AssetListResponse>('/api/assets?timeframe=1h&minFees=3&dex=raydium&quote=sol')).items.find((a) => a.mint === NVDAX)!;
    const rv = ray.venues.find((v) => v.family === 'raydium')!;
    expect(rv.sol!.address).toBe(R_SOL);
    expect(rv.usdc).toBeNull(); // USDC is not a selected quote
    expect(rv.otherCount).toBe(0);
    expect(ray.venues.find((v) => v.family === 'meteora')).toBeUndefined();
    // Scores are identical with and without the floor (the universe is never re-ranked by a filter).
    const plain = (await api<AssetListResponse>('/api/assets?timeframe=1h')).items.find((a) => a.mint === NVDAX)!;
    expect(ray.lpVenues).toEqual(plain.lpVenues);
    // A pool whose fee is unavailable (warming window) does not qualify even at $1.
    const warming = await seed({ windows: complete(ALL_WINDOWS, [T_R_USDC, T_O_SOL]) });
    expect((await warming.api<AssetListResponse>('/api/assets?timeframe=1h&minFees=1&dex=raydium,orca')).items.map((a) => a.mint)).toEqual([NVDAX]);
    // Validation: a negative or non-numeric floor is rejected.
    await api<unknown>('/api/assets?timeframe=1h&minFees=-1', 400);
    await api<unknown>('/api/assets?timeframe=1h&minFees=abc', 400);
  });

  it('production minimum population through the API: with the fixture’s 2–4 pools per DEX nothing is published, every — carries the reason, the population is reported, and the minimum-fee filter still works', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS), minUniverse: 20 });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpReadyByVenue).toEqual({ meteora: true, raydium: true, orca: true });
    expect(list.lpUniverseByVenue).toEqual({ meteora: 3, raydium: 4, orca: 2 });
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    expect(nv.bestLpSol).toBeNull();
    expect(nv.bestLpUsdc).toBeNull();
    for (const v of nv.lpVenues) expect(v).toMatchObject({ ready: true, sol: null, usdc: null });
    expect(nv.lpVenues.map((v) => [v.family, v.universe])).toEqual([
      ['meteora', 3],
      ['raydium', 4],
      ['orca', 2],
    ]);
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(pools.lpUniverseByVenue).toEqual({ meteora: 3, raydium: 4, orca: 2 });
    for (const p of pools.pools) {
      expect(p.lp).toBeNull();
      if ((p.liquidityUsd ?? 0) >= 100) expect(p.lpReason).toContain('Insufficient active pool universe');
    }
    expect(pools.pools.find((p) => p.address === R_USDC)!.lpReason).toBe(
      'Insufficient active pool universe: only 4 Raydium pools traded in the last 1H (20 needed), so no Raydium 1H LP Score is published rather than ranking within so small a population',
    );
    // The card says the same on its tiles and venue lines.
    const html = renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['raydium'] }));
    expect(html).toContain('Insufficient active pool universe: only 4 Raydium pools traded in the last 1H (20 needed)');
    const multi = renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }));
    expect(multi).toContain('only 2 Orca pools traded in the last 1H');
    // Scores are withheld, fees are not: the minimum-fee filter keeps working on the same live fee figures.
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&minFees=100')).items.map((a) => a.mint)).toEqual([NVDAX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&minFees=5')).total).toBe(2);
    // Sorting by a venue score with nothing published: a stable order, no crash.
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&sort=lp_usdc_raydium')).items.length).toBe(2);
  });

  it('partial DEX failure: an Orca outage withholds Orca scores only; Meteora and Raydium scores are unchanged', async () => {
    let t = Date.now();
    const { api, core, script } = await seed({ windows: complete(ALL_WINDOWS), now: () => t });
    const before = await api<AssetListResponse>('/api/assets?timeframe=1h');
    script.fail = { orca: 100 };
    t += 70_000; // every value expires; the next background pass refreshes Meteora and Raydium, Orca fails
    await core.tick();
    const after = await api<AssetListResponse>('/api/assets?timeframe=1h');
    // Orca's previous complete ranking keeps being served, flagged as refreshing; Meteora and Raydium are ranked anew.
    expect(after.lpReadyByVenue).toEqual({ meteora: true, raydium: true, orca: true });
    expect(after.lpStateByVenue).toMatchObject({ meteora: { status: 'ranked' }, raydium: { status: 'ranked' }, orca: { status: 'refreshing' } });
    const nvB = before.items.find((a) => a.mint === NVDAX)!;
    const nvA = after.items.find((a) => a.mint === NVDAX)!;
    expect(nvA.bestLpUsdc!.lp).toEqual(nvB.bestLpUsdc!.lp);
    const venue = (a: AssetListItem, f: string) => a.lpVenues.find((v) => v.family === f)!;
    const noWindow = (lp: AssetListItem['bestLpUsdc']) => ({ ...lp!.lp, window: null }); // the rolling on-chain window moved on by 70 s
    expect(noWindow(venue(nvA, 'raydium').usdc)).toEqual(noWindow(venue(nvB, 'raydium').usdc));
    expect(venue(nvA, 'orca')).toMatchObject({ ready: true, status: 'refreshing', usdc: venue(nvB, 'orca').usdc });
    // Still failing an hour later: Orca's ranking has outlived its 1H lifetime — no score, said honestly (not "warming").
    t += 60 * 60_000;
    await core.tick();
    const later = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(later.lpStateByVenue!.orca!.status).toBe('expired');
    expect(venue(later.items.find((a) => a.mint === NVDAX)!, 'orca')).toMatchObject({ ready: false, status: 'expired', usdc: null, sol: null });
    expect(later.lpReadyByVenue).toMatchObject({ meteora: true, raydium: true, orca: false });
  });

  it('LIVE_DEX_SCOPE=meteora: a single Meteora venue, nothing else refreshed or scored', async () => {
    const { api, calls } = await seed({ vars: { LIVE_DEX_SCOPE: 'meteora' } });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.items.find((a) => a.mint === NVDAX)!.lpVenues.map((v) => v.family)).toEqual(['meteora']);
    expect(calls.some((u) => /raydium|orca/.test(new URL(u).host))).toBe(false);
  });

  it('research snapshots record the venue of the headline pools and one row per venue / quote with that venue\'s score', async () => {
    const { api, core } = await seed({ windows: complete(ALL_WINDOWS) });
    await api<AssetListResponse>('/api/assets?timeframe=1h');
    const t = Date.now();
    const live = core.snapshot({ tf: '1h', tokens: [NVDAX, TTWO], assets: core.universeAssets(), mode: 'visible' });
    const svc = new UnderlyingService({ client: null, log: silentLogger, now: () => t, skipProbe: true });
    const assets = [{ mint: NVDAX, symbol: 'NVDAx', name: 'NVDAx', issuer_id: 'backpack', asset_type: 'stock' as const, underlying_symbol: 'NVDA', underlying_name: 'NVIDIA', isin: null, metadata_json: JSON.stringify({ exchange: 'US' }), current_transfer_fee_bps: 0 }];
    const poolsByMint = new Map(core.universeAssets().map((a) => [a.mint, a.pools.map((p) => ({ address: p.address, quoteMint: p.quoteMint, family: p.dexId.startsWith('meteora') ? 'meteora' : p.dexId.startsWith('raydium') ? 'raydium' : 'orca' }))]));
    const { rows } = buildResearchRows({ now: t, bucketAt: bucketOf(t), assets, live, poolsByMint, underlying: svc });
    expect(rows).toHaveLength(1);
    const row = rows[0]!;
    expect(row).toMatchObject({ bestUsdcPool: M_USDC, bestSolPool: M_SOL, bestSolDex: 'meteora', bestUsdcDex: 'meteora' });
    expect(row.venues.map((v) => [v.dex, v.quote, v.pool]).sort()).toEqual(
      [
        ['meteora', 'USDC', M_USDC],
        ['meteora', 'SOL', M_SOL],
        ['raydium', 'USDC', R_USDC],
        ['raydium', 'SOL', live.bestLpByVenue[NVDAX]!.raydium!.SOL!.address],
        ['orca', 'USDC', O_USDC],
      ].sort(),
    );
    for (const v of row.venues) {
      expect(v.lp1h).toBe(live.lp[v.pool]!.score);
      expect(v.fees1h).toBe(live.lp[v.pool]!.lpFeesUsd); // LP-attributable, the score's own input — never the gross swap fee
    }
    expect(row.venues.find((v) => v.dex === 'raydium' && v.quote === 'USDC')!.fees1h).toBeCloseTo(60_000 * 0.0025 * 0.84, 6);
    expect(row.venues.find((v) => v.dex === 'orca')!.fees1h).toBeCloseTo(30_000 * 0.0025, 6);
    // Session-research fields: per-venue activity sums (complete venues only) and the open-relative stamp (null without a calendar).
    expect(row.dexVol1h).toEqual({ meteora: 14_000, raydium: 81_000, orca: 30_000 });
    expect(row.dexFees1h.meteora).toBeCloseTo(16, 6); // Meteora LP fees as reported: 12 000 × 0.1 % + 2 000 × 0.2 %
    expect(row.dexFees1h.raydium).toBeCloseTo(81_000 * 0.0025 * 0.84, 6);
    expect(row.dexFees1h.orca).toBeCloseTo(30_000 * 0.0025, 6);
    expect(row.sessionOpenAt).toBeNull();
    expect(row.minutesFromOpen).toBeNull();
    // Coverage rule: a venue sum stands when the pools with a 1H figure hold ≥ 95 % of the venue's active 24 h volume.
    const nvPools = core.universeAssets().find((x) => x.mint === NVDAX)!.pools.map((p) => ({ address: p.address, family: dexFamilyOf(p.dexId) }));
    // Drop the smallest Raydium pool's window (26k of 2.125M 24h volume = 1.2 %): the Raydium sum still stands, without it.
    const partial = { ...live, pools: { ...live.pools, [R_SOL_SMALL]: { ...live.pools[R_SOL_SMALL]!, volume: { ...live.pools[R_SOL_SMALL]!.volume, '1h': null }, windowStatus: { '1h': 'warming' as const } } } };
    expect(venueActivity(partial, nvPools).vol.raydium).toBe(80_000);
    // Drop the big Raydium pool's window (1.69M of 2.125M = 80 %): the sum would undercount → null; Meteora and Orca unaffected.
    const missing = { ...live, pools: { ...live.pools, [R_USDC]: { ...live.pools[R_USDC]!, volume: { ...live.pools[R_USDC]!.volume, '1h': null }, windowStatus: { '1h': 'warming' as const } } } };
    expect(venueActivity(missing, nvPools).vol).toEqual({ meteora: 14_000, raydium: null, orca: 30_000 });
    expect(venueActivity(missing, nvPools).fees.raydium).toBeNull();
    const cal = { date: '2026-11-02', open: '09:30', close: '16:00', sessionOpen: '04:00', sessionClose: '20:00' };
    const fakeSession = { session: () => ({ session: 'pre_market' as const, tradingDate: cal.date, lastCloseDate: null, lastCloseAt: null, day: cal, nextChangeAt: null }) };
    expect(sessionOpenFor(fakeSession, t)).toBe(Date.UTC(2026, 10, 2, 14, 30)); // 09:30 EST after the DST change
    expect(sessionOpenFor({ session: () => null }, t)).toBeNull();
    expect(await storeResearch(env.DB, rows)).toBe(1 + row.venues.length);
    const back = await env.DB.prepare('SELECT session_open_at, minutes_from_open, dex_vol_1h_raydium, dex_fees_1h_orca FROM underlying_snapshots WHERE mint = ?1').bind(NVDAX).first<{ session_open_at: number | null; minutes_from_open: number | null; dex_vol_1h_raydium: number; dex_fees_1h_orca: number }>();
    expect(back).toMatchObject({ session_open_at: null, minutes_from_open: null, dex_vol_1h_raydium: 81_000 });
    expect(back!.dex_fees_1h_orca).toBeCloseTo(75, 6);
    const stored = await env.DB.prepare('SELECT dex, quote, pool, lp_1h, tvl FROM lp_venue_snapshots WHERE mint = ?1 ORDER BY dex, quote').bind(NVDAX).all<{ dex: string; quote: string; pool: string; lp_1h: number; tvl: number }>();
    expect(stored.results.length).toBe(5);
    expect(stored.results.find((r) => r.dex === 'raydium' && r.quote === 'USDC')).toMatchObject({ pool: R_USDC, tvl: 3_100_000 });
    const head = await env.DB.prepare('SELECT best_sol_dex, best_usdc_dex FROM underlying_snapshots WHERE mint = ?1').bind(NVDAX).first<{ best_sol_dex: string; best_usdc_dex: string }>();
    expect(head).toEqual({ best_sol_dex: 'meteora', best_usdc_dex: 'meteora' });
    // Idempotent per bucket; retention removes both tables' rows beyond the cutoff.
    expect(await storeResearch(env.DB, rows)).toBe(1 + row.venues.length);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM lp_venue_snapshots').first<{ n: number }>())!.n).toBe(5);
    expect(await pruneResearch(env.DB, t + 91 * 86_400_000, 90 * 86_400_000)).toBe(6);
    expect((await env.DB.prepare('SELECT COUNT(*) AS n FROM lp_venue_snapshots').first<{ n: number }>())!.n).toBe(0);
  });
});

// ---- UI -------------------------------------------------------------------------------------

describe('per-venue score UI', () => {
  it('pool-cell tooltip names the venue the score ranks within and the non-equivalence across DEXes', () => {
    const lp = { score: 91, estimated: false, feeSource: 'onchain' as const, feeYield: 0.001, turnover: 0.4, volumeUsd: 20_000, lpFeesUsd: 20, liquidityUsd: 50_000, percentiles: { feeYield: 95, turnover: 90, fees: 85, volume: 80 }, universe: 61, family: 'raydium', thin: false, window: null };
    const t = lpTitle(lp, '1h');
    expect(t).toContain('LP Score ranks this pool against other scoreable Raydium pools for the selected timeframe');
    expect(t).toContain('Percentiles among 61 eligible Raydium pools');
    expect(t).toContain('a Raydium score is not claimed to be equivalent to the same score on another DEX');
  });

  it('the venue block: one compact line per DEX, SOL and USDC each, — with the reason when a venue is warming or has no scoreable pool', () => {
    const lp = (score: number, family: string) => ({ score, estimated: false, feeSource: 'onchain' as const, feeYield: 0.001, turnover: 0.4, volumeUsd: 20_000, lpFeesUsd: 20, liquidityUsd: 50_000, percentiles: { feeYield: 95, turnover: 90, fees: 85, volume: 80 }, universe: 61, family, thin: false, window: null });
    const best = (address: string, family: string, score: number, pair: string) => ({ address, family, dexName: family === 'raydium' ? 'Raydium' : 'Meteora', pair, info: null, lp: lp(score, family) });
    const html = renderToStaticMarkup(
      createElement(LpVenues, {
        timeframe: '1h',
        venues: [
          { family: 'meteora', name: 'Meteora', ready: true, universe: 30, sol: best('m-s', 'meteora', 82, 'NFLX / SOL'), usdc: best('m-u', 'meteora', 79, 'NFLX / USDC') },
          { family: 'raydium', name: 'Raydium', ready: true, universe: 30, sol: best('r-s', 'raydium', 67, 'NFLX / SOL'), usdc: best('r-u', 'raydium', 91, 'NFLX / USDC') },
          { family: 'orca', name: 'Orca', ready: false, universe: 30, sol: null, usdc: null },
        ],
      }),
    );
    expect(html).toContain('>METEORA<');
    expect(html).toContain('>RAYDIUM<');
    expect(html).toContain('>ORCA<');
    expect((html.match(/class="lp-venue-k">SOL</g) ?? []).length).toBe(3);
    for (const s of [82, 79, 67, 91]) expect(html).toContain(`>${s}<`);
    expect(html).toContain('Orca LP Scores are warming up');
    expect(html).toContain('ranked against other scoreable Raydium pools only');
    expect(html).toContain('NFLX / USDC · Raydium');
    expect(html).not.toMatch(/best overall|winner/i);
  });
});

describe('LP Score rankings: stale-while-revalidate, atomic replacement, restart', () => {
  const venueOf = (a: AssetListItem, f: string) => a.lpVenues.find((v) => v.family === f)!;
  const noWindow = (lp: { lp: object } | null | undefined) => (lp ? { ...lp.lp, window: null } : null);
  const card = (a: AssetListItem) => renderToStaticMarkup(createElement(AssetCard, { a, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }));

  for (const [family, sources] of [
    ['meteora', ['dlmm', 'damm']],
    ['raydium', ['raydium']],
    ['orca', ['orca']],
  ] as const) {
    it(`a routine ${family} refresh that has not completed keeps its previous scores (refreshing, never warming)`, async () => {
      let t = Date.now();
      const { api, core, script } = await seed({ windows: complete(ALL_WINDOWS), now: () => t });
      const before = await api<AssetListResponse>('/api/assets?timeframe=1h');
      expect(before.lpStateByVenue![family]).toEqual({ status: 'ranked', rankedAt: t });
      const rankedAt = t;
      script.fail = Object.fromEntries(sources.map((s) => [s, 100]));
      t += 70_000; // its pool values expire and the refresh fails: the universe is incomplete
      await core.tick();
      const during = await api<AssetListResponse>('/api/assets?timeframe=1h');
      expect(during.lpStateByVenue![family]).toEqual({ status: 'refreshing', rankedAt });
      expect(during.lpReadyByVenue[family]).toBe(true);
      for (const mint of [NVDAX, TTWO]) {
        const b = before.items.find((a) => a.mint === mint)!;
        const d = during.items.find((a) => a.mint === mint)!;
        expect(noWindow(venueOf(d, family).usdc)).toEqual(noWindow(venueOf(b, family).usdc));
        expect(noWindow(venueOf(d, family).sol)).toEqual(noWindow(venueOf(b, family).sol));
        expect(venueOf(d, family)).toMatchObject({ status: 'refreshing', rankedAt });
      }
      // The other DEXes ranked anew; the card keeps the scores with one quiet word, no warning paragraph.
      for (const other of ['meteora', 'raydium', 'orca'].filter((f) => f !== family)) expect(during.lpStateByVenue![other]!.status).toBe('ranked');
      const html = card(during.items.find((a) => a.mint === NVDAX)!);
      expect(html).toContain('lpm-refresh');
      expect(html).toMatch(/LP Score last ranked \d+(s|m) ago/); // rendered with the real clock
      expect(html).not.toContain('scores warming up');
    });
  }

  it('an incomplete new universe never replaces the valid previous one; a complete one replaces it whole', async () => {
    let t = Date.now();
    const volumes: Record<string, number> = { ...ALL_WINDOWS };
    let warming: string[] = [];
    const { api, core } = await seed({ windows: (a, n) => complete(volumes, warming)(a, n), now: () => t });
    const first = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const old = new Map(first.pools.filter((p) => p.family === 'raydium').map((p) => [p.address, p.lp]));
    expect(old.get(R_USDC)!.volumeUsd).toBe(60_000);
    // Half of Raydium's windows go back to warming (a restart of the collector) and R_USDC's volume changes: a ranking now
    // would rank half a population with new figures. It must not be published.
    warming = [R_SOL, R_SOL_SMALL];
    volumes[R_USDC] = 90_000;
    t += 70_000;
    await core.tick();
    const mid = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(mid.lpStateByVenue!.raydium!.status).toBe('refreshing');
    expect({ ...mid.pools.find((p) => p.address === R_USDC)!.lp!, window: null }).toEqual({ ...old.get(R_USDC)!, window: null });
    // Every window complete again: the next background pass (1H: every minute) publishes the new universe whole —
    // every Raydium score from the same ranking.
    warming = [];
    t += 60_000;
    await core.tick();
    const next = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(next.lpStateByVenue!.raydium).toEqual({ status: 'ranked', rankedAt: t });
    const ray = next.pools.filter((p) => p.family === 'raydium' && p.lp);
    expect(ray.length).toBe(3);
    expect(next.pools.find((p) => p.address === R_USDC)!.lp!.volumeUsd).toBe(90_000);
    expect(new Set(ray.map((p) => p.lp!.universe))).toEqual(new Set([4]));
  });

  it('a DEX never ranked yet says warming (and only then)', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS, [R_SOL, R_SOL_SMALL]) });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpStateByVenue!.raydium).toEqual({ status: 'warming', rankedAt: null });
    expect(list.lpReadyByVenue.raydium).toBe(false);
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    expect(venueOf(nv, 'raydium')).toMatchObject({ ready: false, status: 'warming', usdc: null, sol: null });
    expect(card(nv)).toContain('scores warming up · every Raydium pool is being refreshed');
  });

  it('retained lifetime by timeframe: 5M 10 min, 1H 60 min, 6H 3 h, 24H 6 h — then expired, with when it was last ranked', () => {
    expect(LP_RETAIN_MS).toEqual({ '5m': 10 * 60_000, '1h': 60 * 60_000, '6h': 3 * 3_600_000, '24h': 6 * 3_600_000 });
    const t = 1_800_000_000_000;
    for (const tf of ['5m', '1h', '6h', '24h'] as const) {
      const core = liveCore({ now: () => t });
      const score = { score: 70, estimated: false, feeSource: 'native' as const, feeYield: 0.01, turnover: 1, volumeUsd: 1_000, lpFeesUsd: 10, liquidityUsd: 1_000, percentiles: { feeYield: 70, turnover: 70, fees: 70, volume: 70 }, universe: 25, family: 'meteora', thin: false, window: null };
      const ranking = (at: number) => ({ tf, family: 'meteora', at, universe: 25, pools: [{ address: M_USDC, dexId: 'meteora', assetMint: NVDAX, quote: 'USDC' as const, score }] });
      core.restoreRankings([ranking(t - LP_RETAIN_MS[tf] + 1_000)]);
      const kept = core.lpUniverse(tf, t);
      expect(kept.stateByVenue.meteora).toEqual({ status: 'refreshing', rankedAt: t - LP_RETAIN_MS[tf] + 1_000 });
      expect(kept.scores.get(M_USDC)!.score).toBe(70);
      expect(kept.best[NVDAX]!.USDC!.address).toBe(M_USDC);
      const old = liveCore({ now: () => t });
      old.restoreRankings([ranking(t - LP_RETAIN_MS[tf] - 1_000)]);
      const gone = old.lpUniverse(tf, t);
      expect(gone.stateByVenue.meteora).toEqual({ status: 'expired', rankedAt: t - LP_RETAIN_MS[tf] - 1_000 });
      expect(gone.scores.size).toBe(0);
      expect(gone.readyByVenue.meteora).toBe(false);
    }
  });

  it('a restart restores the last complete rankings from storage: served at once, before any pool is refreshed again', async () => {
    const stored = new Map<string, unknown>();
    const saveRanking = async (r: LpRanking) => {
      for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    };
    const { api } = await seed({ windows: complete(ALL_WINDOWS), saveRanking });
    const before = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    // The background pass ranked (and checkpointed) every timeframe of every DEX and both Overall quote universes — no
    // request asked for 5M, 6H or 24H.
    const scopes = ['meteora', 'orca', 'raydium', 'overall-sol', 'overall-usdc', 'meteora+raydium-sol', 'meteora+raydium-usdc', 'meteora+orca-sol', 'meteora+orca-usdc', 'raydium+orca-sol', 'raydium+orca-usdc'];
    const keys = ['5m', '1h', '6h', '24h'].flatMap((tf) => scopes.map((f) => `${RANKING_PREFIX}${tf}:${f}`));
    expect([...stored.keys()].filter((k) => !/:\d+$/.test(k)).sort()).toEqual(keys.sort());
    // A new object (deploy): no pool values in memory, nothing fetched yet.
    const fresh = liveCore({ windows: complete(ALL_WINDOWS) });
    expect(fresh.restoreRankings(decodeRankings(stored))).toBe(44);
    const u = fresh.lpUniverse('1h');
    for (const f of ['meteora', 'raydium', 'orca']) expect(u.stateByVenue[f]!.status).toBe('refreshing');
    for (const p of before.pools.filter((x) => x.lp)) {
      // Stored compactly (figures to 7 significant digits): the score and its percentiles exactly, the figures closely.
      const r = u.scores.get(p.address)!;
      expect({ score: r.score, percentiles: r.percentiles, universe: r.universe, family: r.family, feeSource: r.feeSource }).toEqual({ score: p.lp!.score, percentiles: p.lp!.percentiles, universe: p.lp!.universe, family: p.lp!.family, feeSource: p.lp!.feeSource });
      expect(r.lpFeesUsd).toBeCloseTo(p.lp!.lpFeesUsd, 3);
      expect(r.liquidityUsd).toBeCloseTo(p.lp!.liquidityUsd, 0);
    }
    expect(u.bestByVenue[NVDAX]!.raydium!.USDC!.address).toBe(R_USDC);
    // Malformed / partial storage is skipped, never served.
    const broken = new Map(stored);
    broken.delete(`${RANKING_PREFIX}1h:orca:0`);
    broken.set(`${RANKING_PREFIX}5m:meteora`, { v: 1, tf: '5m' });
    const kept = decodeRankings(broken).map((r) => `${r.tf}:${r.family}`);
    expect(kept).toHaveLength(42);
    expect(kept).not.toContain('1h:orca');
    expect(kept).not.toContain('5m:meteora');
  });

  it('the 20-pool minimum still holds: a published ranking below it scores nothing, retained or not', async () => {
    let t = Date.now();
    const { api, core, script } = await seed({ windows: complete(ALL_WINDOWS), minUniverse: LP_MIN_UNIVERSE_POOLS, now: () => t });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpStateByVenue!.raydium!.status).toBe('ranked');
    expect(list.lpUniverseByVenue.raydium).toBe(4);
    expect(venueOf(list.items.find((a) => a.mint === NVDAX)!, 'raydium')).toMatchObject({ usdc: null, sol: null });
    script.fail = { raydium: 100 };
    t += 70_000;
    await core.tick();
    const during = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(during.lpStateByVenue!.raydium!.status).toBe('refreshing');
    expect(during.lpUniverseByVenue.raydium).toBe(4);
    expect(venueOf(during.items.find((a) => a.mint === NVDAX)!, 'raydium')).toMatchObject({ usdc: null, sol: null });
  });

  it('filters never re-rank: the same scores and universes whatever DEX, quote or minimum-fee filter is applied', async () => {
    let t = Date.now();
    const { api } = await seed({ windows: complete(ALL_WINDOWS), now: () => t });
    const scoresOf = (l: AssetListResponse) => Object.fromEntries(l.items.flatMap((a) => a.lpVenues.flatMap((v) => [v.usdc, v.sol].filter((b) => b).map((b) => [b!.address, b!.lp.score]))));
    const base = await api<AssetListResponse>('/api/assets?timeframe=1h');
    for (const q of ['dex=raydium', 'quote=SOL', 'minFees=100', 'dex=orca&quote=USDC', 'sort=lp_usdc_raydium']) {
      t += 2_000; // past the 1 s ranking cache: re-ranked from the same inputs
      const f = await api<AssetListResponse>(`/api/assets?timeframe=1h&${q}`);
      expect(f.lpUniverseByVenue).toEqual(base.lpUniverseByVenue);
      const s = scoresOf(f);
      for (const [address, score] of Object.entries(s)) expect(score).toBe(scoresOf(base)[address]);
    }
  });

  it('repeated Markets requests read the collector (windows) only: no extra source calls, no RPC dependency at all', async () => {
    let reads = 0;
    const windows: Windows = (a, n) => {
      reads++;
      return complete(ALL_WINDOWS)(a, n);
    };
    const t = Date.now();
    const { api, calls } = await seed({ windows, now: () => t });
    await api<AssetListResponse>('/api/assets?timeframe=1h');
    const sourceCalls = calls.length;
    reads = 0;
    for (let i = 0; i < 20; i++) await api<AssetListResponse>('/api/assets?timeframe=1h');
    // Within the refresh cadence, 20 page loads fetch nothing new from the DEX sources…
    expect(calls.length).toBe(sourceCalls);
    // …and only read the collector's verified windows (the live core has no RPC client: LiveDeps carries none).
    expect(reads).toBeGreaterThan(0);
  });
});

describe('LP Score rankings run in the background, with no user session', () => {
  const TFS = ['5m', '1h', '6h', '24h'] as const;
  const host = (u: string) => new URL(u).host;
  const venueOf = (a: AssetListItem, f: string) => a.lpVenues.find((v) => v.family === f)!;

  for (const [family, address, hostRe] of [
    ['raydium', R_USDC, /raydium/],
    ['orca', O_USDC, /orca/],
  ] as const) {
    it(`${family} rankings refresh with zero Markets requests: every timeframe, on its cadence, from its own HTTP API and the collector's windows`, async () => {
      let t = Date.now();
      let reads = 0;
      const windows: Windows = (a, n) => (reads++, complete(ALL_WINDOWS)(a, n));
      const { core, calls } = await seed({ windows, now: () => t, request: false });
      expect(core.stats().interestedAssets).toBe(0); // nobody has ever asked
      for (const tf of TFS) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t });
      expect(core.lpUniverse('1h', t).scores.get(address)).toMatchObject({ family, feeSource: 'onchain' });
      expect(calls.some((u) => hostRe.test(host(u)))).toBe(true);
      expect(reads).toBeGreaterThan(0); // verified on-chain windows, read from the collector
      // 30 s later nothing is due: no source call, no new ranking.
      const n = calls.length;
      t += 30_000;
      await core.tick();
      expect(calls.length).toBe(n);
      expect(core.lpUniverse('1h', t).stateByVenue[family]!.rankedAt).toBe(t - 30_000);
      // One minute after the first pass: 5M and 1H are re-ranked from re-fetched pools; 6H and 24H keep theirs (5 min).
      t += 30_000;
      await core.tick();
      expect(calls.slice(n).some((u) => hostRe.test(host(u)))).toBe(true);
      for (const tf of ['5m', '1h'] as const) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t });
      for (const tf of ['6h', '24h'] as const) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t - 60_000 });
      t += 4 * 60_000;
      await core.tick();
      for (const tf of TFS) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t });
    });
  }

  it('an idle night longer than every retained lifetime keeps every DEX ranked; the first Markets request reads the existing rankings and ranks nothing', async () => {
    let t = Date.now();
    const { core, api, calls } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    // 7 hours (> the 6 h 24H lifetime) without a single Markets request; the alarm loop keeps ticking.
    for (let i = 0; i < 7 * 60; i++) {
      t += 60_000;
      await core.tick();
    }
    const lastPass = core.stats().rankingPass!.at;
    expect(lastPass).toBe(t);
    for (const tf of TFS) for (const f of ['meteora', 'raydium', 'orca']) expect(core.lpUniverse(tf, t).stateByVenue[f]!.status).toBe('ranked');
    // The first visitor of the morning: scores at once, ranked by the background pass (not by this request).
    t += 5_000;
    const rankNow = vi.spyOn(core, 'rankNow');
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(rankNow).not.toHaveBeenCalled();
    for (const f of ['meteora', 'raydium', 'orca']) expect(list.lpStateByVenue![f]).toEqual({ status: 'ranked', rankedAt: lastPass });
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    for (const f of ['meteora', 'raydium', 'orca']) expect(venueOf(nv, f)).toMatchObject({ ready: true, status: 'ranked', rankedAt: lastPass });
    expect(venueOf(nv, 'raydium').usdc!.address).toBe(R_USDC);
    expect(venueOf(nv, 'orca').usdc!.address).toBe(O_USDC);
    expect(renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }))).not.toMatch(/scores (warming up|expired)/);
    // Twenty more page loads: still no ranking, and nothing is fetched again within the refresh cadence.
    const afterFirst = calls.length;
    for (let i = 0; i < 20; i++) await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(rankNow).not.toHaveBeenCalled();
    expect(calls.length).toBe(afterFirst);
    expect(core.stats().rankingPass!.at).toBe(lastPass);
  });

  it('expired means the background could not rank: a DEX whose API keeps failing expires after its lifetime; the others stay ranked', async () => {
    let t = Date.now();
    const { core, script } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    script.fail = { orca: 100_000 };
    // Once its last fetched values pass 60 s, Orca's ranking can no longer be refreshed: its last one is retained…
    for (let i = 0; i < 2; i++) {
      t += 60_000;
      await core.tick();
    }
    const held = core.lpUniverse('1h', t).stateByVenue.orca!;
    expect(held.status).toBe('refreshing');
    const rankedAt = held.rankedAt!;
    // …for the 1H lifetime, then it expires honestly.
    while (t <= rankedAt + LP_RETAIN_MS['1h']) {
      t += 60_000;
      await core.tick();
    }
    const u = core.lpUniverse('1h', t);
    expect(u.stateByVenue.orca).toEqual({ status: 'expired', rankedAt });
    expect(u.stateByVenue.raydium).toEqual({ status: 'ranked', rankedAt: t });
    expect(u.stateByVenue.meteora).toEqual({ status: 'ranked', rankedAt: t });
  });
});

// ---- Overall (cross-DEX) LP Score ---------------------------------------------------------

describe('Overall LP Score (pure): one cross-DEX universe per quote', () => {
  const pct = (values: number[], v: number) => {
    // Mid-rank percentile of v among values (ties share the average rank): the scorer's own definition.
    const sorted = [...values].sort((a, b) => a - b);
    const lo = sorted.indexOf(v);
    const hi = sorted.lastIndexOf(v);
    return (((lo + hi) / 2) / (values.length - 1)) * 100;
  };
  const mixed = [
    input('m1', 'meteora', 1_000, 1, 10_000),
    input('m2', 'meteora-damm-v2', 4_000, 2, 10_000),
    input('r1', 'raydium-clmm', 500, 5, 10_000),
    input('r2', 'raydium-cpmm', 9_000, 1, 10_000),
    input('o1', 'orca', 2_000, 2, 10_000),
    input('ms', 'meteora', 3_000, 3, 10_000, 'SOL'),
    input('rs', 'raydium-clmm', 6_000, 9, 20_000, 'SOL'),
    input('os', 'orca', 1_500, 4, 5_000, 'SOL'),
  ];

  it('Overall USDC and Overall SOL each combine pools from all three DEXes, and only their own quote', () => {
    const usdc = scoreOverall(mixed, 'USDC', 1);
    expect([...usdc.keys()].sort()).toEqual(['m1', 'm2', 'o1', 'r1', 'r2']);
    expect([...usdc.values()].every((s) => s.family === LP_OVERALL && s.universe === 5)).toBe(true);
    const sol = scoreOverall(mixed, 'SOL', 1);
    expect([...sol.keys()].sort()).toEqual(['ms', 'os', 'rs']);
    expect([...sol.values()].every((s) => s.family === LP_OVERALL && s.universe === 3)).toBe(true);
    // Pool identity is DEX + exact address: two pools of the same asset stay two entries.
    expect(new Set([...usdc.keys()].map((a) => mixed.find((p) => p.address === a)!.dexId.split('-')[0])).size).toBe(3);
  });

  it('the same 45 / 20 / 25 / 10 formula, with every percentile computed across the combined universe (not normalised per DEX)', () => {
    const usdc = scoreOverall(mixed, 'USDC', 1);
    const pools = mixed.filter((p) => p.quote === 'USDC');
    const fy = pools.map((p) => p.lpFees!.usd / p.liquidityUsd!);
    const to = pools.map((p) => p.volumeUsd! / p.liquidityUsd!);
    const fe = pools.map((p) => p.lpFees!.usd);
    const vo = pools.map((p) => p.volumeUsd!);
    pools.forEach((p, i) => {
      const s = usdc.get(p.address)!;
      const e = { feeYield: pct(fy, fy[i]!), turnover: pct(to, to[i]!), fees: pct(fe, fe[i]!), volume: pct(vo, vo[i]!) };
      expect(s.percentiles).toEqual({ feeYield: Math.round(e.feeYield), turnover: Math.round(e.turnover), fees: Math.round(e.fees), volume: Math.round(e.volume) });
      expect(s.score).toBe(Math.round(LP_WEIGHTS.feeYield * e.feeYield + LP_WEIGHTS.turnover * e.turnover + LP_WEIGHTS.fees * e.fees + LP_WEIGHTS.volume * e.volume));
    });
    // Identical to the venue scorer run once over the combined list: one formula.
    const same = scoreUniverseStrict(pools, LP_OVERALL, 1);
    for (const [a, s] of usdc) expect(s).toEqual(same.get(a));
  });

  it('Overall is NOT the maximum of the venue scores: a pool top of its own small DEX ranks lower among all three', () => {
    // Venue universes as they stand (per DEX); here only USDC pools, so o1 is alone on Orca.
    const venue = scoreByVenue(mixed.filter((p) => p.quote === 'USDC'));
    const overall = scoreOverall(mixed, 'USDC', 1);
    // o1 is alone in Orca's USDC universe (50 on every metric there); among all five USDC pools it is mid-table.
    expect(venue.get('o1')!.score).toBe(50);
    expect(overall.get('o1')!.score).not.toBe(venue.get('o1')!.score);
    // r1 leads Raydium's fee yield (100) but shares the combined fee-yield ranking with m1..o1.
    expect(venue.get('r1')!.percentiles.feeYield).toBe(100);
    expect(overall.get('r1')!.percentiles.feeYield).toBe(100);
    expect(venue.get('r1')!.percentiles.volume).toBe(0);
    expect(overall.get('m1')!.percentiles.volume).toBe(25); // second-lowest of five volumes: rank 1 / 4
    // The asset's Overall score is its best pool's Overall score, not max(venue scores).
    const bestVenue = Math.max(...['m1', 'm2', 'r1', 'r2', 'o1'].map((a) => venue.get(a)!.score));
    const best = bestByAssetQuote(mixed, overall).get('A')!.USDC!;
    expect(best.score.score).toBe(Math.max(...[...overall.values()].map((s) => s.score)));
    expect(best.score.score).not.toBe(bestVenue);
  });

  it("an asset's Overall score is its highest-scoring pool of that quote across the DEXes, and the winning DEX and pool are kept", () => {
    const assets = [
      input('a-m', 'meteora', 1_000, 1, 10_000, 'USDC', 'TTWO'),
      input('a-r', 'raydium-clmm', 8_000, 20, 10_000, 'USDC', 'TTWO'),
      input('a-o', 'orca', 3_000, 3, 10_000, 'USDC', 'TTWO'),
      input('b-m', 'meteora', 6_000, 12, 10_000, 'USDC', 'SPCX'),
      input('b-o', 'orca', 500, 0.5, 10_000, 'USDC', 'SPCX'),
    ];
    const overall = scoreOverall(assets, 'USDC', 1);
    const best = bestByAssetQuote(assets, overall);
    expect(best.get('TTWO')!.USDC).toMatchObject({ address: 'a-r', dexId: 'raydium-clmm', score: overall.get('a-r') });
    expect(best.get('SPCX')!.USDC).toMatchObject({ address: 'b-m', dexId: 'meteora' });
    expect(best.get('TTWO')!.USDC!.score.score).toBe(Math.max(...['a-m', 'a-r', 'a-o'].map((a) => overall.get(a)!.score)));
  });

  it('20 traded pools across the three DEXes publish Overall even when no DEX reaches its own 20 (Meteora 19 + Raydium 15 + Orca 5)', () => {
    const pools = (family: string, n: number) => Array.from({ length: n }, (_, i) => input(`${family}${i}`, family === 'raydium' ? 'raydium-clmm' : family, 1_000 + i * 100, 2 + i * 0.1, 10_000));
    const all = [...pools('meteora', 19), ...pools('raydium', 15), ...pools('orca', 5)];
    expect(scoreByVenueStrict(all).size).toBe(0); // no venue publishes
    const overall = scoreOverall(all, 'USDC');
    expect(overall.size).toBe(39);
    expect([...overall.values()].every((s) => s.universe === 39)).toBe(true);
    // The combined minimum still holds: 19 traded pools across all three publish nothing.
    expect(scoreOverall([...pools('meteora', 10), ...pools('raydium', 6), ...pools('orca', 3)], 'USDC').size).toBe(0);
    expect(scoreOverall([...pools('meteora', 10), ...pools('raydium', 6), ...pools('orca', 4)], 'USDC').size).toBe(20);
  });

  it('missing or ineligible pools are excluded from the Overall universe exactly as from the venue universes', () => {
    const base = Array.from({ length: 20 }, (_, i) => input(`p${i}`, ['meteora', 'raydium-clmm', 'orca'][i % 3]!, 1_000 + i, 2, 10_000));
    const extra = [
      input('dust', 'orca', 5_000, 10, 99), // under the $100 floor
      input('nofee', 'raydium-clmm', 5_000, null, 10_000), // no LP fee figure
      input('novol', 'meteora', null, 3, 10_000), // no volume
      input('idle', 'orca', 0, 0, 10_000), // scoreable, idle: score 0, not in the population
      input('sol', 'raydium-clmm', 9_000, 9, 10_000, 'SOL'), // the other quote
    ];
    const overall = scoreOverall([...base, ...extra], 'USDC');
    for (const a of ['dust', 'nofee', 'novol', 'sol']) expect(overall.has(a)).toBe(false);
    expect(overall.get('idle')).toMatchObject({ score: 0, universe: 20 });
    expect(overall.get('p0')!.universe).toBe(20);
    for (const p of extra.slice(0, 3)) expect(isScoreable(p)).toBe(false);
  });
});

describe('Overall LP Score through the background rankings and the API', () => {
  const usdcPools = [M_USDC, R_USDC, O_USDC, T_M_USDC, T_R_USDC];
  const solPools = [M_SOL, R_SOL, R_SOL_SMALL, T_O_SOL];

  it('ranks Overall SOL and USDC in the background with no Markets request, from the venue rankings\' own inputs (no extra fetch)', async () => {
    let t = Date.now();
    const { core, calls } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    expect(core.stats().interestedAssets).toBe(0);
    const u = core.lpUniverse('1h', t);
    expect(u.combos.get('overall')!.state).toEqual({ SOL: { status: 'ranked', rankedAt: t }, USDC: { status: 'ranked', rankedAt: t } });
    expect(u.combos.get('overall')!.universe).toEqual({ SOL: solPools.length, USDC: usdcPools.length });
    for (const a of usdcPools) expect(u.combos.get('overall')!.scores.get(a)).toMatchObject({ family: LP_OVERALL, universe: 5 });
    for (const a of solPools) expect(u.combos.get('overall')!.scores.get(a)).toMatchObject({ family: LP_OVERALL, universe: 4 });
    for (const tf of ['5m', '6h', '24h'] as const) expect(core.lpUniverse(tf, t).combos.get('overall')!.state.USDC!.status).toBe('ranked');
    // Ranking again from memory costs no source call (and the on-chain windows are only read).
    const n = calls.length;
    t += 1_000;
    core.rankNow('1h', t);
    expect(calls.length).toBe(n);
    expect(core.lpUniverse('1h', t).combos.get('overall')!.state.USDC).toEqual({ status: 'ranked', rankedAt: t });
  });

  it('the asset view and per-pool view carry the true Overall result and the winning DEX / pool; venue scores are unchanged', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpSelectedState!.USDC!.status).toBe('ranked');
    expect(list.lpSelectedUniverse).toEqual({ SOL: 4, USDC: 5 });
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    const usdc = pools.pools.filter((p) => p.quoteKind === 'USDC');
    const top = usdc.reduce((b, p) => (p.lpSelected!.score > b.lpSelected!.score || (p.lpSelected!.score === b.lpSelected!.score && p.lpSelected!.volumeUsd > b.lpSelected!.volumeUsd) ? p : b));
    expect(nv.lpSelected!.usdc).toMatchObject({ ready: true, status: 'ranked', universe: 5, best: { address: top.address, family: top.family, pair: 'NVDAx / USDC' } });
    expect(nv.lpSelected!.usdc.best!.lp.score).toBe(top.lpSelected!.score);
    expect(nv.lpSelected!.usdc.venueScore).toBe(top.lp!.score); // its own DEX's score, for comparison
    for (const p of pools.pools) {
      // Venue score: ranked within its DEX (as before); Overall: ranked within its quote across all three.
      expect(p.lp).toMatchObject({ family: p.family, universe: pools.lpUniverseByVenue[p.family] });
      expect(p.lpSelected).toMatchObject({ family: LP_OVERALL, universe: p.quoteKind === 'USDC' ? 5 : 4 });
    }
    // Venue LpVenueView entries are untouched by Overall.
    for (const v of nv.lpVenues) for (const b of [v.sol, v.usdc]) if (b) expect(b.lp.family).toBe(v.family);
  });

  it('Overall LP Score sort orders assets by their best pool in that quote\'s cross-DEX ranking; missing scores sort last', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const dir of ['desc', 'asc'] as const) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=1h&sort=lp:usdc:overall&direction=${dir}`);
      const v = list.items.map((a) => a.lpSelected!.usdc.best?.lp.score ?? null);
      const scored = v.filter((x): x is number => x !== null);
      expect(scored).toEqual([...scored].sort((a, b) => (dir === 'desc' ? b - a : a - b)));
      expect(v.slice(scored.length).every((x) => x === null)).toBe(true);
    }
  });

  // Each All-DEXes metric: the winner is the single highest pool (any DEX), never the sum across DEXes.
  const winners = [
    ['raydium', { ...ALL_WINDOWS, [R_USDC]: 600_000, [O_USDC]: 1_000 }],
    ['orca', { ...ALL_WINDOWS, [O_USDC]: 200_000 }],
    ['meteora', { ...ALL_WINDOWS, [R_USDC]: 1_000, [O_USDC]: 1_000 }],
  ] as const;
  for (const [family, windows] of winners) {
    it(`All-DEXes LP fees, pool volume and Vol/TVL take the single highest pool — here on ${family} — never a sum`, async () => {
      const { api } = await seed({ windows: complete(windows) });
      const pools = (await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.filter((p) => p.quoteKind === 'USDC');
      expect(new Set(pools.map((p) => p.family))).toEqual(new Set(['meteora', 'raydium', 'orca']));
      const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
      const o = list.items.find((a) => a.mint === NVDAX)!.lpSelected!.usdc;
      const figures = {
        lpFees: pools.map((p) => [p, p.fees['1h']!.usd] as const),
        poolVolume: pools.map((p) => [p, p.volumes['1h']!] as const),
        volTvl: pools.map((p) => [p, p.volumes['1h']! / p.liquidityUsd!] as const),
      };
      for (const [metric, list] of Object.entries(figures) as [keyof typeof figures, (typeof figures)['lpFees']][]) {
        const [best, value] = list.reduce((b, x) => (x[1] > b[1] ? x : b));
        const got = o[metric]!;
        expect(got).toMatchObject({ address: best.address, family, dexName: best.familyName, pair: 'NVDAx / USDC' });
        expect(got.value).toBeCloseTo(value, 6);
        expect(got.value).toBeLessThan(list.reduce((s, x) => s + x[1], 0)); // not the sum over the three DEXes' pools
      }
      // The sorts read the same winners.
      for (const [key, metric] of [['lp_fees', 'lpFees'], ['pool_volume', 'poolVolume'], ['vol_tvl', 'volTvl']] as const) {
        const sorted = await api<AssetListResponse>(`/api/assets?timeframe=1h&sort=${key}:usdc:overall&direction=desc`);
        const v = sorted.items.map((a) => a.lpSelected!.usdc[metric]?.value ?? null).filter((x): x is number => x !== null);
        expect(v).toEqual([...v].sort((a, b) => b - a));
      }
    });
  }

  it('a restart restores the Overall rankings (refreshing until the first background pass), with the same scores and winners', async () => {
    const stored = new Map<string, unknown>();
    const saveRanking = async (r: LpRanking) => {
      for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    };
    const { core } = await seed({ windows: complete(ALL_WINDOWS), saveRanking });
    const before = core.lpUniverse('1h');
    const fresh = liveCore({ windows: complete(ALL_WINDOWS) });
    fresh.restoreRankings(decodeRankings(stored));
    const u = fresh.lpUniverse('1h');
    expect(u.combos.get('overall')!.state.USDC!.status).toBe('refreshing');
    expect(u.combos.get('overall')!.universe).toEqual(before.combos.get('overall')!.universe);
    for (const [a, s] of before.combos.get('overall')!.scores) expect(u.combos.get('overall')!.scores.get(a)).toMatchObject({ score: s.score, percentiles: s.percentiles, universe: s.universe, family: LP_OVERALL });
    expect(u.combos.get('overall')!.best[NVDAX]!.USDC!.address).toBe(before.combos.get('overall')!.best[NVDAX]!.USDC!.address);
    expect(u.combos.get('overall')!.best[NVDAX]!.USDC!.dexId).toBe(before.combos.get('overall')!.best[NVDAX]!.USDC!.dexId);
  });

  it('a DEX that cannot refresh keeps the previous Overall ranking (refreshing, never re-ranked from the surviving DEXes) until it expires', async () => {
    let t = Date.now();
    const { core, script } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    const rankedAt = t;
    const before = new Map(core.lpUniverse('1h', t).combos.get('overall')!.scores);
    script.fail = { orca: 100_000 };
    t += 61_000; // the next pass: Orca's pools are now past 60 s and could not be refreshed
    await core.tick();
    let u = core.lpUniverse('1h', t);
    expect(u.stateByVenue.raydium).toEqual({ status: 'ranked', rankedAt: t }); // the venues that could refresh did
    expect(u.combos.get('overall')!.state.USDC).toEqual({ status: 'refreshing', rankedAt });
    for (const [a, s] of before) expect(u.combos.get('overall')!.scores.get(a)).toEqual(s); // same ranking, same scores — Orca's pools included
    expect(u.combos.get('overall')!.scores.has(O_USDC)).toBe(true);
    for (let i = 0; i < 61; i++) {
      t += 60_000;
      await core.tick();
    }
    u = core.lpUniverse('1h', t);
    expect(u.combos.get('overall')!.state.USDC).toEqual({ status: 'expired', rankedAt });
    expect(u.combos.get('overall')!.scores.size).toBe(0);
    expect(u.stateByVenue.meteora!.status).toBe('ranked');
  });

  it('a Meteora-only scope never ranks or serves Overall', async () => {
    const { api, core } = await seed({ windows: complete(ALL_WINDOWS), vars: { LIVE_DEX_SCOPE: 'meteora' } });
    expect(core.lpUniverse('1h').combos.get('overall')!.state.USDC!.status).toBe('warming');
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.items.every((a) => a.lpSelected === null)).toBe(true);
    expect(list.lpSelectedState).toBeUndefined();
  });

  it('the card shows the OVERALL row only while all three DEXes are selected; its tooltip names the winning DEX and pool', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    const best = nv.lpSelected!.usdc.best!;
    const card = (dexes: readonly ('meteora' | 'raydium' | 'orca')[]) => renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes }));
    const html = card(['meteora', 'raydium', 'orca']);
    expect(html).toContain('lpm-row is-overall');
    expect(html).toContain(`Overall USDC LP Score · ${best.lp.score}`);
    expect(html).toContain(`Best pool: ${best.dexName} · NVDAx / USDC`);
    expect(html).toContain('Ranked against 5 traded USDC pools across Meteora, Raydium and Orca');
    expect(html).toContain('OVERALL LP SCORE');
    // Pool rows: the LP tooltip names the venue score and the Overall score apart.
    expect(html).toContain('Venue LP Score · ');
    expect(card(['meteora', 'raydium'])).not.toContain('is-overall');
    expect(card(['meteora', 'raydium'])).not.toContain('Overall USDC LP Score');
  });
});

describe('pool metrics over the selected DEXes (the DEX filter is the universe)', () => {
  const FAM: Record<string, string> = { [M_USDC]: 'meteora', [T_M_USDC]: 'meteora', [M_SOL]: 'meteora', [R_USDC]: 'raydium', [T_R_USDC]: 'raydium', [R_SOL]: 'raydium', [R_SOL_SMALL]: 'raydium', [O_USDC]: 'orca', [T_O_SOL]: 'orca' };
  const USDC_POOLS = [M_USDC, T_M_USDC, R_USDC, T_R_USDC, O_USDC];
  const SOL_POOLS = [M_SOL, R_SOL, R_SOL_SMALL, T_O_SOL];
  const SEVEN = [['meteora'], ['raydium'], ['orca'], ['meteora', 'raydium'], ['meteora', 'orca'], ['raydium', 'orca'], ['meteora', 'raydium', 'orca']] as const;
  const key = (dexes: readonly string[]) => (dexes.length === 3 ? 'overall' : dexes.join('+'));
  const venueOf = (a: AssetListItem, f: string) => a.lpVenues.find((v) => v.family === f)!;

  it('every multi-DEX selection is ranked in the background (no request), per quote, over exactly its DEXes\' pools', async () => {
    const t = Date.now();
    const { core } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    const u = core.lpUniverse('1h', t);
    for (const dexes of SEVEN.filter((d) => d.length > 1)) {
      const c = u.combos.get(key(dexes))!;
      expect(c.state).toEqual({ SOL: { status: 'ranked', rankedAt: t }, USDC: { status: 'ranked', rankedAt: t } });
      const inUsdc = USDC_POOLS.filter((a) => dexes.includes(FAM[a] as never));
      const inSol = SOL_POOLS.filter((a) => dexes.includes(FAM[a] as never));
      expect(c.universe).toEqual({ SOL: inSol.length, USDC: inUsdc.length });
      // Exactly the selection's pools: an unselected DEX's pool is absent from the percentile universe.
      expect([...c.scores.keys()].sort()).toEqual([...inUsdc, ...inSol].sort());
      for (const sc of c.scores.values()) expect(sc.family).toBe(dexes.length === 3 ? LP_OVERALL : dexes.join('+'));
    }
  });

  it('a two-DEX score excludes the third DEX completely, and the universe change moves the scores', async () => {
    const t = Date.now();
    const { core } = await seed({ windows: complete(ALL_WINDOWS), now: () => t, request: false });
    const u = core.lpUniverse('1h', t);
    const mo = u.combos.get('meteora+orca')!;
    const all = u.combos.get('overall')!;
    expect([...mo.scores.keys()].some((a) => FAM[a] === 'raydium')).toBe(false);
    // Recomputed from the same pool inputs with the pure scorer (no Raydium input reaches it).
    const pools = await testApp(core, { LIVE_DEX_SCOPE: 'tracked' })<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(pools.pools.some((p) => p.family === 'raydium')).toBe(true);
    expect(mo.scores.get(O_USDC)!.universe).toBe(3);
    expect(all.scores.get(O_USDC)!.universe).toBe(5);
    // Same pool, different universe: its percentiles are recomputed among the selected DEXes only.
    expect(mo.scores.get(O_USDC)!.percentiles).not.toEqual(all.scores.get(O_USDC)!.percentiles);
  });

  it('all seven DEX selections through the API: LP Score from the selection\'s own ranking (one DEX = its venue ranking), never max(venue scores)', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const dexes of SEVEN) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}&sort=lp:usdc&direction=desc`);
      const nv = list.items.find((a) => a.mint === NVDAX)!;
      if (dexes.length === 1) {
        // One DEX: the venue-only universe; no combined row.
        expect(nv.lpSelected).toBeNull();
        expect(list.lpSelectedState).toBeUndefined();
        const venue = venueOf(nv, dexes[0]).usdc;
        const values = list.items.map((a) => venueOf(a, dexes[0]).usdc?.lp.score ?? null).filter((x): x is number => x !== null);
        expect(values).toEqual([...values].sort((a, b) => b - a));
        if (venue) expect(venue.lp.family).toBe(dexes[0]);
        continue;
      }
      expect(nv.lpSelected!.scope).toEqual([...dexes]);
      expect(list.lpSelectedState!.USDC!.status).toBe('ranked');
      expect(list.lpSelectedUniverse!.USDC).toBe(USDC_POOLS.filter((a) => dexes.includes(FAM[a] as never)).length);
      const best = nv.lpSelected!.usdc.best!;
      expect(dexes).toContain(best.family as never); // the winning pool is on a selected DEX
      expect(best.lp.family).toBe(dexes.length === 3 ? LP_OVERALL : dexes.join('+'));
      // The sort orders by the selection's scores.
      const values = list.items.map((a) => a.lpSelected!.usdc.best?.lp.score ?? null).filter((x): x is number => x !== null);
      expect(values).toEqual([...values].sort((a, b) => b - a));
    }
  });

  it('one DEX selected: the USDC LP Score sort equals that venue\'s own scores', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const f of ['meteora', 'raydium', 'orca'] as const) {
      const viaPoolSort = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${f}&sort=lp:usdc&direction=desc`);
      const viaVenueSort = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${f}&sort=lp:usdc:${f}&direction=desc`);
      expect(viaPoolSort.items.map((a) => a.mint)).toEqual(viaVenueSort.items.map((a) => a.mint));
    }
  });

  // LP fees, pool volume and Vol/TVL: the highest single pool among the SELECTED DEXes. With all three, NVDAx's USDC
  // volume winner is Raydium (60k); with Meteora + Orca selected, Raydium never enters.
  it('LP fees, pool volume and Vol/TVL winners respect the selected DEXes: the highest single pool among them, never a sum', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const pools = (await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.filter((p) => p.quoteKind === 'USDC');
    const figure = { lpFees: (p: (typeof pools)[number]) => p.fees['1h']!.usd, poolVolume: (p: (typeof pools)[number]) => p.volumes['1h']!, volTvl: (p: (typeof pools)[number]) => p.volumes['1h']! / p.liquidityUsd! };
    const all = (await api<AssetListResponse>('/api/assets?timeframe=1h')).items.find((a) => a.mint === NVDAX)!.lpSelected!.usdc;
    expect(all.poolVolume!.family).toBe('raydium');
    for (const dexes of SEVEN.filter((d) => d.length > 1)) {
      const nv = (await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}`)).items.find((a) => a.mint === NVDAX)!.lpSelected!.usdc;
      const candidates = pools.filter((p) => dexes.includes(p.family as never));
      for (const metric of ['lpFees', 'poolVolume', 'volTvl'] as const) {
        const best = candidates.reduce((b, p) => (figure[metric](p) > figure[metric](b) ? p : b));
        expect(nv[metric]).toMatchObject({ address: best.address, family: best.family });
        expect(nv[metric]!.value).toBeCloseTo(figure[metric](best), 6);
        expect(nv[metric]!.value).toBeLessThan(candidates.reduce((s, p) => s + figure[metric](p), 0) + (candidates.length === 1 ? 1 : 0));
      }
    }
    // Meteora + Orca: Raydium's larger pool is excluded from every metric.
    const mo = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca')).items.find((a) => a.mint === NVDAX)!.lpSelected!.usdc;
    for (const metric of ['lpFees', 'poolVolume', 'volTvl'] as const) expect(mo[metric]!.family).not.toBe('raydium');
    // The pool-metric sorts read the same winners for the selection.
    for (const [k, metric] of [['lp_fees', 'lpFees'], ['pool_volume', 'poolVolume'], ['vol_tvl', 'volTvl']] as const) {
      const sorted = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=meteora,orca&sort=${k}:usdc&direction=desc`);
      const v = sorted.items.map((a) => a.lpSelected!.usdc[metric]?.value ?? null).filter((x): x is number => x !== null);
      expect(v).toEqual([...v].sort((a, b) => b - a));
    }
    // One DEX: the same metric sort ranks that DEX's pools only.
    const orcaOnly = await api<AssetListResponse>('/api/assets?timeframe=1h&dex=orca&sort=pool_volume:usdc&direction=desc');
    expect(orcaOnly.items[0]!.mint).toBe(NVDAX); // its Orca USDC pool (30k) is the only Orca USDC pool
  });

  it('the card\'s combined row follows the selection: SELECTED for two DEXes (ranked across exactly them), none for one', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const nv = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca')).items.find((a) => a.mint === NVDAX)!;
    const card = (dexes: readonly ('meteora' | 'raydium' | 'orca')[], a = nv) => renderToStaticMarkup(createElement(AssetCard, { a, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes }));
    const html = card(['meteora', 'orca']);
    expect(html).toContain('lpm-row is-overall');
    expect(html).toContain('>SELECTED<');
    expect(html).toContain('Selected-DEX USDC LP Score · ');
    expect(html).toContain('Ranked against 3 traded USDC pools across Meteora and Orca');
    // The venue rows stay.
    expect(html).toContain('dex-raydium');
    const one = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=orca')).items.find((a) => a.mint === NVDAX)!;
    expect(card(['orca'], one)).not.toContain('is-overall');
  });
});
