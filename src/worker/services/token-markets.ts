/**
 * Token-level (headline) market state in D1: what the active token-market provider (GMGN or Jupiter) last reported per
 * asset, tagged with that provider, plus the price series behind the sparklines.
 *
 * Scheduled fetching happens in one place only — the LiveMarket object's token scheduler (live/token-scheduler.ts),
 * which persists its snapshots here (persistTokenSnapshots) and restores them after a restart (loadTokenSnapshots).
 * refreshTokenMarkets below is a one-shot fetch-and-store (tests, maintenance); no cron or request runs it.
 *
 * Price points for sparklines are appended only for assets that are actually trading, and a series is restarted when
 * the provider changes: points from two providers are never mixed in one trend.
 */
import type { SparkPoint } from '../../shared/api-types';
import { runBatched } from '../db/events';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { RateLimitedError } from '../lib/http';
import { errorMessage } from '../lib/log';
import { BudgetExhaustedError } from '../lib/rate-budget';
import { chunk, safeJsonParse, sleep } from '../lib/util';
import { JUPITER_MARKET_ID } from '../providers/market/jupiter-tokens';
import type { TokenMarketProvider, TokenMarketStats } from '../providers/market/types';
import type { JobContext } from '../jobs/context';
import { appendPoint } from './price-series';

export const TOKEN_REFRESH_MS = {
  active: 55_000,
  quiet: 5 * 60_000,
  dormant: 30 * 60_000,
} as const;

export function tokenTier(s: Pick<TokenMarketStats, 'volume'> | null): keyof typeof TOKEN_REFRESH_MS {
  if (!s) return 'dormant';
  if ((s.volume['1h'] ?? 0) > 0) return 'active';
  if ((s.volume['24h'] ?? 0) > 0) return 'quiet';
  return 'dormant';
}

/** Sparkline points are only worth writing for assets that trade. */
const SPARKLINE_MIN_24H_VOLUME = 100;

function stateStatement(db: D1Database, s: TokenMarketStats, source: string, nextAt: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO token_market_state (mint, captured_at, provider_updated_at, source, price_usd, liquidity_usd,
         volume_5m, volume_1h, volume_6h, volume_24h, change_5m, change_1h, change_6h, change_24h, next_refresh_at,
         volume_15m, volume_30m, change_15m, change_30m)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
       ON CONFLICT (mint) DO UPDATE SET captured_at = excluded.captured_at, provider_updated_at = excluded.provider_updated_at,
         source = excluded.source, price_usd = excluded.price_usd, liquidity_usd = excluded.liquidity_usd,
         volume_5m = excluded.volume_5m, volume_1h = excluded.volume_1h, volume_6h = excluded.volume_6h, volume_24h = excluded.volume_24h,
         change_5m = excluded.change_5m, change_1h = excluded.change_1h, change_6h = excluded.change_6h, change_24h = excluded.change_24h,
         next_refresh_at = excluded.next_refresh_at, volume_15m = excluded.volume_15m, volume_30m = excluded.volume_30m,
         change_15m = excluded.change_15m, change_30m = excluded.change_30m`,
    )
    .bind(
      s.mint,
      s.capturedAt,
      s.providerUpdatedAt,
      source,
      s.priceUsd,
      s.liquidityUsd,
      s.volume['5m'],
      s.volume['1h'],
      s.volume['6h'],
      s.volume['24h'],
      s.priceChange['5m'],
      s.priceChange['1h'],
      s.priceChange['6h'],
      s.priceChange['24h'],
      nextAt,
      s.volume['15m'],
      s.volume['30m'],
      s.priceChange['15m'],
      s.priceChange['30m'],
    );
}

/** A token the provider does not know: recorded (no price, no volume) so the check is not repeated at once. */
export function unknownToken(mint: string, capturedAt: number): TokenMarketStats {
  return {
    mint,
    capturedAt,
    providerUpdatedAt: null,
    priceUsd: null,
    liquidityUsd: null,
    volume: { '5m': 0, '15m': 0, '30m': 0, '1h': 0, '6h': 0, '24h': 0 },
    priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null },
  };
}

export interface TokenSnapshotWrite {
  mint: string;
  /** null = the provider does not know the token. */
  stats: TokenMarketStats | null;
  at: number;
  nextAt: number;
  /** false = the stored row already holds these values (the scheduler's heartbeat decides when it is rewritten anyway). */
  state?: boolean;
}

/**
 * Store the scheduler's latest snapshots (one row per token, tagged with the provider) and append the price points of
 * trading assets to their series. Only successful fetches reach here: a failed refresh never writes. A snapshot the
 * scheduler marked unchanged (`state: false`) is not rewritten; its price point is still appended.
 */
export async function persistTokenSnapshots(db: D1Database, rows: readonly TokenSnapshotWrite[], source: string): Promise<{ stored: number; skipped: number; sparklines: number }> {
  if (rows.length === 0) return { stored: 0, skipped: 0, sparklines: 0 };
  const changed = rows.filter((r) => r.state !== false);
  if (changed.length > 0) {
    await runBatched(
      db,
      // A provider with a fallback tags each snapshot with the source that served it; the row keeps that tag.
      changed.map((r) => stateStatement(db, r.stats ?? unknownToken(r.mint, r.at), r.stats?.source ?? source, r.nextAt)),
    );
  }
  const trading = rows.flatMap((r) => (r.stats && r.stats.priceUsd !== null && (r.stats.volume['24h'] ?? 0) >= SPARKLINE_MIN_24H_VOLUME ? [r.stats] : []));
  return { stored: changed.length, skipped: rows.length - changed.length, sparklines: await appendSparklines(db, trading, source) };
}

interface StoredTokenRow {
  mint: string;
  source: string;
  captured_at: number;
  provider_updated_at: number | null;
  price_usd: number | null;
  liquidity_usd: number | null;
  volume_5m: number | null;
  volume_15m: number | null;
  volume_30m: number | null;
  volume_1h: number | null;
  volume_6h: number | null;
  volume_24h: number | null;
  change_5m: number | null;
  change_15m: number | null;
  change_30m: number | null;
  change_1h: number | null;
  change_6h: number | null;
  change_24h: number | null;
}

/**
 * The last stored snapshot of every token from ONE provider (after a restart the scheduler serves these, with their
 * fetch time, until it refreshes them). Rows another provider wrote are never returned. null stats = unknown token.
 */
export async function loadTokenSnapshots(db: D1Database, source: string | readonly string[]): Promise<{ mint: string; at: number; stats: TokenMarketStats | null }[]> {
  // One provider's rows; for a provider with a fallback, its own and its fallback's (each snapshot keeps its source).
  const sources = typeof source === 'string' ? [source] : [...source];
  if (sources.length === 0) return [];
  const { results } = await db
    .prepare(
      `SELECT mint, source, captured_at, provider_updated_at, price_usd, liquidity_usd, volume_5m, volume_15m, volume_30m, volume_1h, volume_6h,
              volume_24h, change_5m, change_15m, change_30m, change_1h, change_6h, change_24h
         FROM token_market_state WHERE source IN (${sources.map((_, i) => `?${i + 1}`).join(', ')})`,
    )
    .bind(...sources)
    .all<StoredTokenRow>();
  return results.map((r) => ({
    mint: r.mint,
    at: r.captured_at,
    stats:
      r.price_usd === null
        ? null
        : {
            mint: r.mint,
            capturedAt: r.captured_at,
            providerUpdatedAt: r.provider_updated_at,
            priceUsd: r.price_usd,
            liquidityUsd: r.liquidity_usd,
            volume: { '5m': r.volume_5m, '15m': r.volume_15m, '30m': r.volume_30m, '1h': r.volume_1h, '6h': r.volume_6h, '24h': r.volume_24h },
            priceChange: { '5m': r.change_5m, '15m': r.change_15m, '30m': r.change_30m, '1h': r.change_1h, '6h': r.change_6h, '24h': r.change_24h },
            source: r.source,
          },
  }));
}

/**
 * The stored price series of ONE provider (the sparkline points: fine for the last 6 h, 15-minute buckets before), to
 * seed the in-memory price samples after a restart. A series stored before series were tagged is Jupiter's.
 */
export async function loadPriceSeries(db: D1Database, source: string): Promise<{ mint: string; points: SparkPoint[] }[]> {
  const { results } = await db.prepare(`SELECT mint, points_json, source FROM price_series`).all<{ mint: string; points_json: string; source: string | null }>();
  return results
    .filter((r) => r.source === source || (r.source === null && source === JUPITER_MARKET_ID))
    .map((r) => ({ mint: r.mint, points: safeJsonParse<SparkPoint[]>(r.points_json, []).filter((p) => Array.isArray(p) && p.length === 2) }));
}

/** The token-market universe: every verified asset, and whether it has pools (assets with markets come first). */
export async function loadTokenUniverse(db: D1Database): Promise<{ mint: string; hasPools: boolean }[]> {
  const { results } = await db
    .prepare(
      `SELECT a.mint, COALESCE(s.pool_count, 0) > 0 AS has_pools FROM assets a LEFT JOIN asset_market_summary s ON s.mint = a.mint
        WHERE a.verification_status IN ('verified', 'corroborated')`,
    )
    .all<{ mint: string; has_pools: number }>();
  return results.map((r) => ({ mint: r.mint, hasPools: r.has_pools === 1 }));
}

export interface TokenRefreshStats {
  calls: number;
  requested: number;
  updated: number;
  missing: number;
  sparklines: number;
  stopped: string | null;
}

/** One in-tick retry when the very first call is rate-limited (wall time, not CPU). */
const FIRST_CALL_RETRY_MS = 15_000;

export async function refreshTokenMarkets(
  ctx: JobContext,
  provider: TokenMarketProvider,
  maxCalls: number,
  opts: { retryDelayMs?: number } = {},
): Promise<TokenRefreshStats> {
  const retryDelayMs = opts.retryDelayMs ?? FIRST_CALL_RETRY_MS;
  let retried = false;
  const { db } = ctx;
  const now = ctx.now();
  const stats: TokenRefreshStats = { calls: 0, requested: 0, updated: 0, missing: 0, sparklines: 0, stopped: null };
  if (maxCalls <= 0) return stats;

  // Due assets: never fetched first, then the busiest, so a short budget goes to what matters.
  const { results: due } = await db
    .prepare(
      `SELECT a.mint FROM assets a
       LEFT JOIN token_market_state t ON t.mint = a.mint
       WHERE a.verification_status IN ('verified', 'corroborated') AND COALESCE(t.next_refresh_at, 0) <= ?1
       ORDER BY (t.mint IS NULL) DESC, COALESCE(t.volume_1h, 0) DESC, COALESCE(t.volume_24h, 0) DESC
       LIMIT ?2`,
    )
    .bind(now, maxCalls * provider.batchSize)
    .all<{ mint: string }>();

  for (const batch of chunk(due.map((d) => d.mint), provider.batchSize)) {
    let rows: TokenMarketStats[];
    try {
      try {
        rows = await provider.getTokenStats(batch);
      } catch (err) {
        if (!(err instanceof RateLimitedError) || stats.calls > 0 || retried || retryDelayMs <= 0) throw err;
        retried = true;
        ctx.log.info('jupiter.retry_after_429', { waitMs: retryDelayMs });
        await sleep(retryDelayMs);
        rows = await provider.getTokenStats(batch);
      }
      stats.calls++;
    } catch (err) {
      if (err instanceof BudgetExhaustedError) {
        stats.stopped = 'budget';
        break;
      }
      const limited = err instanceof RateLimitedError;
      stats.stopped = limited ? 'rate_limited' : 'error';
      ctx.log.warn('jupiter.refresh_failed', { error: errorMessage(err), afterCalls: stats.calls });
      // Keyless Jupiter quota is per egress IP, which Cloudflare shares, so an
      // occasional 429 is expected. If this tick already refreshed a batch the
      // source is working (the rest stays due for the next minute); only a tick
      // that refreshed nothing counts as a failure.
      if (stats.calls === 0 || !limited) {
        await recordFailure(db, provider.id, 'market_provider', provider.label, now, errorMessage(err), limited ? now + err.retryAfterMs : null);
      }
      break;
    }
    stats.requested += batch.length;
    const byMint = new Map(rows.map((r) => [r.mint, r]));
    const stmts: D1PreparedStatement[] = [];
    const sparkMints: TokenMarketStats[] = [];
    for (const mint of batch) {
      const s = byMint.get(mint);
      if (!s) {
        // Unknown to Jupiter: record the check so it is not re-requested every minute.
        stats.missing++;
        stmts.push(stateStatement(db, { ...unknownToken(mint, now), volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 } }, provider.id, now + TOKEN_REFRESH_MS.dormant));
        continue;
      }
      stmts.push(stateStatement(db, s, provider.id, now + TOKEN_REFRESH_MS[tokenTier(s)]));
      stats.updated++;
      if (s.priceUsd !== null && (s.volume['24h'] ?? 0) >= SPARKLINE_MIN_24H_VOLUME) sparkMints.push(s);
    }
    await runBatched(db, stmts);
    stats.sparklines += await appendSparklines(db, sparkMints, provider.id, now);
  }

  if (stats.calls > 0 && stats.stopped !== 'error') {
    await recordSuccess(db, provider.id, 'market_provider', provider.label, now, { ...stats });
  }
  return stats;
}

/**
 * Append headline prices to each asset's bounded series (the sparklines are drawn from it when a page is served). Each
 * point is stamped with its fetch time (`now`, else the snapshot's own); a series another provider started (or one
 * stored before series were tagged) is restarted, never extended.
 */
async function appendSparklines(db: D1Database, rows: TokenMarketStats[], source: string, now?: number): Promise<number> {
  if (rows.length === 0) return 0;
  let written = 0;
  for (const part of chunk(rows, 90)) {
    const ph = part.map((_, i) => `?${i + 1}`).join(',');
    const { results } = await db
      .prepare(`SELECT mint, points_json, source FROM price_series WHERE mint IN (${ph})`)
      .bind(...part.map((r) => r.mint))
      .all<{ mint: string; points_json: string; source: string | null }>();
    // A series stored before series were tagged (source NULL, migration 0011) was written by Jupiter — the only
    // provider before then — so Jupiter extends it; any other provider starts its own.
    const own = (r: { source: string | null }) => r.source === source || (r.source === null && source === JUPITER_MARKET_ID);
    const existing = new Map(results.filter(own).map((r) => [r.mint, safeJsonParse<SparkPoint[]>(r.points_json, [])]));
    const stmts: D1PreparedStatement[] = [];
    for (const r of part) {
      const at = now ?? r.capturedAt;
      const points = appendPoint(existing.get(r.mint) ?? [], at, r.priceUsd!, at);
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_series (mint, updated_at, points_json, source) VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (mint) DO UPDATE SET updated_at = excluded.updated_at, points_json = excluded.points_json, source = excluded.source`,
          )
          .bind(r.mint, at, JSON.stringify(points), source),
      );
      written++;
    }
    await runBatched(db, stmts);
  }
  return written;
}
