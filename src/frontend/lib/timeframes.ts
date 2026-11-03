import { BUCKET_WINDOWS, TIMEFRAME_LABEL_SHORT, isBucketWindow, type Timeframe } from '../../shared/domain';

/** "5 minutes" / "15 minutes" / "30 minutes": the span of n complete 5-minute buckets. */
export const bucketMinutes = (buckets: number) => `${buckets * 5} minutes`;

/**
 * Why token volume and token price change show — at a timeframe the token-market source has no window for (15M /
 * 30M): nothing is estimated, interpolated or taken from another window.
 */
export function tokenWindowUnavailable(tf: Timeframe): string {
  return `Not available at ${TIMEFRAME_LABEL_SHORT[tf]}: Solume's token-market source (Jupiter) reports 5M, 1H, 6H and 24H only, so there is no ${TIMEFRAME_LABEL_SHORT[tf]} token volume or price change. Nothing is estimated from another window.`;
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
