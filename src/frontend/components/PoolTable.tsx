import type { ReactNode } from 'react';
import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { formatDate, formatUsdCompact, safeHref, timeAgo } from '../lib/format';
import { liveOnly } from '../lib/live';
import { Address, Badge } from './common';
import { LpScoreCell, LpTurnoverCell, LpYieldCell } from './LpScore';

export function FeeCell({ fee, tf, timeframe, pool }: { fee: FeeValue | null; tf: string; timeframe: Timeframe; pool: PoolView }) {
  const onchain = pool.onchain.includes(timeframe);
  if (!fee) {
    const why = !pool.measured
      ? 'No free data source for this DEX'
      : pool.liveAt === null
        ? 'Not refreshed within 60 s'
        : pool.warming.includes(timeframe)
          ? `Measured on-chain; the ${tf} window has not been fully observed yet (warming up)`
          : pool.unverified.includes(timeframe)
            ? `Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is`
          : pool.feeModel?.kind === 'dynamic'
          ? `This pool's fee is ${pool.enrichment?.variableFee ?? 'dynamic'}; the DEX publishes no ${tf} fee figure and Solume does not estimate it`
          : `The DEX publishes no ${tf} fee figure for this pool`;
    return (
      <span className="muted" title={why}>
        —
      </span>
    );
  }
  if (fee.estimated) {
    return (
      <span
        className="fee-est"
        title={
          onchain
            ? `${tf} trading fees from the pool's swap events; a few swaps' fees (truncated transaction logs) are estimated at the pool's realised fee rate`
            : `Estimated ${tf} trading fees: live volume × the pool's fixed fee rate (not a DEX-reported figure)`
        }
      >
        ≈{formatUsdCompact(fee.usd)}
      </span>
    );
  }
  return <span title={onchain ? `${tf} trading fees from the pool's on-chain swap events (LP + protocol)` : `${tf} trading fees reported by the DEX`}>{formatUsdCompact(fee.usd)}</span>;
}

/** Native DEX link first (highlighted), then GMGN · DEX Screener · Solscan. */
export function PoolLinks({ links }: { links: ExternalLink[] }) {
  return (
    <span className="links">
      {links.map((l) => {
        const href = safeHref(l.url);
        return href ? (
          <a
            key={l.url}
            className={l.native ? 'native-link' : undefined}
            href={href}
            target="_blank"
            rel="noopener noreferrer"
            title={l.native ? `Open this pool on ${l.label}` : l.label === 'GMGN' ? 'Token chart on GMGN' : undefined}
            onClick={(e) => e.stopPropagation()}
          >
            {l.native ? `${l.label} ↗` : l.label}
          </a>
        ) : null;
      })}
    </span>
  );
}

export function UpdatedCell({ pool, now }: { pool: PoolView; now: number }) {
  if (pool.liveAt === null) {
    return (
      <span className="muted" title={pool.measured ? 'Not refreshed within 60 s' : 'No free data source for this DEX'}>
        —
      </span>
    );
  }
  return (
    <span className="tabular" title={`Values fetched ${formatDate(pool.liveAt)}`}>
      {Math.max(0, Math.floor((now - pool.liveAt) / 1000))}s
    </span>
  );
}

export function NewPoolBadge({ pool }: { pool: PoolView }) {
  return pool.isNew ? <Badge title={`First eligible pool for this asset on ${pool.familyName} (last 24 h)`}>NEW POOL</Badge> : null;
}

interface PoolTableProps {
  pools: PoolView[];
  timeframe: Timeframe;
  now: number;
  lpReady?: boolean;
  transferFee?: TransferFeeView | null;
  /** First column: the Meteora selection role ("Top USDC") or the DEX name. */
  lead?: 'dex' | 'role';
  /** Selection role per pool address (lead = role). */
  roles?: Map<string, string>;
  /** A full-width row (e.g. "View other Meteora pools") inserted after this many pools. */
  insert?: { after: number; node: ReactNode };
}

/**
 * Eligible SOL/USDC pools as a nested market grid. VOLUME, FEES and the LP
 * columns follow the selected timeframe; only live (≤ 60 s) values. Column
 * widths are fixed so the Meteora and Other DEXes tables align.
 */
export function PoolTable({ pools, timeframe, now, lpReady = true, transferFee, lead = 'dex', roles, insert }: PoolTableProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const rows: ReactNode[] = [];
  pools.forEach((raw, i) => {
    const p = liveOnly(raw, now);
    const role = roles?.get(p.address);
    rows.push(
      <tr key={`${p.network}:${p.address}`} className={role ? 'is-primary' : undefined}>
        <td className="lead">
          {lead === 'role' ? (
            <span className={role ? 'role' : 'role muted'}>{role ?? p.enrichment?.poolType ?? 'Meteora'}</span>
          ) : (
            <span className="dex-name">{p.dexName}</span>
          )}
          <NewPoolBadge pool={p} />
        </td>
        <td className="pair">{p.pair}</td>
        <td className="num strong">
          {p.volumes[timeframe] !== null ? (
            formatUsdCompact(p.volumes[timeframe])
          ) : p.warming.includes(timeframe) ? (
            <span className="muted small" title="Measured on-chain; shown once the whole window has been observed">
              warming up
            </span>
          ) : p.unverified.includes(timeframe) ? (
            <span className="muted" title="Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is">
              —
            </span>
          ) : (
            <span className="muted">—</span>
          )}
        </td>
        <td className="num">
          <FeeCell fee={p.fees[timeframe]} tf={tf} timeframe={timeframe} pool={p} />
        </td>
        <td className="num">{formatUsdCompact(p.liquidityUsd)}</td>
        <td className="num">
          <LpScoreCell lp={p.lp} timeframe={timeframe} ready={lpReady} transferFee={transferFee} liquidityUsd={p.liquidityUsd} />
        </td>
        <td className="num">
          <LpYieldCell lp={p.lp} timeframe={timeframe} />
        </td>
        <td className="num">
          <LpTurnoverCell lp={p.lp} timeframe={timeframe} />
        </td>
        <td className="info">{p.enrichment?.summary ? <span title={p.enrichment.summary}>{p.enrichment.summary}</span> : <span className="muted">—</span>}</td>
        <td className="num muted" title={formatDate(p.poolCreatedAt)}>
          {timeAgo(p.poolCreatedAt, now)}
        </td>
        <td className="num">
          <UpdatedCell pool={p} now={now} />
        </td>
        <td>
          <Address value={p.address} label="pool address" />
        </td>
        <td className="links-cell">
          <PoolLinks links={p.links} />
        </td>
      </tr>,
    );
    if (insert && i + 1 === insert.after) {
      rows.push(
        <tr key="insert" className="insert-row">
          <td colSpan={13}>{insert.node}</td>
        </tr>,
      );
    }
  });
  return (
    <div className="table-scroll">
      <table className="grid pool-table">
        <colgroup>
          <col className="c-lead" />
          <col className="c-pair" />
          <col className="c-num" />
          <col className="c-num" />
          <col className="c-num" />
          <col className="c-score" />
          <col className="c-num-s" />
          <col className="c-num-s" />
          <col className="c-info" />
          <col className="c-created" />
          <col className="c-age" />
          <col className="c-addr" />
          <col className="c-links" />
        </colgroup>
        <thead>
          <tr>
            <th>{lead === 'role' ? 'Pool' : 'DEX'}</th>
            <th>Pair</th>
            <th className="num" title={`Pool volume over the last ${tf}`}>
              Volume
            </th>
            <th
              className="num"
              title={`Trading fees over the last ${tf} as the DEX reports them (Meteora: LP fees; Raydium / Orca: total fees). ≈ estimated (fixed fee only); — not available. The LP score uses the LP part.`}
            >
              Fees
            </th>
            <th className="num">Liquidity</th>
            <th
              className="num"
              title={`LP Opportunity Score (0–100): this pool's ${tf} LP fee yield, Volume / TVL and volume, ranked against every scoreable eligible Solume pool. Relative, not a profitability estimate. ≈ = fee estimated from a fixed fee rate.`}
            >
              LP Score
            </th>
            <th className="num" title={`${tf} LP fees / liquidity (not annualised)`}>
              LP Yield
            </th>
            <th className="num" title={`${tf} volume / liquidity`}>
              Vol/TVL
            </th>
            <th>Pool info</th>
            <th className="num" title="When the pool was created on-chain">
              Created
            </th>
            <th className="num" title="Age of this pool's current values (always ≤ 60 s)">
              Updated
            </th>
            <th>Pool</th>
            <th>Links</th>
          </tr>
        </thead>
        <tbody>{rows}</tbody>
      </table>
    </div>
  );
}
