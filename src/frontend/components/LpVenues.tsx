import type { BestLpView, LpVenueView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { lpTier, lpTitle, scoreText } from './LpScore';

/**
 * Compact per-venue scores under the headline tiles: one line per DEX with the asset's best
 * scoreable SOL and USDC pool on that DEX. Every score is a percentile within its own venue's
 * pools, so the block never names a cross-DEX winner and never substitutes a quote.
 */
export function LpVenues({ venues, timeframe, transferFee }: { venues: LpVenueView[]; timeframe: Timeframe; transferFee?: TransferFeeView | null }) {
  if (venues.length === 0) return null;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  return (
    <div className="lp-venues" role="table" aria-label={`${tf} LP Score by DEX`}>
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
          <span className="lp-venue-q" role="cell">
            <span className="lp-venue-k">SOL</span>
            <VenueScore best={v.sol} venue={v} quote="SOL" timeframe={timeframe} transferFee={transferFee} />
          </span>
          <span className="lp-venue-sep" aria-hidden="true">
            ·
          </span>
          <span className="lp-venue-q" role="cell">
            <span className="lp-venue-k">USDC</span>
            <VenueScore best={v.usdc} venue={v} quote="USDC" timeframe={timeframe} transferFee={transferFee} />
          </span>
        </div>
      ))}
    </div>
  );
}

function VenueScore({ best, venue, quote, timeframe, transferFee }: { best: BestLpView | null; venue: LpVenueView; quote: 'SOL' | 'USDC'; timeframe: Timeframe; transferFee?: TransferFeeView | null }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  if (!best) {
    const why = !venue.ready
      ? `${venue.name} LP Scores are warming up: every eligible ${venue.name} pool is being refreshed so scores rank against all of them`
      : `No ${quote}-quoted ${venue.name} pool of this asset can be scored for ${tf} right now`;
    return (
      <span className="muted lp-venue-none" title={why}>
        —
      </span>
    );
  }
  const where = best.pair ? `${best.pair} · ${best.dexName}` : best.dexName;
  return (
    <span className={`lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`} title={`${where}\n\n${lpTitle(best.lp, timeframe, transferFee)}`}>
      {scoreText(best.lp)}
    </span>
  );
}
