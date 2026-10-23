import { memo } from 'react';
import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { useSecond } from '../hooks/useNow';
import { formatDate, formatUsdCompact } from '../lib/format';
import { liveOnly } from '../lib/live';
import { Badge, ServiceLink } from './common';
import { LpScoreCell, formatTurnover, formatYield } from './LpScore';

const hhmm = (unixS: number) => new Date(unixS * 1000).toISOString().slice(11, 16);
const agoText = (endS: number, nowMs: number) => {
  const s = Math.max(0, Math.round(nowMs / 1000 - endS));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};

/**
 * What interval a bucketed Meteora window really covers, so a figure is never mistaken for a
 * rolling one: 5M = "in the last complete 5-minute interval 14:30–14:35 UTC (ended 2m 10s ago; …)",
 * 6H = "between 08:40 and 14:42 UTC (rolling: 72 complete five-minute buckets plus the in-progress one, current to the fetch)".
 */
export function windowNote(pool: PoolView, tf: Timeframe, nowMs = Date.now()): string | null {
  const w = pool.windows?.[tf];
  if (!w) return null;
  if (!w.partial) {
    return `in the last complete 5-minute interval ${hhmm(w.start)}–${hhmm(w.end)} UTC (ended ${agoText(w.end, nowMs)} ago; Meteora reports whole 5-minute buckets, so this is not a rolling window ending now)`;
  }
  return `between ${hhmm(w.start)} and ${hhmm(w.end)} UTC (rolling: ${w.buckets} complete five-minute buckets plus the in-progress one, current to the fetch)`;
}

export function FeeCell({ fee, tf, timeframe, pool, now }: { fee: FeeValue | null; tf: string; timeframe: Timeframe; pool: PoolView; now: number }) {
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
            : pool.family === 'meteora' && (timeframe === '5m' || timeframe === '6h')
              ? `Meteora's 5-minute fee history was not available at the last refresh; shown as soon as it is (never estimated for a dynamic-fee pool)`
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
  const note = windowNote(pool, timeframe, now);
  const title = onchain
    ? `${tf} trading fees from the pool's on-chain swap events (LP + protocol)`
    : note
      ? `${tf} LP fees collected on Meteora ${note}`
      : `${tf} LP fees reported by the DEX (rolling ${tf} to the fetch; Meteora's protocol share is reported separately and not included)`;
  return <span title={title}>{formatUsdCompact(fee.usd)}</span>;
}

/** Native DEX first (highlighted), then GMGN · DEX Screener · Solscan — as service logos. */
export function PoolLinks({ links }: { links: ExternalLink[] }) {
  return (
    <span className="links">
      {links.map((l) => (
        <ServiceLink key={l.url} link={l} subject="pool" />
      ))}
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
    <span
      className="tabular"
      title={`Data freshness: these values were fetched ${formatDate(pool.liveAt)} — the current TVL and the 1H / 24H volume and fees from one Meteora pool-state response, the 5M / 6H windows from the history call of the same refresh. The interval the volume and fees measure is in the Volume, Fees and LP Score tooltips; the TVL is current pool state, not a timeframe figure.`}
    >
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
  const window =
    timeframe === '5m'
      ? 'in the last complete 5-minute interval (Meteora reports whole 5-minute buckets; the interval ended 0–5 min before the fetch — not a rolling 5 minutes ending now)'
      : timeframe === '6h'
        ? 'over the last 6 hours to the fetch (72 complete five-minute buckets plus the in-progress one)'
        : `over the last ${tf} (rolling, to the fetch)`;
  return (
    <div className="pool-row pool-head" role="row">
      <span role="columnheader">Pool</span>
      <span role="columnheader" className="num" title={`Pool volume ${window}`}>
        Volume
      </span>
      <span
        role="columnheader"
        className="num"
        title={`LP fees ${window}, as Meteora reports them (1H / 24H rolling figures; 5M / 6H from its 5-minute history); ≈ estimated (fixed fee only); — not available (dynamic fees are never estimated)`}
      >
        Fees
      </span>
      <span
        role="columnheader"
        className="num"
        title="Current total liquidity in the pool (TVL): Meteora's current pool state at this row's last refresh (Updated), the same for every timeframe — never a 5M / 1H / 6H / 24H figure"
      >
        Liquidity
      </span>
      <span role="columnheader" className="num" title={`LP Opportunity Score over the last ${tf}, relative to every scoreable Meteora pool for that timeframe`}>
        LP Score
      </span>
      <span role="columnheader" className="num" title={`${tf} LP fees / current liquidity (TVL), not annualised`}>
        LP Yield
      </span>
      <span role="columnheader" className="num" title={`${tf} volume / current liquidity (TVL)`}>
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
  /** This pool supplies the asset's SOL or USDC LP Score for the selected timeframe. */
  bestQuote?: 'SOL' | 'USDC' | null;
}

/** One Meteora pool: selected-timeframe volume, fees, ratios and LP Score; only live (≤ 60 s) values. */
export const PoolRow = memo(function PoolRow({ pool, timeframe, now, lpReady = true, transferFee, role, bestQuote }: PoolRowProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const p = liveOnly(pool, now);
  const r = poolRatios(p, timeframe);
  const note = windowNote(p, timeframe, now);
  return (
    <div className={`pool-row ${role ? 'is-primary' : ''}`} role="row">
      <span className="pool-pair" role="cell">
        <span className="pair-name" title={p.address}>
          {p.pair}
        </span>
        {role ? <span className="role">{role}</span> : null}
        {bestQuote ? (
          <span className="best-tag" title={`This pool supplies the asset's ${tf} ${bestQuote} LP Score (its best ${bestQuote}-quoted Meteora pool)`}>
            BEST {bestQuote}
          </span>
        ) : null}
        <NewPoolBadge pool={p} />
      </span>
      <span className="num strong" role="cell" data-label="Vol">
        {p.volumes[timeframe] !== null ? (
          <span title={note ? `${tf} volume traded on Meteora ${note}` : `${tf} pool volume reported by the DEX (rolling ${tf} to the fetch)`}>{formatUsdCompact(p.volumes[timeframe])}</span>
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
        <FeeCell fee={p.fees[timeframe]} tf={tf} timeframe={timeframe} pool={p} now={now} />
      </span>
      <span className="num" role="cell" data-label="Liq">
        {formatUsdCompact(p.liquidityUsd)}
      </span>
      <span className="num" role="cell" data-label="LP Score">
        <LpScoreCell lp={p.lp} timeframe={timeframe} ready={lpReady} transferFee={transferFee} liquidityUsd={p.liquidityUsd} />
      </span>
      <span className="num" role="cell" data-label="Yield">
        {r.yieldPct === null ? <span className="muted">—</span> : <span title={`${tf} LP fees / current liquidity (TVL), not annualised`}>{`${r.estimated ? '≈' : ''}${formatYield(r.yieldPct)}`}</span>}
      </span>
      <span className="num" role="cell" data-label="Vol/TVL">
        {r.turnover === null ? <span className="muted">—</span> : <span title={`${tf} volume / current liquidity (TVL)`}>{formatTurnover(r.turnover)}</span>}
      </span>
      <span className="pool-info" role="cell" data-label="Pool">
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
