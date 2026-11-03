import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, CandidateListResponse } from '../src/shared/api-types';
import { createApp } from '../src/worker/api/app';
import { runMarketTick } from '../src/worker/jobs/market-tick';
import { runReconcile } from '../src/worker/jobs/reconcile';
import type { NormalizedPool } from '../src/worker/providers/market/types';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { enrichPools } from '../src/worker/services/enrichment';
import { meteoraDlmmEnrichment } from '../src/worker/providers/dex/meteora';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  count,
  dexApis,
  liveCore,
  market,
  meteoraPoolJson,
  pool,
  raydiumPoolJson,
  resetDb,
  rwaAsset,
  staticPoolSource,
  staticSource,
  testApp,
  testContext,
} from './helpers';

const TTWO = addr('TTWO-mint');
const TSLA = addr('TSLA-mint');
const GOLD = addr('GOLD-mint');

// Raw app for validation / auth tests; data tests use testApp(liveCore(...)).
const app = createApp({ live: () => liveCore() });
const api = testApp(liveCore());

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
    const ctx = testContext();
    await ingestPools(ctx, [pool(addr('p-cand'), { mint, symbol: 'NVDAx', name: 'NVIDIA xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 10 }))], {
      via: 'reconciliation',
    });
    expect(await count('candidate_assets', "mint = ?1 AND status = 'candidate'", mint)).toBe(1);
    expect(await count('assets', 'mint = ?1', mint)).toBe(0); // heuristics never admit

    const withIssuer = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(mint, 'NVDAx')])] });
    await syncRwaSources(withIssuer);
    expect(await count('assets', "mint = ?1 AND verification_status = 'verified'", mint)).toBe(1);
    expect(await count('candidate_assets', "mint = ?1 AND status = 'promoted'", mint)).toBe(1);
  });
});

describe('pool discovery', () => {
  it('a new pool for an existing asset attaches to it, on any DEX (req 4, 5)', async () => {
    const { ctx } = await seedUniverse();
    const r = await ingestPools(ctx, [pool(addr('p1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'hyperdex-v9', market({ '1h': 1234 }))], {
      via: 'reconciliation',
    });
    expect(r.newPools).toBe(1);
    const row = await env.DB.prepare(`SELECT rwa_mint, dex_id, discovered_via, is_backfill FROM pools WHERE address = ?1`).bind(addr('p1')).first();
    expect(row).toMatchObject({ rwa_mint: TTWO, dex_id: 'hyperdex-v9', discovered_via: 'reconciliation', is_backfill: 0 });
    expect(await count('assets', 'mint = ?1 AND has_markets = 1', TTWO)).toBe(1);
  });

  it('the same pool from two sources (and two scans) is stored once (req 3)', async () => {
    const { ctx: base } = await seedUniverse();
    await env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, source, volume_24h, next_refresh_at) VALUES (?1, ?2, 'market:jupiter', 1000, 0)`).bind(TTWO, Date.now()).run();
    const p = pool(addr('p-dup'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 500 }));
    const other = pool(addr('p-other'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'orca', market({ '1h': 50 }));
    const a = staticPoolSource('pools:a', ['meteora'], new Map([[TTWO, [p]]]));
    const b = staticPoolSource('pools:b', ['orca'], new Map([[TTWO, [p, other]]]));
    const ctx = { ...base, poolSources: [a, b] };
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    await env.DB.prepare(`UPDATE assets SET free_pool_sync_at = 0`).run();
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect(await count('pools', 'address = ?1', addr('p-dup'))).toBe(1);
    expect(await count('pools', 'rwa_mint = ?1', TTWO)).toBe(2);
    const s = await env.DB.prepare(`SELECT pool_count FROM asset_market_summary WHERE mint = ?1`).bind(TTWO).first<{ pool_count: number }>();
    expect(s).toMatchObject({ pool_count: 2 });
  });

  it('a fake "AAPL" pool is never admitted to the universe (req 6)', async () => {
    const { ctx } = await seedUniverse();
    const fake = addr('fake-aapl');
    await ingestPools(ctx, [pool(addr('p-fake'), { mint: fake, symbol: 'AAPL', name: 'Apple' }, { mint: WSOL, symbol: 'SOL' }, 'pump-fun', market({ '1h': 99_999 }))], {
      via: 'reconciliation',
    });
    expect(await count('assets', 'mint = ?1', fake)).toBe(0);
    expect(await count('pools', 'address = ?1', addr('p-fake'))).toBe(0);
    const list = await api<AssetListResponse>('/api/assets?markets=all&search=AAPL');
    expect(list.items.map((a) => a.mint)).not.toContain(fake);
  });

  it('stablecoin quote sides never become assets or candidates (req 9)', async () => {
    const { ctx } = await seedUniverse();
    await ingestPools(ctx, [pool(addr('p-stable'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC', name: 'USD Coin' } as never, 'raydium', market({ '1h': 1 }))], {
      via: 'reconciliation',
    });
    expect(await count('assets', 'mint = ?1', USDC)).toBe(0);
    expect(await count('candidate_assets', 'mint = ?1', USDC)).toBe(0);
  });

  it('discovery survives one source failing and still lists the other sources (production regression)', async () => {
    const { ctx: base } = await seedUniverse();
    await env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, source, volume_24h, next_refresh_at) VALUES (?1, ?2, 'market:jupiter', 1000, 0)`).bind(TTWO, Date.now()).run();
    const ray = staticPoolSource('pools:raydium', ['raydium-clmm'], new Map([[TTWO, [pool(addr('r1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 4_000_000 }))]]]));
    const met = staticPoolSource('pools:meteora', ['meteora'], new Map([[TTWO, [pool(addr('m1'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 2_000_000 }))]]]), { failTimes: 1 });
    const stats = await runReconcile({ ...base, poolSources: [met, ray] }, { maxDurationMs: 5_000 });
    expect((stats['free'] as { errors: Record<string, number> }).errors).toEqual({ 'pools:meteora': 1 });
    expect(await count('pools', "rwa_mint = ?1 AND dex_id = 'raydium-clmm'", TTWO)).toBe(1);
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'pools:meteora'`).first()).toMatchObject({ status: 'failing' });
  });

  it('a pool created before Solume existed is found by discovery and not flagged NEW', async () => {
    const { ctx: base } = await seedUniverse();
    await env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, source, volume_24h, next_refresh_at) VALUES (?1, ?2, 'market:jupiter', 1000, 0)`).bind(TSLA, Date.now()).run();
    const byMint = new Map<string, NormalizedPool[]>([[TSLA, [pool(addr('old'), { mint: TSLA, symbol: 'TSLAx' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 10_000 }))]]]);
    const ctx = { ...base, poolSources: [staticPoolSource('pools:raydium', ['raydium-clmm', 'orca'], byMint)] };
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect(await env.DB.prepare(`SELECT is_backfill FROM pools WHERE address = ?1`).bind(addr('old')).first()).toMatchObject({ is_backfill: 1 });
    // A pool created minutes ago and found later IS new.
    byMint.set(TSLA, [...byMint.get(TSLA)!, pool(addr('fresh'), { mint: TSLA, symbol: 'TSLAx' }, { mint: WSOL, symbol: 'SOL' }, 'orca', market({ '24h': 5 }), { poolCreatedAt: Date.now() - 60_000 })]);
    await env.DB.prepare(`UPDATE assets SET free_pool_sync_at = 0`).run();
    await runReconcile(ctx, { maxDurationMs: 5_000 });
    expect(await env.DB.prepare(`SELECT is_backfill FROM pools WHERE address = ?1`).bind(addr('fresh')).first()).toMatchObject({ is_backfill: 0 });
  });
});

describe('background tick and live API', () => {
  /** TTWO: Meteora USDC + Raydium SOL pools; TSLA: Raydium USDC. Live sources serve the same pools. */
  async function withPools() {
    const tokens = new FakeTokenProvider();
    const { ctx: base } = await seedUniverse();
    const ctx = { ...base, tokenMarket: () => tokens };
    const p1 = pool(addr('ttwo-meteora'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 2_000_000 }));
    const p2 = pool(addr('ttwo-raydium'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'WSOL' }, 'raydium-clmm', market({ '24h': 3_100_000 }));
    const p3 = pool(addr('tsla-raydium'), { mint: TSLA, symbol: 'TSLAx' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 2_500_000 }));
    await ingestPools(ctx, [p1, p2, p3], { via: 'reconciliation' });
    await recomputeSummaries(ctx, [TTWO, TSLA]);
    // Headline (Jupiter token-level): TTWO leads on 1h, TSLA on 5m and 24h.
    tokens.set(TTWO, { '5m': 5_000, '1h': 150_000, '6h': 900_000, '24h': 4_000_000 }, 205, { '5m': 0.1, '1h': -0.2, '6h': 0.5, '24h': 1.5 });
    tokens.set(TSLA, { '5m': 8_000, '1h': 90_000, '6h': 1_000_000, '24h': 6_000_000 }, 366, { '5m': -0.3, '1h': 0.4, '6h': -1, '24h': 2.5 });
    await refreshTokenMarkets(ctx, tokens, 5);
    const fetchFn = dexApis({
      dlmm: { [TTWO]: [meteoraPoolJson({ address: p1.address, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 110_000, '24h': 2_000_000 } })] },
      raydium: [
        raydiumPoolJson({ id: p2.address, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 3_100_000 }),
        raydiumPoolJson({ id: p3.address, mintA: TSLA, symA: 'TSLAx', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 2_500_000 }),
      ],
    });
    return { ctx, tokens, p1, p2, p3, api: testApp(liveCore({ tokens, fetchFn })) };
  }

  it('the tick refreshes background pool state from free sources and fetches no token-market data (the central schedule does)', async () => {
    const { ctx, p1, tokens } = await withPools();
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = 0`).run();
    await env.DB.prepare(`UPDATE token_market_state SET next_refresh_at = 0`).run();
    const refreshed = { ...p1, market: market({ '24h': 1_234 }) };
    const batches = tokens.batches.length;
    const res = await runMarketTick({ ...ctx, poolSources: [staticPoolSource('pools:meteora', ['meteora'], new Map([[TTWO, [refreshed]]]))] });
    expect(res['headline']).toBeUndefined();
    expect(tokens.batches.length).toBe(batches); // no token-market request from the cron
    expect(res['freePools']).toMatchObject({ refreshed: 1 });
    expect(res['geckoterminal']).toBeUndefined();
    const s = await env.DB.prepare(`SELECT volume_24h FROM pool_market_state WHERE pool_address = ?1`).bind(p1.address).first<{ volume_24h: number }>();
    expect(s?.volume_24h).toBe(1_234);
  });

  it('the global timeframe drives headline volume, change, sorting and pool order (req 2, 10, 11, 14)', async () => {
    const { api } = await withPools();
    const h1 = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(h1.items.map((a) => a.symbol)).toEqual(['TTWO', 'TSLAx']);
    expect(h1.items[0]).toMatchObject({ volume: 150_000, priceChange: -0.2, priceUsd: 205 });
    expect(h1.totalVolume).toBe(240_000);
    const m5 = await api<AssetListResponse>('/api/assets?timeframe=5m');
    expect(m5.items.map((a) => a.symbol)).toEqual(['TSLAx', 'TTWO']);
    expect(m5.items[1]).toMatchObject({ volume: 5_000, priceChange: 0.1 });
    const d24 = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(d24.items[0]).toMatchObject({ symbol: 'TSLAx', volume: 6_000_000, priceChange: 2.5 });
    // Live eligible pool split at 24h: Raydium 3.1m vs Meteora 2.0m.
    expect(d24.items.find((a) => a.symbol === 'TTWO')!.split).toMatchObject({ status: 'ok', total: 5_100_000, top: { family: 'raydium' } });

    const p24 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(p24.pools.map((p) => p.dexId)).toEqual(['meteora', 'raydium-clmm']); // Meteora first
    expect(p24.pools.map((p) => p.volumes['24h'])).toEqual([2_000_000, 3_100_000]);
    const p1h = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(p1h.pools.find((p) => p.dexId === 'raydium-clmm')!.volumes['1h']).toBeNull(); // Raydium publishes 24h only
    expect(p1h.split).toMatchObject({ status: 'unavailable', reason: 'Raydium 1H short-window data not currently monitored' });
  });

  it('API filters: issuer, type, dex, status, search, markets (req 12)', async () => {
    const { api } = await withPools();
    expect((await api<AssetListResponse>('/api/assets?issuer=backpack')).items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect((await api<AssetListResponse>('/api/assets?dex=meteora')).items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect((await api<AssetListResponse>('/api/assets?search=tesla')).items.map((a) => a.symbol)).toEqual(['TSLAx']);
    expect((await api<AssetListResponse>('/api/assets?type=commodity')).total).toBe(0); // GOLD has no eligible pool
    expect((await api<AssetListResponse>('/api/assets?type=commodity&markets=all')).items.map((a) => a.symbol)).toEqual(['GOLDT']);
    expect((await api<AssetListResponse>('/api/assets?status=corroborated&markets=all')).items.map((a) => a.status)).toEqual(['corroborated']);
    expect((await api<AssetListResponse>('/api/assets?sort=symbol&direction=asc&markets=all')).items.map((a) => a.symbol)).toEqual(['GOLDT', 'TSLAx', 'TTWO']);
    const ttwo = (await api<AssetListResponse>('/api/assets?timeframe=24h')).items.find((a) => a.symbol === 'TTWO')!;
    expect(ttwo.dexes.map((d) => d.dexId).sort()).toEqual(['meteora', 'raydium-clmm']);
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
    const { ctx: base } = await seedUniverse();
    const address = 'F1mbBZYKXGFx5nraY3cK4RgNR5EuShntQ8xDKDD5HY1z';
    const fixture = { ...meteoraPool, address, token_x: { ...meteoraPool.token_x, address: TTWO } };
    const fetchFn = dexApis({ dlmm: { [TTWO]: [fixture] } });
    const ctx = { ...base, enrichers: [meteoraDlmmEnrichment], http: testContext({ fetchFn }).http };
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
    // The live DLMM list carries the same configuration; Raydium has no live answer here.
    const view = await testApp(liveCore({ fetchFn }))<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    const dlmm = view.pools.find((p) => p.address === address)!;
    expect(dlmm.enrichment).toMatchObject({ poolType: 'DLMM', binStep: meteoraPool.pool_config.bin_step });
    expect(dlmm.enrichment?.summary).toContain(`DLMM · Bin ${meteoraPool.pool_config.bin_step}`);
    expect(view.pools.find((p) => p.dexId === 'raydium-clmm')?.enrichment ?? null).toBeNull();
  });
});

describe('candidates API', () => {
  it('lists candidates separately from the main scanner (req 17)', async () => {
    const { ctx } = await seedUniverse();
    const mint = addr('newstock');
    await ingestPools(ctx, [pool(addr('p-new'), { mint, symbol: 'ACMEx', name: 'Acme Corp xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 3 }))], {
      via: 'reconciliation',
    });
    // Owner-only: the public site has no candidates page or endpoint any more.
    expect((await app.request('/api/candidates', {}, env)).status).toBe(404);
    const res = await app.request('/api/candidates', { headers: { authorization: 'Bearer owner' } }, { ...env, ADMIN_TOKEN: 'owner' });
    expect(res.status).toBe(200);
    const c = (await res.json()) as CandidateListResponse;
    expect(c.items.map((x) => x.mint)).toContain(mint);
    expect(c.items.find((x) => x.mint === mint)).toMatchObject({ sourceDex: 'raydium', sourcePool: addr('p-new'), status: 'candidate' });
    const main = await api<AssetListResponse>('/api/assets?markets=all');
    expect(main.items.map((a) => a.mint)).not.toContain(mint);
  });
});
