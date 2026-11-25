import type { BestLpView, LpVenueView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { QUOTE_KINDS, type QuoteKind } from '../../shared/venues';
import { LP_MIN_UNIVERSE_POOLS } from '../../shared/lp-score';
import { useDexes } from '../lib/dexes';
import { useMoney } from '../lib/money';
import { lpTier, lpTitle, scoreText } from './LpScore';

/**
 * Per-venue scores: one line per DEX with the asset's best scoreable SOL and USDC pool on that DEX, each a
 * percentile within its own venue's pools, so the block never names a cross-DEX winner and never substitutes a
 * quote. With several DEXes selected this IS the card's score block (`primary`): no single headline tile, because
 * a Meteora 82 and a Raydium 67 are not claimed to be comparable. Only the selected quotes are shown.
 */
export function LpVenues({ venues, timeframe, transferFee, quotes = QUOTE_KINDS, primary = false }: { venues: LpVenueView[]; timeframe: Timeframe; transferFee?: TransferFeeView | null; quotes?: readonly QuoteKind[]; primary?: boolean }) {
  if (venues.length === 0) return null;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const shownQuotes = QUOTE_KINDS.filter((q) => quotes.includes(q));
  return (
    <div className={`lp-venues ${primary ? 'is-primary' : ''}`.trim()} role="table" aria-label={`${tf} LP Score by DEX`}>
      {primary ? (
        <div className="lp-venues-head" role="row">
          <span className="lp-venue-name" role="columnheader">
            {tf} LP Score
          </span>
          {shownQuotes.map((q) => (
            <span key={q} className="lp-venue-k" role="columnheader">
              {q}
            </span>
          ))}
        </div>
      ) : null}
      {venues.map((v) => (
        <div
          key={v.family}
          className={`lp-venue dex-${v.family}`}
          role="row"
          title={`${tf} ${v.name} LP Scores: the asset's best scoreable SOL-quoted and USDC-quoted ${v.name} pool, each ranked against other scoreable ${v.name} pools only. A ${v.name} score is not claimed to be equivalent to the same score on another DEX.`}
        >
          <span className="lp-venue-name" role="cell">
            {v.name.toUpperCase()}
          </span>
          {shownQuotes.map((q, i) => (
            <span key={q} className="lp-venue-q" role="cell">
              {i > 0 && !primary ? (
                <span className="lp-venue-sep" aria-hidden="true">
                  ·
                </span>
              ) : null}
              {!primary ? <span className="lp-venue-k">{q}</span> : null}
              <VenueScore best={q === 'SOL' ? v.sol : v.usdc} venue={v} quote={q} timeframe={timeframe} transferFee={transferFee} />
            </span>
          ))}
        </div>
      ))}
    </div>
  );
}

/** Mirrors the server's wording: no published score for a DEX / timeframe whose percentile population is too small. */
export function insufficientUniverseText(venueName: string, tf: string, universe: number): string {
  return `Insufficient active pool universe: only ${universe} ${venueName} ${universe === 1 ? 'pool' : 'pools'} traded in the last ${tf} (${LP_MIN_UNIVERSE_POOLS} needed), so no ${venueName} ${tf} LP Score is published`;
}

function VenueScore({ best, venue, quote, timeframe, transferFee }: { best: BestLpView | null; venue: LpVenueView; quote: QuoteKind; timeframe: Timeframe; transferFee?: TransferFeeView | null }) {
  const money = useMoney();
  const multiDex = useDexes().length > 1;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  if (!best) {
    const why = !venue.ready
      ? `${venue.name} LP Scores are warming up: every eligible ${venue.name} pool is being refreshed so scores rank against all of them`
      : venue.universe < LP_MIN_UNIVERSE_POOLS
        ? insufficientUniverseText(venue.name, tf, venue.universe)
        : `No ${quote}-quoted ${venue.name} pool of this asset can be scored for ${tf} right now`;
    return (
      <span className="muted lp-venue-none" title={why}>
        —
      </span>
    );
  }
  const where = best.pair ? `${best.pair} · ${best.dexName}` : best.dexName;
  return (
    <span className={`lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`} title={`${where}\n\n${lpTitle(best.lp, timeframe, transferFee, multiDex, money)}`}>
      {scoreText(best.lp)}
    </span>
  );
}
