import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, DEFAULT_TIMEFRAME, LP_SORT_ALIASES, SORT_FIELDS, TIMEFRAMES, type AssetSortField, type SortDirection, type Timeframe } from '../../shared/domain';
import { dexFamilyName } from '../../shared/eligibility';
import { TRACKED_FAMILIES, dexParam, parseDexParam, parseQuoteParam, quoteParam, selectionLabel, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import { TOKEN_VOLUME_TEXT } from '../components/DexVolume';
import { AssetBatch } from '../components/AssetBatch';
import { EmptyState, ErrorBanner } from '../components/common';
import { MultiSeg, type SegOption } from '../components/FilterSeg';
import { Icon } from '../components/Icon';
import { LoadMore } from '../components/LoadMore';
import { MarketStrip } from '../components/MarketStrip';
import { TIMEFRAME_SHORT, TimeframeSelect } from '../components/TimeframeSelect';
import { useApi } from '../hooks/useApi';
import { useQueryState } from '../hooks/useRouter';
import { formatUsdCompact } from '../lib/format';
import { BATCH, excludedBefore, hasMore, lastBatch, loadedCount, type BatchSummary, type Summaries } from '../lib/paging';

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** Minimum LP fees steps (USD); 0 = any. The URL value is one of these, anything else reads as any. */
export const MIN_FEES_STEPS = [1, 5, 10, 25, 50, 100] as const;
export function parseMinFees(value: string | null): number {
  const n = Number(value);
  return (MIN_FEES_STEPS as readonly number[]).includes(n) ? n : 0;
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

export function MarketsPage() {
  const [qs, setQs] = useQueryState();
  const timeframe = pick<Timeframe>(qs.get('tf'), TIMEFRAMES, DEFAULT_TIMEFRAME);
  const sort = pick<AssetSortField>(qs.get('sort'), SORT_FIELDS, 'volume');
  const direction: SortDirection = qs.get('dir') === 'asc' ? 'asc' : 'desc';
  const type = qs.get('type') ?? '';
  const issuer = qs.get('issuer') ?? '';
  const status = qs.get('status') ?? '';
  const fee = pick(qs.get('fee'), ['all', 'none', 'bearing'] as const, 'all');
  // The scanner selection: which tracked DEXes and pool quotes the universe is built from (multi-select, URL-backed;
  // legacy `dex=all`, `quote=all`, `quote=both` read as everything). Never changes an LP Score: scores stay relative to their own DEX.
  const dexes = useMemo(() => parseDexParam(qs.get('dex')), [qs]);
  const quotes = useMemo(() => parseQuoteParam(qs.get('quote')), [qs]);
  const dexQ = dexParam(dexes) ?? '';
  const quoteQ = quoteParam(quotes) ?? '';
  const newOnly = qs.get('new') === '1';
  const includeAll = qs.get('all') === '1';
  // Minimum LP-attributable fees for the selected timeframe (URL `minFees=25`; absent = any). Server-side: an asset
  // needs a matching pool whose live fees reach the floor, and rows below it are not shown as matches.
  const minFees = parseMinFees(qs.get('minFees'));
  const [search, setSearch] = useState(qs.get('q') ?? '');
  const [debounced, setDebounced] = useState(search);
  // Narrow screens fold the secondary filter row behind a "Filters" button; wide screens always show it (CSS).
  const [filtersOpen, setFiltersOpen] = useState(false);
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

  // Sort: a field (its natural direction first) and an explicit direction toggle.
  const onSortField = (field: AssetSortField) => setFilter({ sort: field === 'volume' ? null : field, dir: field === 'symbol' || field === 'name' ? 'asc' : null });
  const toggleDirection = () => setFilter({ dir: direction === 'desc' ? 'asc' : 'desc' });
  const openMint = qs.get('open');
  // Stable, so memoised cards do not re-render when the page does.
  const onToggleOthers = useCallback((mint: string, open: boolean) => setQs({ open: open ? mint : null }), [setQs]);
  const narrowed = selectionLabel(dexes, quotes);
  const activeFilters = [type, issuer, status, fee !== 'all', minFees > 0, newOnly, includeAll].filter(Boolean).length;
  const filtered = activeFilters > 0 || narrowed !== null || Boolean(debounced);
  const tf = TIMEFRAME_SHORT[timeframe];
  const clearFilters = () =>
    setFilter({
      type: null,
      issuer: null,
      status: null,
      fee: null,
      quote: null,
      minFees: null,
      new: null,
      all: null,
      dex: null,
      q: null,
    });

  return (
    <div className="page markets">
      <div className="toolbar">
        <div className="toolbar-row toolbar-primary">
          <div className="filter-group" role="group" aria-label="Timeframe">
            <span className="ctl-label" aria-hidden="true">
              Timeframe
            </span>
            <TimeframeSelect value={timeframe} onChange={(v) => setFilter({ tf: v === DEFAULT_TIMEFRAME ? null : v })} />
          </div>
          <MultiSeg label="DEX" options={DEX_OPTIONS} selected={dexes} onChange={(next) => setFilter({ dex: dexParam(next) })} className="filter-dex" />
          <MultiSeg label="Pool quote" options={QUOTE_OPTIONS} selected={quotes} onChange={(next) => setFilter({ quote: quoteParam(next) })} className="filter-quote" />
          <label className={`search ${debounced ? 'is-set' : ''}`}>
            <Icon name="search" size={14} />
            <input type="search" placeholder="Search symbol, name or mint" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search assets" maxLength={64} />
          </label>
          <span className="sort-ctl">
            <span className="ctl-label" aria-hidden="true">
              Sort
            </span>
            <select className={sort !== 'volume' ? 'is-set' : undefined} value={sort} onChange={(e) => onSortField(e.target.value as AssetSortField)} aria-label="Sort by">
              <optgroup label="General">
                <option value="volume">{tf} token volume</option>
                <option value="change">{tf} change</option>
                <option value="price">Price</option>
                <option value="liquidity">Liquidity</option>
                <option value="symbol">Symbol</option>
                <option value="first_seen">Newest</option>
              </optgroup>
              <optgroup label="Meteora LP Score (Meteora pools only)">
                <option value="lp_sol">{tf} SOL LP score · Meteora</option>
                <option value="lp_usdc">{tf} USDC LP score · Meteora</option>
              </optgroup>
              <optgroup label="Raydium LP Score (Raydium pools only)">
                <option value="lp_sol_raydium">{tf} SOL LP score · Raydium</option>
                <option value="lp_usdc_raydium">{tf} USDC LP score · Raydium</option>
              </optgroup>
              <optgroup label="Orca LP Score (Orca pools only)">
                <option value="lp_sol_orca">{tf} SOL LP score · Orca</option>
                <option value="lp_usdc_orca">{tf} USDC LP score · Orca</option>
              </optgroup>
              <optgroup label="Meteora pool ratios">
                <option value="vol_tvl">{tf} Vol/TVL</option>
                <option value="sol_vol_tvl">{tf} SOL Vol/TVL</option>
                <option value="usdc_vol_tvl">{tf} USDC Vol/TVL</option>
                <option value="sol_pool_volume">{tf} SOL pool volume</option>
                <option value="usdc_pool_volume">{tf} USDC pool volume</option>
              </optgroup>
              {LP_SORT_ALIASES.has(sort) ? <option value={sort}>{tf} LP score · Meteora (best of SOL / USDC)</option> : null}
            </select>
            <button
              type="button"
              className="dir-btn"
              onClick={toggleDirection}
              aria-label={direction === 'desc' ? 'Descending (click for ascending)' : 'Ascending (click for descending)'}
              title={direction === 'desc' ? 'Descending' : 'Ascending'}
            >
              <Icon name={direction === 'desc' ? 'arrow-down' : 'arrow-up'} size={14} />
            </button>
          </span>
          <button
            type="button"
            className={`filters-toggle ${activeFilters > 0 ? 'is-set' : ''}`}
            aria-expanded={filtersOpen}
            aria-controls="market-filters"
            onClick={() => setFiltersOpen((v) => !v)}
          >
            <Icon name="filter" size={14} />
            Filters
            {activeFilters > 0 ? <span className="count">{activeFilters}</span> : null}
          </button>
          <div className="market-stats">
            {refreshing ? <span className="spinner" aria-label="Updating" title="Updating in the background; current values stay visible" /> : null}
            {first?.status === 'ok' && first.stats ? (
              <>
                <span
                  className="stat"
                  title={
                    narrowed
                      ? `Assets with at least one eligible pool matching the selection (${narrowed})${includeAll ? ', plus assets without a matching pool' : ''}`
                      : `Assets with at least one eligible pool on a tracked DEX (Meteora, Raydium or Orca) quoted in SOL or USDC${includeAll ? ', plus assets without one' : ''}`
                  }
                >
                  <b>{first.total}</b>
                  <span className="stat-label">
                    {first.total === 1 ? 'asset' : 'assets'}
                    {narrowed ? <span className="stat-sel"> · {narrowed}</span> : null}
                  </span>
                </span>
                <span
                  className="stat"
                  title={`Sum of live (≤ 60 s) token-level volume for the selected timeframe over ${first.stats.liveCount} assets with live data. ${TOKEN_VOLUME_TEXT}`}
                >
                  <b>{formatUsdCompact(first.stats.totalVolume)}</b>
                  <span className="stat-label">{TIMEFRAME_SHORT[shownTf]} token volume</span>
                </span>
              </>
            ) : null}
          </div>
        </div>
        <div id="market-filters" className={`toolbar-row toolbar-filters ${filtersOpen ? 'is-open' : ''}`}>
          <select className={type ? 'is-set' : undefined} value={type} onChange={(e) => setFilter({ type: e.target.value || null })} aria-label="Asset type">
            <option value="">All types</option>
            {(filters.data?.assetTypes ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {ASSET_TYPE_LABELS[t.id]} ({t.count})
              </option>
            ))}
          </select>
          <select className={issuer ? 'is-set' : undefined} value={issuer} onChange={(e) => setFilter({ issuer: e.target.value || null })} aria-label="Issuer">
            <option value="">All issuers</option>
            {(filters.data?.issuers ?? []).map((i) => (
              <option key={i.id} value={i.id}>
                {i.name} ({i.count})
              </option>
            ))}
          </select>
          <select
            className={fee !== 'all' ? 'is-set' : undefined}
            value={fee}
            onChange={(e) => setFilter({ fee: e.target.value === 'all' ? null : e.target.value })}
            aria-label="Transfer fee"
          >
            <option value="all">Transfer fee: all</option>
            <option value="none">No transfer fee</option>
            <option value="bearing">Fee-bearing</option>
          </select>
          <select
            className={minFees > 0 ? 'is-set' : undefined}
            value={String(minFees)}
            onChange={(e) => setFilter({ minFees: e.target.value === '0' ? null : e.target.value })}
            aria-label="Minimum LP fees"
            title={`Minimum LP-attributable fees in the selected timeframe (${tf}) for at least one pool matching the selected DEXes and pool quotes. Pools below the floor, or without a fee figure, do not count; nothing is estimated to meet it.`}
          >
            <option value="0">Min LP fees: any</option>
            {MIN_FEES_STEPS.map((v) => (
              <option key={v} value={String(v)}>
                Min LP fees: ${v} · {tf}
              </option>
            ))}
          </select>
          <select
            className={status ? 'is-set' : undefined}
            value={status}
            onChange={(e) => setFilter({ status: e.target.value || null })}
            aria-label="Verification status"
          >
            <option value="">All verified</option>
            <option value="verified">Verified (issuer)</option>
            <option value="corroborated">Verified (independent)</option>
          </select>
          <label className={`toggle ${newOnly ? 'is-set' : ''}`}>
            <input type="checkbox" checked={newOnly} onChange={(e) => setFilter({ new: e.target.checked ? '1' : null })} />
            New only
          </label>
          <label
            className={`toggle ${includeAll ? 'is-set' : ''}`}
            title="Off: only assets with at least one eligible pool matching the selected DEXes and pool quotes. On: every verified asset, including those without a matching pool."
          >
            <input type="checkbox" checked={includeAll} onChange={(e) => setFilter({ all: e.target.checked ? '1' : null })} />
            Include assets without matching pools
          </label>
          {filtered ? (
            <button type="button" className="clear-btn" onClick={clearFilters}>
              <Icon name="x" size={12} />
              Clear
            </button>
          ) : null}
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
            <button type="button" className="link-button" onClick={clearFilters}>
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
