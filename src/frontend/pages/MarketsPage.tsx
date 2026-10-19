import { useEffect, useMemo, useState } from 'react';
import type { AssetListItem, AssetListResponse, FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, DEFAULT_TIMEFRAME, SORT_FIELDS, TIMEFRAMES, type AssetSortField, type SortDirection, type Timeframe } from '../../shared/domain';
import { AssetTable } from '../components/AssetTable';
import { EmptyState, ErrorBanner } from '../components/common';
import { TIMEFRAME_SHORT, TimeframeSelect } from '../components/TimeframeSelect';
import { useApi } from '../hooks/useApi';
import { useQueryState } from '../hooks/useRouter';
import { dexBreakdown, mergePools, newPoolsFor, useBrowserPools, useNewPoolsVersion, useNewPoolWatcher } from '../lib/browser-pools';
import { formatUsdCompact, timeAgo } from '../lib/format';

const PAGE = 100;
/** Top-ranked assets whose live pool data the browser loads (≈1 GeckoTerminal call each per minute). */
const LIVE_POOL_PREFETCH = 10;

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
  const assets = useApi<AssetListResponse>('/api/assets', params, 30_000);
  const filters = useApi<FiltersResponse>('/api/filters', {}, 120_000);
  const data = assets.data;

  // Live pool data from the browser for the top-ranked assets on screen (and
  // any asset searched for explicitly).
  const liveMints = useMemo(
    () => (data?.items ?? []).filter((a) => a.poolCount > 0 || debounced !== '').slice(0, LIVE_POOL_PREFETCH).map((a) => a.mint),
    [data, debounced],
  );
  const live = useBrowserPools(liveMints, 1);

  // New eligible pools created while Solume is open (GeckoTerminal feed, 1 call/min).
  const universeRes = useApi<{ assets: [string, string][] }>('/api/universe', {}, 600_000);
  const universe = useMemo(() => (universeRes.data ? new Map(universeRes.data.assets) : null), [universeRes.data]);
  useNewPoolWatcher(universe);
  const newVersion = useNewPoolsVersion();

  const dexesFor = (a: AssetListItem) => {
    const browser = [...(live.get(a.mint)?.pools ?? []), ...newPoolsFor(a.mint)];
    if (browser.length === 0) return a.dexes;
    // Live pools for this timeframe, plus any server-known DEX the live page did not include.
    const merged = dexBreakdown(mergePools([], browser), timeframe);
    const ids = new Set(merged.map((d) => d.dexId));
    return [...merged, ...a.dexes.filter((d) => !ids.has(d.dexId))].sort((x, y) => y.volume - x.volume);
  };
  const hasLiveNewPool = (a: AssetListItem) => {
    void newVersion;
    return newPoolsFor(a.mint).length > 0;
  };

  const onSort = (field: AssetSortField) => {
    if (field === sort) setQs({ dir: direction === 'desc' ? 'asc' : 'desc' });
    else setQs({ sort: field === 'volume' ? null : field, dir: field === 'symbol' || field === 'name' ? 'asc' : null });
  };
  const filtered = Boolean(type || issuer || dex || status || fee !== 'all' || newOnly || debounced || includeAll);
  const tf = TIMEFRAME_SHORT[timeframe];

  return (
    <div className="page">
      <div className="toolbar">
        <TimeframeSelect value={timeframe} onChange={(v) => setQs({ tf: v === DEFAULT_TIMEFRAME ? null : v })} />
        <div className="summary-line">
          {data ? (
            <>
              <span>
                <strong>{data.total}</strong> asset{data.total === 1 ? '' : 's'} trading
              </span>
              <span className="sep">·</span>
              <span title="Sum of Jupiter token-level volume for the selected timeframe over the assets listed">
                <strong className="tabular">{formatUsdCompact(data.totalVolume)}</strong> {tf} token volume
              </span>
              <span className="sep">·</span>
              <span className={data.marketDataStale ? 'warn' : 'muted'} title="Last successful Jupiter refresh">
                updated {timeAgo(data.marketDataAsOf)}
              </span>
              {assets.refreshing ? <span className="spinner" aria-label="Refreshing" /> : null}
            </>
          ) : null}
        </div>
      </div>

      <div className="filters">
        <input type="search" placeholder="Search symbol, name or mint" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search assets" maxLength={64} />
        <select value={type} onChange={(e) => setQs({ type: e.target.value || null })} aria-label="Asset type">
          <option value="">All types</option>
          {(filters.data?.assetTypes ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {ASSET_TYPE_LABELS[t.id]} ({t.count})
            </option>
          ))}
        </select>
        <select value={issuer} onChange={(e) => setQs({ issuer: e.target.value || null })} aria-label="Issuer">
          <option value="">All issuers</option>
          {(filters.data?.issuers ?? []).map((i) => (
            <option key={i.id} value={i.id}>
              {i.name} ({i.count})
            </option>
          ))}
        </select>
        <select value={dex} onChange={(e) => setQs({ dex: e.target.value || null })} aria-label="DEX">
          <option value="">All DEXes</option>
          {(filters.data?.dexes ?? []).map((d) => (
            <option key={d.id} value={d.id}>
              {d.name} ({d.poolCount})
            </option>
          ))}
        </select>
        <select value={fee} onChange={(e) => setQs({ fee: e.target.value === 'all' ? null : e.target.value })} aria-label="Transfer fee">
          <option value="all">Transfer fee: All</option>
          <option value="none">No fee</option>
          <option value="bearing">Fee-bearing</option>
        </select>
        <select value={status} onChange={(e) => setQs({ status: e.target.value || null })} aria-label="Verification status">
          <option value="">Verified + corroborated</option>
          <option value="verified">Verified only</option>
          <option value="corroborated">Corroborated only</option>
        </select>
        <label className="toggle">
          <input type="checkbox" checked={newOnly} onChange={(e) => setQs({ new: e.target.checked ? '1' : null })} />
          New only
        </label>
        <label className="toggle">
          <input type="checkbox" checked={includeAll} onChange={(e) => setQs({ all: e.target.checked ? '1' : null })} />
          Include assets without pools
        </label>
      </div>

      {data?.marketDataStale && data.items.length > 0 ? (
        <div className="banner banner-warn" role="status">
          Market data is delayed — last successful refresh {timeAgo(data.marketDataAsOf)}. Showing the most recent known values.
        </div>
      ) : null}
      {assets.error ? <ErrorBanner message={assets.error} onRetry={assets.reload} /> : null}

      <AssetTable
        items={data?.items ?? []}
        timeframe={timeframe}
        sort={sort}
        direction={direction}
        onSort={onSort}
        loading={assets.loading}
        expanded={qs.get('open')}
        onToggle={(mint) => setQs({ open: mint })}
        dexesFor={dexesFor}
        hasLiveNewPool={hasLiveNewPool}
      />

      {data && data.items.length === 0 ? (
        <EmptyState title={filtered ? 'No assets match these filters' : 'No tokenized-asset markets discovered yet'}>
          {filtered ? (
            <button type="button" className="link-button" onClick={() => setQs({ type: null, issuer: null, dex: null, status: null, fee: null, new: null, all: null, q: null })}>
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

      <p className="muted small footnote">
        Volume is Jupiter&apos;s token-level figure across all venues. Markets lists only pools pairing the exact verified mint with canonical USDC or SOL (Pump.fun
        excluded); expand a row to see them.
      </p>
    </div>
  );
}
