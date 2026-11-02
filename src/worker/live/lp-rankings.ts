/**
 * Published LP Score rankings: per DEX family and timeframe, the last COMPLETE percentile universe, replaced
 * atomically by the next complete one and served meanwhile (stale-while-revalidate), so a routine universe refresh,
 * a browser refresh or a restart never blanks the scores.
 *
 * A ranking is the whole universe at one instant: every scored pool's LpScore (with the inputs it was ranked on) and
 * the population size. Pool values (volume, fees, TVL) refresh on their own cadence and are never mixed into it: a
 * served score always carries the inputs it was ranked with, and rankedAt says when.
 *
 * Retained lifetime (how long the previous ranking keeps being served while no complete replacement exists), the
 * shortest that covers the routine gaps of each timeframe's data:
 *   5M   10 min — about the collector's retained 5M window (11 min) and two windows' length; a ranking older than that
 *                  no longer describes the last few minutes.
 *   1H   60 min — one window: what an on-chain 1H window needs to be fully observed again after a restart.
 *   6H   3 h    — half the window: a deploy, an idle evening or a slow source pass without serving a mostly-past ranking.
 *   24H  6 h    — a quarter of the window: the native 24 h figures move slowly; beyond that the ranking is history.
 * Past it the ranking is expired: no score (LP SCORE —) and an honest "last ranked …" reason.
 *
 * Scopes: one ranking per DEX family (venue-relative) and, per quote, one per multi-DEX selection (LP_COMBOS: the
 * three pairs and all three, `comboScope`): the same lifetimes, publication rule and storage.
 */
import type { Timeframe } from '../../shared/domain';
import { LP_VENUES, bestByAssetQuote, combinedFamily, type BestPool, type LpFeeSource, type LpInput, type LpScore, type LpVenue } from '../../shared/lp-score';
export type { LpRankingState, LpRankingStatus } from '../../shared/lp-score';
import type { QuoteKind } from '../../shared/eligibility';

export const LP_RETAIN_MS: Record<Timeframe, number> = {
  '5m': 10 * 60_000,
  '1h': 60 * 60_000,
  '6h': 3 * 3_600_000,
  '24h': 6 * 3_600_000,
};

/**
 * A new ranking is published only from a complete universe: on top of the live-coverage rule (core.ts), at most this
 * share of the family's on-chain tracked pools may still have the timeframe's window pending (warming / unverified),
 * so a restart's half-observed population can never replace a valid previous ranking.
 */
export const LP_PENDING_MAX = 0.1;

/** Ranking scope of the all-three-DEX (Overall) SOL / USDC universes. */
export const OVERALL_SCOPES: Readonly<Record<QuoteKind, string>> = { SOL: 'overall-sol', USDC: 'overall-usdc' };

/** The multi-DEX selections ranked in the background (a single DEX is its venue ranking): the three pairs and all three. */
export const LP_COMBOS: readonly (readonly LpVenue[])[] = [
  ['meteora', 'raydium'],
  ['meteora', 'orca'],
  ['raydium', 'orca'],
  [...LP_VENUES],
];

/** Storage / ranking scope of a selection's quote universe: 'overall-usdc' for all three, else 'meteora+orca-usdc'. */
export function comboScope(families: readonly string[], quote: QuoteKind): string {
  const family = combinedFamily(families);
  return family === combinedFamily(LP_VENUES) ? OVERALL_SCOPES[quote] : `${family}-${quote.toLowerCase()}`;
}

/** LpScore.family of a stored scope: a combined scope's universe ('overall', 'meteora+orca'), else the DEX family itself. */
function scoreFamilyOf(scope: string): string {
  if (scope === OVERALL_SCOPES.SOL || scope === OVERALL_SCOPES.USDC) return combinedFamily(LP_VENUES);
  const m = /^([a-z]+(?:\+[a-z]+)+)-(?:sol|usdc)$/.exec(scope);
  return m ? m[1]! : scope;
}

export interface RankedPool {
  address: string;
  dexId: string;
  assetMint: string;
  quote: QuoteKind | null;
  score: LpScore;
}

export interface LpRanking {
  tf: Timeframe;
  /** Scope: a DEX family (meteora | raydium | orca) or a multi-DEX selection's quote universe (comboScope). */
  family: string;
  at: number;
  /** Percentile population (scoreable pools that traded); below the minimum no pool is scored. */
  universe: number;
  pools: RankedPool[];
}

/** A ranking with its lookups (built once per publish / restore, not per request). */
export interface PublishedRanking extends LpRanking {
  scores: Map<string, LpScore>;
  /** Best pool per asset and quote within this scope (a family's own pools, or a selection's quote universe across DEXes). */
  best: Map<string, Partial<Record<QuoteKind, BestPool>>>;
}

export function publishRanking(r: LpRanking): PublishedRanking {
  const scores = new Map(r.pools.map((p) => [p.address, p.score]));
  const inputs = r.pools.map((p) => ({ address: p.address, dexId: p.dexId, assetMint: p.assetMint, quote: p.quote }) as LpInput);
  return { ...r, scores, best: bestByAssetQuote(inputs, scores) };
}

export function rankingFrom(tf: Timeframe, family: string, at: number, universe: number, inputs: readonly LpInput[], scores: ReadonlyMap<string, LpScore>): PublishedRanking {
  const pools: RankedPool[] = [];
  for (const p of inputs) {
    const s = scores.get(p.address);
    if (s) pools.push({ address: p.address, dexId: p.dexId, assetMint: p.assetMint, quote: p.quote ?? null, score: s });
  }
  return publishRanking({ tf, family, at, universe, pools });
}

// ---- storage (Durable Object storage: values ≤ 128 KiB, so pools are stored compactly and in chunks) -------------

export const RANKING_PREFIX = 'lp:rank:v1:';
const CHUNK = 250;

interface StoredHead {
  v: 1;
  tf: Timeframe;
  family: string;
  at: number;
  universe: number;
  chunks: number;
  mints: string[];
  dexIds: string[];
}

/** [address, dexIdx, mintIdx, quote, score, estimated, feeSource, feeYield, turnover, volume, lpFees, liquidity, pFeeYield, pTurnover, pFees, pVolume, thin, window] */
type StoredPool = [string, number, number, 0 | 1 | 2, number, 0 | 1, LpFeeSource, number, number, number, number, number, number, number, number, number, 0 | 1, LpScore['window']];

const QUOTE_CODE: Record<string, 0 | 1 | 2> = { SOL: 1, USDC: 2 };
const sig = (x: number) => (Number.isFinite(x) ? Number(x.toPrecision(7)) : x);

export function encodeRanking(r: LpRanking): Record<string, unknown> {
  const mints: string[] = [];
  const dexIds: string[] = [];
  const idx = (list: string[], v: string) => {
    const i = list.indexOf(v);
    return i >= 0 ? i : list.push(v) - 1;
  };
  const rows: StoredPool[] = r.pools.map((p) => {
    const s = p.score;
    return [p.address, idx(dexIds, p.dexId), idx(mints, p.assetMint), p.quote ? QUOTE_CODE[p.quote]! : 0, s.score, s.estimated ? 1 : 0, s.feeSource, sig(s.feeYield), sig(s.turnover), sig(s.volumeUsd), sig(s.lpFeesUsd), sig(s.liquidityUsd), s.percentiles.feeYield, s.percentiles.turnover, s.percentiles.fees, s.percentiles.volume, s.thin ? 1 : 0, s.window];
  });
  const base = `${RANKING_PREFIX}${r.tf}:${r.family}`;
  const out: Record<string, unknown> = {};
  const chunks = Math.ceil(rows.length / CHUNK);
  for (let i = 0; i < chunks; i++) out[`${base}:${i}`] = rows.slice(i * CHUNK, (i + 1) * CHUNK);
  out[base] = { v: 1, tf: r.tf, family: r.family, at: r.at, universe: r.universe, chunks, mints, dexIds } satisfies StoredHead;
  return out;
}

/** Rankings from a storage listing under RANKING_PREFIX; malformed or incomplete entries are skipped. */
export function decodeRankings(stored: ReadonlyMap<string, unknown>): LpRanking[] {
  const out: LpRanking[] = [];
  for (const [key, v] of stored) {
    const h = v as Partial<StoredHead> | null;
    if (!h || typeof h !== 'object' || Array.isArray(h) || h.v !== 1 || typeof h.at !== 'number' || typeof h.tf !== 'string' || typeof h.family !== 'string') continue;
    if (key !== `${RANKING_PREFIX}${h.tf}:${h.family}` || !Array.isArray(h.mints) || !Array.isArray(h.dexIds) || typeof h.chunks !== 'number') continue;
    const pools: RankedPool[] = [];
    let ok = true;
    for (let i = 0; i < h.chunks && ok; i++) {
      const rows = stored.get(`${key}:${i}`);
      if (!Array.isArray(rows)) {
        ok = false;
        break;
      }
      for (const row of rows as StoredPool[]) {
        const dexId = h.dexIds[row[1]];
        const mint = h.mints[row[2]];
        if (typeof row[0] !== 'string' || typeof dexId !== 'string' || typeof mint !== 'string' || typeof row[4] !== 'number') {
          ok = false;
          break;
        }
        pools.push({
          address: row[0],
          dexId,
          assetMint: mint,
          quote: row[3] === 1 ? 'SOL' : row[3] === 2 ? 'USDC' : null,
          score: {
            score: row[4],
            estimated: row[5] === 1,
            feeSource: row[6],
            feeYield: row[7],
            turnover: row[8],
            volumeUsd: row[9],
            lpFeesUsd: row[10],
            liquidityUsd: row[11],
            percentiles: { feeYield: row[12], turnover: row[13], fees: row[14], volume: row[15] },
            universe: h.universe ?? 0,
            family: scoreFamilyOf(h.family),
            thin: row[16] === 1,
            window: row[17] ?? null,
          },
        });
      }
    }
    if (ok) out.push({ tf: h.tf as Timeframe, family: h.family, at: h.at, universe: h.universe ?? 0, pools });
  }
  return out;
}
