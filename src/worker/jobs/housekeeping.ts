/**
 * Housekeeping (hourly): retention for time-series / bookkeeping tables and a
 * staleness report. Structural discovery data (assets, pools, evidence,
 * candidates) is never deleted here.
 */
import type { JobContext } from './context';

const HOUR = 3_600_000;
export const RETENTION = {
  rateWindows: 2 * HOUR,
  priceSeries: 26 * HOUR,
  discoveryEvents: 90 * 24 * HOUR,
};

export async function runHousekeeping(ctx: JobContext): Promise<Record<string, unknown>> {
  const { db } = ctx;
  const now = ctx.now();
  const staleCutoff = now - ctx.config.staleAfterMs;

  const [windows, dailyWindows, series, events] = await db.batch([
    db.prepare(`DELETE FROM rate_limit_windows WHERE window_start < ?1 AND provider NOT LIKE '%:day'`).bind(now - RETENTION.rateWindows),
    db.prepare(`DELETE FROM rate_limit_windows WHERE window_start < ?1 AND provider LIKE '%:day'`).bind(now - 3 * 86_400_000),
    db.prepare(`DELETE FROM price_series WHERE updated_at < ?1`).bind(now - RETENTION.priceSeries),
    db.prepare(`DELETE FROM discovery_events WHERE occurred_at < ?1`).bind(now - RETENTION.discoveryEvents),
  ]);

  // Stale market data is retained (last known values) and flagged at read time;
  // count it here so it shows up in logs and /api/status.
  const stale = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM pool_market_state s JOIN pools p ON p.network = s.network AND p.address = s.pool_address
       WHERE s.captured_at < ?1 AND COALESCE(s.volume_24h, 0) > 0`,
    )
    .bind(staleCutoff)
    .first<{ n: number }>();

  return {
    deletedRateWindows: (windows?.meta.changes ?? 0) + (dailyWindows?.meta.changes ?? 0),
    deletedPriceSeries: series?.meta.changes ?? 0,
    deletedEvents: events?.meta.changes ?? 0,
    staleActivePools: stale?.n ?? 0,
  };
}
