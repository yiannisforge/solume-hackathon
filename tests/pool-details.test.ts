import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, PoolView } from '../src/shared/api-types';
import type { Timeframe } from '../src/shared/domain';
import { displayPair } from '../src/shared/eligibility';
import { dexInfoSummary, estimateLpFees, nativePoolLink, poolFees, poolLinks } from '../src/shared/pools';
import { PoolHead, PoolRow } from '../src/frontend/components/PoolRows';
import { StatusBadge } from '../src/frontend/components/common';
import { poolIdentityStatement } from '../src/worker/db/pools';
import { meteoraFees, normalizeMeteoraPool } from '../src/worker/providers/pools/meteora-pools';
import { normalizeOrcaPool, orcaPoolSource } from '../src/worker/providers/pools/orca-pools';
import { normalizeRaydiumPool } from '../src/worker/providers/pools/raydium-pools';
import { discoverFreePools, refreshFreePools } from '../src/worker/services/free-pools';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import orcaPools from './fixtures/orca-pools.json';
import raydiumPools from './fixtures/raydium-pools-mint.json';
import { FakeTokenProvider, USDC, WSOL, addr, dexApis, fetchFrom, liveCore, market, pool, raydiumPoolJson, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

const MSFTX = 'XspzcW1PRtgf6Wj92HCiZdjzKCyFekVD8P5Ueh3dRMX';
const BABA = 'BABANGA4JE7Kkam4nTrALAwAVgsNJUuFJnnkF7S16BZp';
const PLTRX = 'XsoBhf2ufR8fTyNSjqfU71DYGaE6Z3SUGAidpzriAA4';
/** API without live data (structure only): enough for labels and NEW POOL. */
const api = testApp(liveCore());
const orca = (orcaPools as { data: Record<string, unknown>[] }).data;
const raydium = (raydiumPools as { data: { data: Record<string, unknown>[] } }).data.data;

beforeEach(resetDb);

async function seedAssets(...assets: [string, string][]) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', assets.map(([m, s]) => rwaAsset(m, s)))] });
  await syncRwaSources(ctx);
  return ctx;
}

describe('pair normalisation by exact mint (MSFTx "SOL / SOL")', () => {
  it('labels the asset from its own mint and WSOL as SOL, whatever the pool-side symbols say', () => {
    // Raydium lists the pool WSOL / MSFTx; a corrupted row carried "SOL" on the MSFTx side.
    const corrupted = { baseMint: WSOL, quoteMint: MSFTX, baseSymbol: 'WSOL', quoteSymbol: 'SOL' };
    expect(displayPair(corrupted, MSFTX, 'MSFTx')).toBe('MSFTx / SOL');
    // Without the asset's own symbol it still never prints SOL for a non-SOL mint.
    expect(displayPair(corrupted, MSFTX)).not.toContain('SOL / SOL');
    expect(displayPair({ baseMint: MSFTX, quoteMint: WSOL, baseSymbol: 'MSFTx', quoteSymbol: 'WSOL' }, MSFTX)).toBe('MSFTx / SOL');
  });

  it('sources with opposite side order never cross-wire symbols or prices', async () => {
    const ctx = await seedAssets([MSFTX, 'MSFTx']);
    const address = addr('msftx-wsol');
    // 1) Raydium: WSOL is mintA (base).
    await ingestPools(ctx, [pool(address, { mint: WSOL, symbol: 'WSOL' }, { mint: MSFTX, symbol: 'MSFTx' }, 'raydium-clmm', market({ '24h': 5_000 }, { basePriceUsd: null, quotePriceUsd: null }))], {
      via: 'reconciliation',
    });
    // 2) Another source: same pool, MSFTx as base, priced at $520, SOL at $150.
    await ingestPools(ctx, [pool(address, { mint: MSFTX, symbol: 'MSFTx' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-clmm', market({ '24h': 6_000 }, { basePriceUsd: 520, quotePriceUsd: 150 }))], {
      via: 'reconciliation',
    });
    // 3) A refresh of the same pool in that orientation.
    await poolIdentityStatement(env.DB, pool(address, { mint: MSFTX, symbol: 'MSFTx' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-clmm', null), Date.now()).run();

    const row = await env.DB.prepare(`SELECT base_mint, quote_mint, base_symbol, quote_symbol FROM pools WHERE address = ?1`).bind(address).first();
    expect(row).toEqual({ base_mint: WSOL, quote_mint: MSFTX, base_symbol: 'SOL', quote_symbol: 'MSFTx' });
    const state = await env.DB.prepare(`SELECT base_price_usd, quote_price_usd, change_1h FROM pool_market_state WHERE pool_address = ?1`).bind(address).first();
    expect(state).toEqual({ base_price_usd: 150, quote_price_usd: 520, change_1h: null }); // re-oriented; side-specific change dropped

    // Live (Raydium lists it WSOL / MSFTx): the asset is the quote side; the label is by exact mint.
    const live = testApp(liveCore({ fetchFn: dexApis({ raydium: [raydiumPoolJson({ id: address, mintA: WSOL, symA: 'WSOL', mintB: MSFTX, symB: 'MSFTx', feeRate: 0.0025, dayVolume: 6_000 })] }) }));
    const res = await live<AssetPoolsResponse>(`/api/assets/${MSFTX}/pools?timeframe=24h`);
    expect(res.pools[0]).toMatchObject({ pair: 'MSFTx / SOL', quoteKind: 'SOL', volumes: { '24h': 6_000 } });

    // Even a row corrupted before the fix renders correctly (labels come from the asset's own record).
    await env.DB.prepare(`UPDATE pools SET quote_symbol = 'SOL' WHERE address = ?1`).bind(address).run();
    expect((await live<AssetPoolsResponse>(`/api/assets/${MSFTX}/pools?timeframe=24h`)).pools[0]!.pair).toBe('MSFTx / SOL');
  });
});

describe('DEX enrichment (Raydium, Orca, Meteora)', () => {
  it('Raydium: CLMM pool type, tick spacing, fixed fee rate and reported 24h fees', () => {
    const raw = raydium[0]!;
    const p = normalizeRaydiumPool(raw, 1)!;
    expect(p.enrichment).toMatchObject({ poolType: 'CLMM', feeInfo: { feeRatePct: 0.6, feeModel: 'fixed', variableFee: null, tickSpacing: 60 } });
    expect(p.market?.fees?.['24h']).toEqual({ usd: (raw['day'] as { volumeFee: number }).volumeFee, estimated: false });
    const cpmm = raydium.map((r) => normalizeRaydiumPool(r, 1)!).find((r) => r.dexId === 'raydium-cpmm')!;
    expect(cpmm.enrichment).toMatchObject({ poolType: 'CPMM', feeInfo: { tickSpacing: null } });
    // A dynamic-fee pool keeps Raydium's reported 24h fees (actual dynamic fees) but is never rate-estimated.
    const dynamic = normalizeRaydiumPool({ ...raw, hasDynamicFee: true }, 1)!;
    expect(dynamic.enrichment?.feeInfo).toMatchObject({ feeModel: 'dynamic', variableFee: 'dynamic' });
    expect(dynamic.market?.fees).toEqual({ '24h': { usd: (raw['day'] as { volumeFee: number }).volumeFee, estimated: false } });
    // A LaunchLab-migrated pool keeps its 24h trade-fee figure (the API's volumeFee is the trade-fee bucket, creator fee excluded)
    // and its LP share, but the swapper's feeRate (trade + creator) is never used as a fixed LP-fee rate.
    const launch = normalizeRaydiumPool({ ...raw, launchMigratePool: true }, 1)!;
    expect(launch.market?.fees).toEqual({ '24h': { usd: (raw['day'] as { volumeFee: number }).volumeFee, estimated: false } });
    expect(launch.enrichment?.feeInfo).toMatchObject({ lpFeeShare: 0.84, feeModel: null });
  });

  it('Orca: Whirlpool tick spacing and fee tier; adaptive pools keep only reported fees', () => {
    const [adaptive, fixed, solFirst] = orca.map((r) => normalizeOrcaPool(r, 1)!);
    expect(adaptive!.enrichment).toMatchObject({ poolType: 'Whirlpool', feeInfo: { feeRatePct: 0.3, feeModel: 'dynamic', variableFee: 'adaptive', tickSpacing: 64 } });
    expect(adaptive!.market?.fees?.['24h']).toEqual({ usd: Number((orca[0]!['stats'] as Record<string, { fees: string }>)['24h']!.fees), estimated: false });
    expect(adaptive!.market?.volume).toMatchObject({ '5m': null, '15m': null, '30m': null, '1h': null, '6h': null });
    expect(fixed!.enrichment?.feeInfo).toMatchObject({ feeRatePct: 0.16, feeModel: 'fixed', variableFee: null });
    // Orca lists SOL first for SOL/PLTRx; sides are taken by mint, USD price only from a USDC side.
    expect(solFirst).toMatchObject({ base: { mint: WSOL }, quote: { mint: PLTRX } });
    expect(solFirst!.market?.basePriceUsd).toBeNull();
    expect(dexInfoSummary({ poolType: 'Whirlpool', binStep: null, tickSpacing: 64, feeRatePct: 0.3, variableFee: 'adaptive' })).toBe('Whirlpool · Tick 64 · 0.30% + adaptive');
    // Orca reports null for a window with no trades: that is 0 volume and 0 fees, not unknown.
    const idle = normalizeOrcaPool({ ...orca[0]!, stats: { '24h': { volume: null, fees: null } } }, 1)!;
    expect(idle.market?.volume['24h']).toBe(0);
    expect(idle.market?.fees?.['24h']).toEqual({ usd: 0, estimated: false });
  });

  it('Meteora DLMM: reported 1h/24h fees; 5m/6h volume AND fees from the history buckets (actual collected fees, never volume × rate)', () => {
    const windows = { m5: { volume: 1_000, fees: 0.37, start: 1_792_000_000, end: 1_792_000_300 }, m15: null, m30: null, h6: { volume: 20_000, fees: 7.9, start: 1_791_978_700, end: 1_792_000_300, buckets: 72 } };
    const p = normalizeMeteoraPool(meteoraPool as never, 1, windows);
    const f = meteoraPool as { fees: Record<string, number> };
    expect(p.market?.fees?.['1h']).toEqual({ usd: f.fees['1h'], estimated: false });
    expect(p.market?.fees?.['24h']).toEqual({ usd: f.fees['24h'], estimated: false });
    expect(p.market?.volume).toMatchObject({ '5m': 1_000, '6h': 20_000 });
    expect(p.market?.fees?.['5m']).toEqual({ usd: 0.37, estimated: false }); // collected in that bucket, not 1_000 × the configured rate
    expect(p.market?.fees?.['6h']).toEqual({ usd: 7.9, estimated: false });
    expect(p.market?.windows).toEqual({ '5m': { start: 1_792_000_000, end: 1_792_000_300, buckets: 1, partial: false }, '6h': { start: 1_791_978_700, end: 1_792_000_300, buckets: 72, partial: true } });
    // Without history there is no 5m / 6h figure at all for a dynamic-fee pool (nothing is estimated).
    const none = normalizeMeteoraPool(meteoraPool as never, 1, undefined);
    expect(none.market?.volume['5m']).toBeNull();
    expect(none.market?.fees?.['5m']).toBeUndefined();
    expect(none.market?.fees?.['6h']).toBeUndefined();
    // No volume means no fees (exact, not an estimate).
    expect(meteoraFees(meteoraPool as never, { '5m': 0, '15m': null, '30m': null, '1h': 5, '6h': null, '24h': 9 })?.['5m']).toEqual({ usd: 0, estimated: false });
    expect(p.enrichment).toMatchObject({ poolType: 'DLMM', binStep: (meteoraPool as { pool_config: { bin_step: number } }).pool_config.bin_step, feeInfo: { feeModel: 'dynamic' } });
    expect(dexInfoSummary({ poolType: 'DLMM', binStep: 10, tickSpacing: null, feeRatePct: 0.1, variableFee: 'dynamic' })).toBe('DLMM · Bin 10 · 0.10%');
  });
});

describe('pool fees per timeframe', () => {
  const vols = { '5m': 100, '15m': null, '30m': null, '1h': 1_000, '6h': 5_000, '24h': 20_000 };
  it('reported fees win, unchanged; a fixed-rate pool with a volume gets the labelled ≈ estimate × its LP share; dynamic, unknown and share-less stay —', () => {
    const none = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };
    const fixed = poolFees({ '24h': { usd: 49, estimated: false } }, vols, { kind: 'fixed', ratePct: 0.25 }, 0.5);
    expect(fixed).toEqual({ '5m': { usd: 0.125, estimated: true }, '15m': null, '30m': null, '1h': { usd: 1.25, estimated: true }, '6h': { usd: 6.25, estimated: true }, '24h': { usd: 49, estimated: false } });
    const dynamic = poolFees({ '24h': { usd: 60, estimated: false } }, vols, { kind: 'dynamic', ratePct: 0.3 }, 0.5);
    expect(dynamic).toEqual({ ...none, '24h': { usd: 60, estimated: false } });
    expect(poolFees(null, vols, null, 0.5)).toEqual(none);
    expect(poolFees(null, { ...vols, '1h': null }, { kind: 'fixed', ratePct: 0.25 }, 0.5)['1h']).toBeNull();
    // An unknown LP share: no estimate rather than an overstated one (the LP Score gives none either).
    expect(poolFees(null, vols, { kind: 'fixed', ratePct: 0.25 }, null)).toEqual(none);
    expect(poolFees({ '24h': { usd: 49, estimated: false } }, vols, { kind: 'fixed', ratePct: 0.25 }, null)).toEqual({ ...none, '24h': { usd: 49, estimated: false } });
    // The one estimate function behind the row and the score.
    expect(estimateLpFees(1_000, { kind: 'fixed', ratePct: 0.25 }, 0.5)).toEqual({ usd: 1.25, estimated: true });
    expect(estimateLpFees(1_000, { kind: 'dynamic', ratePct: 0.25 }, 0.5)).toBeNull();
    expect(estimateLpFees(1_000, { kind: 'fixed', ratePct: null }, 0.5)).toBeNull();
    expect(estimateLpFees(null, { kind: 'fixed', ratePct: 0.25 }, 0.5)).toBeNull();
  });

  it('end to end: Orca discovery stores DEX info; the live API serves reported fees for the timeframe', async () => {
    const ctx = await seedAssets([BABA, 'BABA']);
    const fetchFn = fetchFrom({ 'https://api.orca.so/v2/solana/pools?tokensBothOf=': () => Response.json({ data: orca.slice(0, 2), meta: {} }) });
    const tokens = new FakeTokenProvider();
    tokens.set(BABA, { '1h': 5_000, '24h': 120_000 });
    const run = testContext({ fetchFn, poolSources: [orcaPoolSource], tokens });
    await refreshTokenMarkets(run, tokens, 1);
    const d = await discoverFreePools(run, { maxAssets: 5, deadline: Date.now() + 60_000 });
    expect(d.poolsFound).toBe(2);
    const live = testApp(liveCore({ fetchFn: fetchFrom({ 'https://api.orca.so/v2/solana/pools?addresses=': () => Response.json({ data: orca.slice(0, 2), meta: {} }) }) }));
    const res = await live<AssetPoolsResponse>(`/api/assets/${BABA}/pools?timeframe=24h`);
    const [big, small] = res.pools;
    expect(big).toMatchObject({ dexName: 'Orca', pair: 'BABA / USDC', enrichment: { summary: 'Whirlpool · Tick 64 · 0.30% + adaptive' } });
    expect(big!.fees['24h']).toMatchObject({ estimated: false });
    expect(small!.feeModel).toEqual({ kind: 'fixed', ratePct: 0.16 });
    expect(big!.links.map((l) => l.label)).toEqual(['Orca', 'GMGN', 'DEX Screener', 'Solscan']);
    expect(big!.links[0]).toEqual({ label: 'Orca', url: `https://www.orca.so/pools/${big!.address}`, native: true });
    void ctx;
    // Adaptive pool at 1H: no reported figure, and never volume × rate.
    const h1 = await live<AssetPoolsResponse>(`/api/assets/${BABA}/pools?timeframe=1h`);
    expect(h1.pools.find((p) => p.address === big!.address)!.fees['1h']).toBeNull();

    // Background refresh through the batch endpoint.
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = 0`).run();
    const r = await refreshFreePools(
      testContext({ fetchFn: fetchFrom({ 'https://api.orca.so/v2/solana/pools?addresses=': () => Response.json({ data: orca.slice(0, 2), meta: {} }) }), poolSources: [orcaPoolSource] }),
      { maxPools: 10 },
    );
    expect(r.refreshed).toBe(2);
  });
});

describe('free-pool refresh scheduling and NEW POOL', () => {
  it('refreshes the most overdue pools first, so busy pools cannot starve quieter ones', async () => {
    const ctx = await seedAssets([BABA, 'BABA']);
    const busy = addr('busy');
    const quiet = addr('quiet');
    await ingestPools(
      ctx,
      [
        pool(busy, { mint: BABA, symbol: 'BABA' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '24h': 1_000_000 })),
        pool(quiet, { mint: BABA, symbol: 'BABA' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '24h': 500 })),
      ],
      { via: 'reconciliation' },
    );
    const now = Date.now();
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = ?2 WHERE address = ?1`).bind(busy, now - 5_000).run();
    await env.DB.prepare(`UPDATE pools SET next_market_refresh_at = ?2 WHERE address = ?1`).bind(quiet, now - 600_000).run();
    const asked: string[] = [];
    const source = {
      ...orcaPoolSource,
      refreshPools: async (pools: { address: string }[]) => {
        asked.push(...pools.map((p) => p.address));
        return [];
      },
    };
    await refreshFreePools(testContext({ poolSources: [source] }), { maxPools: 1 });
    expect(asked).toEqual([quiet]);
  });

  it('a newly added pool source does not flag existing pools (no creation time) as NEW POOL', async () => {
    const ctx = await seedAssets([BABA, 'BABA']);
    const tokens = new FakeTokenProvider();
    tokens.set(BABA, { '1h': 5_000, '24h': 120_000 });
    await refreshTokenMarkets(ctx, tokens, 1);
    // The asset was already scanned by the existing sources before Orca existed.
    await env.DB.prepare(`UPDATE assets SET free_pool_sync_at = ?2 WHERE mint = ?1`).bind(BABA, Date.now() - 7 * 3_600_000).run();
    const fetchFn = fetchFrom({ 'https://api.orca.so/v2/solana/pools?tokensBothOf=': () => Response.json({ data: orca.slice(0, 2), meta: {} }) });
    await discoverFreePools(testContext({ fetchFn, poolSources: [orcaPoolSource] }), { maxAssets: 5, deadline: Date.now() + 60_000 });
    const res = await api<AssetPoolsResponse>(`/api/assets/${BABA}/pools?timeframe=24h`);
    expect(res.pools).toHaveLength(2);
    expect(res.pools.every((p) => !p.isNew)).toBe(true);
  });

  it('NEW POOL = first eligible pool ever seen for the asset on that DEX, within 24 h', async () => {
    const ctx = await seedAssets([BABA, 'BABA']);
    const tokens = new FakeTokenProvider();
    tokens.set(BABA, { '1h': 5_000, '24h': 120_000 });
    await refreshTokenMarkets(ctx, tokens, 1);
    await env.DB.prepare(`UPDATE assets SET free_pool_sync_at = ?2 WHERE mint = ?1`).bind(BABA, Date.now() - 7 * 3_600_000).run();
    const created = (h: number) => ({ poolCreatedAt: Date.now() - h * 3_600_000, source: 'pools:test' });
    const meteoraOld = pool(addr('m-old'), { mint: BABA, symbol: 'BABA' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 900 }), created(24 * 40));
    const meteoraToday = pool(addr('m-today'), { mint: BABA, symbol: 'BABA' }, { mint: WSOL, symbol: 'SOL' }, 'meteora-damm-v2', market({ '24h': 900 }), created(1));
    const orcaToday = pool(addr('o-today'), { mint: BABA, symbol: 'BABA' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '24h': 900 }), created(1));
    const raydium34h = pool(addr('r-34h'), { mint: BABA, symbol: 'BABA' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 900 }), created(34));
    const source = { ...orcaPoolSource, id: 'pools:test', discoverEligiblePools: async () => [meteoraOld, meteoraToday, orcaToday, raydium34h] };
    await discoverFreePools(testContext({ poolSources: [source] }), { maxAssets: 5, deadline: Date.now() + 60_000 });
    const res = await api<AssetPoolsResponse>(`/api/assets/${BABA}/pools?timeframe=24h`);
    const isNew = (a: string) => res.pools.find((p) => p.address === a)?.isNew;
    expect(isNew(meteoraOld.address)).toBe(false); // created long ago: history
    expect(isNew(meteoraToday.address)).toBe(false); // BABA already had a Meteora pool (DLMM and DAMM v2 are one DEX)
    expect(isNew(orcaToday.address)).toBe(true); // first Orca pool for BABA, created 1 h ago
    expect(isNew(raydium34h.address)).toBe(false); // first Raydium pool, but 34 h old
    const list = await api<AssetListResponse>('/api/assets?new=1');
    expect(list.items.map((a) => a.mint)).toEqual([BABA]);
    expect(list.items[0]!.hasNewPool).toBe(true);

    // After 24 h the first Orca pool is no longer NEW.
    await env.DB.prepare(`UPDATE pools SET first_seen = first_seen - 90000000, pool_created_at = pool_created_at - 90000000`).run();
    const later = await api<AssetPoolsResponse>(`/api/assets/${BABA}/pools?timeframe=24h`);
    expect(later.pools.every((p) => !p.isNew)).toBe(true);
    expect((await api<AssetListResponse>('/api/assets?new=1')).items).toEqual([]);
  });
});

describe('direct DEX links', () => {
  const a = 'AmLoKiXopoFkyDMFeqxTcx7xH15zu4EvYhzwq7axybTQ';
  const mint = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo';
  it('Native DEX · GMGN · DEX Screener · Solscan; no GeckoTerminal', () => {
    expect(nativePoolLink('meteora', a)?.url).toBe(`https://app.meteora.ag/dlmm/${a}`);
    expect(nativePoolLink('meteora-damm-v2', a)?.url).toBe(`https://app.meteora.ag/dammv2/${a}`);
    expect(nativePoolLink('raydium-clmm', a)?.url).toBe(`https://raydium.io/clmm/create-position/?pool_id=${a}`);
    expect(nativePoolLink('raydium-cpmm', a)?.url).toBe(`https://raydium.io/liquidity/increase/?mode=add&pool_id=${a}`);
    expect(nativePoolLink('orca', a)?.url).toBe(`https://www.orca.so/pools/${a}`);
    expect(nativePoolLink('manifest', a)).toBeNull(); // no verified URL pattern: no guess
    expect(nativePoolLink('orca', 'not-an-address')).toBeNull();
    expect(poolLinks('orca', a, mint).map((l) => l.label)).toEqual(['Orca', 'GMGN', 'DEX Screener', 'Solscan']);
    expect(poolLinks('manifest', a, mint).map((l) => l.label)).toEqual(['GMGN', 'DEX Screener', 'Solscan']);
    // GMGN is the token chart for the exact verified mint; DEX Screener and Solscan the exact pool.
    expect(poolLinks('orca', a, mint)[1]!.url).toBe(`https://gmgn.ai/sol/token/${mint}`);
    expect(poolLinks('orca', a, mint)[2]!.url).toBe(`https://dexscreener.com/solana/${a}`);
    expect(poolLinks('orca', a, mint)[3]!.url).toBe(`https://solscan.io/account/${a}`);
    expect(JSON.stringify(poolLinks('meteora', a, mint))).not.toMatch(/gecko/i);
  });
});

const basePool: PoolView = {
  network: 'solana',
  address: 'CLu4kFM4nb67xrdN7vJnMxXXir8Z5hA4HJUzPFccXjsL',
  dexId: 'raydium-clmm',
  dexName: 'Raydium (CLMM)',
  family: 'raydium',
  familyName: 'Raydium',
  baseMint: MSFTX,
  quoteMint: USDC,
  pair: 'MSFTx / USDC',
  quoteKind: 'USDC',
  measured: true,
  liveAt: Date.now() - 43_000,
  volumes: { '5m': 100, '15m': null, '30m': null, '1h': 1_000, '6h': 5_000, '24h': 20_000 },
  fees: { '5m': { usd: 0.25, estimated: true }, '15m': null, '30m': null, '1h': null, '6h': null, '24h': { usd: 50, estimated: false } },
  onchain: [],
  warming: [],
  windowsDown: false,
  unverified: [],
  feeModel: { kind: 'fixed', ratePct: 0.25 },
  lpFeeShare: 0.84,
  windowSource: { '5m': 'onchain', '15m': null, '30m': null, '1h': 'onchain', '6h': 'onchain', '24h': 'api' },
  lp: null,
  lpReason: null,
  warmingObservedMs: {},
  retained: {},
  windows: null,
  priceUsd: 530,
  liquidityUsd: 40_000,
  poolCreatedAt: Date.now() - 86_400_000,
  isNew: true,
  enrichment: { source: 'pools:raydium', poolType: 'CLMM', binStep: null, tickSpacing: 60, feeRatePct: 0.25, variableFee: null, summary: 'CLMM · Tick 60 · 0.25%' },
  links: poolLinks('raydium-clmm', 'CLu4kFM4nb67xrdN7vJnMxXXir8Z5hA4HJUzPFccXjsL', MSFTX),
};

/** A pool block as the cards render it: column labels, then one row per pool. */
const PoolTable = ({ pools, timeframe, now }: { pools: PoolView[]; timeframe: Timeframe; now: number }) =>
  createElement('div', null, createElement(PoolHead, { timeframe, pools }), ...pools.map((pool) => createElement(PoolRow, { key: pool.address, pool, timeframe, now })));

describe('pool table and labels', () => {
  it('shows FEES beside VOLUME for the timeframe, Updated age, no First seen column, native link first', () => {
    const now = Date.now();
    const html = (tf: '5m' | '1h' | '24h', p: PoolView = { ...basePool, liveAt: now - 43_000 }) => renderToStaticMarkup(createElement(PoolTable, { pools: [p], timeframe: tf, now }));
    const h24 = html('24h');
    const headers = [...h24.matchAll(/role="columnheader"[^>]*>([^<]+)</g)].map((m) => m[1]);
    expect(headers).toEqual(['Pool', 'Volume', 'Fees', 'TVL', 'LP Score', 'Vol/TVL']); // six columns; links and freshness carry no header text
    expect(h24).not.toContain('First seen');
    expect(h24).toContain('$50'); // reported
    expect(html('5m')).toContain('≈&lt;$1'); // fixed-fee estimate, labelled
    expect(html('5m')).toContain('× the LP share of its fees (84%) — the same figure the LP Score uses');
    expect(html('1h')).toMatch(/Short-window data not currently monitored/); // — when the pool is outside the live observation set
    expect(h24).toContain('live · 43s'); // one freshness stamp per block, not a column
    // Venue + quote + type / fee on the row; tick spacing and the address in the tooltip.
    expect(h24).toContain('class="dex-tag dex-raydium"');
    expect(h24).toContain('class="pool-quote">USDC<');
    expect(h24).toContain('class="pool-detail">CLMM 0.25%<');
    expect(h24).toContain('CLMM · Tick 60 · 0.25%');
    expect(h24).toContain('tick spacing 60');
    expect(h24).not.toContain('>CLMM · Tick 60 · 0.25%<');
    // The native link is the Raydium logo (self-hosted), first among the links, same destination.
    expect(h24).toContain('href="https://raydium.io/clmm/create-position/?pool_id=CLu4kFM4nb67xrdN7vJnMxXXir8Z5hA4HJUzPFccXjsL"');
    expect(h24).toContain('src="/icons/raydium.png"');
    expect(h24).toContain('aria-label="Open on Raydium"');
    expect(h24).not.toMatch(/>Raydium<\/a>/);
    expect(h24.indexOf('/icons/raydium.png')).toBeLessThan(h24.indexOf('/icons/gmgn.svg'));
    const orca = html('24h', { ...basePool, liveAt: now - 43_000, family: 'orca', familyName: 'Orca', dexId: 'orca', dexName: 'Orca', links: [{ label: 'Orca', url: 'https://www.orca.so/pools/CLu4kFM4nb67xrdN7vJnMxXXir8Z5hA4HJUzPFccXjsL', native: true }, ...basePool.links.slice(1)] });
    expect(orca).toContain('href="https://www.orca.so/pools/CLu4kFM4nb67xrdN7vJnMxXXir8Z5hA4HJUzPFccXjsL"');
    expect(orca).toContain('src="/icons/orca.png"');
    expect(orca).toContain('aria-label="Open on Orca"');
    expect(orca).not.toMatch(/>Orca<\/a>/);
    expect(h24).not.toMatch(/gecko/i);
    expect(h24).toContain('First eligible pool for this asset on Raydium');
    // A value older than 60 s is the last valid one (its refresh is late or failing): still shown, marked stale…
    const late = html('24h', { ...basePool, liveAt: now - 61_000 });
    expect(late).toContain('$20.0k');
    expect(late).toContain('is-stale');
    // …and withdrawn after 15 minutes without a successful refresh: volume, fees, liquidity become —, structure stays.
    const old = html('24h', { ...basePool, liveAt: now - 16 * 60_000 });
    expect(old).not.toContain('$20.0k');
    expect(old).not.toContain('$50');
    expect(old).toContain('CLMM · Tick 60 · 0.25%');
    expect(old).toContain('Not refreshed within 15 minutes');
    // On-chain short windows: exact fees labelled as such; a warming window says so instead of —.
    const oc = { ...basePool, liveAt: now - 5_000, onchain: ['5m', '1h', '6h'] as Timeframe[], warming: ['6h'] as Timeframe[], volumes: { ...basePool.volumes, '6h': null }, fees: { ...basePool.fees, '1h': { usd: 2.5, estimated: false }, '6h': null } };
    expect(renderToStaticMarkup(createElement(PoolTable, { pools: [oc], timeframe: '1h', now }))).toContain("on-chain swap events: trade fees × the pool&#x27;s LP share (84%)");
    // Orca rows carry the exact emitted lp_fee: no share in the explanation.
    const exact = { ...oc, family: 'orca', familyName: 'Orca', dexId: 'orca', lpFeeShare: 0.87, lpFeeExact: ['5m', '1h', '6h'] as Timeframe[] };
    expect(renderToStaticMarkup(createElement(PoolTable, { pools: [exact], timeframe: '1h', now }))).toContain("the exact lp_fee emitted by each swap&#x27;s Traded event");
    const warm = renderToStaticMarkup(createElement(PoolTable, { pools: [oc], timeframe: '6h', now }));
    expect(warm).toContain('warming up');
    expect(warm).toContain('has not been fully observed yet');
  });

  it('Corroborated is shown as "Verified (independent)"', () => {
    const html = renderToStaticMarkup(createElement(StatusBadge, { status: 'corroborated' }));
    expect(html).toContain('Verified (independent)');
    expect(html).toContain('independent evidence');
    expect(renderToStaticMarkup(createElement(StatusBadge, { status: 'verified' }))).toContain('>Verified<');
  });
});
