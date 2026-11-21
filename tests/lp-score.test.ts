/**
 * LP Activity Score: the percentile score itself, fee-source precedence per
 * DEX (on-chain collector > native DEX figure > fixed-fee estimate > none), the
 * global universe (independent of page / filter), and the UI markers.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, PoolView } from '../src/shared/api-types';
import type { Timeframe } from '../src/shared/domain';
import { LP_WEIGHTS, MIN_SCORE_LIQUIDITY_USD, THIN_LIQUIDITY_USD, scoreUniverse as scoreUniverseStrict, type LpInput, type LpScore } from '../src/shared/lp-score';

/** Small fixtures: the production minimum percentile population (LP_MIN_UNIVERSE_POOLS) is tested separately. */
const scoreUniverse = (inputs: readonly LpInput[], family = 'meteora') => scoreUniverseStrict(inputs, family, 1);
import { BestLpCell, LpScoreCell, TransferFeeWarning, lpTier, lpTitle } from '../src/frontend/components/LpScore';
import { PoolHead, PoolRow } from '../src/frontend/components/PoolRows';
import { pubkeyBytes } from '../src/worker/lib/base58';
import { lpInputFor, type LiveDeps, type LivePool, type LpCoverageCounts } from '../src/worker/live/core';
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

describe('LP Activity Score (percentiles)', () => {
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
    expect(b.score - a.score).toBeGreaterThanOrEqual(20); // B pays fewer absolute dollars ($10 vs $20), so the fee-size component narrows the gap
    // Exactly the documented formula on the percentiles.
    const raw = LP_WEIGHTS.feeYield * b.percentiles.feeYield + LP_WEIGHTS.turnover * b.percentiles.turnover + LP_WEIGHTS.fees * b.percentiles.fees + LP_WEIGHTS.volume * b.percentiles.volume;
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
    expect(withIdle.get('idle0')).toMatchObject({ score: 0, percentiles: { feeYield: 0, turnover: 0, fees: 0, volume: 0 } });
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
  volume: { '5m': 500, '15m': null, '30m': null, '1h': 6_000, '6h': 30_000, '24h': 100_000 },
  fees: null,
  windows: null,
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
      const p = live({ dexId: 'orca', enrichment: raydiumEnrichment as unknown as LivePool['enrichment'], fees: {}, windowStatus: { '1h': st }, volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 100_000 } });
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
      live({ address: 'P', dexId: 'meteora', fees: { '1h': { usd: 60, estimated: false }, '24h': { usd: 120, estimated: false } }, volume: { '5m': null, '15m': null, '30m': null, '1h': 30_000, '6h': null, '24h': 60_000 } }),
      ...Array.from({ length: 10 }, (_, i) =>
        live({ address: `Q${i}`, dexId: 'meteora', fees: { '1h': { usd: 2, estimated: false }, '24h': { usd: 200 + i * 20, estimated: false } }, volume: { '5m': null, '15m': null, '30m': null, '1h': 1_000, '6h': null, '24h': 100_000 + i * 10_000 } }),
      ),
    ];
    const score = (tf: Timeframe) => scoreUniverse(pools.map((p) => lpInputFor(p, tf)!)).get('P')?.score;
    expect(score('1h')).toBeGreaterThanOrEqual(95);
    expect(score('24h')).toBeLessThan(score('1h')! - 40);
  });

  it('Orca: the collector counts the Traded event lp_fee itself; (lp + protocol) × the API LP share agrees with it to a lamport (real captured swaps)', () => {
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
const M_TTWO_SOL = addr('lp-m-ttwo-sol');
const RAY = addr('lp-ray');
const ORCA = addr('lp-orca');
/** Fixed-fee DAMM v2 TTWO/SOL pool (seed(…, dammFixed = true)): 1H volume but no 1H fee → the ≈ estimate path. */
const DAMM_TTWO = addr('lp-damm-ttwo');

beforeEach(resetDb);

async function seed(windows?: LiveDeps['windows'], transferFeeBps = 0, vars: Record<string, string> = {}, calls: string[] = [], dammFixed = false) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO'), rwaAsset(SPCX, 'SPCX')])] });
  await syncRwaSources(ctx);
  if (transferFeeBps > 0) {
    await env.DB.prepare(`UPDATE assets SET token_program = 'token-2022', has_transfer_fee = 1, current_transfer_fee_bps = ?, transfer_fee_last_checked = 1 WHERE mint = ?`).bind(transferFeeBps, SPCX).run();
  }
  await ingestPools(
    ctx,
    [
      pool(M_TTWO, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
      pool(M_TTWO_SOL, { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'meteora', market({ '24h': 1_000 })),
      pool(RAY, { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-clmm', market({ '24h': 1_000 })),
      pool(ORCA, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '24h': 1_000 })),
      pool(M_SPCX, { mint: SPCX, symbol: 'SPCX' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
      ...(dammFixed ? [pool(DAMM_TTWO, { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'meteora-damm-v2', market({ '24h': 1_000 }))] : []),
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
      [TTWO]: [
        meteoraPoolJson({ address: M_TTWO, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 9_000, '24h': 150_000 }, binStep: 10, baseFeePct: 0.1, tvl: 90_000 }),
        // TTWO/SOL: smaller and busier relative to its liquidity than TTWO/USDC (at 24h).
        meteoraPoolJson({ address: M_TTWO_SOL, x: TTWO, xSymbol: 'TTWO', y: WSOL, ySymbol: 'SOL', volume: { '1h': 500, '24h': 80_000 }, binStep: 10, baseFeePct: 0.1, tvl: 12_000 }),
      ],
      [SPCX]: [meteoraPoolJson({ address: M_SPCX, x: SPCX, xSymbol: 'SPCX', y: USDC, ySymbol: 'USDC', volume: { '1h': 4_000, '24h': 30_000 }, binStep: 10, baseFeePct: 0.1, tvl: 2_500 })],
    },
    // Fixed-fee DAMM v2: $2,000 of 1H volume with no 1H fee figure; 24H LP fees $50 beside $12.50 of protocol fees (observed LP share 0.8).
    damm: dammFixed
      ? { [TTWO]: [meteoraPoolJson({ address: DAMM_TTWO, x: TTWO, xSymbol: 'TTWO', y: WSOL, ySymbol: 'SOL', volume: { '1h': 2_000, '24h': 20_000 }, fees: { '24h': 50 }, omitFees: ['1h'], protocolFees: { '24h': 12.5 }, tvl: 10_000, baseFeePct: 0.25, damm: { dynamic: false } })] }
      : {},
    raydium: [raydiumPoolJson({ id: RAY, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 60_000, tvl: 40_000 })],
    orca: [orcaPoolJson({ address: ORCA, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 3000, adaptive: false, volume24h: 13_800, fees24h: 41.4, tvl: 30_000 })],
    // 5-minute history (volume / collected LP fees per bucket): TTWO/USDC $1,000 / $1; TTWO/SOL $50 / $0.05; SPCX $300 / $0.30.
    history: {
      [M_TTWO]: historyBuckets(Date.now(), { volume: 1_000, fees: 1 }),
      [M_TTWO_SOL]: historyBuckets(Date.now(), { volume: 50, fees: 0.05 }),
      [M_SPCX]: historyBuckets(Date.now(), { volume: 300, fees: 0.3 }),
    },
  };
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), awaitBackground: true, ...(windows ? { windows } : {}) });
  // As the live object loads it: Meteora-only under LIVE_DEX_SCOPE=meteora.
  core.setUniverse(await loadLiveUniverse(env.DB, vars.LIVE_DEX_SCOPE === 'meteora' ? ['meteora'] : undefined));
  const api = testApp(core, vars);
  // First use activates the universe; one background pass makes it live.
  await api<AssetListResponse>('/api/assets?timeframe=1h&limit=1');
  await core.tick();
  return { core, api };
}

describe('LP score universe (API)', () => {
  it('the D1 universe holds every displayable eligible pool of the scored families per asset (Meteora, Raydium, Orca); Meteora-only when asked', async () => {
    await seed();
    const u = await loadLiveUniverse(env.DB);
    expect(u.map((a) => a.mint).sort()).toEqual([SPCX, TTWO].sort());
    expect(u.find((a) => a.mint === TTWO)!.pools.map((p) => p.address).sort()).toEqual([M_TTWO, M_TTWO_SOL, ORCA, RAY].sort());
    // LIVE_DEX_SCOPE=meteora keeps the Meteora-only universe exactly as before.
    const m = await loadLiveUniverse(env.DB, ['meteora']);
    expect(m.find((a) => a.mint === TTWO)!.pools.map((p) => p.address).sort()).toEqual([M_TTWO, M_TTWO_SOL].sort());
  });

  it('scores do not depend on the page, filter or expanded asset; SOL and USDC LP SCOREs are the best pool of each quote; sortable per quote and by Vol/TVL', async () => {
    const { api, core } = await seed();
    const all = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(all.lpReady).toBe(true);
    const page2 = await api<AssetListResponse>('/api/assets?timeframe=24h&limit=1&offset=1');
    const filtered = await api<AssetListResponse>(`/api/assets?timeframe=24h&search=SPCX`);
    const usdc = (r: AssetListResponse, mint: string) => r.items.find((a) => a.mint === mint)?.bestLpUsdc;
    const sol = (r: AssetListResponse, mint: string) => r.items.find((a) => a.mint === mint)?.bestLpSol;
    const spcx = usdc(all, SPCX)!;
    expect(spcx).toMatchObject({ address: M_SPCX, dexName: 'Meteora', pair: 'SPCX / USDC' });
    expect(sol(all, SPCX)).toBeNull(); // SPCX has no SOL-quoted Meteora pool: — , never the USDC score
    expect(usdc(filtered, SPCX)!.lp).toEqual(spcx.lp);
    const onPage2 = page2.items[0]!;
    expect(usdc(page2, onPage2.mint)?.lp ?? null).toEqual(usdc(all, onPage2.mint)?.lp ?? null);

    // Expanded asset pool scores are the same numbers; each quote score is that quote's best Meteora pool, independently.
    const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(pools.lpReady).toBe(true);
    const ttwoPools = pools.pools.filter((p) => p.family === 'meteora' && p.lp);
    expect(ttwoPools).toHaveLength(2);
    const usdcPool = ttwoPools.find((p) => p.quoteKind === 'USDC')!;
    const solPool = ttwoPools.find((p) => p.quoteKind === 'SOL')!;
    expect(usdc(all, TTWO)).toMatchObject({ address: usdcPool.address, pair: 'TTWO / USDC', lp: usdcPool.lp });
    expect(sol(all, TTWO)).toMatchObject({ address: solPool.address, pair: 'TTWO / SOL', lp: solPool.lp });
    // At 24H TTWO/SOL ($80k on $12k) scores higher than TTWO/USDC ($150k on $90k): both are shown, neither replaces the other.
    expect(sol(all, TTWO)!.lp.score).toBeGreaterThan(usdc(all, TTWO)!.lp.score);
    // The universe is the three scoreable Meteora pools only.
    expect(spcx.lp.universe).toBe(3);

    // Sorting by the USDC score: the small, high-turnover SPCX/USDC pool outranks TTWO/USDC.
    const byUsdc = await api<AssetListResponse>('/api/assets?timeframe=24h&sort=lp_usdc');
    expect(byUsdc.items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    expect(byUsdc.items[0]!.bestLpUsdc!.lp.score).toBeGreaterThan(byUsdc.items[1]!.bestLpUsdc!.lp.score);
    // Sorting by the SOL score: only TTWO has one; SPCX (no SOL pool) sorts last in both directions.
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=lp_sol')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=lp_sol&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    // Vol/TVL: the asset's highest selected-timeframe Vol/TVL among its Meteora pools (sort key only).
    const byTurnover = await api<AssetListResponse>('/api/assets?timeframe=24h&sort=vol_tvl');
    expect(byTurnover.items.map((a) => a.mint)).toEqual([SPCX, TTWO]); // SPCX 30k / 2.5k = 12x; TTWO max(150k / 90k, 80k / 12k) = 6.67x
    expect(byTurnover.items[0]!.volTvl).toBeCloseTo(12, 6);
    expect(byTurnover.items[1]!.volTvl).toBeCloseTo(80_000 / 12_000, 6);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=vol_tvl&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    // SOL / USDC Vol/TVL: the highest per-pool ratio (volume / that pool's current TVL) among the asset's eligible pools of that quote — never
    // summed volume over summed TVL. 24H: TTWO USDC 150k / 90k = 1.667, SOL 80k / 12k = 6.667; SPCX USDC 30k / 2.5k = 12, no SOL pool.
    const byUsdcRatio = await api<AssetListResponse>('/api/assets?timeframe=24h&sort=usdc_vol_tvl');
    expect(byUsdcRatio.items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    expect(byUsdcRatio.items[0]!.usdcVolTvl).toBeCloseTo(12, 6);
    expect(byUsdcRatio.items[1]!.usdcVolTvl).toBeCloseTo(150_000 / 90_000, 6);
    expect(byUsdcRatio.items[1]!.solVolTvl).toBeCloseTo(80_000 / 12_000, 6);
    expect(byUsdcRatio.items[0]!.solVolTvl).toBeNull();
    expect(byUsdcRatio.items[1]!.volTvl).toBeCloseTo(80_000 / 12_000, 6); // the generic Vol/TVL is unchanged: max over both quotes
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=usdc_vol_tvl&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=sol_vol_tvl')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=sol_vol_tvl&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]); // no SOL pool → still last
    // 1H: TTWO USDC 9k / 90k = 0.1, SOL 500 / 12k = 0.0417; SPCX USDC 4k / 2.5k = 1.6.
    const h1Ratio = await api<AssetListResponse>('/api/assets?timeframe=1h&sort=usdc_vol_tvl');
    expect(h1Ratio.items.map((a) => [a.symbol, Number(a.usdcVolTvl!.toFixed(4)), a.solVolTvl === null ? null : Number(a.solVolTvl.toFixed(4))])).toEqual([
      ['SPCX', 1.6, null],
      ['TTWO', 0.1, 0.0417],
    ]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=both&sort=usdc_vol_tvl')).items.map((a) => a.mint)).toEqual([SPCX, TTWO]); // legacy both = either quote
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=sol&sort=sol_vol_tvl')).items.map((a) => a.mint)).toEqual([TTWO]);
    // SOL / USDC pool volume: the highest selected-timeframe volume among the asset's live eligible Meteora pools of that quote (never a sum);
    // an asset without such a pool has no value and sorts last in both directions. TTWO: USDC 150k / SOL 80k at 24H; SPCX: USDC 30k, no SOL pool.
    const byUsdcVol = await api<AssetListResponse>('/api/assets?timeframe=24h&sort=usdc_pool_volume');
    expect(byUsdcVol.items.map((a) => [a.symbol, a.usdcPoolVolume, a.solPoolVolume])).toEqual([
      ['TTWO', 150_000, 80_000],
      ['SPCX', 30_000, null],
    ]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=usdc_pool_volume&direction=asc')).items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=sol_pool_volume')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=sol_pool_volume&direction=asc')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]); // no SOL pool → still last
    // The same keys follow the timeframe: 1H uses Meteora's 1H pool volumes (TTWO USDC 9k > SPCX USDC 4k; TTWO SOL 500), 5M the last complete bucket (TTWO USDC 1,000; SOL 50).
    const h1 = await api<AssetListResponse>('/api/assets?timeframe=1h&sort=usdc_pool_volume');
    expect(h1.items.map((a) => [a.symbol, a.usdcPoolVolume, a.solPoolVolume])).toEqual([
      ['TTWO', 9_000, 500],
      ['SPCX', 4_000, null],
    ]);
    await api<AssetListResponse>('/api/assets?timeframe=5m&limit=1'); // 5M history is fetched once the timeframe is wanted…
    await core.tick(); // …by the next background pass
    const m5 = await api<AssetListResponse>('/api/assets?timeframe=5m&sort=sol_pool_volume');
    expect(m5.items[0]).toMatchObject({ symbol: 'TTWO', usdcPoolVolume: 1_000, solPoolVolume: 50 });
    // Composition with the quote filter: the filter decides membership, the sort only the order.
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=sol&sort=sol_pool_volume')).items.map((a) => a.mint)).toEqual([TTWO]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=both&sort=sol_pool_volume')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]); // legacy both = either quote; SPCX has no SOL pool → last
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=usdc&sort=usdc_pool_volume&direction=asc')).items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&quote=all&sort=usdc_pool_volume&search=SPCX')).items.map((a) => a.mint)).toEqual([SPCX]);
    // Liquidity: the current (≤ 60 s) TVL summed over the asset's live Meteora pools, not the stored summary.
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=liquidity')).items.map((a) => a.mint)).toEqual([TTWO, SPCX]); // TTWO 90k + 12k vs SPCX 2.5k
    expect((await api<AssetListResponse>('/api/assets?timeframe=24h&sort=liquidity&direction=asc')).items.map((a) => a.mint)).toEqual([SPCX, TTWO]);
    // The old generic lp sort (and its aliases) still works for saved URLs: the better of the two quote scores, descending.
    for (const q of ['sort=lp&timeframe=5m', 'sort=lp_1h&timeframe=1h', 'sort=best_lp&timeframe=6h', 'sort=lp_24h&timeframe=24h']) {
      const r = await api<AssetListResponse>(`/api/assets?${q}`);
      const scores = r.items.map((a) => Math.max(a.bestLpSol?.lp.score ?? -1, a.bestLpUsdc?.lp.score ?? -1));
      expect(scores).toEqual([...scores].sort((x, y) => y - x));
    }
  });

  it('separate universes: a Raydium pool with a measured on-chain fee is ranked among Raydium pools only, never moves a Meteora score; Orca without a window stays —', async () => {
    const windows: LiveDeps['windows'] = (address, now) =>
      address === RAY
        ? {
            at: now - 2_000,
            volume: { '5m': 300, '1h': 3_000, '6h': 12_000 },
            fees: { '5m': { usd: 0.75, estimated: false }, '1h': { usd: 7.5, estimated: false }, '6h': { usd: 30, estimated: false } },
            status: { '5m': 'complete', '1h': 'complete', '6h': 'complete' },
          }
        : null;
    const withRaydium = await (await seed(windows)).api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const ray = withRaydium.pools.find((p) => p.address === RAY)!;
    // The only scoreable Raydium pool for 1H: mid-rank percentile 50 on every metric → 50, in a universe of 1 Raydium pool.
    expect(ray.lp).toMatchObject({ score: 50, family: 'raydium', universe: 1, feeSource: 'onchain', estimated: false, volumeUsd: 3_000 });
    expect(ray.lp!.lpFeesUsd).toBeCloseTo(7.5 * 0.84, 9); // total on-chain swap fees × LP share
    const orca = withRaydium.pools.find((p) => p.address === ORCA)!;
    expect(orca.lp).toBeNull();
    expect(orca.lpReason).toContain('short-window data not currently monitored');
    await resetDb();
    const without = await (await seed()).api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const score = (r: AssetPoolsResponse) => r.pools.find((p) => p.address === M_TTWO)!.lp;
    expect(score(withRaydium)).not.toBeNull();
    expect(score(withRaydium)).toEqual(score(without));
  });

  it('the LP Score follows the selected timeframe at 5M, 1H, 6H and 24H: inputs, universe, best pool and source-pool label', async () => {
    const { api, core } = await seed();
    const byTf: Record<string, AssetListResponse> = {};
    for (const tf of ['5m', '1h', '6h', '24h']) {
      // Switching to 5M / 6H puts that window on screen: the history is fetched on the next refresh pass, then scored.
      await api<AssetListResponse>(`/api/assets?timeframe=${tf}`);
      await core.tick();
      await new Promise((r) => setTimeout(r, 30));
      byTf[tf] = await api<AssetListResponse>(`/api/assets?timeframe=${tf}`);
    }
    const ttwo = (tf: string) => byTf[tf]!.items.find((a) => a.mint === TTWO)!;
    // The USDC score is always TTWO/USDC and the SOL score always TTWO/SOL (one pool each), with that timeframe's inputs.
    expect(ttwo('1h').bestLpUsdc).toMatchObject({ address: M_TTWO, pair: 'TTWO / USDC', dexName: 'Meteora', lp: { volumeUsd: 9_000, lpFeesUsd: 9, feeSource: 'native' } });
    expect(ttwo('1h').bestLpSol).toMatchObject({ address: M_TTWO_SOL, pair: 'TTWO / SOL', lp: { volumeUsd: 500, lpFeesUsd: 0.5 } });
    expect(ttwo('24h').bestLpUsdc).toMatchObject({ address: M_TTWO, lp: { volumeUsd: 150_000, lpFeesUsd: 150 } });
    expect(ttwo('24h').bestLpSol).toMatchObject({ address: M_TTWO_SOL, pair: 'TTWO / SOL', lp: { volumeUsd: 80_000, lpFeesUsd: 80 } });
    // 5M and 6H come from the history buckets: TTWO/USDC $1,000 / $1 per bucket → 5M $1,000 / $1, 6H $72,000 / $72 (collected, not estimated).
    expect(ttwo('5m').bestLpUsdc).toMatchObject({ address: M_TTWO, lp: { volumeUsd: 1_000, lpFeesUsd: 1, feeSource: 'native', estimated: false } });
    expect(ttwo('6h').bestLpUsdc).toMatchObject({ address: M_TTWO, lp: { volumeUsd: 72_000, lpFeesUsd: 72, feeSource: 'native', estimated: false } });
    expect(ttwo('5m').bestLpSol).toMatchObject({ address: M_TTWO_SOL, lp: { volumeUsd: 50, lpFeesUsd: 0.05, feeSource: 'native', estimated: false } });
    expect(ttwo('5m').bestLpUsdc!.lp.universe).toBe(3); // every Meteora pool is scoreable at 5M (dynamic DLMM fees included)
    // The score carries its inputs' window: 5M = the last COMPLETE 5-minute interval, 6H = rolling to the fetch (72 complete buckets + the in-progress one).
    expect(ttwo('5m').bestLpUsdc!.lp.window).toMatchObject({ partial: false, buckets: 1 });
    expect(ttwo('5m').bestLpUsdc!.lp.window!.end - ttwo('5m').bestLpUsdc!.lp.window!.start).toBe(300);
    expect(ttwo('6h').bestLpUsdc!.lp.window).toMatchObject({ partial: true, buckets: 72 });
    expect(ttwo('1h').bestLpUsdc!.lp.window).toBeNull();
    expect(ttwo('6h').bestLpUsdc!.lp.universe).toBe(3);
    // Different windows, different scores: the same asset is not scored identically across timeframes.
    const scores = ['5m', '1h', '6h', '24h'].map((tf) => ttwo(tf).bestLpUsdc!.lp.score);
    expect(new Set(scores).size).toBeGreaterThan(1);
    // The card's pool rows carry the same selected-timeframe score; each quote score equals its pool's score; the top pools follow that timeframe's volume.
    for (const tf of ['5m', '1h', '6h', '24h'] as const) {
      const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=${tf}`);
      for (const [quote, best] of [['USDC', ttwo(tf).bestLpUsdc!], ['SOL', ttwo(tf).bestLpSol!]] as const) {
        const bestPool = pools.pools.find((p) => p.address === best.address)!;
        expect(bestPool.quoteKind).toBe(quote);
        expect(bestPool.lp).toEqual(best.lp);
        expect(Math.max(...pools.pools.filter((p) => p.lp && p.family === 'meteora' && p.quoteKind === quote).map((p) => p.lp!.score))).toBe(best.lp.score);
      }
    }
    expect(ttwo('1h').meteora).toMatchObject({ usdc: { address: M_TTWO }, sol: { address: M_TTWO_SOL }, otherCount: 0 });
    expect(ttwo('1h').meteora!.usdc!.volumes['1h']).toBe(9_000);
  });

  it('5M / 6H inputs come from the history endpoint with explicit bounds (72 complete buckets), reported as collected — never volume × rate', async () => {
    const calls: string[] = [];
    const { api } = await seed(undefined, 0, {}, calls);
    const res = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=6h`);
    expect(calls.some((u) => u.includes('/volume/history?timeframe=5m&start_time='))).toBe(true);
    for (const p of res.pools.filter((x) => x.family === 'meteora')) {
      expect(p.windows?.['6h']).toMatchObject({ buckets: 72 });
      expect(p.fees['6h']!.estimated).toBe(false);
    }
  });

  it('LIVE_DEX_SCOPE=meteora: other DEXes are neither refreshed nor returned; Meteora pools and Top USDC / SOL unchanged', async () => {
    const calls: string[] = [];
    const { api } = await seed(undefined, 0, { LIVE_DEX_SCOPE: 'meteora' }, calls);
    const res = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(res.pools.map((p) => p.family)).toEqual(['meteora', 'meteora']);
    expect(res.meteora).toMatchObject({ usdc: M_TTWO, sol: M_TTWO_SOL, others: [] });
    await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(calls.some((u) => /raydium|orca/.test(new URL(u).host))).toBe(false);
  });

  it('a transfer fee is shown beside the score but does not change it', async () => {
    const plain = await (await seed()).api<AssetListResponse>('/api/assets?timeframe=24h');
    await resetDb();
    const taxed = await (await seed(undefined, 100)).api<AssetListResponse>('/api/assets?timeframe=24h');
    const p = plain.items.find((a) => a.mint === SPCX)!;
    const t = taxed.items.find((a) => a.mint === SPCX)!;
    expect(t.transferFee?.currentBps).toBe(100);
    expect(t.bestLpUsdc!.lp).toEqual(p.bestLpUsdc!.lp);
    expect(t.bestLpSol).toBeNull();
    const pools = await (await seed(undefined, 100)).api<AssetPoolsResponse>(`/api/assets/${SPCX}/pools?timeframe=24h`);
    const html = renderToStaticMarkup(
      createElement('div', null, ...pools.pools.map((pool) => createElement(PoolRow, { key: pool.address, pool, timeframe: '24h', now: pools.generatedAt, transferFee: t.transferFee }))),
    );
    expect(html).toContain('title="⚠ 1.00% transfer fee.'); // ⚠ beside every score of the asset
    expect(html).toContain(`>${t.bestLpUsdc!.lp.score}<`);
    expect(renderToStaticMarkup(createElement(TransferFeeWarning, { fee: t.transferFee }))).toContain('⚠ 1.00% transfer fee');
  });

  it('no score at all while the universe is warming up (never ranked against a partial universe)', async () => {
    const core = liveCore({ tokens: new FakeTokenProvider(), fetchFn: dexApis({}) });
    core.autoRefresh = false; // right after a start: the central jobs have not run yet
    const api = testApp(core);
    const res = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(res.lpReady).toBe(false);
    expect(res.items.every((a) => a.bestLpSol === null && a.bestLpUsdc === null && a.volTvl === null)).toBe(true);
  });

  it('a fixed-fee DAMM v2 pool with volume but no reported fee: the row’s ≈ fee is the LP Score’s own input (volume × rate × Meteora’s observed LP share); reported fees stay as reported', async () => {
    const { api } = await seed(undefined, 0, {}, [], true);
    const r = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    const damm = r.pools.find((p) => p.address === DAMM_TTWO)!;
    expect(damm.lpFeeShare).toBeCloseTo(0.8, 9); // 50 / (50 + 12.5)
    expect(damm.fees['1h']).toMatchObject({ estimated: true });
    expect(damm.fees['1h']!.usd).toBeCloseTo(2_000 * 0.0025 * 0.8, 9);
    expect(damm.lp).toMatchObject({ estimated: true, feeSource: 'estimate', volumeUsd: 2_000 });
    expect(damm.lp!.lpFeesUsd).toBe(damm.fees['1h']!.usd); // the same estimate, not volume × rate on one side and × share on the other
    expect(damm.fees['24h']).toEqual({ usd: 50, estimated: false }); // reported: unchanged, no share applied
    const d24 = (await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`)).pools.find((p) => p.address === DAMM_TTWO)!;
    expect(d24.lp).toMatchObject({ estimated: false, feeSource: 'native', lpFeesUsd: 50 });
    // DLMM rows are untouched: reported LP fees, nothing scaled, no ≈ — and no share is claimed for them.
    const ttwo = r.pools.find((p) => p.address === M_TTWO)!;
    expect(ttwo.fees['1h']).toEqual({ usd: 9, estimated: false });
    expect(ttwo.lp!.lpFeesUsd).toBe(9);
    expect(ttwo.lpFeeShare).toBeNull();
  });

  it('owner LP coverage diagnostics: every universe pool counted once, under the first condition that stops its score, per timeframe and DEX', async () => {
    const { core } = await seed(undefined, 0, {}, [], true);
    const sum = (c: LpCoverageCounts) => (['notLoaded', 'stale', 'dust', 'bucketPending', 'noVolume', 'noFees', 'lowLiquidity', 'idle', 'active'] as const).reduce((n, k) => n + c[k], 0);
    const h1 = core.lpCoverage()['1h'];
    expect(h1['meteora']).toMatchObject({ universe: 4, active: 4, populationShort: false, minPopulation: 1, ranking: { status: 'ranked' } });
    // Raydium / Orca: listed (24 h figures) but without the on-chain layer there is no 1H window → no 1H volume, no population.
    expect(h1['raydium']).toMatchObject({ universe: 1, noVolume: 1, active: 0, populationShort: true });
    expect(h1['orca']).toMatchObject({ universe: 1, noVolume: 1, active: 0 });
    expect(core.lpCoverage()['24h']['raydium']).toMatchObject({ universe: 1, active: 1, populationShort: false });
    for (const tf of ['5m', '1h', '24h'] as const) for (const c of Object.values(core.lpCoverage()[tf])) expect(sum(c)).toBe(c.universe);
    // In-memory state only (no fetch, no write): a pool going stale, idle or under the scoring floor moves at once.
    const now = Date.now();
    core.pools.get(M_TTWO_SOL)!.at = now - 61_000;
    core.pools.get(M_SPCX)!.liquidityUsd = 50;
    core.pools.get(M_TTWO)!.volume['1h'] = 0;
    const after = core.lpCoverage(now)['1h']['meteora']!;
    expect(after).toMatchObject({ universe: 4, stale: 1, lowLiquidity: 1, idle: 1, active: 1, populationShort: false });
    expect(sum(after)).toBe(4);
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
  percentiles: { feeYield: 95, turnover: 90, fees: 60, volume: 40 },
  universe: 312,
  thin: true,
  window: null,
  family: 'meteora',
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
    expect(t).toMatch(/LP Activity Score: a comparison of this pool's observed activity in the selected timeframe with the other scoreable Meteora pools/);
    expect(t).toMatch(/each DEX is its own percentile universe/);
    expect(t).toMatch(/not a prediction of future fees or profitability/);
    expect(t).toMatch(/a high score is no guide to future results/);
    expect(t).not.toMatch(/APR|annual/i);
    expect(lpTitle(score({ feeSource: 'onchain' }), '5m')).toContain('Fee source: measured on-chain');
    expect(lpTitle(score({ estimated: true, feeSource: 'estimate' }), '5m')).toContain(
      "≈ indicates the selected-timeframe LP fee is estimated (live volume × the pool's fixed fee rate × its LP share — the same figure the Fees column shows), not reported by the DEX.",
    );
    expect(renderToStaticMarkup(createElement(LpScoreCell, { lp: null, timeframe: '1h', ready: true }))).toContain('>—<');
  });

  it('Meteora primary rows (role, score, LP yield, Vol/TVL) and the Markets LP SCORE cell', () => {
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
      volumes: { '5m': null, '15m': null, '30m': null, '1h': 20_000, '6h': null, '24h': 90_000 },
      fees: { '5m': null, '15m': null, '30m': null, '1h': { usd: 68, estimated: false }, '6h': null, '24h': null },
      onchain: [],
      warming: [],
      unverified: [],
      feeModel: null,
      lp: score({ score: 91, thin: false }),
      windows: null,
      priceUsd: 1,
      liquidityUsd: 10_000,
      poolCreatedAt: null,
      isNew: false,
      enrichment: null,
      links: [],
    } as unknown as PoolView;
    const line = renderToStaticMarkup(
      createElement('div', null, createElement(PoolHead, { timeframe: '1h' }), createElement(PoolRow, { pool, timeframe: '1h', now: Date.now(), primary: true })),
    );
    // A venue's top row is marked by position (the violet edge), not by TOP / BEST chips.
    expect(line).toContain('class="pool-row is-primary"');
    expect(line).not.toMatch(/>Top USDC<|>BEST USDC</);
    expect(line).toMatch(/class="lp-score lp-t1 ">91</);
    // Vol/TVL follows the selected timeframe: 1H volume $20k / $10k. (The fee ÷ TVL ratio stays in the score's tooltip.)
    expect(line).toContain('>2.0x<');
    expect(line).not.toContain('>0.68%<');
    for (const h of ['Pool', 'Volume', 'Fees', 'TVL', 'LP Score', 'Vol/TVL']) expect(line).toContain(`>${h}<`);
    expect(line).not.toMatch(/>Fees\/TVL<|>Yield</); // the fee ÷ TVL ratio is an LP Score input, not a column
    const cell = renderToStaticMarkup(
      createElement(BestLpCell, { best: { address: 'x', family: 'meteora', dexName: 'Meteora', pair: 'TTWO/USDC', info: null, lp: score({ score: 92 }) }, timeframe: '1h', ready: true }),
    );
    expect(cell).toContain('>92<');
    expect(cell).toContain('title="TTWO/USDC · Meteora');
    expect(renderToStaticMarkup(createElement(BestLpCell, { best: null, timeframe: '1h', ready: true }))).toContain('>—<');
  });

  it('score colour tiers: 90+ strong accent, 75–89 lighter accent, then neutral', () => {
    expect([96, 90, 89, 75, 74, 50, 49, 0].map(lpTier)).toEqual(['lp-t1', 'lp-t1', 'lp-t2', 'lp-t2', 'lp-t3', 'lp-t3', 'lp-t4', 'lp-t4']);
  });

  it('PoolView carries the selected-timeframe score; a stale pool keeps its last valid one (marked stale) until withdrawn at 15 minutes', async () => {
    const { liveOnly } = await import('../src/frontend/lib/live');
    const p = { liveAt: Date.now() - 61_000, lp: score(), volumes: {}, fees: {} } as unknown as PoolView;
    expect(liveOnly(p, Date.now())).toMatchObject({ lp: score(), stale: true });
    expect(liveOnly({ ...p, liveAt: Date.now() - 20_000 }, Date.now()).lp).toEqual(score());
    expect(liveOnly({ ...p, liveAt: Date.now() - 20_000 }, Date.now()).stale).toBeUndefined();
    expect(liveOnly({ ...p, liveAt: Date.now() - 16 * 60_000 }, Date.now())).toMatchObject({ lp: null, liveAt: null });
  });
});
