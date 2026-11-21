/**
 * Headline TOKEN VOLUME integrity (Jupiter Tokens V2): exact-mint attribution (never by position or symbol), each
 * timeframe from its own window only (buy + sell volume; no fallback to another window), freshness at the source and in
 * Solume's caches, nested-window sanity (5M ≤ 1H ≤ 6H ≤ 24H), and no confusion with Solume's tracked DEX volume.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse } from '../src/shared/api-types';
import { createHttpClient } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import type { RequestGate } from '../src/worker/lib/rate-budget';
import { NESTED_VOLUME_TOLERANCE, createJupiterMarketProvider, inconsistentWindows, normalizeJupiterStats, staleWindows } from '../src/worker/providers/market/jupiter-tokens';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { FakeTokenProvider, addr, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);

const PST = '59obFNBzyTBGowrkif5uK7ojS58vsuWz3ZCvg6tfZAGw';
const OTHER = addr('tv-other');
const THIRD = addr('tv-third');
const NOW = Date.parse('2026-11-01T21:32:15Z');
const iso = (ms: number) => new Date(ms).toISOString();
const win = (buy: number, sell: number, extra: Record<string, unknown> = {}) => ({ buyVolume: buy, sellVolume: sell, priceChange: 0.01, ...extra });

/** PST's actual Jupiter object at 21:32 UTC (abridged): a $150k buy at 21:17:41 sits in 1H; 5M has no trades. */
const pstRaw = (over: Record<string, unknown> = {}) => ({
  id: PST,
  symbol: 'PST',
  usdPrice: 1.1432791660113601,
  liquidity: 3820650.1042754077,
  updatedAt: '2026-11-01T21:32:05.380244172Z',
  priceBlockId: 464240252,
  stats5m: { liquidityChange: 0.00010854255892577797 },
  stats1h: win(150201.2697631897, 102247.37687113347, { volumeChange: 693.5635017941029, numBuys: 3, numSells: 6 }),
  stats6h: win(1512784.4625018947, 105175.82113890893, { volumeChange: 50173.552327413476 }),
  stats24h: win(1648904.0750131162, 112600.6247671782, { volumeChange: -68.3752642885149 }),
  ...over,
});

function provider(body: unknown) {
  const http = createHttpClient(silentLogger, async () => Response.json(body), async () => undefined);
  return createJupiterMarketProvider({ http, gate: { acquire: async () => undefined } as unknown as RequestGate, apiKey: null, now: () => NOW });
}

describe('Jupiter batch attribution', () => {
  it('attributes each result by the exact mint Jupiter returns, whatever the response order; unrequested and missing mints never borrow data', async () => {
    const other = { id: OTHER, symbol: 'OTH', usdPrice: 2, updatedAt: iso(NOW - 10_000), stats5m: win(1, 2), stats1h: win(10, 20), stats6h: win(100, 200), stats24h: win(1000, 2000) };
    const stranger = { ...other, id: addr('tv-unrequested'), stats5m: win(9_999_999, 0) };
    // Shuffled relative to the request [PST, OTHER, THIRD]; THIRD is not returned; an unrequested token is.
    const rows = await provider([stranger, other, pstRaw()]).getTokenStats([PST, OTHER, THIRD]);
    const byMint = new Map(rows.map((r) => [r.mint, r]));
    expect([...byMint.keys()].sort()).toEqual([OTHER, PST].sort());
    expect(byMint.get(PST)!.volume).toEqual({ '5m': 0, '15m': null, '30m': null, '1h': 150201.2697631897 + 102247.37687113347, '6h': 1512784.4625018947 + 105175.82113890893, '24h': 1648904.0750131162 + 112600.6247671782 });
    expect(byMint.get(OTHER)!.volume).toEqual({ '5m': 3, '15m': null, '30m': null, '1h': 30, '6h': 300, '24h': 3000 });
    // Through the live core: THIRD gets no stats (—), never a neighbour's.
    const tokens = new FakeTokenProvider();
    for (const r of rows) tokens.stats.set(r.mint, r);
    const core = liveCore({ tokens });
    await core.refreshTokens([THIRD, OTHER, PST]);
    const snap = core.snapshot({ tf: '5m', tokens: [PST, OTHER, THIRD], assets: [], mode: 'visible' });
    expect(snap.tokens[PST]!.stats!.mint).toBe(PST);
    expect(snap.tokens[OTHER]!.stats!.mint).toBe(OTHER);
    expect(snap.tokens[THIRD]!.stats).toBeNull();
  });

  it('never attributes by symbol: two tokens sharing a symbol keep their own figures', async () => {
    const twin = { ...pstRaw(), id: OTHER, stats1h: win(1, 1), stats6h: win(2, 2), stats24h: win(3, 3) };
    const rows = await provider([twin, pstRaw()]).getTokenStats([PST, OTHER]);
    const byMint = new Map(rows.map((r) => [r.mint, r]));
    expect(byMint.get(OTHER)!.volume['1h']).toBe(2);
    expect(byMint.get(PST)!.volume['1h']).toBeCloseTo(252448.6466, 3);
  });
});

describe('Jupiter window mapping and volume definition', () => {
  it('5M reads only stats5m, 1H only stats1h, 6H only stats6h, 24H only stats24h — buy + sell volume, never volumeChange or liquidity', () => {
    const s = normalizeJupiterStats({ id: PST, updatedAt: iso(NOW), liquidity: 9e9, stats5m: win(1, 2, { volumeChange: 5e6 }), stats1h: win(10, 20, { volumeChange: 5e6 }), stats6h: win(100, 200), stats24h: win(1000, 2000) }, NOW)!;
    expect(s.volume).toEqual({ '5m': 3, '15m': null, '30m': null, '1h': 30, '6h': 300, '24h': 3000 });
  });

  it('no longer-window fallback: a 5M window without trades is 0 (Jupiter omits buy / sell volume), never the 1H figure', () => {
    const s = normalizeJupiterStats(pstRaw(), NOW)!;
    expect(s.volume['5m']).toBe(0);
    // An absent 5M window too (Jupiter's convention for no trades in it).
    const absent = normalizeJupiterStats(pstRaw({ stats5m: undefined }), NOW)!;
    expect(absent.volume['5m']).toBe(0);
    expect(absent.volume['1h']).toBeCloseTo(252448.6466, 3);
  });

  it('a token Jupiter does not return, or returns malformed, is unavailable (—), never a fabricated figure', async () => {
    expect(normalizeJupiterStats({ ...pstRaw(), stats5m: { buyVolume: 'lots' } }, NOW)).toBeNull();
    expect(await provider([]).getTokenStats([PST])).toEqual([]);
  });

  it("PST's real figures pass every check unchanged: a genuine $150k buy on an untracked venue is not rejected", () => {
    // At 21:17–21:22 its 5M window held the buy; 1H / 6H / 24H contain it: nested and consistent.
    const during = normalizeJupiterStats(pstRaw({ updatedAt: '2026-11-01T21:18:30Z', stats5m: win(150201.27, 0, { numBuys: 1 }), stats1h: win(150201.27, 102247.38) }), Date.parse('2026-11-01T21:19:00Z'))!;
    expect(during.volume['5m']).toBeCloseTo(150201.27, 2);
    expect(during.volumeInconsistent).toBeUndefined();
    expect(during.volumeStale).toBeUndefined();
  });
});

describe('Jupiter source sanity', () => {
  it('grossly inconsistent nested windows are withheld (both sides), never corrected; small asynchronous excess is tolerated', () => {
    expect(NESTED_VOLUME_TOLERANCE).toEqual({ ratio: 1.1, usd: 100 });
    // The reported pattern: 5M $150k, 1H $0, 6H / 24H $4k.
    const bad = normalizeJupiterStats({ id: PST, updatedAt: iso(NOW - 5_000), stats5m: win(150_000, 0), stats1h: win(0, 0), stats6h: win(2_000, 2_000), stats24h: win(2_000, 2_000) }, NOW)!;
    expect(bad.volume).toEqual({ '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null });
    expect(bad.volumeInconsistent).toEqual(['5m', '1h', '6h', '24h']);
    // Only the contradicting pair: 6H above 24H withholds those two, 5M / 1H stay.
    expect(inconsistentWindows({ '5m': 10, '15m': null, '30m': null, '1h': 50, '6h': 9_000, '24h': 4_000 })).toEqual(['6h', '24h']);
    // Asynchronous updates: 5M a little above 1H (within 10 % + $100) is not a contradiction.
    expect(inconsistentWindows({ '5m': 1_050, '15m': null, '30m': null, '1h': 1_000, '6h': 1_000, '24h': 1_000 })).toEqual([]);
    expect(inconsistentWindows({ '5m': 150, '15m': null, '30m': null, '1h': 60, '6h': 60, '24h': 60 })).toEqual([]);
  });

  it('a window whose figure comes from an update older than the window no longer describes it: withheld; an empty stale window stays 0', () => {
    const old = normalizeJupiterStats({ id: PST, updatedAt: iso(NOW - 6 * 60_000), stats5m: win(5_000, 0), stats1h: win(5_000, 1_000), stats6h: win(9_000, 1_000), stats24h: win(9_000, 1_000) }, NOW)!;
    expect(old.volume).toEqual({ '5m': null, '15m': null, '30m': null, '1h': 6_000, '6h': 10_000, '24h': 10_000 });
    expect(old.volumeStale).toEqual(['5m']);
    expect(staleWindows({ '5m': 0, '15m': null, '30m': null, '1h': 10, '6h': 10, '24h': 10 }, NOW - 2 * 3_600_000, NOW)).toEqual(['1h']);
    expect(staleWindows({ '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, NOW - 30 * 86_400_000, NOW)).toEqual([]);
    expect(staleWindows({ '5m': 9, '15m': null, '30m': null, '1h': 9, '6h': 9, '24h': 9 }, null, NOW)).toEqual([]);
  });

  it("the check compares Jupiter's own windows only: token volume far above (zero) tracked DEX volume is shown", async () => {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(PST, 'PST')])] });
    await syncRwaSources(ctx);
    const tokens = new FakeTokenProvider();
    tokens.set(PST, { '5m': 150_201, '1h': 252_449, '6h': 1_617_960, '24h': 1_761_505 }, 1.14);
    const api = testApp(liveCore({ tokens }), { LIVE_DEX_SCOPE: 'tracked' });
    const list = await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all');
    const pst = list.items.find((a) => a.mint === PST)!;
    expect(pst.volume).toBe(150_201);
    expect(pst.volumeIssue).toBeNull();
    expect(pst.poolCount).toBe(0); // no tracked pool at all
  });
});

describe('Token volume through the API: timeframes, caches and freshness', () => {
  async function seed(tokens: FakeTokenProvider, now?: () => number) {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(PST, 'PST'), rwaAsset(OTHER, 'OTH'), rwaAsset(THIRD, 'TRD')])] });
    await syncRwaSources(ctx);
    const core = liveCore({ tokens, ...(now ? { now } : {}) });
    return { core, api: testApp(core, { LIVE_DEX_SCOPE: 'tracked' }) };
  }

  it('each selected timeframe shows its own window end to end (UI timeframe → request → stats window → response)', async () => {
    const tokens = new FakeTokenProvider();
    tokens.set(PST, { '5m': 5, '1h': 60, '6h': 600, '24h': 2_400 });
    const { api } = await seed(tokens);
    for (const [tf, v] of [['5m', 5], ['1h', 60], ['6h', 600], ['24h', 2_400]] as const) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=${tf}&markets=all`);
      const item = list.items.find((a) => a.mint === PST)!;
      expect(item.volume).toBe(v);
      // The provider's own update time travels with the figure, apart from Solume's fetch time.
      expect(item.headlineSourceAt).toBe(tokens.stats.get(PST)!.providerUpdatedAt);
      expect(item.headlineAt).not.toBeNull();
    }
  });

  it('a withheld window shows — with the source reason; the API response carries no figure for it', async () => {
    const tokens = new FakeTokenProvider();
    tokens.set(PST, { '1h': 60, '6h': 600, '24h': 2_400 });
    const s = tokens.stats.get(PST)!;
    tokens.stats.set(PST, { ...s, volume: { ...s.volume, '5m': null }, volumeStale: ['5m'] });
    const { api } = await seed(tokens);
    const pst = (await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all')).items.find((a) => a.mint === PST)!;
    expect(pst).toMatchObject({ volume: null, volumeIssue: 'source_stale', headlineStatus: 'live' });
    const hour = (await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((a) => a.mint === PST)!;
    expect(hour).toMatchObject({ volume: 60, volumeIssue: null });
  });

  it('a cached token snapshot carries its fetch time and freshness: live within its scheduled refresh, then served as stale (never blanked)', async () => {
    let t = Date.now();
    const tokens = new FakeTokenProvider();
    tokens.set(PST, { '5m': 150_000, '1h': 250_000, '6h': 1e6, '24h': 1e6 });
    const { core } = await seed(tokens, () => t);
    await core.refreshTokens([PST]);
    const fetched = core.snapshot({ tf: '5m', tokens: [PST], assets: [], mode: 'visible' }).tokens[PST]!;
    expect(fetched).toMatchObject({ at: t, stats: { volume: { '5m': 150_000 } } });
    expect(fetched.freshUntil).toBe(t + 55_000 + 60_000); // Jupiter hot cadence + grace
    t += 10 * 60_000;
    const later = core.snapshot({ tf: '5m', tokens: [PST], assets: [], mode: 'visible' }).tokens[PST]!;
    expect(later.at).toBe(fetched.at); // the same snapshot, now past its freshness
    expect(later.freshUntil!).toBeLessThan(t);
  });

  it('a stored (cron) short-window volume older than its window never orders a non-live asset', async () => {
    const tokens = new FakeTokenProvider(); // knows none of them: nothing live, the stored figures are the only ones
    const { api } = await seed(tokens);
    const now = Date.now();
    const row = (mint: string, at: number, v5: number) =>
      env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, provider_updated_at, source, price_usd, liquidity_usd, volume_5m, volume_1h, volume_6h, volume_24h, next_refresh_at) VALUES (?, ?, ?, 'market:jupiter', 1, 1, ?, ?, ?, ?, ?)`)
        .bind(mint, at, at, v5, v5, v5, v5, now + 3_600_000)
        .run();
    await row(PST, now - 20 * 60_000, 150_000); // 20 minutes old: its 5M figure describes nothing now
    await row(OTHER, now - 30_000, 100);
    await row(THIRD, now - 30_000, 50);
    const order = (await api<AssetListResponse>('/api/assets?timeframe=5m&sort=volume&direction=desc&markets=all')).items.map((a) => a.mint);
    expect(order.indexOf(OTHER)).toBeLessThan(order.indexOf(THIRD));
    expect(order.indexOf(PST)).toBeGreaterThan(order.indexOf(THIRD)); // last, not first with $150k
    // The same 20-minute-old row still orders 1H (within its window).
    const hourOrder = (await api<AssetListResponse>('/api/assets?timeframe=1h&sort=volume&direction=desc&markets=all')).items.map((a) => a.mint);
    expect(hourOrder.indexOf(PST)).toBeLessThan(hourOrder.indexOf(OTHER));
    // Never displayed: the cards carry no volume without a live headline.
    for (const a of (await api<AssetListResponse>('/api/assets?timeframe=5m&markets=all')).items) expect(a.volume).toBeNull();
  });
});
