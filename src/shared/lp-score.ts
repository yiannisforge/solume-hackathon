/**
 * LP Activity Score (shown as "LP Score"): a comparison of observed liquidity-pool activity, relative to
 * every other scoreable eligible pool Solume sees for the selected timeframe.
 *
 *   feeYield = LP fees (timeframe) / current TVL     45 %  (fee efficiency; the largest single factor)
 *   turnover = volume (timeframe)  / current TVL     20 %
 *   fees     = LP fees (timeframe), absolute         25 %  (a few dollars on a tiny pool cannot outrank pools that pay LPs)
 *   volume   = volume (timeframe), absolute          10 %
 *
 * Each input is turned into a 0–100 mid-rank percentile among the scoreable pools of the SAME DEX family that traded
 * (volume > 0) in the timeframe — never a page, filter or one asset, and never across DEXes — then weighted and
 * rounded (LP_WEIGHTS). A scoreable pool needs valid volume and LP fees and at least MIN_SCORE_LIQUIDITY_USD of
 * liquidity; a ranking is published only once at least LP_MIN_UNIVERSE_POOLS pools traded. It is a relative ranking,
 * not a profitability estimate or probability.
 */

import { dexFamily } from './eligibility';

export type LpFeeSource = 'onchain' | 'native' | 'estimate';

/** DEX families scored, each in its own percentile universe (venue-relative scores). */
export const LP_VENUES = ['meteora', 'raydium', 'orca'] as const;
export type LpVenue = (typeof LP_VENUES)[number];

/** The selected families in LP_VENUES order (unknown names dropped). */
export function canonicalVenues(families: readonly string[]): LpVenue[] {
  return LP_VENUES.filter((f) => families.includes(f));
}

/**
 * BEST among the selected DEXes: of each selected DEX's best pool of one quote (each scored within its own DEX only),
 * the one with the highest venue LP Score — a real pool with its own score, never a separate cross-DEX ranking. Ties:
 * higher LP fees, then Meteora, Raydium, Orca. The card's BEST row and the LP Score sort both use it.
 */
export function bestAmongVenues<T extends { family: string; lp: LpScore }>(candidates: readonly (T | null | undefined)[]): T | null {
  const order = (f: string) => (LP_VENUES as readonly string[]).indexOf(f);
  let best: T | null = null;
  for (const c of candidates) {
    if (!c) continue;
    if (!best || c.lp.score > best.lp.score || (c.lp.score === best.lp.score && (c.lp.lpFeesUsd > best.lp.lpFeesUsd || (c.lp.lpFeesUsd === best.lp.lpFeesUsd && order(c.family) < order(best.family))))) best = c;
  }
  return best;
}

/**
 * Trading consistency of a pool (NOT a scoring input — never read by scoreUniverse): of the last `intervals` complete
 * 5-minute buckets ending at `end`, how many had trades. Buckets without history are `intervals − known`: unknown,
 * never counted as "no trading". Meteora only (from the same history the bucket windows come from).
 */
export interface TradingActivity {
  /** Complete 5-minute intervals in the measurement period. */
  intervals: number;
  /** Intervals with history (a missing one is unknown, never counted as idle). */
  known: number;
  /** Of the known intervals, how many had trades (volume > 0). */
  active: number;
  /** The measurement period [start, end) in unix seconds. */
  start: number;
  end: number;
}

/** Intervals counted per timeframe: 5M uses the last hour as context; 24H the last 6 hours (Meteora's history range). */
export const ACTIVITY_INTERVALS: Record<'5m' | '15m' | '30m' | '1h' | '6h' | '24h', number> = { '5m': 12, '15m': 3, '30m': 6, '1h': 12, '6h': 72, '24h': 72 };

export interface LpInput {
  address: string;
  assetMint: string;
  dexId: string;
  /** Timeframe volume (USD), live; null = unavailable. */
  volumeUsd: number | null;
  /** Timeframe fees attributable to LPs (USD), with their source; null = unavailable. */
  lpFees: { usd: number; source: LpFeeSource; estimated: boolean } | null;
  /** Current total pool liquidity / TVL (USD), live. */
  liquidityUsd: number | null;
  /** Exact interval behind the timeframe's volume and fees when they come from history buckets (Meteora 5m / 6h). */
  window?: LpWindowBounds | null;
  /** The pool's quote side (canonical USDC or WSOL shown as SOL); the asset's scores are kept per quote. */
  quote?: 'USDC' | 'SOL' | null;
  /** Trading consistency for the timeframe's measurement period: carried to the published score, never scored. */
  activity?: TradingActivity | null;
}

/** [start, end] in unix seconds; partial = the in-progress bucket is included (current to the fetch); otherwise the interval ended at `end`. */
export interface LpWindowBounds {
  start: number;
  end: number;
  buckets: number;
  partial: boolean;
}

export interface LpScore {
  score: number;
  /** ≈: the fee input is estimated (fixed-fee volume × rate), not measured. */
  estimated: boolean;
  feeSource: LpFeeSource;
  /** LP fees / liquidity for the timeframe (fraction, not annualised). */
  feeYield: number;
  /** Volume / liquidity for the timeframe. */
  turnover: number;
  volumeUsd: number;
  lpFeesUsd: number;
  liquidityUsd: number;
  percentiles: { feeYield: number; turnover: number; fees: number; volume: number };
  /** Number of scoreable pools that traded in the timeframe and formed the percentile population (on the same DEX). */
  universe: number;
  /** The DEX family whose scoreable pools formed the percentile universe (a score is relative to that venue only). */
  family: string;
  /** Liquidity below THIN_LIQUIDITY_USD: little capital can be deployed (outside the score). */
  thin: boolean;
  /** The measurement window of the inputs when it is a bucketed interval (Meteora 5m: the last complete bucket; 6h: rolling to the fetch). */
  window: LpWindowBounds | null;
  /**
   * Trading consistency from the same published history as the score (Meteora; absent elsewhere and in checkpoints
   * restored after a restart). Shown in the tooltip only; it is not an input of the score.
   */
  activity?: TradingActivity | null;
}

/**
 * Score weights (2026-10-30 audit of live production scores): fee efficiency 45 %, turnover 20 %, absolute LP fees 25 %,
 * absolute volume 10 %. The absolute-fee percentile stops a few dollars of fees on a tiny pool outranking pools that
 * actually pay LPs; the ratios keep efficiency as the largest single factor.
 */
export const LP_WEIGHTS = { feeYield: 0.45, turnover: 0.2, fees: 0.25, volume: 0.1 } as const;

/**
 * Minimum percentile population: at least this many scoreable pools must have traded in the timeframe on a DEX before
 * any of its pools gets a published score. A percentile among three or fifteen pools is not a ranking (the same audit
 * found $0.16 of fees scoring 100 among three active Orca pools in a quiet 5-minute window), so below this every pool
 * of that DEX and timeframe shows — with the reason. Applied independently per DEX family and timeframe.
 */
export const LP_MIN_UNIVERSE_POOLS = 20;

/**
 * State of one DEX's LP Score ranking for a timeframe: ranked from live data now; the previous complete ranking served
 * while its replacement is prepared (refreshing); never ranked yet (warming); or the last ranking outlived its
 * retained lifetime without a replacement (expired).
 */
export type LpRankingStatus = 'ranked' | 'refreshing' | 'warming' | 'expired';

export interface LpRankingState {
  status: LpRankingStatus;
  /** When the served (or, expired, the last) ranking was computed; null = never ranked. */
  rankedAt: number | null;
  /**
   * Raydium / Orca 5M / 1H / 6H: why the DEX's on-chain windows cannot be ranked right now (absent = they can) —
   * 'unavailable' = the stream is down for its observed pools, 'warming' = windows not yet observed / verified. While
   * set, the DEX's traded-pool count is not a population (no ranking runs), so it is never shown as one.
   */
  shortWindows?: 'unavailable' | 'warming';
}

/**
 * "Thin liquidity" warning, kept outside the score. Derived from Solume's active eligible
 * pools of live sources (D1, 2026-10-21; 915 with 24h volume, 687 of them ≥ $100): among
 * scoreable pools the quartiles are $0.9k / $5.7k / $49k, and the 36 % below $2k carry
 * only 0.63 % of 24h volume (below $5k: 48 % of pools, 0.93 %).
 */
export const THIN_LIQUIDITY_USD = 2_000;

/**
 * Below this, liquidity is dust or has been withdrawn: Solume's existing abandoned-pool
 * threshold (MIN_DISCOVERY_LIQUIDITY_USD). Fee yield and turnover against it measure the
 * withdrawal, not efficiency (2026-10-21, D1: 228 of 915 active pools, 0.44 % of 24h volume;
 * the 51 under $1 still show $0.3M of 24h volume traded before the liquidity left).
 */
export const MIN_SCORE_LIQUIDITY_USD = 100;

/** A pool is scoreable only with all three inputs valid and at least MIN_SCORE_LIQUIDITY_USD of liquidity. */
export function isScoreable(p: LpInput): boolean {
  return (
    p.volumeUsd !== null &&
    Number.isFinite(p.volumeUsd) &&
    p.volumeUsd >= 0 &&
    p.lpFees !== null &&
    Number.isFinite(p.lpFees.usd) &&
    p.lpFees.usd >= 0 &&
    p.liquidityUsd !== null &&
    Number.isFinite(p.liquidityUsd) &&
    p.liquidityUsd >= MIN_SCORE_LIQUIDITY_USD
  );
}

/** Mid-rank percentile (0–100) of each value within the list (ties share the average rank). */
function percentiles(values: number[]): number[] {
  const n = values.length;
  if (n === 1) return [50];
  const order = values.map((v, i) => [v, i] as const).sort((a, b) => a[0] - b[0]);
  const out = new Array<number>(n);
  for (let i = 0; i < n; ) {
    let j = i;
    while (j + 1 < n && order[j + 1]![0] === order[i]![0]) j++;
    const p = (((i + j) / 2) / (n - 1)) * 100;
    for (let k = i; k <= j; k++) out[order[k]![1]] = p;
    i = j + 1;
  }
  return out;
}

/**
 * Score every scoreable pool of the universe (one timeframe). Unscoreable pools get no entry.
 *
 * Percentiles rank the pools that traded in the timeframe (volume > 0). A
 * scoreable pool with no volume has no fees and no turnover, so it is below
 * every active pool on all three metrics: score 0. Idle pools are not counted
 * in the ranking — otherwise every active pool would gain percentile points
 * just for beating them (in quiet 5m windows most pools are idle).
 */
export function scoreUniverse(inputs: readonly LpInput[], family = 'meteora', minUniverse = LP_MIN_UNIVERSE_POOLS): Map<string, LpScore> {
  const scoreable = inputs.filter(isScoreable);
  const active = scoreable.filter((p) => p.volumeUsd! > 0);
  const out = new Map<string, LpScore>();
  // Too few pools traded on this DEX in the timeframe: no percentile population, so no published score for any of them.
  if (active.length < minUniverse) return out;
  const feeYield = active.map((p) => p.lpFees!.usd / p.liquidityUsd!);
  const turnover = active.map((p) => p.volumeUsd! / p.liquidityUsd!);
  const fees = active.map((p) => p.lpFees!.usd);
  const volume = active.map((p) => p.volumeUsd!);
  const [pf, pt, pa, pv] = [percentiles(feeYield), percentiles(turnover), percentiles(fees), percentiles(volume)];
  const entry = (p: LpInput, f: number, t: number, a: number, v: number, yieldV: number, turnoverV: number): LpScore => ({
    score: Math.round(LP_WEIGHTS.feeYield * f + LP_WEIGHTS.turnover * t + LP_WEIGHTS.fees * a + LP_WEIGHTS.volume * v),
    estimated: p.lpFees!.estimated,
    feeSource: p.lpFees!.source,
    feeYield: yieldV,
    turnover: turnoverV,
    volumeUsd: p.volumeUsd!,
    lpFeesUsd: p.lpFees!.usd,
    liquidityUsd: p.liquidityUsd!,
    percentiles: { feeYield: Math.round(f), turnover: Math.round(t), fees: Math.round(a), volume: Math.round(v) },
    universe: active.length,
    family,
    thin: p.liquidityUsd! < THIN_LIQUIDITY_USD,
    window: p.window ?? null,
  });
  active.forEach((p, i) => out.set(p.address, entry(p, pf[i]!, pt[i]!, pa[i]!, pv[i]!, feeYield[i]!, turnover[i]!)));
  for (const p of scoreable) if (p.volumeUsd === 0) out.set(p.address, entry(p, 0, 0, 0, 0, p.lpFees!.usd / p.liquidityUsd!, 0));
  return out;
}

/** How many scoreable pools traded in the timeframe: the percentile population a score would rank within. */
export function activeUniverseSize(inputs: readonly LpInput[]): number {
  return inputs.filter((p) => isScoreable(p) && p.volumeUsd! > 0).length;
}

/**
 * Score every pool within its own DEX family's universe: the same 45 / 20 / 25 / 10 formula, but
 * Meteora, Raydium and Orca pools are ranked only against scoreable pools of the same DEX, and the
 * minimum population applies to each DEX separately. A Raydium pool can never move a Meteora percentile.
 */
export function scoreByVenue(inputs: readonly LpInput[], minUniverse = LP_MIN_UNIVERSE_POOLS): Map<string, LpScore> {
  const out = new Map<string, LpScore>();
  const byFamily = new Map<string, LpInput[]>();
  for (const p of inputs) {
    const f = dexFamily(p.dexId);
    byFamily.set(f, [...(byFamily.get(f) ?? []), p]);
  }
  for (const [family, list] of byFamily) for (const [address, s] of scoreUniverse(list, family, minUniverse)) out.set(address, s);
  return out;
}

export interface BestPool {
  address: string;
  dexId: string;
  score: LpScore;
}

/** Highest-scoring pool per asset, DEX family and quote (ties: higher volume). Never substitutes a quote or a venue. */
export function bestByAssetVenueQuote(inputs: readonly LpInput[], scores: Map<string, LpScore>): Map<string, Record<string, Partial<Record<'USDC' | 'SOL', BestPool>>>> {
  const best = new Map<string, Record<string, Partial<Record<'USDC' | 'SOL', BestPool>>>>();
  for (const p of inputs) {
    const s = scores.get(p.address);
    if (!s || !p.quote) continue;
    const family = dexFamily(p.dexId);
    const forAsset = best.get(p.assetMint) ?? {};
    const forVenue = forAsset[family] ?? {};
    const b = forVenue[p.quote];
    if (!b || s.score > b.score.score || (s.score === b.score.score && s.volumeUsd > b.score.volumeUsd)) forVenue[p.quote] = { address: p.address, dexId: p.dexId, score: s };
    forAsset[family] = forVenue;
    best.set(p.assetMint, forAsset);
  }
  return best;
}

/** Highest-scoring pool per asset (ties: higher volume). */
export function bestByAsset(inputs: readonly LpInput[], scores: Map<string, LpScore>): Map<string, BestPool> {
  const best = new Map<string, BestPool>();
  for (const p of inputs) {
    const s = scores.get(p.address);
    if (!s) continue;
    const b = best.get(p.assetMint);
    if (!b || s.score > b.score.score || (s.score === b.score.score && s.volumeUsd > b.score.volumeUsd)) best.set(p.assetMint, { address: p.address, dexId: p.dexId, score: s });
  }
  return best;
}

/**
 * Highest-scoring pool per asset AND quote (SOL, USDC), independently: an asset's SOL LP Score
 * is its best SOL-quoted pool, its USDC LP Score its best USDC-quoted pool; neither substitutes
 * for the other. Ties: higher volume.
 */
export function bestByAssetQuote(inputs: readonly LpInput[], scores: Map<string, LpScore>): Map<string, Partial<Record<'USDC' | 'SOL', BestPool>>> {
  const best = new Map<string, Partial<Record<'USDC' | 'SOL', BestPool>>>();
  for (const p of inputs) {
    const s = scores.get(p.address);
    if (!s || !p.quote) continue;
    const forAsset = best.get(p.assetMint) ?? {};
    const b = forAsset[p.quote];
    if (!b || s.score > b.score.score || (s.score === b.score.score && s.volumeUsd > b.score.volumeUsd)) forAsset[p.quote] = { address: p.address, dexId: p.dexId, score: s };
    best.set(p.assetMint, forAsset);
  }
  return best;
}

/**
 * The asset's highest selected-timeframe Vol/TVL among its eligible pools — a sort key only. A pool
 * contributes only with a live volume and at least MIN_SCORE_LIQUIDITY_USD of liquidity (no ratio is
 * manufactured from a missing figure or dust liquidity).
 */
export function maxTurnoverByAsset(inputs: readonly LpInput[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const p of inputs) {
    if (p.volumeUsd === null || !Number.isFinite(p.volumeUsd) || p.liquidityUsd === null || !(p.liquidityUsd >= MIN_SCORE_LIQUIDITY_USD)) continue;
    const t = p.volumeUsd / p.liquidityUsd;
    const cur = out.get(p.assetMint);
    if (cur === undefined || t > cur) out.set(p.assetMint, t);
  }
  return out;
}
