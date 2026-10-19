import { useMemo } from 'react';
import type { AssetDetailResponse, AssetPoolsResponse } from '../../shared/api-types';
import type { Timeframe } from '../../shared/domain';
import { useApi } from '../hooks/useApi';
import { mergePools, newPoolsFor, sortByVolume, useBrowserPools, useNewPoolsVersion } from '../lib/browser-pools';
import { formatDate, formatUsdCompact, timeAgo } from '../lib/format';
import { Address, ErrorBanner, Links, StatusBadge } from './common';
import { PoolTable } from './PoolTable';
import { TIMEFRAME_SHORT } from './TimeframeSelect';
import { TransferFeeDetails } from './TransferFee';

const STRENGTH_LABEL: Record<string, string> = {
  first_party: 'Issuer source',
  third_party: 'Independent registry',
  heuristic: 'Heuristic',
  manual: 'Manual review',
};

/** Expanded row: eligible SOL/USDC pools (server + live browser data), identity, transfer fee. */
export function AssetExpansion({ mint, timeframe }: { mint: string; timeframe: Timeframe }) {
  const server = useApi<AssetPoolsResponse>(`/api/assets/${mint}/pools`, { timeframe }, 30_000);
  const detail = useApi<AssetDetailResponse>(`/api/assets/${mint}`, { timeframe });
  // Expanded rows get top priority in the browser's GeckoTerminal queue.
  const live = useBrowserPools(useMemo(() => [mint], [mint]), 10);
  const newVersion = useNewPoolsVersion();
  const entry = live.get(mint);

  const pools = useMemo(() => {
    void newVersion;
    const merged = mergePools(server.data?.pools ?? [], [...(entry?.pools ?? []), ...newPoolsFor(mint)]);
    return sortByVolume(merged, timeframe);
  }, [server.data, entry, mint, timeframe, newVersion]);
  const total = pools.reduce((s, p) => s + (p.volumes[timeframe] ?? 0), 0);

  return (
    <div className="expansion">
      <section>
        <div className="section-head">
          <h3>SOL / USDC pools</h3>
          <span className="muted">
            {pools.length} pool{pools.length === 1 ? '' : 's'} · {TIMEFRAME_SHORT[timeframe]} pool volume <strong className="tabular">{formatUsdCompact(total)}</strong>
            {entry?.pending ? <span className="spinner inline" aria-label="Loading live pool data" /> : null}
          </span>
        </div>
        {server.error && !server.data ? <ErrorBanner message={server.error} onRetry={server.reload} /> : null}
        {server.loading && pools.length === 0 ? <div className="skeleton block" /> : null}
        {!server.loading && pools.length === 0 && !entry?.pending ? (
          <p className="muted">No eligible SOL/USDC pool found for this mint (Pump.fun and other quote tokens are excluded).</p>
        ) : null}
        {pools.length > 0 ? <PoolTable pools={pools} timeframe={timeframe} /> : null}
        <p className="muted small">
          Pool volumes are per market and need not add up to the headline VOLUME, which is Jupiter&apos;s token-level figure across all venues.
          {entry?.at ? <> Live pool data from GeckoTerminal via your browser, {timeAgo(entry.at)}.</> : null}
          {entry?.error ? <> Live pool data unavailable ({entry.error}); showing Solume&apos;s stored data.</> : null}
        </p>
      </section>

      {detail.data ? (
        <section className="identity">
          <div className="section-head">
            <h3>Transfer fee</h3>
          </div>
          <TransferFeeDetails fee={detail.data.asset.transferFee} />

          <div className="section-head">
            <h3>Identity</h3>
            <StatusBadge status={detail.data.asset.status} />
          </div>
          <dl className="kv">
            <dt>Mint</dt>
            <dd>
              <Address value={detail.data.asset.mint} label="mint address" />
            </dd>
            <dt>Issuer</dt>
            <dd>{detail.data.asset.issuer ?? '—'}</dd>
            <dt>Product</dt>
            <dd>
              {detail.data.asset.name}
              {detail.data.asset.isin ? <span className="muted"> · ISIN {detail.data.asset.isin}</span> : null}
            </dd>
            <dt>First seen</dt>
            <dd>{formatDate(detail.data.asset.firstSeen)}</dd>
            <dt>Explorers</dt>
            <dd>
              <Links links={detail.data.asset.links} />
            </dd>
          </dl>
          <table className="evidence-table">
            <thead>
              <tr>
                <th>Evidence source</th>
                <th>Kind</th>
                <th>Last observed</th>
                <th>Reference</th>
              </tr>
            </thead>
            <tbody>
              {detail.data.evidence.map((e) => (
                <tr key={`${e.sourceId}:${e.evidenceType}`}>
                  <td>{e.sourceLabel}</td>
                  <td>
                    <span className={`strength strength-${e.strength}`}>{STRENGTH_LABEL[e.strength] ?? e.strength}</span>
                  </td>
                  <td className="muted" title={formatDate(e.observedAt)}>
                    {timeAgo(e.observedAt)}
                  </td>
                  <td>{e.reference ? <Links links={[{ label: 'source', url: e.reference }]} /> : <span className="muted">—</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}
    </div>
  );
}
