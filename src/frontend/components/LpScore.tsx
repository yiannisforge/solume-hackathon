import type { BestLpView, TransferFeeView } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { LP_WEIGHTS, MIN_SCORE_LIQUIDITY_USD, THIN_LIQUIDITY_USD, type LpScore } from '../../shared/lp-score';
import { formatUsdCompact } from '../lib/format';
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

const scoreText = (lp: LpScore) => `${lp.estimated ? '≈ ' : ''}${lp.score}`;

/** Full explanation: the actual timeframe metrics, the fee source and what the score does (not) mean. */
export function lpTitle(lp: LpScore, timeframe: Timeframe, transferFee?: TransferFeeView | null): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const w = (x: number) => `${Math.round(x * 100)}%`;
  return [
    `LP SCORE ${scoreText(lp)}`,
    `${tf} LP fee yield: ${formatYield(lp.feeYield)}`,
    `${tf} Volume / TVL: ${formatTurnover(lp.turnover)}`,
    `${tf} Volume: ${formatUsdCompact(lp.volumeUsd)}`,
    `${tf} LP fees: ${formatUsdCompact(lp.lpFeesUsd)}`,
    `Liquidity: ${formatUsdCompact(lp.liquidityUsd)}`,
    `Fee source: ${SOURCE_LABEL[lp.feeSource]}${lp.feeSource === 'estimate' ? ' (live volume × fixed fee rate × LP share)' : ''}`,
    `Percentiles among ${lp.universe} eligible pools that traded in the last ${tf}: fee yield ${lp.percentiles.feeYield} · turnover ${lp.percentiles.turnover} · volume ${lp.percentiles.volume}`,
    '',
    `Relative score versus other eligible Solume pools for the selected timeframe (${w(LP_WEIGHTS.feeYield)} fee yield, ${w(LP_WEIGHTS.turnover)} turnover, ${w(LP_WEIGHTS.volume)} volume percentiles). A high score means the pool ranks highly right now — not that it is profitable, nor a probability of profit.`,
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

/** "⚠ 1.00% transfer fee" — shown beside every score of an asset that charges one. */
export function TransferFeeWarning({ fee }: { fee: TransferFeeView | null | undefined }) {
  if (!fee || fee.currentBps <= 0) return null;
  return (
    <span className="lp-tax" title="Token-2022 transfer fee charged on every transfer (deposits, withdrawals, swaps). Not included in the LP score.">
      ⚠ {feePercent(fee.currentBps)} transfer fee
    </span>
  );
}

export function ThinBadge({ lp }: { lp: LpScore | null }) {
  if (!lp?.thin) return null;
  return (
    <span className="lp-thin" title={`Thin liquidity / low capacity: under ${formatUsdCompact(THIN_LIQUIDITY_USD)} in the pool. Kept outside the score.`}>
      Thin liquidity
    </span>
  );
}

/** Pool-level LP SCORE: "84", "≈ 84" (fixed-fee estimate) or "—". */
export function LpScoreCell({
  lp,
  timeframe,
  ready,
  transferFee,
  liquidityUsd,
}: {
  lp: LpScore | null;
  timeframe: Timeframe;
  ready: boolean;
  transferFee?: TransferFeeView | null;
  /** For the no-score reason. */
  liquidityUsd?: number | null;
}) {
  if (!lp) {
    return (
      <span className="muted" title={noScoreReason(timeframe, ready, liquidityUsd)}>
        —
      </span>
    );
  }
  return (
    <span className="lp-cell" title={lpTitle(lp, timeframe, transferFee)}>
      <span className={`lp-score ${lp.estimated ? 'is-est' : ''}`}>{scoreText(lp)}</span>
      <ThinBadge lp={lp} />
      <TransferFeeWarning fee={transferFee} />
    </span>
  );
}

/** Meteora card line: "LP SCORE 91 · 1H fee yield 0.68% · turnover 11.4x". */
export function LpScoreLine({
  lp,
  timeframe,
  ready,
  transferFee,
  liquidityUsd,
}: {
  lp: LpScore | null;
  timeframe: Timeframe;
  ready: boolean;
  transferFee?: TransferFeeView | null;
  liquidityUsd?: number | null;
}) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  if (!lp) {
    return (
      <div className="lp-line" title={noScoreReason(timeframe, ready, liquidityUsd)}>
        <span className="lp-label">LP SCORE</span> <span className="muted">—</span>
        <TransferFeeWarning fee={transferFee} />
      </div>
    );
  }
  return (
    <div className="lp-line" title={lpTitle(lp, timeframe, transferFee)}>
      <span className="lp-label">LP SCORE</span> <span className={`lp-score big ${lp.estimated ? 'is-est' : ''}`}>{scoreText(lp)}</span>
      <span className="muted small">
        {' '}
        · {tf} fee yield {formatYield(lp.feeYield)} · turnover {formatTurnover(lp.turnover)}
      </span>
      <ThinBadge lp={lp} />
      <TransferFeeWarning fee={transferFee} />
    </div>
  );
}

/** Markets BEST LP cell: the asset's highest pool score; tooltip names the pool ("Meteora · TTWO/USDC"). */
export function BestLpCell({ best, timeframe, ready, transferFee }: { best: BestLpView | null; timeframe: Timeframe; ready: boolean; transferFee?: TransferFeeView | null }) {
  if (!best) {
    return (
      <span className="muted" title={ready ? `No eligible pool of this asset can be scored for ${TIMEFRAME_LABEL_SHORT[timeframe]} right now` : noScoreReason(timeframe, ready)}>
        —
      </span>
    );
  }
  const where = `${best.dexName}${best.pair ? ` · ${best.pair}` : ''}`;
  const taxed = transferFee && transferFee.currentBps > 0;
  return (
    <span className="lp-cell" title={`${where}\n\n${lpTitle(best.lp, timeframe, transferFee)}`}>
      <span className={`lp-score ${best.lp.estimated ? 'is-est' : ''}`}>{scoreText(best.lp)}</span>
      {taxed ? <span className="lp-tax-mark">⚠</span> : null}
    </span>
  );
}
