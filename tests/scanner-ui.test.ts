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
import { MarketStats, effectiveSort } from '../src/frontend/pages/MarketsPage';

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
  const ALL = ['meteora', 'raydium', 'orca'] as const;
  const SEVEN = [['meteora'], ['raydium'], ['orca'], ['meteora', 'raydium'], ['meteora', 'orca'], ['raydium', 'orca'], ['meteora', 'raydium', 'orca']] as const;

  it('two groups only — Asset, then ONE pool-metrics group whose heading names the timeframe and the selected DEXes; no per-DEX or All-DEXes sections', () => {
    const all = sortOptions('5m', ALL, ['SOL', 'USDC']);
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
      const opts = sortOptions('1h', dexes, ['SOL', 'USDC']);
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
    expect(sortOptions('6h', ['orca'], ['SOL']).filter((o) => o.group !== 'Asset').map((o) => o.key)).toEqual(['lp:sol', 'lp_fees:sol', 'pool_volume:sol', 'vol_tvl:sol']);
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
      for (const dexes of SEVEN) expect(effectiveSort(key, '5m', dexes, ['SOL', 'USDC'])).toBe(key);
      expect(effectiveSort(key, '5m', ['meteora', 'orca'], ['SOL'])).toBe('volume'); // the quote itself is gone
      expect(effectiveSort(key, '5m', ['meteora', 'orca'], ['USDC'])).toBe(key); // and comes back with it
    }
    // Older keys (one-DEX, All-DEXes, Meteora-only names) become the same metric over the selected DEXes.
    expect(effectiveSort('lp:usdc:raydium', '1h', ['meteora', 'orca'], ['SOL', 'USDC'])).toBe('lp:usdc');
    expect(effectiveSort('lp_fees:sol:overall', '1h', ['raydium'], ['SOL'])).toBe('lp_fees:sol');
    expect(effectiveSort('lp_usdc', '1h', ['meteora'], ['USDC'])).toBe('lp:usdc');
    expect(effectiveSort('lp:usdc:raydium', '1h', ['raydium'], ['SOL'])).toBe('volume');
    expect(effectiveSort('change', '1h', ['orca'], ['SOL'])).toBe('change');
    expect(effectiveSort('nonsense', '1h', ['orca'], ['SOL'])).toBe('volume');
    expect(resolveSort('lp:usdc:orca', sortOptions('1h', ALL, ['USDC']))?.key).toBe('lp:usdc');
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

describe('combined score row', () => {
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
    // ASSETS / TOKEN VOLUME never shrink or move to make room.
    expect(css).toMatch(/\n\.market-stats \{\s*flex-shrink: 0;/);
    // Every trigger label at every timeframe fits the measured budget (≤ 20 characters = "24H USDC Pool volume").
    const labels = (['5m', '1h', '6h', '24h'] as const).flatMap((tf) => sortOptions(tf, ['meteora', 'raydium', 'orca'], ['SOL', 'USDC']).map((o) => sortLabel(o.key, tf)));
    expect(Math.max(...labels.map((l) => l.length))).toBeLessThanOrEqual(20);
  });

  it('ASSETS / TOKEN VOLUME stay two compact figures for every DEX selection (three, two, one) and fee floor: the scope is in the tooltip, never inline', () => {
    const text = (html: string) => html.replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
    const stats = { total: 199, totalVolume: 348_000, liveCount: 180 };
    const cases = [
      { dexes: ['meteora', 'raydium', 'orca'] as const, scope: 'on a tracked DEX (Meteora, Raydium or Orca)' },
      { dexes: ['meteora', 'orca'] as const, scope: 'matching the selection (Meteora + Orca)' },
      { dexes: ['orca'] as const, scope: 'matching the selection (Orca)' },
    ];
    for (const c of cases) {
      for (const minFees of [0, 25]) {
        const html = renderToStaticMarkup(createElement(MarketStats, { refreshing: false, stats, timeframe: '5m', narrowed: selectionLabel(c.dexes, ['SOL', 'USDC']), includeAll: false, minFees }));
        // Visible: exactly "199 assets" and "$348k 5M token volume" — no DEX names, no fee floor, whatever the selection.
        expect(text(html)).toBe('|199|assets|$348k|5M token volume|');
        expect(html).not.toContain('stat-sel');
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
