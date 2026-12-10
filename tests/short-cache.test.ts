import { beforeEach, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import type { AssetListResponse } from '../src/shared/api-types';
import { createApp } from '../src/worker/api/app';
import { clearStructureCache, STRUCTURE_TTL_MS } from '../src/worker/api/live-view';
import { ShortCache } from '../src/worker/api/short-cache';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, addr, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

describe('ShortCache', () => {
  it('shares one load between identical requests and reloads after the time to live', async () => {
    const cache = new ShortCache<number>(1_000, 10);
    let loads = 0;
    const load = async () => ++loads;
    const [a, b] = await Promise.all([cache.get('k', 0, load), cache.get('k', 0, load)]);
    expect([a, b, loads]).toEqual([1, 1, 1]);
    expect(await cache.get('k', 999, load)).toBe(1);
    expect(await cache.get('k', 1_000, load)).toBe(2);
    expect(await cache.get('other', 1_000, load)).toBe(3);
  });

  it('does not keep a failed load', async () => {
    const cache = new ShortCache<number>(1_000, 10);
    await expect(cache.get('k', 0, () => Promise.reject(new Error('down')))).rejects.toThrow('down');
    expect(await cache.get('k', 1, async () => 7)).toBe(7);
  });

  it('holds at most its maximum, dropping the oldest', async () => {
    const cache = new ShortCache<number>(1_000, 3);
    for (let i = 0; i < 50; i++) await cache.get(`k${i}`, 0, async () => i);
    expect(cache.peek('k46', 0)).toBeUndefined();
    expect(await cache.peek('k49', 0)).toBe(49);
    expect(await cache.peek('k47', 0)).toBe(47);
  });
});

const ONE = addr('ONE-mint');
const TWO = addr('TWO-mint');

async function seed() {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(ONE, 'ONEx'), rwaAsset(TWO, 'TWOx')])] });
  await syncRwaSources(ctx);
  await ingestPools(
    ctx,
    [
      pool(addr('p1'), { mint: ONE, symbol: 'ONEx' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 1_000 })),
      pool(addr('p2'), { mint: TWO, symbol: 'TWOx' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 500 })),
    ],
    { via: 'reconciliation' },
  );
  await recomputeSummaries(ctx, [ONE, TWO]);
  const tokens = new FakeTokenProvider();
  tokens.set(ONE, { '1h': 2_000, '24h': 20_000 });
  tokens.set(TWO, { '1h': 900, '24h': 9_000 });
  await refreshTokenMarkets(ctx, tokens, 2);
  const fetchFn = dexApis({
    dlmm: {
      [ONE]: [meteoraPoolJson({ address: addr('p1'), x: ONE, xSymbol: 'ONEx', y: USDC, ySymbol: 'USDC', volume: { '1h': 1_000, '24h': 12_000 } })],
      [TWO]: [meteoraPoolJson({ address: addr('p2'), x: TWO, xSymbol: 'TWOx', y: USDC, ySymbol: 'USDC', volume: { '1h': 500, '24h': 6_000 } })],
    },
  });
  return liveCore({ fetchFn, tokens });
}

/** What the list says about each asset, without the fields that move with the clock between two requests. */
const stable = (r: AssetListResponse) => ({
  total: r.total,
  totalVolume: r.totalVolume,
  items: r.items.map((a) => ({ mint: a.mint, symbol: a.symbol, volume: a.volume, poolCount: a.poolCount, split: { ...a.split, asOf: 0 }, headlineStatus: a.headlineStatus })),
});

describe('asset list: structure read from D1 is reused for a few seconds', () => {
  beforeEach(async () => {
    await resetDb();
    clearStructureCache();
  });

  it('gives the same response with and without the cache, and repeats it', async () => {
    const core = await seed();
    const plain = await testApp(core)<AssetListResponse>('/api/assets?timeframe=1h');
    const cached = testApp(core, { ENVIRONMENT: 'preview' });
    const first = await cached<AssetListResponse>('/api/assets?timeframe=1h');
    const second = await cached<AssetListResponse>('/api/assets?timeframe=1h');
    expect(plain.items.length).toBe(2);
    expect(stable(first)).toEqual(stable(plain));
    expect(stable(second)).toEqual(stable(plain));
  });

  it('reuses the matched assets within the time to live, per filter, and reads again once cleared', async () => {
    const core = await seed();
    const cached = testApp(core, { ENVIRONMENT: 'preview' });
    expect((await cached<AssetListResponse>('/api/assets?timeframe=1h')).items.length).toBe(2);
    await env.DB.prepare(`UPDATE assets SET verification_status = 'rejected' WHERE mint = ?1`).bind(TWO).run();
    // Same filter: the held match. Another sort or page of it too; another filter reads the database.
    expect((await cached<AssetListResponse>('/api/assets?timeframe=1h')).items.length).toBe(2);
    expect((await cached<AssetListResponse>('/api/assets?timeframe=24h&sort=symbol')).items.length).toBe(2);
    expect((await cached<AssetListResponse>('/api/assets?timeframe=1h&search=x')).items.length).toBe(1);
    clearStructureCache();
    expect((await cached<AssetListResponse>('/api/assets?timeframe=1h')).items.length).toBe(1);
    expect(STRUCTURE_TTL_MS).toBeLessThanOrEqual(15_000);
  });

  it('reports where the time went', async () => {
    const core = await seed();
    await testApp(core)('/api/assets');
    const res = await createApp({ live: () => core }).request('/api/assets', {}, { ...env });
    expect(res.headers.get('server-timing')).toMatch(/db_match;dur=\d+.*live_headline;dur=\d+.*total;dur=\d+/);
  });
});
