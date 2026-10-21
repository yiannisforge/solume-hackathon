import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { formatDate, formatUsdCompact, safeHref, timeAgo } from '../lib/format';
import { liveOnly } from '../lib/live';
import { Address, Badge } from './common';
import { LpScoreCell } from './LpScore';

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

/** Eligible SOL/USDC pools; VOLUME and FEES follow the selected timeframe; only live (≤ 60 s) values. */
export function PoolTable({
  pools,
  timeframe,
  now,
  lpReady = true,
  transferFee,
}: {
  pools: PoolView[];
  timeframe: Timeframe;
  now: number;
  lpReady?: boolean;
  transferFee?: TransferFeeView | null;
}) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  return (
    <div className="table-scroll">
      <table className="pool-table">
        <thead>
          <tr>
            <th>DEX</th>
            <th>Pair</th>
            <th className="num" title={`Pool volume over the last ${tf}`}>
              Volume
            </th>
            <th className="num" title={`Trading fees over the last ${tf}: DEX-reported, ≈ estimated (fixed fee only), — not available`}>
              Fees
            </th>
            <th className="num">Liquidity</th>
            <th
              className="num"
              title={`LP Opportunity Score (0–100): this pool's ${tf} LP fee yield, Volume / TVL and volume, ranked against every scoreable eligible Solume pool. Relative, not a profitability estimate. ≈ = fee estimated from a fixed fee rate.`}
            >
              LP Score
            </th>
            <th title="When the pool was created on-chain">Created</th>
            <th title="Age of this pool's current values (always ≤ 60 s)">Updated</th>
            <th>DEX info</th>
            <th>Pool</th>
            <th>Links</th>
          </tr>
        </thead>
        <tbody>
          {pools.map((raw) => {
            const p = liveOnly(raw, now);
            return (
              <tr key={`${p.network}:${p.address}`}>
                <td>
                  <span className="dex-name">{p.dexName}</span>
                  <NewPoolBadge pool={p} />
                </td>
                <td className="nowrap">{p.pair}</td>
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
                <td className="num nowrap">
                  <LpScoreCell lp={p.lp} timeframe={timeframe} ready={lpReady} transferFee={transferFee} liquidityUsd={p.liquidityUsd} />
                </td>
                <td className="nowrap muted" title={formatDate(p.poolCreatedAt)}>
                  {timeAgo(p.poolCreatedAt, now)}
                </td>
                <td className="nowrap">
                  <UpdatedCell pool={p} now={now} />
                </td>
                <td className="nowrap">{p.enrichment?.summary ? <span className="dex-info">{p.enrichment.summary}</span> : <span className="muted">—</span>}</td>
                <td>
                  <Address value={p.address} label="pool address" />
                </td>
                <td>
                  <PoolLinks links={p.links} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
