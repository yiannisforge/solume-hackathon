import { describe, expect, it } from 'vitest';
import { computeAssetSummary, dedupePools, materialDataAsOf, sortPoolsForTimeframe, type PoolWithState } from '../src/worker/services/aggregation';
import { TIMEFRAMES } from '../src/shared/domain';
import { USDC, WSOL, addr } from './helpers';

const MINT = addr('TTWO');
const now = Date.now();

function p(address: string, dexId: string, vol: [number, number, number, number], opts: Partial<PoolWithState> = {}, liq = 10_000): PoolWithState {
  return {
    network: 'solana',
    address,
    dexId,
    dexName: dexId,
    baseMint: MINT,
    quoteMint: USDC,
    firstSeen: now - 1000,
    isBackfill: true,
    poolCreatedAt: null,
    state: {
      capturedAt: now - 30_000,
      basePriceUsd: 206,
      quotePriceUsd: 1,
      volume: { '5m': vol[0], '15m': null, '30m': null, '1h': vol[1], '6h': vol[2], '24h': vol[3] },
      change: { '5m': 0.1, '15m': null, '30m': null, '1h': 0.2, '6h': 0.3, '24h': 0.4 },
      liquidityUsd: liq,
    },
    ...opts,
  };
}

const pools = [
  p(addr('meteora-1'), 'meteora', [3641, 109_463, 322_316, 1_984_295], {}, 41_663),
  p(addr('meteora-2'), 'meteora', [100, 5_689, 40_000, 196_977], {}, 7_065),
  p(addr('raydium-1'), 'raydium-clmm', [3109, 67_868, 287_421, 3_106_450], {}, 536_632),
  p(addr('raydium-2'), 'raydium-clmm', [0, 10_779, 50_000, 440_768], {}, 30_917),
  p(addr('raydium-3'), 'raydium', [10, 1_231, 4_000, 22_416], {}, 15_963),
  p(addr('orca-1'), 'orca', [5, 500, 2_000, 11_000], {}, 9_000),
  p(addr('unknown-dex'), 'brand-new-dex-2027', [1, 20, 300, 4_000], {}, 2_000),
];

describe('total DEX volume aggregation', () => {
  it('sums every unique pool for the mint into the asset total (req 1, 13)', () => {
    const s = computeAssetSummary(MINT, pools, now);
    expect(s.poolCount).toBe(7);
    for (const tf of TIMEFRAMES) {
      const expected = pools.reduce((sum, x) => sum + (x.state!.volume[tf] ?? 0), 0);
      expect(s.volume[tf]).toBeCloseTo(expected, 6);
    }
    expect(s.volume['1h']).toBe(109_463 + 5_689 + 67_868 + 10_779 + 1_231 + 500 + 20);
  });

  it('uses the native value for the selected timeframe, never a derived one (req 2)', () => {
    const only = [p(addr('x'), 'meteora', [7, 11, 13, 17])];
    const s = computeAssetSummary(MINT, only, now);
    // 15M / 30M are live-only (Meteora history): never in stored pool state, so the stored summary counts them as 0.
    expect(s.volume).toEqual({ '5m': 7, '15m': 0, '30m': 0, '1h': 11, '6h': 13, '24h': 17 });
    // A missing 5m value counts as 0 — it is not 24h/288.
    const missing = p(addr('y'), 'meteora', [0, 0, 0, 2880]);
    missing.state!.volume['5m'] = null;
    expect(computeAssetSummary(MINT, [missing], now).volume['5m']).toBe(0);
  });

  it('never double counts the same pool discovered twice (req 3)', () => {
    const dup = { ...pools[0]!, state: { ...pools[0]!.state!, capturedAt: now } };
    const s = computeAssetSummary(MINT, [...pools, dup], now);
    expect(s.poolCount).toBe(7);
    expect(s.volume['24h']).toBeCloseTo(pools.reduce((sum, x) => sum + x.state!.volume['24h']!, 0), 6);
    expect(dedupePools([pools[0]!, dup])).toHaveLength(1);
    expect(dedupePools([pools[0]!, dup])[0]!.state!.capturedAt).toBe(now); // freshest kept
  });

  it('counts pools where the asset is the quote side, and ignores unrelated pools', () => {
    const asQuote = p(addr('quote-side'), 'orca', [50, 500, 5_000, 50_000], { baseMint: WSOL, quoteMint: MINT });
    const unrelated = p(addr('other'), 'orca', [999, 999, 999, 999], { baseMint: addr('other-mint'), quoteMint: WSOL });
    const s = computeAssetSummary(MINT, [pools[0]!, asQuote, unrelated], now);
    expect(s.poolCount).toBe(2);
    expect(s.volume['5m']).toBe(3641 + 50);
  });

  it('accepts an unknown DEX id and reports it in the breakdown (req 5)', () => {
    const s = computeAssetSummary(MINT, pools, now);
    expect(s.dexIds).toContain('brand-new-dex-2027');
    const breakdown = s.dexBreakdown['24h'];
    expect(breakdown.map((d) => d.dexId)).toEqual(['raydium-clmm', 'meteora', 'raydium', 'orca', 'brand-new-dex-2027']);
    expect(breakdown.find((d) => d.dexId === 'meteora')).toMatchObject({ poolCount: 2, volume: 1_984_295 + 196_977 });
  });

  it('takes price from the deepest pool and change from a base-side pool', () => {
    const s = computeAssetSummary(MINT, pools, now);
    expect(s.pricePool).toBe(addr('raydium-1'));
    expect(s.priceUsd).toBe(206);
    expect(s.change['1h']).toBe(0.2);
  });

  it('reorders pools when the timeframe changes (req 14)', () => {
    const order = (tf: (typeof TIMEFRAMES)[number]) => sortPoolsForTimeframe(pools, tf).map((x) => x.address);
    expect(order('5m')[0]).toBe(addr('meteora-1')); // 3641 > 3109
    expect(order('24h')[0]).toBe(addr('raydium-1')); // 3.1m > 1.98m
    expect(order('1h').slice(0, 2)).toEqual([addr('meteora-1'), addr('raydium-1')]);
  });
});

describe('data freshness', () => {
  it('judges staleness by the pools that carry the volume, not tiny pairs', () => {
    const fresh = p(addr('big'), 'raydium', [10, 100, 1000, 1_000_000]);
    const tiny = p(addr('tiny'), 'pump-fun', [0, 0, 0, 5]);
    tiny.state!.capturedAt = now - 3 * 3_600_000;
    const states = [fresh.state!, tiny.state!];
    expect(materialDataAsOf([fresh, tiny], states)).toBe(fresh.state!.capturedAt);
    const staleBig = { ...fresh, state: { ...fresh.state!, capturedAt: now - 3 * 3_600_000 } };
    expect(materialDataAsOf([staleBig, tiny], states)).toBe(now - 3 * 3_600_000);
  });
});
