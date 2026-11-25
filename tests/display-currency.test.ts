/**
 * USD / SOL display currency: a display conversion only (SOL = USD ÷ one shared SOL/USD reference from Jupiter), never
 * with a missing, invalid or overdue reference (USD is shown and said), percentages untouched, sorting / filtering /
 * LP Scores independent of it; SOL rides in the existing token-market batches and is never written to D1.
 */
import { env } from 'cloudflare:workers';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AssetListItem, AssetListResponse, LpVenueView, PoolView, SolReferenceView } from '../src/shared/api-types';
import type { Timeframe } from '../src/shared/domain';
import { TIMEFRAMES } from '../src/shared/domain';
import type { LpScore } from '../src/shared/lp-score';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { PoolRow } from '../src/frontend/components/PoolRows';
import { CurrencyControl, solReferenceText } from '../src/frontend/components/CurrencyControl';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { DexesProvider, TokenMarketProvider } from '../src/frontend/lib/dexes';
import { CurrencyProvider, CURRENCY_STORAGE_KEY, SOL_SIGN, formatSolCompact, formatSolPrice, makeMoney, noteSolReference, readCurrencyPreference, referenceState, resetSolReference, writeCurrencyPreference, type DisplayCurrency } from '../src/frontend/lib/money';
import { WSOL_MINT } from '../src/shared/eligibility';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { FakeTokenProvider, addr, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);
afterEach(resetSolReference);

const NOW = Date.now();
const ref = (over: Partial<SolReferenceView> = {}): SolReferenceView => ({ priceUsd: 200, at: NOW - 10_000, sourceAt: NOW - 12_000, freshUntil: NOW + 100_000, source: 'market:jupiter', ...over });

describe('formatting SOL amounts', () => {
  it('adaptive precision; a genuine non-zero never reads as zero; zero and unavailable stay distinct', () => {
    expect(formatSolPrice(1.14571)).toBe(`${SOL_SIGN}1.1457`);
    expect(formatSolPrice(1.278)).toBe(`${SOL_SIGN}1.2780`);
    expect(formatSolPrice(12.5)).toBe(`${SOL_SIGN}12.500`);
    expect(formatSolPrice(0.0123456)).toBe(`${SOL_SIGN}0.01235`);
    expect(formatSolPrice(0.00000123)).toBe(`${SOL_SIGN}0.000001230`);
    expect(formatSolPrice(0)).toBe(`${SOL_SIGN}0`);
    expect(formatSolPrice(null)).toBe('—');
    expect(formatSolCompact(0.00004)).toBe(`<${SOL_SIGN}0.0001`); // never ◎0
    expect(formatSolCompact(0.045)).toBe(`${SOL_SIGN}0.045`);
    expect(formatSolCompact(4.1)).toBe(`${SOL_SIGN}4.10`);
    expect(formatSolCompact(4_100)).toBe(`${SOL_SIGN}4,100`);
    expect(formatSolCompact(41_000)).toBe(`${SOL_SIGN}41.0k`);
    expect(formatSolCompact(7_250_000)).toBe(`${SOL_SIGN}7.25m`);
    expect(formatSolCompact(0)).toBe(`${SOL_SIGN}0`);
    expect(formatSolCompact(undefined)).toBe('—');
  });

  it('one conversion: SOL = USD ÷ the reference; USD formatting untouched in USD mode', () => {
    const sol = makeMoney('SOL', ref(), NOW);
    expect(sol.currency).toBe('SOL');
    expect(sol.price(229.14)).toBe(`${SOL_SIGN}1.1457`);
    expect(sol.compact(1_450_000)).toBe(`${SOL_SIGN}7,250`);
    expect(sol.compact(null)).toBe('—');
    expect(sol.note).toContain('not a historical SOL-denominated value');
    const usd = makeMoney('USD', ref(), NOW);
    expect(usd.price(229.14)).toBe('$229.14');
    expect(usd.compact(1_450_000)).toBe('$1.45m');
    expect(usd.note).toBeNull();
  });
});

describe('the reference: missing, invalid or overdue — never converted with, said instead', () => {
  it('SOL chosen without a usable reference shows USD and says why', () => {
    expect(makeMoney('SOL', null, NOW)).toMatchObject({ currency: 'USD', chosen: 'SOL', fallback: 'missing', rate: null });
    expect(makeMoney('SOL', ref({ freshUntil: NOW - 1 }), NOW)).toMatchObject({ currency: 'USD', fallback: 'stale' });
    expect(makeMoney('SOL', ref({ priceUsd: 0 }), NOW)).toMatchObject({ currency: 'USD', fallback: 'missing' });
    expect(makeMoney('SOL', ref({ priceUsd: Number.NaN }), NOW)).toMatchObject({ currency: 'USD', fallback: 'missing' });
    expect(referenceState(ref(), NOW)).toBe('live');
    expect(solReferenceText(ref({ freshUntil: NOW - 1 }), NOW, 'SOL')).toContain('never converted with an outdated rate');
  });

  it('one shared reference for the page: the newest received wins; an older (cached) answer never replaces it; invalid ones are ignored', () => {
    const html = () => renderToStaticMarkup(wrap(createElement(CurrencyControl), 'SOL'));
    noteSolReference(ref({ priceUsd: 200, at: NOW - 10_000 }));
    noteSolReference(ref({ priceUsd: 190, at: NOW - 60_000, freshUntil: NOW + 10_000 })); // older answer (edge cache): ignored
    noteSolReference(ref({ priceUsd: -5, at: NOW })); // invalid: ignored
    expect(html()).toContain('$200.00');
    noteSolReference(ref({ priceUsd: 205, at: NOW - 1_000 })); // the next refresh (automatic or manual)
    expect(html()).toContain('$205.00');
  });
});

describe('the preference', () => {
  it('USD by default, SOL when stored, USD when storage fails; written on change', () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readCurrencyPreference(storage)).toBe('USD');
    writeCurrencyPreference('SOL', storage);
    expect(store.get(CURRENCY_STORAGE_KEY)).toBe('SOL');
    expect(readCurrencyPreference(storage)).toBe('SOL');
    expect(readCurrencyPreference({ getItem: () => { throw new Error('blocked'); } })).toBe('USD');
    expect(readCurrencyPreference(null)).toBe('USD');
    expect(() => writeCurrencyPreference('SOL', { setItem: () => { throw new Error('quota'); } })).not.toThrow();
  });
});

// ---- a card in USD and in SOL ------------------------------------------------------------------------------------------

const lp = (score: number, over: Partial<LpScore> = {}): LpScore => ({ score, estimated: false, feeSource: 'native', feeYield: 0.004, turnover: 2.4, volumeUsd: 820_000, lpFeesUsd: 820, liquidityUsd: 7_900_000, percentiles: { feeYield: 90, turnover: 80, fees: 75, volume: 70 }, universe: 110, family: 'meteora', thin: false, window: null, ...over });
const pool = (address: string, quoteKind: 'USDC' | 'SOL', score: number): PoolView =>
  ({
    network: 'solana', address, dexId: 'meteora', dexName: 'Meteora', family: 'meteora', familyName: 'Meteora', baseMint: 'M', quoteMint: quoteKind === 'SOL' ? WSOL_MINT : 'U', pair: `NV / ${quoteKind}`, quoteKind, measured: true,
    liveAt: Date.now() - 5_000, stale: false, volumes: { '5m': 20_500, '15m': 68_000, '30m': 164_000, '1h': 820_000, '6h': 3_444_000, '24h': 9_020_000 },
    fees: { '5m': { usd: 20.5, estimated: false }, '15m': { usd: 68, estimated: false }, '30m': { usd: 164, estimated: false }, '1h': { usd: 820, estimated: false }, '6h': { usd: 3_444, estimated: false }, '24h': { usd: 9_020, estimated: false } },
    onchain: [], warming: [], unverified: [], feeModel: { kind: 'dynamic', ratePct: 0.1 }, lpFeeShare: null, windowSource: {}, lp: lp(score), lpReason: null, warmingObservedMs: {}, retained: {}, windows: null, priceUsd: 183.62, liquidityUsd: 7_900_000, poolCreatedAt: null, isNew: false,
    enrichment: { source: 'meteora', poolType: 'DLMM', binStep: 10, tickSpacing: null, feeRatePct: 0.1, variableFee: 'dynamic', summary: 'DLMM · Bin 10 · 0.10%' }, links: [],
  }) as unknown as PoolView;
const range = (high: number, low: number) => ({ high, low, highAt: NOW - 1_800_000, lowAt: NOW - 2_400_000, status: 'complete', coverage: 1, window: { start: NOW - 3_600_000, end: NOW }, observations: 60, asOf: NOW - 40_000, stale: false, reason: null });
const venue: LpVenueView = { family: 'meteora', name: 'Meteora', ready: true, status: 'ranked', rankedAt: NOW - 20_000, universe: 110, usdc: { address: 'P-USDC', family: 'meteora', dexName: 'Meteora', pair: 'NV / USDC', info: null, lp: lp(91) }, sol: { address: 'P-SOL', family: 'meteora', dexName: 'Meteora', pair: 'NV / SOL', info: null, lp: lp(74, { lpFeesUsd: 738, liquidityUsd: 2_370_000 }) } } as unknown as LpVenueView;
const asset = (): AssetListItem =>
  ({
    mint: 'NVmint', symbol: 'NVDAx', name: 'NVIDIA xStock', issuer: 'Backed', issuerId: 'backed', assetType: 'stock', underlyingSymbol: 'NVDA', underlyingName: 'NVIDIA', status: 'verified', logoUrl: null,
    headlineAt: Date.now() - 5_000, headlineStatus: 'live', headlineFreshUntil: Date.now() + 60_000, headlineWindow: null, priceUsd: 183.62, priceChange: 2.11, volume: 2_460_000, volumeIssue: null, poolCount: 2,
    dexes: [{ dexId: 'meteora', dexName: 'Meteora', poolCount: 2 }], split: null, sparkline: [[NOW - 100_000, 180], [NOW - 50_000, 182], [NOW - 10_000, 183.62]], sparklineWindow: { start: NOW - 3_600_000, end: NOW },
    transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: NOW },
    bestLpSol: null, bestLpUsdc: null, volTvl: 0.1, solPoolVolume: null, usdcPoolVolume: null, solVolTvl: null, usdcVolTvl: null,
    meteora: null, venues: [{ family: 'meteora', name: 'Meteora', usdc: pool('P-USDC', 'USDC', 91), sol: pool('P-SOL', 'SOL', 74), otherCount: 3, volume: 1_148_000 }], lpVenues: [venue], links: [], isNew: false, hasNewPool: false,
    underlying: { symbol: 'NVDA', name: 'NVIDIA', type: 'equity', market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'core', sessionLabel: 'NASDAQ · CORE', sessionDate: null, reference: { price: 175.5, at: NOW - 8_000, kind: 'quote_mid', feed: 'iex', sourceLabel: 'IEX reference', sessionDate: null, isClose: false }, divergence: { pct: 4.63, kind: 'premium', comparison: 'TOKEN / UNDERLYING', basis: 'live', tokenPrice: 183.62, tokenAt: NOW - 5_000, referenceAt: NOW - 8_000 }, unavailable: null, provenance: null },
    ranges: { onchain: { ...range(184.35, 181.97), source: 'samples', intervalSec: 55 }, underlying: { ...range(184.56, 181.75), source: 'bars', feeds: ['iex'], sessions: [], sessionLabel: 'CORE', tradingMinutes: 60 } },
  }) as unknown as AssetListItem;

const wrap = (node: ReactNode, currency: DisplayCurrency) =>
  createElement(DexesProvider, { value: ['meteora'] } as never, createElement(TokenMarketProvider, { value: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], changeTimeframes: ['5m', '15m', '30m', '1h', '6h', '24h'] } } as never, createElement(CurrencyProvider, { initial: currency, children: node })));
const card = (tf: Timeframe, currency: DisplayCurrency) => renderToStaticMarkup(wrap(createElement(AssetCard, { a: asset(), timeframe: tf, lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] }), currency));
const visible = (html: string) => html.replace(/<span role="tooltip"[^>]*>[^<]*<\/span>/g, '').replace(/title="[^"]*"/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('switching currency on a card (every timeframe)', () => {
  it('every amount on the card converts with the one reference; percentages and scores are identical; USD mode is unchanged', () => {
    noteSolReference(ref({ priceUsd: 200 }));
    for (const tf of TIMEFRAMES) {
      const usd = visible(card(tf, 'USD'));
      const sol = visible(card(tf, 'SOL'));
      // Converted: price, underlying, highs / lows, token volume, pool volume / fees / TVL, the LP panel's fees / TVL.
      for (const s of [`${SOL_SIGN}0.9181`, `${SOL_SIGN}0.8775`, `${SOL_SIGN}0.9217`, `${SOL_SIGN}0.9099`, `${SOL_SIGN}39.5k`, `${SOL_SIGN}11.8k`]) expect(sol, `${tf} ${s}`).toContain(s);
      // Token volume where Jupiter has the window (15M / 30M: none, shown as — in both currencies).
      if (!['15m', '30m'].includes(tf)) expect(sol, `${tf} token volume`).toContain(`${SOL_SIGN}12.3k`);
      // No USD amount is left visible in SOL mode (the USD figures live only in tooltips where they are labelled).
      expect(sol, tf).not.toMatch(/\$\d/);
      expect(usd).toMatch(/\$183\.62/);
      // Unchanged: price change (now labelled USD), premium, Vol/TVL, fee rate, LP Scores.
      for (const s of ['+2.11%', '+4.63%', '0.10%', ' 91 ', ' 74 ']) {
        expect(usd, `${tf} usd ${s}`).toContain(s);
        expect(sol, `${tf} sol ${s}`).toContain(s);
      }
      expect(sol).toMatch(/%\s*USD/);
      expect(usd).not.toMatch(/%\s*USD/);
    }
  });

  it('a stale reference: the card shows USD (no conversion with an outdated rate), the toolbar says SOL is not current', () => {
    noteSolReference(ref({ freshUntil: NOW - 1 }));
    const sol = visible(card('1h', 'SOL'));
    expect(sol).toMatch(/\$183\.62/);
    expect(sol).not.toContain(SOL_SIGN + '0.9');
    const bar = renderToStaticMarkup(wrap(createElement(CurrencyControl), 'SOL'));
    expect(bar).toContain('is-fallback');
    expect(bar).toContain('sol-ref is-stale');
  });

  it('the expanded pools panel uses the same row component and conversion as the card; SOL display never filters USDC pools', () => {
    noteSolReference(ref({ priceUsd: 200 }));
    const row = visible(renderToStaticMarkup(wrap(createElement(PoolRow, { pool: pool('P-USDC', 'USDC', 91), timeframe: '1h', now: Date.now() }), 'SOL')));
    expect(row).toContain(`${SOL_SIGN}4,100`); // 820,000 / 200, as on the card's own row
    expect(row).toContain(`${SOL_SIGN}39.5k`);
    expect(row).toContain(`${SOL_SIGN}4.10`);
    // Pool quote = USDC only, display = SOL: the USDC pool is still the one shown (display and quote filter are independent).
    const usdcOnly = visible(renderToStaticMarkup(wrap(createElement(AssetCard, { a: asset(), timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'], quotes: ['USDC'] }), 'SOL')));
    expect(usdcOnly).toContain('USDC');
    expect(usdcOnly).toContain(`${SOL_SIGN}39.5k`);
  });

  it('the summary tile converts with the same reference', () => {
    noteSolReference(ref({ priceUsd: 200 }));
    const tile = (c: DisplayCurrency) => visible(renderToStaticMarkup(wrap(createElement(SummaryCards, { stats: { total: 10, totalVolume: 15_600_000, volumeCount: 8, liveCount: 9 }, timeframe: '1h', narrowed: null, includeAll: false, minFees: 0, markets: null, now: NOW }), c)));
    expect(tile('USD')).toContain('$15.6m');
    expect(tile('SOL')).toContain(`${SOL_SIGN}78.0k`);
  });
});

// ---- the server side: SOL in the existing batches, in every response, never in D1, never in sorting ------------------------

describe('SOL/USD reference from the existing token-market schedule', () => {
  it('the assets response carries the reference from the page read; SOL is not an asset, and the list (order, total) is the same as without it', async () => {
    const A = addr('dc-a');
    const B = addr('dc-b');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(A, 'AAA'), rwaAsset(B, 'BBB')])] });
    await syncRwaSources(ctx);
    const tokens = new FakeTokenProvider();
    tokens.set(A, { '5m': 10, '1h': 100 }, 10);
    tokens.set(B, { '5m': 20, '1h': 200 }, 20);
    tokens.set(WSOL_MINT, { '5m': 1e6, '1h': 1e7 }, 142.31);
    const core = liveCore({ tokens });
    core.scheduler.pin(WSOL_MINT);
    const api = testApp(core, { LIVE_DEX_SCOPE: 'tracked' });
    const r = await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all&sort=volume&direction=desc');
    expect(r.solReference).toMatchObject({ priceUsd: 142.31, source: 'market:jupiter' });
    expect(r.solReference!.freshUntil).toBeGreaterThan(r.solReference!.at);
    expect(r.items.map((a) => a.mint)).toEqual([B, A]); // SOL never becomes a listed asset or a sort participant
    expect(r.total).toBe(2);
    expect(r.liveCount).toBe(2);
  });

  it('pinned SOL rides in the same batch as the universe (no extra request) and is never written to D1', async () => {
    const mints = Array.from({ length: 40 }, (_, i) => addr(`dc-u-${i}`));
    const tokens = new FakeTokenProvider();
    for (const m of [...mints, WSOL_MINT]) tokens.set(m, { '5m': 1, '1h': 1 }, 5);
    const without = liveCore({ tokens });
    without.scheduler.setUniverse(mints.map((mint) => ({ mint, hasPools: true })));
    without.scheduler.dueNow();
    await without.scheduler.runSlice(Number.MAX_SAFE_INTEGER);
    const before = tokens.batches.length;
    const withSol = liveCore({ tokens });
    withSol.scheduler.setUniverse(mints.map((mint) => ({ mint, hasPools: true })));
    withSol.scheduler.pin(WSOL_MINT);
    withSol.scheduler.dueNow();
    await withSol.scheduler.runSlice(Number.MAX_SAFE_INTEGER);
    expect(tokens.batches.length - before).toBe(before); // the same number of calls with SOL in them
    expect(tokens.batches.at(-1)).toBe(41); // one more token in the same call
    expect(withSol.tokens.get(WSOL_MINT)?.stats?.priceUsd).toBe(5);
    const dirty = withSol.scheduler.takeDirty();
    expect(dirty.map((d) => d.mint)).not.toContain(WSOL_MINT); // memory-only: no row, no price-series point
    expect(dirty).toHaveLength(40);
    void env;
  });
});

describe('About and FAQ', () => {
  it('explain the display currency, its reference, the current-rate conversion, USD percentages, quote independence and tile coverage', async () => {
    const { AboutPage } = await import('../src/frontend/pages/AboutPage');
    const text = renderToStaticMarkup(createElement(AboutPage)).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const s of [
      'Display currency (USD / SOL)',
      'SOL figure = USD figure ÷ current SOL/USD reference',
      'not the asset’s performance measured in SOL',
      'Percentages stay USD',
      'independent of the SOL / USDC pool-quote filter',
      'never counted as $0',
      'SOL/USD reference',
      'Why does the token volume tile not cover every asset?',
      'Does SOL display show only SOL pools?',
    ]) expect(text, s).toContain(s);
    // The methodology is unchanged: scores are computed in USD and identical in both modes.
    expect(text).toContain('identical in both modes');
  });
});
