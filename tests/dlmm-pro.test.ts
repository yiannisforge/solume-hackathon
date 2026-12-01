import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetPoolsResponse, AssetListResponse } from '../src/shared/api-types';
import { dexFamily } from '../src/shared/eligibility';
import { nativePoolLink } from '../src/shared/pools';
import { liveSourceFor } from '../src/worker/live/core';
import { meteoraDlmmEnrichment } from '../src/worker/providers/dex/meteora';
import { DLMM_PRO, fetchHistoryWindows, fetchMeteoraPool, meteoraProPoolSource } from '../src/worker/providers/pools/meteora-pools';
import { discoverFreePools } from '../src/worker/services/free-pools';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { addr, dexApis, historyBuckets, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext, WSOL } from './helpers';
import raw from './fixtures/meteora-dlmm-pro-pool.json';

beforeEach(resetDb);

describe('Meteora DLMM Pro', () => {
  it('reads a real Pro API pool with ticks and native LP fees, separately from protocol and limit-order fees', async () => {
    const ctx = testContext({ fetchFn: dexApis({ pro: { [raw.token_x.address]: [raw] } }) });
    const p = await fetchMeteoraPool(ctx.http, DLMM_PRO, raw.address, Date.now());
    expect(p?.dexId).toBe('meteora-dlmm-pro');
    expect(dexFamily(p!.dexId)).toBe('meteora');
    expect(p?.enrichment).toMatchObject({ poolType: 'DLMM Pro', binStep: null, feeInfo: { tickSpacing: raw.pool_config.tick_spacing, feeRatePct: raw.pool_config.base_fee_pct, feeModel: 'dynamic' } });
    expect(p?.market?.fees?.['1h']).toEqual({ usd: raw.fees['1h'], estimated: false });
    expect(p?.market?.volume['5m']).toBeNull();
    expect(nativePoolLink(p!.dexId, raw.address)?.url).toBe(`https://app.meteora.ag/dlmm-pro/${raw.address}`);
    expect(meteoraDlmmEnrichment.supports({ network: 'solana', address: raw.address, dexId: p!.dexId, baseMint: raw.token_x.address, quoteMint: raw.token_y.address })).toBe(false);
    expect(liveSourceFor(p!.dexId)?.id).toBe(DLMM_PRO.id);
  });

  it('uses the native history endpoint for every short window; never counts protocol or limit-order fees', async () => {
    const now = Date.now();
    const calls: string[] = [];
    const ctx = testContext({ fetchFn: dexApis({ history: { [raw.address]: historyBuckets(now, { volume: 100, fees: 0.5 }).map(b => ({ ...b, limit_order_fees: 900 })) } }, calls) });
    const w = await fetchHistoryWindows(ctx.http, DLMM_PRO, raw.address, now);
    expect(w.m5).toMatchObject({ volume: 100, fees: 0.5 });
    expect(w.m15).toMatchObject({ volume: 300, fees: 1.5 });
    expect(w.m30).toMatchObject({ volume: 600, fees: 3 });
    expect(w.h6).toMatchObject({ volume: 7200, fees: 36 });
    expect(calls[0]).toContain('dlmm-pro.datapi.meteora.ag');
  });

  it('discovers eligible Pro pools via both mint sides, stores structural metadata and exposes the live pool', async () => {
    const m = addr('RWA-pro'), address = addr('pro-eligible'), nonEligible = addr('pro-alt-quote'), blocked = addr('pro-blacklisted');
    const now = Date.now();
    const assetToken = { ...raw.token_y, address: m, symbol: 'RWAx', name: 'RWAx' };
    const p = { ...raw, address, token_x: { ...raw.token_x, address: WSOL }, token_y: assetToken, name: 'SOL-RWAx', tvl: 10000, volume: { ...raw.volume, '1h': 2000, '24h': 10000 }, fees: { ...raw.fees, '1h': 2, '24h': 10 } };
    const script = { pro: { [m]: [p, { ...p, address: nonEligible, token_x: { ...p.token_x, address: addr('not-usdc-or-sol') } }, { ...p, address: blocked, is_blacklisted: true }] }, history: { [address]: historyBuckets(now, { volume: 100, fees: 0.5 }) } };
    const calls: string[] = [];
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(m, 'RWAx')])], poolSources: [meteoraProPoolSource], fetchFn: dexApis(script, calls), now: () => now });
    await syncRwaSources(ctx);
    await discoverFreePools(ctx, { maxAssets: 80, deadline: now + 60_000, spacingMs: 0 });
    const rows = await env.DB.prepare('SELECT address, dex_id, pool_type, bin_step, quote_kind FROM pools WHERE rwa_mint=?').bind(m).all();
    expect(rows.results).toEqual([{ address, dex_id: 'meteora-dlmm-pro', pool_type: 'DLMM Pro', bin_step: null, quote_kind: 'SOL' }]);
    const core = liveCore({ fetchFn: dexApis(script, calls), now: () => now });
    const api = testApp(core);
    const res = await api<AssetPoolsResponse>(`/api/assets/${m}/pools?timeframe=5m`);
    expect(res.pools).toHaveLength(1);
    expect(res.pools[0]).toMatchObject({ address, family: 'meteora', quoteKind: 'SOL', pair: 'RWAx / SOL', volumes: { '5m': 100, '1h': 2000 }, enrichment: { poolType: 'DLMM Pro', binStep: null, tickSpacing: raw.pool_config.tick_spacing } });
    expect(res.pools[0]?.links).toContainEqual({ label: 'Meteora', url: `https://app.meteora.ag/dlmm-pro/${address}`, native: true });
    const listed = await api<AssetListResponse>('/api/assets?timeframe=1h&quote=sol');
    expect(listed.items.some(a => a.mint === m)).toBe(true);
    expect(calls.some(c => c.includes('dlmm-pro.datapi.meteora.ag') && c.includes('volume/history'))).toBe(true);
  });
});
