import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { poolLabel } from '../src/frontend/components/PoolRows';
import type { AssetPoolsResponse, AssetListResponse } from '../src/shared/api-types';
import { dexFamily } from '../src/shared/eligibility';
import { nativePoolLink } from '../src/shared/pools';
import { liveSourceFor } from '../src/worker/live/core';
import { meteoraDlmmEnrichment } from '../src/worker/providers/dex/meteora';
import { DLMM, DLMM_PRO, fetchHistoryWindows, fetchMeteoraPool, meteoraPoolSource, meteoraProPoolSource } from '../src/worker/providers/pools/meteora-pools';
import { discoverFreePools } from '../src/worker/services/free-pools';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { silentLogger } from '../src/worker/lib/log';
import { addr, dexApis, historyBuckets, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext, WSOL, type DexApiScript } from './helpers';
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

  // The pool endpoint's rolling `fees` include limit-order maker fees (`limit_order_fees`, "already included"); LP fees
  // are what is left. Measured on live pools: a window with limit-order fills only has fees = limit_order_fees.
  it('rolling 1H / 24H fees are LP fees: the limit-order maker fees Meteora includes are taken out, never below 0', async () => {
    const orders = { ...raw, fees: { ...raw.fees, '1h': 6, '24h': 100 }, limit_order_fees: { ...raw.limit_order_fees, '1h': 1.5, '24h': 20 }, protocol_fees: { ...raw.protocol_fees, '24h': 20 } };
    const p = await fetchMeteoraPool(testContext({ fetchFn: dexApis({ pro: { [raw.token_x.address]: [orders] } }) }).http, DLMM_PRO, raw.address, Date.now());
    expect(p?.market?.fees?.['1h']).toEqual({ usd: 4.5, estimated: false });
    expect(p?.market?.fees?.['24h']).toEqual({ usd: 80, estimated: false });
    // The observed LP share (LP ÷ (LP + protocol)) is of the LP fees too.
    expect(p?.enrichment?.metadata?.['lpFeeShare']).toBeCloseTo(0.8, 10);
    // Limit-order fills only: no LP fees at all. A figure below its own limit-order part is 0, not negative.
    const only = { ...raw, fees: { ...raw.fees, '1h': 0.25, '24h': 0.25 }, limit_order_fees: { ...raw.limit_order_fees, '1h': 0.25, '24h': 0.3 } };
    const q = await fetchMeteoraPool(testContext({ fetchFn: dexApis({ pro: { [raw.token_x.address]: [only] } }) }).http, DLMM_PRO, raw.address, Date.now());
    expect(q?.market?.fees?.['1h']).toEqual({ usd: 0, estimated: false });
    expect(q?.market?.fees?.['24h']).toEqual({ usd: 0, estimated: false });
    // DLMM and DAMM v2 report no such field and are read exactly as before, whatever a response carries.
    const dlmm = { ...orders, pool_config: { bin_step: 4, base_fee_pct: 0.04, max_fee_pct: 0, protocol_fee_pct: 5 } };
    const d = await fetchMeteoraPool(testContext({ fetchFn: dexApis({ dlmm: { [raw.token_x.address]: [dlmm] } }) }).http, DLMM, raw.address, Date.now());
    expect(d?.market?.fees?.['1h']).toEqual({ usd: 6, estimated: false });
    expect(d?.market?.fees?.['24h']).toEqual({ usd: 100, estimated: false });
  });

  it('a tick spacing that is not a positive whole number is left out; the pool is still read', async () => {
    for (const tick_spacing of [0, 2.5, -4]) {
      const odd = { ...raw, pool_config: { ...raw.pool_config, tick_spacing } };
      const p = await fetchMeteoraPool(testContext({ fetchFn: dexApis({ pro: { [raw.token_x.address]: [odd] } }) }).http, DLMM_PRO, raw.address, Date.now());
      expect(p?.market?.liquidityUsd).toBe(raw.tvl);
      expect(p?.enrichment).toMatchObject({ poolType: 'DLMM Pro', binStep: null, feeInfo: { tickSpacing: null, feeRatePct: raw.pool_config.base_fee_pct } });
    }
  });

  // History buckets carry the LP fees alone (limit-order maker fees beside them, protocol fees separately): summed as they are.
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
    const p = { ...raw, address, token_x: { ...raw.token_x, address: WSOL }, token_y: assetToken, name: 'SOL-RWAx', tvl: 10000, volume: { ...raw.volume, '1h': 2000, '24h': 10000 }, fees: { ...raw.fees, '1h': 2, '24h': 10 }, limit_order_fees: { ...raw.limit_order_fees, '1h': 0.5, '24h': 1 } };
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
    // Every timeframe's fee is LP fees: 1H / 24H less the limit-order maker fees, the bucket windows from the history.
    expect(res.pools[0]?.fees).toMatchObject({ '5m': { usd: 0.5, estimated: false }, '15m': { usd: 1.5, estimated: false }, '30m': { usd: 3, estimated: false }, '1h': { usd: 1.5, estimated: false }, '6h': { usd: 36, estimated: false }, '24h': { usd: 9, estimated: false } });
    expect(res.pools[0]?.enrichment?.summary).toBe('DLMM Pro · Tick 4 · 0.04% + dynamic');
    expect(res.pools[0]?.feeModel).toEqual({ kind: 'dynamic', ratePct: 0.04 });
    // The row label names the pool type and base fee; the tooltip says tick spacing (never a bin step).
    const label = poolLabel(res.pools[0]!);
    expect(label.detail).toBe('DLMM Pro 0.04% + dynamic');
    expect(label.tooltip).toContain('tick spacing 4');
    expect(label.tooltip).not.toContain('bin step');
    const listed = await api<AssetListResponse>('/api/assets?timeframe=1h&quote=sol');
    expect(listed.items.some(a => a.mint === m)).toBe(true);
    expect(calls.some(c => c.includes('dlmm-pro.datapi.meteora.ag') && c.includes('volume/history'))).toBe(true);
  });

  it('the About page says what DLMM Pro is and that only LP fees are counted', () => {
    const html = renderToStaticMarkup(createElement(AboutPage));
    expect(html).toContain('What is DLMM Pro?');
    expect(html).toContain('protocol share and the fees paid to limit-order makers are left out');
    expect(html).toContain('href="https://docs.meteora.ag/core-products/dlmm-pro/what-is-dlmm-pro"');
    expect(html).toMatch(/a DLMM pool’s bin step or a DLMM\s+Pro pool’s tick spacing is in the tooltip/);
  });

  // The live pool pass publishes all Meteora pools once its slowest source has answered, and the sweep lists a batch on
  // each source in turn: a failing Pro API must cost one short attempt, not three long ones.
  it('a failing Pro listing is one attempt per call (the batch is asked again later); DLMM keeps its in-request retries', async () => {
    const m = addr('RWA-pro-slow');
    const now = Date.now();
    const source = (calls: string[], fail: NonNullable<DexApiScript['fail']>) => ({ http: testContext({ fetchFn: dexApis({ fail }, calls) }).http, log: silentLogger, now: () => now });
    const pro: string[] = [];
    await expect(meteoraProPoolSource.discoverForMints!([m], source(pro, { pro: 5 }))).rejects.toThrow();
    expect(pro).toHaveLength(1);
    expect(DLMM_PRO.list).toEqual({ timeoutMs: 6_000, retries: 0 });
    const dlmm: string[] = [];
    await expect(meteoraPoolSource.discoverForMints!([m], source(dlmm, { dlmm: 2 }))).resolves.toEqual([]);
    expect(dlmm).toHaveLength(4); // token_x: two failed attempts and the third answers; token_y: one
    expect(DLMM.list).toBeUndefined();
  });
});
