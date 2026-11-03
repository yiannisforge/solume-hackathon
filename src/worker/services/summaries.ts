/**
 * Recompute materialised asset summaries (and append sparkline points) for a
 * set of assets after their pools changed.
 */
import { TIMEFRAMES, type Timeframe } from '../../shared/domain';
import type { SparkPoint } from '../../shared/api-types';
import { runBatched } from '../db/events';
import { poolsForMints, type PoolWithStateRow } from '../db/pools';
import { chunk, safeJsonParse } from '../lib/util';
import type { JobContext } from '../jobs/context';
import { computeAssetSummary, type AssetSummary, type PoolWithState } from './aggregation';
import { allSparklines } from './price-series';

export function rowToPoolWithState(r: PoolWithStateRow): PoolWithState {
  const s = r.state;
  return {
    network: r.network,
    address: r.address,
    dexId: r.dex_id,
    dexName: r.dex_name,
    baseMint: r.base_mint,
    quoteMint: r.quote_mint,
    firstSeen: r.first_seen,
    isBackfill: r.is_backfill === 1,
    poolCreatedAt: r.pool_created_at,
    state: s
      ? {
          capturedAt: s.captured_at,
          basePriceUsd: s.base_price_usd,
          quotePriceUsd: s.quote_price_usd,
          // 15M / 30M are live-only (Meteora history buckets): never stored, so absent here.
          volume: { '5m': s.volume_5m, '15m': null, '30m': null, '1h': s.volume_1h, '6h': s.volume_6h, '24h': s.volume_24h },
          change: { '5m': s.change_5m, '15m': null, '30m': null, '1h': s.change_1h, '6h': s.change_6h, '24h': s.change_24h },
          liquidityUsd: s.liquidity_usd,
        }
      : null,
  };
}

function summaryStatement(db: D1Database, s: AssetSummary, sparklines: Record<Timeframe, SparkPoint[]>): D1PreparedStatement {
  const vol = (tf: Timeframe) => Math.round(s.volume[tf] * 100) / 100;
  return db
    .prepare(
      `INSERT INTO asset_market_summary (mint, computed_at, data_as_of, price_usd, price_pool, change_5m, change_1h, change_6h, change_24h,
         volume_5m, volume_1h, volume_6h, volume_24h, liquidity_usd, pool_count, priced_pool_count, dex_ids, dex_breakdown_json,
         sparkline_json, newest_pool_first_seen)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20)
       ON CONFLICT (mint) DO UPDATE SET computed_at = excluded.computed_at, data_as_of = excluded.data_as_of,
         price_usd = excluded.price_usd, price_pool = excluded.price_pool, change_5m = excluded.change_5m,
         change_1h = excluded.change_1h, change_6h = excluded.change_6h, change_24h = excluded.change_24h,
         volume_5m = excluded.volume_5m, volume_1h = excluded.volume_1h, volume_6h = excluded.volume_6h,
         volume_24h = excluded.volume_24h, liquidity_usd = excluded.liquidity_usd, pool_count = excluded.pool_count,
         priced_pool_count = excluded.priced_pool_count, dex_ids = excluded.dex_ids,
         dex_breakdown_json = excluded.dex_breakdown_json, sparkline_json = excluded.sparkline_json,
         newest_pool_first_seen = excluded.newest_pool_first_seen`,
    )
    .bind(
      s.mint,
      s.computedAt,
      s.dataAsOf,
      s.priceUsd,
      s.pricePool,
      s.change['5m'],
      s.change['1h'],
      s.change['6h'],
      s.change['24h'],
      vol('5m'),
      vol('1h'),
      vol('6h'),
      vol('24h'),
      s.liquidityUsd,
      s.poolCount,
      s.pricedPoolCount,
      s.dexIds.length > 0 ? `,${s.dexIds.join(',')},` : '',
      JSON.stringify(Object.fromEntries(TIMEFRAMES.map((tf) => [tf, s.dexBreakdown[tf].slice(0, 8)]))),
      JSON.stringify(sparklines),
      s.newestPoolFirstSeen,
    );
}

/**
 * Recompute eligible-pool summaries. The sparkline is re-derived from the price
 * series (which the Jupiter token refresh maintains); this never appends points.
 */
export async function recomputeSummaries(ctx: JobContext, mints: Iterable<string>): Promise<number> {
  const { db } = ctx;
  const now = ctx.now();
  const list = [...new Set(mints)];
  let written = 0;
  for (const part of chunk(list, 40)) {
    const rows = await poolsForMints(db, part);
    const ph = part.map((_, i) => `?${i + 1}`).join(',');
    const { results: seriesRows } = await db
      .prepare(`SELECT mint, points_json FROM price_series WHERE mint IN (${ph})`)
      .bind(...part)
      .all<{ mint: string; points_json: string }>();
    const series = new Map(seriesRows.map((r) => [r.mint, safeJsonParse<SparkPoint[]>(r.points_json, [])]));
    const pools = rows.map(rowToPoolWithState);
    const stmts: D1PreparedStatement[] = [];

    for (const mint of part) {
      const summary = computeAssetSummary(mint, pools, now);
      stmts.push(summaryStatement(db, summary, allSparklines(series.get(mint) ?? [], now)));
      written++;
    }
    await runBatched(db, stmts);
  }
  return written;
}
