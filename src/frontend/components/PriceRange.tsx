import type { OnchainRangeView, UnderlyingRangeView, RangeReason } from '../../shared/ranges';
import { sessionRangeDetail } from '../../shared/ranges';
import type { UnderlyingView } from '../../shared/underlying';
import { UNAVAILABLE_TEXT } from '../../shared/underlying';
import type { Timeframe } from '../../shared/domain';
import { TIMEFRAME_LABEL_SHORT } from '../../shared/domain';
import { USD_MONEY, useMoney, type Money } from '../lib/money';
import { compactAge } from '../lib/time';

const utc = (t: number) => new Date(t).toISOString().slice(11, 16);
const utcRange = (w: { start: number; end: number }) => `${utc(w.start)}–${utc(w.end)} UTC`;
const pct = (v: number) => `${Math.round(v * 100)}%`;

/** Short wording for a withheld or partial figure (the tooltip carries the full explanation). */
const REASON_SHORT: Record<RangeReason, string> = {
  too_few_samples: 'Too few samples',
  sparse_samples: 'Samples too sparse',
  coarse_samples: 'Coarse samples',
  sample_gap: 'Sample gap',
  closed: 'Closed',
  no_bars: 'No trades',
  not_covered: 'Loading bars',
  not_tracked: 'Not tracked',
  not_configured: 'No market data source',
  no_calendar: 'Calendar pending',
  not_listed: 'Not an active US listing',
  symbol_unverified: 'Symbol unverified',
};

const REASON_TEXT: Record<RangeReason, (tf: string) => string> = {
  too_few_samples: (tf) => `Fewer than two price samples fall in the last ${tf}, so no high / low is shown.`,
  sparse_samples: (tf) => `The price samples cover too little of the last ${tf} to stand for it, so no high / low is shown.`,
  coarse_samples: () => 'Part of this window is covered only by the coarse stored series (one sample per 15 minutes beyond 6 hours), so an extreme in that part may be missed.',
  sample_gap: () => 'A gap in the price samples (a late or failing refresh) leaves part of this window unobserved.',
  closed: (tf) => `No US trading session falls inside the last ${tf}: the market was closed throughout, so there is no market high or low to show.`,
  no_bars: (tf) => `The last ${tf} holds trading time, but no 1-minute bar was recorded on the covered feeds (no trade printed), so no high / low is shown.`,
  not_covered: () => 'The 1-minute bars for this window are not fully loaded yet (a cold start, or the bar refresh is failing).',
  not_tracked: () => 'This symbol is not registered with Solume’s market-data service (the asset has no live Meteora pool), so no 1-minute bars are kept for it.',
  not_configured: () => UNAVAILABLE_TEXT.not_configured,
  no_calendar: () => 'The US trading calendar is not known yet, so the window’s sessions cannot be identified.',
  not_listed: () => UNAVAILABLE_TEXT.not_listed,
  symbol_unverified: () => UNAVAILABLE_TEXT.symbol_unverified,
};

const FEED_TEXT: Record<'iex' | 'sip', string> = { sip: 'the consolidated tape (SIP, 15 min delayed)', iex: 'IEX (one exchange, real time)' };

/** The on-chain tooltip: source, sampling, window, coverage, freshness and the two extremes with their times. */
export function onchainRangeText(r: OnchainRangeView, tf: string, providerLabel: string, now: number, money: Money = USD_MONEY): string {
  const lines = [
    `On-chain high / low over the last ${tf} (${utcRange(r.window)}): the highest and lowest ${providerLabel} token prices Solume sampled, about every ${r.intervalSec} s (${r.observations} samples).`,
    'Sampled, not trade-by-trade candles: an extreme between two samples is not captured.',
    `Coverage: ${r.status === 'complete' ? 'complete' : r.status === 'partial' ? 'partial' : 'unavailable'} (${pct(r.coverage)} of the window).${r.reason ? ` ${REASON_TEXT[r.reason](tf)}` : ''}`,
    r.asOf !== null ? `Newest sample ${compactAge(r.asOf, now)} ago${r.stale ? ' (stale: the refresh is late or failing)' : ''}.` : null,
    r.high !== null && r.low !== null ? `High ${money.price(r.high)} at ${utc(r.highAt!)} UTC · low ${money.price(r.low)} at ${utc(r.lowAt!)} UTC.` : null,
    money.note,
  ];
  return lines.filter(Boolean).join('\n');
}

/** The market tooltip: feeds, sessions inside the window, coverage, freshness and the extremes. */
export function underlyingRangeText(r: UnderlyingRangeView, tf: string, market: string, now: number, money: Money = USD_MONEY): string {
  const feeds = r.feeds.length > 0 ? r.feeds.map((f) => FEED_TEXT[f]).join(' and ') : 'the covered feeds';
  const lines = [
    `${market} high / low over the last ${tf} (${utcRange(r.window)}): the highest and lowest 1-minute bars from ${feeds}, over the US sessions inside the window only (${r.observations} bars).`,
    r.sessions.length > 0 ? `Sessions in the window: ${sessionRangeDetail(r.sessions)} (${r.tradingMinutes} min of trading).` : null,
    `Coverage: ${r.status === 'complete' ? 'complete' : r.status === 'partial' ? 'partial' : 'unavailable'}${r.tradingMinutes > 0 ? ` (${pct(r.coverage)} of the trading time)` : ''}.${r.reason ? ` ${REASON_TEXT[r.reason](tf)}` : ''}`,
    r.asOf !== null ? `Bars known up to ${utc(r.asOf)} UTC (${compactAge(r.asOf, now)} ago)${r.stale ? ' — stale: the bar refresh is late or failing' : ''}.` : null,
    r.high !== null && r.low !== null ? `High ${money.price(r.high)} (bar ${utc(r.highAt!)} UTC) · low ${money.price(r.low)} (bar ${utc(r.lowAt!)} UTC).` : null,
    money.note,
  ];
  return lines.filter(Boolean).join('\n');
}

/** "H $208.90 L $207.10" (≈ and the coverage when partial; the stale mark), or "—" with the short reason. */
function Pair({ r, title }: { r: OnchainRangeView | UnderlyingRangeView; title: string }) {
  const money = useMoney();
  if (r.status === 'unavailable' || r.high === null || r.low === null) {
    return (
      <dd className="num hl-pair na" title={title}>
        —{r.reason ? <span className="range-tag">{REASON_SHORT[r.reason]}</span> : null}
      </dd>
    );
  }
  return (
    <dd className={`num hl-pair${r.stale ? ' is-stale' : ''}`} title={title}>
      {r.status === 'partial' ? <span className="range-approx">≈</span> : null}
      <span className="hl-k hl-high">H</span>
      <span className="hl-v">{money.price(r.high)}</span>
      <span className="hl-k hl-low">L</span>
      <span className="hl-v">{money.price(r.low)}</span>
      {r.status === 'partial' ? <span className="range-tag">partial {pct(r.coverage)}</span> : null}
    </dd>
  );
}

/**
 * The on-chain timeframe high / low as one compact line under the token figures (sampled token price; the SAMPLED
 * mark says so). "—" with a short reason when nothing defensible can be shown; the tooltips carry the explanation.
 */
export function OnchainRangeLine({ range, timeframe, providerLabel, now }: { range: OnchainRangeView | null | undefined; timeframe: Timeframe; providerLabel: string; now: number }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const on = range ?? null;
  const money = useMoney();
  const title = on ? onchainRangeText(on, tf, providerLabel, now, money) : `On-chain high / low over the last ${tf}: not available in this response`;
  return (
    <div className="hl hl-onchain">
      <dt title={title}>
        {tf} on-chain
        <span className="range-mark" title={`Sampled: the highest and lowest ${providerLabel} token prices Solume sampled, about every ${on?.intervalSec ?? 60} s — not trade-by-trade candles, so an extreme between two samples is not captured.`}>
          SAMPLED
        </span>
      </dt>
      {on ? (
        <Pair r={on} title={title} />
      ) : (
        <dd className="num hl-pair na" title="Not available in this response">
          —
        </dd>
      )}
    </div>
  );
}

/** The underlying market's timeframe high / low (1-minute bars over the window's US sessions) under the reference figures. */
export function MarketRangeLine({ range, timeframe, underlying, now }: { range: UnderlyingRangeView | null | undefined; timeframe: Timeframe; underlying: UnderlyingView; now: number }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const market = underlying.marketLabel ?? (underlying.symbol ? 'Market' : 'Underlying');
  const under = range ?? null;
  const noUnderlying = underlying.unavailable && !under ? UNAVAILABLE_TEXT[underlying.unavailable] : null;
  const money = useMoney();
  const title = under ? underlyingRangeText(under, tf, market, now, money) : (noUnderlying ?? `${market} high / low over the last ${tf}`);
  return (
    <div className="hl hl-market">
      <dt title={title}>
        {tf} {market}
        {under?.sessionLabel ? <span className="range-session">{under.sessionLabel}</span> : null}
      </dt>
      {under ? (
        <Pair r={under} title={title} />
      ) : (
        <dd className="num hl-pair na" title={noUnderlying ?? 'No listed underlying is priced for this asset'}>
          —
        </dd>
      )}
    </div>
  );
}
