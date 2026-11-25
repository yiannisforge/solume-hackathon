/**
 * Published LP Score rankings: per DEX family and timeframe, the last COMPLETE percentile universe, replaced
 * atomically by the next complete one and served meanwhile (stale-while-revalidate), so a routine universe refresh,
 * a browser refresh or a restart never blanks the scores.
 *
 * A ranking is the whole universe at one instant: every scored pool's LpScore (with the inputs it was ranked on) and
 * the population size. Pool values (volume, fees, TVL) refresh on their own cadence and are never mixed into it: a
 * served score always carries the inputs it was ranked with, and rankedAt says when.
 *
 * Rankings are recomputed in the same step as each publication of pool state (core.ts publish()), so a served score
 * and the row beside it come from one snapshot. Retained lifetime: a ranking is served only while the pool rows it
 * was ranked from can still be shown — 15 minutes, the row lifetime (POOL_STALE_MAX_MS) — reading "refreshing" once
 * its rows are stale (> 60 s); Meteora's bucket timeframes additionally only while their bucket is the current or the
 * previous one (core.ts served()). Past it the ranking is expired: no score (LP SCORE —) and an honest "last ranked …"
 * reason — never a score that outlives the figures it was computed from.
 *
 * Scope: one ranking per DEX family (venue-relative). There is no cross-DEX ranking: a multi-DEX selection's BEST is
 * the highest of these venue scores (bestAmongVenues).
 */
import { POOL_STALE_MAX_MS, type Timeframe } from '../../shared/domain';
import { LP_VENUES, bestByAssetQuote, type BestPool, type LpFeeSource, type LpInput, type LpScore } from '../../shared/lp-score';
export type { LpRankingState, LpRankingStatus } from '../../shared/lp-score';
import type { QuoteKind } from '../../shared/eligibility';

export const LP_RETAIN_MS: Record<Timeframe, number> = {
  '5m': POOL_STALE_MAX_MS,
  '15m': POOL_STALE_MAX_MS,
  '30m': POOL_STALE_MAX_MS,
  '1h': POOL_STALE_MAX_MS,
  '6h': POOL_STALE_MAX_MS,
  '24h': POOL_STALE_MAX_MS,
};

/**
 * A new ranking is published only from a complete universe: on top of the live-coverage rule (core.ts), at most this
 * share of the family's on-chain tracked pools may still have the timeframe's window pending (warming / unverified),
 * so a restart's half-observed population can never replace a valid previous ranking.
 */
export const LP_PENDING_MAX = 0.1;


export interface RankedPool {
  address: string;
  dexId: string;
  assetMint: string;
  quote: QuoteKind | null;
  score: LpScore;
}

export interface LpRanking {
  tf: Timeframe;
  /** Scope: a DEX family (meteora | raydium | orca). */
  family: string;
  at: number;
  /**
   * Meteora bucket timeframes: the 5-minute bucket (boundary, unix s) whose history the inputs describe — the bucket
   * the rows showed when it was ranked. Absent for rolling windows (and in checkpoints of earlier versions).
   */
  bucket?: number;
  /** Percentile population (scoreable pools that traded); below the minimum no pool is scored. */
  universe: number;
  pools: RankedPool[];
}

/** A ranking with its lookups (built once per publish / restore, not per request). */
export interface PublishedRanking extends LpRanking {
  scores: Map<string, LpScore>;
  /** Best pool per asset and quote within this DEX family's own pools. */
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
    // The trading-consistency line travels with the score it was published with (same snapshot); it is not scored.
    if (s) pools.push({ address: p.address, dexId: p.dexId, assetMint: p.assetMint, quote: p.quote ?? null, score: p.activity ? { ...s, activity: p.activity } : s });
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
  bucket?: number;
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
  out[base] = { v: 1, tf: r.tf, family: r.family, at: r.at, ...(r.bucket !== undefined ? { bucket: r.bucket } : {}), universe: r.universe, chunks, mints, dexIds } satisfies StoredHead;
  return out;
}

/**
 * Stored keys that are not a DEX family's ranking: the cross-DEX checkpoints an earlier version kept ('overall-usdc',
 * 'meteora+orca-sol', …). Deleted after a restart, never restored.
 */
export function staleRankingKeys(keys: Iterable<string>): string[] {
  const venues: readonly string[] = LP_VENUES;
  return [...keys].filter((k) => k.startsWith(RANKING_PREFIX) && !venues.includes(k.slice(RANKING_PREFIX.length).split(':')[1] ?? ''));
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
            family: h.family,
            thin: row[16] === 1,
            window: row[17] ?? null,
          },
        });
      }
    }
    if (ok) out.push({ tf: h.tf as Timeframe, family: h.family, at: h.at, ...(typeof h.bucket === 'number' ? { bucket: h.bucket } : {}), universe: h.universe ?? 0, pools });
  }
  return out;
}
