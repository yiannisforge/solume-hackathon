/**
 * Token and market data accuracy (Phase 2 of the 24 Nov 2026 audit, items 8–11): a Jupiter price change whose window
 * has ended is withheld; the price trend is drawn from the same samples as the headline, at their real times, never
 * extended; stale token values sort after current ones; the token-volume total sums only figures that exist.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse } from '../src/shared/api-types';
import { Sparkline } from '../src/frontend/components/Sparkline';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { normalizeJupiterStats, staleChanges } from '../src/worker/providers/market/jupiter-tokens';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { FakeTokenProvider, addr, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);

const A = addr('ta-a');
const B = addr('ta-b');
const C = addr('ta-c');
const iso = (ms: number) => new Date(ms).toISOString();

async function seed(tokens: FakeTokenProvider, now: () => number) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(A, 'AAA'), rwaAsset(B, 'BBB'), rwaAsset(C, 'CCC')])] });
  await syncRwaSources(ctx);
  const core = liveCore({ tokens, now });
  return { core, api: testApp(core, { LIVE_DEX_SCOPE: 'tracked' }) };
}

describe('Jupiter price change: withheld once its window has ended (item 8)', () => {
  const win = (change: number) => ({ buyVolume: 10, sellVolume: 10, priceChange: change });
  it('an update older than the window: that window’s change is withheld, longer windows that still reach it are kept', () => {
    const now = Date.parse('2026-11-24T18:00:00Z');
    const s = normalizeJupiterStats({ id: A, usdPrice: 10, updatedAt: iso(now - 20 * 60_000), stats5m: win(1.5), stats1h: win(2.5), stats6h: win(3.5), stats24h: win(4.5) }, now)!;
    expect(s.priceChange).toMatchObject({ '5m': null, '1h': 2.5, '6h': 3.5, '24h': 4.5 });
    expect(s.changeStale).toEqual(['5m']);
    expect(staleChanges({ '5m': 1, '15m': null, '30m': null, '1h': 1, '6h': 1, '24h': 1 }, now - 2 * 3_600_000, now)).toEqual(['5m', '1h']);
    // A fresh update keeps every window.
    expect(normalizeJupiterStats({ id: A, usdPrice: 10, updatedAt: iso(now - 30_000), stats5m: win(1.5) }, now)!.changeStale).toBeUndefined();
  });

  it('the card shows — for that window with the reason, never the earlier interval’s change as the current one', async () => {
    let t = Date.now();
    const tokens = new FakeTokenProvider();
    tokens.set(A, { '5m': 0, '1h': 10 }, 10, { '1h': 2.5 });
    tokens.stats.set(A, { ...tokens.stats.get(A)!, changeStale: ['5m'] });
    const { api } = await seed(tokens, () => t);
    const a = (await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all')).items.find((x) => x.mint === A)!;
    expect(a).toMatchObject({ priceChange: null, changeIssue: 'source_stale' });
    const hour = (await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((x) => x.mint === A)!;
    expect(hour).toMatchObject({ priceChange: 2.5, changeIssue: null });
    t += 1;
  });
});

describe('price trend: the samples behind the headline price, at their real times (item 9)', () => {
  it('the trend is the live samples (each at its fetch time), ending at the headline price — never a point added at "now"', async () => {
    let t = Date.now();
    const tokens = new FakeTokenProvider();
    const { core, api } = await seed(tokens, () => t);
    const t0 = t;
    for (const price of [10, 10.5, 11]) {
      tokens.set(A, { '5m': 1, '1h': 1 }, price);
      await core.refreshTokens([A]);
      t += 60_000;
    }
    t += 90_000; // the next fetch has not happened yet: the series ends at the last sample, 2.5 minutes before "now"
    core.autoRefresh = false;
    const r = core.snapshot({ tf: '1h', tokens: [A], assets: [], mode: 'visible', ranges: true });
    expect(r.trends![A]).toEqual([
      [t0, 10],
      [t0 + 60_000, 10.5],
      [t0 + 120_000, 11],
    ]);
    expect(r.tokens[A]!.at).toBe(t0 + 120_000); // the last point IS the headline snapshot
    const item = (await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((x) => x.mint === A)!;
    expect(item.sparkline).toEqual(r.trends![A]);
    expect(item.sparklineWindow).toEqual({ start: t - 3_600_000, end: t });
    expect(item.sparkline.at(-1)![0]).toBeLessThan(item.sparklineWindow!.end);
  });

  it('drawn on its time window: a series that stops early leaves the gap visible (not stretched to the right edge)', () => {
    const start = 1_000_000;
    const end = start + 3_600_000;
    const points: [number, number][] = [
      [start + 600_000, 10],
      [start + 1_200_000, 11],
      [start + 1_800_000, 10.5], // half-way: the last sample
    ];
    const html = renderToStaticMarkup(createElement(Sparkline, { points, width: 104, height: 28, window: { start, end } }));
    const xs = [...html.matchAll(/[ML](\d+\.\d),/g)].map((m) => Number(m[1]));
    expect(xs.at(-1)!).toBeCloseTo(2 + 0.5 * 100, 0); // at 50 % of the width, not at 100 %
    const stretched = renderToStaticMarkup(createElement(Sparkline, { points, width: 104, height: 28 }));
    expect([...stretched.matchAll(/[ML](\d+\.\d),/g)].map((m) => Number(m[1])).at(-1)!).toBeCloseTo(102, 0); // the old way
  });

  it('a token with no live samples (e.g. just after a restart) falls back to its stored series', async () => {
    const t = Date.now();
    const tokens = new FakeTokenProvider();
    const { core, api } = await seed(tokens, () => t);
    core.autoRefresh = false;
    await env.DB.prepare('INSERT INTO price_series (mint, points_json, updated_at) VALUES (?, ?, ?)').bind(B, JSON.stringify([[t - 1_200_000, 5], [t - 600_000, 6]]), t).run();
    const item = (await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((x) => x.mint === B)!;
    expect(item.sparkline).toEqual([
      [t - 1_200_000, 5],
      [t - 600_000, 6],
    ]);
  });
});

describe('sorting: a stale token value never outranks a current one (item 10)', () => {
  it('current values first (by value), then stale ones (by value), then none', async () => {
    let t = Date.now();
    const tokens = new FakeTokenProvider();
    const { core, api } = await seed(tokens, () => t);
    tokens.set(A, { '5m': 100, '1h': 100 });
    tokens.set(B, { '5m': 5_000, '1h': 5_000 });
    await core.refreshTokens([A, B]);
    t += 10 * 60_000; // both snapshots are now overdue…
    tokens.set(A, { '5m': 100, '1h': 100 });
    await core.refreshTokens([A]); // …A is refreshed, B stays stale (its provider answer did not come back)
    core.autoRefresh = false;
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h&sort=volume&direction=desc&markets=all');
    const order = list.items.map((x) => x.mint);
    expect(list.items.find((x) => x.mint === A)!.headlineStatus).toBe('live');
    expect(list.items.find((x) => x.mint === B)!.headlineStatus).toBe('stale');
    expect(order.indexOf(A)).toBeLessThan(order.indexOf(B)); // $100 current before $5,000 stale
    expect(order.indexOf(B)).toBeLessThan(order.indexOf(C)); // stale before none
    const asc = (await api<AssetListResponse>('/api/assets?timeframe=1h&sort=volume&direction=asc&markets=all')).items.map((x) => x.mint);
    expect(asc.indexOf(A)).toBeLessThan(asc.indexOf(B)); // the tiers hold in both directions
  });

  it('a stored change older than its window never orders an asset that is not live', async () => {
    const t = Date.now();
    const tokens = new FakeTokenProvider(); // knows none of them: only stored rows
    const { core, api } = await seed(tokens, () => t);
    core.autoRefresh = false;
    const row = (mint: string, at: number, chg: number) =>
      env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, provider_updated_at, source, price_usd, liquidity_usd, change_5m, next_refresh_at) VALUES (?, ?, ?, 'market:jupiter', 1, 1, ?, ?)`).bind(mint, at, at, chg, t + 3_600_000).run();
    await row(A, t - 20 * 60_000, 50); // +50 % over a 5M window that ended 15 minutes ago
    await row(B, t - 30_000, 2);
    const order = (await api<AssetListResponse>('/api/assets?timeframe=5m&sort=change&direction=desc&markets=all')).items.map((x) => x.mint);
    expect(order.indexOf(B)).toBeLessThan(order.indexOf(A));
  });
});

describe('token-volume total: only figures that exist (item 11)', () => {
  it('a withheld or unavailable volume is left out and counted separately — never added as $0', async () => {
    const t = Date.now();
    const tokens = new FakeTokenProvider();
    const { api } = await seed(tokens, () => t);
    tokens.set(A, { '5m': 1_000, '1h': 1 });
    tokens.set(B, { '1h': 1 });
    tokens.stats.set(B, { ...tokens.stats.get(B)!, volume: { ...tokens.stats.get(B)!.volume, '5m': null }, volumeStale: ['5m'] });
    const list = await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all');
    expect(list.liveCount).toBe(2); // A and B are live; C has no snapshot at all
    expect(list.volumeCount).toBe(1); // only A has a 5M figure
    expect(list.totalVolume).toBe(1_000);
    const html = renderToStaticMarkup(createElement(SummaryCards, { stats: { total: list.total, totalVolume: list.totalVolume, volumeCount: list.volumeCount!, liveCount: list.liveCount }, timeframe: '5m', narrowed: null, includeAll: true, minFees: 0, markets: null, now: t }));
    expect(html).toContain('over 1 assets with a current figure');
    expect(html).toContain('1 live asset has no figure for this window (withheld or unavailable): left out, not counted as $0');
  });

  it('no asset with a figure: the total is unknown (—), never $0', async () => {
    const t = Date.now();
    const tokens = new FakeTokenProvider();
    const { api } = await seed(tokens, () => t);
    tokens.set(A, { '1h': 1 });
    tokens.stats.set(A, { ...tokens.stats.get(A)!, volume: { ...tokens.stats.get(A)!.volume, '5m': null }, volumeStale: ['5m'] });
    const list = await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all');
    expect(list.liveCount).toBe(1);
    expect(list.volumeCount).toBe(0);
    expect(list.totalVolume).toBeNull();
  });
});
