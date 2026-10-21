import { useEffect, useMemo, useState } from 'react';
import type { AssetDetailResponse, AssetPoolsResponse, PoolView, VolumeSplitView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { useApi } from '../hooks/useApi';
import { useNow } from '../hooks/useNow';
import { formatDate, formatUsdCompact, timeAgo } from '../lib/format';
import { isLiveAt, reportLive } from '../lib/live';
import { Address, ErrorBanner, Links, StatusBadge } from './common';
import { TransferFeeWarning } from './LpScore';
import { PoolTable } from './PoolTable';
import { TransferFeeDetails } from './TransferFee';

const STRENGTH_LABEL: Record<string, string> = {
  first_party: 'Issuer source',
  third_party: 'Independent registry',
  heuristic: 'Heuristic',
  manual: 'Manual review',
};

/** Expanded pools refresh every 10 s (the live service refreshes them every ~15 s while open). */
const POLL_MS = 10_000;

const pct = (share: number) => `${Math.round(share * 100)}%`;

/** "Measured 1H volume   Meteora 25% · Raydium 51% · Orca 24%  of $629k · Not measured: ZeroFi". */
function SplitLine({ split, tf, now }: { split: VolumeSplitView; tf: string; now: number }) {
  const ok = split.status === 'ok' && isLiveAt(split.asOf, now);
  return (
    <div className="split-line">
      <span className="split-label">Measured {tf} volume</span>
      {ok ? (
        <span className="split-parts">
          {split.shares.map((s, i) => (
            <span key={s.family} className={s.family === 'meteora' ? 'split-part is-meteora' : 'split-part'}>
              {i > 0 ? <span className="sep">·</span> : null}
              {s.name} <span className="num">{pct(s.share)}</span>
            </span>
          ))}
          <span className="muted">
            {' '}
            of <span className="num">{formatUsdCompact(split.total)}</span>
          </span>
        </span>
      ) : (
        <span className="muted" title={split.reason ?? undefined}>
          {split.status === 'none' ? 'No eligible pool volume in this timeframe' : `Volume split unavailable${split.reason ? ` — ${split.reason}` : ''}`}
        </span>
      )}
      {split.unmeasured.length > 0 ? (
        <span
          className="muted split-unmeasured"
          title="These DEXes have eligible pools but no free data source; their volume is not counted, so the shares are of measured volume only, not complete market share"
        >
          Other eligible DEXes not measured: {split.unmeasured.join(', ')}
        </span>
      ) : null}
    </div>
  );
}

type PoolSort = 'volume' | 'lp';

/** Selected-timeframe volume (default) or LP score, descending; unscored / unavailable last. */
export function sortPoolsBy(pools: PoolView[], by: PoolSort, timeframe: Timeframe): PoolView[] {
  if (by === 'volume') return pools;
  return [...pools].sort((a, b) => (b.lp?.score ?? -1) - (a.lp?.score ?? -1) || (b.volumes[timeframe] ?? -1) - (a.volumes[timeframe] ?? -1));
}

/** Expanded row: Meteora first (best USDC and SOL pool), other DEXes after, then transfer fee and identity. */
export function AssetExpansion({ mint, timeframe }: { mint: string; timeframe: Timeframe }) {
  const server = useApi<AssetPoolsResponse>(`/api/assets/${mint}/pools`, { timeframe }, POLL_MS);
  const detail = useApi<AssetDetailResponse>(`/api/assets/${mint}`, {
    timeframe,
  });
  const [showOthers, setShowOthers] = useState(false);
  const [poolSort, setPoolSort] = useState<PoolSort>('volume');
  const now = useNow(1_000);
  const data = server.data && server.data.timeframe === timeframe ? server.data : null;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];

  const byAddress = useMemo(() => new Map((data?.pools ?? []).map((p) => [p.address, p])), [data]);
  const usdc = data?.meteora.usdc ? byAddress.get(data.meteora.usdc) : undefined;
  const sol = data?.meteora.sol ? byAddress.get(data.meteora.sol) : undefined;
  const primaries = [usdc, sol].filter((p): p is PoolView => p !== undefined);
  const roles = new Map<string, string>([...(usdc ? [[usdc.address, 'Top USDC'] as const] : []), ...(sol ? [[sol.address, 'Top SOL'] as const] : [])]);
  const others = sortPoolsBy(
    (data?.meteora.others ?? []).map((a) => byAddress.get(a)).filter((p): p is PoolView => p !== undefined),
    poolSort,
    timeframe,
  );
  const otherDexes = sortPoolsBy(
    (data?.pools ?? []).filter((p) => p.family !== 'meteora'),
    poolSort,
    timeframe,
  );
  const lpReady = data?.lpReady ?? false;
  const transferFee = detail.data?.asset.transferFee;
  const sortLabel = poolSort === 'lp' ? 'LP score' : `${tf} volume`;

  // This expansion's contribution to the header indicator.
  useEffect(() => {
    const key = `pools:${mint}`;
    if (!data) {
      reportLive(key, { oldestAt: null, refreshing: true });
    } else {
      const measured = data.pools.filter((p) => p.measured);
      const ats = measured.map((p) => p.liveAt).filter((a): a is number => a !== null);
      reportLive(key, {
        oldestAt: ats.length > 0 ? Math.min(...ats) : null,
        refreshing: measured.some((p) => p.liveAt === null),
      });
    }
  }, [data, mint]);
  useEffect(() => () => reportLive(`pools:${mint}`, null), [mint]);

  return (
    <div className="expansion">
      {server.error && !data ? <ErrorBanner message={server.error} onRetry={server.reload} /> : null}
      {!data && !server.error ? <div className="skeleton block" /> : null}

      {data ? (
        <div className="xp-bar">
          <SplitLine split={data.split} tf={tf} now={now} />
          <div className="xp-tools">
            <TransferFeeWarning fee={transferFee} />
            {data.pools.length > 1 ? (
              <div className="seg" role="group" aria-label="Sort pools">
                <span className="seg-label">Sort</span>
                <button
                  type="button"
                  className={poolSort === 'volume' ? 'active' : ''}
                  aria-pressed={poolSort === 'volume'}
                  onClick={() => setPoolSort('volume')}
                >
                  {tf} Volume
                </button>
                <button type="button" className={poolSort === 'lp' ? 'active' : ''} aria-pressed={poolSort === 'lp'} onClick={() => setPoolSort('lp')}>
                  LP Score
                </button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {data && primaries.length > 0 ? (
        <section className="xp-section meteora-section">
          <div className="section-head">
            <h3>Meteora</h3>
            <span className="muted">top pool per quote by {tf} volume</span>
          </div>
          <PoolTable
            pools={showOthers ? [...primaries, ...others] : primaries}
            roles={roles}
            lead="role"
            timeframe={timeframe}
            now={now}
            lpReady={lpReady}
            transferFee={transferFee}
            {...(others.length > 0
              ? {
                  insert: {
                    after: primaries.length,
                    node: (
                      <button type="button" className="row-toggle" aria-expanded={showOthers} onClick={() => setShowOthers((v) => !v)}>
                        <span className="chevron">{showOthers ? '▾' : '▸'}</span>
                        {showOthers ? 'Hide other Meteora pools' : `View other Meteora pools (${others.length})`}
                        {showOthers && poolSort === 'lp' ? <span className="muted"> · by LP score</span> : null}
                      </button>
                    ),
                  },
                }
              : {})}
          />
        </section>
      ) : null}

      {data && otherDexes.length > 0 ? (
        <section className="xp-section">
          <div className="section-head">
            <h3>Other DEXes</h3>
            <span className="muted">by {sortLabel}</span>
          </div>
          <PoolTable pools={otherDexes} timeframe={timeframe} now={now} lpReady={lpReady} transferFee={transferFee} />
        </section>
      ) : null}

      {data && data.pools.length === 0 ? (
        <p className="muted xp-empty">No eligible SOL/USDC pool found for this mint (Pump.fun and other quote tokens are excluded).</p>
      ) : null}
      {data ? (
        <p className="footnote">
          Live = refreshed within the last 60 s; older values are not shown (—). Pool volumes are per market and need not add up to the headline VOLUME
          (Jupiter, all venues). FEES are the DEX&apos;s reported trading fees for the timeframe; ≈ marks a fixed-fee estimate; dynamic/adaptive fees are never
          estimated. Raydium and Orca 5m/1h/6h volume and fees are measured on-chain from their swap events (24h is the DEX&apos;s own figure); a window shows —
          until it has been fully observed. LP SCORE ranks this pool&apos;s {tf} LP fee yield (65%), Volume / TVL (25%) and volume (10%) against every scoreable
          eligible Solume pool for the timeframe — a relative ranking, not a profitability estimate or probability; transfer fees are not included in it.
        </p>
      ) : null}

      {detail.data ? (
        <section className="xp-meta">
          <div className="xp-meta-col">
            <div className="section-head">
              <h3>Transfer fee</h3>
            </div>
            <TransferFeeDetails fee={detail.data.asset.transferFee} />
          </div>
          <div className="xp-meta-col">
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
              <dt>Links</dt>
              <dd>
                <Links links={detail.data.asset.links} />
              </dd>
            </dl>
          </div>
          <div className="xp-meta-wide">
            <table className="grid evidence-table">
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
                    <td className="muted num-text" title={formatDate(e.observedAt)}>
                      {timeAgo(e.observedAt)}
                    </td>
                    <td>{e.reference ? <Links links={[{ label: 'source', url: e.reference }]} /> : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}
    </div>
  );
}
