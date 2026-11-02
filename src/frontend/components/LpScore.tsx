import type { BestLpView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { LP_MIN_UNIVERSE_POOLS, LP_VENUES, LP_WEIGHTS, MIN_SCORE_LIQUIDITY_USD, THIN_LIQUIDITY_USD, venuesOfFamily, type LpScore } from '../../shared/lp-score';
import { formatUsdCompact } from '../lib/format';
import { Icon } from './Icon';
import { feePercent } from './TransferFee';

const SOURCE_LABEL: Record<LpScore['feeSource'], string> = {
  onchain: 'measured on-chain',
  native: 'native DEX',
  estimate: 'estimated',
};

/** Timeframe LP fee yield as a percentage (never annualised): 1.00%, 0.42%, 0.0061%. */
export function formatYield(v: number): string {
  const p = v * 100;
  if (p === 0) return '0%';
  if (p >= 1) return `${p.toFixed(2)}%`;
  return `${p.toPrecision(2)}%`;
}

/** Volume / TVL: 20.0x, 0.35x. */
export function formatTurnover(v: number): string {
  if (v === 0) return '0x';
  return v >= 1 ? `${v.toFixed(1)}x` : `${v.toPrecision(2)}x`;
}

export const scoreText = (lp: LpScore) => `${lp.estimated ? '≈ ' : ''}${lp.score}`;

/** Venue name for the score's percentile universe ("Meteora", "Raydium", "Orca"). */
export const venueName = (family: string) => (family === 'raydium' ? 'Raydium' : family === 'orca' ? 'Orca' : family === 'meteora' ? 'Meteora' : family);

/** Full explanation: the actual timeframe metrics, the fee source and what the score does (not) mean. */
const hhmm = (unixS: number) => new Date(unixS * 1000).toISOString().slice(11, 16);

/** The interval the score's inputs really cover: bucketed Meteora windows are never presented as rolling ones. */
export function lpWindowText(lp: Pick<LpScore, 'window'>, timeframe: Timeframe): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const w = lp.window;
  if (!w) return `Window: rolling ${tf} to the fetch (Meteora's own ${tf} figures)`;
  if (!w.partial) return `Window: the last complete 5-minute interval ${hhmm(w.start)}–${hhmm(w.end)} UTC (ended before the fetch; not a rolling 5 minutes ending now)`;
  return `Window: ${hhmm(w.start)}–${hhmm(w.end)} UTC, rolling to the fetch (${w.buckets} complete five-minute buckets plus the in-progress one)`;
}

/** "Meteora, Raydium and Orca", "Meteora and Orca": the DEXes a combined score ranks across. */
export function venuesText(families: readonly string[]): string {
  const names = LP_VENUES.filter((f) => families.includes(f)).map(venueName);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The pools an Overall (all three DEXes) score is ranked among. */
export const OVERALL_VENUES_TEXT = venuesText(LP_VENUES);

/** A combined (multi-DEX) score's name: "Overall" for all three DEXes, else "Selected-DEX". */
export function combinedName(families: readonly string[]): string {
  return LP_VENUES.every((f) => families.includes(f)) ? 'Overall' : 'Selected-DEX';
}

export function lpTitle(lp: LpScore, timeframe: Timeframe, transferFee?: TransferFeeView | null): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const w = (x: number) => `${Math.round(x * 100)}%`;
  const families = venuesOfFamily(lp.family);
  const combined = families.length > 1;
  const across = venuesText(families);
  const weights = `${w(LP_WEIGHTS.feeYield)} fee yield, ${w(LP_WEIGHTS.turnover)} turnover, ${w(LP_WEIGHTS.fees)} absolute LP fees, ${w(LP_WEIGHTS.volume)} volume percentiles`;
  return [
    `${combined ? `${combinedName(families).toUpperCase()} LP SCORE` : 'LP SCORE'} ${scoreText(lp)}`,
    lpWindowText(lp, timeframe),
    `${tf} LP fee yield: ${formatYield(lp.feeYield)}`,
    `${tf} Volume / TVL: ${formatTurnover(lp.turnover)}`,
    `${tf} Volume: ${formatUsdCompact(lp.volumeUsd)}`,
    `${tf} LP fees: ${formatUsdCompact(lp.lpFeesUsd)}`,
    `Current liquidity (TVL): ${formatUsdCompact(lp.liquidityUsd)} — the pool's state at its last refresh, the denominator for every timeframe`,
    `Fee source: ${SOURCE_LABEL[lp.feeSource]}${lp.feeSource === 'estimate' ? ' (live volume × fixed fee rate × LP share)' : ''}`,
    combined
      ? `Percentiles among ${lp.universe} eligible pools of the same quote across ${across} that traded in the last ${tf}: fee yield ${lp.percentiles.feeYield} · turnover ${lp.percentiles.turnover} · LP fees ${lp.percentiles.fees ?? '—'} · volume ${lp.percentiles.volume}`
      : `Percentiles among ${lp.universe} eligible ${venueName(lp.family)} pools that traded in the last ${tf}: fee yield ${lp.percentiles.feeYield} · turnover ${lp.percentiles.turnover} · LP fees ${lp.percentiles.fees ?? '—'} · volume ${lp.percentiles.volume}`,
    '',
    combined
      ? `${combinedName(families)} LP Score ranks this pool against every scoreable pool of the same quote on ${across} together (the selected DEXes; no other DEX's pools), with the same formula as the venue scores (${weights}). It is its own ranking, not the highest of the venue scores, so it can differ from this pool's venue score. A score is published only when at least ${LP_MIN_UNIVERSE_POOLS} such pools traded across those DEXes. A high score means the pool ranks highly right now — not that it is profitable, nor a probability of profit.`
      : `LP Score ranks this pool against other scoreable ${venueName(lp.family)} pools for the selected timeframe (${weights}). The absolute-fee component means a few dollars of fees on a tiny pool cannot outrank pools that actually pay LPs. A score is published only when at least ${LP_MIN_UNIVERSE_POOLS} ${venueName(lp.family)} pools traded in the timeframe. A high score means the pool ranks highly right now — not that it is profitable, nor a probability of profit. The same formula is used on every DEX, but each DEX is its own percentile universe: a ${venueName(lp.family)} score is not claimed to be equivalent to the same score on another DEX.`,
    lp.volumeUsd === 0 ? `No ${tf} volume: an idle pool ranks below every active pool (score 0).` : null,
    lp.estimated ? '≈ indicates the selected-timeframe fee value is estimated rather than directly measured.' : null,
    lp.thin ? `Thin liquidity: under ${formatUsdCompact(THIN_LIQUIDITY_USD)} in the pool — little capital can be deployed before the opportunity changes.` : null,
    transferFee && transferFee.currentBps > 0 ? `⚠ ${feePercent(transferFee.currentBps)} Token-2022 transfer fee on every deposit, withdrawal and swap — not included in the score.` : null,
  ]
    .filter((l): l is string => l !== null)
    .join('\n');
}

export function noScoreReason(timeframe: Timeframe, ready: boolean, liquidityUsd?: number | null): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  if (!ready) return 'LP scores are warming up: every eligible pool is being refreshed so scores rank against all of them';
  if (liquidityUsd !== null && liquidityUsd !== undefined && liquidityUsd < MIN_SCORE_LIQUIDITY_USD)
    return `No LP score: under ${formatUsdCompact(MIN_SCORE_LIQUIDITY_USD)} of liquidity (dust, or withdrawn) — fee yield and turnover against it would not be meaningful`;
  return `No LP score: needs live ${tf} volume, ${tf} LP fees and liquidity. Dynamic / adaptive fees are never estimated, and on-chain windows count only when complete and verified.`;
}

/**
 * Colour tier of a score: restrained, not a badge. 90–100 strong accent, 75–89
 * lighter accent, 50–74 plain text, below 50 increasingly neutral.
 */
export function lpTier(score: number): string {
  if (score >= 90) return 'lp-t1';
  if (score >= 75) return 'lp-t2';
  if (score >= 50) return 'lp-t3';
  return 'lp-t4';
}

/**
 * The score as a bar (0–100) beside the numeral, so a tier reads by length as well as by colour.
 * An inline SVG (presentation attributes only) keeps it within the site's strict style-src policy.
 */
export function ScoreMeter({ score, size = 'sm' }: { score: number; size?: 'sm' | 'lg' }) {
  const v = Math.max(0, Math.min(100, score));
  return (
    <svg className={`lp-meter lp-meter-${size}`} viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <rect className="lp-meter-track" x="0" y="0" width="100" height="4" rx="2" />
      <rect className={`lp-meter-fill ${lpTier(v)}`} x="0" y="0" width={v} height="4" rx="2" />
    </svg>
  );
}

const TAX_TITLE = 'Token-2022 transfer fee charged on every transfer (deposits, withdrawals, swaps). Not included in the LP score.';

/** "⚠ 1.00% transfer fee" — shown with the asset's scores whenever the asset charges one. */
export function TransferFeeWarning({ fee }: { fee: TransferFeeView | null | undefined }) {
  if (!fee || fee.currentBps <= 0) return null;
  return (
    <span className="warn-text" title={TAX_TITLE}>
      ⚠ {feePercent(fee.currentBps)} transfer fee
    </span>
  );
}

export function ThinBadge({ lp }: { lp: LpScore | null }) {
  if (!lp?.thin) return null;
  return (
    <span className="flag" title={`Thin liquidity / low capacity: under ${formatUsdCompact(THIN_LIQUIDITY_USD)} in the pool. Kept outside the score.`}>
      THIN
    </span>
  );
}

function TaxMark({ fee }: { fee: TransferFeeView | null | undefined }) {
  if (!fee || fee.currentBps <= 0) return null;
  return (
    <span className="tax-mark" title={`⚠ ${feePercent(fee.currentBps)} transfer fee. ${TAX_TITLE}`}>
      <Icon name="warn" size={12} />
    </span>
  );
}

/** "Overall USDC LP Score · 91 — ranked against 137 traded USDC pools across Meteora, Raydium and Orca" (or the selected DEXes). */
export function overallLine(lp: LpScore, quote: string | null): string {
  const families = venuesOfFamily(lp.family);
  return `${combinedName(families)} ${quote ? `${quote} ` : ''}LP Score · ${scoreText(lp)} — ranked against ${lp.universe} traded ${quote ? `${quote} ` : ''}pools across ${venuesText(families)} (fee yield ${lp.percentiles.feeYield} · turnover ${lp.percentiles.turnover} · LP fees ${lp.percentiles.fees} · volume ${lp.percentiles.volume})`;
}

/** Pool-level LP SCORE: "84", "≈ 84" (fixed-fee estimate) or "—"; with `overall`, the tooltip also gives the pool's selected-DEX score. */
export function LpScoreCell({
  lp,
  timeframe,
  ready,
  transferFee,
  liquidityUsd,
  reason,
  overall,
  quote = null,
}: {
  lp: LpScore | null;
  timeframe: Timeframe;
  ready: boolean;
  transferFee?: TransferFeeView | null;
  /** For the no-score reason. */
  liquidityUsd?: number | null;
  /** The server's exact reason for no score (takes precedence over the generic one). */
  reason?: string | null;
  /** The same pool's selected-DEX (two or three DEXes) LP Score, named apart from the venue score. */
  overall?: LpScore | null;
  quote?: string | null;
}) {
  const both = overall ? (venue: string) => `${venue}\n${overallLine(overall, quote)}\n\n` : null;
  if (!lp) {
    const why = reason ?? noScoreReason(timeframe, ready, liquidityUsd);
    return (
      <span className="muted" title={both ? `${both('Venue LP Score · —')}${why}` : why}>
        —
      </span>
    );
  }
  return (
    <span className="lp-cell" title={`${both ? both(`Venue LP Score · ${scoreText(lp)} (ranked within ${venueName(lp.family)})`) : ''}${lpTitle(lp, timeframe, transferFee)}`}>
      <ThinBadge lp={lp} />
      <TaxMark fee={transferFee} />
      <ScoreMeter score={lp.score} />
      <span className={`lp-score ${lpTier(lp.score)} ${lp.estimated ? 'is-est' : ''}`}>{scoreText(lp)}</span>
    </span>
  );
}

/** Markets LP SCORE cell: the asset's best Meteora pool score; tooltip names the pool ("TTWO / USDC · Meteora"). */
export function BestLpCell({ best, timeframe, ready, transferFee, reason }: { best: BestLpView | null; timeframe: Timeframe; ready: boolean; transferFee?: TransferFeeView | null; reason?: string | null }) {
  if (!best) {
    return (
      <span className="muted" title={reason ?? (ready ? `No eligible pool of this asset can be scored for ${TIMEFRAME_LABEL_SHORT[timeframe]} right now` : noScoreReason(timeframe, ready))}>
        —
      </span>
    );
  }
  const where = best.pair ? `${best.pair} · ${best.dexName}` : best.dexName;
  return (
    <span className="lp-cell" title={`${where}\n\n${lpTitle(best.lp, timeframe, transferFee)}`}>
      <TaxMark fee={transferFee} />
      <span className={`lp-score ${lpTier(best.lp.score)} ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
    </span>
  );
}
