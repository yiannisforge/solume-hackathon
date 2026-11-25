/**
 * Frontend accuracy and reliability (Phase 3 of the 24 Nov 2026 audit, items 12–18): stale values are visibly marked,
 * failed refreshes say so and back off, every age uses a server-corrected clock that advances with new data, the Live
 * pill counts only what is displayed, list batches re-align when the order moves, the expanded pools panel has its own
 * freshness, and per-timeframe tooltips name the requested timeframe even under concurrent requests.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, LpVenueView, PoolView } from '../src/shared/api-types';
import { LpMatrix } from '../src/frontend/components/LpMatrix';
import { PoolRow, retainedText } from '../src/frontend/components/PoolRows';
import { UnderlyingBlock } from '../src/frontend/components/Underlying';
import { MAX_BACKOFF_MS, backoffMs } from '../src/frontend/hooks/useApi';
import { parseRetryAfterMs } from '../src/frontend/lib/api';
import { clockNow, clockOffset, noteServerTime, resetClock } from '../src/frontend/lib/clock';
import { liveLabel } from '../src/frontend/lib/live';
import { BATCH, batchesToRealign, type BatchSummary, type Summaries } from '../src/frontend/lib/paging';
import type { UnderlyingView } from '../src/shared/underlying';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { USDC, addr, dexApis, liveCore, market, meteoraPoolJson, pool as poolRow, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);
afterEach(resetClock);

describe('a server-corrected clock (item 14)', () => {
  it('a device clock a minute behind the server is corrected; sub-2 s differences and slow answers are ignored', () => {
    const device = Date.now();
    noteServerTime(device + 60_000, 0, device - 100, device + 100); // the server is 60 s ahead
    expect(clockOffset()).toBeGreaterThanOrEqual(59_500); // + up to 1 s for the Date header's truncation
    expect(clockOffset()).toBeLessThanOrEqual(61_000);
    expect(clockNow() - Date.now()).toBeGreaterThan(59_000);
    resetClock();
    noteServerTime(device + 800, 0, device - 50, device + 50); // within the Date header's 1 s resolution: no correction
    expect(clockOffset()).toBe(0);
    resetClock();
    noteServerTime(device + 60_000, 0, device - 4_000, device + 4_000); // an 8 s round trip says too little
    expect(clockOffset()).toBe(0);
  });

  it('a cached answer counts the time it spent in the cache (Age)', () => {
    const device = Date.now();
    // Date says 30 s ago, but the answer sat 30 s in the edge cache: no skew at all.
    noteServerTime(device - 30_000, 30, device - 50, device + 50);
    expect(clockOffset()).toBe(0);
  });
});

describe('failed refreshes back off and say so (item 13)', () => {
  it('exponential backoff from the poll interval, capped at 5 minutes, never sooner than Retry-After', () => {
    expect([1, 2, 3, 4].map((n) => backoffMs(n, 10_000, null))).toEqual([10_000, 20_000, 40_000, 80_000]);
    expect(backoffMs(12, 10_000, null)).toBe(MAX_BACKOFF_MS);
    expect(backoffMs(1, 10_000, 300_000)).toBe(300_000); // 503 maintenance: Retry-After 300
    expect(backoffMs(1, 10_000, 3_600_000)).toBe(MAX_BACKOFF_MS); // never parked longer than 5 minutes
    expect(parseRetryAfterMs('10')).toBe(10_000);
    expect(parseRetryAfterMs(null)).toBeNull();
    expect(parseRetryAfterMs(new Date(Date.now() + 20_000).toUTCString())).toBeGreaterThan(15_000);
  });

  it('the Live pill: "Refresh failed" whatever the age of the values left on screen; a view without pools reads Live', () => {
    const now = 1_000_000_000;
    const failing = { since: now - 40_000, retryAt: now + 20_000 };
    expect(liveLabel([{ oldestAt: now - 23_000, refreshing: false, failing }], now)).toEqual({ live: false, label: 'Refresh failed · 23s', failing });
    expect(liveLabel([{ oldestAt: null, refreshing: false, failing }], now).label).toBe('Refresh failed');
    // "Include assets without matching pools" with none of them: no pool, no age — not "Updating…" forever.
    expect(liveLabel([{ oldestAt: null, refreshing: false, empty: true }], now)).toEqual({ live: true, label: 'Live', failing: null });
    // An empty part never ages the others.
    expect(liveLabel([{ oldestAt: null, refreshing: false, empty: true }, { oldestAt: now - 9_000, refreshing: false }], now).label).toBe('Live · 9s');
  });
});

describe('list batches re-align when the order moves across a boundary (item 16)', () => {
  const summary = (offset: number, mints: string[]): BatchSummary => ({ offset, total: 100, mints, status: 'ok', error: null, refreshing: false, stats: null, reload: () => undefined });
  it('a batch whose membership changed makes the next batch reload; an unchanged one does not; the first answer never does', () => {
    const seen = new Map<number, string>();
    const a = (m: string[], b: string[]): Summaries => ({ 0: summary(0, m), [BATCH]: summary(BATCH, b) });
    expect(batchesToRealign(a(['x', 'y'], ['z']), seen)).toEqual([]); // first answers
    expect(batchesToRealign(a(['y', 'x'], ['z']), seen)).toEqual([]); // same members, other order: nothing moved across
    expect(batchesToRealign(a(['x', 'w'], ['z']), seen)).toEqual([BATCH]); // y left batch 0 (now in batch 1's range)
    expect(batchesToRealign({ 0: summary(0, ['q']) }, seen)).toEqual([]); // no next batch loaded: nothing to reload
  });
});

const pool = (over: Partial<PoolView> = {}): PoolView =>
  ({
    network: 'solana', address: 'P1', dexId: 'meteora', dexName: 'Meteora', family: 'meteora', familyName: 'Meteora', baseMint: 'M', quoteMint: USDC, pair: 'TT / USDC', quoteKind: 'USDC', measured: true,
    liveAt: Date.now() - 5_000, stale: false, volumes: { '5m': 1, '15m': 1, '30m': 1, '1h': 100, '6h': 1, '24h': 1 }, fees: { '5m': null, '15m': null, '30m': null, '1h': { usd: 1, estimated: false }, '6h': null, '24h': null },
    onchain: [], warming: [], unverified: [], feeModel: null, lpFeeShare: null, windowSource: {}, lp: null, lpReason: null, warmingObservedMs: {}, retained: {}, windows: null, priceUsd: 1, liquidityUsd: 1_000, poolCreatedAt: null, isNew: false, enrichment: null, links: [],
    ...over,
  }) as unknown as PoolView;

describe('stale values are visibly marked (item 12)', () => {
  it('a stale row is marked as a whole (class and reason); a live one is not', () => {
    const now = Date.now();
    const stale = renderToStaticMarkup(createElement(PoolRow, { pool: pool({ liveAt: now - 3 * 60_000 }), timeframe: '1h', now }));
    expect(stale).toMatch(/class="pool-row[^"]*is-stale/);
    expect(stale).toContain('the latest refresh is late or failing');
    const live = renderToStaticMarkup(createElement(PoolRow, { pool: pool({ liveAt: now - 5_000 }), timeframe: '1h', now }));
    expect(live).not.toContain('is-stale');
  });

  it('the stylesheet styles the stale state (it used to be an unstyled class)', () => {
    const css = String(env.TEST_STYLES);
    expect(css).toMatch(/\.is-stale\s*\{[^}]*opacity/);
    expect(css).toMatch(/\.pool-row\.is-stale > :not\(\.pool-links\)/);
    expect(css).toMatch(/\.status-pill\.is-failing \.dot/);
  });

  it('a held-over on-chain value says how old it is', () => {
    const now = Date.now();
    expect(retainedText(pool({ retained: { '1h': 'being verified' }, retainedAt: { '1h': now - 4 * 60_000 } } as Partial<PoolView>), '1h', now)).toBe('being verified · showing values verified 4m ago');
  });
});

describe('a score follows the row it names, also while refreshes fail (items 4 / 12)', () => {
  const lp = { score: 91, estimated: false, feeSource: 'native', feeYield: 0.01, turnover: 1, volumeUsd: 1_000, lpFeesUsd: 9, liquidityUsd: 3_092, percentiles: { feeYield: 90, turnover: 90, fees: 90, volume: 90 }, universe: 80, family: 'meteora', thin: false, window: null };
  const venue = { family: 'meteora', name: 'Meteora', ready: true, status: 'ranked', rankedAt: Date.now() - 20_000, universe: 80, usdc: { address: 'P1', family: 'meteora', dexName: 'Meteora', pair: 'TT / USDC', info: null, lp }, sol: null } as unknown as LpVenueView;
  const render = (state: 'live' | 'stale' | 'withdrawn') => renderToStaticMarkup(createElement(LpMatrix, { venues: [venue], quotes: ['USDC'], timeframe: '1h', now: Date.now(), poolState: () => state }));
  it('withdrawn with its row (—, with the reason); marked stale with it', () => {
    expect(render('live')).toContain('>91<');
    const gone = render('withdrawn');
    expect(gone).not.toContain('>91<');
    expect(gone).toContain('Score withdrawn');
    expect(render('stale')).toMatch(/class="lpm-cell is-stale"/);
  });

  it('the premium is withheld on the card the moment the token snapshot is overdue (before the next answer says so)', () => {
    const u = { symbol: 'TT', name: null, type: null, market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'core', sessionLabel: 'NASDAQ · CORE', sessionDate: null, reference: { price: 100, at: Date.now() - 5_000, kind: 'quote_mid', feed: 'iex', sourceLabel: 'IEX reference', sessionDate: null, isClose: false }, divergence: { pct: 1.5, kind: 'premium', comparison: 'TOKEN / UNDERLYING', basis: 'live', tokenPrice: 101.5, tokenAt: Date.now() - 200_000 }, unavailable: null, provenance: null } as unknown as UnderlyingView;
    const html = renderToStaticMarkup(createElement(UnderlyingBlock, { u, tokenLive: false, tokenStale: true }));
    expect(html).not.toContain('+1.50%');
    expect(html).toContain('The token price is not current');
  });
});

describe('per-timeframe tooltips name the requested timeframe under concurrent requests (item 18)', () => {
  it('two different-timeframe pages answered together each explain their own timeframe', async () => {
    const NV = addr('fa-nv');
    const P = addr('fa-pool');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NV, 'NVx')])] });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [poolRow(P, { mint: NV, symbol: 'NVx' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 }, { liquidityUsd: 50_000 }))], { via: 'reconciliation', backfill: () => true });
    await recomputeSummaries(ctx, [NV]);
    // A live pool with no 5-minute history (no 5M volume) and no reported 1H / 24H fee: each timeframe's no-score
    // reason names that timeframe ("no live 5M volume", "no 24H LP fee figure …").
    const fetchFn = dexApis({ dlmm: { [NV]: [meteoraPoolJson({ address: P, x: NV, xSymbol: 'NVx', y: USDC, ySymbol: 'USDC', volume: { '1h': 100, '24h': 1_000 }, tvl: 50_000, omitFees: ['1h', '24h'] })] }, history: {} });
    const core = liveCore({ fetchFn });
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const api = testApp(core, { LIVE_DEX_SCOPE: 'meteora', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' });
    const reasonOf = (r: AssetListResponse) => r.items.find((a) => a.mint === NV)?.venues.find((v) => v.family === 'meteora')?.usdc?.lpReason ?? '';
    for (let i = 0; i < 5; i++) {
      const [a, b] = await Promise.all([api<AssetListResponse>('/api/assets?timeframe=5m'), api<AssetListResponse>('/api/assets?timeframe=24h')]);
      expect(reasonOf(a)).toContain('5M');
      expect(reasonOf(a)).not.toContain('24H');
      expect(reasonOf(b)).toContain('24H');
      expect(reasonOf(b)).not.toContain('5M');
    }
  });
});
