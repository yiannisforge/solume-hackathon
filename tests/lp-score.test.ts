/**
 * LP Opportunity Score: the percentile score itself, fee-source precedence per
 * DEX (on-chain collector > native DEX figure > fixed-fee estimate > none), the
 * global universe (independent of page / filter), and the UI markers.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, PoolView } from '../src/shared/api-types';
import type { Timeframe } from '../src/shared/domain';
import { LP_WEIGHTS, MIN_SCORE_LIQUIDITY_USD, THIN_LIQUIDITY_USD, scoreUniverse, type LpInput, type LpScore } from '../src/shared/lp-score';
import { BestLpCell, LpScoreCell, TransferFeeWarning, lpTier, lpTitle } from '../src/frontend/components/LpScore';
import { PoolTable } from '../src/frontend/components/PoolTable';
import { pubkeyBytes } from '../src/worker/lib/base58';
import { lpInputFor, type LiveDeps, type LivePool } from '../src/worker/live/core';
import { loadLiveUniverse } from '../src/worker/live/universe';
import { parseLogs } from '../src/worker/onchain/events';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import accounts from './fixtures/onchain-pool-accounts.json';
import notes from './fixtures/onchain-notifications.json';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  dexApis,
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

const input = (address: string, volumeUsd: number | null, lpFeesUsd: number | null, liquidityUsd: number | null, estimated = false): LpInput => ({
  address,
  assetMint: `mint-${address}`,
  dexId: 'meteora',
  volumeUsd,
  lpFees: lpFeesUsd === null ? null : { usd: lpFeesUsd, source: estimated ? 'estimate' : 'native', estimated },
  liquidityUsd,
});

/**
 * 30 pools spread like Solume's universe: liquidity $1k–$1m, turnover 0.1x–50x,
 * fee rates 0.01 %–0.3 % (so fee yield ≈ 0.001 %–15 %), in mixed combinations.
 */
const background = Array.from({ length: 30 }, (_, i) => {
  const liquidity = 1_000 * 10 ** ((i % 10) / 3);
  const turnover = 10 ** (-1 + (2.7 * ((i * 7) % 30)) / 29);
  const feeRate = 0.0001 + (0.0029 * ((i * 11) % 30)) / 29;
  return input(`bg${i}`, turnover * liquidity, turnover * liquidity * feeRate, liquidity);
});

describe('LP Opportunity Score (percentiles)', () => {
  it('Pool B (20x turnover, 1.00% fee yield) substantially outranks Pool A ($100k volume, 0.04% yield)', () => {
    const A = input('A', 100_000, 20, 50_000);
    const B = input('B', 20_000, 10, 1_000);
    const s = scoreUniverse([A, B, ...background]);
    const a = s.get('A')!;
    const b = s.get('B')!;
    expect(a.feeYield).toBeCloseTo(0.0004, 10);
    expect(a.turnover).toBeCloseTo(2, 10);
    expect(b.feeYield).toBeCloseTo(0.01, 10);
    expect(b.turnover).toBeCloseTo(20, 10);
    expect(b.percentiles.feeYield - a.percentiles.feeYield).toBeGreaterThanOrEqual(40);
    expect(b.score - a.score).toBeGreaterThanOrEqual(30);
    // Exactly the documented formula on the percentiles.
    const raw = LP_WEIGHTS.feeYield * b.percentiles.feeYield + LP_WEIGHTS.turnover * b.percentiles.turnover + LP_WEIGHTS.volume * b.percentiles.volume;
    expect(Math.abs(b.score - raw)).toBeLessThanOrEqual(1.5); // percentiles are shown rounded
    expect(b.universe).toBe(32);
  });

  it('higher fee yield improves the score; higher Volume / TVL improves the score (all else equal)', () => {
    const base = input('X', 10_000, 10, 10_000);
    const moreFees = input('X', 10_000, 30, 10_000);
    const moreTurnover = input('X', 40_000, 10, 10_000);
    const score = (p: LpInput) => scoreUniverse([p, ...background]).get('X')!.score;
    expect(score(moreFees)).toBeGreaterThan(score(base));
    expect(score(moreTurnover)).toBeGreaterThan(score(base));
  });

  it('absolute volume keeps a microscopic pool (one trade, huge ratios) from automatically dominating', () => {
    // Same fee yield and turnover; one has $1.2k of volume on $150, the other $80k on $10k.
    const micro = input('micro', 1_200, 3.6, 150);
    const real = input('real', 80_000, 240, 10_000);
    const s = scoreUniverse([micro, real, ...background]);
    expect(s.get('real')!.score).toBeGreaterThan(s.get('micro')!.score);
    expect(s.get('micro')!.thin).toBe(true); // capacity warning, outside the score
    expect(s.get('real')!.thin).toBe(false);
  });

  it('missing fees, missing volume, missing, zero or dust liquidity → no score (never a partial one)', () => {
    const s = scoreUniverse([
      input('noFee', 1_000, null, 5_000),
      input('noVol', null, 3, 5_000),
      input('noLiq', 1_000, 3, null),
      input('zeroLiq', 1_000, 3, 0),
      // Liquidity withdrawn after trading: $111k of 24h volume against $0.004 of TVL.
      input('drained', 111_700, 9_400, 0.004),
      input('dust', 500, 1, 99),
      ...background,
    ]);
    for (const a of ['noFee', 'noVol', 'noLiq', 'zeroLiq', 'drained', 'dust']) expect(s.has(a)).toBe(false);
    expect(scoreUniverse([input('floor', 500, 1, MIN_SCORE_LIQUIDITY_USD)]).has('floor')).toBe(true);
    expect(s.get('bg0')!.universe).toBe(30); // the unscoreable pools are not in the ranking either
  });

  it('an idle pool (no volume in the timeframe) scores 0 and does not lift the active pools', () => {
    const idle = Array.from({ length: 30 }, (_, i) => input(`idle${i}`, 0, 0, 5_000));
    const withIdle = scoreUniverse([...background, ...idle]);
    const without = scoreUniverse(background);
    expect(withIdle.get('idle0')).toMatchObject({ score: 0, percentiles: { feeYield: 0, turnover: 0, volume: 0 } });
    for (const b of background) expect(withIdle.get(b.address)!.score).toBe(without.get(b.address)!.score);
    expect(withIdle.get('bg0')!.universe).toBe(30); // active pools ranked
  });

  it('estimated fixed-fee input carries ≈; a measured one does not', () => {
    const s = scoreUniverse([input('est', 10_000, 10, 10_000, true), input('meas', 10_000, 10, 10_000, false), ...background]);
    expect(s.get('est')).toMatchObject({ estimated: true, feeSource: 'estimate' });
    expect(s.get('meas')).toMatchObject({ estimated: false, feeSource: 'native' });
    expect(s.get('est')!.score).toBe(s.get('meas')!.score);
  });

  it('thin-liquidity threshold is the documented constant and does not change the score', () => {
    expect(THIN_LIQUIDITY_USD).toBe(2_000);
    const thin = scoreUniverse([input('t', 1_000, 1, 1_999), ...background]).get('t')!;
    const fat = scoreUniverse([input('t', 1_000, 1, 2_000), ...background]).get('t')!;
    expect(thin.thin).toBe(true);
    expect(fat.thin).toBe(false);
  });
});

// ---- Fee-source precedence ------------------------------------------------------------

const live = (o: Partial<LivePool> & { dexId: string }): LivePool => ({
  address: 'P',
  source: 'test',
  at: Date.now(),
  missing: false,
  missingWindows: [],
  baseMint: 'ASSET',
  quoteMint: USDC,
  volume: { '5m': 500, '1h': 6_000, '6h': 30_000, '24h': 100_000 },
  fees: null,
  liquidityUsd: 50_000,
  basePriceUsd: 1,
  quotePriceUsd: 1,
  enrichment: null,
  ...o,
});
const raydiumEnrichment = { source: 'pools:raydium', poolType: 'CLMM', binStep: null, feeInfo: { feeModel: 'fixed', feeRatePct: 0.25, lpFeeShare: 0.84 }, metadata: {} };

describe('LP fee source precedence', () => {
  it('Raydium / Orca: a complete on-chain window gives the measured LP fee (total × LP share), not volume × rate; no ≈', () => {
    const p = live({
      dexId: 'raydium-clmm',
      enrichment: raydiumEnrichment as unknown as LivePool['enrichment'],
      fees: { '1h': { usd: 10, estimated: false } }, // measured total (LP + protocol + fund)
      windowStatus: { '5m': 'complete', '1h': 'complete', '6h': 'complete' },
    });
    const i = lpInputFor(p, '1h')!;
    expect(i.lpFees).toEqual({ usd: 8.4, source: 'onchain', estimated: false });
    // The nominal estimate would have been 6 000 × 0.25 % × 0.84 = 12.6: not used.
    expect(i.lpFees!.usd).not.toBeCloseTo(12.6, 3);
    expect(scoreUniverse([i, ...background]).get('P')).toMatchObject({ estimated: false, feeSource: 'onchain' });
  });

  it('a stale / unverified / warming collector window → no score, even though a fixed-fee estimate would be possible', () => {
    for (const st of ['unverified', 'warming'] as const) {
      const p = live({ dexId: 'orca', enrichment: raydiumEnrichment as unknown as LivePool['enrichment'], fees: {}, windowStatus: { '1h': st }, volume: { '5m': null, '1h': null, '6h': null, '24h': 100_000 } });
      const i = lpInputFor(p, '1h')!;
      expect(i.lpFees).toBeNull();
      expect(scoreUniverse([i, ...background]).has('P')).toBe(false);
    }
    // Even with a volume present, a non-complete window is never replaced by an estimate.
    const p = live({ dexId: 'orca', enrichment: raydiumEnrichment as unknown as LivePool['enrichment'], windowStatus: { '1h': 'unverified' } });
    expect(lpInputFor(p, '1h')!.lpFees).toBeNull();
  });

  it('Raydium 24h: the native day fee × LP share (protocol and fund fees excluded)', () => {
    const p = live({ dexId: 'raydium-clmm', enrichment: raydiumEnrichment as unknown as LivePool['enrichment'], fees: { '24h': { usd: 250, estimated: false } } });
    expect(lpInputFor(p, '24h')!.lpFees).toEqual({ usd: 210, source: 'native', estimated: false });
  });

  it('dynamic / adaptive fee with no measured value → no score; fixed-fee DAMM v2 → ≈ estimate × LP share', () => {
    const dlmm = live({ dexId: 'meteora', enrichment: { source: 'pools:meteora', poolType: 'DLMM', binStep: 10, feeInfo: { feeModel: 'dynamic', feeRatePct: 0.1 }, metadata: { lpFeeShare: 0.95 } } as unknown as LivePool['enrichment'] });
    expect(lpInputFor(dlmm, '5m')!.lpFees).toBeNull();
    const adaptive = live({ dexId: 'orca', enrichment: { source: 'pools:orca', poolType: 'Whirlpool', binStep: null, feeInfo: { feeModel: 'dynamic', feeRatePct: 0.3, lpFeeShare: 0.87 }, metadata: {} } as unknown as LivePool['enrichment'] });
    expect(lpInputFor(adaptive, '24h')!.lpFees).toBeNull();
    const damm = live({ dexId: 'meteora-damm-v2', enrichment: { source: 'pools:meteora-damm-v2', poolType: 'DAMM v2', binStep: null, feeInfo: { feeModel: 'fixed', feeRatePct: 0.25 }, metadata: { lpFeeShare: 0.8 } } as unknown as LivePool['enrichment'] });
    expect(lpInputFor(damm, '5m')!.lpFees).toEqual({ usd: 500 * 0.0025 * 0.8, source: 'estimate', estimated: true });
    // Meteora's own 1h fee figure (already LP-only) beats the estimate.
    const reported = { ...damm, fees: { '1h': { usd: 9, estimated: false } } };
    expect(lpInputFor(reported, '1h')!.lpFees).toEqual({ usd: 9, source: 'native', estimated: false });
  });

  it('the timeframe changes the score (different windows, different ranking)', () => {
    // P is the most fee-efficient pool over the last hour but an average one over 24h.
    const pools = [
      live({ address: 'P', dexId: 'meteora', fees: { '1h': { usd: 60, estimated: false }, '24h': { usd: 120, estimated: false } }, volume: { '5m': null, '1h': 30_000, '6h': null, '24h': 60_000 } }),
      ...Array.from({ length: 10 }, (_, i) =>
        live({ address: `Q${i}`, dexId: 'meteora', fees: { '1h': { usd: 2, estimated: false }, '24h': { usd: 200 + i * 20, estimated: false } }, volume: { '5m': null, '1h': 1_000, '6h': null, '24h': 100_000 + i * 10_000 } }),
      ),
    ];
    const score = (tf: Timeframe) => scoreUniverse(pools.map((p) => lpInputFor(p, tf)!)).get('P')?.score;
    expect(score('1h')).toBeGreaterThanOrEqual(95);
    expect(score('24h')).toBeLessThan(score('1h')! - 40);
  });

  it('Orca: the LP share applied to the measured total equals the Traded event lp_fee (real captured swaps)', () => {
    const ACCOUNTS = accounts as Record<string, { owner: string; data: string }>;
    let checked = 0;
    for (const pool of ['58iQRQbAKgPU2ADzRLS4QJxBS2RsdUTEd567dPpMcLHe', '6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo']) {
      const data = Uint8Array.from(atob(ACCOUNTS[pool]!.data), (c) => c.charCodeAt(0));
      const protocolFeeRate = data[47]! | (data[48]! << 8); // Whirlpool.protocol_fee_rate (basis points of the fee)
      expect(protocolFeeRate).toBe(1300);
      const share = 1 - protocolFeeRate / 10_000; // what orca-pools.ts reports as lpFeeShare
      for (const n of notes.filter((x) => x.pool === pool && !x.value.err)) {
        for (const ev of parseLogs(n.value.logs, pubkeyBytes(pool)!).events) {
          if (ev.kind !== 'orca') continue;
          const total = Number(ev.lpFee + ev.protocolFee); // the collector's fee (LP + protocol)
          // Whirlpool: protocol_fee = floor(fee × rate / 10 000); lp_fee = fee − protocol_fee.
          expect(Math.abs(total * share - Number(ev.lpFee))).toBeLessThanOrEqual(1);
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});

// ---- Global universe through the API ---------------------------------------------------

const TTWO = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo';
const SPCX = 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb';
const M_TTWO = addr('lp-m-ttwo');
const M_SPCX = addr('lp-m-spcx');
const RAY = addr('lp-ray');
const ORCA = addr('lp-orca');

beforeEach(resetDb);

async function seed(windows?: LiveDeps['windows'], transferFeeBps = 0) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO'), rwaAsset(SPCX, 'SPCX')])] });
  await syncRwaSources(ctx);
  if (transferFeeBps > 0) {
    await env.DB.prepare(`UPDATE assets SET token_program = 'token-2022', has_transfer_fee = 1, current_transfer_fee_bps = ?, transfer_fee_last_checked = 1 WHERE mint = ?`).bind(transferFeeBps, SPCX).run();
  }
  await ingestPools(
    ctx,
    [
      pool(M_TTWO, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
      pool(RAY, { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-clmm', market({ '24h': 1_000 })),
      pool(ORCA, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '24h': 1_000 })),
      pool(M_SPCX, { mint: SPCX, symbol: 'SPCX' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
    ],
    { via: 'reconciliation', backfill: () => true },
  );
  await recomputeSummaries(ctx, [TTWO, SPCX]);
  const tokens = new FakeTokenProvider();
  tokens.set(TTWO, { '5m': 1_000, '1h': 40_000, '6h': 200_000, '24h': 900_000 }, 205);
  tokens.set(SPCX, { '5m': 10, '1h': 400, '6h': 2_000, '24h': 9_000 }, 30);
  const script: DexApiScript = {
    dlmm: {
      // TTWO: big and busy ($90k TVL); SPCX: small pool with very high turnover ($2k TVL).
      [TTWO]: [meteoraPoolJson({ address: M_TTWO, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 9_000, '24h': 150_000 }, binStep: 10, baseFeePct: 0.1, tvl: 90_000 })],
      [SPCX]: [meteoraPoolJson({ address: M_SPCX, x: SPCX, xSymbol: 'SPCX', y: USDC, ySymbol: 'USDC', volume: { '1h': 4_000, '24h': 30_000 }, binStep: 10, baseFeePct: 0.1, tvl: 2_500 })],
    },
    damm: {},
    raydium: [raydiumPoolJson({ id: RAY, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 60_000, tvl: 40_000 })],
    orca: [orcaPoolJson({ address: ORCA, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 3000, adaptive: false, volume24h: 13_800, fees24h: 41.4, tvl: 30_000 })],
  };
  const core = liveCore({ tokens, fetchFn: dexApis(script), awaitBackground: true, ...(windows ? { windows } : {}) });
  core.setUniverse(await loadLiveUniverse(env.DB));
  const api = testApp(core);
  // First use activates the universe; one background pass makes it live.
  await api<AssetListResponse>('/api/assets?timeframe=1h&limit=1');
  await core.tick();
  return { core, api };
}

describe('LP score universe (API)', () => {
  it('the D1 universe holds every displayable eligible pool of a live source, per asset', async () => {
    await seed();
    const u = await loadLiveUniverse(env.DB);
    expect(u.map((a) => a.mint).sort()).toEqual([SPCX, TTWO].sort());
    expect(u.find((a) => a.mint === TTWO)!.pools.map((p) => p.address).sort()).toEqual([M_TTWO, ORCA, RAY].sort());
  });

  it('scores do not depend on the page, filter or expanded asset; BEST LP names the pool and sorts', async () => {
    const { api } = await seed();
    const all = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(all.lpReady).toBe(true);
    const page2 = await api<AssetListResponse>('/api/assets?timeframe=24h&limit=1&offset=1');
    const filtered = await api<AssetListResponse>(`/api/assets?timeframe=24h&search=SPCX`);
    const best = (r: AssetListResponse, mint: string) => r.items.find((a) => a.mint === mint)?.bestLp;
    const spcx = best(all, SPCX)!;
    expect(spcx).toMatchObject({ address: M_SPCX, dexName: 'Meteora', pair: 'SPCX/USDC' });
    expect(best(filtered, SPCX)!.lp).toEqual(spcx.lp);
    const onPage2 = page2.items[0]!;
    expect(best(page2, onPage2.mint)!.lp).toEqual(best(all, onPage2.mint)!.lp);

    // Expanded asset pool scores are the same numbers as the Markets row's best.
    const pools = await api<AssetPoolsResponse>(`/api/assets/${SPCX}/pools?timeframe=24h`);
    expect(pools.lpReady).toBe(true);
    expect(pools.pools.find((p) => p.address === M_SPCX)!.lp).toEqual(spcx.lp);
    // 4 scoreable pools ranked together: Meteora ×2, Raydium (fixed), Orca (fixed, not adaptive).
    expect(spcx.lp.universe).toBe(4);

    // The small, high-turnover SPCX pool outranks TTWO's bigger, busier one: BEST LP desc puts SPCX first.
    const sorted = await api<AssetListResponse>('/api/assets?timeframe=24h&sort=best_lp');
    expect(sorted.items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    expect(sorted.items[0]!.bestLp!.lp.score).toBeGreaterThan(sorted.items[1]!.bestLp!.lp.score);
  });

  it('Raydium / Orca short window: the collector LP fee is used (onchain, no ≈); unverified → —', async () => {
    let status: 'complete' | 'unverified' = 'complete';
    const windows: LiveDeps['windows'] = (address, now) =>
      address === RAY
        ? {
            at: now - 2_000,
            volume: status === 'complete' ? { '5m': 300, '1h': 3_000, '6h': 12_000 } : {},
            fees: status === 'complete' ? { '5m': { usd: 0.75, estimated: false }, '1h': { usd: 7.5, estimated: false }, '6h': { usd: 30, estimated: false } } : {},
            status: { '5m': status, '1h': status, '6h': status },
          }
        : null;
    const { api } = await seed(windows);
    const h1 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const ray = h1.pools.find((p) => p.address === RAY)!;
    // Raydium fixture: protocol 12 % + fund 4 % of the trade fee → LP share 0.84.
    expect(ray.lp).toMatchObject({ feeSource: 'onchain', estimated: false, lpFeesUsd: 7.5 * 0.84, volumeUsd: 3_000, liquidityUsd: 40_000 });
    expect(renderToStaticMarkup(createElement(LpScoreCell, { lp: ray.lp, timeframe: '1h', ready: true }))).not.toContain('≈');
    // Orca has no on-chain window here and publishes no 1h figure: no score rather than a guess.
    expect(h1.pools.find((p) => p.address === ORCA)!.lp).toBeNull();

    status = 'unverified';
    await new Promise((r) => setTimeout(r, 1_100)); // past the 1 s ranking cache
    const again = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(again.pools.find((p) => p.address === RAY)!.lp).toBeNull();
  });

  it('a transfer fee is shown beside the score but does not change it', async () => {
    const plain = await (await seed()).api<AssetListResponse>('/api/assets?timeframe=24h');
    await resetDb();
    const taxed = await (await seed(undefined, 100)).api<AssetListResponse>('/api/assets?timeframe=24h');
    const p = plain.items.find((a) => a.mint === SPCX)!;
    const t = taxed.items.find((a) => a.mint === SPCX)!;
    expect(t.transferFee?.currentBps).toBe(100);
    expect(t.bestLp!.lp).toEqual(p.bestLp!.lp);
    const pools = await (await seed(undefined, 100)).api<AssetPoolsResponse>(`/api/assets/${SPCX}/pools?timeframe=24h`);
    const html = renderToStaticMarkup(createElement(PoolTable, { pools: pools.pools, timeframe: '24h', now: pools.generatedAt, transferFee: t.transferFee }));
    expect(html).toContain('title="⚠ 1.00% transfer fee.'); // ⚠ beside every score of the asset
    expect(html).toContain(`>${t.bestLp!.lp.score}<`);
    expect(renderToStaticMarkup(createElement(TransferFeeWarning, { fee: t.transferFee }))).toContain('⚠ 1.00% transfer fee');
  });

  it('no score at all while the universe is warming up (never ranked against a partial universe)', async () => {
    const core = liveCore({ tokens: new FakeTokenProvider(), fetchFn: dexApis({}) });
    const api = testApp(core);
    const res = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(res.lpReady).toBe(false);
    expect(res.items.every((a) => a.bestLp === null)).toBe(true);
  });
});

// ---- UI ----------------------------------------------------------------------------------

const score = (o: Partial<LpScore> = {}): LpScore => ({
  score: 84,
  estimated: false,
  feeSource: 'native',
  feeYield: 0.01,
  turnover: 20,
  volumeUsd: 20_000,
  lpFeesUsd: 10,
  liquidityUsd: 1_000,
  percentiles: { feeYield: 95, turnover: 90, volume: 40 },
  universe: 312,
  thin: true,
  ...o,
});

describe('LP score UI', () => {
  it('pool cell: number, ≈ only for estimates, timeframe metrics (no APR), source and the relative-score disclaimer', () => {
    const measured = renderToStaticMarkup(createElement(LpScoreCell, { lp: score(), timeframe: '1h', ready: true }));
    expect(measured).toContain('>84<');
    expect(measured).not.toContain('≈');
    expect(measured).toContain('Thin liquidity');
    const est = renderToStaticMarkup(createElement(LpScoreCell, { lp: score({ estimated: true, feeSource: 'estimate' }), timeframe: '1h', ready: true }));
    expect(est).toContain('≈ 84');
    const t = lpTitle(score(), '1h');
    expect(t).toContain('1H LP fee yield: 1.00%');
    expect(t).toContain('1H Volume / TVL: 20.0x');
    expect(t).toContain('1H Volume: $20.0k');
    expect(t).toContain('Fee source: native DEX');
    expect(t).toMatch(/Relative score versus other eligible Solume pools for the selected timeframe/);
    expect(t).toMatch(/not that it is profitable/);
    expect(t).not.toMatch(/APR|annual/i);
    expect(lpTitle(score({ feeSource: 'onchain' }), '5m')).toContain('Fee source: measured on-chain');
    expect(lpTitle(score({ estimated: true, feeSource: 'estimate' }), '5m')).toContain(
      '≈ indicates the selected-timeframe fee value is estimated rather than directly measured.',
    );
    expect(renderToStaticMarkup(createElement(LpScoreCell, { lp: null, timeframe: '1h', ready: true }))).toContain('>—<');
  });

  it('Meteora primary rows (role, score, LP yield, Vol/TVL) and the Markets BEST LP cell', () => {
    const pool = {
      network: 'solana',
      address: 'P1',
      dexId: 'meteora',
      dexName: 'Meteora DLMM',
      family: 'meteora',
      familyName: 'Meteora',
      baseMint: 'A',
      quoteMint: USDC,
      pair: 'TTWO / USDC',
      quoteKind: 'USDC',
      measured: true,
      liveAt: Date.now() - 5_000,
      volumes: { '5m': null, '1h': 20_000, '6h': null, '24h': 90_000 },
      fees: { '5m': null, '1h': { usd: 68, estimated: false }, '6h': null, '24h': null },
      onchain: [],
      warming: [],
      unverified: [],
      feeModel: null,
      lp: score({ score: 91, feeYield: 0.0068, turnover: 11.4, thin: false }),
      priceUsd: 1,
      liquidityUsd: 10_000,
      poolCreatedAt: null,
      isNew: false,
      enrichment: null,
      links: [],
    } as unknown as PoolView;
    const line = renderToStaticMarkup(
      createElement(PoolTable, { pools: [pool], timeframe: '1h', now: Date.now(), lead: 'role', roles: new Map([['P1', 'Top USDC']]) }),
    );
    expect(line).toContain('>Top USDC<');
    expect(line).toMatch(/class="lp-score lp-t1 ">91</);
    expect(line).toContain('>0.68%<');
    expect(line).toContain('>11.4x<');
    for (const h of ['LP Score', 'LP Yield', 'Vol/TVL']) expect(line).toContain(`>${h}<`);
    const cell = renderToStaticMarkup(
      createElement(BestLpCell, { best: { address: 'x', dexName: 'Meteora', pair: 'TTWO/USDC', lp: score({ score: 92 }) }, timeframe: '1h', ready: true }),
    );
    expect(cell).toContain('>92<');
    expect(cell).toContain('title="Meteora · TTWO/USDC');
    expect(renderToStaticMarkup(createElement(BestLpCell, { best: null, timeframe: '1h', ready: true }))).toContain('>—<');
  });

  it('score colour tiers: 90+ strong accent, 75–89 lighter accent, then neutral', () => {
    expect([96, 90, 89, 75, 74, 50, 49, 0].map(lpTier)).toEqual(['lp-t1', 'lp-t1', 'lp-t2', 'lp-t2', 'lp-t3', 'lp-t3', 'lp-t4', 'lp-t4']);
  });

  it('PoolView carries lp; a stale pool loses it in the browser', async () => {
    const { liveOnly } = await import('../src/frontend/lib/live');
    const p = { liveAt: Date.now() - 61_000, lp: score(), volumes: {}, fees: {} } as unknown as PoolView;
    expect(liveOnly(p, Date.now()).lp).toBeNull();
  });
});
