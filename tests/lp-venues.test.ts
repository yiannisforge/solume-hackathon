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
import type { AssetListItem, AssetListResponse, AssetPoolsResponse, FiltersResponse } from '../src/shared/api-types';
import { DexesProvider, TokenMarketProvider, tokenMarketView } from '../src/frontend/lib/dexes';
import { LP_MIN_UNIVERSE_POOLS, LP_WEIGHTS, bestAmongVenues, bestByAssetVenueQuote, isScoreable, scoreByVenue as scoreByVenueStrict, scoreUniverse as scoreUniverseStrict, type LpInput, type LpScore } from '../src/shared/lp-score';

/** Small fixtures: the production minimum percentile population (LP_MIN_UNIVERSE_POOLS) is tested separately. */
const scoreUniverse = (inputs: readonly LpInput[], family = 'meteora') => scoreUniverseStrict(inputs, family, 1);
const scoreByVenue = (inputs: readonly LpInput[]) => scoreByVenueStrict(inputs, 1);
import { AssetCard } from '../src/frontend/components/AssetCard';
import { LpVenues } from '../src/frontend/components/LpVenues';
import { LpMatrix } from '../src/frontend/components/LpMatrix';
import { lpTitle } from '../src/frontend/components/LpScore';
import { silentLogger } from '../src/worker/lib/log';
import { loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { lpInputFor, type LiveDeps, type LivePool } from '../src/worker/live/core';
import { LP_RETAIN_MS, RANKING_PREFIX, decodeRankings, encodeRanking, staleRankingKeys, type LpRanking } from '../src/worker/live/lp-rankings';
import { POOL_STALE_MAX_MS } from '../src/shared/domain';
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
  volume: { '5m': 100, '15m': null, '30m': null, '1h': 1_000, '6h': 5_000, '24h': 20_000 },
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
      const p = lpInputFor(livePool({ windowStatus: { '1h': st }, volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 20_000 }, fees: { '24h': { usd: 50, estimated: false } } }), '1h')!;
      expect(p.lpFees).toBeNull();
      expect(isScoreable(p)).toBe(false);
    }
    // Not monitored: no window status, no 1H figure from the API → never volume × rate.
    const unmonitored = lpInputFor(livePool({ volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 20_000 }, fees: { '24h': { usd: 50, estimated: false } } }), '1h')!;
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
    const toLive = (p: typeof creator): LivePool => livePool({ address: p.address, dexId: p.dexId, volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 100_000 }, fees: { '24h': { usd: 250, estimated: false } }, liquidityUsd: 50_000, enrichment: p.enrichment ?? null });
    const inputs = [lpInputFor(toLive(creator), '24h')!, lpInputFor(toLive(plain), '24h')!];
    expect(inputs[0]!.lpFees).toEqual({ usd: 250 * 0.84, source: 'native', estimated: false });
    expect(inputs[0]!.lpFees).toEqual(inputs[1]!.lpFees);
    const s = scoreByVenue(inputs);
    expect(s.get('cp-creator')!.score).toBe(s.get('cp-plain')!.score);
    expect(s.get('cp-creator')!.lpFeesUsd).toBe(210);
    // On-chain: a complete CPMM window's trade fee × share; the creator bucket is excluded at the event level (turnover tests).
    expect(lpInputFor({ ...toLive(creator), volume: { '5m': null, '15m': null, '30m': null, '1h': 1_000, '6h': null, '24h': 100_000 }, fees: { '1h': { usd: 2.5, estimated: false } }, windowStatus: { '1h': 'complete' } }, '1h')!.lpFees).toEqual({ usd: 2.5 * 0.84, source: 'onchain', estimated: false });
  });

  it('an explicit zero volume is scoreable (idle: score 0) while an unavailable volume is not scoreable', () => {
    const idle = lpInputFor(livePool({ volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 0 }, fees: { '24h': { usd: 0, estimated: false } } }), '24h')!;
    expect(isScoreable(idle)).toBe(true);
    const unavailable = lpInputFor(livePool({ volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null }, fees: { '24h': { usd: 0, estimated: false } } }), '24h')!;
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
/** Complete on-chain windows per pool (1h volume given; 5m = /12, 15m = /4, 30m = /2, 6h = ×5; fees 0.25 % of volume, exact). */
const complete =
  (perPool: Record<string, number>, warming: string[] = []): Windows =>
  (address, now) => {
    const v = perPool[address];
    if (v === undefined) return null;
    if (warming.includes(address))
      return { at: now - 2_000, volume: {}, fees: {}, status: { '5m': 'warming', '15m': 'warming', '30m': 'warming', '1h': 'warming', '6h': 'warming' }, observed: { '1h': 38 * 60_000, '6h': 2 * 3_600_000 + 12 * 60_000, '5m': 60_000, '15m': 60_000, '30m': 60_000 } };
    const fee = (x: number) => ({ usd: x * 0.0025, estimated: false });
    // Orca pools: the collector hands over the exact lp_fee (already LP-attributable).
    const lpAttributed = address === O_USDC || address === T_O_SOL;
    return {
      at: now - 2_000,
      volume: { '5m': v / 12, '15m': v / 4, '30m': v / 2, '1h': v, '6h': v * 5 },
      fees: { '5m': fee(v / 12), '15m': fee(v / 4), '30m': fee(v / 2), '1h': fee(v), '6h': fee(v * 5) },
      status: { '5m': 'complete', '15m': 'complete', '30m': 'complete', '1h': 'complete', '6h': 'complete' },
      lpAttributed,
    };
  };

/**
 * Two assets. NVDAx: Meteora USDC + SOL, Raydium CLMM USDC (big) + two SOL, Orca USDC.
 * TTWO: Meteora USDC, Raydium USDC, Orca SOL. Raydium LP share 0.84, Orca 0.87.
 */
async function seed(opts: { windows?: Windows; script?: Partial<DexApiScript>; vars?: Record<string, string>; now?: () => number; minUniverse?: number; pendingMax?: number; saveRanking?: LiveDeps['saveRanking']; tracked?: LiveDeps['windowTracked']; request?: boolean } = {}) {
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
  // As the Durable Object wires it: the DEXes switched on (scope + DEX_* flags) form the universe and are ranked.
  const families = loadConfig({ DB: env.DB, LIVE_DEX_SCOPE: 'tracked', ...opts.vars } as unknown as Env).dexes;
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), awaitBackground: true, venues: families, ...(opts.windows ? { windows: opts.windows } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.minUniverse ? { lpMinUniverse: opts.minUniverse } : {}), ...(opts.pendingMax !== undefined ? { lpPendingMax: opts.pendingMax } : {}), ...(opts.saveRanking ? { saveRanking: opts.saveRanking } : {}), ...(opts.tracked ? { windowTracked: opts.tracked } : {}) });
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
    expect(by.get(O_USDC)!.lpFeeExact).toEqual(['5m', '15m', '30m', '1h', '6h']);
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
    expect(by.get(R_SOL)!.warmingObservedMs).toEqual({ '1h': 38 * 60_000, '6h': 2 * 3_600_000 + 12 * 60_000, '5m': 60_000, '15m': 60_000, '30m': 60_000 });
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
    // (rankedAt differs: the harness re-runs the central jobs before every request, and every publish re-ranks.)
    const noTime = (v: typeof plain.lpVenues) => v.map(({ rankedAt: _, ...rest }) => rest);
    expect(noTime(ray.lpVenues)).toEqual(noTime(plain.lpVenues));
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
    // Start one minute into a 5-minute bucket: the +70 s step below must stay in it. Crossing a boundary would open a new
    // Meteora bucket, which (by design) moves the bucketed 1H window and changes Meteora's score — not what is tested.
    let t = Date.now() - (Date.now() % 300_000) + 60_000;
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
    expect(t).toContain("LP Activity Score: a comparison of this pool's observed activity in the selected timeframe with the other scoreable Raydium pools");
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
    expect(list.lpStateByVenue!.raydium).toEqual({ status: 'warming', rankedAt: null, shortWindows: 'warming' });
    expect(list.lpReadyByVenue.raydium).toBe(false);
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    expect(venueOf(nv, 'raydium')).toMatchObject({ ready: false, status: 'warming', usdc: null, sol: null });
    expect(card(nv)).toContain('scores warming up · every Raydium pool is being refreshed');
  });

  it('Meteora bucket timeframes (5M / 15M / 30M / 6H): a score is ranked for the current bucket, refreshing for the previous one, then withdrawn', () => {
    const B = 300_000;
    const t = 1_800_000_000_000 + 2 * 60_000; // two minutes into a bucket
    const bucket = Math.floor(t / B) * B;
    for (const tf of ['5m', '15m', '30m', '6h'] as const) {
      const score = { score: 70, estimated: false, feeSource: 'native' as const, feeYield: 0.01, turnover: 1, volumeUsd: 1_000, lpFeesUsd: 10, liquidityUsd: 1_000, percentiles: { feeYield: 70, turnover: 70, fees: 70, volume: 70 }, universe: 25, family: 'meteora', thin: false, window: null };
      const ranking = (at: number) => ({ tf, family: 'meteora', at, universe: 25, pools: [{ address: M_USDC, dexId: 'meteora', assetMint: NVDAX, quote: 'USDC' as const, score }] });
      const state = (at: number) => {
        const core = liveCore({ now: () => t });
        core.restoreRankings([ranking(at)]);
        const u = core.lpUniverse(tf, t);
        return { status: u.stateByVenue.meteora!.status, score: u.scores.get(M_USDC)?.score ?? null };
      };
      // A restored checkpoint is never "ranked" (this object has not ranked it from live rows). For the current or the
      // previous bucket it is served as refreshing (the rows show that same previous bucket while the next bucket's pass
      // runs); older: withdrawn whatever LP_RETAIN_MS says.
      expect(state(bucket + 30_000)).toEqual({ status: 'refreshing', score: 70 });
      expect(state(bucket - B + 30_000)).toEqual({ status: 'refreshing', score: 70 });
      expect(state(bucket - 2 * B + 30_000)).toEqual({ status: 'expired', score: null });
    }
  });

  it('retained lifetime: 15 minutes on every timeframe (the pool-row lifetime: a score never outlives its rows) — then expired, with when it was last ranked', () => {
    expect(LP_RETAIN_MS).toEqual({ '5m': 15 * 60_000, '15m': 15 * 60_000, '30m': 15 * 60_000, '1h': 15 * 60_000, '6h': 15 * 60_000, '24h': 15 * 60_000 });
    expect(LP_RETAIN_MS['1h']).toBe(POOL_STALE_MAX_MS);
    const t = 1_800_000_000_000;
    for (const tf of ['1h', '24h'] as const) {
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
    // The background pass ranked (and checkpointed) every timeframe of every DEX — no request asked for 5M, 6H or 24H.
    // DEX families only: there is no cross-DEX ranking.
    const scopes = ['meteora', 'orca', 'raydium'];
    const keys = ['5m', '15m', '30m', '1h', '6h', '24h'].flatMap((tf) => scopes.map((f) => `${RANKING_PREFIX}${tf}:${f}`));
    expect([...stored.keys()].filter((k) => !/:\d+$/.test(k)).sort()).toEqual(keys.sort());
    // A new object (deploy): no pool values in memory, nothing fetched yet.
    const fresh = liveCore({ windows: complete(ALL_WINDOWS) });
    expect(fresh.restoreRankings(decodeRankings(stored))).toBe(18);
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
    expect(kept).toHaveLength(16);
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

  it('a held-over on-chain value is shown with ITS OWN interval and is not ranked against current windows', async () => {
    const t = Date.now();
    const keptEnd = t - 4 * 60_000; // verified 4 minutes ago
    const base = complete(ALL_WINDOWS);
    const windows: Windows = (a, n) => {
      const v = base(a, n);
      if (!v || a !== R_USDC) return v;
      return { ...v, retained: { '1h': 'being verified' }, retainedWindow: { '1h': { at: keptEnd, end: keptEnd } } };
    };
    const { api } = await seed({ windows, now: () => t, pendingMax: 0.5 });
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const row = res.pools.find((p) => p.address === R_USDC)!;
    expect(row.retained['1h']).toBe('being verified');
    expect(row.windows!['1h']!.end).toBe(Math.floor(keptEnd / 1000)); // not the current window's end
    expect(row.windows!['1h']!.start).toBe(Math.floor((keptEnd - 3_600_000) / 1000));
    expect(row.lp).toBeNull(); // never ranked against current windows…
    expect(res.pools.find((p) => p.address === R_SOL)!.lp).not.toBeNull(); // …its neighbours still are
  });

  it('repeated Markets requests read the published snapshot only: no source calls, no collector reads, no RPC dependency at all', async () => {
    let reads = 0;
    const windows: Windows = (a, n) => {
      reads++;
      return complete(ALL_WINDOWS)(a, n);
    };
    const t = Date.now();
    const { api, core, calls } = await seed({ windows, now: () => t });
    await api<AssetListResponse>('/api/assets?timeframe=1h');
    const sourceCalls = calls.length;
    reads = 0;
    core.autoRefresh = false; // from here on, only reader requests
    for (let i = 0; i < 20; i++) await api<AssetListResponse>('/api/assets?timeframe=1h');
    // Within the refresh cadence, 20 page loads fetch nothing new from the DEX sources…
    expect(calls.length).toBe(sourceCalls);
    // …and do not even read the collector: its verified windows were overlaid once, when the pool state was published,
    // so every row and the ranking beside it carry the same windows (the live core has no RPC client at all).
    expect(reads).toBe(0);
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
    it(`${family} rankings refresh with zero Markets requests: every timeframe, at every pool-state publish, from its own HTTP API and the collector's windows`, async () => {
      // Start one minute into a 5-minute bucket: the +30 s steps below must not open a new Meteora bucket, whose history
      // pass would (by design) re-rank the bucket timeframes at that moment and reset their cadence clock.
      let t = Date.now() - (Date.now() % 300_000) + 60_000;
      let reads = 0;
      const windows: Windows = (a, n) => (reads++, complete(ALL_WINDOWS)(a, n));
      const { core, calls } = await seed({ windows, now: () => t, request: false });
      expect(core.hasInterest()).toBe(false); // nobody has ever asked (and requests register none)
      for (const tf of TFS) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t });
      expect(core.lpUniverse('1h', t).scores.get(address)).toMatchObject({ family, feeSource: 'onchain' });
      expect(calls.some((u) => hostRe.test(host(u)))).toBe(true);
      expect(reads).toBeGreaterThan(0); // verified on-chain windows, read from the collector
      // 30 s later the central pool refresh runs (every 30 s, whoever is looking) and publishes: EVERY timeframe is
      // re-ranked from exactly the state it published (no separate cadence that could lag the rows).
      const n = calls.length;
      t += 30_000;
      await core.tick();
      expect(calls.slice(n).some((u) => hostRe.test(host(u)))).toBe(true);
      for (const tf of TFS) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t });
      // A tick with no pool refresh due publishes nothing: the rankings keep their time (still ranked: rows are live).
      t += 5_000;
      await core.tick();
      for (const tf of TFS) expect(core.lpUniverse(tf, t).stateByVenue[family]).toEqual({ status: 'ranked', rankedAt: t - 5_000 });
      t += 25_000;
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
    // Every DEX keeps a served ranking. Meteora's bucket timeframes say "refreshing" while the current bucket's history
    // pass is still completing (their score and rows then both describe the previous bucket), "ranked" once it is in.
    for (const tf of TFS) {
      for (const f of ['meteora', 'raydium', 'orca']) {
        const st = core.lpUniverse(tf, t).stateByVenue[f]!.status;
        if (f === 'meteora' && ['5m', '15m', '30m', '6h'].includes(tf)) expect(['ranked', 'refreshing']).toContain(st);
        else expect(st).toBe('ranked');
      }
    }
    // The first visitor of the morning: scores at once, ranked by the background pass (not by this request).
    t += 5_000;
    const rankNow = vi.spyOn(core, 'rankNow');
    core.autoRefresh = false; // the visitor's request alone: the background loop is not run by it
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(rankNow).not.toHaveBeenCalled();
    for (const f of ['meteora', 'raydium', 'orca']) expect(list.lpStateByVenue![f]).toEqual({ status: 'ranked', rankedAt: lastPass });
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    for (const f of ['meteora', 'raydium', 'orca']) expect(venueOf(nv, f)).toMatchObject({ ready: true, status: 'ranked', rankedAt: lastPass });
    expect(venueOf(nv, 'raydium').usdc!.address).toBe(R_USDC);
    expect(venueOf(nv, 'orca').usdc!.address).toBe(O_USDC);
    expect(renderToStaticMarkup(createElement(AssetCard, { a: nv, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }))).not.toMatch(/scores (warming up|expired)/);
    // Twenty more page loads: still no ranking, and nothing is fetched by them.
    core.autoRefresh = false;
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

// ---- BEST among the selected DEXes: the highest real venue score (no cross-DEX ranking) ----------------------------

describe('BEST LP Score (pure): the highest existing venue score among the selected DEXes', () => {
  const cell = (family: string, score: number, lpFeesUsd: number) => ({ family, address: `${family}-${score}-${lpFeesUsd}`, lp: { score, lpFeesUsd } as LpScore });

  it('picks the single highest venue score and returns that very candidate (its pool, DEX and score), never a new number', () => {
    const m = cell('meteora', 90, 400);
    const o = cell('orca', 95, 1_200);
    const r = cell('raydium', 88, 230);
    expect(bestAmongVenues([m, o, r])).toBe(o);
    expect(bestAmongVenues([m, null, r])).toBe(m);
    expect(bestAmongVenues([null, undefined])).toBeNull();
    expect(bestAmongVenues([])).toBeNull();
  });

  it('ties: the higher LP fees, then Meteora, Raydium, Orca', () => {
    const m = cell('meteora', 90, 100);
    const r = cell('raydium', 90, 300);
    const o = cell('orca', 90, 300);
    expect(bestAmongVenues([m, r, o])).toBe(r);
    expect(bestAmongVenues([o, r])).toBe(r);
    expect(bestAmongVenues([o, cell('meteora', 90, 300)])!.family).toBe('meteora');
  });
});

describe('BEST through the API: a real visible pool, the same score as its DEX cell, and the LP Score sort', () => {
  const SEVEN = [['meteora'], ['raydium'], ['orca'], ['meteora', 'raydium'], ['meteora', 'orca'], ['raydium', 'orca'], ['meteora', 'raydium', 'orca']] as const;
  const cellOf = (a: AssetListItem, family: string, quote: 'SOL' | 'USDC') => {
    const v = a.lpVenues.find((x) => x.family === family);
    return (quote === 'SOL' ? v?.sol : v?.usdc) ?? null;
  };
  /** The highest venue score among the selected DEXes' cells (what BEST and the sort must equal). */
  const highest = (a: AssetListItem, dexes: readonly string[], quote: 'SOL' | 'USDC') => {
    const scores = dexes.map((f) => cellOf(a, f, quote)?.lp.score).filter((x): x is number => x !== undefined);
    return scores.length > 0 ? Math.max(...scores) : null;
  };

  it('no cross-DEX percentile ranking exists: every served score is a venue score, and no combined field is returned', async () => {
    const { api, core } = await seed({ windows: complete(ALL_WINDOWS) });
    const u = core.lpUniverse('1h');
    expect('combos' in u).toBe(false);
    for (const s of u.scores.values()) expect(['meteora', 'raydium', 'orca']).toContain(s.family);
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    for (const a of list.items) expect('lpSelected' in a).toBe(false);
    expect('lpSelectedState' in list).toBe(false);
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    for (const p of pools.pools) {
      expect('lpSelected' in p).toBe(false);
      if (p.lp) expect(p.lp.family).toBe(p.family);
    }
  });

  it('all seven DEX selections: BEST is the selected DEXes\' highest venue cell (the same pool and score object); none for one DEX', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const dexes of SEVEN) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}`);
      for (const a of list.items) {
        if (dexes.length === 1) {
          expect(a.lpBest).toBeNull();
          continue;
        }
        expect(a.lpBest!.scope).toEqual([...dexes]);
        for (const quote of ['SOL', 'USDC'] as const) {
          const best = (quote === 'SOL' ? a.lpBest!.sol : a.lpBest!.usdc).best;
          const want = highest(a, dexes, quote);
          if (want === null) {
            expect(best).toBeNull();
            continue;
          }
          expect(best!.lp.score).toBe(want);
          expect(dexes).toContain(best!.family as never); // a selected DEX's pool
          expect(best!.lp.family).toBe(best!.family); // its own venue score, never a combined universe
          expect(best).toEqual(cellOf(a, best!.family, quote)); // exactly that DEX's cell: same pool, same score
        }
      }
    }
    // The worked example: NVDAx USDC with Meteora + Orca is the higher of those two cells, Raydium never enters.
    const nv = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca')).items.find((a) => a.mint === NVDAX)!;
    const m = cellOf(nv, 'meteora', 'USDC')!;
    const o = cellOf(nv, 'orca', 'USDC')!;
    expect(nv.lpBest!.usdc.best!.address).toBe((o.lp.score > m.lp.score || (o.lp.score === m.lp.score && o.lp.lpFeesUsd > m.lp.lpFeesUsd) ? o : m).address);
  });

  it('the BEST pool is always one of the card\'s visible top rows, showing the same score', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const dexes of SEVEN.filter((d) => d.length > 1)) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}`);
      for (const a of list.items) {
        for (const quote of ['SOL', 'USDC'] as const) {
          const best = (quote === 'SOL' ? a.lpBest!.sol : a.lpBest!.usdc).best;
          if (!best) continue;
          const row = a.venues.find((v) => v.family === best.family)?.[quote === 'SOL' ? 'sol' : 'usdc'];
          expect(row?.address).toBe(best.address);
          expect(row!.lp!.score).toBe(best.lp.score);
        }
      }
    }
  });

  // R_SOL trades more (20k) but R_SOL_SMALL (15k on a third of the TVL) has the higher Raydium LP Score.
  const PROMOTE = { ...ALL_WINDOWS, [R_SOL_SMALL]: 15_000 };

  it('each DEX × quote top row is that venue\'s highest-scoring pool, promoted over a higher-volume pool, which moves to Other pools', async () => {
    const { api } = await seed({ windows: complete(PROMOTE) });
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const by = new Map(pools.pools.map((p) => [p.address, p]));
    // Precondition: volume and LP Score disagree on the Raydium SOL pools.
    expect(by.get(R_SOL)!.volumes['1h']!).toBeGreaterThan(by.get(R_SOL_SMALL)!.volumes['1h']!);
    expect(by.get(R_SOL_SMALL)!.lp!.score).toBeGreaterThan(by.get(R_SOL)!.lp!.score);
    const ray = pools.venues!.find((v) => v.family === 'raydium')!;
    expect(ray.sol).toBe(R_SOL_SMALL);
    expect(ray.others).toContain(R_SOL);
    expect(ray.others).not.toContain(R_SOL_SMALL);
    const nv = (await api<AssetListResponse>('/api/assets?timeframe=1h')).items.find((a) => a.mint === NVDAX)!;
    expect(nv.venues.find((v) => v.family === 'raydium')!.sol!.address).toBe(R_SOL_SMALL);
    expect(cellOf(nv, 'raydium', 'SOL')!.address).toBe(R_SOL_SMALL);
    // Every venue × quote: the top row is the highest-scoring pool of that venue and quote (when any is scored).
    for (const v of pools.venues!) {
      for (const quote of ['SOL', 'USDC'] as const) {
        const top = quote === 'SOL' ? v.sol : v.usdc;
        const scored = pools.pools.filter((p) => p.family === v.family && p.quoteKind === quote && p.lp);
        if (scored.length === 0) continue;
        expect(by.get(top!)!.lp!.score).toBe(Math.max(...scored.map((p) => p.lp!.score)));
        expect(top).toBe(cellOf(nv, v.family, quote)!.address);
      }
    }
  });

  it('LP Score sorts order every asset by the exact score of its BEST pool (one DEX: its venue score); unscored last', async () => {
    const { api } = await seed({ windows: complete(PROMOTE) });
    for (const dexes of SEVEN) {
      for (const quote of ['sol', 'usdc'] as const) {
        const Q = quote === 'sol' ? 'SOL' : 'USDC';
        for (const dir of ['desc', 'asc'] as const) {
          const list = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}&sort=lp:${quote}&direction=${dir}`);
          const shown = list.items.map((a) => (dexes.length > 1 ? ((Q === 'SOL' ? a.lpBest!.sol : a.lpBest!.usdc).best?.lp.score ?? null) : (cellOf(a, dexes[0], Q)?.lp.score ?? null)));
          // The sort key is the displayed score itself.
          expect(shown).toEqual(list.items.map((a) => highest(a, dexes, Q)));
          const scored = shown.filter((x): x is number => x !== null);
          expect(scored).toEqual([...scored].sort((a, b) => (dir === 'desc' ? b - a : a - b)));
          expect(shown.slice(scored.length).every((x) => x === null)).toBe(true);
        }
      }
    }
  });

  it('one DEX selected: the LP Score sort equals that venue\'s own sort', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const f of ['meteora', 'raydium', 'orca'] as const) {
      const viaPoolSort = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${f}&sort=lp:usdc&direction=desc`);
      const viaVenueSort = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${f}&sort=lp:usdc:${f}&direction=desc`);
      expect(viaPoolSort.items.map((a) => a.mint)).toEqual(viaVenueSort.items.map((a) => a.mint));
    }
  });

  it('a selected DEX without a ranking is left out of BEST (and of the sort) and named; it never blocks the others', async () => {
    let t = Date.now();
    const { api, core, script } = await seed({ windows: complete(ALL_WINDOWS), now: () => t });
    script.fail = { orca: 100_000 };
    for (let i = 0; i < 62; i++) {
      t += 60_000;
      await core.tick();
    }
    expect(core.lpUniverse('1h', t).stateByVenue.orca!.status).toBe('expired');
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca&sort=lp:usdc');
    const nv = list.items.find((a) => a.mint === NVDAX)!;
    expect(nv.lpBest!.usdc.unranked).toEqual(['orca']);
    expect(nv.lpBest!.usdc.best!.family).toBe('meteora');
    expect(nv.lpBest!.usdc.best).toEqual(cellOf(nv, 'meteora', 'USDC'));
  });

  // Each metric: the winner is the single highest pool among the selected DEXes, never the sum across them.
  const winners = [
    ['raydium', { ...ALL_WINDOWS, [R_USDC]: 600_000, [O_USDC]: 1_000 }],
    ['orca', { ...ALL_WINDOWS, [O_USDC]: 200_000 }],
    ['meteora', { ...ALL_WINDOWS, [R_USDC]: 1_000, [O_USDC]: 1_000 }],
  ] as const;
  for (const [family, windows] of winners) {
    it(`LP fees, pool volume and Vol/TVL take the single highest pool — here on ${family} — never a sum`, async () => {
      const { api } = await seed({ windows: complete(windows) });
      const pools = (await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.filter((p) => p.quoteKind === 'USDC');
      const o = (await api<AssetListResponse>('/api/assets?timeframe=1h')).items.find((a) => a.mint === NVDAX)!.lpBest!.usdc;
      const figures = {
        lpFees: pools.map((p) => [p, p.fees['1h']!.usd] as const),
        poolVolume: pools.map((p) => [p, p.volumes['1h']!] as const),
        volTvl: pools.map((p) => [p, p.volumes['1h']! / p.liquidityUsd!] as const),
      };
      for (const [metric, list] of Object.entries(figures) as [keyof typeof figures, (typeof figures)['lpFees']][]) {
        const [best, value] = list.reduce((b, x) => (x[1] > b[1] ? x : b));
        expect(o[metric]).toMatchObject({ address: best.address, family, dexName: best.familyName, pair: 'NVDAx / USDC' });
        expect(o[metric]!.value).toBeCloseTo(value, 6);
        expect(o[metric]!.value).toBeLessThan(list.reduce((s, x) => s + x[1], 0));
      }
      for (const [key, metric] of [['lp_fees', 'lpFees'], ['pool_volume', 'poolVolume'], ['vol_tvl', 'volTvl']] as const) {
        const sorted = await api<AssetListResponse>(`/api/assets?timeframe=1h&sort=${key}:usdc&direction=desc`);
        const v = sorted.items.map((a) => a.lpBest!.usdc[metric]?.value ?? null).filter((x): x is number => x !== null);
        expect(v).toEqual([...v].sort((a, b) => b - a));
      }
    });
  }

  it('with Meteora + Orca selected, a larger Raydium pool never wins a metric', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const mo = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca')).items.find((a) => a.mint === NVDAX)!.lpBest!.usdc;
    for (const metric of ['lpFees', 'poolVolume', 'volTvl'] as const) expect(mo[metric]!.family).not.toBe('raydium');
  });

  it('a restart restores venue rankings only; cross-DEX checkpoints of the earlier version are found as stale and never served', async () => {
    const stored = new Map<string, unknown>();
    const saveRanking = async (r: LpRanking) => {
      for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    };
    const { core } = await seed({ windows: complete(ALL_WINDOWS), saveRanking });
    expect([...stored.keys()].every((k) => /^lp:rank:v1:(5m|15m|30m|1h|6h|24h):(meteora|raydium|orca)(:\d+)?$/.test(k))).toBe(true);
    // An earlier version's checkpoint ('overall-usdc', 'meteora+orca-sol').
    const venue = decodeRankings(stored).find((r) => r.tf === '1h' && r.family === 'orca')!;
    for (const family of ['overall-usdc', 'meteora+orca-sol']) for (const [k, v] of Object.entries(encodeRanking({ ...venue, family }))) stored.set(k, v);
    const stale = staleRankingKeys(stored.keys());
    expect(stale.length).toBeGreaterThanOrEqual(4);
    expect(stale.every((k) => k.includes('overall-usdc') || k.includes('meteora+orca-sol'))).toBe(true);
    const fresh = liveCore({ windows: complete(ALL_WINDOWS) });
    const venues = decodeRankings(stored).filter((r) => ['meteora', 'raydium', 'orca'].includes(r.family)).length;
    expect(fresh.restoreRankings(decodeRankings(stored))).toBe(venues); // the stale ones are skipped
    const before = core.lpUniverse('1h');
    const u = fresh.lpUniverse('1h');
    for (const [a, s] of before.scores) expect(u.scores.get(a)).toMatchObject({ score: s.score, family: s.family });
  });

  // MIN LP FEES: filter → eligible pools → the highest existing venue score. R_SOL_SMALL has the higher Raydium score
  // but the lower fees; with a floor between the two, R_SOL (lower score, higher fees) is the eligible winner.
  const floorBetween = async (api: Awaited<ReturnType<typeof seed>>['api']) => {
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const hi = pools.pools.find((p) => p.address === R_SOL_SMALL)!;
    const lo = pools.pools.find((p) => p.address === R_SOL)!;
    expect(hi.lp!.score).toBeGreaterThan(lo.lp!.score);
    expect(hi.fees['1h']!.usd).toBeLessThan(lo.fees['1h']!.usd);
    return { hi, lo, floor: Math.round(((hi.fees['1h']!.usd + lo.fees['1h']!.usd) / 2) * 100) / 100 };
  };

  it('MIN LP FEES: a higher-scoring pool below the floor is not the winner; the qualifying pool is the cell, the top row and BEST, with its own score', async () => {
    const { api } = await seed({ windows: complete(PROMOTE) });
    const { hi, lo, floor } = await floorBetween(api);
    const nv = (await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=raydium,orca&minFees=${floor}`)).items.find((a) => a.mint === NVDAX)!;
    // Venue cell: the eligible winner and its published score (not re-scored: the same number its row shows unfiltered).
    expect(cellOf(nv, 'raydium', 'SOL')!.address).toBe(R_SOL);
    expect(cellOf(nv, 'raydium', 'SOL')!.lp.score).toBe(lo.lp!.score);
    expect(cellOf(nv, 'raydium', 'SOL')!.lp).toEqual(lo.lp);
    // Promoted row: the same pool and score.
    const row = nv.venues.find((v) => v.family === 'raydium')!.sol!;
    expect(row.address).toBe(R_SOL);
    expect(row.lp!.score).toBe(lo.lp!.score);
    // BEST (Raydium + Orca; NVDAx has no Orca SOL pool): the same pool and score — never the 'hi' score above the floor.
    expect(nv.lpBest!.sol.best).toEqual(cellOf(nv, 'raydium', 'SOL'));
    expect(nv.lpBest!.sol.best!.lp.score).not.toBe(hi.lp!.score);
    // Every winner the card names reaches the floor (scores, BEST and the metric winners).
    for (const quote of ['sol', 'usdc'] as const) {
      const part = nv.lpBest![quote];
      if (part.best) expect(part.best.lp.lpFeesUsd).toBeGreaterThanOrEqual(floor);
      for (const m of [part.lpFees, part.poolVolume, part.volTvl]) if (m) expect([R_USDC, R_SOL, O_USDC]).toContain(m.address);
    }
    for (const v of nv.lpVenues) for (const c of [v.sol, v.usdc]) if (c) expect(c.lp.lpFeesUsd).toBeGreaterThanOrEqual(floor);
  });

  it('MIN LP FEES: the LP Score sort uses the eligible winner\'s score; removing the filter restores the original winner everywhere', async () => {
    const { api } = await seed({ windows: complete(PROMOTE) });
    const { hi, lo, floor } = await floorBetween(api);
    for (const dexes of [['raydium'], ['raydium', 'orca'], ['meteora', 'raydium', 'orca']] as const) {
      const filtered = await api<AssetListResponse>(`/api/assets?timeframe=1h&dex=${dexes.join(',')}&minFees=${floor}&sort=lp:sol&direction=desc`);
      const shown = filtered.items.map((a) => (dexes.length > 1 ? (a.lpBest!.sol.best?.lp.score ?? null) : (cellOf(a, dexes[0], 'SOL')?.lp.score ?? null)));
      expect(shown).toEqual(filtered.items.map((a) => highest(a, dexes, 'SOL')));
      const scored = shown.filter((x): x is number => x !== null);
      expect(scored).toEqual([...scored].sort((a, b) => b - a));
      expect(cellOf(filtered.items.find((a) => a.mint === NVDAX)!, 'raydium', 'SOL')!.lp.score).toBe(lo.lp!.score);
    }
    // No filter: the higher-scoring pool is back as the cell, the top row and BEST.
    const plain = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium,orca')).items.find((a) => a.mint === NVDAX)!;
    expect(cellOf(plain, 'raydium', 'SOL')!.address).toBe(R_SOL_SMALL);
    expect(cellOf(plain, 'raydium', 'SOL')!.lp.score).toBe(hi.lp!.score);
    expect(plain.venues.find((v) => v.family === 'raydium')!.sol!.address).toBe(R_SOL_SMALL);
    expect(plain.lpBest!.sol.best!.address).toBe(R_SOL_SMALL);
  });

  it('MIN LP FEES: the pools endpoint picks the same eligible top row (Other pools never repeat it); scores and universes are untouched', async () => {
    const { api, core } = await seed({ windows: complete(PROMOTE) });
    const { floor } = await floorBetween(api);
    const before = core.lpUniverse('1h');
    const scores = new Map(before.scores);
    const unfiltered = await api<AssetListResponse>('/api/assets?timeframe=1h');
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h&minFees=${floor}`);
    const ray = pools.venues!.find((v) => v.family === 'raydium')!;
    expect(ray.sol).toBe(R_SOL);
    expect(ray.others).not.toContain(R_SOL);
    expect(ray.others).not.toContain(R_SOL_SMALL); // below the floor: not an opportunity under this filter
    // The filter chooses among published scores; it never re-ranks: same scores, same universes.
    const filtered = await api<AssetListResponse>(`/api/assets?timeframe=1h&minFees=${floor}`);
    expect(filtered.lpUniverseByVenue).toEqual(unfiltered.lpUniverseByVenue);
    const after = core.lpUniverse('1h');
    expect(after.scores.size).toBe(scores.size);
    for (const [a, s] of scores) expect(after.scores.get(a)).toEqual(s);
    for (const p of pools.pools) if (p.lp) expect(p.lp).toEqual(scores.get(p.address));
  });

  it('a Meteora-only scope has no BEST row', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS), vars: { LIVE_DEX_SCOPE: 'meteora' } });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.items.every((a) => a.lpBest === null)).toBe(true);
  });

  it('the card: a BEST row naming the winning DEX and pool with its own score, the winning row tagged BEST; nothing for one DEX', async () => {
    const { api } = await seed({ windows: complete(PROMOTE) });
    const card = (a: AssetListItem, dexes: readonly ('meteora' | 'raydium' | 'orca')[]) => renderToStaticMarkup(createElement(AssetCard, { a, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes }));
    const nv = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora,orca')).items.find((a) => a.mint === NVDAX)!;
    const best = nv.lpBest!.usdc.best!;
    const html = card(nv, ['meteora', 'orca']);
    expect(html).toContain('lpm-row is-best');
    expect(html).toContain('>BEST<');
    expect(html).toContain(`BEST USDC · ${best.lp.score} — ${best.dexName}`);
    expect(html).toContain(`Pool: NVDAx / USDC · ${best.dexName}`);
    expect(html).toContain('Not a cross-DEX ranking');
    expect(html).not.toMatch(/OVERALL|SELECTED|Selected-DEX|Overall USDC/);
    // The winning pool's visible row carries the BEST tag.
    expect(html.match(/class="best-tag"/g)?.length).toBe([nv.lpBest!.sol.best, nv.lpBest!.usdc.best].filter(Boolean).length);
    // The venue rows stay.
    expect(html).toContain('lpm-row dex-meteora');
    // Section A: the figures (market figures, then the underlying block) sit between the identity and the LP Score panel.
    expect(html).toMatch(/<div class="card-figs"><dl class="card-market">[\s\S]*?<\/dl><dl class="card-under[^"]*">[\s\S]*?<\/dl><\/div><div class="card-lp">/);
    const one = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=orca')).items.find((a) => a.mint === NVDAX)!;
    const single = card(one, ['orca']);
    expect(single).not.toContain('is-best');
    expect(single).not.toContain('best-tag');
  });
});

describe('Raydium / Orca "0 of 20" regression: a stream outage or an asset without a pool is never an insufficient universe', () => {
  const R_O = [R_USDC, R_SOL, R_SOL_SMALL, O_USDC, T_R_USDC, T_O_SOL];
  const card = (a: AssetListItem, timeframe: '5m' | '1h' = '5m') => renderToStaticMarkup(createElement(AssetCard, { a, timeframe, lpReady: true, othersOpen: false, onToggleOthers: () => undefined }));
  /** The collector: every Raydium / Orca pool observed; `down` = its stream is not connected (no window view at all). */
  const stream = () => {
    const s = { down: false };
    const windows: Windows = (a, n) => (s.down ? null : complete(ALL_WINDOWS)(a, n));
    return { s, windows, tracked: (a: string) => R_O.includes(a) };
  };
  /** One venue's matrix row (the fixture's Meteora universe is tiny, so only Raydium / Orca rows are asserted). */
  const rowOf = (html: string, family: string) => {
    const at = html.indexOf(`lpm-row dex-${family}`);
    expect(at).toBeGreaterThan(0);
    return html.slice(at, html.indexOf('</div>', at));
  };

  it('stream outage: no empty ranking is published or checkpointed; the last valid ranking stays, then the state says "data unavailable", never "0 of 20"', async () => {
    let t = Date.now();
    const stored = new Map<string, unknown>();
    const saveRanking = async (r: LpRanking) => {
      for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    };
    const { s, windows, tracked } = stream();
    const { api, core } = await seed({ windows, tracked, now: () => t, saveRanking });
    await api<AssetListResponse>('/api/assets?timeframe=5m');
    t += 61_000;
    await core.tick();
    const ok = await api<AssetListResponse>('/api/assets?timeframe=5m');
    expect(ok.lpStateByVenue!.raydium).toMatchObject({ status: 'ranked' });
    const universe = { raydium: ok.lpUniverseByVenue.raydium!, orca: ok.lpUniverseByVenue.orca! };
    expect(universe.raydium).toBeGreaterThan(0);
    expect(universe.orca).toBeGreaterThan(0);
    const scoreOf = (l: AssetListResponse) => l.items.find((a) => a.mint === NVDAX)!.lpVenues.find((v) => v.family === 'raydium')!.usdc!.lp.score;
    const score = scoreOf(ok);

    // The stream goes down (production 2 Nov 2026: the keyless WebSocket refused every connection with HTTP 401).
    s.down = true;
    for (let i = 0; i < 3; i++) {
      t += 61_000;
      await core.tick();
    }
    const out = await api<AssetListResponse>('/api/assets?timeframe=5m');
    for (const f of ['raydium', 'orca'] as const) {
      // Never an empty population ranked as "complete": the previous ranking is still served, its count unchanged.
      expect(out.lpStateByVenue![f]).toMatchObject({ status: 'refreshing', shortWindows: 'unavailable' });
      expect(out.lpUniverseByVenue[f]).toBe(universe[f]);
      expect(out.lpReadyByVenue[f]).toBe(true);
    }
    expect(scoreOf(out)).toBe(score);
    // Meteora has no on-chain windows: unaffected.
    expect(out.lpStateByVenue!.meteora).toMatchObject({ status: 'ranked' });
    expect(out.lpStateByVenue!.meteora!.shortWindows).toBeUndefined();
    // Nothing empty was checkpointed: a restart cannot bring an outage's "0 of 20" back.
    for (const r of decodeRankings(stored)) if (r.family !== 'meteora' && r.tf !== '24h') expect(r.universe).toBeGreaterThan(0);

    // Past the 5M ranking's lifetime, still down: the venue says the data is unavailable — not "insufficient universe".
    t += LP_RETAIN_MS['5m'];
    await core.tick();
    const later = await api<AssetListResponse>('/api/assets?timeframe=5m');
    expect(later.lpStateByVenue!.raydium).toMatchObject({ status: 'expired', shortWindows: 'unavailable' });
    const nv = later.items.find((a) => a.mint === NVDAX)!;
    expect(nv.lpVenues.find((v) => v.family === 'raydium')).toMatchObject({ ready: false, shortWindows: 'unavailable', usdc: null, sol: null });
    const html = card(nv);
    for (const f of ['raydium', 'orca']) {
      expect(rowOf(html, f)).toContain('5M on-chain data unavailable · stream not connected');
      expect(rowOf(html, f)).not.toContain('insufficient universe');
      expect(rowOf(html, f)).not.toMatch(/0 of 20/);
    }
    // Pool rows: in the observation set, stream down — not "outside the live observation set".
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=5m`);
    const ray = pools.pools.find((p) => p.address === R_USDC)!;
    expect(ray.windowsDown).toBe(true);
    expect(ray.lpReason).toContain('on-chain data unavailable');
    expect(ray.lpReason).not.toContain('outside');
    expect(html).not.toContain('not currently monitored');

    // The stream returns: windows complete again, a ranking is published at once with the real population.
    s.down = false;
    t += 61_000;
    await core.tick();
    const back = await api<AssetListResponse>('/api/assets?timeframe=5m');
    expect(back.lpStateByVenue!.raydium).toMatchObject({ status: 'ranked' });
    expect(back.lpStateByVenue!.raydium!.shortWindows).toBeUndefined();
    expect(back.lpUniverseByVenue.raydium).toBe(universe.raydium);
  });

  it('an asset with no scoreable pool on a DEX whose universe is large enough shows its own reason, never "N of 20 pools traded"', async () => {
    // TTWO's Raydium pool is outside the observation set (no window); NVDAx's three Raydium pools are scored. The
    // fixture's minimum is set to those three — the stand-in for a production universe of more than 20 traded pools.
    const windows: Windows = (a, n) => (a === T_R_USDC ? null : complete(ALL_WINDOWS)(a, n));
    const { api, core } = await seed({ windows, tracked: (a) => R_O.includes(a) && a !== T_R_USDC, minUniverse: 3 });
    await api<AssetListResponse>('/api/assets?timeframe=1h');
    await core.tick();
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpUniverseByVenue.raydium).toBe(3);
    const tt = list.items.find((a) => a.mint === TTWO)!;
    const ray = tt.lpVenues.find((v) => v.family === 'raydium')!;
    expect(ray).toMatchObject({ ready: true, universe: 3, usdc: null, sol: null });
    // The card with that venue's production-sized population (34 traded Raydium pools): TTWO's own reason.
    const big = { ...tt, lpVenues: tt.lpVenues.map((v) => (v.family === 'raydium' ? { ...v, universe: 34 } : v)) };
    const row = rowOf(card(big, '1h'), 'raydium');
    expect(row).not.toContain('insufficient universe');
    expect(row).not.toMatch(/\d+ of \d+ pools traded/);
    expect(row).toContain('not monitored');
    // Its pool row says the same (asset-local), never the DEX-wide population.
    const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(pools.pools.find((p) => p.address === T_R_USDC)!.lpReason).toContain('not currently monitored');
    // And the pure matrix with a production-sized universe (34 ≥ 20) and no pool for this asset: the asset's own state.
    const m = renderToStaticMarkup(
      createElement(LpMatrix, {
        venues: [{ family: 'raydium', name: 'Raydium', ready: true, status: 'ranked', rankedAt: Date.now(), universe: 34, sol: null, usdc: null }],
        quotes: ['SOL', 'USDC'],
        timeframe: '5m',
        states: { raydium: { kind: 'no_pool', text: 'no 5M figure for these 2 pools right now', short: 'no 5M figure' } },
      }),
    );
    expect(m).toContain('no 5M figure for these 2 pools right now');
    expect(m).not.toMatch(/insufficient|of 20/);
    // A genuinely small universe (healthy windows) still says so, with the count.
    const small = renderToStaticMarkup(createElement(LpMatrix, { venues: [{ family: 'orca', name: 'Orca', ready: true, status: 'ranked', rankedAt: Date.now(), universe: 7, sol: null, usdc: null }], quotes: ['SOL', 'USDC'], timeframe: '5m' }));
    expect(small).toContain('insufficient universe · 7 of 20 pools traded');
  });

  it('valid Raydium and Orca scores are restored after a restart (every timeframe); an empty checkpoint is not', async () => {
    const stored = new Map<string, unknown>();
    const saveRanking = async (r: LpRanking) => {
      for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    };
    const { core } = await seed({ windows: complete(ALL_WINDOWS), saveRanking });
    const before = core.lpUniverse('1h');
    // An earlier version's outage checkpoint: 5M Orca with an empty population.
    for (const [k, v] of Object.entries(encodeRanking({ tf: '5m', family: 'orca', at: Date.now(), universe: 0, pools: [] }))) stored.set(k, v);
    const fresh = liveCore({ windows: complete(ALL_WINDOWS) });
    expect(fresh.restoreRankings(decodeRankings(stored))).toBe(17);
    for (const tf of ['1h', '6h', '24h'] as const) {
      const u = fresh.lpUniverse(tf);
      for (const f of ['raydium', 'orca']) {
        expect(u.readyByVenue[f]).toBe(true);
        expect(u.universeByVenue[f]).toBeGreaterThan(0);
      }
    }
    const u = fresh.lpUniverse('1h');
    expect(u.bestByVenue[NVDAX]!.raydium!.USDC!.score.score).toBe(before.bestByVenue[NVDAX]!.raydium!.USDC!.score.score);
    expect(u.bestByVenue[NVDAX]!.orca!.USDC!.score.score).toBe(before.bestByVenue[NVDAX]!.orca!.USDC!.score.score);
    expect(u.bestByVenue[TTWO]!.orca!.SOL!.address).toBe(T_O_SOL);
    // 5M Orca: never ranked in this object (the empty checkpoint was skipped) — warming, not "0 of 20".
    expect(fresh.lpUniverse('5m').stateByVenue.orca!.status).toBe('warming');
  });

  it('removing the combined ranking scopes never deletes a venue ranking (heads or chunks)', () => {
    const keys = ['5m', '1h', '6h', '24h'].flatMap((tf) => ['meteora', 'raydium', 'orca'].flatMap((f) => [`${RANKING_PREFIX}${tf}:${f}`, `${RANKING_PREFIX}${tf}:${f}:0`, `${RANKING_PREFIX}${tf}:${f}:1`]));
    const old = ['overall-sol', 'overall-usdc', 'meteora+raydium-sol', 'raydium+orca-usdc'].flatMap((s) => [`${RANKING_PREFIX}5m:${s}`, `${RANKING_PREFIX}5m:${s}:0`]);
    const stale = staleRankingKeys([...keys, ...old]);
    expect(stale.sort()).toEqual(old.sort());
    for (const k of keys) expect(stale).not.toContain(k);
  });

  it('venue ranking counts are independent of BEST, DEX selection and filter-aware winner selection', async () => {
    const t = Date.now();
    const { api } = await seed({ windows: complete({ ...ALL_WINDOWS, [R_SOL_SMALL]: 15_000 }), now: () => t });
    const base = await api<AssetListResponse>('/api/assets?timeframe=1h');
    for (const q of ['dex=raydium,orca', 'dex=meteora,raydium,orca&sort=lp:sol&direction=desc', 'dex=raydium,orca&minFees=50', 'minFees=100000']) {
      const f = await api<AssetListResponse>(`/api/assets?timeframe=1h&${q}`);
      expect(f.lpUniverseByVenue).toEqual(base.lpUniverseByVenue);
      for (const a of f.items) for (const v of a.lpVenues) expect(v.universe).toBe(base.lpUniverseByVenue[v.family]);
    }
    // With a floor no pool reaches, every cell is empty, but no venue claims an insufficient universe.
    const none = (await api<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium,orca&minFees=100000')).items;
    for (const a of none) for (const f of ['raydium', 'orca']) expect(rowOf(card(a, '1h'), f)).not.toContain('insufficient universe');
  });
});

describe('DEX feature flags: Raydium and Orca asleep (Meteora-only product)', () => {
  const OFF = { DEX_RAYDIUM: 'off', DEX_ORCA: 'off' };
  const SLEEPING = [R_USDC, R_SOL, R_SOL_SMALL, O_USDC, T_R_USDC, T_O_SOL];
  const meteoraView = (p: AssetPoolsResponse['pools'][number]) => ({ address: p.address, volumes: p.volumes, fees: p.fees, liquidityUsd: p.liquidityUsd, score: p.lp?.score ?? null, universe: p.lp?.universe ?? null });

  it('the API serves Meteora only — pools, venues, scores, DEX split, readiness and filters — and never asks Raydium or Orca for anything', async () => {
    const { api, calls } = await seed({ windows: complete(ALL_WINDOWS), vars: OFF });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.items.map((a) => a.mint).sort()).toEqual([NVDAX, TTWO].sort());
    for (const a of list.items) {
      expect(a.lpVenues.map((v) => v.family)).toEqual(['meteora']);
      expect(a.venues.map((v) => v.family)).toEqual(['meteora']);
      expect(a.lpBest).toBeNull();
      expect(a.split!.shares.map((s) => s.family)).toEqual(['meteora']);
      expect(a.split!.unmeasured).toEqual([]);
      expect(a.dexes.map((d) => d.dexId).filter((id) => /raydium|orca/.test(id))).toEqual([]);
    }
    // Per-DEX readiness / universe / state maps describe Meteora alone (no "Raydium warming" anywhere).
    for (const m of [list.lpReadyByVenue, list.lpUniverseByVenue, list.lpStateByVenue!]) expect(Object.keys(m)).toEqual(['meteora']);
    const text = JSON.stringify(list);
    for (const addr of SLEEPING) expect(text).not.toContain(addr);
    // An old URL naming a sleeping DEX selects nothing extra: the same Meteora universe.
    const viaUrl = await api<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium,orca');
    expect(viaUrl.total).toBe(list.total);
    expect(viaUrl.items.flatMap((a) => a.venues.map((v) => v.family))).toEqual(['meteora', 'meteora']);
    for (const mint of [NVDAX, TTWO]) {
      const pools = await api<AssetPoolsResponse>(`/api/assets/${mint}/pools?timeframe=1h&dex=raydium`);
      expect(pools.pools.length).toBeGreaterThan(0);
      expect(new Set(pools.pools.map((p) => p.family))).toEqual(new Set(['meteora']));
      expect(pools.venues.map((v) => v.family)).toEqual(['meteora']);
      expect(Object.keys(pools.lpReadyByVenue)).toEqual(['meteora']);
      for (const addr of SLEEPING) expect(JSON.stringify(pools)).not.toContain(addr);
    }
    expect(await api<{ dexes: string[] }>('/api/config')).toEqual({ dexes: ['meteora'], tokenMarket: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], changeTimeframes: ['5m', '15m', '30m', '1h', '6h', '24h'] } });
    const filters = await api<FiltersResponse>('/api/filters');
    expect(filters.dexes.map((d) => d.id).filter((id) => /raydium|orca/.test(id))).toEqual([]);
    // No refresh, discovery or listing call ever went to a sleeping DEX's API.
    expect(calls.filter((u) => /raydium|orca/i.test(u))).toEqual([]);
  });

  it('Meteora is unchanged: the same Meteora pools, figures and LP Scores as with every DEX on', async () => {
    const on = await seed({ windows: complete(ALL_WINDOWS) });
    const onPools = (await on.api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.filter((p) => p.family === 'meteora').map(meteoraView);
    const onList = await on.api<AssetListResponse>('/api/assets?timeframe=1h');
    const off = await seed({ windows: complete(ALL_WINDOWS), vars: OFF });
    const offPools = (await off.api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.map(meteoraView);
    const offList = await off.api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(offPools).toEqual(onPools);
    expect(onPools.every((p) => p.score !== null)).toBe(true);
    const meteoraCell = (l: AssetListResponse, mint: string) => l.items.find((a) => a.mint === mint)!.lpVenues.find((v) => v.family === 'meteora');
    const sansTime = (v: ReturnType<typeof meteoraCell>) => ({ ...v, rankedAt: undefined });
    for (const mint of [NVDAX, TTWO]) expect(sansTime(meteoraCell(offList, mint))).toEqual(sansTime(meteoraCell(onList, mint)));
    expect(offList.lpUniverseByVenue.meteora).toBe(onList.lpUniverseByVenue.meteora);
    expect(offList.items.map((a) => a.volume)).toEqual(onList.items.map((a) => a.volume));
  });

  it('a sleeping DEX is never ranked or checkpointed; its stored rankings stay and are served again once it wakes', async () => {
    // Checkpoints from when every DEX was awake (real rankings of this fixture).
    const awake: LpRanking[] = [];
    await seed({ windows: complete(ALL_WINDOWS), saveRanking: async (r) => void awake.push(r) });
    const families = new Set(awake.map((r) => r.family));
    expect(families).toEqual(new Set(['meteora', 'raydium', 'orca']));
    const stored = new Map<string, unknown>();
    for (const r of awake) for (const [k, v] of Object.entries(encodeRanking(r))) stored.set(k, v);
    // Raydium and Orca asleep: only Meteora is ranked and checkpointed (nothing empty overwrites their checkpoints)…
    const asleep: LpRanking[] = [];
    await seed({ windows: complete(ALL_WINDOWS), vars: OFF, saveRanking: async (r) => void asleep.push(r) });
    expect(asleep.length).toBeGreaterThan(0);
    expect(new Set(asleep.map((r) => r.family))).toEqual(new Set(['meteora']));
    // …cleanup after a restart never deletes a sleeping DEX's keys…
    expect(staleRankingKeys(stored.keys())).toEqual([]);
    // …the Meteora-only object restores Meteora alone, and the same checkpoints come back whole once they wake.
    const decoded = decodeRankings(stored);
    const meteoraOnly = decoded.filter((r) => r.family === 'meteora').length;
    expect(meteoraOnly).toBeGreaterThan(0);
    expect(liveCore({ venues: ['meteora'] }).restoreRankings(decoded)).toBe(meteoraOnly);
    expect(liveCore({ venues: ['meteora', 'raydium', 'orca'] }).restoreRankings(decoded)).toBe(decoded.length);
  });

  it('the card is a Meteora-only card: no Raydium / Orca rows, labels, DEX volume shares or BEST', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS), vars: OFF });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    for (const a of list.items) {
      const html = renderToStaticMarkup(
        createElement(DexesProvider, { value: ['meteora'] }, createElement(AssetCard, { a, timeframe: '1h', lpReady: list.lpReady, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] })),
      );
      expect(html).not.toMatch(/raydium|orca/i);
      expect(html).not.toContain('DEX volume');
      expect(html).not.toContain('BEST');
      expect(html).not.toContain('on another DEX');
      expect(html).toContain('METEORA');
    }
    // With every DEX on, the same card shows the DEX volume shares again (nothing was removed).
    const all = await seed({ windows: complete(ALL_WINDOWS) });
    const a = (await all.api<AssetListResponse>('/api/assets?timeframe=1h')).items.find((x) => x.mint === NVDAX)!;
    expect(renderToStaticMarkup(createElement(AssetCard, { a, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }))).toContain('DEX volume');
  });
});

describe('15M / 30M through the API: Meteora from complete history buckets; token-market figures unavailable', () => {
  // The fixture's Meteora history: M_USDC $1,000 and $1 of LP fees in every complete 5-minute bucket, M_SOL $100 / $0.2.
  it('pool volume, LP fees, yield, Vol/TVL and LP Score at 15M = 3 buckets and 30M = 6 buckets; 5M / 1H / 6H / 24H unchanged', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const pools = async (tf: string) => new Map((await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=${tf}`)).pools.map((p) => [p.address, p]));
    const m15 = (await pools('15m')).get(M_USDC)!;
    const m30 = (await pools('30m')).get(M_USDC)!;
    expect(m15.volumes['15m']).toBe(3_000);
    expect(m30.volumes['30m']).toBe(6_000);
    expect(m15.fees['15m']).toEqual({ usd: 3, estimated: false });
    expect(m30.fees['30m']).toEqual({ usd: 6, estimated: false });
    expect(m15.windows!['15m']).toMatchObject({ buckets: 3, partial: false });
    expect(m30.windows!['30m']).toMatchObject({ buckets: 6, partial: false });
    expect((await pools('15m')).get(M_SOL)!.volumes['15m']).toBe(300);
    // Scored at 15M / 30M within Meteora from those exact inputs (yield = LP fees / TVL, Vol/TVL = volume / TVL).
    for (const [tf, p, v, f] of [['15m', m15, 3_000, 3], ['30m', m30, 6_000, 6]] as const) {
      expect(p.lp).toMatchObject({ family: 'meteora', volumeUsd: v, lpFeesUsd: f, liquidityUsd: 500_000, feeSource: 'native' });
      expect(p.lp!.feeYield).toBeCloseTo(f / 500_000, 12);
      expect(p.lp!.turnover).toBeCloseTo(v / 500_000, 12);
      expect(p.lpReason).toBeNull();
      void tf;
    }
    // The existing timeframes are untouched by the new ones.
    const m5 = (await pools('5m')).get(M_USDC)!;
    expect(m5.volumes['5m']).toBe(1_000);
    expect(m5.fees['5m']).toEqual({ usd: 1, estimated: false });
    expect(m5.windows!['5m']).toMatchObject({ buckets: 1, partial: false });
    expect((await pools('1h')).get(M_USDC)!.volumes['1h']).toBe(12_000);
    expect((await pools('6h')).get(M_USDC)!.volumes['6h']).toBe(72_000);
    expect((await pools('24h')).get(M_USDC)!.volumes['24h']).toBe(300_000);
  });

  it('token volume and its total are null at 15M / 30M (never another window); the price change there is sampled (none yet without history); present at 5M / 1H', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    for (const tf of ['15m', '30m']) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=${tf}`);
      expect(list.totalVolume).toBeNull();
      for (const a of list.items) {
        expect(a.volume).toBeNull();
        // Solume's own sampled change needs a price sample from 15 / 30 minutes earlier: none in a fresh test universe.
        expect(a.priceChange).toBeNull();
        expect(a.headlineChangeWindow).toBeNull();
        expect(a.priceUsd).not.toBeNull(); // the price itself is still current
      }
      // The card: — with the reason, no number from another window.
      const nv = list.items.find((a) => a.mint === NVDAX)!;
      const html = renderToStaticMarkup(createElement(TokenMarketProvider, { value: tokenMarketView('jupiter') }, createElement(AssetCard, { a: nv, timeframe: tf as '15m', lpReady: true, othersOpen: false, onToggleOthers: () => undefined })));
      const reason = 'Not available at ' + tf.toUpperCase() + ': Jupiter, Solume&#x27;s token-market source, reports token volume for 5M, 1H, 6H and 24H only';
      const pending = tf.toUpperCase() + ' price change not available yet: Solume computes it from its own samples of Jupiter&#x27;s price';
      // The token volume and change cells hold a dash (with the reason), never NVDAx's 5M $5,000 or 1H $100k.
      const cell = (cls: string) => html.slice(html.indexOf(`<dd class="${cls}"`), html.indexOf('</dd>', html.indexOf(`<dd class="${cls}"`)) + 5);
      expect(cell('num strong na')).toContain(`title="${reason}`);
      expect(cell('num strong na')).toMatch(/>—<\/dd>$/);
      expect(cell('num na')).toContain(`title="${pending}`);
      expect(cell('num na')).toMatch(/>—<\/dd>$/);
    }
    const h1 = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(h1.totalVolume).toBeGreaterThan(0);
    expect(h1.items.find((a) => a.mint === NVDAX)!.volume).toBe(100_000);
    expect((await api<AssetListResponse>('/api/assets?timeframe=5m')).items.find((a) => a.mint === NVDAX)!.volume).toBe(5_000);
  });

  it('a token sort at 15M / 30M ranks nothing (desc = asc = symbol order); at 5M it ranks by 5M token volume', async () => {
    const { api } = await seed({ windows: complete(ALL_WINDOWS) });
    const order = async (q: string) => (await api<AssetListResponse>(`/api/assets?${q}`)).items.map((a) => a.symbol);
    const bySymbol = await order('timeframe=15m&sort=symbol&direction=asc');
    for (const tf of ['15m', '30m']) {
      for (const sort of ['volume', 'change']) {
        expect(await order(`timeframe=${tf}&sort=${sort}&direction=desc`)).toEqual(bySymbol);
        expect(await order(`timeframe=${tf}&sort=${sort}&direction=asc`)).toEqual(bySymbol);
      }
    }
    // 5M: the 5M token volumes order the list (NVDAx 5,000 > TTWO 500), and the direction flips it.
    const desc = await order('timeframe=5m&sort=volume&direction=desc');
    expect(desc).toEqual(['NVDAx', 'TTWO']);
    expect(await order('timeframe=5m&sort=volume&direction=asc')).toEqual(['TTWO', 'NVDAx']);
  });
});
