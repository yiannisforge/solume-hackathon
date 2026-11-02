import type { BestLpView, LpSelectedQuoteView, LpSelectedView, LpVenueView, PoolMetricView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { LP_MIN_UNIVERSE_POOLS } from '../../shared/lp-score';
import { QUOTE_KINDS, type QuoteKind } from '../../shared/venues';
import { formatUsdCompact } from '../lib/format';
import { combinedName, formatTurnover, lpTier, lpTitle, scoreText, venuesText } from './LpScore';

/** Why a venue has nothing to score right now, in the card's own words (one line per venue, never a grid of dashes). */
export interface VenueState {
  kind: 'warming' | 'verifying' | 'retained' | 'not_monitored' | 'insufficient' | 'no_pool' | 'reconnecting' | 'expired';
  text: string;
}

/** Mirrors the server's wording: no published score for a DEX / timeframe whose percentile population is too small. */
export function insufficientUniverseText(venueName: string, tf: string, universe: number): string {
  return `Insufficient active pool universe: only ${universe} ${venueName} ${universe === 1 ? 'pool' : 'pools'} traded in the last ${tf} (${LP_MIN_UNIVERSE_POOLS} needed), so no ${venueName} ${tf} LP Score is published`;
}

/** "34s", "2m", "1h 5m": how long ago a ranking was computed. */
export function rankedAgo(rankedAt: number, now: number): string {
  const s = Math.max(0, Math.round((now - rankedAt) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`;
}

interface LpMatrixProps {
  /** Selected venues in tracked order (each ranked within its own DEX). */
  venues: readonly LpVenueView[];
  quotes: readonly QuoteKind[];
  timeframe: Timeframe;
  transferFee?: TransferFeeView | null;
  /** Per venue family: the state line to show in place of scores when nothing is scoreable. */
  states?: Readonly<Record<string, VenueState | undefined>>;
  /** Client clock for "last ranked … ago" (the card's live clock; without it, no age is shown). */
  now?: number;
  /** Selected-DEX scores (two or three DEXes selected): a row above the venues, ranked across exactly those DEXes. */
  overall?: LpSelectedView | null;
}

/**
 * The card's one score block: a venue × quote matrix. Each cell is that DEX's best pool of that quote for the selected
 * timeframe — the score, and under it the pool's LP fees and TVL, so "which DEX, which quote, what score, what fees
 * and TVL" is answered in one glance. Scores are venue-relative; the block never names a cross-DEX winner. A venue
 * with nothing to score shows one state line (warming, insufficient universe, not monitored), not a row of dashes.
 */
export function LpMatrix({ venues, quotes, timeframe, transferFee, states = {}, now, overall = null }: LpMatrixProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const shownQuotes = QUOTE_KINDS.filter((q) => quotes.includes(q));
  const cols = shownQuotes.length;
  return (
    <div className={`lp-matrix cols-${cols}`} role="table" aria-label={`${tf} LP Score by DEX and quote`}>
      <div className="lpm-head" role="row">
        <span className="lpm-venue" role="columnheader">
          {tf} LP Score
        </span>
        {shownQuotes.map((q) => (
          <span key={q} className="lpm-q" role="columnheader">
            <img src={q === 'SOL' ? '/icons/quote-sol.svg' : '/icons/quote-usdc.svg'} alt="" width={11} height={11} decoding="async" />
            {q}
          </span>
        ))}
      </div>
      {overall ? <OverallRow overall={overall} quotes={shownQuotes} timeframe={timeframe} transferFee={transferFee} now={now} /> : null}
      {venues.map((v) => {
        const cells = shownQuotes.map((q) => (q === 'SOL' ? v.sol : v.usdc));
        const state = states[v.family];
        const nothing = cells.every((c) => !c);
        // Warming only when this DEX was never ranked; a ranking past its lifetime says so (and when it was ranked).
        const why = !v.ready
          ? v.status === 'expired'
            ? { kind: 'expired' as const, text: v.rankedAt && now !== undefined ? `scores expired · last ranked ${rankedAgo(v.rankedAt, now)} ago` : 'scores expired · no current ranking' }
            : { kind: 'warming' as const, text: `scores warming up · every ${v.name} pool is being refreshed` }
          : v.universe < LP_MIN_UNIVERSE_POOLS
            ? { kind: 'insufficient' as const, text: `insufficient universe · ${v.universe} of ${LP_MIN_UNIVERSE_POOLS} pools traded` }
            : state;
        const ranked = v.rankedAt && now !== undefined ? `LP Score last ranked ${rankedAgo(v.rankedAt, now)} ago` : null;
        // The previous complete ranking is still shown while the next one is prepared: scores stay, one quiet word says so.
        const refreshing = v.ready && v.status === 'refreshing';
        return (
          <div key={v.family} className={`lpm-row dex-${v.family} ${nothing ? 'is-empty' : ''}`.trim()} role="row">
            <span
              className="lpm-venue"
              role="rowheader"
              title={`${tf} ${v.name} LP Scores: each ranked against other scoreable ${v.name} pools only; a ${v.name} score is not claimed to be equivalent to the same score on another DEX.${ranked ? `\n\n${ranked}${refreshing ? ' — a new ranking is being prepared; these scores stay until it replaces them.' : '.'}` : ''}`}
            >
              {v.name.toUpperCase()}
              {refreshing ? <span className="lpm-refresh">refreshing</span> : null}
            </span>
            {nothing && why ? (
              <span className={`lpm-state state-${why.kind}`} role="cell" title={why.kind === 'insufficient' ? insufficientUniverseText(v.name, tf, v.universe) : why.text} style={{ gridColumn: `span ${cols}` }}>
                {why.kind === 'insufficient' ? why.text : why.text}
              </span>
            ) : (
              cells.map((best, i) => <MatrixCell key={shownQuotes[i]} best={best} venue={v} quote={shownQuotes[i]!} timeframe={timeframe} transferFee={transferFee} ranked={ranked} />)
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * OVERALL (all three DEXes) or SELECTED (two): per quote, the asset's best pool in that quote's universe over the
 * selected DEXes (their pools ranked together; an unselected DEX is absent). Its own ranking — not the highest venue
 * score below it. The tooltip names the DEXes, the winning DEX and pool.
 */
function OverallRow({ overall, quotes, timeframe, transferFee, now }: { overall: LpSelectedView; quotes: readonly QuoteKind[]; timeframe: Timeframe; transferFee?: TransferFeeView | null; now?: number }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const scope = overall.scope ?? ['meteora', 'raydium', 'orca'];
  const name = combinedName(scope);
  const across = venuesText(scope);
  const parts = quotes.map((q) => (q === 'SOL' ? overall.sol : overall.usdc));
  const rankedAt = Math.max(0, ...parts.map((p) => p.rankedAt ?? 0)) || null;
  const ranked = rankedAt && now !== undefined ? `${name} LP Score last ranked ${rankedAgo(rankedAt, now)} ago` : null;
  const ready = parts.some((p) => p.ready);
  const refreshing = parts.some((p) => p.ready && p.status === 'refreshing');
  const nothing = parts.every((p) => !p.best);
  // Warming only when Overall was never ranked; a ranking past its lifetime says so (and when it was ranked).
  const why = !ready
    ? parts.some((p) => p.status === 'expired')
      ? { kind: 'expired', text: rankedAt && now !== undefined ? `${name} scores expired · last ranked ${rankedAgo(rankedAt, now)} ago` : `${name} scores expired · no current ranking` }
      : { kind: 'warming', text: `${name} scores warming up` }
    : parts.every((p) => p.universe < LP_MIN_UNIVERSE_POOLS)
      ? { kind: 'insufficient', text: `insufficient universe · ${Math.max(...parts.map((p) => p.universe))} of ${LP_MIN_UNIVERSE_POOLS} pools traded` }
      : null;
  return (
    <div className={`lpm-row is-overall ${nothing ? 'is-empty' : ''}`.trim()} role="row">
      <span
        className="lpm-venue"
        role="rowheader"
        title={`${tf} ${name} LP Scores: each quote's eligible pools on ${across} ranked together with the same formula (the selected DEXes only). A separate ranking from the venue scores below — not their maximum.${ranked ? `\n\n${ranked}${refreshing ? ' — a new ranking is being prepared; these scores stay until it replaces them.' : '.'}` : ''}`}
      >
        {scope.length === 3 ? 'OVERALL' : 'SELECTED'}
        {refreshing ? <span className="lpm-refresh">refreshing</span> : null}
      </span>
      {nothing && why ? (
        <span className={`lpm-state state-${why.kind}`} role="cell" title={why.text} style={{ gridColumn: `span ${quotes.length}` }}>
          {why.text}
        </span>
      ) : (
        parts.map((p, i) => <OverallCell key={quotes[i]} part={p} quote={quotes[i]!} scope={scope} timeframe={timeframe} transferFee={transferFee} ranked={ranked} />)
      )}
    </div>
  );
}

function OverallCell({ part, quote, scope, timeframe, transferFee, ranked }: { part: LpSelectedQuoteView; quote: QuoteKind; scope: readonly string[]; timeframe: Timeframe; transferFee?: TransferFeeView | null; ranked: string | null }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const name = combinedName(scope);
  const across = venuesText(scope);
  const best = part.best;
  if (!best) {
    const why = !part.ready
      ? `${name} ${quote} LP Scores are ${part.status === 'expired' ? 'expired' : 'warming up'}`
      : part.universe < LP_MIN_UNIVERSE_POOLS
        ? `Insufficient active pool universe: only ${part.universe} ${quote} ${part.universe === 1 ? 'pool' : 'pools'} traded across ${across} in the last ${tf} (${LP_MIN_UNIVERSE_POOLS} needed), so no ${name} ${quote} ${tf} LP Score is published`
        : `No ${quote}-quoted pool of this asset can be scored for ${tf} right now`;
    return (
      <span className="lpm-cell is-none" role="cell" title={why}>
        <span className="lpm-score muted">—</span>
      </span>
    );
  }
  const title = [
    `${name} ${quote} LP Score · ${scoreText(best.lp)}`,
    `Best pool: ${best.dexName}${best.pair ? ` · ${best.pair}` : ''}${best.info ? ` (${best.info})` : ''}`,
    `Ranked against ${part.universe} traded ${quote} pools across ${across}`,
    part.venueScore !== null ? `That pool's ${best.dexName} venue LP Score: ${part.venueScore} (ranked within ${best.dexName} only)` : null,
    ...metricLines(part, tf, across),
    '',
    lpTitle(best.lp, timeframe, transferFee),
    ranked ? `\n${ranked}` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
  return (
    <span className="lpm-cell" role="cell" title={title}>
      <span className={`lpm-score lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
      <span className="lpm-sub">
        <span className={`lpm-src dex-${best.family}`} title={`Best pool on ${best.dexName}`}>
          {best.dexName}
        </span>
        <span className="lpm-fees" title={`${tf} LP-attributable fees of that pool`}>
          {best.lp.estimated ? '≈' : ''}
          {formatUsdCompact(best.lp.lpFeesUsd)}
        </span>
      </span>
    </span>
  );
}

/** The highest single-pool LP fees, volume and Vol/TVL of the quote among the selected DEXes, each with its pool. */
function metricLines(part: LpSelectedQuoteView, tf: string, across: string): string[] {
  const where = (m: PoolMetricView) => `${m.dexName}${m.pair ? ` · ${m.pair}` : ''}`;
  const out: string[] = [];
  if (part.lpFees || part.poolVolume || part.volTvl) out.push('', `Highest single pool across ${across}:`);
  if (part.lpFees) out.push(`${tf} LP fees ${formatUsdCompact(part.lpFees.value)} — ${where(part.lpFees)}`);
  if (part.poolVolume) out.push(`${tf} pool volume ${formatUsdCompact(part.poolVolume.value)} — ${where(part.poolVolume)}`);
  if (part.volTvl) out.push(`${tf} Vol/TVL ${formatTurnover(part.volTvl.value)} — ${where(part.volTvl)}`);
  return out;
}

function MatrixCell({ best, venue, quote, timeframe, transferFee, ranked }: { best: BestLpView | null; venue: LpVenueView; quote: QuoteKind; timeframe: Timeframe; transferFee?: TransferFeeView | null; ranked: string | null }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  if (!best) {
    return (
      <span className="lpm-cell is-none" role="cell" title={`No ${quote}-quoted ${venue.name} pool of this asset can be scored for ${tf} right now`}>
        <span className="lpm-score muted">—</span>
      </span>
    );
  }
  const where = best.pair ? `${best.pair} · ${best.dexName}` : best.dexName;
  return (
    <span className="lpm-cell" role="cell" title={`${where}\n\n${lpTitle(best.lp, timeframe, transferFee)}${ranked ? `\n\n${ranked}` : ''}`}>
      <span className={`lpm-score lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
      <span className="lpm-sub">
        <span className="lpm-fees" title={`${tf} LP-attributable fees of that pool`}>
          {best.lp.estimated ? '≈' : ''}
          {formatUsdCompact(best.lp.lpFeesUsd)}
        </span>
        <span className="lpm-tvl" title="Current liquidity (TVL) of that pool">
          {formatUsdCompact(best.lp.liquidityUsd)}
        </span>
      </span>
    </span>
  );
}
