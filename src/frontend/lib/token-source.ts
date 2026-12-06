import type { AssetListItem, PoolVolumeIssueView, TokenFallbackReasonView } from '../../shared/api-types';
import { TIMEFRAMES, TIMEFRAME_LABEL_SHORT, TOKEN_MARKET_INFO, TOKEN_MARKET_PROVIDERS, isSampledChange, type Timeframe } from '../../shared/domain';
import { ATTRIBUTION_TEXT } from './activity-text';
import type { TokenMarketView } from './dexes';

/*
 * Which source each of ONE asset's headline figures comes from, and the words for it.
 *
 * Under the Jupiter and GMGN providers every figure of every asset has the same source, so the per-asset views are the
 * provider's own and every text reads exactly as it always did. Under the CoinGecko provider each METRIC has one named
 * source, and the API says which (`headlineSource` for the price, `volumeSource` for the selected timeframe's volume):
 *
 *   price, change  CoinGecko: its on-chain price; 24H change is CoinGecko's, every shorter one is computed from Solume's
 *                  own price samples. Where CoinGecko's price cannot stand, Jupiter's price and changes instead, with
 *                  the reason ("via Jupiter").
 *   volume         5M / 1H / 6H / 24H: Jupiter's token-wide rolling window, for every asset. 15M / 30M (windows Jupiter
 *                  does not have): the SUM over the token's CoinGecko-covered pools Solume tracks — never token-wide —
 *                  for CoinGecko-priced assets only.
 *
 * Pure: no React, no fetch. The components ask this module for the views and the sentences, so no component names a
 * provider on its own.
 */

/** The page that the CoinGecko attribution links to. */
export const COINGECKO_API_URL = 'https://www.coingecko.com/en/api/';
export { ATTRIBUTION_TEXT };

export type VolumeCoverage = NonNullable<AssetListItem['volumeCoverage']>;

/** The source of an asset's PRICE and price change. */
export interface TokenSourceView extends TokenMarketView {
  /**
   * single   — the provider prices every asset (Jupiter, GMGN): nothing per asset to say
   * primary  — priced by the provider itself where it has a fallback (CoinGecko)
   * fallback — priced by the provider's fallback (Jupiter under CoinGecko)
   * pending  — the provider has a fallback and this asset has no snapshot yet, so its price source is not known
   */
  served: 'single' | 'primary' | 'fallback' | 'pending';
  /** The timeframes whose price change Solume computes from its own samples for THIS asset. */
  sampledChanges: readonly Timeframe[];
  /** Priced by the fallback: why the provider's price could not stand (null = not reported yet). */
  reason: TokenFallbackReasonView | null;
  /** The configured provider's name (the asset's own price source is `label`). */
  primaryLabel: string;
  /** Every source the provider's prices — and so an asset's price history — can come from. */
  sources: readonly string[];
}

/** The source of an asset's VOLUME at one timeframe. */
export interface VolumeSourceView {
  /**
   * token — `label`'s token-wide rolling window
   * pools — the sum over the token's `label`-covered pools Solume tracks (never token-wide)
   * none  — no source has this window for this asset (`label` is the source that lacks it)
   */
  kind: 'token' | 'pools' | 'none';
  label: string;
  /** The windows a token-wide figure exists for (the token-volume source's own). */
  timeframes: readonly Timeframe[];
  /** pools: how many, their share of CoinGecko's own token-level 24h volume, and the oldest pool figure's fetch time. */
  coverage: VolumeCoverage | null;
  /** When Solume fetched the figure, and the source's own update time (null = not known yet). */
  at: number | null;
  sourceAt: number | null;
  /** The source did not answer the last refresh: its previous figure is shown. */
  carried: boolean;
  /** The asset's price comes from a different source than this volume: that source's name. */
  priceLabel: string | null;
}

/**
 * CoinGecko reports a token-level price change for 24H only, so every shorter change of a CoinGecko-priced asset is
 * sampled. Mirrors COINGECKO_SAMPLED_CHANGES in the worker's provider (there is no shared constant to import).
 */
const PRIMARY_SAMPLED: readonly Timeframe[] = TIMEFRAMES.filter((tf) => tf !== '24h');

type SourcedAsset = Pick<AssetListItem, 'headlineSource'>;
type VolumeAsset = Partial<Pick<AssetListItem, 'headlineSource' | 'volumeSource' | 'volumeCoverage' | 'headlineAt' | 'headlineSourceAt'>>;

/** The asset's own price source under the configured provider. Without an asset: the provider's view. */
export function tokenSource(tm: TokenMarketView, a?: SourcedAsset | null): TokenSourceView {
  const sampledChanges = TIMEFRAMES.filter((tf) => isSampledChange(tf, tm.provider));
  const fb = tm.fallback;
  if (!fb) return { ...tm, served: 'single', sampledChanges, reason: null, primaryLabel: tm.label, sources: [tm.label] };
  const sources = [tm.label, fb.label];
  const src = a?.headlineSource ?? null;
  if (!src) return { ...tm, served: 'pending', sampledChanges, reason: null, primaryLabel: tm.label, sources };
  if (src.id !== tm.provider) {
    return { ...tm, provider: fb.provider, label: src.label || fb.label, timeframes: fb.timeframes, served: 'fallback', sampledChanges: TIMEFRAMES.filter((tf) => isSampledChange(tf, fb.provider)), reason: src.fallback, primaryLabel: tm.label, sources };
  }
  return { ...tm, label: src.label || tm.label, served: 'primary', sampledChanges: PRIMARY_SAMPLED, reason: null, primaryLabel: tm.label, sources };
}

/**
 * The source of the volume at one timeframe: an asset's own, or — without an asset — what the provider's assets show
 * there (aggregates, sort labels).
 */
export function volumeSource(tm: TokenMarketView, tf: Timeframe, a?: VolumeAsset | null): VolumeSourceView {
  const fb = tm.fallback;
  if (!fb) return { kind: tm.timeframes.includes(tf) ? 'token' : 'none', label: tm.label, timeframes: tm.timeframes, coverage: null, at: a?.headlineAt ?? null, sourceAt: a?.headlineSourceAt ?? null, carried: false, priceLabel: null };
  const v = a?.volumeSource ?? null;
  const priced = a?.headlineSource ?? null;
  // A window the fallback reports: its token-wide figure, for every asset whatever prices it.
  if (fb.timeframes.includes(tf)) {
    return { kind: 'token', label: v?.label || fb.label, timeframes: fb.timeframes, coverage: null, at: v?.at ?? null, sourceAt: v?.sourceAt ?? null, carried: v?.carried === true, priceLabel: priced && priced.id === tm.provider ? priced.label || tm.label : null };
  }
  // A window only the provider's covered pools can fill — and only for the assets it prices.
  if (priced && priced.id !== tm.provider) return { kind: 'none', label: priced.label || fb.label, timeframes: fb.timeframes, coverage: null, at: null, sourceAt: null, carried: false, priceLabel: null };
  const coverage = a?.volumeCoverage ?? null;
  return { kind: 'pools', label: tm.label, timeframes: fb.timeframes, coverage, at: v?.at ?? coverage?.asOf ?? null, sourceAt: null, carried: false, priceLabel: null };
}

/** Is this asset's price change for the timeframe computed from Solume's samples (not reported by its source)? */
export const isSampled = (src: TokenSourceView, tf: Timeframe): boolean => src.changeTimeframes.includes(tf) && src.sampledChanges.includes(tf);

/** The provider has a second source (CoinGecko with Jupiter): price and volume are sourced per metric. */
export const hasSecondSource = (tm: TokenMarketView): boolean => tm.fallback !== undefined;

/** What the card's third figure is called: never "token volume" for a sum over covered pools. */
export function volumeLabel(vol: VolumeSourceView): string {
  return vol.kind === 'pools' ? 'covered-pool volume' : 'token volume';
}

/**
 * The same name as it fits the card's figure label, which holds one line of about sixteen characters ("15M token
 * volume"): "covered vol" — the card already writes VOL for volume in its pool rows — with the full name, and what it
 * means, in the label's tooltip.
 */
export function volumeShortLabel(vol: VolumeSourceView): string {
  return vol.kind === 'pools' ? 'covered vol' : volumeLabel(vol);
}

/** The price label's tooltip. */
export function priceTitle(src: TokenSourceView, a?: Pick<AssetListItem, 'headlineAt' | 'headlineSourceAt'>): string {
  if (src.served === 'pending') return `Token price (${src.sources.join(' or ')}: this asset has no snapshot yet)`;
  const what =
    src.served === 'primary'
      ? `Token price (${src.label}’s on-chain price for the token, in the token’s displayed units)`
      : src.served === 'fallback'
        ? `Token price (${src.label}: ${src.primaryLabel}’s price could not be used for this asset)`
        : `Token price (${src.label})`;
  return [what, priceTimesText(src, a)].filter(Boolean).join('. ');
}

const utcHms = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/**
 * The price's two times, each named for what it is: when Solume fetched it, and the source's own time for it — the
 * trade it comes from under CoinGecko (an on-chain price is the last trade's), the token's last update under Jupiter.
 */
export function priceTimesText(src: TokenSourceView, a?: Pick<AssetListItem, 'headlineAt' | 'headlineSourceAt'>): string | null {
  if (!a?.headlineAt) return null;
  const fetched = `Fetched by Solume at ${utcHms(a.headlineAt)} UTC`;
  if (!a.headlineSourceAt) return fetched;
  return src.served === 'primary' ? `${fetched}; the trade ${src.label} takes this price from was at ${utcHms(a.headlineSourceAt)} UTC` : `${fetched}; ${src.label} last updated it at ${utcHms(a.headlineSourceAt)} UTC`;
}

/** The sources an asset's sampled price history can come from: "Jupiter", or "CoinGecko / Jupiter". */
export const samplesLabel = (src: TokenSourceView): string => src.sources.join(' / ');

/**
 * Why CoinGecko's price could not be used for the asset, one plain sentence each (they complete "…instead of
 * CoinGecko: "). The thresholds are the server's and are not repeated here.
 */
export const FALLBACK_REASON_TEXT: Record<TokenFallbackReasonView, string> = {
  coingecko_unavailable: 'CoinGecko could not be reached at the last refresh.',
  budget: 'Solume had used up its CoinGecko request allowance at the last refresh.',
  no_price: 'CoinGecko reports no on-chain price for this token.',
  stale_price: 'CoinGecko’s on-chain price for this token comes from a trade made too long ago to stand as its price now.',
  multiplier_unknown: 'CoinGecko quotes this token per raw unit, and Solume has not yet read the on-chain multiplier needed to convert that into the token’s displayed units.',
  thin_liquidity: 'the pools CoinGecko prices this token from hold too little liquidity for their last trade to stand as the price.',
  price_disagrees: 'CoinGecko’s on-chain price for this token disagrees with a second reference (CoinGecko’s own aggregated price, or Jupiter’s current price).',
  price_unconfirmed:
    'this token’s on-chain multiplier is not 1, so CoinGecko’s price has to be converted into the token’s displayed units, and no second recent price (CoinGecko’s own aggregated price, or Jupiter’s) was there to confirm the result.',
};

/** Why a CoinGecko-priced asset's covered-pool volume is withheld, one sentence each (they complete "…withheld: "). */
export const POOL_ISSUE_TEXT: Record<PoolVolumeIssueView, string> = {
  no_pools: 'CoinGecko lists no pool of this token that traded in the last 24 hours, so there is no pool volume to add up.',
  pools_pending: 'Solume has not finished collecting this token’s pools from CoinGecko yet.',
  pools_stale: 'Solume’s CoinGecko pool figures for this token are too old to add up.',
  low_coverage: 'the pools Solume tracks through CoinGecko hold too small a share of CoinGecko’s own 24H volume for this token, so their sum would understate it.',
};

const isPoolIssue = (issue: string): issue is PoolVolumeIssueView => issue in POOL_ISSUE_TEXT;

/**
 * The quiet tag beside the figures of an asset priced by the fallback ("via Jupiter") and its explanation. Null for
 * every other asset: a CoinGecko-priced one needs no tag, and under the other providers there is nothing to tell apart.
 */
export function fallbackTag(src: TokenSourceView): { label: string; text: string } | null {
  if (src.served !== 'fallback') return null;
  const why = src.reason ? `Priced by ${src.label} instead of ${src.primaryLabel}: ${FALLBACK_REASON_TEXT[src.reason]}` : `Priced by ${src.label} instead of ${src.primaryLabel}; the reason is reported after the next refresh.`;
  return {
    label: `via ${src.label}`,
    text: `${why} This asset’s price and price change come from ${src.label}, exactly as ${src.label} reports them; a figure is never a blend of the two sources.`,
  };
}

/** "the 4 CoinGecko-covered pools Solume tracks" / "the one CoinGecko-covered pool Solume tracks" / (count not known) the plural. */
export function coveredPoolsPhrase(vol: VolumeSourceView): string {
  const n = vol.coverage?.pools ?? null;
  if (n === 1) return `the one ${vol.label}-covered pool Solume tracks`;
  return n === null ? `the ${vol.label}-covered pools Solume tracks` : `the ${n.toLocaleString('en-US')} ${vol.label}-covered pools Solume tracks`;
}

/**
 * What share of the token's volume the covered pools hold: their 24H volume against CoinGecko's own token-level 24H
 * figure. Rounded down below 100 (never overstated); the two are read at different moments, so it can pass 100.
 */
export function coverageSentence(vol: VolumeSourceView): string {
  const c = vol.coverage;
  if (!c) return `How many pools that is, and the share of the token’s volume they hold, are reported after the next refresh.`;
  const one = c.pools === 1;
  if (c.share === null || !Number.isFinite(c.share)) return `${vol.label} reports no token-level 24H volume for this token, so the share ${one ? 'this pool holds' : 'these pools hold'} is not known.`;
  const pct = c.share >= 1 ? Math.round(c.share * 100) : Math.floor(c.share * 100);
  return `${one ? 'Its' : 'Their'} 24H volume is ${pct}% of ${vol.label}’s own token-level 24H volume for this token${pct > 100 ? ' (the two are read at different moments, so it can pass 100%)' : ''}.`;
}

/** Why a live headline shows no volume at this timeframe: the figure would not describe the window, or no source has it. */
export function volumeIssueText(issue: NonNullable<AssetListItem['volumeIssue']>, tf: Timeframe, vol: VolumeSourceView): string {
  const l = TIMEFRAME_LABEL_SHORT[tf];
  if (issue === 'no_window') return noWindowText(tf, vol);
  if (isPoolIssue(issue)) return `${l} covered-pool volume withheld: ${POOL_ISSUE_TEXT[issue]} Solume does not put another figure in its place.`;
  if (issue === 'source_unavailable') return `${l} token volume not available: ${vol.label} gave Solume no figure for this token at its last refreshes. Solume does not put the sum of CoinGecko’s pool figures in its place, because that is not token-wide volume.`;
  if (issue === 'source_inconsistent') return `${l} token volume withheld: ${vol.label}'s rolling windows currently contradict each other (a shorter window reports more volume than a longer one that contains it), so no ${l} figure is shown until they agree.`;
  if (vol.kind === 'pools') return `${l} covered-pool volume withheld: too much of the sum rests on ${vol.label} pool figures fetched longer ago than ${l}, so it would not describe the last ${l}. It returns once those pools have been read again.`;
  return `${l} token volume withheld: ${vol.label} last updated this token longer ago than ${l}, so its ${l} figure no longer describes the last ${l}.`;
}

/** An asset priced by the fallback at a timeframe that source has no volume window for (Jupiter: 15M / 30M). */
export function noWindowText(tf: Timeframe, src: { label: string; timeframes: readonly Timeframe[] }): string {
  const l = TIMEFRAME_LABEL_SHORT[tf];
  return `Not available at ${l}: this asset is served by ${src.label}, and ${src.label} reports token volume for ${listText(src.timeframes)} only, so no ${l} token volume is shown for it. Solume does not estimate one from overlapping ${src.label} windows or from pool volume. Each pool's own ${l} volume is shown in the pool rows.`;
}

/** A price change the source reports, withheld because it describes an interval that has ended. */
export function changeStaleText(tf: Timeframe, src: TokenSourceView): string {
  const l = TIMEFRAME_LABEL_SHORT[tf];
  return `${l} price change withheld: ${src.label} last updated this token longer ago than ${l}, so its ${l} change describes an earlier interval, not the last ${l}.`;
}

/** "5M, 1H, 6H and 24H" */
function listText(tfs: readonly Timeframe[]): string {
  const l = tfs.map((t) => TIMEFRAME_LABEL_SHORT[t]);
  return l.length <= 1 ? (l[0] ?? '') : `${l.slice(0, -1).join(', ')} and ${l[l.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Aggregates and sort labels: one measure per timeframe — token volume, or (15M / 30M under CoinGecko) covered-pool volume.

/** The summary tile and the sort entry: "5M token volume", or "15M covered-pool volume" where only covered pools have the window. */
export function aggregateVolumeLabel(tf: Timeframe, tm: TokenMarketView): string {
  return `${TIMEFRAME_LABEL_SHORT[tf]} ${volumeLabel(volumeSource(tm, tf))}`;
}

/**
 * What a sum or an order over assets means at a timeframe only covered pools have: not token-wide volume, and assets
 * priced by the fallback have no figure. Empty wherever the figure is the token-wide one.
 */
export function aggregateVolumeNote(tf: Timeframe, tm: TokenMarketView): string {
  const fb = tm.fallback;
  if (!fb || volumeSource(tm, tf).kind !== 'pools') return '';
  const l = TIMEFRAME_LABEL_SHORT[tf];
  return `${fb.label} reports no ${l} token volume, so at ${l} each card shows the volume of the token’s ${tm.label}-covered pools that Solume tracks, added up — not the token’s volume across every venue; pools ${tm.label} does not index are not counted. Assets priced by ${fb.label} have no ${l} figure.`;
}

/** The sort entry's explanation at such a timeframe. */
export function sortVolumeNote(tf: Timeframe, tm: TokenMarketView): string {
  const note = aggregateVolumeNote(tf, tm);
  return note ? `Orders assets by the ${TIMEFRAME_LABEL_SHORT[tf]} covered-pool volume shown on each card. ${note}` : '';
}

/**
 * What a pool row's volume tooltip says about the card's own volume figure under a provider with a second source: the
 * token-wide window's source by name, or the covered-pool sum. Null with one source: the row keeps the sentence it
 * always carried.
 */
export function poolRowHeadlineNote(tm: TokenMarketView, tf: Timeframe): string | null {
  const fb = tm.fallback;
  if (!fb) return null;
  if (volumeSource(tm, tf).kind === 'pools') return `The card's covered-pool volume is the sum of ${tm.label}'s rolling figures for the token's pools that Solume tracks through it: a different interval and source, never reconciled with this figure.`;
  return `The card's token volume is ${fb.label}'s rolling window ending at its own update time, over every venue it indexes: a different interval and source, never reconciled with this figure.`;
}

/** The name of the source a SOL/USD reference came from (its `source` id); Jupiter where it names none this build knows. */
export function referenceLabel(source: string | null | undefined): string {
  const id = TOKEN_MARKET_PROVIDERS.find((p) => TOKEN_MARKET_INFO[p].source === source);
  return id ? TOKEN_MARKET_INFO[id].label : 'Jupiter';
}

/** The About page's one-paragraph summary of the token figures' sources under a provider with a second source (the attribution link follows it). */
export function sourceLineText(tm: TokenMarketView): string {
  const fb = tm.fallback;
  if (!fb) return '';
  const pools = TIMEFRAMES.filter((tf) => !fb.timeframes.includes(tf));
  return `Token prices: ${tm.label}. Token volume: ${fb.label}; at ${listText(pools)}, ${tm.label}-covered pools (“covered vol”). Assets ${tm.label} cannot price use ${fb.label}, marked “via ${fb.label}”.`;
}
