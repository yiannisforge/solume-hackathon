/**
 * Research capture: one compact row per mapped asset per 5-minute bucket, so the
 * token / underlying relationship can be studied quantitatively later (weekend
 * premiums, convergence paths, pool activity around divergence). Writes are
 * batched, bounded, idempotent (PRIMARY KEY (mint, bucket_at) + INSERT OR IGNORE)
 * and never allowed to fail the live Markets path.
 *
 * Sizing (measured: 89 mapped assets per bucket on 2026-10-26): 89 × 288 buckets/day
 * ≈ 26k rows/day, ≈ 0.8M rows/month, ≈ 300 MB/month at ~350 bytes/row including the
 * bucket index, so ≈ 900 MB at the 90-day steady state before SQLite / D1 overhead.
 * Workers Paid D1 allows 10 GB per database (5 GB of storage included, then metered)
 * and 50M rows written per month included, so this sits comfortably inside the limits.
 * Retention (default 90 days, UNDERLYING_RESEARCH_RETENTION_DAYS) is applied by
 * housekeeping in bounded deletes; nothing else in Solume is touched by that cleanup.
 */
import { runBatched } from '../db/events';

export const RESEARCH_BUCKET_MS = 5 * 60_000;
export const DEFAULT_RESEARCH_RETENTION_DAYS = 90;
/** Rows removed per housekeeping run (hourly): far above the steady-state ~1.2k/h, bounded all the same. */
export const RESEARCH_CLEANUP_LIMIT = 20_000;

export const bucketOf = (t: number): number => Math.floor(t / RESEARCH_BUCKET_MS) * RESEARCH_BUCKET_MS;

export interface ResearchRow {
  bucketAt: number;
  mint: string;
  capturedAt: number;
  symbol: string;
  issuerId: string | null;
  underlyingSymbol: string;
  refPrice: number | null;
  refAt: number | null;
  refKind: string | null;
  refFeed: string | null;
  session: string;
  tokenPrice: number | null;
  tokenAt: number | null;
  divergencePct: number | null;
  bestSolPool: string | null;
  bestUsdcPool: string | null;
  solTvl: number | null;
  usdcTvl: number | null;
  solVol1h: number | null;
  usdcVol1h: number | null;
  solVol24h: number | null;
  usdcVol24h: number | null;
  solFees1h: number | null;
  usdcFees1h: number | null;
  solLp1h: number | null;
  usdcLp1h: number | null;
  solVolTvl1h: number | null;
  usdcVolTvl1h: number | null;
  tokenVol1h: number | null;
  tokenVol24h: number | null;
  transferFeeBps: number | null;
  unavailable: string | null;
  /** Venue of best_sol_pool / best_usdc_pool (the headline Meteora score pool, or the highest-volume Meteora pool). */
  bestSolDex: string | null;
  bestUsdcDex: string | null;
  /** Best scoreable pool per venue and quote at capture time (each score relative to that venue's pools only). */
  venues: ResearchVenueRow[];
  /** Regular-market open of the snapshot's trading day (epoch ms) and the bucket's offset from it in minutes; null outside a trading day. */
  sessionOpenAt: number | null;
  minutesFromOpen: number | null;
  /** Σ live 1H volume / LP-attributable fees over the asset's eligible pools per venue (null when any active pool lacks the figure). */
  dexVol1h: Record<'meteora' | 'raydium' | 'orca', number | null>;
  dexFees1h: Record<'meteora' | 'raydium' | 'orca', number | null>;
}

export interface ResearchVenueRow {
  dex: string;
  quote: 'SOL' | 'USDC';
  pool: string;
  lp1h: number | null;
  tvl: number | null;
  vol1h: number | null;
  fees1h: number | null;
}

const COLUMNS = [
  'bucket_at', 'mint', 'captured_at', 'symbol', 'issuer_id', 'underlying_symbol',
  'ref_price', 'ref_at', 'ref_kind', 'ref_feed', 'session', 'token_price', 'token_at', 'divergence_pct',
  'best_sol_pool', 'best_usdc_pool', 'sol_tvl', 'usdc_tvl', 'sol_vol_1h', 'usdc_vol_1h', 'sol_vol_24h', 'usdc_vol_24h',
  'sol_fees_1h', 'usdc_fees_1h', 'sol_lp_1h', 'usdc_lp_1h', 'sol_vol_tvl_1h', 'usdc_vol_tvl_1h',
  'token_vol_1h', 'token_vol_24h', 'transfer_fee_bps', 'unavailable', 'best_sol_dex', 'best_usdc_dex',
  'session_open_at', 'minutes_from_open', 'dex_vol_1h_meteora', 'dex_vol_1h_raydium', 'dex_vol_1h_orca', 'dex_fees_1h_meteora', 'dex_fees_1h_raydium', 'dex_fees_1h_orca',
] as const;

export function researchInsert(db: D1Database, r: ResearchRow): D1PreparedStatement {
  const values = [
    r.bucketAt, r.mint, r.capturedAt, r.symbol, r.issuerId, r.underlyingSymbol,
    r.refPrice, r.refAt, r.refKind, r.refFeed, r.session, r.tokenPrice, r.tokenAt, r.divergencePct,
    r.bestSolPool, r.bestUsdcPool, r.solTvl, r.usdcTvl, r.solVol1h, r.usdcVol1h, r.solVol24h, r.usdcVol24h,
    r.solFees1h, r.usdcFees1h, r.solLp1h, r.usdcLp1h, r.solVolTvl1h, r.usdcVolTvl1h,
    r.tokenVol1h, r.tokenVol24h, r.transferFeeBps, r.unavailable, r.bestSolDex, r.bestUsdcDex,
    r.sessionOpenAt, r.minutesFromOpen, r.dexVol1h.meteora, r.dexVol1h.raydium, r.dexVol1h.orca, r.dexFees1h.meteora, r.dexFees1h.raydium, r.dexFees1h.orca,
  ];
  return db.prepare(`INSERT OR IGNORE INTO underlying_snapshots (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map((_, i) => `?${i + 1}`).join(', ')})`).bind(...values);
}

/** One row per (mint, bucket, venue, quote): the venue's best scoreable pool and its 1H figures. */
export function venueInsert(db: D1Database, r: ResearchRow, v: ResearchVenueRow): D1PreparedStatement {
  return db
    .prepare(`INSERT OR IGNORE INTO lp_venue_snapshots (bucket_at, mint, dex, quote, pool, lp_1h, tvl, vol_1h, fees_1h) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`)
    .bind(r.bucketAt, r.mint, v.dex, v.quote, v.pool, v.lp1h, v.tvl, v.vol1h, v.fees1h);
}

/** Store rows (idempotent per mint / bucket, and per venue / quote). Returns how many statements ran. */
export async function storeResearch(db: D1Database, rows: readonly ResearchRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  const stmts = rows.flatMap((r) => [researchInsert(db, r), ...r.venues.map((v) => venueInsert(db, r, v))]);
  await runBatched(db, stmts, 80);
  return stmts.length;
}

/** Bounded retention: delete at most `limit` rows older than `retentionMs`. Returns rows deleted. */
export async function pruneResearch(db: D1Database, now: number, retentionMs: number, limit = RESEARCH_CLEANUP_LIMIT): Promise<number> {
  const cutoff = bucketOf(now - retentionMs);
  const res = await db
    .prepare(`DELETE FROM underlying_snapshots WHERE (mint, bucket_at) IN (SELECT mint, bucket_at FROM underlying_snapshots WHERE bucket_at < ?1 ORDER BY bucket_at LIMIT ?2)`)
    .bind(cutoff, limit)
    .run();
  const venues = await db.prepare(`DELETE FROM lp_venue_snapshots WHERE rowid IN (SELECT rowid FROM lp_venue_snapshots WHERE bucket_at < ?1 ORDER BY bucket_at LIMIT ?2)`).bind(cutoff, limit).run();
  return (res.meta.changes ?? 0) + (venues.meta.changes ?? 0);
}

export async function researchStats(db: D1Database): Promise<{ rows: number; oldestBucket: number | null; newestBucket: number | null; mints: number }> {
  const row = await db.prepare(`SELECT COUNT(*) AS rows, MIN(bucket_at) AS oldest, MAX(bucket_at) AS newest, COUNT(DISTINCT mint) AS mints FROM underlying_snapshots`).first<{ rows: number; oldest: number | null; newest: number | null; mints: number }>();
  return { rows: row?.rows ?? 0, oldestBucket: row?.oldest ?? null, newestBucket: row?.newest ?? null, mints: row?.mints ?? 0 };
}
