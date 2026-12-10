import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/worker/env';
import { loadConfig } from '../src/worker/config';
import { assetListQuery } from '../src/worker/api/schemas';
import { clearStructureCache, listAssetsLive } from '../src/worker/api/live-view';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, WSOL, addr, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';

const N = 120; // about the listed catalogue of the preview (123)

/** A D1 handle that counts the statements sent (each is one round trip to the database's region). */
function counting(db: D1Database) {
  const sent = { n: 0 };
  const wrapStmt = (s: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(s, {
      get(t, k) {
        const v = Reflect.get(t, k) as unknown;
        if (k === 'bind') return (...a: unknown[]) => wrapStmt((v as (...x: unknown[]) => D1PreparedStatement).apply(t, a));
        if (k === 'all' || k === 'first' || k === 'run' || k === 'raw') return (...a: unknown[]) => (sent.n++, (v as (...x: unknown[]) => unknown).apply(t, a));
        return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
      },
    });
  const proxy = new Proxy(db, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (k === 'prepare') return (q: string) => wrapStmt(t.prepare(q));
      if (k === 'batch') return (...a: unknown[]) => (sent.n++, (v as (...x: unknown[]) => unknown).apply(t, a));
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(t) : v;
    },
  });
  return { db: proxy, sent };
}

async function seed() {
  const mints = Array.from({ length: N }, (_, i) => addr(`asset-${i}`));
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', mints.map((m, i) => rwaAsset(m, `A${i}x`)))] });
  await syncRwaSources(ctx);
  await ingestPools(
    ctx,
    mints.flatMap((m, i) => [
      pool(addr(`pu-${i}`), { mint: m, symbol: `A${i}x` }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 1_000 + i })),
      pool(addr(`ps-${i}`), { mint: m, symbol: `A${i}x` }, { mint: WSOL, symbol: 'SOL' }, 'meteora', market({ '1h': 500 + i })),
    ]),
    { via: 'reconciliation' },
  );
  await recomputeSummaries(ctx, mints);
  const tokens = new FakeTokenProvider();
  mints.forEach((m, i) => tokens.set(m, { '1h': 2_000 + i, '24h': 20_000 + i }));
  await refreshTokenMarkets(ctx, tokens, 2);
  const dlmm = Object.fromEntries(mints.map((m, i) => [m, [meteoraPoolJson({ address: addr(`pu-${i}`), x: m, xSymbol: `A${i}x`, y: USDC, ySymbol: 'USDC', volume: { '1h': 1_000 + i, '24h': 12_000 + i } })]]));
  const core = liveCore({ fetchFn: dexApis({ dlmm }), tokens });
  await core.runCentralJobs(loadConfig({ ...env } as unknown as Env).dexes);
  return { core, tokens, mints };
}

describe('asset list: backend round trips per request (the cost measured on the preview)', () => {
  beforeEach(async () => {
    await resetDb();
    clearStructureCache();
  });

  it('a warm request reads nothing from D1; a cold one reads the pool rows in parallel', async () => {
    const { core, tokens, mints } = await seed();
    let live = 0;
    const service = { request: (...a: Parameters<typeof core.request>) => (live++, core.request(...a)) } as unknown as typeof core;
    const run = async (environment: string, query: Record<string, string>) => {
      const { db, sent } = counting(env.DB);
      live = 0;
      const timings: Record<string, number> = {};
      const config = loadConfig({ ...env, ENVIRONMENT: environment } as unknown as Env);
      const res = await listAssetsLive(db, service, assetListQuery.parse(query), config, Date.now(), () => undefined, timings);
      return { d1: sent.n, live, items: res.items.length, timings, res };
    };
    const off = await run('test', { limit: '50' });
    const cold = await run('preview', { limit: '50' });
    const warm = await run('preview', { limit: '50' });
    const warmOtherSort = await run('preview', { limit: '50', sort: 'symbol', timeframe: '24h' });
    const warmPage2 = await run('preview', { limit: '50', offset: '50' });
    expect(off.items).toBe(50);
    expect(cold.d1).toBe(off.d1); // same statements, the pool chunks side by side
    expect(warm.d1).toBe(0);
    // Another sort or page shows other assets: one read for the pool rows not yet held, none for the match.
    expect(warmOtherSort.d1).toBeLessThanOrEqual(1);
    expect(warmPage2.d1).toBeLessThanOrEqual(1);
    expect(warm.live).toBe(off.live);
    expect(warm.items).toBe(50);

    // The page read went out with the headline read (the page was the one expected) and the answer is the same.
    expect(cold.timings.ahead).toBe(0);
    expect(warm.timings.ahead).toBe(1);
    const view = (r: typeof warm.res) => r.items.map((a) => [a.mint, a.volume, a.poolCount, a.split?.total, a.split?.status, a.priceUsd, a.bestLpUsdc, a.bestLpSol, a.ranges?.onchain?.status, a.lpVenues, a.volTvl, a.meteora]);
    expect(view(warm.res)).toEqual(view(off.res));
    expect(warm.res.total).toBe(off.res.total);

    // The ranking moved: the read sent ahead was for another asset, so it is not used and the page is read as before.
    const top = await run('preview', { limit: '1', timeframe: '1h' });
    const again = await run('preview', { limit: '1', timeframe: '1h' });
    expect([top.timings.ahead, again.timings.ahead, again.live]).toEqual([0, 1, 2]);
    const riser = mints[3]!;
    expect(top.res.items[0]!.mint).not.toBe(riser);
    tokens.set(riser, { '1h': 9_000_000, '24h': 90_000_000 });
    core.scheduler.dueNow();
    await core.runCentralJobs(loadConfig({ ...env } as unknown as Env).dexes);
    const moved = await run('preview', { limit: '1', timeframe: '1h' });
    expect(moved.res.items[0]!.mint).toBe(riser);
    expect([moved.timings.ahead, moved.live]).toEqual([0, 3]);
    expect(view(moved.res)).toEqual(view((await run('test', { limit: '1', timeframe: '1h' })).res));
  });
});
