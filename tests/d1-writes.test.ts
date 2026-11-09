/**
 * D1 write reductions: identical rows are not rewritten, derived copies are not stored, and the summary self-heal only
 * touches summaries that were never computed. Values, timestamps, freshness and restart recovery stay as they were.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetDetailResponse, AssetListResponse } from '../src/shared/api-types';
import { IDLE_PERSIST_HEARTBEAT_MS, snapshotFingerprint } from '../src/worker/live/token-scheduler';
import { runMarketTick } from '../src/worker/jobs/market-tick';
import { JUPITER_MARKET_ID } from '../src/worker/providers/market/jupiter-tokens';
import type { TokenMarketStats } from '../src/worker/providers/market/types';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { allSparklines, appendPoint } from '../src/worker/services/price-series';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { loadTokenSnapshots, persistTokenSnapshots } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, addr, count, liveCore, market, pool, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

const T0 = 1_793_000_000_000;
const DUST = addr('dust-asset');
const LIVE = addr('live-asset');
const LEGACY = addr('legacy-asset');
const HOT = addr('hot-token');
const COLD = addr('cold-token');
const A = addr('sync-a');
const B = addr('sync-b');

const usdc = { mint: USDC, symbol: 'USDC' };
const summaryRow = (mint: string) =>
  env.DB.prepare(`SELECT computed_at, pool_count, dex_breakdown_json, sparkline_json FROM asset_market_summary WHERE mint = ?1`)
    .bind(mint)
    .first<{ computed_at: number; pool_count: number; dex_breakdown_json: string | null; sparkline_json: string | null }>();
const tokenRow = (mint: string) =>
  env.DB.prepare(`SELECT captured_at, price_usd, volume_1h FROM token_market_state WHERE mint = ?1`).bind(mint).first<{ captured_at: number; price_usd: number | null; volume_1h: number | null }>();
const seriesPoints = async (mint: string) => JSON.parse((await env.DB.prepare(`SELECT points_json FROM price_series WHERE mint = ?1`).bind(mint).first<{ points_json: string }>())!.points_json) as [number, number][];

describe('market tick: summary self-heal', () => {
  beforeEach(resetDb);

  it('computes a summary once per asset; a dust-only asset (pool_count 0) is not recomputed every minute; a legacy sparkline-only row is healed once', async () => {
    let t = T0;
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(DUST, 'DUST'), rwaAsset(LIVE, 'LIVE'), rwaAsset(LEGACY, 'LEG')])], now: () => t });
    await syncRwaSources(ctx);
    await ingestPools(
      ctx,
      [
        pool(addr('p-dust'), { mint: DUST, symbol: 'DUST' }, usdc, 'meteora', market({}, { liquidityUsd: 5 })), // eligible, but dust: no live market
        pool(addr('p-live'), { mint: LIVE, symbol: 'LIVE' }, usdc, 'meteora', market({ '1h': 100, '24h': 1_000 })),
        pool(addr('p-legacy'), { mint: LEGACY, symbol: 'LEG' }, usdc, 'meteora', market({ '24h': 500 })),
      ],
      { via: 'reconciliation' },
    );
    // A row the old token flush left behind: sparkline only, never computed (no DEX breakdown).
    await env.DB.prepare(`INSERT INTO asset_market_summary (mint, computed_at, sparkline_json) VALUES (?1, ?2, '{}')`).bind(LEGACY, T0 - 1).run();

    const first = await runMarketTick(ctx);
    expect(first['selfHeal']).toBe(3); // every eligible-pool asset without a computed summary, once
    expect(await summaryRow(DUST)).toMatchObject({ computed_at: T0, pool_count: 0 });
    expect((await summaryRow(DUST))!.dex_breakdown_json).not.toBeNull();
    expect(await summaryRow(LIVE)).toMatchObject({ computed_at: T0, pool_count: 1 });
    expect(await summaryRow(LEGACY)).toMatchObject({ computed_at: T0, pool_count: 1, sparkline_json: null });

    // The next minutes: nothing is missing, so nothing is recomputed (the dust-only summary stays as computed at T0).
    for (let i = 0; i < 3; i++) {
      t += 60_000;
      const res = await runMarketTick(ctx);
      expect(res['selfHeal']).toBe(0);
      expect(res['summaries']).toBeUndefined();
    }
    expect(await summaryRow(DUST)).toMatchObject({ computed_at: T0, pool_count: 0 });
    // A summary that is deleted (a migration) is computed again at the next tick.
    await env.DB.prepare(`DELETE FROM asset_market_summary WHERE mint = ?1`).bind(LIVE).run();
    t += 60_000;
    expect((await runMarketTick(ctx))['selfHeal']).toBe(1);
    expect(await summaryRow(LIVE)).toMatchObject({ computed_at: t, pool_count: 1 });
  });
});

describe('token_market_state: a snapshot identical to the stored row is not rewritten', () => {
  beforeEach(resetDb);

  it('fingerprints cover every persisted value except the capture time', () => {
    const s = (over: Partial<TokenMarketStats>): TokenMarketStats => ({
      mint: HOT,
      capturedAt: T0,
      providerUpdatedAt: T0 - 1_000,
      priceUsd: 100,
      liquidityUsd: 10_000,
      volume: { '5m': 1, '15m': null, '30m': null, '1h': 10, '6h': 60, '24h': 240 },
      priceChange: { '5m': 0.1, '15m': null, '30m': null, '1h': 0.5, '6h': -1, '24h': 2 },
      ...over,
    });
    expect(snapshotFingerprint(s({}))).toBe(snapshotFingerprint(s({ capturedAt: T0 + 55_000 })));
    expect(snapshotFingerprint(s({}))).not.toBe(snapshotFingerprint(s({ priceUsd: 100.01 })));
    expect(snapshotFingerprint(s({}))).not.toBe(snapshotFingerprint(s({ volume: { '5m': 1, '15m': null, '30m': null, '1h': 11, '6h': 60, '24h': 240 } })));
    expect(snapshotFingerprint(s({}))).not.toBe(snapshotFingerprint(s({ priceChange: { '5m': 0.2, '15m': null, '30m': null, '1h': 0.5, '6h': -1, '24h': 2 } })));
    expect(snapshotFingerprint(s({}))).not.toBe(snapshotFingerprint(s({ providerUpdatedAt: T0 })));
    expect(snapshotFingerprint(null)).toBe(snapshotFingerprint(null));
    expect(snapshotFingerprint(null)).not.toBe(snapshotFingerprint(s({})));
    // No price = unknown, whatever else the provider reports (a re-stamped updatedAt, liquidity): the stored row keeps none of it.
    const priceless = s({ priceUsd: null, providerUpdatedAt: T0, liquidityUsd: 5 });
    expect(snapshotFingerprint(priceless)).toBe(snapshotFingerprint(null));
    expect(snapshotFingerprint(priceless)).toBe(snapshotFingerprint(s({ priceUsd: null, providerUpdatedAt: T0 + 3_600_000, liquidityUsd: 9 })));
    expect(snapshotFingerprint(priceless)).not.toBe(snapshotFingerprint(s({ priceUsd: 0.5 })));
  });

  it('round trip: a token Jupiter indexes without a price is stored once, restored as unknown, and not rewritten when it is fetched again or re-stamped', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider();
    const priceless = (updatedAt: number): TokenMarketStats => ({
      mint: COLD,
      capturedAt: t,
      providerUpdatedAt: updatedAt,
      priceUsd: null,
      liquidityUsd: null,
      volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 },
      priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
    });
    tokens.stats.set(COLD, priceless(T0 - 60_000));
    const core = liveCore({ tokens, now: () => t });
    await core.refreshTokens([COLD]);
    const first = core.scheduler.takeDirty();
    expect(first).toEqual([expect.objectContaining({ mint: COLD, state: true })]);
    expect(first[0]!.stats).not.toBeNull(); // the provider answered, just without a price
    await persistTokenSnapshots(env.DB, first, JUPITER_MARKET_ID);
    expect(await tokenRow(COLD)).toMatchObject({ captured_at: T0, price_usd: null });

    // Restart: the stored row comes back as unknown (nothing of a priceless row is kept) and is not written back.
    const stored = await loadTokenSnapshots(env.DB, JUPITER_MARKET_ID);
    expect(stored).toEqual([{ mint: COLD, at: T0, stats: null }]);
    t = T0 + 30 * 60_000;
    const fresh = liveCore({ tokens, now: () => t });
    fresh.scheduler.setUniverse([{ mint: COLD, hasPools: false }]);
    expect(fresh.scheduler.restore(stored)).toBe(1);
    expect(fresh.scheduler.takeDirty()).toEqual([]);
    // Its first refresh after the restart answers the same priceless record: skipped, not written once more.
    tokens.stats.set(COLD, priceless(T0 - 60_000));
    await fresh.refreshTokens([COLD]);
    expect(fresh.scheduler.takeDirty()).toEqual([expect.objectContaining({ mint: COLD, state: false })]);
    // Jupiter re-stamps updatedAt on tokens it cannot price: still nothing to write.
    t += 30 * 60_000;
    tokens.stats.set(COLD, priceless(t - 1_000));
    await fresh.refreshTokens([COLD]);
    expect(fresh.scheduler.takeDirty()).toEqual([expect.objectContaining({ mint: COLD, state: false })]);
    expect(await tokenRow(COLD)).toMatchObject({ captured_at: T0 });
    // A price appears: written at once, and restored as priced afterwards.
    t += 30 * 60_000;
    tokens.set(COLD, {}, 0.42);
    await fresh.refreshTokens([COLD]);
    const priced = fresh.scheduler.takeDirty();
    expect(priced).toEqual([expect.objectContaining({ mint: COLD, state: true })]);
    await persistTokenSnapshots(env.DB, priced, JUPITER_MARKET_ID);
    expect(await tokenRow(COLD)).toMatchObject({ price_usd: 0.42 });
    expect((await loadTokenSnapshots(env.DB, JUPITER_MARKET_ID))[0]!.stats).toMatchObject({ priceUsd: 0.42 });
  });

  it('writes listed and trading tokens on every refresh; skips an idle token\'s identical snapshot until its heartbeat, still appending the price series; rewrites nothing after a restart', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider();
    tokens.set(HOT, { '1h': 10, '24h': 1_000 }, 100); // trades: a series point per refresh
    tokens.set(COLD, {}, 50); // priced, no volume: the 30-minute tier, usually unchanged
    const core = liveCore({ tokens, now: () => t });
    // The provider stamps each answer with its fetch time (the fake keeps fixed objects: stamp them with the test clock).
    const tick = async (ms: number) => {
      t += ms;
      for (const m of [HOT, COLD]) tokens.stats.set(m, { ...tokens.stats.get(m)!, capturedAt: t });
      await core.refreshTokens([HOT, COLD]);
    };
    await tick(0);
    const first = core.scheduler.takeDirty();
    expect(first.map((r) => r.state)).toEqual([true, true]);
    expect(await persistTokenSnapshots(env.DB, first, JUPITER_MARKET_ID)).toEqual({ stored: 2, skipped: 0, sparklines: 1 });
    expect(await tokenRow(HOT)).toMatchObject({ captured_at: T0, price_usd: 100, volume_1h: 10 });
    const cold0 = (await tokenRow(COLD))!;
    expect(cold0).toMatchObject({ captured_at: T0, price_usd: 50 });
    expect(await seriesPoints(HOT)).toHaveLength(1);

    // The same answer 55 s later: the trading token is written as before (its captured_at moves with the fetch, its
    // series gets the point); the idle token's identical row is left alone.
    await tick(55_000);
    const second = core.scheduler.takeDirty();
    expect(Object.fromEntries(second.map((r) => [r.mint, r.state]))).toEqual({ [HOT]: true, [COLD]: false });
    expect(await persistTokenSnapshots(env.DB, second, JUPITER_MARKET_ID)).toEqual({ stored: 1, skipped: 1, sparklines: 1 });
    expect(await tokenRow(HOT)).toMatchObject({ captured_at: T0 + 55_000, price_usd: 100 });
    expect(await tokenRow(COLD)).toEqual(cold0);
    expect(await seriesPoints(HOT)).toHaveLength(2);

    // An idle token's changed value is written at once.
    tokens.set(COLD, {}, 51);
    tokens.set(HOT, { '1h': 10, '24h': 1_000 }, 101);
    await tick(55_000);
    const third = core.scheduler.takeDirty();
    expect(Object.fromEntries(third.map((r) => [r.mint, r.state]))).toEqual({ [HOT]: true, [COLD]: true });
    await persistTokenSnapshots(env.DB, third, JUPITER_MARKET_ID);
    expect((await tokenRow(HOT))!.price_usd).toBe(101);
    expect(await tokenRow(COLD)).toMatchObject({ captured_at: T0 + 110_000, price_usd: 51 });

    // Heartbeat: the idle token's unchanged row is rewritten after 6 hours (its captured_at never lags more than that).
    await tick(30 * 60_000);
    expect(Object.fromEntries(core.scheduler.takeDirty().map((r) => [r.mint, r.state]))).toEqual({ [HOT]: true, [COLD]: false });
    await tick(IDLE_PERSIST_HEARTBEAT_MS);
    expect(Object.fromEntries(core.scheduler.takeDirty().map((r) => [r.mint, r.state]))).toEqual({ [HOT]: true, [COLD]: true });
    expect(core.scheduler.diagnostics()).toMatchObject({ persistWritten: 8, persistSkipped: 2 });

    // A failed flush puts the rows back: a row that was to be written is written on the retry.
    tokens.set(HOT, { '1h': 10, '24h': 1_000 }, 102);
    await tick(55_000);
    const failed = core.scheduler.takeDirty();
    expect(failed.find((r) => r.mint === HOT)!.state).toBe(true);
    core.scheduler.requeue(failed);
    const retried = core.scheduler.takeDirty();
    expect(retried.find((r) => r.mint === HOT)!.state).toBe(true);
    await persistTokenSnapshots(env.DB, retried, JUPITER_MARKET_ID);

    // Restart: the rows restored from D1 are served with their stored fetch time (unchanged recovery) and are not
    // written back.
    const stored = await loadTokenSnapshots(env.DB, JUPITER_MARKET_ID);
    const fresh = liveCore({ tokens, now: () => t + 30_000 });
    fresh.scheduler.setUniverse([HOT, COLD].map((mint) => ({ mint, hasPools: true })));
    expect(fresh.scheduler.restore(stored)).toBe(2);
    expect(fresh.tokens.get(HOT)).toMatchObject({ at: stored.find((r) => r.mint === HOT)!.at, source: JUPITER_MARKET_ID, stats: { priceUsd: 102 } });
    expect(fresh.scheduler.takeDirty()).toEqual([]);
    expect(await count('token_market_state')).toBe(2);
  });

  it('a token the provider does not know is stored once, then left alone until its heartbeat', async () => {
    let t = T0;
    const tokens = new FakeTokenProvider(); // knows nothing: every answer is empty
    const core = liveCore({ tokens, now: () => t });
    await core.refreshTokens([COLD]);
    const first = core.scheduler.takeDirty();
    expect(first).toEqual([expect.objectContaining({ mint: COLD, stats: null, state: true })]);
    expect(await persistTokenSnapshots(env.DB, first, JUPITER_MARKET_ID)).toEqual({ stored: 1, skipped: 0, sparklines: 0 });
    expect(await tokenRow(COLD)).toMatchObject({ captured_at: T0, price_usd: null });
    t += 30 * 60_000;
    await core.refreshTokens([COLD]);
    expect(core.scheduler.takeDirty()).toEqual([expect.objectContaining({ mint: COLD, stats: null, state: false })]);
    t += IDLE_PERSIST_HEARTBEAT_MS;
    await core.refreshTokens([COLD]);
    expect(core.scheduler.takeDirty()).toEqual([expect.objectContaining({ mint: COLD, stats: null, state: true })]);
  });
});

describe('sparklines are drawn from price_series when a page is served', () => {
  beforeEach(resetDb);

  it('the API serves the line the stored copy used to hold, for the list and a single asset; the token flush writes no copy', async () => {
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(LIVE, 'LIVE')])], now: () => T0 });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [pool(addr('p-live'), { mint: LIVE, symbol: 'LIVE' }, usdc, 'meteora', market({ '1h': 100, '24h': 1_000 }))], { via: 'reconciliation' });
    await recomputeSummaries(ctx, [LIVE]);
    let points: [number, number][] = [];
    for (let i = 120; i >= 0; i--) points = appendPoint(points, T0 - i * 60_000, 100 + Math.sin(i / 7), T0 - i * 60_000);
    await env.DB.prepare(`INSERT INTO price_series (mint, updated_at, points_json, source) VALUES (?1, ?2, ?3, ?4)`).bind(LIVE, T0, JSON.stringify(points), JUPITER_MARKET_ID).run();
    expect((await summaryRow(LIVE))!.sparkline_json).toBeNull();

    const core = liveCore({ now: () => T0 });
    core.autoRefresh = false;
    const api = testApp(core);
    const expected = allSparklines(points, T0);
    for (const tf of ['5m', '15m', '30m', '1h', '6h', '24h'] as const) {
      const list = await api<AssetListResponse>(`/api/assets?timeframe=${tf}`);
      expect(list.items.map((a) => a.mint)).toEqual([LIVE]);
      expect(list.items[0]!.sparkline).toEqual(expected[tf]);
      expect((await api<AssetDetailResponse>(`/api/assets/${LIVE}?timeframe=${tf}`)).asset.sparkline).toEqual(expected[tf]);
    }

    // The token flush appends the series only: the summary's legacy sparkline column stays NULL.
    const stats: TokenMarketStats = { mint: LIVE, capturedAt: T0 + 60_000, providerUpdatedAt: null, priceUsd: 101, liquidityUsd: 1, volume: { '5m': 1, '15m': null, '30m': null, '1h': 1, '6h': 1, '24h': 1_000 }, priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null } };
    expect(await persistTokenSnapshots(env.DB, [{ mint: LIVE, stats, at: T0 + 60_000, nextAt: T0 + 115_000 }], JUPITER_MARKET_ID)).toEqual({ stored: 1, skipped: 0, sparklines: 1 });
    expect(await seriesPoints(LIVE)).toHaveLength(points.length + 1);
    expect((await summaryRow(LIVE))!.sparkline_json).toBeNull();
    // The page follows the series (windowed to the request time) …
    const after = await api<AssetListResponse>(`/api/assets?timeframe=1h`);
    expect(after.items[0]!.sparkline).toEqual(allSparklines(await seriesPoints(LIVE), T0)['1h']);
    expect(after.items[0]!.sparkline.at(-1)).toEqual([T0 + 60_000, 101]);
    // … and a series that stops growing empties out of the window with time: no old line is shown as current.
    const later = testApp(Object.assign(liveCore({ now: () => T0 + 2 * 3_600_000 }), { autoRefresh: false }));
    expect((await later<AssetListResponse>(`/api/assets?timeframe=1h`)).items[0]!.sparkline).toEqual([]);
    expect((await later<AssetListResponse>(`/api/assets?timeframe=6h`)).items[0]!.sparkline).toEqual(allSparklines(await seriesPoints(LIVE), T0 + 2 * 3_600_000)['6h']);
  });
});

describe('source sync: re-observed evidence with the same outcome rewrites nothing', () => {
  beforeEach(resetDb);

  it('an unchanged listing re-observed after 6 h writes its evidence but leaves the asset row as it was (last_seen aside); a changed listing or decision is written', async () => {
    let t = T0;
    const listed = [rwaAsset(A, 'AAA'), rwaAsset(B, 'BBB')];
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', listed)], now: () => t });
    expect(await syncRwaSources(ctx)).toMatchObject({ admitted: 2, updated: 0, unchanged: 0 });
    const row = (mint: string) => env.DB.prepare(`SELECT * FROM assets WHERE mint = ?1`).bind(mint).first<Record<string, unknown>>();
    const observedAt = (mint: string) => env.DB.prepare(`SELECT observed_at FROM verification_evidence WHERE asset_mint = ?1`).bind(mint).first<{ observed_at: number }>();
    const a0 = (await row(A))!;
    expect(a0['last_seen']).toBe(T0);

    // Within the refresh interval nothing is re-evaluated.
    t += 15 * 60_000;
    expect(await syncRwaSources(ctx, { force: true })).toMatchObject({ evaluated: 0, updated: 0, unchanged: 0 });

    // After 6 h the evidence is re-observed (written) and the assets re-evaluated with the same outcome: no rewrite.
    t += 6 * 3_600_000;
    const r3 = await syncRwaSources(ctx, { force: true });
    expect(r3).toMatchObject({ evaluated: 2, updated: 0, unchanged: 2 });
    expect(r3.sources[0]).toMatchObject({ evidenceWritten: 2 });
    expect((await observedAt(A))!.observed_at).toBe(t);
    const a3 = (await row(A))!;
    expect(a3['last_seen']).toBe(t); // kept current by the bounded touch, not by a rewrite
    expect({ ...a3, last_seen: null }).toEqual({ ...a0, last_seen: null });

    // A changed listing is written.
    listed[0] = rwaAsset(A, 'AAA', { name: 'Renamed Asset' });
    t += 60_000;
    expect(await syncRwaSources(ctx, { force: true })).toMatchObject({ evaluated: 1, updated: 1, unchanged: 0 });
    expect((await row(A))!['name']).toBe('Renamed Asset');

    // A changed decision (an override) is written, with its status event.
    await env.DB.prepare(`UPDATE assets SET status_override = 'rejected' WHERE mint = ?1`).bind(B).run();
    t += 6 * 3_600_000 + 60_000;
    expect(await syncRwaSources(ctx, { force: true })).toMatchObject({ evaluated: 2, updated: 1, unchanged: 1 });
    expect((await row(B))!['verification_status']).toBe('rejected');
    expect(await count('discovery_events', `event_type = 'asset_status_changed' AND mint = ?1`, B)).toBe(1);
  });
});
