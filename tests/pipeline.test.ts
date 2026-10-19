import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, CandidateListResponse, StatusResponse } from '../src/shared/api-types';
import { createApp } from '../src/worker/api/app';
import { refreshMarkets, runMarketTick } from '../src/worker/jobs/market-tick';
import { runReconcile } from '../src/worker/jobs/reconcile';
import { ProviderError, RateLimitedError } from '../src/worker/lib/http';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { enrichPools } from '../src/worker/services/enrichment';
import { meteoraDlmmEnrichment } from '../src/worker/providers/dex/meteora';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import { FakeMarketProvider, FakeTokenProvider, USDC, WSOL, addr, count, fetchFrom, market, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';

const TTWO = addr('TTWO-mint');
const TSLA = addr('TSLA-mint');
const GOLD = addr('GOLD-mint');

const app = createApp();
async function api<T>(path: string): Promise<T> {
  const res = await app.request(path, {}, env);
  expect(res.status, `${path} -> ${res.status}`).toBe(200);
  return (await res.json()) as T;
}

/** Admit TTWO (first party), TSLA (first party) and GOLD (two independent registries). */
async function seedUniverse() {
  const issuer = staticSource('rwa:issuer', 'first_party', [
    rwaAsset(TTWO, 'TTWO', { name: 'Take-Two Interactive', assetType: 'stock', issuerId: 'backpack', issuerName: 'Backpack Securities' }),
    rwaAsset(TSLA, 'TSLAx', { name: 'Tesla xStock', assetType: 'stock', issuerId: 'xstocks', issuerName: 'xStocks' }),
  ]);
  const regA = staticSource('rwa:reg-a', 'third_party', [rwaAsset(GOLD, 'GOLDT', { name: 'Tokenized Gold', assetType: 'commodity', issuerId: 'goldco', issuerName: 'GoldCo' })]);
  const regB = staticSource('rwa:reg-b', 'third_party', [rwaAsset(GOLD, 'GOLDT', { assetType: 'commodity', issuerId: 'unattributed', issuerName: 'Unattributed' })]);
  const ctx = testContext({ sources: [issuer, regA, regB] });
  const report = await syncRwaSources(ctx);
  return { ctx, report };
}

beforeEach(resetDb);

describe('tokenized-asset source sync', () => {
  it('first-party exact-mint listings become VERIFIED; two registries CORROBORATE (req 7, 8)', async () => {
    const { report } = await seedUniverse();
    expect(report.admitted).toBe(3);
    const rows = await env.DB.prepare(`SELECT mint, verification_status, issuer_id FROM assets ORDER BY symbol`).all<{ mint: string; verification_status: string; issuer_id: string }>();
    const byMint = new Map(rows.results.map((r) => [r.mint, r]));
    expect(byMint.get(TTWO)?.verification_status).toBe('verified');
    expect(byMint.get(TSLA)?.verification_status).toBe('verified');
    expect(byMint.get(GOLD)).toMatchObject({ verification_status: 'corroborated', issuer_id: 'goldco' });
    expect(await count('verification_evidence', 'asset_mint = ?1', GOLD)).toBe(2);
  });

  it('a single independent registry creates a CANDIDATE, not an asset (req 8, 15)', async () => {
    const solo = addr('solo');
    const ctx = testContext({ sources: [staticSource('rwa:reg-a', 'third_party', [rwaAsset(solo, 'SOLO')])] });
    const r = await syncRwaSources(ctx);
    expect(r.admitted).toBe(0);
    expect(await count('assets')).toBe(0);
    expect(await count('candidate_assets', "mint = ?1 AND status = 'candidate'", solo)).toBe(1);
  });

  it('issuers listing stablecoins or governance tokens do not add them (req 9, 10)', async () => {
    const ctx = testContext({
      sources: [
        staticSource('rwa:issuer', 'first_party', [
          rwaAsset(USDC, 'USDC', { name: 'USD Coin' }),
          rwaAsset(addr('gov'), 'RWAG', { name: 'RWA Protocol Governance Token' }),
          rwaAsset(TTWO, 'TTWO'),
        ]),
      ],
    });
    await syncRwaSources(ctx);
    expect(await count('assets')).toBe(1);
    expect(await count('assets', 'mint = ?1', USDC)).toBe(0);
  });

  it('a later sync with a new issuer listing admits it automatically and flags it NEW; unchanged rows are not rewritten', async () => {
    const assets = [rwaAsset(TTWO, 'TTWO')];
    const source = staticSource('rwa:issuer', 'first_party', assets);
    const ctx = testContext({ sources: [source] });
    await syncRwaSources(ctx);
    const again = await syncRwaSources(ctx, { force: true });
    expect(again.sources[0]?.evidenceWritten).toBe(0); // change-driven writes
    assets.push(rwaAsset(TSLA, 'TSLAx'));
    const third = await syncRwaSources(ctx, { force: true });
    expect(third.admitted).toBe(1);
    const rows = await env.DB.prepare(`SELECT mint, is_backfill FROM assets`).all<{ mint: string; is_backfill: number }>();
    expect(rows.results.find((r) => r.mint === TTWO)?.is_backfill).toBe(1); // first sync = backfill
    expect(rows.results.find((r) => r.mint === TSLA)?.is_backfill).toBe(0); // genuinely new
  });

  it('a candidate is promoted when issuer evidence arrives, never before', async () => {
    const mint = addr('cand');
    const provider = new FakeMarketProvider();
    const ctx = testContext({ provider });
    await ingestPools(ctx, [pool(addr('p-cand'), { mint, symbol: 'NVDAx', name: 'NVIDIA xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 10 }))], {
      via: 'new_pool_feed',
    });
    expect(await count('candidate_assets', "mint = ?1 AND status = 'candidate'", mint)).toBe(1);
    expect(await count('assets', 'mint = ?1', mint)).toBe(0); // heuristics never admit

    const withIssuer = testContext({ provider, sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(mint, 'NVDAx')])] });
    await syncRwaSources(withIssuer);
    expect(await count('assets', "mint = ?1 AND verification_status = 'verified'", mint)).toBe(1);
    expect(await count('candidate_assets', "mint = ?1 AND status = 'promoted'", mint)).toBe(1);
  });
});

describe('pool discovery', () => {
  it('a new pool for an existing asset attaches to it, on any DEX (req 4, 5)', async () => {
    const { ctx } = await seedUniverse();
    const r = await ingestPools(ctx, [pool(addr('p1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'hyperdex-v9', market({ '1h': 1234 }))], {
      via: 'new_pool_feed',
    });
    expect(r.newPools).toBe(1);
    const row = await env.DB.prepare(`SELECT rwa_mint, dex_id, discovered_via, is_backfill FROM pools WHERE address = ?1`).bind(addr('p1')).first();
    expect(row).toMatchObject({ rwa_mint: TTWO, dex_id: 'hyperdex-v9', discovered_via: 'new_pool_feed', is_backfill: 0 });
    expect(await count('assets', 'mint = ?1 AND has_markets = 1', TTWO)).toBe(1);
  });

  it('the same pool from the new-pool feed and reconciliation is stored once (req 3)', async () => {
    const provider = new FakeMarketProvider();
    const { ctx: base } = await seedUniverse();
    const ctx = { ...base, market: () => provider };
    const p = pool(addr('p-dup'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 500 }));
    provider.newPools = [p];
    provider.poolsByToken.set(TTWO, [p, pool(addr('p-other'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'orca', market({ '1h': 50 }))]);
    await ingestPools(ctx, [p], { via: 'new_pool_feed' });
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect(await count('pools', 'address = ?1', addr('p-dup'))).toBe(1);
    expect(await count('pools', 'rwa_mint = ?1', TTWO)).toBe(2);
    const s = await env.DB.prepare(`SELECT volume_1h, pool_count FROM asset_market_summary WHERE mint = ?1`).bind(TTWO).first<{ volume_1h: number; pool_count: number }>();
    expect(s).toMatchObject({ volume_1h: 550, pool_count: 2 });
  });

  it('a fake "AAPL" pool is never admitted to the universe (req 6)', async () => {
    const { ctx } = await seedUniverse();
    const fake = addr('fake-aapl');
    await ingestPools(ctx, [pool(addr('p-fake'), { mint: fake, symbol: 'AAPL', name: 'Apple' }, { mint: WSOL, symbol: 'SOL' }, 'pump-fun', market({ '1h': 99_999 }))], {
      via: 'new_pool_feed',
    });
    expect(await count('assets', 'mint = ?1', fake)).toBe(0);
    expect(await count('pools', 'address = ?1', addr('p-fake'))).toBe(0);
    const list = await api<AssetListResponse>('/api/assets?markets=all&search=AAPL');
    expect(list.items.map((a) => a.mint)).not.toContain(fake);
  });

  it('stablecoin quote sides never become assets or candidates (req 9)', async () => {
    const { ctx } = await seedUniverse();
    await ingestPools(ctx, [pool(addr('p-stable'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC', name: 'USD Coin' } as never, 'raydium', market({ '1h': 1 }))], {
      via: 'new_pool_feed',
    });
    expect(await count('assets', 'mint = ?1', USDC)).toBe(0);
    expect(await count('candidate_assets', 'mint = ?1', USDC)).toBe(0);
  });

  it('reconciliation survives a 429 and still lists existing pools (production regression)', async () => {
    const provider = new FakeMarketProvider();
    const { ctx: base } = await seedUniverse();
    const ctx = { ...base, market: () => provider };
    provider.poolsByToken.set(TTWO, [
      pool(addr('r1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 4_000_000 })),
      pool(addr('m1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 2_000_000 })),
    ]);
    provider.failWith = new RateLimitedError('market:geckoterminal', 30_000);
    provider.failTimes = 1;
    const stats = await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect((stats['geckoterminal'] as { rateLimited: number }).rateLimited).toBe(1);
    expect(await count('pools', 'rwa_mint = ?1', TTWO)).toBe(2);
    expect(await count('pools', "rwa_mint = ?1 AND dex_id IN ('raydium-clmm','meteora')", TTWO)).toBe(2);
  });

  it('a pool created before Solume existed is found by reconciliation and not flagged NEW', async () => {
    const provider = new FakeMarketProvider();
    const { ctx: base } = await seedUniverse();
    const ctx = { ...base, market: () => provider };
    provider.poolsByToken.set(TSLA, [pool(addr('old'), { mint: TSLA, symbol: 'TSLAx' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 10_000 }))]);
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    const row = await env.DB.prepare(`SELECT is_backfill, discovered_via FROM pools WHERE address = ?1`).bind(addr('old')).first();
    expect(row).toMatchObject({ is_backfill: 1 });
    // A pool created minutes ago and found later IS new.
    provider.poolsByToken.set(TSLA, [
      ...provider.poolsByToken.get(TSLA)!,
      pool(addr('fresh'), { mint: TSLA, symbol: 'TSLAx' }, { mint: WSOL, symbol: 'SOL' }, 'orca', market({ '1h': 5 }), { poolCreatedAt: Date.now() - 60_000 }),
    ]);
    await env.DB.prepare(`UPDATE assets SET next_reconcile_at = 0`).run();
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect(await env.DB.prepare(`SELECT is_backfill FROM pools WHERE address = ?1`).bind(addr('fresh')).first()).toMatchObject({ is_backfill: 0 });
  });
});

describe('market refresh & staleness', () => {
  async function withPools() {
    const provider = new FakeMarketProvider();
    const tokens = new FakeTokenProvider();
    const { ctx: base } = await seedUniverse();
    const ctx = { ...base, market: () => provider, tokenMarket: () => tokens };
    const p1 = pool(addr('ttwo-meteora'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '5m': 3600, '1h': 110_000, '24h': 2_000_000 }));
    const p2 = pool(addr('ttwo-raydium'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'WSOL' }, 'raydium-clmm', market({ '5m': 3100, '1h': 68_000, '24h': 3_100_000 }));
    const p3 = pool(addr('tsla-raydium'), { mint: TSLA, symbol: 'TSLAx' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '5m': 10, '1h': 120_000, '24h': 2_500_000 }));
    await ingestPools(ctx, [p1, p2, p3], { via: 'reconciliation' });
    await recomputeSummaries(ctx, [TTWO, TSLA]);
    for (const p of [p1, p2, p3]) provider.marketByPool.set(p.address, p);
    // Headline (Jupiter token-level): TTWO leads on 1h, TSLA on 5m and 24h.
    tokens.set(TTWO, { '5m': 5_000, '1h': 150_000, '6h': 900_000, '24h': 4_000_000 }, 205, { '5m': 0.1, '1h': -0.2, '6h': 0.5, '24h': 1.5 });
    tokens.set(TSLA, { '5m': 8_000, '1h': 90_000, '6h': 1_000_000, '24h': 6_000_000 }, 366, { '5m': -0.3, '1h': 0.4, '6h': -1, '24h': 2.5 });
    await refreshTokenMarkets(ctx, tokens, 5);
    return { ctx, provider, tokens, p1, p2, p3 };
  }

  it('the tick refreshes headline (Jupiter) and pools, and recomputes eligible pool totals', async () => {
    const { ctx, provider, p1 } = await withPools();
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = 0`).run();
    await env.DB.prepare(`UPDATE token_market_state SET next_refresh_at = 0`).run();
    provider.marketByPool.set(p1.address, { ...p1, market: market({ '5m': 9999, '1h': 1, '24h': 1 }) });
    const res = await runMarketTick(ctx);
    expect(res['headline']).toMatchObject({ updated: 2, missing: 1 }); // GOLD unknown to the fake Jupiter
    expect((res['geckoterminal'] as { refresh: unknown }).refresh).toMatchObject({ updated: 3 });
    const s = await env.DB.prepare(`SELECT volume_5m FROM asset_market_summary WHERE mint = ?1`).bind(TTWO).first<{ volume_5m: number }>();
    expect(s?.volume_5m).toBe(9999 + 3100);
  });

  it('an outage keeps the last known state, records the failure and marks data stale (req 11)', async () => {
    const { ctx, provider, tokens } = await withPools();
    // Pool provider outage
    const before = await env.DB.prepare(`SELECT * FROM pool_market_state ORDER BY pool_address`).all();
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = 0`).run();
    provider.failWith = new ProviderError('market:geckoterminal HTTP 503', 'market:geckoterminal', 503);
    await refreshMarkets(ctx, provider, 3);
    expect((await env.DB.prepare(`SELECT * FROM pool_market_state ORDER BY pool_address`).all()).results).toEqual(before.results);
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'market:geckoterminal'`).first()).toMatchObject({ status: 'failing' });

    // Headline provider outage
    const tokenBefore = await env.DB.prepare(`SELECT * FROM token_market_state ORDER BY mint`).all();
    await env.DB.prepare(`UPDATE token_market_state SET next_refresh_at = 0`).run();
    tokens.failWith = new ProviderError('market:jupiter HTTP 503', 'market:jupiter', 503);
    const r = await refreshTokenMarkets(ctx, tokens, 2);
    expect(r.stopped).toBe('error');
    const tokenAfter = await env.DB.prepare(`SELECT * FROM token_market_state ORDER BY mint`).all();
    expect(tokenAfter.results.map((x) => (x as { volume_24h: number }).volume_24h)).toEqual(tokenBefore.results.map((x) => (x as { volume_24h: number }).volume_24h));
    const jrow = await env.DB.prepare(`SELECT * FROM source_sync_state WHERE source_id = 'market:jupiter'`).first();
    expect(jrow, JSON.stringify(jrow)).toMatchObject({ status: 'degraded' });

    // Time passes with no successful refresh: values still shown, flagged stale.
    await env.DB.prepare(`UPDATE token_market_state SET captured_at = captured_at - 3600000`).run();
    await env.DB.prepare(`UPDATE source_sync_state SET last_success = last_success - 3600000 WHERE source_id = 'market:jupiter'`).run();
    await env.DB.prepare(`UPDATE pool_market_state SET captured_at = captured_at - 3600000`).run();
    const list = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(list.marketDataStale).toBe(true);
    const ttwo = list.items.find((a) => a.mint === TTWO)!;
    expect(ttwo.stale).toBe(true);
    expect(ttwo.volume).toBe(4_000_000);
    const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(pools.pools.every((p) => p.stale)).toBe(true);
    expect((await api<StatusResponse>('/api/status')).marketData.stale).toBe(true);
  });

  it('the global timeframe drives headline volume, change, sorting and pool order (req 2, 10, 11, 14)', async () => {
    await withPools();
    const h1 = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(h1.items.map((a) => a.symbol)).toEqual(['TTWO', 'TSLAx']);
    expect(h1.items[0]).toMatchObject({ volume: 150_000, priceChange: -0.2, priceUsd: 205 });
    expect(h1.totalVolume).toBe(240_000);
    const m5 = await api<AssetListResponse>('/api/assets?timeframe=5m');
    expect(m5.items.map((a) => a.symbol)).toEqual(['TSLAx', 'TTWO']);
    expect(m5.items[1]).toMatchObject({ volume: 5_000, priceChange: 0.1 });
    const d24 = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(d24.items[0]).toMatchObject({ symbol: 'TSLAx', volume: 6_000_000, priceChange: 2.5 });
    // The headline is token-level; the eligible pool sum is reported separately and need not match.
    expect(d24.items.find((a) => a.symbol === 'TTWO')).toMatchObject({ volume: 4_000_000, poolVolume: 5_100_000 });

    const p5 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=5m`);
    expect(p5.pools.map((p) => p.dexId)).toEqual(['meteora', 'raydium-clmm']);
    expect(p5.totalVolume).toBe(6700);
    const p24 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(p24.pools.map((p) => p.dexId)).toEqual(['raydium-clmm', 'meteora']);
    expect(p24.totalVolume).toBe(5_100_000);
  });

  it('API filters: issuer, type, dex, status, search, markets (req 12)', async () => {
    await withPools();
    expect((await api<AssetListResponse>('/api/assets?issuer=backpack')).items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect((await api<AssetListResponse>('/api/assets?dex=meteora')).items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect((await api<AssetListResponse>('/api/assets?search=tesla')).items.map((a) => a.symbol)).toEqual(['TSLAx']);
    expect((await api<AssetListResponse>('/api/assets?type=commodity')).total).toBe(0); // GOLD has no eligible pool
    expect((await api<AssetListResponse>('/api/assets?type=commodity&markets=all')).items.map((a) => a.symbol)).toEqual(['GOLDT']);
    expect((await api<AssetListResponse>('/api/assets?status=corroborated&markets=all')).items.map((a) => a.status)).toEqual(['corroborated']);
    expect((await api<AssetListResponse>('/api/assets?sort=symbol&direction=asc&markets=all')).items.map((a) => a.symbol)).toEqual(['GOLDT', 'TSLAx', 'TTWO']);
    const ttwo = (await api<AssetListResponse>('/api/assets?timeframe=24h')).items.find((a) => a.symbol === 'TTWO')!;
    expect(ttwo.dexes.map((d) => d.dexId)).toEqual(['raydium-clmm', 'meteora']);
  });

  it('API validation rejects bad input and caps sizes', async () => {
    for (const path of ['/api/assets?timeframe=7d', '/api/assets?limit=5000', '/api/assets?sort=drop', '/api/assets?dex=%27;DROP', '/api/assets/not-a-mint/pools']) {
      const res = await app.request(path, {}, env);
      expect(res.status, path).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe('invalid_request');
    }
    expect((await app.request('/api/assets', { method: 'POST' }, env)).status).toBe(405);
    expect((await app.request('/api/admin/jobs/market-tick', { method: 'POST' }, env)).status).toBe(404); // no ADMIN_TOKEN
    expect((await app.request('/api/nope', {}, env)).status).toBe(404);
  });

  it('maintenance route requires the bearer token when configured', async () => {
    const withToken = { ...env, ADMIN_TOKEN: 'correct-horse' };
    const post = (auth?: string) =>
      app.request('/api/admin/jobs/housekeeping', { method: 'POST', headers: auth ? { authorization: auth } : {} }, withToken);
    expect((await post()).status).toBe(401);
    expect((await post('Bearer wrong')).status).toBe(401);
    const ok = await post('Bearer correct-horse');
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ job: 'housekeeping', ok: true });
  });
});

describe('Meteora enrichment persisted on the pool (req 16)', () => {
  it('attaches DLMM bin step from the Data API to the stored pool and the API view', async () => {
    const provider = new FakeMarketProvider();
    const { ctx: base } = await seedUniverse();
    const address = 'F1mbBZYKXGFx5nraY3cK4RgNR5EuShntQ8xDKDD5HY1z';
    const fixture = { ...meteoraPool, address, token_x: { ...meteoraPool.token_x, address: TTWO } };
    const ctx = {
      ...base,
      market: () => provider,
      enrichers: [meteoraDlmmEnrichment],
      http: testContext({ fetchFn: fetchFrom({ [`https://dlmm.datapi.meteora.ag/pools/${address}`]: () => new Response(JSON.stringify(fixture)) }) }).http,
    };
    await ingestPools(
      ctx,
      [
        pool(address, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 1 })),
        pool(addr('ray'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-clmm', market({ '1h': 1 })),
      ],
      { via: 'reconciliation' },
    );
    const stats = await enrichPools(ctx, { limit: 10, includeRefresh: false });
    expect(stats[0]).toMatchObject({ provider: 'dex:meteora-dlmm', ok: 1, errors: 0 });
    const row = await env.DB.prepare(`SELECT pool_type, bin_step FROM pools WHERE address = ?1`).bind(address).first();
    expect(row).toMatchObject({ pool_type: 'DLMM', bin_step: meteoraPool.pool_config.bin_step });
    expect(await env.DB.prepare(`SELECT bin_step FROM pools WHERE address = ?1`).bind(addr('ray')).first()).toMatchObject({ bin_step: null });
    const view = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools`);
    const dlmm = view.pools.find((p) => p.address === address)!;
    expect(dlmm.enrichment).toMatchObject({ poolType: 'DLMM', binStep: meteoraPool.pool_config.bin_step });
    expect(dlmm.enrichment?.summary).toContain(`DLMM · Bin ${meteoraPool.pool_config.bin_step}`);
    expect(view.pools.find((p) => p.dexId === 'raydium-clmm')?.enrichment).toBeNull();
  });
});

describe('candidates API', () => {
  it('lists candidates separately from the main scanner (req 17)', async () => {
    const { ctx } = await seedUniverse();
    const mint = addr('newstock');
    await ingestPools(ctx, [pool(addr('p-new'), { mint, symbol: 'ACMEx', name: 'Acme Corp xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 3 }))], {
      via: 'new_pool_feed',
    });
    const c = await api<CandidateListResponse>('/api/candidates');
    expect(c.items.map((x) => x.mint)).toContain(mint);
    expect(c.items.find((x) => x.mint === mint)).toMatchObject({ sourceDex: 'raydium', sourcePool: addr('p-new'), status: 'candidate' });
    const main = await api<AssetListResponse>('/api/assets?markets=all');
    expect(main.items.map((a) => a.mint)).not.toContain(mint);
  });
});
