import { memo } from 'react';
import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { useSecond } from '../hooks/useNow';
import { formatDate, formatUsdCompact, safeHref } from '../lib/format';
import { liveOnly } from '../lib/live';
import { Badge } from './common';
import { LpScoreCell, formatTurnover, formatYield } from './LpScore';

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

/** "16s" since the pool's values were fetched; ticks on the shared clock (only this label re-renders). */
export function UpdatedCell({ pool }: { pool: PoolView }) {
  const now = useSecond();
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

/** Selected-timeframe LP fees / liquidity and volume / liquidity of a visible pool (needs ≥ $100 of liquidity). */
function poolRatios(p: PoolView, tf: Timeframe) {
  const liq = p.liquidityUsd;
  if (liq === null || liq < 100) return { yieldPct: null, turnover: null, estimated: false };
  const fee = p.fees[tf];
  const vol = p.volumes[tf];
  return { yieldPct: fee ? fee.usd / liq : null, turnover: vol === null ? null : vol / liq, estimated: fee?.estimated ?? false };
}

/** Column labels, once per pool block (the grid is shared, so every card's pools line up). */
export function PoolHead({ timeframe }: { timeframe: Timeframe }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  return (
    <div className="pool-row pool-head" role="row">
      <span role="columnheader">Pool</span>
      <span role="columnheader" className="num" title={`Pool volume over the last ${tf}`}>
        Volume
      </span>
      <span role="columnheader" className="num" title={`LP fees over the last ${tf} as Meteora reports them; ≈ estimated (fixed fee only); — not available (dynamic fees are never estimated)`}>
        Fees
      </span>
      <span role="columnheader" className="num" title="Total liquidity in the pool (TVL)">
        Liquidity
      </span>
      <span role="columnheader" className="num" title="LP Opportunity Score over the last hour (fixed window; relative to every scoreable Meteora pool)">
        1H LP
      </span>
      <span role="columnheader" className="num" title="LP Opportunity Score over the last 24 hours (fixed window; relative to every scoreable Meteora pool)">
        24H LP
      </span>
      <span role="columnheader" className="num" title={`${tf} LP fees / liquidity (not annualised)`}>
        LP Yield
      </span>
      <span role="columnheader" className="num" title={`${tf} volume / liquidity`}>
        Vol/TVL
      </span>
      <span role="columnheader" className="pool-info-head" title="Pool type, bin step and base fee">
        Pool info
      </span>
      <span role="columnheader" className="num" title="Age of this pool's current values (always ≤ 60 s)">
        Updated
      </span>
      <span role="columnheader">Links</span>
    </div>
  );
}

interface PoolRowProps {
  pool: PoolView;
  timeframe: Timeframe;
  now: number;
  lpReady?: boolean;
  transferFee?: TransferFeeView | null;
  /** "Top USDC" / "Top SOL". */
  role?: string;
  /** This pool holds the asset's best 1H / 24H LP score. */
  best1h?: boolean;
  best24h?: boolean;
}

/** One Meteora pool: selected-timeframe volume, fees and ratios; fixed 1H and 24H LP scores; only live (≤ 60 s) values. */
export const PoolRow = memo(function PoolRow({ pool, timeframe, now, lpReady = true, transferFee, role, best1h, best24h }: PoolRowProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const p = liveOnly(pool, now);
  const r = poolRatios(p, timeframe);
  return (
    <div className={`pool-row ${role ? 'is-primary' : ''}`} role="row">
      <span className="pool-pair" role="cell">
        <span className="pair-name" title={p.address}>
          {p.pair}
        </span>
        {role ? <span className="role">{role}</span> : null}
        {best1h || best24h ? (
          <span className="best-tag" title={`This pool holds the asset's best ${best1h && best24h ? '1H and 24H LP scores' : best1h ? '1H LP score' : '24H LP score'}`}>
            {best1h && best24h ? 'BEST 1H · 24H' : best1h ? 'BEST 1H' : 'BEST 24H'}
          </span>
        ) : null}
        <NewPoolBadge pool={p} />
      </span>
      <span className="num strong" role="cell" data-label="Vol">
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
      </span>
      <span className="num" role="cell" data-label="Fees">
        <FeeCell fee={p.fees[timeframe]} tf={tf} timeframe={timeframe} pool={p} />
      </span>
      <span className="num" role="cell" data-label="Liq">
        {formatUsdCompact(p.liquidityUsd)}
      </span>
      <span className="num" role="cell" data-label="1H LP">
        <LpScoreCell lp={p.lp1h} timeframe="1h" ready={lpReady} transferFee={transferFee} liquidityUsd={p.liquidityUsd} />
      </span>
      <span className="num" role="cell" data-label="24H LP">
        <LpScoreCell lp={p.lp24h} timeframe="24h" ready={lpReady} transferFee={transferFee} liquidityUsd={p.liquidityUsd} />
      </span>
      <span className="num" role="cell" data-label="Yield">
        {r.yieldPct === null ? <span className="muted">—</span> : <span title={`${tf} LP fees / liquidity (not annualised)`}>{`${r.estimated ? '≈' : ''}${formatYield(r.yieldPct)}`}</span>}
      </span>
      <span className="num" role="cell" data-label="Vol/TVL">
        {r.turnover === null ? <span className="muted">—</span> : <span title={`${tf} volume / liquidity`}>{formatTurnover(r.turnover)}</span>}
      </span>
      <span className="pool-info" role="cell">
        {p.enrichment?.summary ? <span title={p.enrichment.summary}>{p.enrichment.summary}</span> : <span className="muted">—</span>}
      </span>
      <span className="num" role="cell" data-label="Upd">
        <UpdatedCell pool={p} />
      </span>
      <span className="pool-links" role="cell">
        <PoolLinks links={p.links} />
      </span>
    </div>
  );
});
