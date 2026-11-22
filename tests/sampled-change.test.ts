/**
 * 15M / 30M token price change from Solume's own samples of the provider's price (Jupiter has no such window):
 * ((current price / reference sample) − 1) × 100 against the sample nearest to (fetch time − window) within 90 s, with
 * both actual sample times; never interpolated across a gap, never available before enough history exists; Jupiter's
 * own 5M / 1H / 6H / 24H changes untouched; token volume at 15M / 30M stays unavailable everywhere.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListItem, AssetListResponse } from '../src/shared/api-types';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { DexesProvider, TokenMarketProvider, tokenMarketView } from '../src/frontend/lib/dexes';
import { sampledChangePending, sampledChangeText, tokenVolumeUnavailable } from '../src/frontend/lib/timeframes';
import { CHANGE_TOLERANCE_MS, PriceSampleStore } from '../src/worker/live/price-samples';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { FakeTokenProvider, addr, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);

const M = 60_000;
const T0 = Date.UTC(2026, 10, 23, 15, 0, 0);
const JUP = tokenMarketView('jupiter');

describe('PriceSampleStore.change: two observed prices, real timestamps', () => {
  it('uses the sample nearest to (end − window) and reports both times; irregular spacing is fine', () => {
    const s = new PriceSampleStore();
    // Samples at irregular intervals (55 s, 70 s, ...), as the batched schedule produces.
    const times = [0, 55, 125, 180, 240, 302, 360, 415, 480, 545, 600, 655, 720, 785, 840, 905, 960].map((x) => T0 + x * 1000);
    times.forEach((t, i) => s.add('M', t, 100 + i));
    const end = T0 + 960_000; // 16 min after T0; the sample 15 min earlier is the one at 55 s (target 60 s)
    const c = s.change('M', end, 116, 15 * M)!;
    expect(c).toEqual({ pct: (116 / 101 - 1) * 100, start: T0 + 55_000, end });
  });

  it('a gap around the reference time, a cold start or an invalid current price give no figure (never interpolated)', () => {
    const s = new PriceSampleStore();
    s.add('M', T0, 100);
    s.add('M', T0 + 20 * M, 110);
    // 15 min before T0+20m is T0+5m: the nearest sample (T0) is 5 min away, beyond the 90 s tolerance.
    expect(s.change('M', T0 + 20 * M, 110, 15 * M)).toBeNull();
    // Cold start: no sample that old.
    expect(s.change('M', T0 + 20 * M, 110, 30 * M)).toBeNull();
    expect(new PriceSampleStore().change('M', T0, 100, 15 * M)).toBeNull();
    // Within tolerance on either side: 90 s exactly is accepted, 91 s is not.
    s.add('M', T0 + 35 * M + CHANGE_TOLERANCE_MS, 120);
    expect(s.change('M', T0 + 50 * M, 126, 15 * M)?.start).toBe(T0 + 35 * M + CHANGE_TOLERANCE_MS);
    expect(s.change('M', T0 + 50 * M - 1_000, 126, 15 * M)).toBeNull();
    for (const bad of [null, undefined, 0, -1, Number.NaN]) expect(s.change('M', T0 + 50 * M, bad, 15 * M)).toBeNull();
  });

  it('never compares the current price with itself or a later sample', () => {
    const s = new PriceSampleStore();
    s.add('M', T0, 100);
    expect(s.change('M', T0, 100, 15 * M)).toBeNull();
    expect(s.change('M', T0 + 15 * M, 105, 15 * M)).toEqual({ pct: 5.000000000000004, start: T0, end: T0 + 15 * M });
  });
});

describe('token schedule: Jupiter 15M / 30M change computed at each fetch', () => {
  const MINT = addr('sc-token');

  it('appears once 15 / 30 minutes of samples exist; Jupiter’s own windows and the 15M / 30M volume are untouched', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider();
    const core = liveCore({ tokens, now: () => t });
    const price = (i: number) => 100 * (1 + i / 1000);
    for (let i = 0; i <= 31; i++) {
      tokens.set(MINT, { '5m': 5, '1h': 60 }, price(i), { '5m': 0.4, '1h': 1.1 });
      await core.refreshTokens([MINT]);
      const stats = core.snapshot({ tf: '15m', tokens: [MINT], assets: [], mode: 'visible' }).tokens[MINT]!.stats!;
      // Jupiter's own windows pass through unchanged; no 15M / 30M volume is ever derived.
      expect(stats.priceChange['5m']).toBe(0.4);
      expect(stats.priceChange['1h']).toBe(1.1);
      expect(stats.volume['15m']).toBeNull();
      expect(stats.volume['30m']).toBeNull();
      // The reference is the sample nearest to (fetch − window) within 90 s: at minute 14 that is the first sample, 14 min
      // earlier (the tooltip names both times); before that there is none.
      if (i < 14) expect(stats.priceChange['15m']).toBeNull();
      else {
        const ref = Math.max(0, i - 15);
        expect(stats.priceChange['15m']).toBeCloseTo((price(i) / price(ref) - 1) * 100, 10);
        expect(stats.changeWindows?.['15m']).toEqual({ start: T0 + ref * M, end: t });
      }
      if (i < 29) expect(stats.priceChange['30m']).toBeNull();
      else expect(stats.priceChange['30m']).toBeCloseTo((price(i) / price(Math.max(0, i - 30)) - 1) * 100, 10);
      t += M;
    }
  });

  it('after a restart the stored series seeds the samples, so the change is available at the first fetch', async () => {
    const t = T0 + 40 * M;
    const tokens = new FakeTokenProvider();
    const core = liveCore({ tokens, now: () => t });
    core.samples.seed(MINT, Array.from({ length: 40 }, (_, i) => [T0 + i * M, 90 + i / 4] as const), t);
    tokens.set(MINT, { '1h': 60 }, 99);
    await core.refreshTokens([MINT]);
    const stats = core.snapshot({ tf: '30m', tokens: [MINT], assets: [], mode: 'visible' }).tokens[MINT]!.stats!;
    expect(stats.priceChange['15m']).toBeCloseTo((99 / (90 + 25 / 4) - 1) * 100, 10);
    expect(stats.priceChange['30m']).toBeCloseTo((99 / (90 + 10 / 4) - 1) * 100, 10);
  });

  it('the sampled change is served from memory only: D1 rows never carry it, so an idle token is not rewritten for it', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider();
    const core = liveCore({ tokens, now: () => t });
    for (let i = 0; i <= 16; i++) {
      tokens.set(MINT, {}, 50); // priced, idle: the row is skipped while identical
      await core.refreshTokens([MINT]);
      t += M;
    }
    const served = core.snapshot({ tf: '15m', tokens: [MINT], assets: [], mode: 'visible' }).tokens[MINT]!.stats!;
    expect(served.priceChange['15m']).toBe(0); // computed and served...
    const rows = core.scheduler.takeDirty();
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.stats!.priceChange['15m']).toBeNull(); // ...never persisted
      expect(r.stats!.priceChange['30m']).toBeNull();
      expect(r.stats!.changeWindows).toBeUndefined();
    }
  });

  it('a provider that reports its own 15M / 30M windows (GMGN) is never overridden by samples', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider();
    const core = liveCore({ tokens, provider: 'gmgn', now: () => t });
    for (let i = 0; i <= 16; i++) {
      tokens.set(MINT, { '1h': 60 }, 100 + i);
      await core.refreshTokens([MINT]);
      t += M;
    }
    const stats = core.snapshot({ tf: '15m', tokens: [MINT], assets: [], mode: 'visible' }).tokens[MINT]!.stats!;
    expect(stats.priceChange['15m']).toBeNull(); // the provider's own (here absent) figure, not a sampled one
    expect(stats.changeWindows ?? null).toBeNull();
  });
});

describe('API: 15M / 30M serve the sampled change with its two times; token volume stays null', () => {
  const A = addr('sc-api-a');
  const B = addr('sc-api-b');

  async function seed(now: number) {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(A, 'AAA'), rwaAsset(B, 'BBB')])] });
    await syncRwaSources(ctx);
    const tokens = new FakeTokenProvider();
    const core = liveCore({ tokens, now: () => now });
    // Samples 15 and 30 minutes ago (as the schedule would have recorded them), then the current prices.
    for (const [mint, p15, p30] of [[A, 100, 80], [B, 50, 50]] as const) {
      core.samples.add(mint, now - 30 * M, p30);
      core.samples.add(mint, now - 15 * M, p15);
    }
    tokens.set(A, { '1h': 60, '24h': 900 }, 110, { '1h': 2.5 });
    tokens.set(B, { '1h': 600, '24h': 9_000 }, 49, { '1h': -1 });
    return testApp(core, { LIVE_DEX_SCOPE: 'tracked' });
  }

  it('15M: the change and its window; volume null; 1H: Jupiter’s own change, no sampled window', async () => {
    const now = Date.now();
    const api = await seed(now);
    const m15 = (await api<AssetListResponse>('/api/assets?timeframe=15m&markets=all')).items;
    const a = m15.find((x) => x.mint === A)!;
    expect(a.priceChange).toBeCloseTo(10, 10);
    expect(a.volume).toBeNull();
    expect(a.headlineChangeWindow).toEqual({ start: now - 15 * M, end: now });
    const m30 = (await api<AssetListResponse>('/api/assets?timeframe=30m&markets=all')).items.find((x) => x.mint === A)!;
    expect(m30.priceChange).toBeCloseTo(37.5, 10);
    const h1 = (await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((x) => x.mint === A)!;
    expect(h1).toMatchObject({ priceChange: 2.5, volume: 60, headlineChangeWindow: null });
  });

  it('sorting by 15M change orders by the sampled change (both directions)', async () => {
    const api = await seed(Date.now());
    const desc = (await api<AssetListResponse>('/api/assets?timeframe=15m&markets=all&sort=change&direction=desc')).items.map((x) => x.mint);
    expect(desc.indexOf(A)).toBeLessThan(desc.indexOf(B));
    const asc = (await api<AssetListResponse>('/api/assets?timeframe=15m&markets=all&sort=change&direction=asc')).items.map((x) => x.mint);
    expect(asc.indexOf(B)).toBeLessThan(asc.indexOf(A));
  });
});

describe('card at 15M / 30M: the sampled change with its two times; token volume — with a tap-friendly reason', () => {
  const base = (over: Partial<AssetListItem>): AssetListItem =>
    ({
      mint: addr('sc-card'), symbol: 'TTWO', name: 'Take-Two', issuer: 'Backpack', issuerId: 'backpack', assetType: 'stock', underlyingSymbol: 'TTWO', underlyingName: 'Take-Two Interactive',
      status: 'verified', logoUrl: null, headlineAt: Date.now() - 5_000, headlineStatus: 'live', headlineFreshUntil: Date.now() + 60_000, headlineWindow: null, priceUsd: 210.5, priceChange: null,
      volume: null, volumeIssue: null, poolCount: 0, dexes: [], split: null, sparkline: [], transferFee: null, bestLpSol: null, bestLpUsdc: null, volTvl: null,
      meteora: { usdc: null, sol: null, otherCount: 0 }, venues: [], lpVenues: [], links: [], isNew: false, hasNewPool: false,
      underlying: { symbol: 'TTWO', name: 'Take-Two', type: 'equity', market: 'US', marketLabel: 'US', currency: 'USD', session: 'closed', sessionLabel: 'US · CLOSED', sessionDate: null, reference: null, divergence: null, unavailable: null, provenance: 'test' },
      ...over,
    }) as AssetListItem;
  const render = (tf: '15m' | '30m', a: AssetListItem) =>
    renderToStaticMarkup(createElement(TokenMarketProvider, { value: JUP }, createElement(DexesProvider, { value: ['meteora'] }, createElement(AssetCard, { a, timeframe: tf, lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] }))));
  const esc = (s: string) => s.replace(/'/g, '&#x27;');

  it('shows the value, colour and the sampled explanation with both times', () => {
    const w = { start: Date.UTC(2026, 10, 23, 15, 21, 4), end: Date.UTC(2026, 10, 23, 15, 36, 12) };
    const html = render('15m', base({ priceChange: 1.234, headlineChangeWindow: w }));
    expect(html).toContain('+1.23%');
    expect(html).toMatch(/class="num up/);
    expect(html).toContain(esc(sampledChangeText('15m', JUP, w)));
    expect(sampledChangeText('15m', JUP, w)).toContain("Jupiter's price at 15:36:12 UTC against its price at 15:21:04 UTC, 15m 8s earlier");
  });

  it('without enough history: — with the reason (never 0, never interpolated)', () => {
    const html = render('30m', base({ priceChange: null, headlineChangeWindow: null }));
    expect(html).toContain(`<dd class="num na" title="${esc(sampledChangePending('30m', JUP))}">—</dd>`); // muted, like any missing figure
    expect(sampledChangePending('30m', JUP)).toContain('needs one from 30 minutes ago, within 90 seconds');
  });

  it('token volume stays — and its label carries the explanation as a tap-friendly tooltip', () => {
    const html = render('15m', base({ priceChange: 0.5, headlineChangeWindow: { start: 1, end: 2 } }));
    expect(html).toContain('aria-label="Why there is no 15M token volume"');
    expect(html).toContain(esc(tokenVolumeUnavailable('15m', JUP)));
    expect(tokenVolumeUnavailable('15m', JUP)).toContain('from overlapping Jupiter windows or from Meteora pool volume');
    expect(html).toMatch(/<dd class="num strong na" title="[^"]*">—<\/dd>/);
  });
});
