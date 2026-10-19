import type { PoolView } from '../../shared/api-types';
import type { Timeframe } from '../../shared/domain';
import { formatDate, formatUsdCompact, timeAgo } from '../lib/format';
import { Address, Badge, Links } from './common';
import { TIMEFRAME_SHORT } from './TimeframeSelect';

interface Props {
  pools: PoolView[];
  timeframe: Timeframe;
}

/** Eligible SOL/USDC pools; one VOLUME column for the selected timeframe. */
export function PoolTable({ pools, timeframe }: Props) {
  return (
    <div className="table-scroll">
      <table className="pool-table">
        <thead>
          <tr>
            <th>DEX</th>
            <th>Pair</th>
            <th className="num" title={`Pool volume over the last ${TIMEFRAME_SHORT[timeframe]}`}>
              Volume
            </th>
            <th className="num">Liquidity</th>
            <th>Created</th>
            <th>First seen</th>
            <th>DEX info</th>
            <th>Pool</th>
            <th>Links</th>
          </tr>
        </thead>
        <tbody>
          {pools.map((p) => (
            <tr key={`${p.network}:${p.address}`} className={p.stale ? 'stale' : ''}>
              <td>
                <span className="dex-name">{p.dexName}</span>
                {p.isNew ? <Badge title="Discovered by Solume in the last day">NEW POOL</Badge> : null}
              </td>
              <td className="nowrap">{p.pair}</td>
              <td className="num strong" title={p.capturedAt ? `As of ${formatDate(p.capturedAt)}` : undefined}>
                {p.volumes[timeframe] === null ? <span className="muted" title="This source does not report this timeframe">—</span> : formatUsdCompact(p.volumes[timeframe])}
              </td>
              <td className="num">{formatUsdCompact(p.liquidityUsd)}</td>
              <td className="nowrap muted" title={formatDate(p.poolCreatedAt)}>
                {timeAgo(p.poolCreatedAt)}
              </td>
              <td className="nowrap muted" title={formatDate(p.firstSeen)}>
                {timeAgo(p.firstSeen)}
              </td>
              <td className="nowrap">
                {p.enrichment?.summary ? <span className="dex-info">{p.enrichment.summary}</span> : <span className="muted">—</span>}
                {p.stale ? (
                  <span className="stale-tag" title={`Market data from ${formatDate(p.capturedAt)}`}>
                    stale
                  </span>
                ) : null}
              </td>
              <td>
                <Address value={p.address} label="pool address" />
              </td>
              <td>
                <Links links={p.links} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
