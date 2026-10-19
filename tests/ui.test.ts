import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetListItem, PoolView } from '../src/shared/api-types';
import { AssetTable } from '../src/frontend/components/AssetTable';
import { PoolTable } from '../src/frontend/components/PoolTable';
import { TimeframeSelect } from '../src/frontend/components/TimeframeSelect';
import { TransferFeeBadge } from '../src/frontend/components/TransferFee';
import { dexBreakdown, mergePools, sortByVolume } from '../src/frontend/lib/browser-pools';

const pool = (address: string, dexId: string, v: [number, number, number, number], extra: Partial<PoolView> = {}): PoolView => ({
  network: 'solana',
  address,
  dexId,
  dexName: dexId === 'meteora' ? 'Meteora' : 'Raydium (CLMM)',
  name: null,
  baseMint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo',
  quoteMint: 'So11111111111111111111111111111111111111112',
  baseSymbol: 'TTWO',
  quoteSymbol: 'SOL',
  assetIsQuote: false,
  pair: 'TTWO / SOL',
  quoteKind: 'SOL',
  volumes: { '5m': v[0], '1h': v[1], '6h': v[2], '24h': v[3] },
  priceUsd: 200,
  liquidityUsd: 10_000,
  poolCreatedAt: null,
  firstSeen: Date.now(),
  isNew: false,
  capturedAt: Date.now(),
  stale: false,
  enrichment: dexId === 'meteora' ? { source: 'dex:meteora-dlmm', poolType: 'DLMM', binStep: 10, baseFeePct: 0.1, maxFeePct: null, summary: 'DLMM · Bin 10 · 0.1% fee' } : null,
  links: [],
  ...extra,
});

const asset = (overrides: Partial<AssetListItem> = {}): AssetListItem => ({
  mint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo',
  symbol: 'TTWO',
  name: 'Take-Two Interactive Software - Backpack Securities',
  issuer: 'Backpack Securities',
  issuerId: 'backpack',
  assetType: 'stock',
  underlyingSymbol: 'TTWO',
  underlyingName: 'Take-Two Interactive Software, Inc.',
  status: 'verified',
  logoUrl: null,
  priceUsd: 205,
  priceChange: 0.06,
  volume: 1_450_000,
  volumes: { '5m': 51_000, '1h': 1_450_000, '6h': 6_770_000, '24h': 14_250_000 },
  changes: { '5m': -0.01, '1h': 0.06, '6h': 0.5, '24h': 1.2 },
  headlineAsOf: Date.now(),
  poolVolume: 900_000,
  liquidityUsd: 600_000,
  poolCount: 2,
  dexes: [{ dexId: 'meteora', dexName: 'Meteora', volume: 500_000, poolCount: 1 }],
  sparkline: [],
  transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: Date.now() },
  isNew: false,
  hasNewPool: false,
  firstSeen: Date.now(),
  dataAsOf: Date.now(),
  stale: false,
  ...overrides,
});

describe('Markets UI', () => {
  it('10. the global timeframe dropdown offers 5m/1h/6h/24h and the table shows that timeframe’s volume and change', () => {
    const select = renderToStaticMarkup(createElement(TimeframeSelect, { value: '1h', onChange: () => undefined }));
    expect(select).toContain('<option value="1h" selected="">1 hour</option>');
    for (const label of ['5 minutes', '6 hours', '24 hours']) expect(select).toContain(label);

    const render = (tf: '5m' | '24h', a: AssetListItem) => renderToStaticMarkup(createElement(AssetTable, { items: [a], timeframe: tf, sort: 'volume', direction: 'desc' }));
    // The API supplies volume/priceChange for the selected timeframe; the table renders exactly those.
    const m5 = render('5m', asset({ volume: 51_000, priceChange: -0.01 }));
    expect(m5).toContain('$51.0k');
    expect(m5).toContain('-0.01%');
    const d24 = render('24h', asset({ volume: 14_250_000, priceChange: 1.2 }));
    expect(d24).toContain('$14.3m');
    expect(d24).toContain('+1.20%');
    // Target column set, no per-timeframe volume columns.
    for (const h of ['Token', 'Issuer', 'Type', 'Price', 'Change', 'Volume', 'Markets', 'Transfer fee', 'Trend']) expect(d24).toContain(h);
    expect(d24).not.toContain('24H DEX Volume');
  });

  it('11/12. the pool table shows one VOLUME column that follows the selected timeframe', () => {
    const pools = [pool('A1', 'meteora', [10, 2_000, 9_000, 50_000]), pool('B2', 'raydium-clmm', [500, 1_000, 20_000, 40_000])];
    const html = (tf: '5m' | '1h' | '6h' | '24h') => renderToStaticMarkup(createElement(PoolTable, { pools: sortByVolume(pools, tf), timeframe: tf }));
    const h5 = html('5m');
    expect((h5.match(/>Volume</g) ?? []).length).toBe(1);
    for (const old of ['5M Vol', '1H Vol', '6H Vol', '24H Vol']) expect(h5).not.toContain(old);
    for (const col of ['DEX', 'Pair', 'Volume', 'Liquidity', 'Created', 'First seen', 'DEX info', 'Links']) expect(h5).toContain(`>${col}<`);
    // Order and values follow the timeframe.
    expect(h5.indexOf('Raydium (CLMM)')).toBeLessThan(h5.indexOf('Meteora'));
    expect(h5).toContain('$500');
    const h24 = html('24h');
    expect(h24.indexOf('Meteora')).toBeLessThan(h24.indexOf('Raydium (CLMM)'));
    expect(h24).toContain('$50.0k');
    expect(h24).toContain('TTWO / SOL');
    expect(h24).toContain('DLMM · Bin 10');
  });

  it('transfer-fee cell: plain 0%, prominent non-zero fee, and "0% · mutable"', () => {
    const base = asset().transferFee!;
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: base }))).toContain('>0%<');
    const warn = renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 100, mutable: true } }));
    expect(warn).toContain('fee-warn');
    expect(warn).toContain('⚠ 1.00%');
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 0, mutable: true } }))).toContain('0% · mutable');
  });

  it('browser pools merge with server pools by address and keep server enrichment', () => {
    const server = [pool('A1', 'meteora', [1, 1, 1, 1], { capturedAt: 1 })];
    const browser = [pool('A1', 'meteora', [5, 6, 7, 8], { capturedAt: 2, enrichment: null }), pool('C3', 'some-new-dex', [0, 9, 9, 9])];
    const merged = mergePools(server, browser);
    expect(merged).toHaveLength(2);
    const a1 = merged.find((p) => p.address === 'A1')!;
    expect(a1.volumes['1h']).toBe(6);
    expect(a1.enrichment?.binStep).toBe(10);
    expect(dexBreakdown(merged, '1h').map((d) => d.dexId)).toEqual(['some-new-dex', 'meteora']);
  });
});
