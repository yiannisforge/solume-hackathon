/**
 * Token-level (headline) market refresh from the Jupiter Tokens API.
 *
 * Adaptive cadence keeps the ranking fresh without wasting calls or D1 writes:
 *   active  (traded in the last hour)        → every ~60 s
 *   quiet   (traded in 24h, not last hour)   → every 5 min
 *   dormant (no volume / unknown to Jupiter) → every 30 min
 * Requests are batched 100 mints per call. Price points for sparklines are
 * appended only for assets that are actually trading.
 */
import type { SparkPoint } from '../../shared/api-types';
import { runBatched } from '../db/events';
import { recordFailure, recordSuccess } from '../db/sync-state';
import { RateLimitedError } from '../lib/http';
import { errorMessage } from '../lib/log';
import { BudgetExhaustedError } from '../lib/rate-budget';
import { chunk, safeJsonParse, sleep } from '../lib/util';
import type { TokenMarketProvider, TokenMarketStats } from '../providers/market/jupiter-tokens';
import type { JobContext } from '../jobs/context';
import { allSparklines, appendPoint } from './price-series';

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
         volume_5m, volume_1h, volume_6h, volume_24h, change_5m, change_1h, change_6h, change_24h, next_refresh_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)
       ON CONFLICT (mint) DO UPDATE SET captured_at = excluded.captured_at, provider_updated_at = excluded.provider_updated_at,
         source = excluded.source, price_usd = excluded.price_usd, liquidity_usd = excluded.liquidity_usd,
         volume_5m = excluded.volume_5m, volume_1h = excluded.volume_1h, volume_6h = excluded.volume_6h, volume_24h = excluded.volume_24h,
         change_5m = excluded.change_5m, change_1h = excluded.change_1h, change_6h = excluded.change_6h, change_24h = excluded.change_24h,
         next_refresh_at = excluded.next_refresh_at`,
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
    );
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
        stmts.push(
          stateStatement(
            db,
            { mint, capturedAt: now, providerUpdatedAt: null, priceUsd: null, liquidityUsd: null, volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null } },
            provider.id,
            now + TOKEN_REFRESH_MS.dormant,
          ),
        );
        continue;
      }
      stmts.push(stateStatement(db, s, provider.id, now + TOKEN_REFRESH_MS[tokenTier(s)]));
      stats.updated++;
      if (s.priceUsd !== null && (s.volume['24h'] ?? 0) >= SPARKLINE_MIN_24H_VOLUME) sparkMints.push(s);
    }
    await runBatched(db, stmts);
    stats.sparklines += await appendSparklines(ctx, sparkMints, now);
  }

  if (stats.calls > 0 && stats.stopped !== 'error') {
    await recordSuccess(db, provider.id, 'market_provider', provider.label, now, { ...stats });
  }
  return stats;
}

/** Append headline prices to each asset's bounded series and refresh its sparkline. */
async function appendSparklines(ctx: JobContext, rows: TokenMarketStats[], now: number): Promise<number> {
  if (rows.length === 0) return 0;
  const { db } = ctx;
  let written = 0;
  for (const part of chunk(rows, 90)) {
    const ph = part.map((_, i) => `?${i + 1}`).join(',');
    const { results } = await db
      .prepare(`SELECT mint, points_json FROM price_series WHERE mint IN (${ph})`)
      .bind(...part.map((r) => r.mint))
      .all<{ mint: string; points_json: string }>();
    const existing = new Map(results.map((r) => [r.mint, safeJsonParse<SparkPoint[]>(r.points_json, [])]));
    const stmts: D1PreparedStatement[] = [];
    for (const r of part) {
      const points = appendPoint(existing.get(r.mint) ?? [], now, r.priceUsd!, now);
      stmts.push(
        db
          .prepare(
            `INSERT INTO price_series (mint, updated_at, points_json) VALUES (?1, ?2, ?3)
             ON CONFLICT (mint) DO UPDATE SET updated_at = excluded.updated_at, points_json = excluded.points_json`,
          )
          .bind(r.mint, now, JSON.stringify(points)),
      );
      // Sparkline lives on the summary row so the scanner reads one table.
      stmts.push(
        db
          .prepare(
            `INSERT INTO asset_market_summary (mint, computed_at, sparkline_json) VALUES (?1, ?2, ?3)
             ON CONFLICT (mint) DO UPDATE SET sparkline_json = excluded.sparkline_json`,
          )
          .bind(r.mint, now, JSON.stringify(allSparklines(points, now))),
      );
      written++;
    }
    await runBatched(db, stmts);
  }
  return written;
}
