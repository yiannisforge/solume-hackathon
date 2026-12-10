import { beforeAll, describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { SORT_FIELDS } from '../src/shared/domain';
import type { Env } from '../src/worker/env';
import { loadConfig } from '../src/worker/config';
import { assetListQuery } from '../src/worker/api/schemas';
import { clearStructureCache, listAssetsLive, structureCacheStats } from '../src/worker/api/live-view';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, WSOL, addr, dexApis, liveCore, market, meteoraPoolJson, pool, raydiumPoolJson, resetDb, rwaAsset, staticSource, testContext, type TestLiveCore } from './helpers';

/**
 * The performance work (held D1 structure, pool rows read side by side, the page read sent with the headline read)
 * must not change one character of an answer. On a frozen clock every request below is answered four times: by the
 * path without any cache (as deployed in abf838c), cold, warm, and warm again (page read sent ahead).
 */
const N = 60;
const T = Date.parse('2026-12-10T15:00:00Z');
let core: TestLiveCore;

async function seed() {
  await resetDb();
  const mints = Array.from({ length: N }, (_, i) => addr(`eq-${i}`));
  const types = ['stock', 'etf', 'private_equity'] as const;
  const ctx = testContext({
    now: () => T,
    sources: [staticSource('rwa:issuer', 'first_party', mints.map((m, i) => rwaAsset(m, `E${String(i).padStart(2, '0')}x`, { assetType: types[i % 3]!, issuerId: i % 2 ? 'backpack' : 'xstocks', issuerName: i % 2 ? 'Backpack Securities' : 'xStocks' })))],
  });
  await syncRwaSources(ctx);
  await ingestPools(
    ctx,
    mints.flatMap((m, i) => [
      ...(i % 7 === 0 ? [] : [pool(addr(`eu-${i}`), { mint: m, symbol: `E${i}` }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 100 + ((i * 37) % 50) * 40, '24h': 5_000 + i }))]),
      ...(i % 3 === 0 ? [pool(addr(`er-${i}`), { mint: m, symbol: `E${i}` }, { mint: WSOL, symbol: 'WSOL' }, 'raydium-clmm', market({ '1h': 50 + i, '24h': 900 + i }))] : []),
    ]),
    { via: 'reconciliation' },
  );
  await recomputeSummaries(ctx, mints);
  const tokens = new FakeTokenProvider();
  mints.forEach((m, i) => tokens.set(m, { '5m': (i * 13) % 17, '1h': 1_000 + ((i * 53) % 60) * 90, '24h': 20_000 + ((i * 29) % 60) * 700 }));
  await refreshTokenMarkets(ctx, tokens, 2);
  await env.DB.prepare(`UPDATE assets SET token_program = 'token-2022', has_transfer_fee = 1, current_transfer_fee_bps = 50 WHERE mint IN (?1, ?2)`).bind(mints[4], mints[9]).run();
  const dlmm = Object.fromEntries(mints.flatMap((m, i) => (i % 7 === 0 ? [] : [[m, [meteoraPoolJson({ address: addr(`eu-${i}`), x: m, xSymbol: `E${i}`, y: USDC, ySymbol: 'USDC', volume: { '1h': 100 + ((i * 37) % 50) * 40, '24h': 12_000 + i * 11 }, fees: { '1h': ((i * 7) % 9) * 3, '24h': 40 + i }, tvl: 10_000 + i * 500 })]]])));
  const raydium = mints.flatMap((m, i) => (i % 3 === 0 ? [raydiumPoolJson({ id: addr(`er-${i}`), mintA: m, symA: `E${i}`, mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 900 + i * 5 })] : []));
  core = liveCore({ fetchFn: dexApis({ dlmm, raydium }), tokens, now: () => T });
  await core.runCentralJobs(loadConfig({ ...env } as unknown as Env).dexes);
}

const answer = async (environment: string, query: Record<string, string>) => {
  let reads = 0;
  const service = { request: (...a: Parameters<typeof core.request>) => (reads++, core.request(...a)) } as unknown as typeof core;
  const timings: Record<string, number> = {};
  const res = await listAssetsLive(env.DB, service, assetListQuery.parse(query), loadConfig({ ...env, ENVIRONMENT: environment } as unknown as Env), T, () => undefined, timings);
  return { json: JSON.stringify(res), total: res.total, items: res.items.length, ahead: timings.ahead, reads };
};

const QUERIES: Record<string, string>[] = [
  {},
  ...SORT_FIELDS.flatMap((sort): Record<string, string>[] => [{ sort }, { sort, direction: 'asc', timeframe: '24h' }]),
  { sort: 'lp:usdc:meteora' },
  { sort: 'pool_volume:sol:raydium', direction: 'asc' },
  ...["5m", "15m", "1h", "6h", "24h"].map((timeframe): Record<string, string> => ({ timeframe })),
  { limit: '7' },
  { limit: '7', offset: '7' },
  { limit: '7', offset: '49' },
  { limit: '7', offset: '700' },
  { type: 'etf' },
  { type: 'stock,private_equity', issuer: 'backpack' },
  { issuer: 'xstocks', sort: 'symbol', direction: 'asc' },
  { dex: 'raydium' },
  { dex: 'meteora', quote: 'usdc' },
  { quote: 'sol' },
  { markets: 'all' },
  { markets: 'all', limit: '100', sort: 'first_seen' },
  { search: 'E1' },
  { search: 'E07x' },
  { search: 'nothing-matches' },
  { fee: 'bearing' },
  { fee: 'none', limit: '5' },
  { minFees: '10' },
  { minFees: '10', dex: 'meteora', quote: 'usdc', timeframe: '24h' },
  { new: '1' },
  { status: 'verified' },
];

describe('asset list: the same answer with and without the performance work', () => {
  beforeAll(seed);

  it.each(QUERIES.map((q) => [new URLSearchParams(q).toString() || '(default)', q] as const))('%s', async (_name, query) => {
    clearStructureCache();
    const plain = await answer('test', query);
    const cold = await answer('preview', query);
    const warm = await answer('preview', query);
    const again = await answer('preview', query);
    expect(cold.json).toBe(plain.json);
    expect(warm.json).toBe(plain.json);
    expect(again.json).toBe(plain.json);
    // A page with assets is read ahead once it has been seen; never more live reads than before.
    if (plain.items > 0) expect([warm.ahead, again.ahead]).toEqual([1, 1]);
    expect(warm.reads).toBeLessThanOrEqual(plain.reads);
  });

  it('answers concurrent identical requests alike and reads the structure once', async () => {
    clearStructureCache();
    const plain = await answer('test', { limit: '20' });
    const all = await Promise.all(Array.from({ length: 12 }, () => answer('preview', { limit: '20' })));
    for (const a of all) expect(a.json).toBe(plain.json);
    expect(structureCacheStats().matched.keys).toBe(1);
  });

  it('holds a bounded amount whatever is asked', async () => {
    clearStructureCache();
    for (let i = 0; i < 400; i++) await answer('preview', { search: `s${i}`, markets: 'all', limit: '1' });
    for (let i = 0; i < 30; i++) await answer('preview', { markets: 'all', limit: '100', offset: String(i), sort: SORT_FIELDS[i % SORT_FIELDS.length]! });
    const held = structureCacheStats();
    expect(held.matched.keys).toBeLessThanOrEqual(200);
    expect(held.matched.weight).toBeLessThanOrEqual(20_000);
    expect(held.poolRows.weight).toBeLessThanOrEqual(20_000);
    expect(held.lastPage.keys).toBeLessThanOrEqual(400);
  });
});
