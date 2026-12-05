import { memo } from 'react';
import { clockNow } from '../lib/clock';
import type { ExternalLink, PoolView, TransferFeeView } from '../../shared/api-types';
import { LIVE_MAX_AGE_MS, POOL_STALE_MAX_MS, TIMEFRAME_LABEL_SHORT, isBucketWindow, type Timeframe } from '../../shared/domain';
import { formatFeePct, type FeeValue } from '../../shared/pools';
import { dexFamilyName } from '../../shared/eligibility';
import { familiesText } from '../../shared/venues';
import { useSecond } from '../hooks/useNow';
import { useDexes, useTokenMarket } from '../lib/dexes';
import { poolRowHeadlineNote } from '../lib/token-source';
import { bucketWindowText, bucketsText } from '../lib/timeframes';
import { formatDate } from '../lib/format';
import { useMoney } from '../lib/money';
import { liveOnly } from '../lib/live';
import { Badge, ServiceLink } from './common';
import { Icon } from './Icon';
import { LpScoreCell, formatTurnover } from './LpScore';
import { StateText, type VenueState } from './LpMatrix';
import { Tip } from './Underlying';

const hhmm = (unixS: number) => new Date(unixS * 1000).toISOString().slice(11, 16);
const agoText = (endS: number, nowMs: number) => {
  const s = Math.max(0, Math.round(nowMs / 1000 - endS));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
};
const pct = (share: number | null) => (share === null ? null : `${Math.round(share * 1000) / 10}%`);

/** "38m", "2h 12m", "45s" for warming progress. */
export const durText = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
};
const WINDOW_LABEL: Record<Timeframe, string> = { '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '6h': '6h', '24h': '24h' };

/** "warming up · 38m / 1h": how much of a warming on-chain window has been observed so far (progress, never a value). */
export function warmingText(pool: PoolView, tf: Timeframe): string {
  const observed = pool.warmingObservedMs?.[tf];
  return observed === undefined ? 'warming up' : `warming up · ${durText(observed)} / ${WINDOW_LABEL[tf]}`;
}

/** Stale-while-revalidate note for a row whose selected-timeframe values are the last verified window (with its age). */
export function retainedText(pool: PoolView, tf: Timeframe, nowMs = clockNow()): string | null {
  const why = pool.retained?.[tf];
  if (!why) return null;
  const at = pool.retainedAt?.[tf];
  return at !== undefined ? `${why} · showing values verified ${durText(Math.max(0, nowMs - at))} ago` : `${why} · showing last verified values`;
}

/**
 * What interval a window really covers, so a figure is never mistaken for another construction:
 *   Meteora 5M / 15M / 30M = "in the last complete 5-minute interval 14:30–14:35 UTC (ended 2m 10s ago; …)" (or "the last
 *   3 / 6 complete 5-minute intervals 14:20–14:35 UTC"),
 *   Meteora 6H = "between 08:40 and 14:42 UTC (rolling: 72 complete five-minute buckets plus the in-progress one …)",
 *   Raydium / Orca 5M · 1H · 6H = "rolling 14:37:40–14:42:40 UTC from the pool's on-chain swap events …".
 */
export function windowNote(pool: PoolView, tf: Timeframe, nowMs = clockNow()): string | null {
  const w = pool.windows?.[tf];
  if (!w) return null;
  if (pool.windowSource?.[tf] === 'onchain') {
    const kept = retainedText(pool, tf);
    return `in the rolling window ${hhmm(w.start)}–${hhmm(w.end)} UTC measured from the pool's on-chain swap events (10-second buckets; ends on a bucket boundary a few seconds behind the fetch — a true rolling ${TIMEFRAME_LABEL_SHORT[tf]}, unlike Meteora's fixed 5-minute buckets)${kept ? `. ${kept[0]!.toUpperCase()}${kept.slice(1)}: the current window is still being observed or audited, so the last window that passed verification is shown until the new one does` : ''}`;
  }
  if (!w.partial) {
    return `in ${bucketsText(w.buckets)} ${hhmm(w.start)}–${hhmm(w.end)} UTC (ended ${agoText(w.end, nowMs)} ago; Meteora reports whole 5-minute buckets, so this is not a rolling window ending now)`;
  }
  return `between ${hhmm(w.start)} and ${hhmm(w.end)} UTC (rolling: ${w.buckets} complete five-minute buckets plus the in-progress one, current to the fetch)`;
}

/** What a bucketed pool figure's tooltip says about the card's token volume, where every asset has one token source. */
const TOKEN_HEADLINE_NOTE = "The card's token volume is the token-market provider's rolling window ending at its own update time, over every venue it indexes: a different interval and source, never reconciled with this figure.";

/**
 * Volume tooltip by provenance (Meteora Data API, on-chain swap events, or the DEX's own 24 h API figure). `headline`:
 * the sentence about the card's own volume figure — the token volume's, unless the provider has a second source (then
 * the row passes the sentence naming that figure's own source).
 */
export function volumeNote(pool: PoolView, tf: Timeframe, nowMs = clockNow(), headline = TOKEN_HEADLINE_NOTE): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const note = windowNote(pool, tf, nowMs);
  const src = pool.windowSource?.[tf] ?? null;
  if (src === 'api') return `${label} pool volume as reported by the ${pool.familyName} API at this row's last refresh: the DEX's own rolling 24 h figure, not an on-chain measurement by Solume`;
  if (src === 'onchain') return `${label} pool volume ${note ?? `measured from the pool's on-chain swap events (rolling ${label} to the fetch)`}`;
  if (note) return `${label} volume traded on Meteora ${note}. ${headline}`;
  return `${label} pool volume reported by the DEX (rolling ${label} to the fetch)`;
}

export function FeeCell({ fee, tf, timeframe, pool, now }: { fee: FeeValue | null; tf: string; timeframe: Timeframe; pool: PoolView; now: number }) {
  const money = useMoney();
  const onchain = pool.onchain.includes(timeframe);
  const exact = pool.lpFeeExact?.includes(timeframe) ?? false;
  const share = pct(pool.lpFeeShare);
  if (!fee) {
    const why = !pool.measured
      ? 'No free data source for this DEX'
      : pool.liveAt === null
        ? 'Not refreshed within 15 minutes'
        : pool.warming.includes(timeframe)
          ? `Measured on-chain; the ${tf} window has not been fully observed yet (${warmingText(pool, timeframe)})`
          : pool.unverified.includes(timeframe)
            ? `Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is`
            : pool.family !== 'meteora' && pool.lpFeeShare === null && !exact && pool.volumes[timeframe] !== null
              ? `This pool's LP share of the swap fee is unknown, so LP fees are not shown rather than overstated`
              : pool.family === 'meteora' && pool.feeModel?.kind === 'fixed' && pool.lpFeeShare === null && pool.volumes[timeframe] !== null
              ? `Meteora reported no ${tf} fee for this fixed-fee pool and has not reported its LP share of fees yet, so nothing is estimated rather than overstated`
              : pool.family === 'meteora' && (isBucketWindow(timeframe) || timeframe === '6h')
                ? `Meteora's 5-minute fee history was not available at the last refresh; shown as soon as it is (never estimated for a dynamic-fee pool)`
                : pool.family !== 'meteora' && timeframe !== '24h' && !pool.onchain.includes(timeframe)
                  ? pool.windowsDown
                    ? STREAM_DOWN_TEXT
                    : NOT_MONITORED_TEXT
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
            : `Estimated ${tf} LP fees: live ${tf} volume × the pool's fixed fee rate${share ? ` × the LP share of its fees (${share})` : ''} — the same figure the LP Score uses; not a DEX-reported figure`
        }
      >
        ≈{money.compact(fee.usd)}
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
  return <span title={title}>{money.compact(fee.usd)}</span>;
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
      <span className="muted" title={pool.measured ? 'Not refreshed within 15 minutes' : 'No free data source for this DEX'}>
        —
      </span>
    );
  }
  const what =
    pool.family === 'meteora'
      ? "the current TVL and the 1H / 24H volume and fees from one Meteora pool-state response (refreshed every 30 s by Solume's background jobs); the 5M / 15M / 30M / 6H windows from Meteora's 5-minute history, fetched once per 5-minute bucket"
      : `the current TVL, price and the 24H volume and fees from one ${pool.familyName} API response; the 5M / 15M / 30M / 1H / 6H windows come from Solume's on-chain swap-event collector and are current to a few seconds`;
  return (
    <span className={`tabular${pool.stale ? ' is-stale' : ''}`} title={`Data freshness: these values were fetched ${formatDate(pool.liveAt)} — ${what}.${pool.stale ? ' Stale: the latest refresh is late or failing, so these are the last valid values.' : ''} The interval each figure measures is in the Volume, Fees and LP Score tooltips; the TVL is current pool state, not a timeframe figure.`}>
      {Math.max(0, Math.floor((now - pool.liveAt) / 1000))}s
    </span>
  );
}

/** One freshness stamp for a pools block ("live · 9s"): the oldest fetch among the rows, ticking on the shared clock. */
export function FreshnessStamp({ pools }: { pools: readonly PoolView[] }) {
  const now = useSecond();
  // Only rows still showing values: a pool withdrawn after 15 minutes shows "—" and has no age on screen.
  const ats = pools.map((p) => p.liveAt).filter((t): t is number => t !== null && now - t <= POOL_STALE_MAX_MS);
  if (ats.length === 0) return null;
  const oldest = Math.min(...ats);
  const stale = now - oldest > LIVE_MAX_AGE_MS;
  const age = Math.max(0, now - oldest);
  return (
    <span className={`pools-fresh${stale ? ' is-stale' : ''}`} title={stale ? 'Age of the oldest value in these rows: a refresh is late or failing, so the last valid values are shown (withdrawn after 15 minutes). Each figure\'s measurement interval is in its tooltip.' : "Age of the oldest value in these rows (≤ 60 s while Solume's background refresh keeps up). Each figure's measurement interval is in its tooltip."}>
      {stale ? 'stale' : 'live'} · {age < 120_000 ? `${Math.floor(age / 1000)}s` : `${Math.floor(age / 60_000)}m`}
    </span>
  );
}

export function NewPoolBadge({ pool }: { pool: PoolView }) {
  return pool.isNew ? <Badge title={`First eligible pool for this asset on ${pool.familyName} (last 24 h)`}>NEW POOL</Badge> : null;
}

/** Selected-timeframe volume / liquidity of a visible pool (needs ≥ $100 of liquidity). The fee ÷ TVL ratio is an
 *  input of the LP Score (lp.feeYield, in its tooltip) and is not a column. */
function poolRatios(p: PoolView, tf: Timeframe) {
  const liq = p.liquidityUsd;
  if (liq === null || liq < 100) return { turnover: null };
  const vol = p.volumes[tf];
  return { turnover: vol === null ? null : vol / liq };
}

/** A Raydium / Orca pool outside the live observation set: 5M / 1H / 6H stay —, never extrapolated. */
export const NOT_MONITORED_TEXT = "Short-window data not currently monitored. This pool is outside Solume's current live observation set. Protocol-level 24H data may still be available.";
/** A Raydium / Orca pool in the observation set whose on-chain stream is down: its short windows cannot be measured now. */
export const STREAM_DOWN_TEXT = "Short-window data unavailable right now. This pool is in Solume's live observation set, but its on-chain swap stream is not connected, so 5M / 1H / 6H volume and fees cannot be measured until it returns. Protocol-level 24H data may still be available.";

/** Self-hosted venue marks for the row tag (restrained: 12 px, no fills, no brand colours elsewhere). */
export const VENUE_MARK: Record<string, string> = { meteora: '/icons/meteora.svg', raydium: '/icons/raydium.png', orca: '/icons/orca.png' };

/** Does this row have a selected-timeframe figure to show (volume or fees)? */
export function hasFigure(p: PoolView, tf: Timeframe): boolean {
  return p.volumes[tf] !== null || !!p.fees[tf];
}

/**
 * One state for a whole venue when none of its shown pools has a figure for the timeframe: the reader gets one
 * line ("Raydium · 1H windows warming · 38m of 1h observed") instead of a grid of dashes. Null when at least one
 * pool has a figure (the rows are shown; a single lagging row states its own progress in its volume cell).
 */
export function venueState(pools: readonly PoolView[], tf: Timeframe, now: number): VenueState | null {
  if (pools.length === 0) return null;
  const live = pools.map((p) => liveOnly(p, now));
  if (live.some((p) => hasFigure(p, tf))) return null;
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const n = live.length;
  const rows = n === 1 ? 'pool' : `${n} pools`;
  if (live.every((p) => p.liveAt === null)) return { kind: 'reconnecting', text: 'not refreshed within 15 minutes · values withheld', short: 'not refreshed' };
  if (live.every((p) => p.warming.includes(tf))) {
    const observed = Math.max(...live.map((p) => p.warmingObservedMs?.[tf] ?? 0));
    return { kind: 'warming', text: `${label} windows warming · ${durText(observed)} of ${WINDOW_LABEL[tf]} observed`, short: `warming · ${durText(observed)}/${WINDOW_LABEL[tf]}` };
  }
  if (live.every((p) => p.unverified.includes(tf))) return { kind: 'verifying', text: `${label} windows being verified against the chain · values withheld until the audit passes`, short: 'verifying' };
  if (live.every((p) => p.family !== 'meteora' && tf !== '24h' && !p.onchain.includes(tf))) {
    // Tracked pools whose stream is down are not "outside the observation set": say which it is.
    if (live.some((p) => p.windowsDown)) return { kind: 'unavailable', text: `${label} on-chain data unavailable · stream not connected`, short: 'data unavailable', tip: STREAM_DOWN_TEXT };
    return { kind: 'not_monitored', text: `${label} short-window data not currently monitored · outside the live observation set`, short: 'not monitored', tip: NOT_MONITORED_TEXT };
  }
  const warming = live.filter((p) => p.warming.includes(tf)).length;
  if (warming > 0) return { kind: 'warming', text: `${label} windows warming for ${warming} of ${rows} · others have no ${label} figure yet`, short: `warming · ${warming} of ${n}` };
  return { kind: 'no_pool', text: `no ${label} figure for these ${rows} right now`, short: `no ${label} figure` };
}

/** One venue-level state line in place of that venue's rows. */
export function VenueStateRow({ family, name, state, count }: { family: string; name: string; state: VenueState; count: number }) {
  const mark = VENUE_MARK[family];
  return (
    <div className={`pool-row pool-state dex-${family} state-${state.kind}`} role="row">
      <span className="pool-pair" role="cell">
        <span className={`dex-tag dex-${family}`}>
          {mark ? <img src={mark} alt="" width={12} height={12} decoding="async" /> : null}
          {name.toUpperCase()}
        </span>
        <span className="pool-state-text">
          <StateText state={state} cap />
          {count > 1 ? <span className="muted"> · {count} pools</span> : null}
        </span>
      </span>
    </div>
  );
}

/** Column labels, once per pool block (the grid is shared, so every card's pools line up). */
export function PoolHead({ timeframe, pools = [] }: { timeframe: Timeframe; pools?: readonly PoolView[] }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  // Only the DEXes switched on are explained (Raydium / Orca methodology only while one of them is on).
  const families = useDexes();
  const onchainNames = families.filter((f) => f === 'raydium' || f === 'orca').map(dexFamilyName).join(' / ');
  const meteoraWindow =
    bucketWindowText(timeframe) ??
    (timeframe === '6h'
        ? 'the last 6 hours to the fetch (72 complete five-minute buckets plus the in-progress one)'
        : `the last ${tf} (rolling, to the fetch)`);
  const others = !onchainNames
    ? ''
    : timeframe === '24h'
      ? ` ${onchainNames}: the DEX API's own rolling 24 h figure at the last refresh.`
      : ` ${onchainNames}: a true rolling ${tf} from the pool's on-chain swap events (shown once the whole window has been observed and verified; the last verified window is kept while the next one is checked).`;
  const onchainFees = onchainNames ? ` ${onchainNames}: total swap fees × the pool's LP share (on-chain events for 5M / 15M / 30M / 1H / 6H, the DEX API for 24H).` : '';
  const scoreScope =
    families.length > 1
      ? `every scoreable pool on the same DEX for that timeframe (${familiesText(families)} are ranked separately; a score is not comparable across DEXes)`
      : `every scoreable ${familiesText(families)} pool for that timeframe`;
  return (
    <div className="pool-row pool-head" role="row">
      <span role="columnheader" title="Venue · quote · pool type and base fee. Hover a row for bin step / tick spacing and the pool address.">
        Pool
      </span>
      <span role="columnheader" className="num" title={`Pool volume for the selected timeframe. Meteora: ${meteoraWindow}.${others}`}>
        Volume
      </span>
      <span
        role="columnheader"
        className="num"
        title={`LP-attributable fees for the selected timeframe. Meteora: LP fees as reported (protocol share separate; 5M / 15M / 30M / 6H from its 5-minute history).${onchainFees} ≈ estimated (a fixed-fee pool with no reported figure: volume × rate × LP share, the LP Score's own input); — not available`}
      >
        Fees
      </span>
      <span role="columnheader" className="num" title="Current total liquidity in the pool (TVL): the DEX's current pool state at this row's last refresh, the same for every timeframe — never a 5M / 1H / 6H / 24H figure">
        TVL
      </span>
      <span role="columnheader" className="num" title={`LP Activity Score over the last ${tf}, relative to ${scoreScope} — a comparison of observed activity, not a prediction`}>
        LP Score
      </span>
      <span role="columnheader" className="num" title={`${tf} volume / current liquidity (TVL)`}>
        Vol/TVL
      </span>
      <span role="columnheader" className="pool-links-head">
        <FreshnessStamp pools={pools} />
      </span>
    </div>
  );
}

interface PoolRowProps {
  pool: PoolView;
  timeframe: Timeframe;
  now: number;
  lpReady?: boolean;
  transferFee?: TransferFeeView | null;
  /** The venue's top row of its quote (a violet edge, no chip). */
  primary?: boolean;
  /** This pool is BEST of its quote among the selected DEXes (two or three): the card's BEST score is its own venue score. */
  best?: boolean;
}

/** The pair cell's label: venue mark + quote + pool type and base fee; bin step, tick spacing and the address live in the tooltip. */
export function poolLabel(p: PoolView): { quote: string; detail: string | null; tooltip: string } {
  const e = p.enrichment;
  const quote = p.quoteKind ?? (p.pair.split(' / ')[1] ?? '').trim();
  const fee = e?.feeRatePct !== null && e?.feeRatePct !== undefined ? `${formatFeePct(e.feeRatePct)}${e.variableFee && e.poolType !== 'DLMM' ? ` + ${e.variableFee}` : ''}` : null;
  const detail = [e?.poolType ?? null, fee].filter(Boolean).join(' ') || null;
  const spacing = e?.binStep !== null && e?.binStep !== undefined ? `bin step ${e.binStep}` : e?.tickSpacing !== null && e?.tickSpacing !== undefined ? `tick spacing ${e.tickSpacing}` : null;
  const tooltip = [`${p.pair} · ${p.dexName}`, e?.summary ?? null, spacing, `pool ${p.address}`].filter(Boolean).join('\n');
  return { quote, detail, tooltip };
}

/** One tracked pool (Meteora, Raydium or Orca): venue and quote, selected-timeframe volume, LP fees, TVL, its venue-relative LP Score and ratios; only live (≤ 60 s) values. */
export const PoolRow = memo(function PoolRow({ pool, timeframe, now, lpReady = true, transferFee, primary = false, best = false }: PoolRowProps) {
  const money = useMoney();
  // A provider with a second source (CoinGecko with Jupiter): the row's volume tooltip names the source of the card's
  // own volume figure at this timeframe. One source: the sentence it always carried.
  const headlineNote = poolRowHeadlineNote(useTokenMarket(), timeframe);
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const p = liveOnly(pool, now);
  const r = poolRatios(p, timeframe);
  const mark = VENUE_MARK[p.family];
  const label = poolLabel(p);
  const kept = retainedText(p, timeframe, now);
  return (
    <div className={`pool-row ${primary ? 'is-primary' : ''} ${kept ? 'is-retained' : ''} ${p.stale ? 'is-stale' : ''}`.replace(/\s+/g, ' ').trim()} role="row" {...(p.stale && p.liveAt !== null ? { title: `Stale: last refreshed ${new Date(p.liveAt).toISOString().slice(11, 19)} UTC — the latest refresh is late or failing, so these are the last valid values (withdrawn after 15 minutes).` } : {})}>
      <span className="pool-pair" role="cell" title={label.tooltip}>
        <span className={`dex-tag dex-${p.family}`}>
          {mark ? <img src={mark} alt="" width={12} height={12} decoding="async" /> : null}
          {p.familyName.toUpperCase()}
        </span>
        <span className="pool-quote">{label.quote}</span>
        {label.detail ? <span className="pool-detail">{label.detail}</span> : null}
        {best ? (
          <span className="best-tag" title={`BEST ${label.quote}: the highest ${tf} venue LP Score among the selected DEXes' ${label.quote} pools (this pool's own ${p.familyName} score)`}>
            BEST
          </span>
        ) : null}
        <NewPoolBadge pool={p} />
        {kept ? (
          <span className="retained-tag" title={`${kept[0]!.toUpperCase()}${kept.slice(1)}: the current ${tf} window is still being observed or audited, so the last window that passed verification is shown; it is replaced the moment the new one verifies.`}>
            {p.retained?.[timeframe] === 'reconnecting' ? 'reconnecting' : 'verifying'} · last verified
          </span>
        ) : null}
      </span>
      <span className="num strong" role="cell" data-label="Vol">
        {p.volumes[timeframe] !== null ? (
          <Tip className="tip-value" label={money.compact(p.volumes[timeframe])} ariaLabel={`How the ${tf} pool volume is measured`} text={[volumeNote(p, timeframe, now, headlineNote ?? undefined), money.note].filter(Boolean).join('\n\n')} />
        ) : p.warming.includes(timeframe) ? (
          <span className="muted small" title={`Measured on-chain; shown once the whole ${tf} window has been observed (${warmingText(p, timeframe)})`}>
            {warmingText(p, timeframe)}
          </span>
        ) : p.unverified.includes(timeframe) ? (
          <span className="muted small" title="Measured on-chain, but not verified against the chain right now (audit pending); not shown until it is">
            verifying
          </span>
        ) : (
          <span className="muted" title={p.liveAt === null ? 'Not refreshed within 15 minutes' : p.family !== 'meteora' && timeframe !== '24h' ? (p.windowsDown ? STREAM_DOWN_TEXT : NOT_MONITORED_TEXT) : 'Not available'}>
            —
          </span>
        )}
      </span>
      <span className="num" role="cell" data-label="Fees">
        <FeeCell fee={p.fees[timeframe]} tf={tf} timeframe={timeframe} pool={p} now={now} />
      </span>
      <span className="num" role="cell" data-label="TVL">
        {money.compact(p.liquidityUsd)}
      </span>
      <span className="num" role="cell" data-label="LP Score">
        <LpScoreCell lp={p.lp} timeframe={timeframe} ready={p.family === 'meteora' ? lpReady : true} transferFee={transferFee} liquidityUsd={p.liquidityUsd} reason={p.lpReason} />
      </span>
      <span className="num" role="cell" data-label="Vol/TVL">
        {r.turnover === null ? <span className="muted">—</span> : <span title={`${tf} volume / current liquidity (TVL)`}>{formatTurnover(r.turnover)}</span>}
      </span>
      <span className="pool-links" role="cell">
        <PoolLinks links={p.links} />
        <span className="pool-open" aria-hidden="true">
          <Icon name="external" size={12} />
        </span>
      </span>
    </div>
  );
});
