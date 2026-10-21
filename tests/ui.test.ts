import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetListItem, VolumeSplitView } from '../src/shared/api-types';
import { AssetTable, MeteoraShareCell, TopDexCell } from '../src/frontend/components/AssetTable';
import { TimeframeSelect } from '../src/frontend/components/TimeframeSelect';
import { TransferFeeBadge } from '../src/frontend/components/TransferFee';
import { liveLabel } from '../src/frontend/lib/live';

const split = (over: Partial<VolumeSplitView> = {}): VolumeSplitView => ({
  status: 'ok',
  reason: null,
  refreshing: false,
  total: 100_000,
  shares: [
    { family: 'raydium', name: 'Raydium', volume: 55_000, share: 0.55 },
    { family: 'meteora', name: 'Meteora', volume: 45_000, share: 0.45 },
  ],
  meteoraShare: 0.45,
  top: { family: 'raydium', name: 'Raydium', volume: 55_000, share: 0.55 },
  unmeasured: [],
  asOf: Date.now() - 5_000,
  ...over,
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
  headlineAt: Date.now() - 5_000,
  headlineStatus: 'live',
  priceUsd: 205,
  priceChange: 0.06,
  volume: 1_450_000,
  poolCount: 2,
  dexes: [{ dexId: 'meteora', dexName: 'Meteora', poolCount: 1 }],
  split: split(),
  sparkline: [],
  transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: Date.now() },
  bestLp: null,
  isNew: false,
  hasNewPool: false,
  ...overrides,
});

const table = (tf: '5m' | '1h' | '24h', a: AssetListItem) => renderToStaticMarkup(createElement(AssetTable, { items: [a], timeframe: tf, sort: 'volume', direction: 'desc' }));

describe('Markets UI', () => {
  it('10. the global timeframe control offers 5M/1H/6H/24H and the table shows that timeframe’s values', () => {
    const select = renderToStaticMarkup(createElement(TimeframeSelect, { value: '1h', onChange: () => undefined }));
    expect(select).toContain('role="group" aria-label="Timeframe"');
    expect([...select.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])).toEqual(['5M', '1H', '6H', '24H']);
    expect(select).toMatch(/class="active" aria-pressed="true" title="1 hour"/);
    expect(select.match(/aria-pressed="true"/g)).toHaveLength(1);
    for (const label of ['5 minutes', '6 hours', '24 hours']) expect(select).toContain(label);

    const m5 = table('5m', asset({ volume: 51_000, priceChange: -0.01 }));
    expect(m5).toContain('$51.0k');
    expect(m5).toContain('-0.01%');
    const d24 = table('24h', asset({ volume: 14_250_000, priceChange: 1.2 }));
    expect(d24).toContain('$14.3m');
    expect(d24).toContain('+1.20%');
    for (const h of ['Token', 'Issuer', 'Type', 'Price', 'Change', 'Volume', 'Meteora share', 'Top DEX', 'Transfer fee', 'Trend']) expect(d24).toContain(h);
    expect(d24).not.toMatch(/gecko/i);
  });

  it('METEORA SHARE and TOP DEX: compact, from the live split; — with a reason when unavailable', () => {
    const html = table('1h', asset());
    expect(html).toContain('45%');
    expect(html).toContain('Raydium <span class="muted tabular">55%</span>');
    const meteoraLeads = renderToStaticMarkup(createElement(TopDexCell, { split: split({ top: { family: 'meteora', name: 'Meteora', volume: 9, share: 0.9 } }), tf: '1H' }));
    expect(meteoraLeads).toContain('is-meteora');
    const unavailable = renderToStaticMarkup(
      createElement(MeteoraShareCell, { split: split({ status: 'unavailable', reason: 'Raydium does not publish 1H pool volume', meteoraShare: null, top: null }), tf: '1H' }),
    );
    expect(unavailable).toContain('>—<');
    expect(unavailable).toContain('Volume split unavailable: Raydium does not publish 1H pool volume');
  });

  it('15. a headline or split older than 60 s is never shown as current', () => {
    const old = Date.now() - 61_000;
    const html = table('1h', asset({ headlineAt: old, split: split({ asOf: old }) }));
    expect(html).not.toContain('$205');
    expect(html).not.toContain('$1.45m');
    expect(html).not.toContain('45%');
    expect(html).toContain('Pool data refreshing');
  });

  it('header indicator: "Live · 23s" only while every visible part is ≤ 60 s; otherwise "Refreshing…"', () => {
    const now = 1_000_000_000;
    expect(liveLabel([{ oldestAt: now - 23_000, refreshing: false }, { oldestAt: now - 5_000, refreshing: false }], now)).toEqual({ live: true, label: 'Live · 23s' });
    expect(liveLabel([{ oldestAt: now - 61_000, refreshing: false }], now).label).toBe('Refreshing…');
    expect(liveLabel([{ oldestAt: now - 5_000, refreshing: true }], now).label).toBe('Refreshing…');
    expect(liveLabel([{ oldestAt: null, refreshing: false }], now).label).toBe('Refreshing…');
  });

  it('transfer-fee cell: plain 0%, prominent non-zero fee, and "0% · mutable"', () => {
    const base = asset().transferFee!;
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: base }))).toContain('>0%<');
    const warn = renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 100, mutable: true } }));
    expect(warn).toContain('fee-warn');
    expect(warn).toContain('⚠ 1.00%');
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 0, mutable: true } }))).toContain('0% · mutable');
  });
});
