import { memo } from 'react';
import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { FeeValue } from '../../shared/pools';
import { venueTag } from '../../shared/venues';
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
const pct = (share: number | null) => (share === null ? null : `${Math.round(share * 1000) / 10}%`);

/** "38m", "2h 12m", "45s" for warming progress. */
const durText = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};
const WINDOW_LABEL: Record<Timeframe, string> = { '5m': '5m', '1h': '1h', '6h': '6h', '24h': '24h' };

/** "warming up · 38m / 1h": how much of a warming on-chain window has been observed so far (progress, never a value). */
export function warmingText(pool: PoolView, tf: Timeframe): string {
  const observed = pool.warmingObservedMs?.[tf];
  return observed === undefined ? 'warming up' : `warming up · ${durText(observed)} / ${WINDOW_LABEL[tf]}`;
}

/**
 * What interval a window really covers, so a figure is never mistaken for another construction:
 *   Meteora 5M = "in the last complete 5-minute interval 14:30–14:35 UTC (ended 2m 10s ago; …)",
 *   Meteora 6H = "between 08:40 and 14:42 UTC (rolling: 72 complete five-minute buckets plus the in-progress one …)",
 *   Raydium / Orca 5M · 1H · 6H = "rolling 14:37:40–14:42:40 UTC from the pool's on-chain swap events …".
 */
export function windowNote(pool: PoolView, tf: Timeframe, nowMs = Date.now()): string | null {
  const w = pool.windows?.[tf];
  if (!w) return null;
  if (pool.windowSource?.[tf] === 'onchain') {
    return `in the rolling window ${hhmm(w.start)}–${hhmm(w.end)} UTC measured from the pool's on-chain swap events (10-second buckets; ends on a bucket boundary a few seconds behind the fetch — a true rolling ${TIMEFRAME_LABEL_SHORT[tf]}, unlike Meteora's fixed 5-minute buckets)`;
  }
  if (!w.partial) {
    return `in the last complete 5-minute interval ${hhmm(w.start)}–${hhmm(w.end)} UTC (ended ${agoText(w.end, nowMs)} ago; Meteora reports whole 5-minute buckets, so this is not a rolling window ending now)`;
  }
  return `between ${hhmm(w.start)} and ${hhmm(w.end)} UTC (rolling: ${w.buckets} complete five-minute buckets plus the in-progress one, current to the fetch)`;
}

/** Volume tooltip by provenance (Meteora Data API, on-chain swap events, or the DEX's own 24 h API figure). */
export function volumeNote(pool: PoolView, tf: Timeframe, nowMs = Date.now()): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const note = windowNote(pool, tf, nowMs);
  const src = pool.windowSource?.[tf] ?? null;
  if (src === 'api') return `${label} pool volume as reported by the ${pool.familyName} API at this row's last refresh: the DEX's own rolling 24 h figure, not an on-chain measurement by Solume`;
  if (src === 'onchain') return `${label} pool volume ${note ?? `measured from the pool's on-chain swap events (rolling ${label} to the fetch)`}`;
  if (note) return `${label} volume traded on Meteora ${note}`;
  return `${label} pool volume reported by the DEX (rolling ${label} to the fetch)`;
}

export function FeeCell({ fee, tf, timeframe, pool, now }: { fee: FeeValue | null; tf: string; timeframe: Timeframe; pool: PoolView; now: number }) {
  const onchain = pool.onchain.includes(timeframe);
  const exact = pool.lpFeeExact?.includes(timeframe) ?? false;
  const share = pct(pool.lpFeeShare);
  if (!fee) {
    const why = !pool.measured
      ? 'No free data source for this DEX'
      : pool.liveAt === null
        ? 'Not refreshed within 60 s'
        : pool.warming.includes(timeframe)
          ? `Measured on-chain; the ${tf} window has not been fully observed yet (${warmingText(pool, timeframe)})`
          : pool.unverified.includes(timeframe)
            ? `Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is`
            : pool.family !== 'meteora' && pool.lpFeeShare === null && !exact && pool.volumes[timeframe] !== null
              ? `This pool's LP share of the swap fee is unknown, so LP fees are not shown rather than overstated`
              : pool.family === 'meteora' && (timeframe === '5m' || timeframe === '6h')
                ? `Meteora's 5-minute fee history was not available at the last refresh; shown as soon as it is (never estimated for a dynamic-fee pool)`
                : pool.family !== 'meteora' && timeframe !== '24h' && !pool.onchain.includes(timeframe)
                  ? NOT_MONITORED_TEXT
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
            ? exact
              ? `${tf} LP fees: the exact lp_fee emitted by each swap's Traded event; a few swaps' fees (truncated transaction logs) are estimated at the pool's realised LP fee rate`
              : `${tf} LP fees from the pool's swap events × the pool's LP share (${share}); a few swaps' fees (truncated transaction logs) are estimated at the pool's realised fee rate`
            : `Estimated ${tf} LP fees: live volume × the pool's fixed fee rate${share ? ` × its LP share (${share})` : ''} (not a DEX-reported figure)`
        }
      >
        ≈{formatUsdCompact(fee.usd)}
      </span>
    );
  }
  const note = windowNote(pool, timeframe, now);
  const title = onchain
    ? exact
      ? `${tf} LP fees ${note ?? 'from the pool’s on-chain swap events'}: the exact lp_fee emitted by each swap's Traded event (the protocol fee is split off by the program itself)`
      : `${tf} LP fees ${note ?? 'from the pool’s on-chain swap events'}: trade fees × the pool's LP share (${share}); the protocol / fund share is excluded, and a CPMM creator fee is never counted`
    : pool.windowSource?.[timeframe] === 'api'
      ? `${tf} LP fees: the ${pool.familyName} API's reported 24 h swap fees × the pool's LP share (${share}); the protocol share is excluded`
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
  const what =
    pool.family === 'meteora'
      ? 'the current TVL and the 1H / 24H volume and fees from one Meteora pool-state response, the 5M / 6H windows from the history call of the same refresh'
      : `the current TVL, price and the 24H volume and fees from one ${pool.familyName} API response; the 5M / 1H / 6H windows come from Solume's on-chain swap-event collector and are current to a few seconds`;
  return (
    <span className="tabular" title={`Data freshness: these values were fetched ${formatDate(pool.liveAt)} — ${what}. The interval each figure measures is in the Volume, Fees and LP Score tooltips; the TVL is current pool state, not a timeframe figure.`}>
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

/** A Raydium / Orca pool outside the live observation set: 5M / 1H / 6H stay —, never extrapolated. */
export const NOT_MONITORED_TEXT = "Short-window data not currently monitored. This pool is outside Solume's current live observation set. Protocol-level 24H data may still be available.";

/** Column labels, once per pool block (the grid is shared, so every card's pools line up). */
export function PoolHead({ timeframe }: { timeframe: Timeframe }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const meteoraWindow =
    timeframe === '5m'
      ? 'the last complete 5-minute interval (whole 5-minute buckets; the interval ended 0–5 min before the fetch — not a rolling 5 minutes ending now)'
      : timeframe === '6h'
        ? 'the last 6 hours to the fetch (72 complete five-minute buckets plus the in-progress one)'
        : `the last ${tf} (rolling, to the fetch)`;
  const others = timeframe === '24h' ? `Raydium / Orca: the DEX API's own rolling 24 h figure at the last refresh` : `Raydium / Orca: a true rolling ${tf} from the pool's on-chain swap events (shown once the whole window has been observed)`;
  return (
    <div className="pool-row pool-head" role="row">
      <span role="columnheader">Pool</span>
      <span role="columnheader" className="num" title={`Pool volume for the selected timeframe. Meteora: ${meteoraWindow}. ${others}.`}>
        Volume
      </span>
      <span
        role="columnheader"
        className="num"
        title={`LP-attributable fees for the selected timeframe. Meteora: LP fees as reported (protocol share separate; 5M / 6H from its 5-minute history). Raydium / Orca: total swap fees × the pool's LP share (on-chain events for 5M / 1H / 6H, the DEX API for 24H). ≈ estimated (fixed fee only); — not available`}
      >
        Fees
      </span>
      <span
        role="columnheader"
        className="num"
        title="Current total liquidity in the pool (TVL): the DEX's current pool state at this row's last refresh (Updated), the same for every timeframe — never a 5M / 1H / 6H / 24H figure"
      >
        Liquidity
      </span>
      <span role="columnheader" className="num" title={`LP Opportunity Score over the last ${tf}, relative to every scoreable pool on the same DEX for that timeframe (Meteora, Raydium and Orca are ranked separately; a score is not comparable across DEXes)`}>
        LP Score
      </span>
      <span role="columnheader" className="num" title={`${tf} LP fees / current liquidity (TVL), not annualised`}>
        LP Yield
      </span>
      <span role="columnheader" className="num" title={`${tf} volume / current liquidity (TVL)`}>
        Vol/TVL
      </span>
      <span role="columnheader" className="pool-info-head" title="Pool type, bin step / tick spacing and base fee">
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
  /** This pool supplies the asset's SOL or USDC LP Score on its venue for the selected timeframe. */
  bestQuote?: 'SOL' | 'USDC' | null;
}

/** Self-hosted venue marks for the row tag (restrained: 12 px, no fills, no brand colours elsewhere). */
const VENUE_MARK: Record<string, string> = { meteora: '/icons/meteora.svg', raydium: '/icons/raydium.png', orca: '/icons/orca.png' };

/** One tracked pool (Meteora, Raydium or Orca): its venue, selected-timeframe volume, LP fees, ratios and its venue-relative LP Score; only live (≤ 60 s) values. */
export const PoolRow = memo(function PoolRow({ pool, timeframe, now, lpReady = true, transferFee, role, bestQuote }: PoolRowProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const p = liveOnly(pool, now);
  const r = poolRatios(p, timeframe);
  const mark = VENUE_MARK[p.family];
  return (
    <div className={`pool-row ${role ? 'is-primary' : ''}`} role="row">
      <span className="pool-pair" role="cell">
        <span className={`dex-tag dex-${p.family}`} title={`${p.dexName} pool ${p.address}`}>
          {mark ? <img src={mark} alt="" width={12} height={12} decoding="async" /> : null}
          {venueTag(p.family, p.enrichment?.poolType ?? null)}
        </span>
        <span className="pair-name" title={p.address}>
          {p.pair}
        </span>
        {/* The BEST chip implies the role (a venue's best USDC pool is its top USDC row), so the two never stack. */}
        {role && !bestQuote ? <span className="role">{role}</span> : null}
        {bestQuote ? (
          <span className="best-tag" title={`This pool supplies the asset's ${tf} ${bestQuote} LP Score on ${p.familyName} (its best ${bestQuote}-quoted ${p.familyName} pool; scores are relative to ${p.familyName} pools only)`}>
            BEST {bestQuote}
          </span>
        ) : null}
        <NewPoolBadge pool={p} />
      </span>
      <span className="num strong" role="cell" data-label="Vol">
        {p.volumes[timeframe] !== null ? (
          <span title={volumeNote(p, timeframe, now)}>{formatUsdCompact(p.volumes[timeframe])}</span>
        ) : p.warming.includes(timeframe) ? (
          <span className="muted small" title={`Measured on-chain; shown once the whole ${tf} window has been observed (${warmingText(p, timeframe)})`}>
            {warmingText(p, timeframe)}
          </span>
        ) : p.unverified.includes(timeframe) ? (
          <span className="muted" title="Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is">
            —
          </span>
        ) : (
          <span className="muted" title={p.liveAt === null ? 'Not refreshed within 60 s' : p.family !== 'meteora' && timeframe !== '24h' ? NOT_MONITORED_TEXT : 'Not available'}>
            —
          </span>
        )}
      </span>
      <span className="num" role="cell" data-label="Fees">
        <FeeCell fee={p.fees[timeframe]} tf={tf} timeframe={timeframe} pool={p} now={now} />
      </span>
      <span className="num" role="cell" data-label="Liq">
        {formatUsdCompact(p.liquidityUsd)}
      </span>
      <span className="num" role="cell" data-label="LP Score">
        {/* Each DEX is its own percentile universe: the cell shows the pool's score within its venue; the tooltip says so. */}
        <LpScoreCell lp={p.lp} timeframe={timeframe} ready={p.family === 'meteora' ? lpReady : true} transferFee={transferFee} liquidityUsd={p.liquidityUsd} reason={p.lpReason} />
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
