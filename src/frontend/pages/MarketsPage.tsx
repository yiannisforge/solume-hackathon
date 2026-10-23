import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AssetListResponse, FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, DEFAULT_TIMEFRAME, LP_SORT_ALIASES, QUOTE_FILTERS, SORT_FIELDS, TIMEFRAMES, type AssetSortField, type QuoteFilter, type SortDirection, type Timeframe } from '../../shared/domain';
import { AssetCard } from '../components/AssetCard';
import { EmptyState, ErrorBanner, SkeletonCards } from '../components/common';
import { TIMEFRAME_SHORT, TimeframeSelect } from '../components/TimeframeSelect';
import { useApi } from '../hooks/useApi';
import { useQueryState } from '../hooks/useRouter';
import { formatUsdCompact } from '../lib/format';
import { reportLive } from '../lib/live';

/** The visible page is what the live service keeps refreshed (≤ 60 s). */
const PAGE = 50;
/** Poll often enough that values shown are always well inside the 60 s window. */
const POLL_MS = 10_000;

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

  // Any filter/sort change returns to the first page.
  const filterKey = [timeframe, sort, direction, type, issuer, status, fee, quote, newOnly, includeAll, debounced].join('|');
  const [pageState, setPageState] = useState({ key: filterKey, page: 0 });
  const page = pageState.key === filterKey ? pageState.page : 0;
  const setPage = (fn: (p: number) => number) => setPageState({ key: filterKey, page: fn(page) });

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
      limit: PAGE,
      offset: page * PAGE,
    }),
    [timeframe, sort, direction, type, issuer, status, fee, quote, newOnly, debounced, includeAll, page],
  );
  // The previous response stays on screen while the next one is in flight (stale-while-revalidate);
  // cards keep rendering it with ITS timeframe, so labels and values never disagree during a switch.
  const assets = useApi<AssetListResponse>('/api/assets', params, POLL_MS);
  const filters = useApi<FiltersResponse>('/api/filters', {}, 120_000);
  const data = assets.data;
  const shownTf: Timeframe = data?.timeframe ?? timeframe;

  // The cards' contribution to the header indicator: oldest live value shown (headline and
  // visible pools), or "updating" when a headline or a visible pool has no live value yet.
  useEffect(() => {
    if (!data) return reportLive('markets', { oldestAt: null, refreshing: true });
    let oldest: number | null = null;
    let refreshing = false;
    // At 5M the Meteora figures measure the last COMPLETE 5-minute interval: shown beside the indicator.
    let window: { label: string; start: number; end: number } | null = null;
    const take = (at: number | null) => {
      if (at !== null) oldest = oldest === null ? at : Math.min(oldest, at);
    };
    for (const a of data.items) {
      if (a.headlineStatus === 'refreshing') refreshing = true;
      take(a.headlineAt);
      for (const p of [a.meteora?.usdc, a.meteora?.sol]) {
        if (!p) continue;
        if (p.liveAt === null) refreshing = true;
        take(p.liveAt);
        const w = p.windows?.[data.timeframe];
        if (!window && w && !w.partial && p.liveAt !== null) window = { label: `${TIMEFRAME_SHORT[data.timeframe]} pools measure`, start: w.start, end: w.end };
      }
    }
    reportLive('markets', { oldestAt: oldest, refreshing, window });
  }, [data]);
  useEffect(() => () => reportLive('markets', null), []);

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
          {assets.refreshing ? <span className="spinner" aria-label="Updating" title="Updating in the background; current values stay visible" /> : null}
          {data ? (
            <>
              <span>
                <b>{data.total}</b> {data.total === 1 ? 'asset' : 'assets'}
              </span>
              <span title={`Sum of live (≤ 60 s) Jupiter token-level volume for the selected timeframe over ${data.liveCount} assets with live data — not Meteora pool volume`}>
                <b>{formatUsdCompact(data.totalVolume)}</b> {TIMEFRAME_SHORT[shownTf]} token volume
              </span>
            </>
          ) : null}
        </div>
      </div>

      {assets.error ? <ErrorBanner message={assets.error} onRetry={assets.reload} /> : null}

      <div className="card-list">
        {assets.loading && !data ? <SkeletonCards count={6} /> : null}
        {(data?.items ?? []).map((a) => (
          <AssetCard key={a.mint} a={a} timeframe={shownTf} lpReady={data?.lpReady ?? true} othersOpen={openMint === a.mint} onToggleOthers={onToggleOthers} />
        ))}
      </div>

      {data && data.items.length === 0 ? (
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

      {data && data.total > PAGE ? (
        <div className="pager">
          <button type="button" onClick={() => setPage((p) => Math.max(0, p - 1))} disabled={page === 0}>
            ← Prev
          </button>
          <span className="muted">
            {data.offset + 1}–{data.offset + data.items.length} of {data.total}
          </span>
          <button type="button" onClick={() => setPage((p) => p + 1)} disabled={data.offset + data.items.length >= data.total}>
            Next →
          </button>
        </div>
      ) : null}

      <p className="footnote">
        Live = refreshed within the last 60 seconds; a value whose replacement has not arrived stays visible until then, after which it shows —. TOKEN VOLUME is
        Jupiter&apos;s token-level volume across all of Solana, not Meteora pool volume. SOL LP SCORE and USDC LP SCORE are the asset&apos;s best SOL-quoted and
        best USDC-quoted Meteora pools for the selected timeframe, each ranked against every scoreable Meteora pool for that timeframe and independent of the other.
      </p>
    </div>
  );
}
