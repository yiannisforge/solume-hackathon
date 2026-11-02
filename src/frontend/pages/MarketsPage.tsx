import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FiltersResponse } from '../../shared/api-types';
import { DEFAULT_TIMEFRAME, TIMEFRAMES, isValidSort, poolSortKey, poolSortOf, type SortDirection, type Timeframe } from '../../shared/domain';
import { dexFamilyName } from '../../shared/eligibility';
import { TRACKED_FAMILIES, dexParam, parseDexParam, parseQuoteParam, quoteParam, selectionLabel, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import { TOKEN_VOLUME_TEXT } from '../components/DexVolume';
import { AssetBatch } from '../components/AssetBatch';
import { EmptyState, ErrorBanner } from '../components/common';
import { MultiSeg, type SegOption } from '../components/FilterSeg';
import { FiltersPanel, activeFilterCount, parseMinFees, type FilterValues } from '../components/FiltersPanel';
import { Icon } from '../components/Icon';
import { LoadMore } from '../components/LoadMore';
import { MarketStrip } from '../components/MarketStrip';
import { Popover } from '../components/Popover';
import { SortMenu, resolveSort, sortOptions } from '../components/SortMenu';
import { TIMEFRAME_SHORT, TimeframeSelect } from '../components/TimeframeSelect';
import { useApi } from '../hooks/useApi';
import { useQueryState } from '../hooks/useRouter';
import { formatUsdCompact } from '../lib/format';
import { BATCH, excludedBefore, hasMore, lastBatch, loadedCount, type BatchSummary, type Summaries } from '../lib/paging';

export { MIN_FEES_STEPS, parseMinFees } from '../components/FiltersPanel';

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Self-hosted venue marks on the DEX buttons (the same assets the pool rows use). */
const VENUE_MARK: Record<TrackedFamily, string> = { meteora: '/icons/meteora.svg', raydium: '/icons/raydium.png', orca: '/icons/orca.png' };
const DEX_OPTIONS: SegOption<TrackedFamily>[] = TRACKED_FAMILIES.map((f) => ({
  value: f,
  label: dexFamilyName(f).toUpperCase(),
  title: `${dexFamilyName(f)} pools`,
  icon: <img className="seg-mark" src={VENUE_MARK[f]} alt="" width={12} height={12} decoding="async" />,
}));
const QUOTE_OPTIONS: SegOption<QuoteKind>[] = [
  { value: 'SOL', label: 'SOL', title: 'Pools quoted in SOL (WSOL)', icon: <img className="seg-mark" src="/icons/quote-sol.svg" alt="" width={12} height={12} decoding="async" /> },
  { value: 'USDC', label: 'USDC', title: 'Pools quoted in canonical USDC', icon: <img className="seg-mark" src="/icons/quote-usdc.svg" alt="" width={12} height={12} decoding="async" /> },
];

/**
 * The sort to send: the saved one in its current form when it is offered, else token volume. A pool sort ranks over the
 * selected DEXes, so a DEX change keeps it (older one-DEX / All-DEXes keys read as the same metric and quote); only a
 * deselected quote falls back.
 */
export function effectiveSort(sort: string, timeframe: Timeframe, dexes: readonly TrackedFamily[], quotes: readonly QuoteKind[]): string {
  if (!isValidSort(sort)) return 'volume';
  const ps = poolSortOf(sort);
  const key = ps ? poolSortKey(ps) : sort;
  return resolveSort(key, sortOptions(timeframe, dexes, quotes)) ? key : 'volume';
}

/**
 * The bar's summary: the asset count and its live token volume, always two compact figures. The selection (DEXes,
 * quotes, fee floor) is named in the tooltip only — the DEX / quote buttons and the Filters badge already show it, and
 * an inline suffix would widen the block and wrap the bar.
 */
export function MarketStats({
  refreshing,
  stats,
  timeframe,
  narrowed,
  includeAll,
  minFees,
}: {
  refreshing: boolean;
  stats: { total: number; totalVolume: number; liveCount: number } | null;
  timeframe: Timeframe;
  /** selectionLabel(dexes, quotes): null when every DEX and quote is selected. */
  narrowed: string | null;
  includeAll: boolean;
  minFees: number;
}) {
  const scope = narrowed
    ? `Assets with at least one eligible pool matching the selection (${narrowed})${includeAll ? ', plus assets without a matching pool' : ''}`
    : `Assets with at least one eligible pool on a tracked DEX (Meteora, Raydium or Orca) quoted in SOL or USDC${includeAll ? ', plus assets without one' : ''}`;
  return (
    <div className="market-stats">
      {refreshing ? <span className="spinner" aria-label="Updating" title="Updating in the background; current values stay visible" /> : null}
      {stats ? (
        <>
          <span className="stat" title={`${scope}${minFees > 0 ? `, with at least $${minFees} of ${TIMEFRAME_SHORT[timeframe]} LP fees` : ''}`}>
            <b>{stats.total}</b>
            <span className="stat-label">{stats.total === 1 ? 'asset' : 'assets'}</span>
          </span>
          <span className="stat stat-vol" title={`Sum of live (≤ 60 s) token-level volume for the selected timeframe over ${stats.liveCount} assets with live data. ${TOKEN_VOLUME_TEXT}`}>
            <b>{formatUsdCompact(stats.totalVolume)}</b>
            <span className="stat-label">{TIMEFRAME_SHORT[timeframe]} token volume</span>
          </span>
        </>
      ) : null}
    </div>
  );
}

export function MarketsPage() {
  const [qs, setQs] = useQueryState();
  const timeframe = pick<Timeframe>(qs.get('tf'), TIMEFRAMES, DEFAULT_TIMEFRAME);
  const savedSort = isValidSort(qs.get('sort')) ? qs.get('sort')! : 'volume';
  const direction: SortDirection = qs.get('dir') === 'asc' ? 'asc' : 'desc';
  const type = qs.get('type') ?? '';
  const issuer = qs.get('issuer') ?? '';
  const status = qs.get('status') ?? '';
  const fee = pick(qs.get('fee'), ['all', 'none', 'bearing'] as const, 'all');
  // The scanner selection: which tracked DEXes and pool quotes the universe is built from (multi-select, URL-backed;
  // legacy `dex=all`, `quote=all`, `quote=both` read as everything). Never changes an LP Score: scores stay relative to their own DEX.
  const dexRaw = qs.get('dex');
  const quoteRaw = qs.get('quote');
  const dexes = useMemo(() => parseDexParam(dexRaw), [dexRaw]);
  const quotes = useMemo(() => parseQuoteParam(quoteRaw), [quoteRaw]);
  const dexQ = dexParam(dexes) ?? '';
  const quoteQ = quoteParam(quotes) ?? '';
  const newOnly = qs.get('new') === '1';
  const includeAll = qs.get('all') === '1';
  const minFees = parseMinFees(qs.get('minFees'));
  // A pool sort follows the DEX selection (it ranks over the selected DEXes); one whose quote is no longer selected falls
  // back to token volume (the URL keeps the saved sort, so re-selecting the quote brings it back).
  const sort = effectiveSort(savedSort, timeframe, dexes, quotes);
  const [search, setSearch] = useState(qs.get('q') ?? '');
  const [debounced, setDebounced] = useState(search);
  const [selOpen, setSelOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(Boolean(qs.get('q')));
  // Discrete filter changes get a history entry (Back undoes them); search typing and card opening replace it.
  const setFilter = useCallback((patch: Record<string, string | null>) => setQs(patch, { push: true }), [setQs]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebounced(search.trim());
      setQs({ q: search.trim() || null });
    }, 250);
    return () => window.clearTimeout(id);
  }, [search, setQs]);

  // Any filter / sort / timeframe change starts again from the first 20; batches of the previous state are dropped, never appended to.
  const filterKey = [timeframe, sort, direction, type, issuer, status, fee, dexQ, quoteQ, minFees, newOnly, includeAll, debounced].join('|');
  const [loadState, setLoadState] = useState({ key: filterKey, count: 1 });
  const count = loadState.key === filterKey ? loadState.count : 1;
  const [summaryState, setSummaryState] = useState<{ key: string; byOffset: Summaries }>({ key: filterKey, byOffset: {} });
  const summaries: Summaries = summaryState.key === filterKey ? summaryState.byOffset : {};
  const onSummary = useCallback((key: string, offset: number, summary: BatchSummary | null) => {
    setSummaryState((s) => {
      const byOffset = s.key === key ? { ...s.byOffset } : {};
      if (summary === null) {
        if (s.key !== key) return s;
        byOffset[offset] = undefined;
      } else byOffset[offset] = summary;
      return { key, byOffset };
    });
  }, []);
  const loadNext = useCallback(() => setLoadState((s) => (s.key === filterKey ? { key: filterKey, count: s.count + 1 } : { key: filterKey, count: 2 })), [filterKey]);

  const params = useMemo(
    () => ({
      timeframe,
      sort,
      direction,
      type,
      issuer,
      status,
      fee: fee === 'all' ? '' : fee,
      dex: dexQ,
      quote: quoteQ,
      minFees: minFees > 0 ? String(minFees) : '',
      new: newOnly ? '1' : '',
      search: debounced,
      markets: includeAll ? 'all' : 'active',
    }),
    [timeframe, sort, direction, type, issuer, status, fee, dexQ, quoteQ, minFees, newOnly, debounced, includeAll],
  );
  const filters = useApi<FiltersResponse>('/api/filters', {}, 120_000);

  const first = summaries[0];
  const last = lastBatch(summaries, count);
  const loaded = loadedCount(summaries);
  const total = first?.status === 'ok' ? first.total : null;
  const shownTf: Timeframe = first?.stats?.timeframe ?? timeframe;
  const refreshing = Object.values(summaries).some((s) => s?.refreshing);

  const onSort = useCallback((field: string, dir: SortDirection) => setFilter({ sort: field === 'volume' ? null : field, dir: dir === 'desc' ? null : 'asc' }), [setFilter]);
  const openMint = qs.get('open');
  // Stable, so memoised cards do not re-render when the page does.
  const onToggleOthers = useCallback((mint: string, open: boolean) => setQs({ open: open ? mint : null }), [setQs]);
  const narrowed = selectionLabel(dexes, quotes);
  const filterValues: FilterValues = { type, issuer, status, fee, minFees, newOnly, includeAll };
  const activeFilters = activeFilterCount(filterValues);
  const filtered = activeFilters > 0 || narrowed !== null || Boolean(debounced);
  const onFilterChange = (patch: Partial<FilterValues>) =>
    setFilter({
      ...(patch.type !== undefined ? { type: patch.type || null } : {}),
      ...(patch.issuer !== undefined ? { issuer: patch.issuer || null } : {}),
      ...(patch.status !== undefined ? { status: patch.status || null } : {}),
      ...(patch.fee !== undefined ? { fee: patch.fee === 'all' ? null : patch.fee } : {}),
      ...(patch.minFees !== undefined ? { minFees: patch.minFees > 0 ? String(patch.minFees) : null } : {}),
      ...(patch.newOnly !== undefined ? { new: patch.newOnly ? '1' : null } : {}),
      ...(patch.includeAll !== undefined ? { all: patch.includeAll ? '1' : null } : {}),
    });
  const clearSecondary = () => setFilter({ type: null, issuer: null, status: null, fee: null, minFees: null, new: null, all: null });
  const clearAll = () => setFilter({ type: null, issuer: null, status: null, fee: null, quote: null, minFees: null, new: null, all: null, dex: null, q: null, sort: null, dir: null });
  const selectionSummary = `${TRACKED_FAMILIES.filter((f) => dexes.includes(f))
    .map((f) => dexFamilyName(f))
    .join(' + ')} · ${quotes.join(' + ')}`;

  return (
    <div className="page markets">
      <div className="toolbar scanner-bar">
        <div className="toolbar-row toolbar-primary">
          <div className="filter-group filter-tf" role="group" aria-label="Timeframe">
            <span className="ctl-label" aria-hidden="true">
              Timeframe
            </span>
            <TimeframeSelect value={timeframe} onChange={(v) => setFilter({ tf: v === DEFAULT_TIMEFRAME ? null : v })} />
          </div>
          {/* Wide screens: the two multi-selects inline. Phones: one chip summarising them, opening a sheet (CSS switches). */}
          <MultiSeg label="DEX" options={DEX_OPTIONS} selected={dexes} onChange={(next) => setFilter({ dex: dexParam(next) })} className="filter-dex inline-only" />
          <MultiSeg label="Pool quote" options={QUOTE_OPTIONS} selected={quotes} onChange={(next) => setFilter({ quote: quoteParam(next) })} className="filter-quote inline-only" />
          <Popover
            open={selOpen}
            onOpenChange={setSelOpen}
            label="DEX and pool quote"
            className="selection-menu phone-only"
            trigger={(attrs) => (
              <button type="button" className={`selection-chip ${narrowed ? 'is-set' : ''}`.trim()} {...attrs}>
                <span className="ctl-label" aria-hidden="true">
                  DEX · Quote
                </span>
                <span className="selection-text">{narrowed ?? 'All DEXes · SOL + USDC'}</span>
                <Icon name="chevron-down" size={12} />
              </button>
            )}
          >
            <div className="fp">
              <div className="fp-head">
                <span className="fp-title">DEX and pool quote</span>
                <span className="fp-count">{selectionSummary}</span>
                <button type="button" className="fp-close" aria-label="Close" onClick={() => setSelOpen(false)}>
                  <Icon name="x" size={14} />
                </button>
              </div>
              <MultiSeg label="DEX" options={DEX_OPTIONS} selected={dexes} onChange={(next) => setFilter({ dex: dexParam(next) })} className="filter-dex" />
              <MultiSeg label="Pool quote" options={QUOTE_OPTIONS} selected={quotes} onChange={(next) => setFilter({ quote: quoteParam(next) })} className="filter-quote" />
              <p className="fp-help">Three lit DEX buttons mean every DEX; a lit quote means its pools are shown. At least one of each stays selected.</p>
              <div className="fp-foot">
                <button type="button" className="link-button fp-done" onClick={() => setSelOpen(false)}>
                  Done
                </button>
              </div>
            </div>
          </Popover>
          <label className={`search ${debounced ? 'is-set' : ''} ${searchOpen ? 'is-open' : ''}`.trim()}>
            <button type="button" className="search-toggle" aria-label={searchOpen ? 'Hide search' : 'Search assets'} onClick={() => setSearchOpen((v) => !v)}>
              <Icon name="search" size={14} />
            </button>
            <input type="search" placeholder="Search symbol, name or mint" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search assets" maxLength={64} />
          </label>
          <SortMenu timeframe={timeframe} dexes={dexes} quotes={quotes} sort={sort} direction={direction} onChange={onSort} />
          <FiltersPanel timeframe={timeframe} values={filterValues} options={filters.data ?? undefined} resultCount={total} onChange={onFilterChange} onClear={clearSecondary} />
          <MarketStats
            refreshing={refreshing}
            stats={first?.status === 'ok' && first.stats ? { total: first.total, totalVolume: first.stats.totalVolume, liveCount: first.stats.liveCount } : null}
            timeframe={shownTf}
            narrowed={narrowed}
            includeAll={includeAll}
            minFees={minFees}
          />
        </div>
      </div>

      <MarketStrip />

      {first?.status === 'error' ? <ErrorBanner message={first.error ?? 'Request failed'} onRetry={first.reload} /> : null}

      <div className="card-list" key={filterKey}>
        {Array.from({ length: count }, (_, i) => i * BATCH).map((offset) => (
          <AssetBatch
            key={offset}
            filterKey={filterKey}
            offset={offset}
            params={params}
            timeframe={timeframe}
            openMint={openMint}
            onToggleOthers={onToggleOthers}
            exclude={excludedBefore(summaries, offset)}
            onSummary={onSummary}
            dexes={dexes}
            quotes={quotes}
            includeAll={includeAll}
            minFees={minFees}
          />
        ))}
      </div>

      {first?.status === 'ok' && first.mints.length === 0 ? (
        <EmptyState title={filtered ? (narrowed ? `No assets with a ${narrowed} pool match these filters` : 'No assets match these filters') : 'No tokenized-asset markets discovered yet'}>
          {filtered ? (
            <button type="button" className="link-button" onClick={clearAll}>
              Clear filters
            </button>
          ) : (
            <p>Solume is synchronising issuer catalogues and scanning Meteora, Raydium and Orca pools. Markets appear here as soon as they are found.</p>
          )}
        </EmptyState>
      ) : null}

      {total !== null && total > 0 ? (
        <LoadMore
          loaded={loaded}
          total={total}
          canLoad={hasMore(last)}
          loading={count > 1 && last?.status !== 'ok' && last?.status !== 'error'}
          error={count > 1 && last?.status === 'error' ? (last.error ?? 'Request failed') : null}
          onLoad={loadNext}
          onRetry={() => last?.reload()}
        />
      ) : null}
    </div>
  );
}
