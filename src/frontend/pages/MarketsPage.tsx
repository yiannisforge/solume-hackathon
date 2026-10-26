import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, DEFAULT_TIMEFRAME, LP_SORT_ALIASES, QUOTE_FILTERS, SORT_FIELDS, TIMEFRAMES, type AssetSortField, type QuoteFilter, type SortDirection, type Timeframe } from '../../shared/domain';
import { AssetBatch } from '../components/AssetBatch';
import { EmptyState, ErrorBanner } from '../components/common';
import { LoadMore } from '../components/LoadMore';
import { TIMEFRAME_SHORT, TimeframeSelect } from '../components/TimeframeSelect';
import { useApi } from '../hooks/useApi';
import { useQueryState } from '../hooks/useRouter';
import { formatUsdCompact } from '../lib/format';
import { BATCH, excludedBefore, hasMore, lastBatch, loadedCount, type BatchSummary, type Summaries } from '../lib/paging';

function pick<T extends string>(value: string | null, allowed: readonly T[], fallback: T): T {
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

export function MarketsPage() {
  const [qs, setQs] = useQueryState();
  const timeframe = pick<Timeframe>(qs.get('tf'), TIMEFRAMES, DEFAULT_TIMEFRAME);
  const sort = pick<AssetSortField>(qs.get('sort'), SORT_FIELDS, 'volume');
  const direction: SortDirection = qs.get('dir') === 'asc' ? 'asc' : 'desc';
  const type = qs.get('type') ?? '';
  const issuer = qs.get('issuer') ?? '';
  const status = qs.get('status') ?? '';
  const fee = pick(qs.get('fee'), ['all', 'none', 'bearing'] as const, 'all');
  const quote = pick<QuoteFilter>(qs.get('quote'), QUOTE_FILTERS, 'all');
  const newOnly = qs.get('new') === '1';
  const includeAll = qs.get('all') === '1';
  const [search, setSearch] = useState(qs.get('q') ?? '');
  const [debounced, setDebounced] = useState(search);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebounced(search.trim());
      setQs({ q: search.trim() || null });
    }, 250);
    return () => window.clearTimeout(id);
  }, [search, setQs]);

  // Any filter / sort / timeframe change starts again from the first 20; batches of the previous state are dropped, never appended to.
  const filterKey = [timeframe, sort, direction, type, issuer, status, fee, quote, newOnly, includeAll, debounced].join('|');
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
      quote: quote === 'all' ? '' : quote,
      new: newOnly ? '1' : '',
      search: debounced,
      markets: includeAll ? 'all' : 'active',
    }),
    [timeframe, sort, direction, type, issuer, status, fee, quote, newOnly, debounced, includeAll],
  );
  const filters = useApi<FiltersResponse>('/api/filters', {}, 120_000);

  const first = summaries[0];
  const last = lastBatch(summaries, count);
  const loaded = loadedCount(summaries);
  const total = first?.status === 'ok' ? first.total : null;
  const shownTf: Timeframe = first?.stats?.timeframe ?? timeframe;
  const refreshing = Object.values(summaries).some((s) => s?.refreshing);

  // Sort: a field (its natural direction first) and an explicit direction toggle.
  const onSortField = (field: AssetSortField) => setQs({ sort: field === 'volume' ? null : field, dir: field === 'symbol' || field === 'name' ? 'asc' : null });
  const toggleDirection = () => setQs({ dir: direction === 'desc' ? 'asc' : 'desc' });
  const openMint = qs.get('open');
  // Stable, so memoised cards do not re-render when the page does.
  const onToggleOthers = useCallback((mint: string, open: boolean) => setQs({ open: open ? mint : null }), [setQs]);
  const filtered = Boolean(type || issuer || status || fee !== 'all' || quote !== 'all' || newOnly || debounced || includeAll);
  const tf = TIMEFRAME_SHORT[timeframe];

  return (
    <div className="page markets">
      <div className="market-toolbar">
        <TimeframeSelect value={timeframe} onChange={(v) => setQs({ tf: v === DEFAULT_TIMEFRAME ? null : v })} />
        <input
          type="search"
          className={debounced ? 'is-set' : undefined}
          placeholder="Search symbol, name or mint"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          aria-label="Search assets"
          maxLength={64}
        />
        <select className={type ? 'is-set' : undefined} value={type} onChange={(e) => setQs({ type: e.target.value || null })} aria-label="Asset type">
          <option value="">All types</option>
          {(filters.data?.assetTypes ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {ASSET_TYPE_LABELS[t.id]} ({t.count})
            </option>
          ))}
        </select>
        <select className={issuer ? 'is-set' : undefined} value={issuer} onChange={(e) => setQs({ issuer: e.target.value || null })} aria-label="Issuer">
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
          onChange={(e) => setQs({ fee: e.target.value === 'all' ? null : e.target.value })}
          aria-label="Transfer fee"
        >
          <option value="all">Transfer fee: all</option>
          <option value="none">No fee</option>
          <option value="bearing">Fee-bearing</option>
        </select>
        <select
          className={quote !== 'all' ? 'is-set' : undefined}
          value={quote}
          onChange={(e) => setQs({ quote: e.target.value === 'all' ? null : e.target.value })}
          aria-label="Quote pools"
          title="Which quote currency the asset's eligible Meteora pools must include (SOL = WSOL, USDC = canonical USDC)"
        >
          <option value="all">Quote pools: All</option>
          <option value="sol">Quote pools: SOL</option>
          <option value="usdc">Quote pools: USDC</option>
          <option value="both">Quote pools: Both</option>
        </select>
        <select
          className={status ? 'is-set' : undefined}
          value={status}
          onChange={(e) => setQs({ status: e.target.value || null })}
          aria-label="Verification status"
        >
          <option value="">All verified</option>
          <option value="verified">Verified (issuer)</option>
          <option value="corroborated">Verified (independent)</option>
        </select>
        <label className={`toggle ${newOnly ? 'is-set' : ''}`}>
          <input type="checkbox" checked={newOnly} onChange={(e) => setQs({ new: e.target.checked ? '1' : null })} />
          New only
        </label>
        <label
          className={`toggle ${includeAll ? 'is-set' : ''}`}
          title="Off: only assets with at least one eligible Meteora USDC or SOL pool. On: every verified asset, including those without a Meteora pool."
        >
          <input type="checkbox" checked={includeAll} onChange={(e) => setQs({ all: e.target.checked ? '1' : null })} />
          Include assets without Meteora pools
        </label>
        <span className="sort-ctl">
          <select className={sort !== 'volume' ? 'is-set' : undefined} value={sort} onChange={(e) => onSortField(e.target.value as AssetSortField)} aria-label="Sort by">
            <option value="volume">Sort: {tf} token volume</option>
            <option value="lp_sol">Sort: {tf} SOL LP score</option>
            <option value="lp_usdc">Sort: {tf} USDC LP score</option>
            <option value="vol_tvl">Sort: {tf} Vol/TVL</option>
            <option value="sol_vol_tvl">Sort: {tf} SOL Vol/TVL</option>
            <option value="usdc_vol_tvl">Sort: {tf} USDC Vol/TVL</option>
            <option value="sol_pool_volume">Sort: {tf} SOL pool volume</option>
            <option value="usdc_pool_volume">Sort: {tf} USDC pool volume</option>
            {LP_SORT_ALIASES.has(sort) ? <option value={sort}>Sort: {tf} LP score (best of SOL / USDC)</option> : null}
            <option value="change">Sort: {tf} change</option>
            <option value="price">Sort: price</option>
            <option value="liquidity">Sort: liquidity</option>
            <option value="symbol">Sort: symbol</option>
            <option value="first_seen">Sort: newest</option>
          </select>
          <button type="button" className="dir-btn" onClick={toggleDirection} aria-label={direction === 'desc' ? 'Descending (click for ascending)' : 'Ascending (click for descending)'} title={direction === 'desc' ? 'Descending' : 'Ascending'}>
            {direction === 'desc' ? '↓' : '↑'}
          </button>
        </span>
        <div className="market-stats">
          {refreshing ? <span className="spinner" aria-label="Updating" title="Updating in the background; current values stay visible" /> : null}
          {first?.status === 'ok' && first.stats ? (
            <>
              <span>
                <b>{first.total}</b> {first.total === 1 ? 'asset' : 'assets'}
              </span>
              <span title={`Sum of live (≤ 60 s) Jupiter token-level volume for the selected timeframe over ${first.stats.liveCount} assets with live data — not Meteora pool volume`}>
                <b>{formatUsdCompact(first.stats.totalVolume)}</b> {TIMEFRAME_SHORT[shownTf]} token volume
              </span>
            </>
          ) : null}
        </div>
      </div>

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
          />
        ))}
      </div>

      {first?.status === 'ok' && first.mints.length === 0 ? (
        <EmptyState title={filtered ? 'No assets match these filters' : 'No tokenized-asset markets discovered yet'}>
          {filtered ? (
            <button
              type="button"
              className="link-button"
              onClick={() =>
                setQs({
                  type: null,
                  issuer: null,
                  status: null,
                  fee: null,
                  quote: null,
                  new: null,
                  all: null,
                  q: null,
                })
              }
            >
              Clear filters
            </button>
          ) : (
            <p>Solume is synchronising issuer catalogues and scanning Meteora pools. Markets appear here as soon as they are found.</p>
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
