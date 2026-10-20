/** Pool and pool-market-state persistence. */
import type { NormalizedPool } from '../providers/market/types';
import type { PoolEnrichment } from '../providers/dex/types';
import { chunk } from '../lib/util';

export type DiscoveredVia = 'new_pool_feed' | 'reconciliation' | 'presence_sweep';

export interface PoolRow {
  network: string;
  address: string;
  dex_id: string;
  dex_name: string | null;
  name: string | null;
  rwa_mint: string | null;
  base_mint: string;
  quote_mint: string;
  base_symbol: string | null;
  quote_symbol: string | null;
  pool_type: string | null;
  bin_step: number | null;
  fee_info: string | null;
  pool_created_at: number | null;
  first_seen: number;
  last_seen: number;
  discovered_via: string;
  is_backfill: number;
  enrichment_source: string | null;
  enrichment_status: string | null;
  enriched_at: number | null;
  enrichment_json: string | null;
  next_market_refresh_at: number;
  market_last_attempt_at: number | null;
  market_last_error: string | null;
  eligible: number;
  quote_kind: string | null;
}

export interface MarketStateRow {
  network: string;
  pool_address: string;
  captured_at: number;
  source: string;
  base_price_usd: number | null;
  quote_price_usd: number | null;
  volume_5m: number | null;
  volume_1h: number | null;
  volume_6h: number | null;
  volume_24h: number | null;
  change_5m: number | null;
  change_1h: number | null;
  change_6h: number | null;
  change_24h: number | null;
  liquidity_usd: number | null;
  fdv_usd: number | null;
  txns_json: string | null;
  fees_json: string | null;
}

export type PoolWithStateRow = PoolRow & { state: MarketStateRow | null };

/** Max bound parameters per D1 statement is 100; keep IN lists below that. */
const IN_CHUNK = 90;

export async function existingPoolAddresses(db: D1Database, network: string, addresses: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const part of chunk([...new Set(addresses)], IN_CHUNK)) {
    const placeholders = part.map((_, i) => `?${i + 2}`).join(',');
    const { results } = await db
      .prepare(`SELECT address FROM pools WHERE network = ?1 AND address IN (${placeholders})`)
      .bind(network, ...part)
      .all<{ address: string }>();
    for (const r of results) found.add(r.address);
  }
  return found;
}

export function poolUpsertStatement(
  db: D1Database,
  pool: NormalizedPool,
  rwaMint: string,
  via: DiscoveredVia,
  isBackfill: boolean,
  now: number,
  quoteKind: string,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO pools (network, address, dex_id, dex_name, name, rwa_mint, base_mint, quote_mint, base_symbol, quote_symbol,
                          pool_created_at, first_seen, last_seen, discovered_via, is_backfill, eligible, quote_kind)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?12, ?13, ?14, 1, ?15)
       ON CONFLICT (network, address) DO UPDATE SET
         last_seen = excluded.last_seen,
         eligible = 1,
         quote_kind = excluded.quote_kind,
         dex_name = COALESCE(excluded.dex_name, pools.dex_name),
         name = COALESCE(excluded.name, pools.name),
         base_symbol = CASE WHEN pools.base_mint = excluded.base_mint THEN COALESCE(excluded.base_symbol, pools.base_symbol)
                            WHEN pools.base_mint = excluded.quote_mint THEN COALESCE(excluded.quote_symbol, pools.base_symbol)
                            ELSE pools.base_symbol END,
         quote_symbol = CASE WHEN pools.quote_mint = excluded.quote_mint THEN COALESCE(excluded.quote_symbol, pools.quote_symbol)
                             WHEN pools.quote_mint = excluded.base_mint THEN COALESCE(excluded.base_symbol, pools.quote_symbol)
                             ELSE pools.quote_symbol END,
         pool_created_at = COALESCE(pools.pool_created_at, excluded.pool_created_at),
         rwa_mint = COALESCE(pools.rwa_mint, excluded.rwa_mint)
       -- Rescans see the same pools again: write only when something changed (or every
       -- 6 h to refresh last_seen). D1 bills every rewritten row and index entry.
       WHERE pools.last_seen < excluded.last_seen - 21600000 OR pools.eligible = 0
          OR pools.quote_kind IS NOT excluded.quote_kind
          OR (pools.pool_created_at IS NULL AND excluded.pool_created_at IS NOT NULL)
          OR (pools.dex_name IS NULL AND excluded.dex_name IS NOT NULL)
          OR (pools.rwa_mint IS NULL AND excluded.rwa_mint IS NOT NULL)
          OR (pools.base_mint = excluded.base_mint AND (pools.base_symbol IS NOT COALESCE(excluded.base_symbol, pools.base_symbol)
                                                    OR pools.quote_symbol IS NOT COALESCE(excluded.quote_symbol, pools.quote_symbol)))
          OR (pools.base_mint = excluded.quote_mint AND (pools.base_symbol IS NOT COALESCE(excluded.quote_symbol, pools.base_symbol)
                                                     OR pools.quote_symbol IS NOT COALESCE(excluded.base_symbol, pools.quote_symbol)))`,
    )
    .bind(
      pool.network,
      pool.address,
      pool.dexId,
      pool.dexName,
      pool.name,
      rwaMint,
      pool.base.mint,
      pool.quote.mint,
      pool.base.symbol,
      pool.quote.symbol,
      pool.poolCreatedAt,
      now,
      via,
      isBackfill ? 1 : 0,
      quoteKind,
    );
}

/**
 * Last known-good market state. Sources may list a pool's sides in either order
 * (Raydium "WSOL / MSFTx", Meteora "MSFTx / SOL"); values are stored in
 * the orientation of the stored pool row, so base/quote prices never swap.
 * Side-specific values that cannot be re-oriented (price change, buys/sells of
 * the base token) are dropped when a source's orientation differs.
 * Fees are pool-wide; a source without fee data keeps the previous figures
 * (each carries its own capture time).
 */
export function marketStateStatement(db: D1Database, pool: NormalizedPool): D1PreparedStatement | null {
  const m = pool.market;
  if (!m) return null;
  const fees = m.fees && Object.keys(m.fees).length > 0 ? JSON.stringify({ at: m.capturedAt, ...m.fees }) : null;
  return db
    .prepare(
      `INSERT INTO pool_market_state (network, pool_address, captured_at, source, base_price_usd, quote_price_usd,
         volume_5m, volume_1h, volume_6h, volume_24h, change_5m, change_1h, change_6h, change_24h,
         liquidity_usd, fdv_usd, txns_json, fees_json)
       SELECT ?1, ?2, ?3, ?4,
         CASE WHEN o.flipped THEN ?6 ELSE ?5 END, CASE WHEN o.flipped THEN ?5 ELSE ?6 END,
         ?7, ?8, ?9, ?10,
         CASE WHEN o.flipped THEN NULL ELSE ?11 END, CASE WHEN o.flipped THEN NULL ELSE ?12 END,
         CASE WHEN o.flipped THEN NULL ELSE ?13 END, CASE WHEN o.flipped THEN NULL ELSE ?14 END,
         ?15, ?16, CASE WHEN o.flipped THEN NULL ELSE ?17 END, ?18
       FROM (SELECT (SELECT base_mint FROM pools WHERE network = ?1 AND address = ?2) = ?19 AS flipped) o
       WHERE true
       ON CONFLICT (network, pool_address) DO UPDATE SET
         captured_at = excluded.captured_at, source = excluded.source,
         base_price_usd = excluded.base_price_usd, quote_price_usd = excluded.quote_price_usd,
         volume_5m = excluded.volume_5m, volume_1h = excluded.volume_1h, volume_6h = excluded.volume_6h, volume_24h = excluded.volume_24h,
         change_5m = excluded.change_5m, change_1h = excluded.change_1h, change_6h = excluded.change_6h, change_24h = excluded.change_24h,
         liquidity_usd = excluded.liquidity_usd, fdv_usd = excluded.fdv_usd, txns_json = excluded.txns_json,
         fees_json = COALESCE(excluded.fees_json, pool_market_state.fees_json)
       WHERE excluded.captured_at >= pool_market_state.captured_at`,
    )
    .bind(
      pool.network,
      pool.address,
      m.capturedAt,
      pool.source,
      m.basePriceUsd,
      m.quotePriceUsd,
      m.volume['5m'],
      m.volume['1h'],
      m.volume['6h'],
      m.volume['24h'],
      m.priceChange['5m'],
      m.priceChange['1h'],
      m.priceChange['6h'],
      m.priceChange['24h'],
      m.liquidityUsd,
      m.fdvUsd,
      m.transactions ? JSON.stringify(m.transactions) : null,
      fees,
      pool.base.mint === pool.quote.mint ? null : pool.quote.mint,
    );
}

/** Refresh-time identity update; symbols land on the side whose mint they belong to. */
export function poolIdentityStatement(db: D1Database, pool: NormalizedPool, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE pools SET dex_name = COALESCE(?3, dex_name),
         base_symbol = CASE WHEN base_mint = ?4 THEN COALESCE(?5, base_symbol) WHEN base_mint = ?6 THEN COALESCE(?7, base_symbol) ELSE base_symbol END,
         quote_symbol = CASE WHEN quote_mint = ?6 THEN COALESCE(?7, quote_symbol) WHEN quote_mint = ?4 THEN COALESCE(?5, quote_symbol) ELSE quote_symbol END,
         last_seen = ?8
       WHERE network = ?1 AND address = ?2`,
    )
    .bind(pool.network, pool.address, pool.dexName, pool.base.mint, pool.base.symbol, pool.quote.mint, pool.quote.symbol, now);
}

/** Fee-info fields with a value (nulls dropped), so a source omitting a field never erases it. */
export function presentFeeInfo(feeInfo: PoolEnrichment['feeInfo']): string {
  return JSON.stringify(Object.fromEntries(Object.entries(feeInfo ?? {}).filter(([, v]) => v !== null && v !== undefined)));
}

/**
 * Pool-type / fee configuration reported inline by a DEX-native source. Merged
 * into what is stored field by field (json_patch with nulls dropped; COALESCE
 * for type and bin step): a later answer that omits a field never erases valid
 * structural data. Written only when something changes, or every 6 h.
 */
export const SOURCE_ENRICHMENT_REFRESH_MS = 6 * 3_600_000;
export function sourceEnrichmentStatement(db: D1Database, network: string, address: string, e: PoolEnrichment, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE pools SET enrichment_source = ?3, enrichment_status = ?4, enriched_at = ?5,
         pool_type = COALESCE(?6, pool_type), bin_step = COALESCE(?7, bin_step),
         fee_info = json_patch(COALESCE(fee_info, '{}'), ?8), enrichment_json = ?9
       WHERE network = ?1 AND address = ?2
         AND (enriched_at IS NULL OR enriched_at < ?10 OR enrichment_status IS NOT 'ok'
              OR fee_info IS NOT json_patch(COALESCE(fee_info, '{}'), ?8)
              OR pool_type IS NOT COALESCE(?6, pool_type) OR bin_step IS NOT COALESCE(?7, bin_step))`,
    )
    .bind(
      network,
      address,
      e.source,
      e.status,
      now,
      e.poolType,
      e.binStep,
      presentFeeInfo(e.feeInfo),
      JSON.stringify(e.metadata),
      now - SOURCE_ENRICHMENT_REFRESH_MS,
    );
}

/** Schedule the next market refresh and record the attempt outcome (never touches market values). */
export function refreshScheduleStatement(
  db: D1Database,
  network: string,
  address: string,
  now: number,
  nextRefreshAt: number,
  error: string | null,
): D1PreparedStatement {
  return db
    .prepare(`UPDATE pools SET market_last_attempt_at = ?3, market_last_error = ?4, next_market_refresh_at = ?5 WHERE network = ?1 AND address = ?2`)
    .bind(network, address, now, error ? error.slice(0, 200) : null, nextRefreshAt);
}

export function enrichmentStatement(
  db: D1Database,
  network: string,
  address: string,
  enrichment: PoolEnrichment | { source: string; status: 'error'; error: string },
  now: number,
): D1PreparedStatement {
  if (enrichment.status === 'error') {
    return db
      .prepare(`UPDATE pools SET enrichment_source = ?3, enrichment_status = 'error', enriched_at = ?4, enrichment_json = ?5 WHERE network = ?1 AND address = ?2`)
      .bind(network, address, enrichment.source, now, JSON.stringify({ error: enrichment.error }));
  }
  return db
    .prepare(
      `UPDATE pools SET enrichment_source = ?3, enrichment_status = ?4, enriched_at = ?5, pool_type = ?6, bin_step = ?7,
         fee_info = ?8, enrichment_json = ?9 WHERE network = ?1 AND address = ?2`,
    )
    .bind(
      network,
      address,
      enrichment.source,
      enrichment.status,
      now,
      enrichment.poolType,
      enrichment.binStep,
      enrichment.feeInfo ? JSON.stringify(enrichment.feeInfo) : null,
      JSON.stringify(enrichment.metadata),
    );
}

/** Eligible pools (with latest state) trading any of `mints` against canonical USDC/WSOL. */
export async function poolsForMints(db: D1Database, mints: string[]): Promise<PoolWithStateRow[]> {
  const out = new Map<string, PoolWithStateRow>();
  for (const part of chunk([...new Set(mints)], 45)) {
    const ph = part.map((_, i) => `?${i + 1}`).join(',');
    const { results } = await db
      .prepare(
        `SELECT p.*, s.captured_at AS s_captured_at, s.source AS s_source, s.base_price_usd AS s_base_price_usd,
                s.quote_price_usd AS s_quote_price_usd, s.volume_5m AS s_volume_5m, s.volume_1h AS s_volume_1h,
                s.volume_6h AS s_volume_6h, s.volume_24h AS s_volume_24h, s.change_5m AS s_change_5m,
                s.change_1h AS s_change_1h, s.change_6h AS s_change_6h, s.change_24h AS s_change_24h,
                s.liquidity_usd AS s_liquidity_usd, s.fdv_usd AS s_fdv_usd, s.txns_json AS s_txns_json,
                s.fees_json AS s_fees_json
         FROM pools p
         LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
         WHERE p.eligible = 1 AND (p.base_mint IN (${ph}) OR p.quote_mint IN (${ph}))`,
      )
      .bind(...part)
      .all<Record<string, unknown>>();
    for (const r of results) {
      const row = splitPoolRow(r);
      out.set(`${row.network}:${row.address}`, row);
    }
  }
  return [...out.values()];
}

function splitPoolRow(r: Record<string, unknown>): PoolWithStateRow {
  const pool: Record<string, unknown> = {};
  const state: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k.startsWith('s_')) state[k.slice(2)] = v;
    else pool[k] = v;
  }
  const hasState = state['captured_at'] !== null && state['captured_at'] !== undefined;
  return {
    ...(pool as unknown as PoolRow),
    state: hasState ? ({ ...state, network: pool['network'], pool_address: pool['address'] } as unknown as MarketStateRow) : null,
  };
}
