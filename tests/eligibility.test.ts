import { describe, expect, it } from 'vitest';
import { displayPair, displaySymbol, eligibleAssetSide, eligibleQuote, isEligiblePool, USDC_MINT, WSOL_MINT } from '../src/shared/eligibility';
import { computeAssetSummary, type PoolWithState } from '../src/worker/services/aggregation';
import { addr } from './helpers';

const TTWO = addr('TTWO');
const OTHER_RWA = addr('TSLA');
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';

const sides = (baseMint: string, quoteMint: string, dexId = 'meteora') => ({ baseMint, quoteMint, dexId });

describe('customer-facing pool eligibility (exact mints only)', () => {
  it('1. canonical USDC pair is eligible', () => {
    expect(eligibleQuote(sides(TTWO, USDC_MINT), TTWO)).toBe('USDC');
    expect(eligibleQuote(sides(USDC_MINT, TTWO), TTWO)).toBe('USDC'); // asset on the quote side
  });

  it('2. WSOL pair is eligible', () => {
    expect(eligibleQuote(sides(TTWO, WSOL_MINT, 'raydium-clmm'), TTWO)).toBe('SOL');
  });

  it('3. WSOL displays as SOL', () => {
    expect(displaySymbol(WSOL_MINT, 'WSOL')).toBe('SOL');
    expect(displaySymbol(WSOL_MINT, null)).toBe('SOL');
    expect(displayPair({ baseMint: TTWO, quoteMint: WSOL_MINT, baseSymbol: 'TTWO', quoteSymbol: 'WSOL' }, TTWO)).toBe('TTWO / SOL');
    // asset shown first even when it is the pool's quote side
    expect(displayPair({ baseMint: WSOL_MINT, quoteMint: TTWO, baseSymbol: 'WSOL', quoteSymbol: 'TTWO' }, TTWO)).toBe('TTWO / SOL');
  });

  it('4. a fake token using the symbol USDC but a different mint is not eligible', () => {
    const fakeUsdc = addr('fake-usdc');
    expect(eligibleQuote(sides(TTWO, fakeUsdc), TTWO)).toBeNull();
    expect(displaySymbol(fakeUsdc, 'USDC')).toBe('USDC'); // shown as-is, never treated as canonical
  });

  it('5. USDT pair is excluded', () => {
    expect(isEligiblePool(sides(TTWO, USDT), TTWO)).toBe(false);
  });

  it('6. arbitrary SPL-token pair is excluded', () => {
    expect(isEligiblePool(sides(TTWO, addr('meme')), TTWO)).toBe(false);
  });

  it('7. RWA/RWA pair is excluded', () => {
    const admitted = new Set([TTWO, OTHER_RWA]);
    expect(eligibleAssetSide(sides(TTWO, OTHER_RWA), (m) => admitted.has(m))).toBeNull();
    expect(isEligiblePool(sides(TTWO, OTHER_RWA), TTWO)).toBe(false);
  });

  it('8. Pump.fun is excluded even when paired with SOL or USDC', () => {
    for (const dex of ['pump-fun', 'pumpfun', 'pumpswap', 'PUMP-FUN']) {
      expect(isEligiblePool(sides(TTWO, USDC_MINT, dex), TTWO), dex).toBe(false);
      expect(isEligiblePool(sides(TTWO, WSOL_MINT, dex), TTWO), dex).toBe(false);
    }
  });

  it('20. dynamic DEX names still work', () => {
    expect(isEligiblePool(sides(TTWO, USDC_MINT, 'some-dex-launched-tomorrow'), TTWO)).toBe(true);
  });

  it('aggregation ignores every ineligible pool, whatever its volume', () => {
    const now = Date.now();
    const p = (address: string, base: string, quote: string, dexId: string, v24: number): PoolWithState => ({
      network: 'solana',
      address,
      dexId,
      dexName: dexId,
      baseMint: base,
      quoteMint: quote,
      firstSeen: now,
      isBackfill: false,
      poolCreatedAt: null,
      state: { capturedAt: now, basePriceUsd: 200, quotePriceUsd: 1, volume: { '5m': v24, '15m': null, '30m': null, '1h': v24, '6h': v24, '24h': v24 }, change: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, liquidityUsd: 5_000 },
    });
    const s = computeAssetSummary(
      TTWO,
      [
        p(addr('ok-usdc'), TTWO, USDC_MINT, 'meteora', 100),
        p(addr('ok-sol'), TTWO, WSOL_MINT, 'orca', 50),
        p(addr('pump'), TTWO, WSOL_MINT, 'pump-fun', 9_000_000),
        p(addr('usdt'), TTWO, USDT, 'raydium', 8_000_000),
        p(addr('meme'), addr('meme'), TTWO, 'pumpswap', 7_000_000),
        p(addr('rwa'), TTWO, OTHER_RWA, 'raydium-clmm', 6_000_000),
      ],
      now,
    );
    expect(s.poolCount).toBe(2);
    expect(s.volume['24h']).toBe(150);
    expect(s.dexIds).toEqual(['meteora', 'orca']);
    expect(s.newestPoolFirstSeen).toBe(now);
  });
});

describe('dead pools', () => {
  it('abandoned eligible pools (dust liquidity, no volume) are not counted as markets', async () => {
    const { isLiveMarket } = await import('../src/worker/services/aggregation');
    const st = (liq: number, v24: number) => ({ state: { capturedAt: 1, basePriceUsd: 1, quotePriceUsd: 1, volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': v24 }, change: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null }, liquidityUsd: liq } });
    expect(isLiveMarket(st(5, 0))).toBe(false);
    expect(isLiveMarket(st(5, 10))).toBe(true);
    expect(isLiveMarket(st(5_000, 0))).toBe(true);
    expect(isLiveMarket({ state: null })).toBe(true);
  });
});
