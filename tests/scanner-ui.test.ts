/**
 * The scanner bar's purpose-built controls (contextual sort menu, filters panel, DEX / quote sheet), the venue × quote
 * score matrix and the venue-level state lines: rendered to static markup and checked for options, aria state and
 * the words a reader sees. No browser.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PoolView } from '../src/shared/api-types';
import { parsePoolSort, parseVenueSort, poolSortKey, poolSortOf, venueSortKey } from '../src/shared/domain';
import { selectionLabel } from '../src/shared/venues';
import { FiltersPanel, activeFilterCount, parseMinFees } from '../src/frontend/components/FiltersPanel';
import { LpMatrix } from '../src/frontend/components/LpMatrix';
import { PoolRow, VenueStateRow, poolLabel, retainedText, venueState } from '../src/frontend/components/PoolRows';
import { SortMenu, resolveSort, scopeText, sortLabel, sortOptions } from '../src/frontend/components/SortMenu';
import { effectiveSort } from '../src/frontend/pages/MarketsPage';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { tokenMarketView } from '../src/frontend/lib/dexes';

const GMGN = tokenMarketView('gmgn');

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
    volumes: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 90_000 },
    fees: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': { usd: 190, estimated: false } },
    lpFeeShare: 0.84,
    lpFeeExact: [],
    windowSource: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 'api' },
    onchain: ['5m', '1h', '6h'],
    warming: ['5m', '1h', '6h'],
    windowsDown: false,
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
  const ALL = ['meteora', 'raydium', 'orca'] as const;
  const SEVEN = [['meteora'], ['raydium'], ['orca'], ['meteora', 'raydium'], ['meteora', 'orca'], ['raydium', 'orca'], ['meteora', 'raydium', 'orca']] as const;

  it('two groups only — Asset, then ONE pool-metrics group whose heading names the timeframe and the selected DEXes; no per-DEX or All-DEXes sections', () => {
    const all = sortOptions('5m', ALL, ['SOL', 'USDC'], GMGN);
    expect([...new Set(all.map((o) => o.group))]).toEqual(['Asset', 'Pool metrics · 5M · 3 DEXes']);
    expect(all.filter((o) => o.group === 'Asset').map((o) => o.key)).toEqual(['volume', 'change', 'price', 'liquidity', 'first_seen', 'symbol']);
    expect(all.filter((o) => o.group !== 'Asset').map((o) => [o.key, o.label])).toEqual([
      ['lp:sol', 'SOL LP Score'],
      ['lp_fees:sol', 'SOL LP fees'],
      ['pool_volume:sol', 'SOL Pool volume'],
      ['vol_tvl:sol', 'SOL Vol/TVL'],
      ['lp:usdc', 'USDC LP Score'],
      ['lp_fees:usdc', 'USDC LP fees'],
      ['pool_volume:usdc', 'USDC Pool volume'],
      ['vol_tvl:usdc', 'USDC Vol/TVL'],
    ]);
    // Every one of the seven DEX selections: the same eight pool metrics, the heading naming the scope; never a DEX name per option.
    const headings = SEVEN.map((dexes) => {
      const opts = sortOptions('1h', dexes, ['SOL', 'USDC'], GMGN);
      expect(opts.filter((o) => o.group !== 'Asset').map((o) => o.key)).toEqual(['lp:sol', 'lp_fees:sol', 'pool_volume:sol', 'vol_tvl:sol', 'lp:usdc', 'lp_fees:usdc', 'pool_volume:usdc', 'vol_tvl:usdc']);
      expect(opts.some((o) => /meteora|raydium|orca/i.test(o.label))).toBe(false);
      return opts[opts.length - 1]!.group;
    });
    expect(headings).toEqual([
      'Pool metrics · 1H · Meteora',
      'Pool metrics · 1H · Raydium',
      'Pool metrics · 1H · Orca',
      'Pool metrics · 1H · Meteora + Raydium',
      'Pool metrics · 1H · Meteora + Orca',
      'Pool metrics · 1H · Raydium + Orca',
      'Pool metrics · 1H · 3 DEXes',
    ]);
    // Only the selected quote's metrics.
    expect(sortOptions('6h', ['orca'], ['SOL'], GMGN).filter((o) => o.group !== 'Asset').map((o) => o.key)).toEqual(['lp:sol', 'lp_fees:sol', 'pool_volume:sol', 'vol_tvl:sol']);
    expect(scopeText(['orca', 'meteora'])).toBe('Meteora + Orca');
  });

  it('trigger labels are "<TF> <QUOTE> <metric>" (the DEX buttons give the scope); older keys read as the same metric', () => {
    expect(sortLabel('lp:usdc', '5m')).toBe('5M USDC LP Score');
    expect(sortLabel('lp_fees:sol', '1h')).toBe('1H SOL LP fees');
    expect(sortLabel('vol_tvl:usdc', '6h')).toBe('6H USDC Vol/TVL');
    expect(sortLabel('pool_volume:usdc', '24h')).toBe('24H USDC Pool volume');
    expect(sortLabel('lp:usdc:overall', '5m')).toBe('5M USDC LP Score');
    expect(sortLabel('lp_fees:sol:orca', '6h')).toBe('6H SOL LP fees');
    expect(sortLabel('volume', '5m')).toBe('5M token volume');
    expect(parsePoolSort('pool_volume:sol')).toEqual({ kind: 'pool_volume', quote: 'SOL' });
    expect(parsePoolSort('lp:usdc:overall')).toEqual({ kind: 'lp', quote: 'USDC' });
    expect(parsePoolSort('lp:usdc:raydium')).toBeNull(); // a one-DEX key is not a selected-DEX key server-side…
    expect(poolSortOf('lp:usdc:raydium')).toEqual({ kind: 'lp', quote: 'USDC' }); // …but names the same metric and quote
    expect(poolSortOf('lp_usdc')).toEqual({ kind: 'lp', quote: 'USDC' });
    expect(poolSortKey({ kind: 'vol_tvl', quote: 'USDC' })).toBe('vol_tvl:usdc');
    expect(parseVenueSort('lp_sol_orca')).toEqual({ kind: 'lp', quote: 'SOL', family: 'orca' });
    expect(venueSortKey({ kind: 'vol_tvl', quote: 'USDC', family: 'meteora' })).toBe('vol_tvl:usdc:meteora');
  });

  it('an active pool sort survives every DEX selection change (it re-ranks within the new scope); only a deselected quote falls back to token volume', () => {
    for (const key of ['lp:usdc', 'lp_fees:usdc', 'pool_volume:usdc', 'vol_tvl:usdc']) {
      for (const dexes of SEVEN) expect(effectiveSort(key, '5m', dexes, ['SOL', 'USDC'], GMGN)).toBe(key);
      expect(effectiveSort(key, '5m', ['meteora', 'orca'], ['SOL'], GMGN)).toBe('volume'); // the quote itself is gone
      expect(effectiveSort(key, '5m', ['meteora', 'orca'], ['USDC'], GMGN)).toBe(key); // and comes back with it
    }
    // Older keys (one-DEX, All-DEXes, Meteora-only names) become the same metric over the selected DEXes.
    expect(effectiveSort('lp:usdc:raydium', '1h', ['meteora', 'orca'], ['SOL', 'USDC'], GMGN)).toBe('lp:usdc');
    expect(effectiveSort('lp_fees:sol:overall', '1h', ['raydium'], ['SOL'], GMGN)).toBe('lp_fees:sol');
    expect(effectiveSort('lp_usdc', '1h', ['meteora'], ['USDC'], GMGN)).toBe('lp:usdc');
    expect(effectiveSort('lp:usdc:raydium', '1h', ['raydium'], ['SOL'], GMGN)).toBe('volume');
    expect(effectiveSort('change', '1h', ['orca'], ['SOL'], GMGN)).toBe('change');
    expect(effectiveSort('nonsense', '1h', ['orca'], ['SOL'], GMGN)).toBe('volume');
    expect(resolveSort('lp:usdc:orca', sortOptions('1h', ALL, ['USDC'], GMGN))?.key).toBe('lp:usdc');
  });

  it('renders a trigger that states sort and direction, with listbox / option / aria-selected semantics and the two groups', () => {
    const html = renderToStaticMarkup(createElement(SortMenu, { timeframe: '5m', dexes: ['raydium', 'orca'], quotes: ['USDC'], sort: 'lp:usdc', direction: 'desc', onChange: () => undefined }));
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('class="sort-current">5M USDC LP Score<');
    expect(html).toContain('Sorted by 5M USDC LP Score, high to low');
    expect(html).toContain('class="sort-trigger is-set"');
    // Closed: no options rendered (the panel mounts on open, as an overlay outside the bar's flow).
    expect(html).not.toContain('role="option"');
    const open = renderToStaticMarkup(createElement(SortMenu, { timeframe: '5m', dexes: ['raydium', 'orca'], quotes: ['USDC'], sort: 'lp:usdc', direction: 'desc', onChange: () => undefined, initialOpen: true }));
    expect(open.match(/class="sort-group"/g)).toHaveLength(2);
    expect(open).toContain('Pool metrics · 5M · Raydium + Orca');
    expect(open).not.toMatch(/All DEXes|pools · 5M/);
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
    expect(venueState([pool(), pool({ address: 'P2', warmingObservedMs: { '1h': 12 * 60_000 } })], '1h', now)).toEqual({ kind: 'warming', text: '1H windows warming · 38m of 1h observed', short: 'warming · 38m/1h' });
    expect(venueState([pool({ warming: [], onchain: [], windowsDown: true })], '1h', now)).toMatchObject({ kind: 'unavailable', short: 'data unavailable' });
    expect(venueState([pool({ warming: [], onchain: [] })], '1h', now)).toMatchObject({ kind: 'not_monitored', short: 'not monitored' });
    expect(venueState([pool({ warming: [], unverified: ['1h'] })], '1h', now)).toMatchObject({ kind: 'verifying' });
    expect(venueState([pool({ warming: [], onchain: [] })], '1h', now)).toMatchObject({ kind: 'not_monitored' });
    expect(venueState([pool({ liveAt: null })], '1h', now)).toMatchObject({ kind: 'reconnecting' });
    expect(venueState([pool()], '24h', now)).toBeNull(); // the 24H figure exists
    expect(venueState([pool(), pool({ address: 'P2', warming: [], volumes: { '5m': 1, '15m': null, '30m': null, '1h': 5_000, '6h': 9, '24h': 1 } })], '1h', now)).toBeNull(); // one row has a figure: rows are shown
    const line = renderToStaticMarkup(createElement(VenueStateRow, { family: 'raydium', name: 'Raydium', state: { kind: 'warming', text: '1H windows warming · 38m of 1h observed' }, count: 2 }));
    expect(line).toContain('class="pool-row pool-state dex-raydium state-warming"');
    expect(line).toContain('>RAYDIUM<');
    expect(line).toContain('1H windows warming · 38m of 1h observed');
    expect(line).toContain('· 2 pools');
    // Stale-while-revalidate: a row served from the last verified window keeps its numbers and says so.
    const kept = pool({ warming: [], volumes: { '5m': 1, '15m': null, '30m': null, '1h': 5_000, '6h': 9, '24h': 1 }, fees: { '5m': null, '15m': null, '30m': null, '1h': { usd: 12.6, estimated: false }, '6h': null, '24h': null }, retained: { '1h': 'being verified' }, windowSource: { '5m': null, '15m': null, '30m': null, '1h': 'onchain', '6h': null, '24h': 'api' } });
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

describe('BEST score row', () => {
  it('the matrix renders BEST above the venues: the highest venue cell itself (pool, DEX, score), metric winners, and the unranked DEXes', () => {
    const lp = (score: number, family: string, lpFeesUsd = 480) => ({ score, estimated: false, feeSource: 'onchain', feeYield: 0.004, turnover: 1.2, volumeUsd: 120_000, lpFeesUsd, liquidityUsd: 100_000, percentiles: { feeYield: 90, turnover: 80, fees: 95, volume: 70 }, universe: 60, family, thin: false, window: null });
    const cell = (family: string, dexName: string, score: number) => ({ address: `${family}-pool`, family, dexName, pair: 'TTWO / USDC', info: 'Whirlpool · 0.04%', lp: lp(score, family) });
    const meteora = cell('meteora', 'Meteora', 90);
    const orca = cell('orca', 'Orca', 95);
    const venues = [
      { family: 'meteora', name: 'Meteora', ready: true, universe: 140, sol: null, usdc: meteora },
      { family: 'orca', name: 'Orca', ready: true, universe: 30, sol: null, usdc: orca },
    ] as unknown as Parameters<typeof LpMatrix>[0]['venues'];
    const best = {
      scope: ['meteora', 'orca'],
      sol: { best: null, unranked: [] },
      usdc: { best: orca, unranked: [], lpFees: { value: 1_240, address: 'orca-pool', family: 'orca', dexName: 'Orca', pair: 'TTWO / USDC' } },
    } as unknown as NonNullable<Parameters<typeof LpMatrix>[0]['best']>;
    const html = renderToStaticMarkup(createElement(LpMatrix, { venues, best, quotes: ['SOL', 'USDC'], timeframe: '1h', now: Date.now() }));
    expect(html.indexOf('>BEST<')).toBeLessThan(html.indexOf('METEORA'));
    expect(html).toContain('lpm-row is-best');
    expect(html).toContain('BEST USDC · 95 — Orca');
    expect(html).toContain('Pool: TTWO / USDC · Orca (Whirlpool · 0.04%)');
    expect(html).toContain('The highest venue LP Score among the USDC pools on Meteora and Orca: this pool&#x27;s own Orca score, ranked within Orca only. Not a cross-DEX ranking.');
    expect(html).toContain('1H LP fees $1,240 — Orca · TTWO / USDC');
    // The BEST score is the Orca cell's 95 (shown twice: BEST and Orca), never another number.
    expect(html.match(/>95</g)).toHaveLength(2);
    expect(html).toContain('lpm-src dex-orca">Orca<');
    expect(html).not.toMatch(/OVERALL|SELECTED|Selected-DEX|Overall/);
    // A selected DEX without a ranking is named; every one unranked reads as warming.
    const partial = renderToStaticMarkup(createElement(LpMatrix, { venues, best: { ...best, usdc: { ...best.usdc, best: meteora, unranked: ['orca'] } } as never, quotes: ['USDC'], timeframe: '1h' }));
    expect(partial).toContain('Orca has no 1H LP Score ranking right now, so its pools are not compared.');
    const warming = renderToStaticMarkup(createElement(LpMatrix, { venues, best: { scope: ['meteora', 'orca'], sol: { best: null, unranked: ['meteora', 'orca'] }, usdc: { best: null, unranked: ['meteora', 'orca'] } } as never, quotes: ['SOL', 'USDC'], timeframe: '1h' }));
    expect(warming).toContain('scores warming up');
    expect(renderToStaticMarkup(createElement(LpMatrix, { venues, quotes: ['SOL', 'USDC'], timeframe: '1h' }))).not.toContain('BEST');
    // MIN LP FEES on: every cell says its pool was chosen among the pools that reach the floor; an empty cell says why.
    const floored = renderToStaticMarkup(createElement(LpMatrix, { venues, best, quotes: ['SOL', 'USDC'], timeframe: '1h', minFees: 10 }));
    expect(floored.match(/Chosen among pools with at least \$10 of 1H LP fees \(MIN LP FEES filter\)/g)?.length).toBe(3); // BEST USDC, Meteora USDC, Orca USDC
    expect(floored).toContain('can be scored for 1H right now with at least $10 of 1H LP fees');
    expect(html).not.toContain('MIN LP FEES');
  });
});

describe('scanner bar layout contract (measured in a real browser at 1100–1920 px; pinned here)', () => {
  const rule = (css: string, selector: string) => {
    const at = css.indexOf(`\n${selector} {`);
    expect(at, selector).toBeGreaterThanOrEqual(0);
    return css.slice(at, css.indexOf('}', at));
  };

  it('the sort trigger has one fixed width whatever the sort, and every label fits it (longer ones would truncate, never widen the bar)', () => {
    const css = env.TEST_STYLES;
    expect(rule(css, '.sort-trigger')).toContain('width: 244px');
    expect(rule(css, '.sort-menu')).toContain('flex: 0 0 auto');
    const current = rule(css, '.sort-current');
    for (const d of ['min-width: 0', 'overflow: hidden', 'text-overflow: ellipsis']) expect(current).toContain(d);
    // The bar carries no statistics (the summary tiles above it are their one home), so nothing competes for the row.
    expect(css).not.toContain('.market-stats');
    // Every trigger label at every timeframe fits the measured budget (≤ 20 characters = "24H USDC Pool volume").
    const labels = (['5m', '1h', '6h', '24h'] as const).flatMap((tf) => sortOptions(tf, ['meteora', 'raydium', 'orca'], ['SOL', 'USDC'], GMGN).map((o) => sortLabel(o.key, tf)));
    expect(Math.max(...labels.map((l) => l.length))).toBeLessThanOrEqual(20);
  });

  it('the summary tiles keep two compact figures for every DEX selection (three, two, one) and fee floor: the scope and the floor are in the tooltip', () => {
    const text = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
    const stats = { total: 199, totalVolume: 348_000, liveCount: 180 };
    const cases = [
      { dexes: ['meteora', 'raydium', 'orca'] as const, scope: 'on a tracked DEX (Meteora, Raydium or Orca)' },
      { dexes: ['meteora', 'orca'] as const, scope: 'matching the selection (Meteora + Orca)' },
      { dexes: ['orca'] as const, scope: 'matching the selection (Orca)' },
    ];
    for (const c of cases) {
      for (const minFees of [0, 25]) {
        const html = renderToStaticMarkup(createElement(SummaryCards, { stats, timeframe: '5m', narrowed: selectionLabel(c.dexes, ['SOL', 'USDC']), includeAll: false, minFees, markets: null, now: 0 }));
        // Visible: "199" and "$348k 5M token volume", the same figures whatever the selection or floor.
        expect(text(html)).toContain('|Assets|199|');
        expect(text(html)).toContain('|5M token volume|$348k|');
        expect(text(html)).not.toContain('$25');
        // The tooltip carries the scope (and the fee floor when set).
        expect(html).toContain(c.scope);
        if (minFees > 0) expect(html).toContain('with at least $25 of 5M LP fees');
      }
    }
  });

  it('the trigger is the same element for short and long sort labels, closed or open (the label truncates inside it; the list is outside the bar flow)', () => {
    const render = (sort: string, open: boolean) => renderToStaticMarkup(createElement(SortMenu, { timeframe: '24h', dexes: ['meteora', 'orca'], quotes: ['SOL', 'USDC'], sort, direction: 'desc', onChange: () => undefined, initialOpen: open }));
    const trigger = (html: string) => /<button[^>]*class="sort-trigger[^"]*"/.exec(html)![0].replace(/title="[^"]*"/, '').replace(/aria-expanded="[^"]*"/, '');
    const short = render('volume', false);
    for (const [sort, open] of [['pool_volume:usdc', false], ['pool_volume:usdc', true], ['volume', true]] as const) {
      const html = render(sort, open);
      expect(trigger(html).replace(' is-set', '')).toBe(trigger(short));
      expect(html).toContain(`class="sort-current">${sortLabel(sort, '24h')}<`);
    }
    expect(render('volume', false)).not.toContain('role="listbox"');
    expect(render('volume', true)).toContain('role="listbox"');
  });

  it('the sort list is an overlay: absolutely positioned, opening leftwards inside the page, height capped to the viewport with internal scrolling', () => {
    const css = env.TEST_STYLES;
    expect(rule(css, '.popover')).toContain('position: absolute');
    const menu = rule(css, '.sort-menu .popover');
    for (const d of ['right: 0', 'left: auto', 'max-height: min(70vh, 520px)', 'overflow-y: auto', 'overflow-x: hidden']) expect(menu).toContain(d);
    // Opening it renders the list inside the popover, not into the bar's flow.
    const open = renderToStaticMarkup(createElement(SortMenu, { timeframe: '24h', dexes: ['meteora', 'raydium', 'orca'], quotes: ['SOL', 'USDC'], sort: 'pool_volume:usdc', direction: 'desc', onChange: () => undefined, initialOpen: true }));
    expect(open).toMatch(/class="popover[^"]*"[^>]*role="listbox"|role="listbox"[^>]*class="popover/);
  });
});

describe('card layout contract: three sections on one column plan (measured in a real browser at 790–1920 px; pinned here)', () => {
  /** Every top-level rule with exactly this selector (the stylesheet may style one selector in several sections). */
  const rules = (css: string, selector: string) => {
    const out: string[] = [];
    for (let at = css.indexOf(`\n${selector} {`); at >= 0; at = css.indexOf(`\n${selector} {`, at + 1)) out.push(css.slice(at, css.indexOf('}', at)));
    expect(out.length, selector).toBeGreaterThan(0);
    return out.join('\n');
  };
  /** The rule for this selector inside the first @media block with this query that styles it. */
  const ruleIn = (css: string, query: string, selector: string) => {
    const m = new RegExp(`@media ${query.replace(/[()]/g, '\\$&')} \\{[\\s\\S]*?\\n {2}${selector.replace(/[.()]/g, '\\$&')} \\{([\\s\\S]*?)\\n {2}\\}`).exec(css);
    expect(m, `${query} ${selector}`).not.toBeNull();
    return m![1]!;
  };

  it('section A (overview) and section B (ranges + details) share three fixed tracks: identity, figures, the LP Score column', () => {
    const css = env.TEST_STYLES;
    const card = rules(css, '.card');
    for (const v of ['--card-lp-w: 344px', '--card-id-w: 200px', '--card-trend-h: 76px']) expect(card).toContain(v);
    const shared = rules(css, '.card-top,\n.card-mid');
    expect(shared).toContain('grid-template-columns: var(--card-id-w) minmax(0, 1fr) var(--card-lp-w)');
    const top = rules(css, '.card-top');
    expect(top).toContain("grid-template-areas: 'id figs lp'");
    // The identity and both figure groups sit centred against the LP Score panel (the values stay left-aligned).
    expect(top).toContain('align-items: center');
    expect(rules(css, '.card-figs')).toContain('align-items: center');
    expect(rules(css, '.card-mid')).not.toContain('align-items: center');
    const mid = rules(css, '.card-mid');
    expect(mid).toContain("'cap ranges spark'\n    'meta meta spark'");
    expect(mid).toContain('border-top: 1px solid var(--line)');
    // The trend sits under the LP Score column, the ranges under the figures; no track is sized by a card's own values.
    expect(rules(css, '.card-spark')).toContain('grid-area: spark');
    for (const sel of ['.card-top', '.card-mid', '.card-top,\n.card-mid']) expect(rules(css, sel)).not.toMatch(/min-height|max-content|min-content/);
  });

  it('the two figure groups and the two high / low groups share one split, so each pair sits under its figures', () => {
    const css = env.TEST_STYLES;
    expect(rules(css, '.card-figs,\n.card-ranges')).toContain('grid-template-columns: minmax(0, 3fr) minmax(0, 4fr)');
    expect(rules(css, '.card-market')).toContain('grid-template-columns: 1fr 1fr 1.4fr');
    expect(rules(css, '.card-under')).toContain('grid-template-columns: 1.33fr 1.5fr 1fr');
    // The underlying group and the market pair carry the same hairline: one vertical rule through both sections.
    expect(rules(css, '.card-under,\n.hl-market')).toContain('border-left: 1px solid var(--line)');
    // The risk badge's line is reserved on every card, so section A has one height.
    expect(rules(css, '.card-under .under-div')).toContain('min-height: 59px');
    expect(rules(css, '.card-market dd')).toContain('text-overflow: ellipsis');
    const areas = [...css.matchAll(/grid-template-areas:((?:\s*'[^']*')+);/g)].map((m) => m[1]!);
    expect(areas.length).toBeGreaterThan(5);
    for (const x of areas) expect(x).not.toMatch(/(market|under)/);
  });

  it('details: one wrapping strip of LABEL value pairs with the evidence toggle at its end; the trend a compact 60–76 px panel', () => {
    const css = env.TEST_STYLES;
    const details = rules(css, '.card-details');
    for (const d of ['display: flex', 'flex-wrap: wrap']) expect(details).toContain(d);
    expect(rules(css, '.card-details > div > dd')).toContain('text-overflow: ellipsis');
    expect(rules(css, '.ver-toggle')).toContain('margin-left: auto');
    const spark = rules(css, '.card-spark');
    for (const d of ['min-height: 60px', 'max-height: var(--card-trend-h)', 'align-self: stretch']) expect(spark).toContain(d);
    const box = rules(css, '.trend-box');
    expect(box).toContain('height: 100%');
    expect(box).not.toMatch(/min-height/);
    const svg = rules(css, '.trend-box .spark,\n.trend-box .spark-empty');
    for (const d of ['width: 100%', 'height: 100%', 'contain: size']) expect(svg).toContain(d);
  });

  it('narrower widths: ≤ 1360 px figures under the identity beside the panel, ≤ 960 px figures full width, phones one column; the caption on wide screens only', () => {
    const css = env.TEST_STYLES;
    expect(ruleIn(css, '(max-width: 1360px)', '.card-top')).toContain("'id lp'\n      'figs lp'");
    expect(ruleIn(css, '(max-width: 1360px)', '.card-mid')).toContain("'ranges spark'\n      'meta spark'");
    expect(ruleIn(css, '(max-width: 1360px)', '.card-cap')).toContain('display: none');
    expect(ruleIn(css, '(max-width: 1360px)', '.card-figs,\n  .card-ranges')).toContain('grid-template-columns: minmax(0, 1fr)');
    expect(ruleIn(css, '(max-width: 960px)', '.card-top')).toContain("'id lp'\n      'figs figs'");
    expect(ruleIn(css, '(max-width: 960px)', '.card-mid')).toContain("'ranges ranges'\n      'meta spark'");
    expect(ruleIn(css, '(max-width: 760px)', '.card-top')).toContain("'id'\n      'lp'\n      'figs'");
    expect(ruleIn(css, '(max-width: 760px)', '.card-mid')).toContain("'ranges'\n      'spark'\n      'meta'");
    expect(ruleIn(css, '(max-width: 760px)', '.card-figs,\n  .card-ranges')).toContain('grid-template-columns: minmax(0, 1fr)');
  });
});

describe('phone card density contract (measured at 390 / 430 px; pinned here)', () => {
  /** The body of the phone density block (the @media (max-width: 760px) block that follows its comment). */
  const phoneBlock = (css: string) => {
    const at = css.indexOf('Phones: denser cards');
    expect(at).toBeGreaterThan(0);
    const start = css.indexOf('@media (max-width: 760px) {', at);
    return css.slice(start, css.indexOf('\n}\n', start));
  };
  const ruleIn = (block: string, selector: string) => {
    const at = block.indexOf(`\n  ${selector} {`);
    expect(at, selector).toBeGreaterThan(0);
    return block.slice(at, block.indexOf('\n  }', at));
  };

  it('a 70 px trend, tighter LP Score rows and metric groups on phones only; desktop sizes untouched', () => {
    const css = env.TEST_STYLES;
    const phone = phoneBlock(css);
    for (const d of ['min-height: 0', 'max-height: none', 'height: 70px']) expect(ruleIn(phone, '.card-spark')).toContain(d);
    expect(ruleIn(phone, '.lpm-row')).toContain('min-height: 0');
    expect(ruleIn(phone, '.lpm-score')).toContain('font-size: 15px');
    // The badge line is reserved for desktop alignment only; the market is one line on a phone.
    expect(ruleIn(phone, '.card-under .under-div')).toContain('min-height: 0');
    expect(ruleIn(phone, '.card-under .under-market')).toContain('display: flex');
    // Desktop keeps its compact trend panel and the reserved badge line.
    expect(css).toContain('--card-trend-h: 76px');
    expect(css).toMatch(/\n\.card-under \.under-div \{\n {2}min-height: 59px;/);
    // Text is never shrunk: no font-size below 10px is introduced by the block.
    for (const m of phone.matchAll(/font-size: (\d+(?:\.\d+)?)px/g)) expect(Number(m[1])).toBeGreaterThanOrEqual(10);
  });

  it('state lines: full wording on desktop, the short form on phones with the full reason on tap, inside the row', () => {
    const css = env.TEST_STYLES;
    expect(css).toMatch(/\n\.tip\.st-short \{\n {2}display: none;/);
    const phone = phoneBlock(css);
    expect(ruleIn(phone, '.st-full')).toContain('display: none');
    expect(ruleIn(phone, '.tip.st-short')).toContain('display: inline-flex');
    expect(ruleIn(phone, '.st-short .tip-btn')).toContain('min-height: 24px'); // WCAG 2.2 target size
    for (const d of ['left: 0', 'right: 0', 'max-width: none']) expect(ruleIn(phone, '.st-short .tip-panel')).toContain(d);
    const html = renderToStaticMarkup(createElement(VenueStateRow, { family: 'raydium', name: 'Raydium', state: venueState([pool({ warming: [], onchain: [] }), pool({ address: 'P2', warming: [], onchain: [] })], '5m', Date.now())!, count: 2 }));
    expect(html).toContain('<span class="st-full">5M short-window data not currently monitored · outside the live observation set</span>');
    expect(html).toContain('>Not monitored</button>');
    expect(html).toContain("This pool is outside Solume&#x27;s current live observation set");
    expect(html).toContain(' · 2 pools');
    const down = renderToStaticMarkup(createElement(VenueStateRow, { family: 'orca', name: 'Orca', state: venueState([pool({ warming: [], onchain: [], windowsDown: true })], '5m', Date.now())!, count: 1 }));
    expect(down).toContain('>Data unavailable</button>');
    expect(down).toContain('on-chain swap stream is not connected');
  });

  it('phones ≤ 600 px: each pool block puts label and figure on one line (three per line); tap targets stay 28 px', () => {
    const css = env.TEST_STYLES;
    const at = css.indexOf('Phones: each pool block');
    const block = css.slice(css.indexOf('@media (max-width: 600px) {', at), css.indexOf('\n}\n', at));
    for (const d of ['display: flex', 'align-items: baseline', 'white-space: nowrap']) expect(ruleIn(block, '.pool-row > [data-label]')).toContain(d);
    expect(css).toMatch(/\.svc-link \{\n {4}width: 28px;\n {4}height: 28px;/);
  });
});
