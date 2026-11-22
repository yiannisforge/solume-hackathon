import { BUCKET_WINDOWS, TIMEFRAME_LABEL_SHORT, TIMEFRAME_MS, isBucketWindow, type Timeframe } from '../../shared/domain';
import type { TokenMarketView } from './dexes';

/** "5 minutes" / "15 minutes" / "30 minutes": the span of n complete 5-minute buckets. */
export const bucketMinutes = (buckets: number) => `${buckets * 5} minutes`;

/** "5M, 1H, 6H and 24H" */
const listText = (tfs: readonly Timeframe[]) => {
  const l = tfs.map((t) => TIMEFRAME_LABEL_SHORT[t]);
  return l.length <= 1 ? (l[0] ?? '') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`;
};

/**
 * Why token VOLUME shows — at a timeframe the token-market provider has no window for (Jupiter: 15M / 30M): no permitted
 * source measures it, and adding up the provider's overlapping 5M windows or substituting pool volume would not.
 */
export function tokenVolumeUnavailable(tf: Timeframe, tm: TokenMarketView): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  return `Not available at ${label}: ${tm.label}, Solume's token-market source, reports token volume for ${listText(tm.timeframes)} only. Solume does not estimate a ${label} figure from overlapping ${tm.label} windows or from Meteora pool volume, because neither measures the token's ${label} volume accurately. Each pool's own ${label} volume is shown in the pool rows.`;
}

/** Why a token PRICE CHANGE shows — (a timeframe with neither a provider window nor a computed change). */
export function tokenChangeUnavailable(tf: Timeframe, tm: TokenMarketView): string {
  return `Not available at ${TIMEFRAME_LABEL_SHORT[tf]}: ${tm.label} reports no ${TIMEFRAME_LABEL_SHORT[tf]} price change and nothing is estimated from another window.`;
}

/**
 * A price change Solume computed from its own samples of the provider's price (Jupiter 15M / 30M): which two observed
 * prices it compares, with their times — a change between two samples, never interpolated, never a provider window.
 */
export function sampledChangeText(tf: Timeframe, tm: TokenMarketView, w: { start: number; end: number }): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  return `${label} price change: ${tm.label}'s price at ${utcMs(w.end)} UTC against its price at ${utcMs(w.start)} UTC, ${gapText(w.end - w.start)} earlier. ${tm.label} reports no ${label} window, so Solume computes this change from its own samples of ${tm.label}'s price, taken about once a minute. It compares two observed prices and is never interpolated.`;
}

/** No sampled change yet: the reference sample (about one window ago) is missing — cold start, or a gap in the samples. */
export function sampledChangePending(tf: Timeframe, tm: TokenMarketView): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  return `${label} price change not available yet: Solume computes it from its own samples of ${tm.label}'s price and needs one from ${Math.round(TIMEFRAME_MS[tf] / 60_000)} minutes ago, within 90 seconds. It appears once that much price history has been observed, and is never interpolated across a gap.`;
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
