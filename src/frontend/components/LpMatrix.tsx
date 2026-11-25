import type { BestLpView, LpBestQuoteView, LpBestView, LpVenueView, PoolMetricView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { LP_MIN_UNIVERSE_POOLS } from '../../shared/lp-score';
import { QUOTE_KINDS, type QuoteKind } from '../../shared/venues';
import { useMoney, type Money } from '../lib/money';
import { formatTurnover, lpTier, lpTitle, scoreText, venuesText } from './LpScore';
import { useDexes } from '../lib/dexes';
import { Tip } from './Underlying';

/** Meteora's 5-minute-bucket timeframes: rows and scores switch bucket together when the history pass completes. */
const BUCKETED_TFS: ReadonlySet<Timeframe> = new Set<Timeframe>(['5m', '15m', '30m', '6h']);

/** Why a venue has nothing to score right now, in the card's own words (one line per venue, never a grid of dashes). */
export interface VenueState {
  kind: 'warming' | 'verifying' | 'retained' | 'not_monitored' | 'unavailable' | 'insufficient' | 'no_pool' | 'reconnecting' | 'expired';
  text: string;
  /** Phones: a few words in place of `text` (the full reason opens on tap). */
  short?: string;
  /** The full reason behind the short form (default: `text`). */
  tip?: string;
}

/**
 * A state line: the full wording inline; on phones the short form ("not monitored"), with the full reason on tap /
 * hover / focus. `cap`: the short form starts the line (pool blocks: "Not monitored · 2 pools").
 */
export function StateText({ state, cap = false }: { state: VenueState; cap?: boolean }) {
  if (!state.short) return <>{state.text}</>;
  const full = state.tip ?? state.text;
  const short = cap ? state.short.charAt(0).toUpperCase() + state.short.slice(1) : state.short;
  return (
    <>
      <span className="st-full">{state.text}</span>
      <Tip className="st-short" label={short} text={full} ariaLabel={full} />
    </>
  );
}

/** Mirrors the server's wording: no published score for a DEX / timeframe whose percentile population is too small. */
export function insufficientUniverseText(venueName: string, tf: string, universe: number): string {
  return `Insufficient active pool universe: only ${universe} ${venueName} ${universe === 1 ? 'pool' : 'pools'} traded in the last ${tf} (${LP_MIN_UNIVERSE_POOLS} needed), so no ${venueName} ${tf} LP Score is published`;
}

/** A DEX whose on-chain stream is down: its short windows cannot be measured, so no score is ranked (not a small universe). */
export function streamDownText(venueName: string, tf: string): string {
  return `${venueName} ${tf} volume and fees are measured from the pools' on-chain swap stream, which is not connected right now, so no ${venueName} ${tf} LP Score can be ranked until it returns. This is a data outage, not a small pool universe.`;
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
  /** BEST (two or three DEXes selected): a row above the venues naming each quote's highest venue score among them. */
  best?: LpBestView | null;
  /** MIN LP FEES (USD, 0 = off): every cell's pool was chosen among the pools that reach it (the server's choice); said in the tooltips. */
  minFees?: number;
  /**
   * The state of the pool row a cell names, as the card shows it right now: a score is marked stale with its row and
   * withdrawn with it (a score never outlives the figures it was computed from, even while refreshes fail).
   */
  poolState?: (address: string) => PoolRowState | undefined;
}

export type PoolRowState = 'live' | 'stale' | 'withdrawn';

/** A score whose pool row is no longer shown: withdrawn with it. */
const WITHDRAWN_TEXT = "Score withdrawn: this pool's figures have not been refreshed for 15 minutes, and a score is never shown without the figures it was computed from.";
const STALE_TEXT = "Stale: this pool's figures were last refreshed over a minute ago (a refresh is late or failing). The score was computed from those same figures.";

function WithdrawnCell() {
  return (
    <span className="lpm-cell is-none is-withdrawn" role="cell" title={WITHDRAWN_TEXT}>
      <span className="lpm-score muted">—</span>
    </span>
  );
}

/** "Best among pools with at least $10 of 1H LP fees (MIN LP FEES filter)." — or nothing without a floor. */
export function feeFloorText(minFees: number, tf: string): string | null {
  return minFees > 0 ? `Chosen among pools with at least $${minFees} of ${tf} LP fees (MIN LP FEES filter); a higher-scoring pool below it is not shown.` : null;
}

/**
 * The card's one score block: a venue × quote matrix. Each cell is that DEX's best pool of that quote for the selected
 * timeframe — the score, and under it the pool's LP fees and TVL, so "which DEX, which quote, what score, what fees
 * and TVL" is answered in one glance. Scores are venue-relative; with several DEXes selected, BEST names the highest of
 * them per quote (a real pool and its own score, not a cross-DEX ranking). A venue
 * with nothing to score shows one state line (warming, insufficient universe, not monitored), not a row of dashes.
 */
export function LpMatrix({ venues, quotes, timeframe, transferFee, states = {}, now, best = null, minFees = 0, poolState }: LpMatrixProps) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const shownQuotes = QUOTE_KINDS.filter((q) => quotes.includes(q));
  const cols = shownQuotes.length;
  // One DEX switched on: its scores need no cross-DEX caveat.
  const multiDex = useDexes().length > 1;
  return (
    <div className={`lp-matrix cols-${cols}`} role="table" aria-label={multiDex ? `${tf} LP Score by DEX and quote` : `${tf} LP Score by quote`}>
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
      {best ? <BestRow best={best} quotes={shownQuotes} timeframe={timeframe} transferFee={transferFee} minFees={minFees} {...(poolState ? { poolState } : {})} /> : null}
      {venues.map((v) => {
        const cells = shownQuotes.map((q) => (q === 'SOL' ? v.sol : v.usdc));
        const state = states[v.family];
        const nothing = cells.every((c) => !c);
        // DEX-wide states first: its on-chain windows down / warming (then its traded-pool count is not a population and
        // is never shown as "insufficient"), never ranked, expired, or a genuinely small universe. Otherwise the asset's
        // own state (no eligible pool, not monitored, warming, …) — never a DEX-wide one.
        const why: VenueState | undefined =
          v.shortWindows === 'unavailable' && (!v.ready || v.universe < LP_MIN_UNIVERSE_POOLS)
            ? { kind: 'unavailable', text: `${tf} on-chain data unavailable · stream not connected`, short: 'data unavailable', tip: streamDownText(v.name, tf) }
            : !v.ready
              ? v.status === 'expired'
                ? { kind: 'expired', text: v.rankedAt && now !== undefined ? `scores expired · last ranked ${rankedAgo(v.rankedAt, now)} ago` : 'scores expired · no current ranking', short: 'scores expired' }
                : { kind: 'warming', text: `scores warming up · every ${v.name} pool is being refreshed`, short: 'warming up' }
              : v.universe < LP_MIN_UNIVERSE_POOLS
                ? v.shortWindows === 'warming'
                  ? { kind: 'warming', text: `${tf} windows warming · scores follow once observed and verified`, short: 'windows warming' }
                  : { kind: 'insufficient', text: `insufficient universe · ${v.universe} of ${LP_MIN_UNIVERSE_POOLS} pools traded`, short: `${v.universe} of ${LP_MIN_UNIVERSE_POOLS} pools traded`, tip: insufficientUniverseText(v.name, tf, v.universe) }
                : state;
        const ranked = v.rankedAt && now !== undefined ? `LP Score last ranked ${rankedAgo(v.rankedAt, now)} ago` : null;
        // The previous complete ranking is still shown while the next one is prepared: scores stay, one quiet word says so.
        // On bucketed timeframes the rows beside it still show that same previous bucket until the new one is complete.
        const refreshing = v.ready && v.status === 'refreshing';
        const bucketed = v.family === 'meteora' && BUCKETED_TFS.has(timeframe);
        return (
          <div key={v.family} className={`lpm-row dex-${v.family} ${nothing ? 'is-empty' : ''}`.trim()} role="row">
            <span
              className="lpm-venue"
              role="rowheader"
              title={`${tf} ${v.name} LP Scores: each ranked against other scoreable ${v.name} pools only${multiDex ? `; a ${v.name} score is not claimed to be equivalent to the same score on another DEX` : ''}.${ranked ? `\n\n${ranked}${refreshing ? (bucketed ? ' — the newest 5-minute bucket is still being fetched; these scores and the pool figures beside them both describe the previous bucket until every pool has it.' : ' — the pool figures have not been refreshed for over a minute; these scores were computed from the figures shown and are replaced with the next refresh.') : '.'}` : ''}`}
            >
              {v.name.toUpperCase()}
              {refreshing ? <span className="lpm-refresh">refreshing</span> : null}
            </span>
            {nothing && why ? (
              <span className={`lpm-state state-${why.kind}`} role="cell" title={why.tip ?? why.text} style={{ gridColumn: `span ${cols}` }}>
                <StateText state={why} />
              </span>
            ) : (
              cells.map((best, i) => <MatrixCell key={shownQuotes[i]} best={best} venue={v} quote={shownQuotes[i]!} timeframe={timeframe} transferFee={transferFee} ranked={ranked} minFees={minFees} state={best ? poolState?.(best.address) : undefined} />)
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * BEST (two or three DEXes selected): per quote, the asset's single pool with the highest venue LP Score among the
 * selected DEXes — that pool's own score (ranked within its DEX), so it always equals one of the venue cells below and
 * names a pool shown in the card's top rows. Not a separate cross-DEX ranking. One DEX selected: no BEST row.
 */
function BestRow({ best, quotes, timeframe, transferFee, minFees, poolState }: { best: LpBestView; quotes: readonly QuoteKind[]; timeframe: Timeframe; transferFee?: TransferFeeView | null; minFees: number; poolState?: LpMatrixProps['poolState'] }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const across = venuesText(best.scope);
  const parts = quotes.map((q) => (q === 'SOL' ? best.sol : best.usdc));
  const nothing = parts.every((p) => !p.best);
  // Nothing to compare yet: every selected DEX is unranked (warming / expired).
  const warming = nothing && parts.every((p) => p.unranked.length >= best.scope.length);
  return (
    <div className={`lpm-row is-best ${nothing ? 'is-empty' : ''}`.trim()} role="row">
      <span
        className="lpm-venue"
        role="rowheader"
        title={`${tf} BEST: per quote, the asset's pool with the highest venue LP Score among ${across}. The score is that pool's own score, ranked within its DEX only (the same as its DEX's cell below), and the pool is shown in the top rows — not a separate cross-DEX ranking.`}
      >
        BEST
      </span>
      {warming ? (
        <span className="lpm-state state-warming" role="cell" title={`No selected DEX has a ${tf} LP Score ranking yet`} style={{ gridColumn: `span ${quotes.length}` }}>
          scores warming up
        </span>
      ) : (
        parts.map((p, i) => <BestCell key={quotes[i]} part={p} quote={quotes[i]!} scope={best.scope} timeframe={timeframe} transferFee={transferFee} minFees={minFees} state={p.best ? poolState?.(p.best.address) : undefined} />)
      )}
    </div>
  );
}

function BestCell({ part, quote, scope, timeframe, transferFee, minFees, state }: { part: LpBestQuoteView; quote: QuoteKind; scope: readonly string[]; timeframe: Timeframe; transferFee?: TransferFeeView | null; minFees: number; state?: PoolRowState | undefined }) {
  const money = useMoney();
  const multiDex = useDexes().length > 1;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const floor = feeFloorText(minFees, tf);
  const across = venuesText(scope);
  const unranked = part.unranked.length > 0 ? `${venuesText(part.unranked)} ${part.unranked.length === 1 ? 'has' : 'have'} no ${tf} LP Score ranking right now, so ${part.unranked.length === 1 ? 'its' : 'their'} pools are not compared.` : null;
  const best = part.best;
  if (!best) {
    return (
      <span className="lpm-cell is-none" role="cell" title={[`No ${quote}-quoted pool of this asset on ${across} can be scored for ${tf} right now${minFees > 0 ? ` with at least $${minFees} of ${tf} LP fees` : ''}`, unranked].filter(Boolean).join('\n')}>
        <span className="lpm-score muted">—</span>
      </span>
    );
  }
  const title = [
    `BEST ${quote} · ${scoreText(best.lp)} — ${best.dexName}`,
    `Pool: ${best.pair ? `${best.pair} · ` : ''}${best.dexName}${best.info ? ` (${best.info})` : ''}`,
    `The highest venue LP Score among the ${quote} pools on ${across}: this pool's own ${best.dexName} score, ranked within ${best.dexName} only. Not a cross-DEX ranking.`,
    floor,
    unranked,
    ...metricLines(part, tf, across, money),
    '',
    lpTitle(best.lp, timeframe, transferFee, multiDex, money),
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
  if (state === 'withdrawn') return <WithdrawnCell />;
  return (
    <span className={`lpm-cell${state === 'stale' ? ' is-stale' : ''}`} role="cell" title={state === 'stale' ? `${STALE_TEXT}\n\n${title}` : title}>
      <span className={`lpm-score lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
      <span className="lpm-sub">
        <span className={`lpm-src dex-${best.family}`}>{best.dexName}</span>
        <span className="lpm-fees" title={`${tf} LP-attributable fees of that pool`}>
          {best.lp.estimated ? '≈' : ''}
          {money.compact(best.lp.lpFeesUsd)}
        </span>
      </span>
    </span>
  );
}

/** The highest single-pool LP fees, volume and Vol/TVL of the quote among the selected DEXes, each with its pool. */
function metricLines(part: LpBestQuoteView, tf: string, across: string, money: Money): string[] {
  const where = (m: PoolMetricView) => `${m.dexName}${m.pair ? ` · ${m.pair}` : ''}`;
  const out: string[] = [];
  if (part.lpFees || part.poolVolume || part.volTvl) out.push('', `Highest single pool across ${across}:`);
  if (part.lpFees) out.push(`${tf} LP fees ${money.compact(part.lpFees.value)} — ${where(part.lpFees)}`);
  if (part.poolVolume) out.push(`${tf} pool volume ${money.compact(part.poolVolume.value)} — ${where(part.poolVolume)}`);
  if (part.volTvl) out.push(`${tf} Vol/TVL ${formatTurnover(part.volTvl.value)} — ${where(part.volTvl)}`);
  return out;
}

function MatrixCell({ best, venue, quote, timeframe, transferFee, ranked, minFees, state }: { best: BestLpView | null; venue: LpVenueView; quote: QuoteKind; timeframe: Timeframe; transferFee?: TransferFeeView | null; ranked: string | null; minFees: number; state?: PoolRowState | undefined }) {
  const money = useMoney();
  const multiDex = useDexes().length > 1;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const floor = feeFloorText(minFees, tf);
  if (!best) {
    return (
      <span className="lpm-cell is-none" role="cell" title={`No ${quote}-quoted ${venue.name} pool of this asset can be scored for ${tf} right now${minFees > 0 ? ` with at least $${minFees} of ${tf} LP fees` : ''}`}>
        <span className="lpm-score muted">—</span>
      </span>
    );
  }
  if (state === 'withdrawn') return <WithdrawnCell />;
  const where = best.pair ? `${best.pair} · ${best.dexName}` : best.dexName;
  return (
    <span className={`lpm-cell${state === 'stale' ? ' is-stale' : ''}`} role="cell" title={`${state === 'stale' ? `${STALE_TEXT}\n\n` : ''}${where}${floor ? `\n${floor}` : ''}\n\n${lpTitle(best.lp, timeframe, transferFee, multiDex, money)}${ranked ? `\n\n${ranked}` : ''}`}>
      <span className={`lpm-score lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
      <span className="lpm-sub">
        <span className="lpm-fees" title={`${tf} LP-attributable fees of that pool`}>
          {best.lp.estimated ? '≈' : ''}
          {money.compact(best.lp.lpFeesUsd)}
        </span>
        <span className="lpm-tvl" title="Liquidity (TVL) of that pool: the figure the score was computed with — the same as its row">
          {money.compact(best.lp.liquidityUsd)}
        </span>
      </span>
    </span>
  );
}
