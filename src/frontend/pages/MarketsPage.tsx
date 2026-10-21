import { useEffect, useMemo, useState } from 'react';
import type { AssetListResponse, FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, DEFAULT_TIMEFRAME, SORT_FIELDS, TIMEFRAMES, type AssetSortField, type SortDirection, type Timeframe } from '../../shared/domain';
import { AssetTable } from '../components/AssetTable';
import { EmptyState, ErrorBanner } from '../components/common';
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
  const dex = qs.get('dex') ?? '';
  const status = qs.get('status') ?? '';
  const fee = pick(qs.get('fee'), ['all', 'none', 'bearing'] as const, 'all');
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
  const filterKey = [timeframe, sort, direction, type, issuer, dex, status, fee, newOnly, includeAll, debounced].join('|');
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
      dex,
      status,
      fee: fee === 'all' ? '' : fee,
      new: newOnly ? '1' : '',
      search: debounced,
      markets: includeAll ? 'all' : 'active',
      limit: PAGE,
      offset: page * PAGE,
    }),
    [timeframe, sort, direction, type, issuer, dex, status, fee, newOnly, debounced, includeAll, page],
  );
  const assets = useApi<AssetListResponse>('/api/assets', params, POLL_MS);
  const filters = useApi<FiltersResponse>('/api/filters', {}, 120_000);
  const data = assets.data;

  // The table's contribution to the header indicator: oldest live value shown,
  // or "refreshing" when a row's headline or volume split is being refreshed.
  useEffect(() => {
    if (!data) return reportLive('markets', { oldestAt: null, refreshing: true });
    let oldest: number | null = null;
    let refreshing = false;
    const take = (at: number | null) => {
      if (at !== null) oldest = oldest === null ? at : Math.min(oldest, at);
    };
    for (const a of data.items) {
      if (a.headlineStatus === 'refreshing') refreshing = true;
      take(a.headlineAt);
      if (a.split?.refreshing) refreshing = true;
      if (a.split?.status === 'ok') take(a.split.asOf);
    }
    reportLive('markets', { oldestAt: oldest, refreshing });
  }, [data]);
  useEffect(() => () => reportLive('markets', null), []);

  const onSort = (field: AssetSortField) => {
    if (field === sort) setQs({ dir: direction === 'desc' ? 'asc' : 'desc' });
    else setQs({ sort: field === 'volume' ? null : field, dir: field === 'symbol' || field === 'name' ? 'asc' : null });
  };
  const filtered = Boolean(type || issuer || dex || status || fee !== 'all' || newOnly || debounced || includeAll);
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
        <select className={dex ? 'is-set' : undefined} value={dex} onChange={(e) => setQs({ dex: e.target.value || null })} aria-label="DEX">
          <option value="">All DEXes</option>
          {(filters.data?.dexes ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} ({d.poolCount})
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
        <label className={`toggle ${includeAll ? 'is-set' : ''}`}>
          <input type="checkbox" checked={includeAll} onChange={(e) => setQs({ all: e.target.checked ? '1' : null })} />
          Include assets without pools
        </label>
        <div className="market-stats">
          {assets.refreshing ? <span className="spinner" aria-label="Refreshing" /> : null}
          {data ? (
            <>
              <span>
                <b>{data.total}</b> {data.total === 1 ? 'asset' : 'assets'}
              </span>
              <span title={`Sum of live (≤ 60 s) Jupiter token-level volume for the selected timeframe over ${data.liveCount} assets with live data`}>
                <b>{formatUsdCompact(data.totalVolume)}</b> {tf} volume
              </span>
            </>
          ) : null}
        </div>
      </div>

      {assets.error ? <ErrorBanner message={assets.error} onRetry={assets.reload} /> : null}

      <AssetTable
        items={data?.items ?? []}
        timeframe={timeframe}
        sort={sort}
        direction={direction}
        onSort={onSort}
        loading={assets.loading}
        lpReady={data?.lpReady ?? true}
        expanded={qs.get('open')}
        onToggle={(mint) => setQs({ open: mint })}
      />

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
                  dex: null,
                  status: null,
                  fee: null,
                  new: null,
                  all: null,
                  q: null,
                })
              }
            >
              Clear filters
            </button>
          ) : (
            <p>Solume is synchronising issuer catalogues and scanning Solana pools. Markets appear here as soon as they are found.</p>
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
        Live = refreshed within the last 60 seconds; anything older shows —. Volume is Jupiter&apos;s token-level figure across all venues. Meteora share and
        Top DEX use only live eligible pool volume (the exact verified mint against canonical USDC or SOL; Pump.fun excluded). Expand a row for its pools.
      </p>
    </div>
  );
}
