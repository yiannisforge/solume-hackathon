/**
 * Read-side queries for the public API. Reads only Solume's own tables and maps
 * rows to the shared API types; no provider-specific data leaves this module
 * except through those types.
 */
import type {
  AssetListItem,
  AssetListResponse,
  CandidateListResponse,
  DexVolume,
  EvidenceView,
  FiltersResponse,
  PoolView,
  SourceStatusView,
  SparkPoint,
  StatusResponse,
  TransferFeeView,
} from '../../shared/api-types';
import { ASSET_TYPES, type AssetType, type Timeframe } from '../../shared/domain';
import type { AppConfig } from '../config';
import type { AssetRow, CandidateRow, EvidenceRow } from '../db/assets';
import { poolsForMints, type PoolWithStateRow } from '../db/pools';
import { listSyncStates, type SyncStateRow } from '../db/sync-state';
import { safeJsonParse } from '../lib/util';
import { JUPITER_MARKET_ID } from '../providers/market/jupiter-tokens';
import { isLiveMarket, sortPoolsForTimeframe } from '../services/aggregation';
import { dexDisplayName, displayPair, displaySymbol, isEligiblePool } from '../../shared/eligibility';
import { rowToPoolWithState } from '../services/summaries';
import { poolLinks } from './links';
import { likePattern, type AssetListQuery } from './schemas';

/** Eligible-pool summary columns (pool-level). */
interface SummaryColumns {
  computed_at: number | null;
  data_as_of: number | null;
  volume_5m: number | null;
  volume_1h: number | null;
  volume_6h: number | null;
  volume_24h: number | null;
  liquidity_usd: number | null;
  pool_count: number | null;
  dex_breakdown_json: string | null;
  sparkline_json: string | null;
  newest_pool_first_seen: number | null;
}
/** Headline token-level columns (Jupiter). */
interface TokenColumns {
  t_captured_at: number | null;
  t_price: number | null;
  t_vol_5m: number | null;
  t_vol_1h: number | null;
  t_vol_6h: number | null;
  t_vol_24h: number | null;
  t_chg_5m: number | null;
  t_chg_1h: number | null;
  t_chg_6h: number | null;
  t_chg_24h: number | null;
}
type AssetWithSummary = AssetRow & SummaryColumns & TokenColumns;

const TF_COL: Record<Timeframe, string> = { '5m': '5m', '1h': '1h', '6h': '6h', '24h': '24h' };

const ASSET_SELECT = `SELECT a.*, s.computed_at, s.data_as_of, s.volume_5m, s.volume_1h, s.volume_6h, s.volume_24h,
         s.liquidity_usd, s.pool_count, s.dex_breakdown_json, s.sparkline_json, s.newest_pool_first_seen,
         t.captured_at AS t_captured_at, t.price_usd AS t_price,
         t.volume_5m AS t_vol_5m, t.volume_1h AS t_vol_1h, t.volume_6h AS t_vol_6h, t.volume_24h AS t_vol_24h,
         t.change_5m AS t_chg_5m, t.change_1h AS t_chg_1h, t.change_6h AS t_chg_6h, t.change_24h AS t_chg_24h`;
const ASSET_FROM = `FROM assets a LEFT JOIN asset_market_summary s ON s.mint = a.mint LEFT JOIN token_market_state t ON t.mint = a.mint`;

function sortExpression(q: AssetListQuery): string {
  const tf = TF_COL[q.timeframe];
  const dir = q.direction === 'asc' ? 'ASC' : 'DESC';
  switch (q.sort) {
    case 'volume':
      return `COALESCE(t.volume_${tf}, 0) ${dir}, COALESCE(t.volume_24h, 0) DESC`;
    case 'change':
      return `t.change_${tf} ${dir} NULLS LAST`;
    case 'price':
      return `t.price_usd ${dir} NULLS LAST`;
    case 'liquidity':
      return `s.liquidity_usd ${dir} NULLS LAST`;
    case 'pools':
      return `COALESCE(s.pool_count, 0) ${dir}`;
    case 'symbol':
      return `a.symbol COLLATE NOCASE ${dir}`;
    case 'name':
      return `a.name COLLATE NOCASE ${dir}`;
    case 'first_seen':
      return `a.first_seen ${dir}`;
  }
}

export function mapTransferFee(r: AssetRow): TransferFeeView | null {
  if (r.transfer_fee_last_checked === null || r.transfer_fee_last_checked === undefined) return null;
  return {
    tokenProgram: (r.token_program as TransferFeeView['tokenProgram']) ?? null,
    hasTransferFee: r.has_transfer_fee === 1,
    currentBps: r.current_transfer_fee_bps ?? 0,
    maxFee: r.max_transfer_fee,
    pendingBps: r.pending_transfer_fee_bps,
    pendingEpoch: r.pending_transfer_fee_epoch,
    mutable: r.transfer_fee_config_authority_present === 1,
    extensions: safeJsonParse<string[]>(r.token_extensions, []),
    checkedAt: r.transfer_fee_last_checked,
  };
}

export function mapAssetItem(r: AssetWithSummary, tf: Timeframe, config: AppConfig, now: number): AssetListItem {
  const volumes = {
    '5m': r.t_vol_5m ?? 0,
    '1h': r.t_vol_1h ?? 0,
    '6h': r.t_vol_6h ?? 0,
    '24h': r.t_vol_24h ?? 0,
  } satisfies Record<Timeframe, number>;
  const changes: Record<Timeframe, number | null> = { '5m': r.t_chg_5m, '1h': r.t_chg_1h, '6h': r.t_chg_6h, '24h': r.t_chg_24h };
  const poolVolumes: Record<Timeframe, number> = { '5m': r.volume_5m ?? 0, '1h': r.volume_1h ?? 0, '6h': r.volume_6h ?? 0, '24h': r.volume_24h ?? 0 };
  const dexes = safeJsonParse<Partial<Record<Timeframe, DexVolume[]>>>(r.dex_breakdown_json, {})[tf] ?? [];
  const sparkline = safeJsonParse<Partial<Record<Timeframe, SparkPoint[]>>>(r.sparkline_json, {})[tf] ?? [];
  const poolCount = r.pool_count ?? 0;
  const headlineAsOf = r.t_captured_at ?? null;
  return {
    mint: r.mint,
    symbol: r.symbol,
    name: r.name,
    issuer: r.issuer,
    issuerId: r.issuer_id,
    assetType: r.asset_type,
    underlyingSymbol: r.underlying_symbol,
    underlyingName: r.underlying_name,
    status: r.verification_status,
    logoUrl: r.logo_url,
    priceUsd: r.t_price ?? null,
    priceChange: changes[tf],
    volume: volumes[tf],
    volumes,
    changes,
    headlineAsOf,
    poolVolume: poolVolumes[tf],
    liquidityUsd: r.liquidity_usd ?? null,
    poolCount,
    dexes,
    sparkline,
    transferFee: mapTransferFee(r),
    isNew: r.is_backfill === 0 && now - r.first_seen <= config.newBadgeMs,
    hasNewPool: r.newest_pool_first_seen !== null && now - r.newest_pool_first_seen <= config.newBadgeMs,
    firstSeen: r.first_seen,
    dataAsOf: headlineAsOf,
    stale: headlineAsOf !== null && now - headlineAsOf > config.staleAfterMs,
  };
}

/** Headline freshness = last successful Jupiter refresh. */
async function marketFreshness(db: D1Database, config: AppConfig, now: number) {
  const row = await db
    .prepare(`SELECT last_success FROM source_sync_state WHERE source_id = ?1`)
    .bind(JUPITER_MARKET_ID)
    .first<{ last_success: number | null }>();
  const asOf = row?.last_success ?? null;
  return { asOf, stale: asOf === null || now - asOf > config.staleAfterMs };
}

export async function listAssets(db: D1Database, q: AssetListQuery, config: AppConfig, now: number): Promise<AssetListResponse> {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (v: string | number) => {
    binds.push(v);
    return `?${binds.length}`;
  };
  const tf = TF_COL[q.timeframe];
  const esc = (v: string) => v.replace(/[\\%_]/g, (c) => `\\${c}`);

  const statuses = q.status.length > 0 ? q.status : ['verified', 'corroborated'];
  where.push(`a.verification_status IN (${statuses.map(bind).join(',')})`);
  // Default: only assets with at least one eligible SOL/USDC pool.
  if (q.markets === 'active') where.push(`COALESCE(s.pool_count, 0) > 0`);
  if (q.type.length > 0) where.push(`a.asset_type IN (${q.type.map(bind).join(',')})`);
  if (q.issuer.length > 0) where.push(`a.issuer_id IN (${q.issuer.map(bind).join(',')})`);
  if (q.dex.length > 0) where.push(`(${q.dex.map((d) => `s.dex_ids LIKE ${bind(`%,${esc(d)},%`)} ESCAPE '\\'`).join(' OR ')})`);
  if (q.fee === 'none') where.push(`COALESCE(a.current_transfer_fee_bps, 0) = 0`);
  if (q.fee === 'bearing') where.push(`COALESCE(a.current_transfer_fee_bps, 0) > 0`);
  if (q.new) {
    const since = bind(now - config.newBadgeMs);
    where.push(`((a.is_backfill = 0 AND a.first_seen >= ${since}) OR COALESCE(s.newest_pool_first_seen, 0) >= ${since})`);
  }
  if (q.search) {
    const p = bind(likePattern(q.search));
    const exact = bind(q.search);
    where.push(`(a.symbol LIKE ${p} ESCAPE '\\' OR a.name LIKE ${p} ESCAPE '\\' OR a.underlying_symbol LIKE ${p} ESCAPE '\\' OR a.mint = ${exact})`);
  }
  const from = `${ASSET_FROM} WHERE ${where.join(' AND ')}`;

  const [totals, rows, freshness] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(t.volume_${tf}), 0) AS v ${from}`).bind(...binds).first<{ n: number; v: number }>(),
    db
      .prepare(`${ASSET_SELECT} ${from} ORDER BY ${sortExpression(q)}, a.symbol COLLATE NOCASE ASC, a.mint ASC LIMIT ${q.limit} OFFSET ${q.offset}`)
      .bind(...binds)
      .all<AssetWithSummary>(),
    marketFreshness(db, config, now),
  ]);

  return {
    timeframe: q.timeframe,
    generatedAt: now,
    total: totals?.n ?? 0,
    totalVolume: totals?.v ?? 0,
    limit: q.limit,
    offset: q.offset,
    items: rows.results.map((r) => mapAssetItem(r, q.timeframe, config, now)),
    marketDataAsOf: freshness.asOf,
    marketDataStale: freshness.stale,
  };
}

export async function getAsset(db: D1Database, mint: string): Promise<AssetWithSummary | null> {
  return db.prepare(`${ASSET_SELECT} ${ASSET_FROM} WHERE a.mint = ?1`).bind(mint).first<AssetWithSummary>();
}

export async function getEvidence(db: D1Database, mint: string, labels: ReadonlyMap<string, string>): Promise<EvidenceView[]> {
  const { results } = await db
    .prepare(`SELECT * FROM verification_evidence WHERE asset_mint = ?1 ORDER BY CASE strength WHEN 'manual' THEN 0 WHEN 'first_party' THEN 1 WHEN 'third_party' THEN 2 ELSE 3 END, observed_at DESC`)
    .bind(mint)
    .all<EvidenceRow>();
  return results.map((e) => ({
    sourceId: e.source_id,
    sourceLabel: labels.get(e.source_id) ?? e.source_id,
    sourceType: e.source_type,
    strength: e.strength,
    evidenceType: e.evidence_type,
    reference: e.source_reference && /^https:\/\//.test(e.source_reference) ? e.source_reference : null,
    issuerId: e.issuer_id,
    firstObservedAt: e.first_observed_at,
    observedAt: e.observed_at,
  }));
}

export function mapPoolView(r: PoolWithStateRow, mint: string | null, config: AppConfig, now: number): PoolView {
  const s = r.state;
  const fee = safeJsonParse<{ baseFeePct?: number | null; maxFeePct?: number | null }>(r.fee_info, {});
  const assetIsQuote = mint !== null && r.quote_mint === mint && r.base_mint !== mint;
  const enrichment =
    r.enrichment_status === 'ok'
      ? {
          source: r.enrichment_source ?? 'unknown',
          poolType: r.pool_type,
          binStep: r.bin_step,
          baseFeePct: fee.baseFeePct ?? null,
          maxFeePct: fee.maxFeePct ?? null,
          summary: [r.pool_type, r.bin_step !== null ? `Bin ${r.bin_step}` : null, fee.baseFeePct != null ? `${fee.baseFeePct}% fee` : null]
            .filter(Boolean)
            .join(' · '),
        }
      : null;
  return {
    network: r.network,
    address: r.address,
    dexId: r.dex_id,
    dexName: dexDisplayName(r.dex_id, r.dex_name),
    name: r.name,
    baseMint: r.base_mint,
    quoteMint: r.quote_mint,
    baseSymbol: displaySymbol(r.base_mint, r.base_symbol),
    quoteSymbol: displaySymbol(r.quote_mint, r.quote_symbol),
    assetIsQuote,
    pair: displayPair({ baseMint: r.base_mint, quoteMint: r.quote_mint, baseSymbol: r.base_symbol, quoteSymbol: r.quote_symbol }, mint),
    quoteKind: (r.quote_kind as PoolView['quoteKind']) ?? null,
    volumes: {
      '5m': s?.volume_5m ?? null,
      '1h': s?.volume_1h ?? null,
      '6h': s?.volume_6h ?? null,
      '24h': s?.volume_24h ?? null,
    },
    priceUsd: s ? (assetIsQuote ? s.quote_price_usd : s.base_price_usd) : null,
    liquidityUsd: s?.liquidity_usd ?? null,
    poolCreatedAt: r.pool_created_at,
    firstSeen: r.first_seen,
    isNew: r.is_backfill === 0 && now - r.first_seen <= config.newBadgeMs,
    capturedAt: s?.captured_at ?? null,
    stale: s !== null && now - s.captured_at > config.staleAfterMs,
    enrichment,
    links: poolLinks(r.address, r.pool_type),
  };
}

export async function getAssetPools(db: D1Database, mint: string, tf: Timeframe, config: AppConfig, now: number) {
  const rows = (await poolsForMints(db, [mint])).filter((r) => isEligiblePool({ baseMint: r.base_mint, quoteMint: r.quote_mint, dexId: r.dex_id }, mint));
  const byKey = new Map(rows.map((r) => [`${r.network}:${r.address}`, r]));
  const sorted = sortPoolsForTimeframe(rows.map(rowToPoolWithState).filter(isLiveMarket), tf);
  const pools = sorted.map((p) => mapPoolView(byKey.get(`${p.network}:${p.address}`)!, mint, config, now));
  const totalVolume = pools.reduce((sum, p) => sum + (p.volumes[tf] ?? 0), 0);
  return { mint, timeframe: tf, totalVolume, pools };
}

export async function listCandidates(
  db: D1Database,
  q: { status: string[]; search?: string | undefined; limit: number; offset: number },
): Promise<CandidateListResponse> {
  const binds: (string | number)[] = [];
  const statuses = q.status.length > 0 ? q.status : ['candidate', 'review'];
  const where = [`status IN (${statuses.map((s) => (binds.push(s), `?${binds.length}`)).join(',')})`];
  if (q.search) {
    binds.push(likePattern(q.search));
    const p = `?${binds.length}`;
    binds.push(q.search);
    where.push(`(symbol LIKE ${p} ESCAPE '\\' OR name LIKE ${p} ESCAPE '\\' OR mint = ?${binds.length})`);
  }
  const sql = `FROM candidate_assets WHERE ${where.join(' AND ')}`;
  const [count, rows] = await Promise.all([
    db.prepare(`SELECT COUNT(*) AS n ${sql}`).bind(...binds).first<{ n: number }>(),
    db.prepare(`SELECT * ${sql} ORDER BY last_seen DESC, score DESC LIMIT ${q.limit} OFFSET ${q.offset}`).bind(...binds).all<CandidateRow>(),
  ]);
  return {
    total: count?.n ?? 0,
    items: rows.results.map((c) => ({
      mint: c.mint,
      symbol: c.symbol,
      name: c.name,
      firstSeen: c.first_seen,
      lastSeen: c.last_seen,
      sourceDex: c.source_dex,
      sourcePool: c.source_pool,
      reason: c.reason,
      score: c.score,
      status: c.status,
      evidence: safeJsonParse<unknown>(c.evidence_json, null),
    })),
  };
}

export async function listNew(db: D1Database, tf: Timeframe, config: AppConfig, now: number) {
  const since = now - config.newBadgeMs;
  const [assets, pools] = await Promise.all([
    db
      .prepare(
        `${ASSET_SELECT} ${ASSET_FROM}
         WHERE a.verification_status IN ('verified','corroborated') AND a.is_backfill = 0 AND a.first_seen >= ?1
         ORDER BY a.first_seen DESC LIMIT 100`,
      )
      .bind(since)
      .all<AssetWithSummary>(),
    db
      .prepare(
        `SELECT p.address, p.rwa_mint, a.symbol, a.name FROM pools p
         JOIN assets a ON a.mint = p.rwa_mint AND a.verification_status IN ('verified','corroborated')
         WHERE p.eligible = 1 AND p.is_backfill = 0 AND p.first_seen >= ?1 ORDER BY p.first_seen DESC LIMIT 100`,
      )
      .bind(since)
      .all<{ address: string; rwa_mint: string; symbol: string; name: string }>(),
  ]);

  const mints = [...new Set(pools.results.map((p) => p.rwa_mint))];
  const poolRows = mints.length > 0 ? await poolsForMints(db, mints) : [];
  const byAddress = new Map(poolRows.map((r) => [r.address, r]));
  return {
    thresholdHours: config.newBadgeMs / 3_600_000,
    assets: assets.results.map((r) => mapAssetItem(r, tf, config, now)),
    pools: pools.results
      .map((p) => {
        const row = byAddress.get(p.address);
        return row ? { pool: mapPoolView(row, p.rwa_mint, config, now), assetMint: p.rwa_mint, assetSymbol: p.symbol, assetName: p.name } : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null),
  };
}

export async function getFilters(db: D1Database): Promise<FiltersResponse> {
  const [issuers, types, dexes] = await db.batch([
    db.prepare(
      `SELECT a.issuer_id AS id, MAX(a.issuer) AS name, COUNT(*) AS count FROM assets a
       JOIN asset_market_summary s ON s.mint = a.mint AND s.pool_count > 0
       WHERE a.verification_status IN ('verified','corroborated') AND a.issuer_id IS NOT NULL
       GROUP BY a.issuer_id ORDER BY count DESC`,
    ),
    db.prepare(
      `SELECT a.asset_type AS id, COUNT(*) AS count FROM assets a
       JOIN asset_market_summary s ON s.mint = a.mint AND s.pool_count > 0
       WHERE a.verification_status IN ('verified','corroborated') GROUP BY a.asset_type ORDER BY count DESC`,
    ),
    db.prepare(
      `SELECT p.dex_id AS id, MAX(p.dex_name) AS name, COUNT(*) AS poolCount FROM pools p
       JOIN assets a ON a.mint = p.rwa_mint AND a.verification_status IN ('verified','corroborated')
       LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
       WHERE p.eligible = 1 AND (s.captured_at IS NULL OR COALESCE(s.liquidity_usd, 0) >= 100 OR COALESCE(s.volume_24h, 0) > 0)
       GROUP BY p.dex_id ORDER BY poolCount DESC`,
    ),
  ]);
  return {
    issuers: (issuers?.results ?? []) as FiltersResponse['issuers'],
    assetTypes: ((types?.results ?? []) as { id: string; count: number }[]).filter((t): t is { id: AssetType; count: number } =>
      (ASSET_TYPES as readonly string[]).includes(t.id),
    ),
    dexes: ((dexes?.results ?? []) as { id: string; name: string | null; poolCount: number }[]).map((d) => ({ ...d, name: dexDisplayName(d.id, d.name) })),
  };
}

function statusView(r: SyncStateRow): SourceStatusView {
  return {
    id: r.source_id,
    label: r.label ?? r.source_id,
    kind: r.kind,
    status: r.status,
    lastAttempt: r.last_attempt,
    lastSuccess: r.last_success,
    error: r.error,
    stats: safeJsonParse<Record<string, unknown> | null>(r.stats_json, null),
  };
}

export async function getStatus(db: D1Database, config: AppConfig, now: number): Promise<StatusResponse> {
  const [counts, states, freshness, oldest] = await Promise.all([
    db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM assets WHERE verification_status = 'verified') AS verified,
           (SELECT COUNT(*) FROM assets WHERE verification_status = 'corroborated') AS corroborated,
           (SELECT COUNT(*) FROM assets WHERE verification_status = 'rejected') AS rejected,
           (SELECT COUNT(*) FROM candidate_assets WHERE status IN ('candidate','review')) AS candidates,
           (SELECT COUNT(*) FROM pools WHERE eligible = 1) AS pools,
           (SELECT COUNT(*) FROM asset_market_summary WHERE pool_count > 0) AS assetsWithMarkets,
           (SELECT COUNT(DISTINCT dex_id) FROM pools WHERE eligible = 1) AS dexes`,
      )
      .first<StatusResponse['counts']>(),
    listSyncStates(db),
    marketFreshness(db, config, now),
    db
      .prepare(`SELECT MIN(captured_at) AS t FROM token_market_state WHERE COALESCE(volume_1h, 0) > 0`)
      .first<{ t: number | null }>(),
  ]);
  return {
    generatedAt: now,
    environment: config.environment,
    marketTier: config.market.tier,
    counts: counts ?? { verified: 0, corroborated: 0, rejected: 0, candidates: 0, pools: 0, assetsWithMarkets: 0, dexes: 0 },
    marketData: {
      lastSuccess: freshness.asOf,
      oldestActiveCapture: oldest?.t ?? null,
      stale: freshness.stale,
      staleAfterMinutes: config.staleAfterMs / 60_000,
    },
    sources: states.filter((s) => s.kind !== 'job').map(statusView),
    jobs: states.filter((s) => s.kind === 'job').map(statusView),
  };
}


/** Compact admitted-mint list for the browser's new-pool matching. */
export async function getUniverse(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT mint, symbol FROM assets WHERE verification_status IN ('verified','corroborated')`)
    .all<{ mint: string; symbol: string }>();
  return { count: results.length, assets: results.map((r) => [r.mint, r.symbol] as [string, string]) };
}
