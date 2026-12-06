import type { MarketStatusResponse, MarketStatusView } from '../../shared/underlying';
import { hasTokenMarket, type Timeframe } from '../../shared/domain';
import { aggregateVolumeLabel, aggregateVolumeNote, volumeSource } from '../lib/token-source';
import { TIMEFRAME_SHORT } from './TimeframeSelect';
import { familiesText } from '../../shared/venues';
import { tokenVolumeText } from './DexVolume';
import { Icon, type IconName } from './Icon';
import { useDexes, useTokenMarket } from '../lib/dexes';
import { useMoney } from '../lib/money';
import { localClock } from '../lib/time';
import { tokenVolumeUnavailable } from '../lib/timeframes';

export interface SummaryStats {
  total: number;
  totalVolume: number | null;
  /** Assets the total sums (a current snapshot with a figure for the window); absent from older responses. */
  volumeCount?: number;
  liveCount: number;
}

/** What the volume total covers: only current figures; unavailable ones are left out, never counted as $0. */
function volumeTileText(label: string, stats: SummaryStats | null, about: string, pools = ''): string {
  if (!stats) return pools || about;
  const counted = stats.volumeCount ?? stats.liveCount;
  const withheld = stats.volumeCount !== undefined ? stats.liveCount - stats.volumeCount : 0;
  const notLive = stats.total - stats.liveCount;
  return [
    // A timeframe only covered pools have (CoinGecko at 15M / 30M): the sum is of covered-pool volume, and says what that is.
    pools ? `Sum of the covered-pool volume shown on each card for the selected timeframe, over ${counted} assets with a current figure. ${pools}` : `Sum of the current ${label} token-level volume for the selected timeframe over ${counted} assets with a current figure.`,
    withheld > 0 ? `${withheld} live ${withheld === 1 ? 'asset has' : 'assets have'} no figure for this window (withheld or unavailable): left out, not counted as $0.` : null,
    notLive > 0 ? `${notLive} ${notLive === 1 ? 'asset has' : 'assets have'} no current token snapshot and ${notLive === 1 ? 'is' : 'are'} not included.` : null,
    about,
  ]
    .filter(Boolean)
    .join(' ');
}

function Card({ icon, label, value, sub, title, tone, valueClass }: { icon: IconName; label: string; value: string; sub?: React.ReactNode; title: string; tone?: 'violet' | 'cyan'; valueClass?: string }) {
  return (
    <div className={`summary-card${tone ? ` tone-${tone}` : ''}`} title={title}>
      <span className="summary-icon" aria-hidden="true">
        <Icon name={icon} size={18} />
      </span>
      <span className="summary-text">
        <span className="summary-label">{label}</span>
        <span className={`summary-value${valueClass ? ` ${valueClass}` : ''}`}>{value}</span>
        {sub ? <span className="summary-sub">{sub}</span> : null}
      </span>
    </div>
  );
}

function nyse(markets: MarketStatusResponse | null): MarketStatusView | null {
  return markets?.markets.find((m) => m.id === 'XNYS') ?? null;
}

/**
 * The four tiles above the scanner. Every figure is one the list response already carries for the current selection:
 * the asset count, the live token volume, the assets with a live snapshot — and the US market session (NYSE / NASDAQ,
 * the one the underlying prices follow) from the market status the strip below already polls. Nothing here is
 * estimated or invented.
 */
export function SummaryCards({
  stats,
  timeframe,
  narrowed,
  includeAll,
  minFees,
  markets,
  now,
}: {
  stats: SummaryStats | null;
  timeframe: Timeframe;
  /** selectionLabel(dexes, quotes): null when every DEX and quote is selected. */
  narrowed: string | null;
  includeAll: boolean;
  minFees: number;
  markets: MarketStatusResponse | null;
  now: number;
}) {
  const money = useMoney();
  const families = useDexes();
  const tm = useTokenMarket();
  const tf = TIMEFRAME_SHORT[timeframe];
  const tokenWindow = hasTokenMarket(timeframe, tm.provider);
  // The volume's own source at this timeframe: the provider's token-wide figure; under CoinGecko, Jupiter's — or, at
  // 15M / 30M, the sum over CoinGecko-covered pools, which the tile names and its tooltip explains.
  const vol = volumeSource(tm, timeframe);
  const poolsAbout = aggregateVolumeNote(timeframe, tm);
  const venues = families.length > 1 ? `a tracked DEX (${familiesText(families, 'or')})` : familiesText(families);
  const scope = narrowed
    ? `Assets with at least one eligible pool matching the selection (${narrowed})${includeAll ? ', plus assets without a matching pool' : ''}`
    : `Assets with at least one eligible pool on ${venues} quoted in SOL or USDC${includeAll ? ', plus assets without one' : ''}`;
  const fees = minFees > 0 ? `, with at least $${minFees} of ${tf} LP fees` : '';
  const ny = nyse(markets);
  const nyClass = ny ? (ny.phase === 'open' ? 'is-open' : ny.phase === 'closed' || ny.phase === 'unknown' ? 'is-closed' : 'is-extended') : 'is-closed';
  const nySource = ny ? (ny.source === 'alpaca' ? 'Alpaca trading calendar' : ny.source === 'calendar' ? 'Solume exchange calendar' : 'calendar unavailable') : null;
  return (
    <div className="summary" aria-label="Market summary">
      <Card icon="layers" label="Assets" value={stats ? String(stats.total) : '—'} sub={stats ? (narrowed ?? 'all tracked pools') : 'loading'} title={`${scope}${fees}.`} tone="cyan" />
      <Card
        icon="chart"
        label={aggregateVolumeLabel(timeframe, tm)}
        value={stats && tokenWindow ? money.compact(stats.totalVolume) : '—'}
        sub={stats && tokenWindow ? `${vol.label} · ${stats.volumeCount ?? stats.liveCount} assets` : tokenWindow ? 'loading' : 'not available at this window'}
        title={tokenWindow ? [volumeTileText(vol.label, stats, poolsAbout ? '' : tokenVolumeText(families, vol.label), poolsAbout), money.note].filter(Boolean).join(' ') : tokenVolumeUnavailable(timeframe, tm)}
      />
      <Card
        icon="pulse"
        label="Live now"
        value={stats ? String(stats.liveCount) : '—'}
        sub={stats ? `of ${stats.total} assets refreshed` : 'loading'}
        title="Assets whose token-market snapshot is within its scheduled refresh (about every 55 seconds for listed assets); the rest are served stale with their fetch time."
        tone="violet"
      />
      <Card
        icon="clock"
        label="US markets"
        value={ny ? ny.phaseLabel : '—'}
        valueClass={ny ? (ny.phase === 'open' ? 'is-up' : ny.phase === 'closed' ? 'is-muted' : undefined) : 'is-muted'}
        sub={
          ny ? (
            <>
              <span className={`mkt-dot ${nyClass}`} aria-hidden="true" />
              NYSE / NASDAQ · {localClock(now, ny.timeZone)} ET
              {ny.note ? ` · ${ny.note}` : ''}
            </>
          ) : (
            'market status loading'
          )
        }
        title={ny ? `US stock market session — NYSE / NASDAQ (${ny.timeZone}): ${ny.phaseLabel}${ny.note ? ` · ${ny.note}` : ''} · ${nySource}. The session the underlying stock prices follow (pre-market, open, after-hours or closed); the market strip below lists every tracked exchange with its local time.` : 'Market status not loaded yet.'}
      />
    </div>
  );
}
