/**
 * 15M and 30M: Meteora windows from complete 5-minute history buckets (5M = 1, 15M = 3, 30M = 6), the same construction
 * as 5M; token-market volume unavailable (the source has no such window) and never borrowed from another window — in
 * values, totals or sorting; the token price change computed by Solume from its own price samples (sampled-change.test.ts).
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SortMenu, resolveSort, sortOptions } from '../src/frontend/components/SortMenu';
import { DexesProvider } from '../src/frontend/lib/dexes';
import { tokenVolumeUnavailable } from '../src/frontend/lib/timeframes';
import { TokenMarketProvider, tokenMarketView } from '../src/frontend/lib/dexes';

/** These suites describe Jupiter as the token-market provider (5M / 1H / 6H / 24H only). */
const JUP = tokenMarketView('jupiter');
import { effectiveSort } from '../src/frontend/pages/MarketsPage';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { BUCKET_WINDOWS, TIMEFRAMES, TOKEN_MARKET_TIMEFRAMES, hasTokenChange, hasTokenMarket, isSampledChange } from '../src/shared/domain';
import { sparklinesFor } from '../src/worker/api/read-model';
import { allSparklines } from '../src/worker/services/price-series';
import { normalizeJupiterStats } from '../src/worker/providers/market/jupiter-tokens';
import { applyMeteoraWindows, historyRange, normalizeMeteoraPool, windowsFromHistory, type HistoryBucket } from '../src/worker/providers/pools/meteora-pools';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import jupiter from './fixtures/jupiter-search.json';
import { addr } from './helpers';

const NOW = 1_793_000_123_000; // mid-bucket
const E = historyRange(NOW).boundary; // start of the in-progress bucket (seconds)
/** 72 complete buckets with distinct volumes (bucket k before E has volume k, fees k / 100) plus an in-progress one. */
const buckets: HistoryBucket[] = [
  ...Array.from({ length: 72 }, (_, i) => ({ timestamp: E - (72 - i) * 300, volume: 72 - i, fees: (72 - i) / 100 })),
  { timestamp: E, volume: 1_000, fees: 10 },
];
const sumLast = (n: number) => Array.from({ length: n }, (_, i) => i + 1).reduce((s, k) => s + k, 0);

describe('15M / 30M Meteora windows: the last 3 / 6 COMPLETE 5-minute buckets', () => {
  it('5M = 1, 15M = 3, 30M = 6 complete buckets ending at the last boundary; the in-progress bucket is never in them; 6H unchanged', () => {
    expect(BUCKET_WINDOWS).toEqual({ '5m': 1, '15m': 3, '30m': 6 });
    const w = windowsFromHistory(buckets, NOW);
    expect(w.m5).toEqual({ volume: 1, fees: 0.01, start: E - 300, end: E });
    expect(w.m15).toEqual({ volume: sumLast(3), fees: expect.closeTo(sumLast(3) / 100, 9), start: E - 900, end: E });
    expect(w.m30).toEqual({ volume: sumLast(6), fees: expect.closeTo(sumLast(6) / 100, 9), start: E - 1_800, end: E });
    // 6H as before: the 72 complete buckets plus the in-progress one, current to the fetch.
    expect(w.h6).toEqual({ volume: sumLast(72) + 1_000, fees: expect.closeTo(sumLast(72) / 100 + 10, 9), start: E - 72 * 300, end: Math.floor(NOW / 1000), buckets: 72 });
  });

  it('a lagging history (newest complete bucket absent) gives no window at all; a gap in a dense series counts as 0; missing fees stay unknown', () => {
    const lagging = buckets.filter((b) => b.timestamp !== E - 300);
    expect(windowsFromHistory(lagging, NOW)).toEqual({ m5: null, m15: null, m30: null, h6: null });
    const gap = buckets.filter((b) => b.timestamp !== E - 600);
    expect(windowsFromHistory(gap, NOW).m15!.volume).toBe(1 + 3);
    const noFees = buckets.map((b) => (b.timestamp === E - 1_500 ? { ...b, fees: null } : b));
    const w = windowsFromHistory(noFees, NOW);
    expect(w.m15!.fees).not.toBeNull(); // bucket 5 is outside 15M
    expect(w.m30!.fees).toBeNull(); // …but inside 30M: unknown, not under-counted
  });

  it("normalised pool: 15M / 30M volume, LP fees and bounds from the buckets — Meteora's rolling 30m listing value is not used", () => {
    const listing30m = (meteoraPool as { volume: Record<string, number> }).volume['30m'];
    expect(listing30m).toBeGreaterThan(0);
    const p = normalizeMeteoraPool(meteoraPool as never, NOW, windowsFromHistory(buckets, NOW));
    expect(p.market!.volume['15m']).toBe(sumLast(3));
    expect(p.market!.volume['30m']).toBe(sumLast(6));
    expect(p.market!.volume['30m']).not.toBe(listing30m);
    expect(p.market!.fees!['15m']).toEqual({ usd: expect.closeTo(sumLast(3) / 100, 9), estimated: false });
    expect(p.market!.fees!['30m']).toEqual({ usd: expect.closeTo(sumLast(6) / 100, 9), estimated: false });
    expect(p.market!.windows!['15m']).toEqual({ start: E - 900, end: E, buckets: 3, partial: false });
    expect(p.market!.windows!['30m']).toEqual({ start: E - 1_800, end: E, buckets: 6, partial: false });
    // Without history: unknown (never the listing's 30m, never derived from 1H).
    const bare = normalizeMeteoraPool(meteoraPool as never, NOW);
    expect([bare.market!.volume['15m'], bare.market!.volume['30m']]).toEqual([null, null]);
    // Applied after normalisation (the live path), the same values.
    applyMeteoraWindows(bare, windowsFromHistory(buckets, NOW));
    expect([bare.market!.volume['15m'], bare.market!.volume['30m']]).toEqual([sumLast(3), sumLast(6)]);
    // A pool idle over 1H is idle over 15M / 30M: exactly 0, no history call needed.
    const idle = normalizeMeteoraPool({ ...(meteoraPool as object), volume: { ...(meteoraPool as { volume: object }).volume, '1h': 0 } } as never, NOW);
    expect([idle.market!.volume['15m'], idle.market!.volume['30m']]).toEqual([0, 0]);
  });
});

describe('price trend at 15M / 30M: the stored price samples of the window', () => {
  it('drawn from the same stored series as every timeframe when a page is served (no per-timeframe copy is stored)', async () => {
    const now = 1_793_000_000_000;
    const series = Array.from({ length: 80 }, (_, i) => [now - (79 - i) * 60_000, 100 + i] as [number, number]); // 1 / min
    const lines = allSparklines(series, now);
    expect(lines['15m'].every((p) => p[0] >= now - 15 * 60_000)).toBe(true);
    expect(lines['15m']).toHaveLength(16);
    expect(lines['30m']).toHaveLength(31);
    const mint = addr('trend-15-30');
    await env.DB.prepare(`INSERT INTO price_series (mint, updated_at, points_json, source) VALUES (?1, ?2, ?3, 'market:jupiter')`).bind(mint, now, JSON.stringify(series)).run();
    try {
      // The series windowed to the request time, at every timeframe (the same construction the stored copy used).
      for (const tf of ['5m', '15m', '30m', '1h'] as const) expect((await sparklinesFor(env.DB, [mint], tf, now)).get(mint)).toEqual(lines[tf]);
      // No series (the asset never traded): no line.
      expect((await sparklinesFor(env.DB, [addr('no-series')], '15m', now)).size).toBe(0);
    } finally {
      await env.DB.prepare(`DELETE FROM price_series WHERE mint = ?1`).bind(mint).run();
    }
  });
});

describe('token-market volume at 15M / 30M: unavailable, never estimated (the price change there is sampled by Solume)', () => {
  it('Jupiter has 5M / 1H / 6H / 24H windows only: its 15M and 30M are null; the four existing windows are unchanged', () => {
    expect(TOKEN_MARKET_TIMEFRAMES).toEqual(['5m', '1h', '6h', '24h']);
    expect(TIMEFRAMES.filter((tf) => !hasTokenMarket(tf, 'jupiter'))).toEqual(['15m', '30m']);
    expect(TIMEFRAMES.filter((tf) => !hasTokenMarket(tf, 'gmgn'))).toEqual([]);
    // A price change exists at every timeframe: Jupiter's own windows, and 15M / 30M computed from Solume's samples.
    expect(TIMEFRAMES.filter((tf) => !hasTokenChange(tf, 'jupiter'))).toEqual([]);
    expect(TIMEFRAMES.filter((tf) => isSampledChange(tf, 'jupiter'))).toEqual(['15m', '30m']);
    expect(TIMEFRAMES.filter((tf) => isSampledChange(tf, 'gmgn'))).toEqual([]);
    const raw = (jupiter as unknown[])[0] as Record<string, { buyVolume?: number; sellVolume?: number; priceChange?: number }>;
    const s = normalizeJupiterStats(raw, Date.parse(String((raw as { updatedAt?: string }).updatedAt ?? '2026-01-01T00:00:00Z')) || NOW)!;
    for (const tf of ['15m', '30m'] as const) {
      expect(s.volume[tf]).toBeNull();
      expect(s.priceChange[tf]).toBeNull();
    }
    for (const [tf, key] of [['5m', 'stats5m'], ['1h', 'stats1h'], ['6h', 'stats6h'], ['24h', 'stats24h']] as const) {
      const w = raw[key];
      if (s.volume[tf] !== null) expect(s.volume[tf]).toBeCloseTo((w?.buyVolume ?? 0) + (w?.sellVolume ?? 0), 6);
      expect(s.priceChange[tf]).toBe(w?.priceChange ?? null);
    }
  });

  it('the summary tile shows — for 15M / 30M token volume, with the reason; 1H unchanged', () => {
    const stats = (timeframe: '15m' | '30m' | '1h', totalVolume: number | null) =>
      renderToStaticMarkup(createElement(TokenMarketProvider, { value: JUP }, createElement(DexesProvider, { value: ['meteora'] }, createElement(SummaryCards, { stats: { total: 3, totalVolume, liveCount: 3 }, timeframe, narrowed: null, includeAll: false, minFees: 0, markets: null, now: 0 }))));
    for (const tf of ['15m', '30m'] as const) {
      const html = stats(tf, null);
      expect(html).toContain('<span class="summary-value">—</span><span class="summary-sub">not available at this window</span>');
      expect(html).toContain(tokenVolumeUnavailable(tf, JUP).replace(/'/g, '&#x27;'));
      expect(html).toContain(`${tf.toUpperCase()} token volume`);
    }
    expect(stats('1h', 1_234_567)).toContain('<span class="summary-value">$1.23m</span>');
  });
});

describe('sorting at 15M / 30M: an unavailable token sort is never ranked from another window', () => {
  it('token volume is listed but unavailable at 15M / 30M (with the reason); token change is available at every timeframe', () => {
    for (const tf of TIMEFRAMES) {
      const opts = sortOptions(tf, ['meteora'], ['SOL', 'USDC'], JUP);
      const volume = opts.find((x) => x.key === 'volume')!;
      if (hasTokenMarket(tf, 'jupiter')) expect(volume.unavailable).toBeUndefined();
      else expect(volume.unavailable).toBe(tokenVolumeUnavailable(tf, JUP));
      expect(opts.find((x) => x.key === 'change')!.unavailable).toBeUndefined();
      // Pool metrics are available at every timeframe.
      for (const o of opts.filter((x) => x.group !== 'Asset')) expect(o.unavailable).toBeUndefined();
    }
  });

  it('the requested token sort is replaced, explicitly, by the same timeframe’s pool volume — never by 5M / 1H token volume', () => {
    for (const tf of ['15m', '30m'] as const) {
      expect(effectiveSort('volume', tf, ['meteora'], ['SOL', 'USDC'], JUP)).toBe('pool_volume:usdc');
      expect(effectiveSort('volume', tf, ['meteora'], ['SOL'], JUP)).toBe('pool_volume:sol');
      // The token change is Solume's sampled figure at 15M / 30M: it sorts as itself.
      expect(effectiveSort('change', tf, ['meteora'], ['SOL', 'USDC'], JUP)).toBe('change');
      // A pool sort is kept as it is.
      expect(effectiveSort('lp_fees:usdc', tf, ['meteora'], ['SOL', 'USDC'], JUP)).toBe('lp_fees:usdc');
    }
    // Existing timeframes: unchanged.
    for (const tf of ['5m', '1h', '6h', '24h'] as const) {
      expect(effectiveSort('volume', tf, ['meteora'], ['SOL', 'USDC'], JUP)).toBe('volume');
      expect(effectiveSort('change', tf, ['meteora'], ['SOL', 'USDC'], JUP)).toBe('change');
    }
    expect(resolveSort('volume', sortOptions('15m', ['meteora'], ['USDC'], JUP))!.unavailable).toBeDefined();
  });

  it('the sort menu marks them n/a and says what ranks instead', () => {
    const html = renderToStaticMarkup(
      createElement(TokenMarketProvider, { value: JUP }, createElement(SortMenu, { timeframe: '15m', dexes: ['meteora'], quotes: ['SOL', 'USDC'], sort: 'pool_volume:usdc', requested: 'volume', direction: 'desc', onChange: () => undefined, initialOpen: true })),
    );
    expect(html).toContain('15M USDC Pool volume'); // the trigger names the sort actually applied
    expect(html.match(/n\/a at 15M/g)).toHaveLength(1); // token volume only; the token change is available
    expect(html.match(/aria-disabled="true"/g)).toHaveLength(1);
    expect(html).toContain('15M token volume is not available at 15M (the token-market source has no such window), so the list is sorted by 15M USDC Pool volume.');
    // 1H: nothing unavailable, no note.
    const h1 = renderToStaticMarkup(createElement(SortMenu, { timeframe: '1h', dexes: ['meteora'], quotes: ['SOL', 'USDC'], sort: 'volume', requested: 'volume', direction: 'desc', onChange: () => undefined, initialOpen: true }));
    expect(h1).not.toContain('n/a at');
    expect(h1).not.toContain('aria-disabled');
  });
});
