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
import { solReferenceOf } from '../src/worker/api/live-view';
import type { LiveResponse } from '../src/worker/live/core';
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
    // Said in words, visibly and to assistive technology — not only by an amber dot.
    expect(visible(bar)).toMatch(/SOL\s*price stale · showing USD/);
    expect(bar).toContain('aria-live="polite"');
    expect(bar).toContain('amounts are shown in USD until the SOL price is current');
    // Every figure's tooltip says why it is in USD.
    expect(makeMoney('SOL', ref({ freshUntil: NOW - 1 }), NOW).note).toMatch(/^Shown in USD: SOL is selected, but the SOL\/USD price is not current/);
    expect(makeMoney('SOL', null, NOW).note).toContain('not available yet');
    expect(makeMoney('USD', ref({ freshUntil: NOW - 1 }), NOW).note).toBeNull(); // USD chosen: nothing to explain
    // USD chosen with a stale reference: the price stays, marked not current; no fallback message.
    const usdBar = visible(renderToStaticMarkup(wrap(createElement(CurrencyControl), 'USD')));
    expect(usdBar).not.toContain('showing USD');
    expect(usdBar).toContain('not current');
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
    core.scheduler.pin(WSOL_MINT, { filler: true });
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
    withSol.scheduler.pin(WSOL_MINT, { filler: true });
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

  /**
   * The Jupiter schedule on a fake clock (1 s steps) for a production-like universe: hot tokens every 55 s, warm every
   * 5 min, cold every 30 min, last fetched at spread points of their cycle. Run without SOL, with SOL as a filler, and with
   * SOL as a regular hot token, recording every call and how late each universe token was fetched.
   */
  async function simulate(mode: 'none' | 'filler' | 'regular', mix: { hot: number; warm: number; cold: number; aligned?: boolean }, minutes = 60) {
    const t0 = 1_800_000_000_000;
    let t = t0;
    const calls: { at: number; mints: string[] }[] = [];
    const tokens = new FakeTokenProvider();
    const tiers = [
      ...Array.from({ length: mix.hot }, (_, i) => [addr(`dc-h-${i}`), 55_000, { '5m': 1, '1h': 1, '24h': 1 }] as const),
      ...Array.from({ length: mix.warm }, (_, i) => [addr(`dc-w-${i}`), 300_000, { '24h': 1 }] as const),
      ...Array.from({ length: mix.cold }, (_, i) => [addr(`dc-c-${i}`), 1_800_000, {}] as const),
    ];
    for (const [m, , v] of tiers) tokens.set(m, v, 5);
    tokens.set(WSOL_MINT, { '5m': 1, '1h': 1 }, 142);
    const get = tokens.getTokenStats.bind(tokens);
    tokens.getTokenStats = async (ms: string[]) => (calls.push({ at: t, mints: [...ms] }), get(ms));
    const core = liveCore({ tokens, now: () => t });
    core.scheduler.setUniverse(tiers.map(([mint]) => ({ mint, hasPools: true })));
    const last = new Map<string, number>();
    // Spread: each token last fetched at its own point of its cycle. Aligned: none fetched yet — all due at once, so they
    // move in cohorts of exactly 100 (what any run of full calls leaves behind).
    if (mix.aligned) for (const [mint, every] of tiers) last.set(mint, t0 - every);
    else
      core.scheduler.restore(
        tiers.map(([mint, every], i) => {
          const at = t0 - ((i * 7_919) % every);
          last.set(mint, at);
          return { mint, at, stats: tokens.stats.get(mint)! };
        }),
      );
    const every = new Map(tiers.map(([m, e]) => [m, e]));
    if (mode !== 'none') core.scheduler.pin(WSOL_MINT, { filler: mode === 'filler' });
    let late = 0; // the most a universe token was fetched after its scheduled time
    let maxDisplaced = 0; // due universe tokens a call carrying SOL left out (rule: at most one, only in a full call)
    let displacedInPartial = 0;
    let displacements = 0;
    let solMaxAge = 0;
    let solPrev: number | null = null;
    const seen = new Set<number>();
    for (let step = 0; step < minutes * 60; step++) {
      t += 1_000;
      await core.scheduler.runSlice(t + 1);
      for (const [i, c] of calls.entries()) {
        if (seen.has(i)) continue;
        seen.add(i);
        if (c.mints.includes(WSOL_MINT)) {
          const inCall = new Set(c.mints);
          let n = 0;
          for (const [m] of tiers) if (last.get(m)! + every.get(m)! <= c.at && !inCall.has(m)) n++;
          // Due tokens left out of a call carrying SOL: allowed only in a full call (a starved SOL took its last slot).
          if (c.mints.length < 100 && n > 0) displacedInPartial++;
          if (c.mints.length === 100 && n > 0) displacements++;
          maxDisplaced = Math.max(maxDisplaced, c.mints.length === 100 && n > 0 ? 1 : 0);
        }
        for (const m of c.mints) {
          if (m === WSOL_MINT) {
            if (solPrev !== null) solMaxAge = Math.max(solMaxAge, c.at - solPrev);
            solPrev = c.at;
            continue;
          }
          late = Math.max(late, c.at - (last.get(m)! + every.get(m)!));
          last.set(m, c.at);
        }
      }
    }
    if (solPrev !== null) solMaxAge = Math.max(solMaxAge, t - solPrev);
    const universeFetches = calls.reduce((n, c) => n + c.mints.filter((m) => m !== WSOL_MINT).length, 0);
    const solFetches = calls.reduce((n, c) => n + (c.mints.includes(WSOL_MINT) ? 1 : 0), 0);
    return { calls: calls.length, full: calls.filter((c) => c.mints.length === 100).length, late, displacements, displacedInPartial, maxDisplaced, universeFetches, solFetches, solMaxAge };
  }

  // Observations (1 simulated hour each), not guarantees: see the report for the measured counts. A strictly-empty-slot
  // filler kept the calls identical but left SOL unrefreshed for 15–20 minutes, or for good, where calls are full.
  it.each([
    ['production-like', { hot: 250, warm: 400, cold: 1_500 }],
    ['hot-heavy', { hot: 330, warm: 0, cold: 0 }],
    ['small', { hot: 60, warm: 100, cold: 300 }],
    ['busier', { hot: 300, warm: 600, cold: 2_000 }],
    ['quieter', { hot: 150, warm: 300, cold: 1_000 }],
    ['cohorts of 100 (100 hot)', { hot: 100, warm: 0, cold: 0, aligned: true }],
    ['cohorts of 100 (400 hot)', { hot: 400, warm: 0, cold: 0, aligned: true }],
    ['cohorts + quieter tiers', { hot: 200, warm: 300, cold: 1_000, aligned: true }],
  ] as const)('SOL as a filler (%s universe): no more calls than as a regular token; a due token moved only by a starved SOL in a full call; SOL kept current', async (_name, mix) => {
    const none = await simulate('none', mix);
    const filler = await simulate('filler', mix);
    const regular = await simulate('regular', mix);
    expect(filler.calls).toBeLessThanOrEqual(regular.calls);
    expect(filler.displacedInPartial).toBe(0); // with room in the call, every due token is in it
    expect(filler.maxDisplaced).toBeLessThanOrEqual(1);
    // Every universe token within the scheduler's own bound (its time + the 15 s batch wait + one step), or — for the one
    // token a starved SOL moved — one call later; never near its 60 s grace.
    expect(none.late).toBeLessThanOrEqual(16_000);
    expect(filler.late).toBeLessThanOrEqual(Math.max(16_000, none.late + 16_000));
    // Refreshed every 55–110 s; never older than the reference's freshness (55 s + 60 s grace).
    expect(filler.solFetches).toBeGreaterThanOrEqual(45);
    expect(filler.solMaxAge).toBeLessThan(115_000);
  });

  it('a regular pin (the on-chain collector) is never downgraded to a filler', async () => {
    const tokens = new FakeTokenProvider();
    tokens.set(WSOL_MINT, { '5m': 1, '1h': 1 }, 5);
    const core = liveCore({ tokens });
    core.scheduler.pin(WSOL_MINT);
    core.scheduler.pin(WSOL_MINT, { filler: true });
    core.scheduler.dueNow();
    await core.scheduler.runSlice(Number.MAX_SAFE_INTEGER);
    expect(tokens.batches).toEqual([1]); // fetched on its own, as the collector needs
  });
});

// ---- SOL scheduling edge cases: guarantees (exact, from the scheduler's rules) and observations (simulated) ---------------

describe('SOL filler: guarantees and edge cases (collector off)', () => {
  const T0 = 1_800_000_000_000;
  /** A Jupiter-like fake on a fake clock; each call takes `latency` ms of that clock; `fail` makes calls throw. */
  function rig(opts: { hot?: number; restoreAt?: number | null; latency?: number } = {}) {
    let t = T0;
    let latency = opts.latency ?? 0;
    let fail = false;
    const calls: { at: number; mints: string[] }[] = [];
    const tokens = new FakeTokenProvider();
    const mints = Array.from({ length: opts.hot ?? 0 }, (_, i) => addr(`dc-e-${i}`));
    for (const m of mints) tokens.set(m, { '5m': 1, '1h': 1 }, 5);
    tokens.set(WSOL_MINT, { '5m': 1, '1h': 1 }, 140);
    const get = tokens.getTokenStats.bind(tokens);
    tokens.getTokenStats = async (ms: string[]) => {
      calls.push({ at: t, mints: [...ms] });
      t += latency;
      if (fail) throw new Error('jupiter 503');
      return get(ms);
    };
    const core = liveCore({ tokens, now: () => t });
    core.scheduler.setUniverse(mints.map((mint) => ({ mint, hasPools: true })));
    if (opts.restoreAt !== undefined && opts.restoreAt !== null) {
      const at = opts.restoreAt;
      core.scheduler.restore(mints.map((mint) => ({ mint, at, stats: tokens.stats.get(mint)! })));
    }
    core.scheduler.pin(WSOL_MINT, { filler: true });
    const run = async (ms: number) => {
      const end = t + ms;
      while (t < end) {
        t += 1_000;
        await core.scheduler.runSlice(t + 1);
      }
    };
    // What the page receives: the API's reference from the live snapshot, then the client's formatter at that moment.
    /** SOL fetched `ago` ms before now (as if refreshed by an earlier call). */
    const solFetched = (ago: number) => core.scheduler.restore([{ mint: WSOL_MINT, at: t - ago, stats: tokens.stats.get(WSOL_MINT)! }]);
    const reference = () => solReferenceOf({ tokens: { ...(core.tokens.get(WSOL_MINT) ? { [WSOL_MINT]: core.tokens.get(WSOL_MINT)! } : {}) } } as unknown as LiveResponse);
    const page = () => makeMoney('SOL', reference(), t);
    return { core, tokens, calls, mints, run, solFetched, reference, page, now: () => t, setLatency: (l: number) => (latency = l), setFail: (f: boolean) => (fail = f), price: (v: number | null) => tokens.set(WSOL_MINT, { '5m': 1, '1h': 1 }, v as number) };
  }

  it('GUARANTEE: SOL never causes a request — no universe, or nothing else due, means no call at all', async () => {
    const empty = rig();
    await empty.run(10 * 60_000);
    expect(empty.calls).toHaveLength(0);
    expect(empty.page().fallback).toBe('missing'); // and the page says so (unavailable · showing USD)
    // 10 tokens just fetched: nothing due for 55 s. SOL is due at once, yet waits for their call.
    const r = rig({ hot: 10, restoreAt: T0 });
    await r.run(54_000);
    expect(r.calls).toHaveLength(0);
    await r.run(20_000); // they fall due at 55 s; the call leaves after the 15 s batch wait
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0]!.mints).toHaveLength(11);
    expect(r.calls[0]!.mints.at(-1)).toBe(WSOL_MINT); // after every due token
  });

  it('GUARANTEE: SOL takes no due token\'s slot unless starved — 100 due: no SOL; 150 due: SOL only in the call with room', async () => {
    const full = rig({ hot: 100 }); // all due now (never fetched)
    full.solFetched(55_000); // SOL due now too, but not starved (< 30 s past its time)
    await full.run(1_000);
    expect(full.calls.map((c) => c.mints.length)).toEqual([100]);
    expect(full.calls[0]!.mints).not.toContain(WSOL_MINT);
    const over = rig({ hot: 150 });
    over.solFetched(55_000);
    await over.run(1_000);
    expect(over.calls.map((c) => [c.mints.length, c.mints.includes(WSOL_MINT)])).toEqual([
      [100, false],
      [51, true], // the remaining 50 due tokens, then SOL
    ]);
  });

  it('GUARANTEE: full calls cannot starve SOL — 30 s past its time it takes one call\'s last slot (one due token moves to the next call)', async () => {
    // Healthy, fast provider; 400 hot tokens in cohorts of exactly 100: every call is 100 due tokens. Before the
    // safeguard SOL got 0 fetches an hour here (the page stuck on "unavailable · showing USD").
    // (FILLER_STARVED_MS = 15 s.)
    const r = rig({ hot: 400 });
    r.solFetched(55_000);
    await r.run(60 * 60_000);
    const solCalls = r.calls.filter((c) => c.mints.includes(WSOL_MINT));
    expect(solCalls.length).toBeGreaterThanOrEqual(40);
    for (const c of solCalls) expect(c.mints).toHaveLength(100); // 99 due tokens + SOL: one moved to the next call
    let prev = T0 - 55_000;
    for (const c of solCalls) {
      expect(c.at - prev).toBeLessThan(115_000); // always inside its freshness: the page never falls back
      prev = c.at;
    }
    expect(r.page()).toMatchObject({ currency: 'SOL', fallback: null });
  });

  it('sustained provider saturation (slow Jupiter, a growing backlog): SOL still refreshed inside its freshness; recovery', async () => {
    // 400 hot tokens (≈ 7.3 due per second), 30 s per call (≈ 3.3 tokens per second): the universe falls behind.
    const r = rig({ hot: 400, latency: 30_000 });
    await r.run(20 * 60_000);
    expect(r.calls.every((c) => c.mints.length === 100)).toBe(true);
    const solCalls = r.calls.filter((c) => c.mints.includes(WSOL_MINT));
    expect(solCalls.length).toBeGreaterThanOrEqual(10); // one slot in roughly every third call, never its own call
    expect(r.page()).toMatchObject({ currency: 'SOL', fallback: null });
    r.setLatency(500);
    await r.run(3 * 60_000);
    expect(r.page()).toMatchObject({ currency: 'SOL', fallback: null });
  });

  it('a Jupiter outage: fresh → stale (USD, said) → fresh again after recovery, never converted with the old price', async () => {
    const r = rig({ hot: 20 });
    await r.run(30_000);
    expect(r.page()).toMatchObject({ currency: 'SOL', rate: 140 });
    r.setFail(true);
    r.price(150); // what Jupiter would say now, unseen during the outage
    await r.run(3 * 60_000);
    const ref = r.reference()!;
    expect(ref.priceUsd).toBe(140); // the last valid price is kept (with its time) …
    expect(ref.freshUntil).toBeLessThan(r.now()); // … but no longer current
    expect(r.page()).toMatchObject({ currency: 'USD', fallback: 'stale' });
    expect(r.page().note).toMatch(/^Shown in USD/);
    r.setFail(false);
    await r.run(2 * 60_000); // the retry backoff is capped at the 55 s cadence; then the 15 s batch wait
    expect(r.page()).toMatchObject({ currency: 'SOL', rate: 150, fallback: null });
  });

  it('an unusable SOL answer (no price, zero) is never served as a reference: the page shows USD, said, until a valid one arrives', async () => {
    const r = rig({ hot: 20 });
    r.price(null);
    await r.run(30_000);
    expect(r.reference()).toBeNull();
    expect(r.page()).toMatchObject({ currency: 'USD', fallback: 'missing' });
    r.price(0);
    await r.run(90_000);
    expect(r.reference()).toBeNull();
    r.price(141.5);
    await r.run(90_000);
    expect(r.page()).toMatchObject({ currency: 'SOL', rate: 141.5 });
  });

  it('a cold start (restart with the whole universe overdue): unavailable until the first call, which carries SOL', async () => {
    // SOL is memory-only, so a restart has none: never fetched counts as starved, so the first (full) call carries it.
    const r = rig({ hot: 250, restoreAt: T0 - 10 * 60_000 });
    expect(r.page().fallback).toBe('missing');
    await r.run(1_000);
    expect(r.calls.map((c) => c.mints.length)).toEqual([100, 100, 51]);
    expect(r.calls[0]!.mints.at(-1)).toBe(WSOL_MINT);
    expect(r.page().currency).toBe('SOL');
  });

  it('with the on-chain collector on, SOL is the regular hot token it always was (fetched on its own when due)', async () => {
    const tokens = new FakeTokenProvider();
    tokens.set(WSOL_MINT, { '5m': 1, '1h': 1 }, 5);
    const core = liveCore({ tokens });
    core.scheduler.pin(WSOL_MINT);
    core.scheduler.dueNow();
    await core.scheduler.runSlice(Number.MAX_SAFE_INTEGER);
    expect(tokens.batches).toEqual([1]);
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
