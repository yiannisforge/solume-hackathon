import type { VolumeSplitView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, isBucketWindow, type Timeframe } from '../../shared/domain';
import { dexFamilyName } from '../../shared/eligibility';
import { TRACKED_FAMILIES, familiesText, volumeAttribution } from '../../shared/venues';
import { useDexes, useTokenMarket } from '../lib/dexes';
import { useMoney } from '../lib/money';
import { volumeSource, type VolumeSourceView } from '../lib/token-source';
import { Tip } from './Underlying';

/** What the DEX shares cover: the tracked venues switched on, never all of Solana. */
export function trackedCoverageText(families: readonly string[]): string {
  return `DEX share represents Solume-tracked venues (${familiesText(families)}) only. Trading may also occur on other Solana venues.`;
}

/** A Raydium / Orca pool outside the live observation set (same wording as the pool rows). */
const NOT_MONITORED_TIP = "This pool is outside Solume's current live observation set. Protocol-level 24H data may still be available.";

/** Token volume vs pool volume, naming the tracked DEXes switched on (one DEX: its pools, no DEX shares) and the token-market provider. */
export function tokenVolumeText(families: readonly string[] = TRACKED_FAMILIES, provider = 'Jupiter'): string {
  const head = `TOKEN VOLUME is asset-level trading activity from Solume’s token-market source (${provider}), across every venue it indexes.`;
  if (families.length <= 1) return `${head} POOL VOLUME is activity observed in specific Solume-tracked ${familiesText(families)} pools. The two are not expected to sum exactly: coverage and measurement differ.`;
  return `${head} DEX / POOL VOLUME is activity observed in specific Solume-tracked pools on ${familiesText(families)}. The two are not expected to sum exactly: coverage and measurement differ, so Solume shows tracked DEX volume and token volume side by side rather than inventing a residual.`;
}

/**
 * The same explanation for ONE asset's volume source at the selected timeframe (lib/token-source.ts). Covered-pool
 * volume is the sum over the token's covered pools Solume tracks, so it is never described as activity across every
 * venue; a token-wide figure reads exactly as above, naming its own source.
 */
export function sourceVolumeText(families: readonly string[], src: VolumeSourceView): string {
  if (src.kind !== 'pools') return tokenVolumeText(families, src.label);
  return `COVERED-POOL VOLUME is the volume ${src.label} reports for the token’s pools that Solume tracks through it, added up; it is not the token’s volume across every venue. POOL VOLUME is activity observed in specific Solume-tracked ${familiesText(families)} pools, as the DEX itself reports it. The two are not expected to match: sources, coverage and measurement differ.`;
}

/**
 * Why no "Other / unattributed" residual is shown: Solume has not established that the token-level
 * figure covers the tracked pools with the same window construction and venue set, so a residual
 * percentage would be manufactured. Set to true only once that comparability is proven.
 */
export const TOKEN_SOURCE_COMPATIBLE = false;

/**
 * Compact per-asset DEX volume attribution for the selected timeframe: each tracked venue's live pool
 * volume and its share of the tracked total. The headline TOKEN VOLUME is a different measurement and
 * is never used as the denominator.
 */
export function DexVolume({ split, tokenVolume, timeframe, tokenLive, source }: { split: VolumeSplitView | null; tokenVolume: number | null; timeframe: Timeframe; tokenLive: boolean; /** The asset's own volume source at this timeframe (the provider's when absent). */ source?: VolumeSourceView }) {
  const money = useMoney();
  const families = useDexes();
  const tm = useTokenMarket();
  const TRACKED_COVERAGE_TEXT = trackedCoverageText(families);
  const TOKEN_VOLUME_TEXT = sourceVolumeText(families, source ?? volumeSource(tm, timeframe));
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  // Meteora 5M / 15M / 30M are complete five-minute buckets, not rolling windows: never comparable with a rolling token figure.
  const attribution = volumeAttribution({ split, tokenVolume: tokenLive ? tokenVolume : null, timeframe, tokenTimeframe: timeframe, poolWindowsRolling: !isBucketWindow(timeframe), tokenSourceCompatible: TOKEN_SOURCE_COMPATIBLE });
  const label = (
    <span className="dexvol-label">
      DEX volume · {tf}
      <Tip text={`${TRACKED_COVERAGE_TEXT} ${TOKEN_VOLUME_TEXT} The percentages are shares of the tracked DEX total for the ${tf} window, not of all on-chain activity.`} ariaLabel="About DEX volume" />
    </span>
  );
  if (attribution.status !== 'ok') {
    const why = attribution.status === 'none' ? 'No tracked pool volume in this window' : (attribution.reason ?? 'Unavailable');
    const whyTip = why.includes('not currently monitored') ? `${why}. ${NOT_MONITORED_TIP}` : why;
    return (
      <div className="dexvol is-empty" role="note">
        {label}
        <span className="muted dexvol-why" title={whyTip}>
          — {why}
        </span>
      </div>
    );
  }
  return (
    <div className="dexvol" role="note">
      {label}
      {attribution.rows.map((r) => (
        <span key={r.family} className={`dexvol-row dex-${r.family}`} title={`${r.name}: ${money.compact(r.volume)} of ${money.compact(attribution.trackedTotal)} tracked ${tf} pool volume`}>
          <span className="dexvol-name">{r.name}</span>
          <span className="num">{money.compact(r.volume)}</span>
          <span className="num dexvol-share">{Math.round(r.share * 100)}%</span>
        </span>
      ))}
      {attribution.residual ? (
        <span className="dexvol-row dex-other" title="Token volume beyond the tracked pools (only shown when the two figures are comparable)">
          <span className="dexvol-name">Other / unattributed</span>
          <span className="num">{money.compact(attribution.residual.volume)}</span>
          <span className="num dexvol-share">{Math.round(attribution.residual.share * 100)}%</span>
        </span>
      ) : (
        <span className="dexvol-row dexvol-total" title={`Σ live ${tf} volume over the asset's tracked ${families.map(dexFamilyName).join(' / ')} pools. ${TRACKED_COVERAGE_TEXT} ${TOKEN_VOLUME_TEXT}`}>
          <span className="dexvol-name">Tracked DEX volume</span>
          <span className="num">{money.compact(attribution.trackedTotal)}</span>
        </span>
      )}
      {attribution.unmeasured.length > 0 ? (
        <span className="muted dexvol-why" title={`Eligible pools on ${attribution.unmeasured.join(', ')} exist but Solume has no free live source for them: not counted, not estimated`}>
          + {attribution.unmeasured.join(', ')} unmeasured
        </span>
      ) : null}
    </div>
  );
}
