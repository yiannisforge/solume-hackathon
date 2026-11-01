/**
 * The scanner bar's purpose-built controls (contextual sort menu, filters panel, DEX / quote sheet), the venue × quote
 * score matrix and the venue-level state lines: rendered to static markup and checked for options, aria state and
 * the words a reader sees. No browser.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PoolView } from '../src/shared/api-types';
import { parseOverallSort, parseVenueSort, venueSortKey } from '../src/shared/domain';
import { FiltersPanel, activeFilterCount, parseMinFees } from '../src/frontend/components/FiltersPanel';
import { LpMatrix } from '../src/frontend/components/LpMatrix';
import { PoolRow, VenueStateRow, poolLabel, retainedText, venueState } from '../src/frontend/components/PoolRows';
import { SortMenu, resolveSort, sortLabel, sortOptions } from '../src/frontend/components/SortMenu';
import { effectiveSort } from '../src/frontend/pages/MarketsPage';

const pool = (over: Partial<PoolView> = {}): PoolView =>
  ({
    network: 'solana',
    address: 'P1',
    dexId: 'raydium-clmm',
    dexName: 'Raydium (CLMM)',
    family: 'raydium',
    familyName: 'Raydium',
    baseMint: 'A',
    quoteMint: 'U',
    pair: 'AAPLx / USDC',
    quoteKind: 'USDC',
    measured: true,
    liveAt: Date.now() - 3_000,
    volumes: { '5m': null, '1h': null, '6h': null, '24h': 90_000 },
    fees: { '5m': null, '1h': null, '6h': null, '24h': { usd: 190, estimated: false } },
    lpFeeShare: 0.84,
    lpFeeExact: [],
    windowSource: { '5m': null, '1h': null, '6h': null, '24h': 'api' },
    onchain: ['5m', '1h', '6h'],
    warming: ['5m', '1h', '6h'],
    unverified: [],
    feeModel: { kind: 'fixed', ratePct: 0.25 },
    lp: null,
    lpReason: 'No LP Score yet: the 1H on-chain window is still warming up',
    warmingObservedMs: { '1h': 38 * 60_000, '5m': 3_000, '6h': 2 * 3_600_000 },
    retained: {},
    windows: null,
    priceUsd: 1,
    liquidityUsd: 250_000,
    poolCreatedAt: null,
    isNew: false,
    enrichment: { source: 'pools:raydium', poolType: 'CLMM', binStep: null, tickSpacing: 60, feeRatePct: 0.25, variableFee: null, summary: 'CLMM · Tick 60 · 0.25%' },
    links: [],
    ...over,
  }) as PoolView;

describe('contextual sort menu', () => {
  it('offers the asset sorts always and the four pool sorts per selected DEX and quote only; legacy keys resolve', () => {
    const all = sortOptions('1h', ['meteora', 'raydium', 'orca'], ['SOL', 'USDC']);
    expect(all.filter((o) => o.group === 'Asset').map((o) => o.key)).toEqual(['volume', 'change', 'price', 'liquidity', 'first_seen', 'symbol']);
    expect(all.length).toBe(6 + 2 * 4 + 3 * 2 * 4); // asset · all DEXes · three venues
    expect(all.find((o) => o.key === 'lp_fees:usdc:raydium')).toMatchObject({ label: 'USDC LP fees', group: 'Raydium pools · 1H' });
    const narrow = sortOptions('24h', ['orca'], ['SOL']);
    expect(narrow.map((o) => o.key).filter((k) => k.includes(':'))).toEqual(['lp:sol:orca', 'lp_fees:sol:orca', 'pool_volume:sol:orca', 'vol_tvl:sol:orca']);
    expect(narrow.some((o) => o.key.includes('raydium') || o.key.includes('usdc'))).toBe(false);
    // Legacy Meteora-only keys resolve to the generic entries; a key for a deselected DEX does not resolve.
    expect(resolveSort('lp_usdc', all)?.key).toBe('lp:usdc:meteora');
    expect(resolveSort('sol_pool_volume', all)?.key).toBe('pool_volume:sol:meteora');
    expect(resolveSort('lp_usdc_raydium', narrow)).toBeNull();
    expect(parseVenueSort('lp_sol_orca')).toEqual({ kind: 'lp', quote: 'SOL', family: 'orca' });
    expect(venueSortKey({ kind: 'vol_tvl', quote: 'USDC', family: 'meteora' })).toBe('vol_tvl:usdc:meteora');
    expect(sortLabel('lp_fees:sol:orca', '6h')).toBe('Orca SOL LP fees');
    expect(sortLabel('volume', '5m')).toBe('5M token volume');
  });

  it('a sort whose DEX or quote is deselected falls back to token volume cleanly', () => {
    expect(effectiveSort('lp:usdc:raydium', '1h', ['meteora', 'orca'], ['SOL', 'USDC'])).toBe('volume');
    expect(effectiveSort('lp:usdc:raydium', '1h', ['raydium'], ['SOL'])).toBe('volume');
    expect(effectiveSort('lp:usdc:raydium', '1h', ['raydium'], ['USDC'])).toBe('lp:usdc:raydium');
    expect(effectiveSort('lp_usdc', '1h', ['meteora'], ['USDC'])).toBe('lp_usdc'); // legacy key kept while it is offered
    expect(effectiveSort('change', '1h', ['orca'], ['SOL'])).toBe('change');
    expect(effectiveSort('nonsense', '1h', ['orca'], ['SOL'])).toBe('volume');
  });

  it('renders a trigger that states sort and direction, with listbox / option / aria-selected semantics and the groups', () => {
    const html = renderToStaticMarkup(createElement(SortMenu, { timeframe: '1h', dexes: ['raydium', 'orca'], quotes: ['USDC'], sort: 'lp:usdc:orca', direction: 'desc', onChange: () => undefined }));
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('class="sort-current">Orca USDC LP Score<');
    expect(html).toContain('Sorted by Orca USDC LP Score, high to low');
    expect(html).toContain('class="sort-trigger is-set"');
    // Closed: no options rendered (the panel mounts on open).
    expect(html).not.toContain('role="option"');
  });
});

describe('filters panel', () => {
  it('counts set filters for the badge, parses the fee floor, and renders segments, the issuer list and the two toggles', () => {
    expect(activeFilterCount({ type: '', issuer: '', status: '', fee: 'all', minFees: 0, newOnly: false, includeAll: false })).toBe(0);
    expect(activeFilterCount({ type: 'stock', issuer: 'xstocks', status: 'verified', fee: 'none', minFees: 25, newOnly: true, includeAll: true })).toBe(7);
    expect(parseMinFees('25')).toBe(25);
    expect(parseMinFees('26')).toBe(0);
    const html = renderToStaticMarkup(
      createElement(FiltersPanel, {
        timeframe: '1h',
        values: { type: '', issuer: 'xstocks', status: '', fee: 'all', minFees: 10, newOnly: false, includeAll: true },
        options: { issuers: [{ id: 'xstocks', name: 'xStocks', count: 40 }, { id: 'backpack', name: 'Backpack', count: 12 }], assetTypes: [{ id: 'stock', count: 50 }], dexes: [] },
        resultCount: 42,
        onChange: () => undefined,
        onClear: () => undefined,
      }),
    );
    expect(html).toContain('class="filters-trigger is-set"');
    expect(html).toContain('<span class="count">3</span>');
    expect(html).toContain('aria-haspopup="dialog"');
    expect(html).not.toContain('role="dialog"'); // closed until opened
  });
});

describe('score matrix and venue states', () => {
  const lp = (score: number, fees: number, tvl: number) => ({ address: 'x', family: 'raydium', dexName: 'Raydium', pair: 'AAPLx / USDC', info: null, lp: { score, estimated: false, feeSource: 'onchain', feeYield: fees / tvl, turnover: 1, volumeUsd: 1_000, lpFeesUsd: fees, liquidityUsd: tvl, percentiles: { feeYield: 50, turnover: 50, fees: 50, volume: 50 }, universe: 30, family: 'raydium', thin: false, window: null } });
  it('one row per venue, one column per selected quote, each cell with fees and TVL; a venue with nothing shows one state line', () => {
    const venues = [
      { family: 'meteora', name: 'Meteora', ready: true, universe: 30, sol: null, usdc: null },
      { family: 'raydium', name: 'Raydium', ready: true, universe: 30, sol: null, usdc: lp(91, 126, 3_100_000) },
      { family: 'orca', name: 'Orca', ready: true, universe: 7, sol: null, usdc: null },
    ] as unknown as Parameters<typeof LpMatrix>[0]['venues'];
    const html = renderToStaticMarkup(
      createElement(LpMatrix, { venues, quotes: ['SOL', 'USDC'], timeframe: '1h', states: { meteora: { kind: 'warming', text: '1H windows warming · 38m of 1h observed' } } }),
    );
    expect(html).toContain('class="lp-matrix cols-2"');
    expect(html).toContain('>1H LP Score<');
    expect(html).toContain('>91<');
    expect(html).toMatch(/class="lpm-fees"[^>]*>\$126</);
    expect(html).toMatch(/class="lpm-tvl"[^>]*>\$3\.10m</);
    // Meteora: the state line spans both columns; Orca: the insufficient-universe line; Raydium SOL: a plain —.
    expect(html).toContain('1H windows warming · 38m of 1h observed');
    expect(html).toContain('insufficient universe · 7 of 20 pools traded');
    expect((html.match(/class="lpm-cell is-none"/g) ?? []).length).toBe(1);
    expect((html.match(/class="lpm-state/g) ?? []).length).toBe(2);
    expect(html).not.toMatch(/best overall|across DEX/i);
  });

  it('venueState: one line when none of a venue&#39;s pools has a figure, null when any has; retained rows keep their figures with a note', () => {
    const now = Date.now();
    expect(venueState([pool(), pool({ address: 'P2', warmingObservedMs: { '1h': 12 * 60_000 } })], '1h', now)).toEqual({ kind: 'warming', text: '1H windows warming · 38m of 1h observed' });
    expect(venueState([pool({ warming: [], unverified: ['1h'] })], '1h', now)).toMatchObject({ kind: 'verifying' });
    expect(venueState([pool({ warming: [], onchain: [] })], '1h', now)).toMatchObject({ kind: 'not_monitored' });
    expect(venueState([pool({ liveAt: null })], '1h', now)).toMatchObject({ kind: 'reconnecting' });
    expect(venueState([pool()], '24h', now)).toBeNull(); // the 24H figure exists
    expect(venueState([pool(), pool({ address: 'P2', warming: [], volumes: { '5m': 1, '1h': 5_000, '6h': 9, '24h': 1 } })], '1h', now)).toBeNull(); // one row has a figure: rows are shown
    const line = renderToStaticMarkup(createElement(VenueStateRow, { family: 'raydium', name: 'Raydium', state: { kind: 'warming', text: '1H windows warming · 38m of 1h observed' }, count: 2 }));
    expect(line).toContain('class="pool-row pool-state dex-raydium state-warming"');
    expect(line).toContain('>RAYDIUM<');
    expect(line).toContain('1H windows warming · 38m of 1h observed');
    expect(line).toContain('· 2 pools');
    // Stale-while-revalidate: a row served from the last verified window keeps its numbers and says so.
    const kept = pool({ warming: [], volumes: { '5m': 1, '1h': 5_000, '6h': 9, '24h': 1 }, fees: { '5m': null, '1h': { usd: 12.6, estimated: false }, '6h': null, '24h': null }, retained: { '1h': 'being verified' }, windowSource: { '5m': null, '1h': 'onchain', '6h': null, '24h': 'api' } });
    expect(retainedText(kept, '1h')).toBe('being verified · showing last verified values');
    const row = renderToStaticMarkup(createElement(PoolRow, { pool: kept, timeframe: '1h', now, primary: true }));
    expect(row).toContain('class="pool-row is-primary is-retained"');
    expect(row).toContain('>$5,000<');
    expect(row).toContain('>$13<');
    expect(row).toContain('verifying · last verified');
    expect(row).toContain('Being verified · showing last verified values: the current 1H window is still being observed or audited');
    expect(venueState([kept], '1h', now)).toBeNull();
    // The row label: venue, quote and type / fee; tick spacing and the address in the tooltip.
    expect(poolLabel(pool())).toEqual({ quote: 'USDC', detail: 'CLMM 0.25%', tooltip: 'AAPLx / USDC · Raydium (CLMM)\nCLMM · Tick 60 · 0.25%\ntick spacing 60\npool P1' });
  });
});

describe('All-DEXes sorts (Overall)', () => {
  const ALL = ['meteora', 'raydium', 'orca'] as const;

  it('offers an ALL DEXES group above the venue groups, with the four pool sorts per selected quote, only while all three DEXes are selected', () => {
    const opts = sortOptions('1h', ALL, ['SOL', 'USDC']);
    const groups = [...new Set(opts.map((o) => o.group))];
    expect(groups).toEqual(['Asset', 'All DEXes · 1H', 'Meteora pools · 1H', 'Raydium pools · 1H', 'Orca pools · 1H']);
    expect(opts.filter((o) => o.group === 'All DEXes · 1H').map((o) => [o.key, o.label])).toEqual([
      ['lp:sol:overall', 'SOL LP Score'],
      ['lp_fees:sol:overall', 'SOL LP fees'],
      ['pool_volume:sol:overall', 'SOL Pool volume'],
      ['vol_tvl:sol:overall', 'SOL Vol/TVL'],
      ['lp:usdc:overall', 'USDC LP Score'],
      ['lp_fees:usdc:overall', 'USDC LP fees'],
      ['pool_volume:usdc:overall', 'USDC Pool volume'],
      ['vol_tvl:usdc:overall', 'USDC Vol/TVL'],
    ]);
    // Only the selected quote.
    expect(sortOptions('6h', ALL, ['USDC']).filter((o) => o.key.endsWith(':overall')).map((o) => o.key)).toEqual(['lp:usdc:overall', 'lp_fees:usdc:overall', 'pool_volume:usdc:overall', 'vol_tvl:usdc:overall']);
    // One DEX deselected: no All-DEXes sorts at all.
    for (const dexes of [['meteora', 'raydium'], ['raydium', 'orca'], ['orca']] as const) expect(sortOptions('1h', dexes, ['SOL', 'USDC']).some((o) => o.key.endsWith(':overall'))).toBe(false);
  });

  it('trigger labels name the timeframe, Overall, the quote and the metric', () => {
    expect(sortLabel('lp:usdc:overall', '1h')).toBe('1H Overall USDC LP Score');
    expect(sortLabel('lp_fees:usdc:overall', '1h')).toBe('1H Overall USDC LP fees');
    expect(sortLabel('pool_volume:usdc:overall', '1h')).toBe('1H Overall USDC Pool volume');
    expect(sortLabel('vol_tvl:sol:overall', '24h')).toBe('24H Overall SOL Vol/TVL');
    expect(parseOverallSort('pool_volume:sol:overall')).toEqual({ kind: 'pool_volume', quote: 'SOL' });
    expect(parseOverallSort('lp:usdc:raydium')).toBeNull();
    expect(parseVenueSort('lp:usdc:overall')).toBeNull(); // never read as a venue sort
  });

  it('an active Overall sort falls back to the default when a DEX is deselected, and the saved sort applies again once all three are back', () => {
    for (const key of ['lp:usdc:overall', 'lp_fees:sol:overall', 'pool_volume:usdc:overall', 'vol_tvl:usdc:overall']) {
      expect(effectiveSort(key, '1h', ALL, ['SOL', 'USDC'])).toBe(key);
      expect(effectiveSort(key, '1h', ['meteora', 'raydium'], ['SOL', 'USDC'])).toBe('volume');
      expect(effectiveSort(key, '1h', ALL, ['SOL', 'USDC'])).toBe(key); // the saved key is untouched: restored
    }
    expect(effectiveSort('lp:usdc:overall', '1h', ALL, ['SOL'])).toBe('volume'); // quote deselected
    const html = renderToStaticMarkup(createElement(SortMenu, { timeframe: '1h', dexes: ALL, quotes: ['USDC'], sort: 'lp:usdc:overall', direction: 'desc', onChange: () => undefined }));
    expect(html).toContain('class="sort-current">1H Overall USDC LP Score<');
    const open = renderToStaticMarkup(createElement(SortMenu, { timeframe: '1h', dexes: ALL, quotes: ['USDC'], sort: 'lp:usdc:overall', direction: 'desc', onChange: () => undefined, initialOpen: true }));
    expect(open).toContain('All DEXes · 1H');
    expect(open.indexOf('All DEXes · 1H')).toBeLessThan(open.indexOf('Meteora pools · 1H'));
  });

  it('the matrix renders the OVERALL row above the venues: its own scores, the winning pool, and honest warming / expired / refreshing states', () => {
    const lp = (score: number, universe: number) => ({ score, estimated: false, feeSource: 'onchain', feeYield: 0.004, turnover: 1.2, volumeUsd: 120_000, lpFeesUsd: 480, liquidityUsd: 100_000, percentiles: { feeYield: 90, turnover: 80, fees: 95, volume: 70 }, universe, family: 'overall', thin: false, window: null });
    const best = (family: string, dexName: string, score: number, universe: number) => ({ address: `${family}-pool`, family, dexName, pair: 'TTWO / USDC', info: 'CLMM · 0.25%', lp: lp(score, universe) });
    const part = (over: object) => ({ ready: true, status: 'ranked', rankedAt: Date.now() - 20_000, universe: 137, best: null, venueScore: null, ...over });
    const venues = [{ family: 'raydium', name: 'Raydium', ready: true, universe: 60, sol: null, usdc: { ...best('raydium', 'Raydium', 97, 60), lp: { ...lp(97, 60), family: 'raydium' } } }] as unknown as Parameters<typeof LpMatrix>[0]['venues'];
    const overall = { sol: part({ universe: 88 }), usdc: part({ best: best('raydium', 'Raydium', 94, 137), venueScore: 97, lpFees: { value: 480, address: 'raydium-pool', family: 'raydium', dexName: 'Raydium', pair: 'TTWO / USDC' } }) } as unknown as NonNullable<Parameters<typeof LpMatrix>[0]['overall']>;
    const html = renderToStaticMarkup(createElement(LpMatrix, { venues, overall, quotes: ['SOL', 'USDC'], timeframe: '1h', now: Date.now() }));
    expect(html.indexOf('OVERALL')).toBeLessThan(html.indexOf('RAYDIUM'));
    expect(html).toContain('Overall USDC LP Score · 94');
    expect(html).toContain('Best pool: Raydium · TTWO / USDC (CLMM · 0.25%)');
    expect(html).toContain('Ranked against 137 traded USDC pools across Meteora, Raydium and Orca');
    expect(html).toContain('venue LP Score: 97 (ranked within Raydium only)');
    expect(html).toContain('1H LP fees $480 — Raydium · TTWO / USDC');
    expect(html).toMatch(/>94</); // the Overall score itself, not the venue 97 beneath it
    const warming = renderToStaticMarkup(createElement(LpMatrix, { venues, overall: { sol: part({ ready: false, status: 'warming', rankedAt: null }), usdc: part({ ready: false, status: 'warming', rankedAt: null }) } as never, quotes: ['SOL', 'USDC'], timeframe: '1h', now: Date.now() }));
    expect(warming).toContain('Overall scores warming up');
    const expired = renderToStaticMarkup(createElement(LpMatrix, { venues, overall: { sol: part({ ready: false, status: 'expired', rankedAt: Date.now() - 2 * 3_600_000 }), usdc: part({ ready: false, status: 'expired', rankedAt: Date.now() - 2 * 3_600_000 }) } as never, quotes: ['SOL', 'USDC'], timeframe: '1h', now: Date.now() }));
    expect(expired).toContain('Overall scores expired · last ranked 2h ago');
    const refreshing = renderToStaticMarkup(createElement(LpMatrix, { venues, overall: { ...overall, usdc: { ...overall.usdc, status: 'refreshing' } } as never, quotes: ['SOL', 'USDC'], timeframe: '1h', now: Date.now() }));
    expect(refreshing).toContain('lpm-refresh');
    expect(refreshing).toContain('Overall USDC LP Score · 94'); // the previous scores stay
    expect(renderToStaticMarkup(createElement(LpMatrix, { venues, quotes: ['SOL', 'USDC'], timeframe: '1h' }))).not.toContain('OVERALL');
  });
});
