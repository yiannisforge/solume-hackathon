import { BUCKET_WINDOWS, TIMEFRAME_LABEL_SHORT, isBucketWindow, type Timeframe } from '../../shared/domain';
import type { TokenMarketView } from './dexes';

/** "5 minutes" / "15 minutes" / "30 minutes": the span of n complete 5-minute buckets. */
export const bucketMinutes = (buckets: number) => `${buckets * 5} minutes`;

/** "5M, 1H, 6H and 24H" */
const listText = (tfs: readonly Timeframe[]) => {
  const l = tfs.map((t) => TIMEFRAME_LABEL_SHORT[t]);
  return l.length <= 1 ? (l[0] ?? '') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`;
};

/**
 * Why token volume and token price change show — at a timeframe the token-market provider has no window for (Jupiter:
 * 15M / 30M): nothing is estimated, interpolated or taken from another window or provider.
 */
export function tokenWindowUnavailable(tf: Timeframe, tm: TokenMarketView): string {
  return `Not available at ${TIMEFRAME_LABEL_SHORT[tf]}: Solume's token-market source (${tm.label}) reports ${listText(tm.timeframes)} only, so there is no ${TIMEFRAME_LABEL_SHORT[tf]} token volume or price change. Nothing is estimated from another window.`;
}

/** How a token figure for the timeframe is built by the provider (the change / volume tooltips). */
export function tokenWindowText(tf: Timeframe, tm: TokenMarketView, window?: { start: number; end: number; buckets: number } | null): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  if (window) return `the last ${window.buckets} complete 5-minute ${tm.label} candles (${utc(window.start)}–${utc(window.end)} UTC), not a rolling ${window.buckets * 5} minutes ending now`;
  return `the last ${label} (${tm.label}'s rolling window)`;
}

const utc = (s: number) => new Date(s * 1000).toISOString().slice(11, 16);
const utcMs = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** "2m 20s" / "45s" / "3h" for the gap between two instants (never negative). */
function gapText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

/**
 * The token-volume explanation (tooltip): which window the figure covers, when the provider computed it (its own
 * update time) and when Solume fetched it — kept apart — and why a pool's figure below can exceed it. Nothing is
 * reconciled, capped or estimated.
 */
export function tokenVolumeTip(tf: Timeframe, tm: TokenMarketView, a: { headlineAt: number | null; headlineSourceAt?: number | null; headlineWindow?: { start: number; end: number; buckets: number } | null }, poolsNote = true): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const parts = [`${label} token volume: ${tm.label}'s figure for ${tokenWindowText(tf, tm, a.headlineWindow)}.`];
  if (a.headlineSourceAt) {
    parts.push(`${tm.label} last updated this token at ${utcMs(a.headlineSourceAt)} UTC, so its rolling ${label} window ends there`);
    if (a.headlineAt) parts.push(`— Solume fetched it ${gapText(a.headlineAt - a.headlineSourceAt)} later, at ${utcMs(a.headlineAt)} UTC.`);
    else parts.push('.');
  } else if (a.headlineAt) parts.push(`Solume fetched it at ${utcMs(a.headlineAt)} UTC.`);
  if (poolsNote) {
    const poolWindow = isBucketWindow(tf)
      ? `at ${label} ${bucketsText(BUCKET_WINDOWS[tf])}, which ended before the fetch`
      : tf === '6h'
        ? 'at 6H the 72 complete 5-minute buckets plus the in-progress one, to the fetch'
        : `at ${label} the DEX's own rolling figure at the pool's last refresh`;
    parts.push(`Pool volume (below) is measured by the DEX over its own interval — ${poolWindow} — so the two figures cover different windows and sources, and a single pool can show more than the token figure over a short window. Neither is adjusted to the other.`);
  }
  return parts.join(' ');
}

/** "Stale: last successful GMGN refresh 14:02:10 UTC (3 min ago) …" for a token snapshot whose refresh is late. */
export function staleTokenText(tm: TokenMarketView, at: number, now: number): string {
  const mins = Math.max(1, Math.round((now - at) / 60_000));
  return `Stale: the last successful ${tm.label} refresh was at ${new Date(at).toISOString().slice(11, 19)} UTC (${mins} min ago). These are the latest valid figures, shown while the scheduled refresh is late or failing; nothing is substituted from another source.`;
}

/** "the last complete 5-minute interval" / "the last 3 complete 5-minute intervals" (Meteora history buckets). */
export function bucketsText(buckets: number): string {
  return buckets === 1 ? 'the last complete 5-minute interval' : `the last ${buckets} complete 5-minute intervals`;
}

/** The Meteora construction of a bucket-built timeframe (5M / 15M / 30M), for column tooltips. */
export function bucketWindowText(tf: Timeframe): string | null {
  if (!isBucketWindow(tf)) return null;
  const n = BUCKET_WINDOWS[tf];
  return `${bucketsText(n)} (whole 5-minute buckets; the interval ended 0–5 min before the fetch — not a rolling ${n * 5} minutes ending now)`;
}
