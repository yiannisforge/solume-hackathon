import { BUCKET_WINDOWS, TIMEFRAME_LABEL_SHORT, TIMEFRAME_MS, isBucketWindow, type Timeframe } from '../../shared/domain';
import type { TokenMarketView } from './dexes';
import { coverageSentence, coveredPoolsPhrase, noWindowText, volumeSource, type TokenSourceView, type VolumeSourceView } from './token-source';

/**
 * What the texts below are written for: the provider's own view (every asset has the same source), or ONE asset's
 * price source under a provider with a second one (lib/token-source.ts). The extra fields are absent in the first
 * case, and every sentence then reads exactly as it did before a second source existed.
 */
export type TokenTextView = TokenMarketView & Partial<Pick<TokenSourceView, 'served' | 'sources' | 'primaryLabel' | 'reason' | 'sampledChanges'>>;

/** The asset's price history can hold samples from more than one source (CoinGecko with its Jupiter fallback). */
const twoSources = (tm: TokenTextView): boolean => (tm.sources?.length ?? 1) > 1;

/** "15 minutes" / "1 hour" / "6 hours": how far back the reference sample of a sampled change lies. */
function agoText(tf: Timeframe): string {
  const mins = Math.round(TIMEFRAME_MS[tf] / 60_000);
  if (mins < 60) return `${mins} minutes`;
  const hours = mins / 60;
  return hours === 1 ? '1 hour' : `${hours} hours`;
}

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
export function tokenVolumeUnavailable(tf: Timeframe, tm: TokenTextView): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  // One asset served by the fallback under another provider: the reason is about this asset, not about Solume's source.
  if (tm.served === 'fallback') return noWindowText(tf, tm);
  return `Not available at ${label}: ${tm.label}, Solume's token-market source, reports token volume for ${listText(tm.timeframes)} only. Solume does not estimate a ${label} figure from overlapping ${tm.label} windows or from Meteora pool volume, because neither measures the token's ${label} volume accurately. Each pool's own ${label} volume is shown in the pool rows.`;
}

/** Why a token PRICE CHANGE shows — (a timeframe with neither a provider window nor a computed change). */
export function tokenChangeUnavailable(tf: Timeframe, tm: TokenTextView): string {
  return `Not available at ${TIMEFRAME_LABEL_SHORT[tf]}: ${tm.label} reports no ${TIMEFRAME_LABEL_SHORT[tf]} price change and nothing is estimated from another window.`;
}

/**
 * A price change Solume computed from its own samples of the provider's price (Jupiter 15M / 30M): which two observed
 * prices it compares, with their times — a change between two samples, never interpolated, never a provider window.
 */
export function sampledChangeText(tf: Timeframe, tm: TokenTextView, w: { start: number; end: number }): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  if (twoSources(tm)) {
    // The earlier sample may predate a change of source, so neither price is attributed to one source by name.
    return `${label} price change: the token price Solume held at ${utcMs(w.end)} UTC against the one it held at ${utcMs(w.start)} UTC, ${gapText(w.end - w.start)} earlier. ${sampledWhy(tf, tm)}, so Solume computes this change from its own samples of the token price, taken about once a minute. It compares two observed prices and is never interpolated. Each sample is the price from the source serving the asset when it was taken (${tm.sources!.join(' or ')}; ${tm.label} now).`;
  }
  return `${label} price change: ${tm.label}'s price at ${utcMs(w.end)} UTC against its price at ${utcMs(w.start)} UTC, ${gapText(w.end - w.start)} earlier. ${tm.label} reports no ${label} window, so Solume computes this change from its own samples of ${tm.label}'s price, taken about once a minute. It compares two observed prices and is never interpolated.`;
}

/** No sampled change yet: the reference sample (about one window ago) is missing — cold start, or a gap in the samples. */
export function sampledChangePending(tf: Timeframe, tm: TokenTextView): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  if (twoSources(tm)) {
    return `${label} price change not available yet: ${sampledWhy(tf, tm)}, so Solume computes it from its own samples of the token price (from ${tm.label} now) and needs one from ${agoText(tf)} ago, within 90 seconds. It appears once that much price history has been observed, and is never interpolated across a gap.`;
  }
  return `${label} price change not available yet: Solume computes it from its own samples of ${tm.label}'s price and needs one from ${agoText(tf)} ago, within 90 seconds. It appears once that much price history has been observed, and is never interpolated across a gap.`;
}

/** Why this asset's change at the timeframe is Solume's own: its source reports none for the window. */
function sampledWhy(tf: Timeframe, tm: TokenTextView): string {
  return tm.served === 'primary' ? `${tm.label}'s own token-level price change covers 24H only` : `${tm.label} reports no ${TIMEFRAME_LABEL_SHORT[tf]} window`;
}

/** How a token figure for the timeframe is built by the provider (the change / volume tooltips). */
export function tokenWindowText(tf: Timeframe, tm: { label: string }, window?: { start: number; end: number; buckets: number } | null): string {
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
 * The volume explanation (tooltip): which source and window the figure covers, when that source computed it (its own
 * update time) and when Solume fetched it — kept apart — and why a pool's figure below can exceed it. Nothing is
 * reconciled, capped or estimated. `tm`: the provider's view (the figure's source and times are then the asset's
 * headline's), or the asset's own volume source at this timeframe (lib/token-source.ts).
 */
export function tokenVolumeTip(
  tf: Timeframe,
  tm: TokenTextView | VolumeSourceView,
  a: { headlineAt: number | null; headlineSourceAt?: number | null; headlineWindow?: { start: number; end: number; buckets: number } | null },
  poolsNote = true,
): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const vol = 'kind' in tm ? tm : volumeSource(tm, tf, a);
  if (vol.kind === 'pools') return coveredVolumeTip(tf, vol, a, poolsNote);
  const parts = [`${label} token volume: ${vol.label}'s figure for ${tokenWindowText(tf, vol, a.headlineWindow)}.`];
  if (vol.sourceAt) {
    parts.push(`${vol.label} last updated this token at ${utcMs(vol.sourceAt)} UTC, so its rolling ${label} window ends there`);
    if (vol.at) parts.push(`— Solume fetched it ${gapText(vol.at - vol.sourceAt)} later, at ${utcMs(vol.at)} UTC.`);
    else parts.push('.');
  } else if (vol.at) parts.push(`Solume fetched it at ${utcMs(vol.at)} UTC.`);
  // The source missed Solume's latest refresh: the figure is its previous one, and says so.
  if (vol.carried) parts.push(`${vol.label} did not answer Solume's latest refresh, so this is its previous figure; it is shown for a few minutes at most.`);
  // Price and volume from different sources: each named, neither blended.
  if (vol.priceLabel) parts.push(`This asset's price comes from ${vol.priceLabel}; its token volume from ${vol.label}, across every venue ${vol.label} indexes. Each figure has one source.`);
  if (poolsNote) parts.push(`Pool volume (below) is measured by the DEX over its own interval — ${poolWindowText(tf)} — so the two figures cover different windows and sources, and a single pool can show more than the token figure over a short window. Neither is adjusted to the other.`);
  return parts.join(' ');
}

/** The DEX's own interval for the pool rows at this timeframe (they never share the token figure's window). */
function poolWindowText(tf: Timeframe): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  return isBucketWindow(tf)
    ? `at ${label} ${bucketsText(BUCKET_WINDOWS[tf])}, which ended before the fetch`
    : tf === '6h'
      ? 'at 6H the 72 complete 5-minute buckets plus the in-progress one, to the fetch'
      : `at ${label} the DEX's own rolling figure at the pool's last refresh`;
}

/**
 * Covered-pool volume (a CoinGecko-priced asset at 15M / 30M): a sum over the token's covered pools Solume tracks —
 * said first, so it is never read as token-wide volume — with how much of the token's volume those pools hold, what is
 * left out, and how old the oldest pool figure in the sum is.
 */
function coveredVolumeTip(tf: Timeframe, src: VolumeSourceView, a: { headlineAt: number | null }, poolsNote: boolean): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  const one = src.coverage?.pools === 1;
  const parts = [
    `${label} covered-pool volume: ${one ? '' : 'the sum of '}the ${label} volume of ${coveredPoolsPhrase(src)} for this token — not the token's volume across every venue.`,
    coverageSentence(src),
    `Pools ${src.label} does not index are not counted.`,
  ];
  const asOf = src.coverage?.asOf ?? src.at ?? null;
  if (asOf) {
    const oldest = one ? `That pool's figure was fetched at ${utcMs(asOf)} UTC` : `The oldest pool figure in the sum was fetched at ${utcMs(asOf)} UTC`;
    parts.push(a.headlineAt ? `${oldest}; Solume built this snapshot ${gapText(a.headlineAt - asOf)} later, at ${utcMs(a.headlineAt)} UTC.` : `${oldest}.`);
  } else if (a.headlineAt) parts.push(`Solume built this snapshot at ${utcMs(a.headlineAt)} UTC.`);
  if (poolsNote) parts.push(`The pool rows below show the DEX's own figure for each pool over its own interval — ${poolWindowText(tf)} — so a pool row and this sum come from different sources and windows and need not agree. Neither is adjusted to the other.`);
  return parts.join(' ');
}

/** "Stale: last successful GMGN refresh 14:02:10 UTC (3 min ago) …" for a token snapshot whose refresh is late. */
export function staleTokenText(tm: TokenTextView, at: number, now: number): string {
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
