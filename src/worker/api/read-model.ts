/**
 * D1 read side: structure (assets, eligible pools, enrichment, evidence) plus
 * the background Jupiter values used only to rank and filter. Current market
 * values shown to users come from the live service (see live-view.ts).
 */
import type { CandidateListResponse, DexPresence, EvidenceView, FiltersResponse, SourceStatusView, SparkPoint, TransferFeeView } from '../../shared/api-types';
import { ASSET_TYPES, type AssetType, type Timeframe } from '../../shared/domain';
import { dexDisplayName, dexFamily, dexFamilySql } from '../../shared/eligibility';
import { QUOTE_KINDS, TRACKED_FAMILIES, isTrackedFamily, parseDexParam, parseQuoteParam, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import type { DexScope } from '../config';
import type { AssetRow, CandidateRow, EvidenceRow } from '../db/assets';
import type { PoolWithStateRow } from '../db/pools';
import { listSyncStates, type SyncStateRow } from '../db/sync-state';
import { safeJsonParse } from '../lib/util';
import { sparklineFor as seriesSparkline } from '../services/price-series';
import { likePattern, type AssetListQuery } from './schemas';

/** Background (D1) columns: ranking/filter only, never displayed as current values. */
export interface RankingColumns {
  pool_count: number | null;
  dex_ids: string | null;
  dex_breakdown_json: string | null;
  liquidity_usd: number | null;
  has_new_pool: number;
  t_price: number | null;
  /** When the stored token-market row was fetched (the sort-only fallback ignores short windows older than themselves). */
  t_at: number | null;
  /** The provider that wrote the stored row (only the active provider's rows are ever used). */
  t_source: string | null;
  t_vol_5m: number | null;
  t_vol_15m: number | null;
  t_vol_30m: number | null;
  t_vol_1h: number | null;
  t_vol_6h: number | null;
  t_vol_24h: number | null;
  t_chg_5m: number | null;
  t_chg_15m: number | null;
  t_chg_30m: number | null;
  t_chg_1h: number | null;
  t_chg_6h: number | null;
  t_chg_24h: number | null;
}
export type AssetWithRanking = AssetRow & RankingColumns;

const NEW_POOL_WINDOW_MS = 24 * 3_600_000;

/**
 * NEW POOL: the first eligible SOL/USDC pool ever observed for the asset on
 * that DEX (family), first seen — and, when known, created — within 24 h.
 * Pools found while backfilling history (an asset's or a source's first scan)
 * are history, never new. `since` is a server-computed integer.
 */
export function newPoolExistsSql(assetMintExpr: string, since: number): string {
  const s = Math.floor(since);
  return `EXISTS (SELECT 1 FROM pools n WHERE n.rwa_mint = ${assetMintExpr} AND n.eligible = 1 AND n.is_backfill = 0
      AND n.first_seen >= ${s} AND (n.pool_created_at IS NULL OR n.pool_created_at >= ${s})
      AND NOT EXISTS (SELECT 1 FROM pools o WHERE o.rwa_mint = n.rwa_mint AND o.eligible = 1 AND o.address <> n.address
        AND ${dexFamilySql('o.dex_id')} = ${dexFamilySql('n.dex_id')}
        AND (o.first_seen < n.first_seen OR (o.first_seen = n.first_seen AND o.address < n.address))))`;
}

/** Same rule in code, for one asset's eligible pools. Returns the addresses that are NEW. */
export function newPoolAddresses(pools: readonly Pick<PoolWithStateRow, 'address' | 'dex_id' | 'first_seen' | 'is_backfill' | 'pool_created_at'>[], now: number): Set<string> {
  const since = now - NEW_POOL_WINDOW_MS;
  const firstByFamily = new Map<string, (typeof pools)[number]>();
  for (const p of pools) {
    const fam = dexFamily(p.dex_id);
    const cur = firstByFamily.get(fam);
    if (!cur || p.first_seen < cur.first_seen || (p.first_seen === cur.first_seen && p.address < cur.address)) firstByFamily.set(fam, p);
  }
  const out = new Set<string>();
  for (const p of firstByFamily.values()) {
    if (p.is_backfill === 0 && p.first_seen >= since && (p.pool_created_at === null || p.pool_created_at >= since)) out.add(p.address);
  }
  return out;
}

function assetSelect(now: number): string {
  return `SELECT a.*, s.pool_count, s.dex_ids, s.dex_breakdown_json, s.liquidity_usd,
         ${newPoolExistsSql('a.mint', now - NEW_POOL_WINDOW_MS)} AS has_new_pool,
         t.price_usd AS t_price, t.captured_at AS t_at, t.source AS t_source,
         t.volume_5m AS t_vol_5m, t.volume_15m AS t_vol_15m, t.volume_30m AS t_vol_30m, t.volume_1h AS t_vol_1h, t.volume_6h AS t_vol_6h, t.volume_24h AS t_vol_24h,
         t.change_5m AS t_chg_5m, t.change_15m AS t_chg_15m, t.change_30m AS t_chg_30m, t.change_1h AS t_chg_1h, t.change_6h AS t_chg_6h, t.change_24h AS t_chg_24h`;
}
const ASSET_FROM = `FROM assets a LEFT JOIN asset_market_summary s ON s.mint = a.mint LEFT JOIN token_market_state t ON t.mint = a.mint`;

/**
 * "Has markets" for the Meteora-focused scanner: at least one eligible Meteora
 * (DLMM / DAMM v2) pool pairing the exact asset mint with canonical USDC or WSOL
 * that is displayable on its last stored refresh (liquidity ≥ $100 or any 24 h
 * volume; a pool never refreshed is given the benefit of the doubt). Pools on
 * Raydium, Orca, ZeroFi, Manifest or any other DEX do not count.
 */
export function hasTrackedPoolSql(assetMintExpr: string, families: readonly string[], quotes: readonly ('USDC' | 'SOL')[] = QUOTE_KINDS): string {
  const fams = (families.length > 0 ? families : TRACKED_FAMILIES).map((f) => `'${f.replace(/'/g, '')}'`).join(', ');
  const qs = (quotes.length > 0 ? quotes : QUOTE_KINDS).map((q) => `'${q}'`).join(', ');
  return `EXISTS (SELECT 1 FROM pools mp LEFT JOIN pool_market_state ms ON ms.network = mp.network AND ms.pool_address = mp.address
            WHERE mp.rwa_mint = ${assetMintExpr} AND mp.eligible = 1 AND ${dexFamilySql('mp.dex_id')} IN (${fams})
              AND mp.quote_kind IN (${qs})
              AND (ms.captured_at IS NULL OR COALESCE(ms.liquidity_usd, 0) >= 100 OR COALESCE(ms.volume_24h, 0) > 0 OR COALESCE(ms.volume_1h, 0) > 0))`;
}

/** Backwards-compatible name: an eligible, displayable Meteora pool (optionally of one quote). */
export function hasMeteoraPoolSql(assetMintExpr: string, quote?: 'USDC' | 'SOL'): string {
  return hasTrackedPoolSql(assetMintExpr, ['meteora'], quote ? [quote] : QUOTE_KINDS);
}

/** Upper bound on rows ranked per request ("include assets without pools" covers ~3,100). */
const MAX_RANKED_ROWS = 5_000;

/** The DEX families whose pools count as markets: the DEXes switched on (a sleeping DEX's pools are structure only). */
export function scopeFamilies(scope: DexScope): TrackedFamily[] {
  return [...scope.dexes];
}

/** Meteora only (the default for callers that pass no scope). */
export const METEORA_SCOPE: DexScope = { liveDexScope: 'meteora', dexes: ['meteora'] };

/**
 * "Has markets" for the product scope and the reader's selection: an eligible, displayable pool on a selected tracked
 * DEX quoted in a selected currency. With every DEX and both quotes selected (the default) that is Solume's full
 * tracked universe; LIVE_DEX_SCOPE=all additionally counts any eligible pool when nothing is narrowed.
 */
export function hasMarketsSql(scope: DexScope, assetMintExpr: string, summaryAlias = 's', dexes?: readonly TrackedFamily[], quotes?: readonly QuoteKind[]): string {
  const allowed = scopeFamilies(scope);
  const families = dexes ? allowed.filter((f) => dexes.includes(f)) : allowed;
  const qs = quotes ?? QUOTE_KINDS;
  const narrowed = (dexes !== undefined && families.length < allowed.length) || qs.length < QUOTE_KINDS.length;
  // Every DEX counted only while every tracked DEX is switched on (a sleeping DEX's pools never make an asset "active").
  if (scope.liveDexScope === 'all' && !narrowed && allowed.length === TRACKED_FAMILIES.length) return `COALESCE(${summaryAlias}.pool_count, 0) > 0`;
  // A selection outside the scope (e.g. Raydium under LIVE_DEX_SCOPE=meteora) can match nothing rather than everything.
  if (families.length === 0) return '0';
  return hasTrackedPoolSql(assetMintExpr, families, qs);
}

/** All assets matching the filters (unsorted; ranking happens with live values). */
export async function matchingAssets(db: D1Database, q: AssetListQuery, now: number, scope: DexScope = METEORA_SCOPE): Promise<AssetWithRanking[]> {
  const where: string[] = [];
  const binds: (string | number)[] = [];
  const bind = (v: string | number) => {
    binds.push(v);
    return `?${binds.length}`;
  };
  const statuses = q.status.length > 0 ? q.status : ['verified', 'corroborated'];
  where.push(`a.verification_status IN (${statuses.map(bind).join(',')})`);
  // Default ("Include assets without matching pools" off): only assets with at least one eligible pool on a selected
  // tracked DEX in a selected quote, so counts and pages describe exactly what the cards can show.
  const dexes = parseDexParam(q.dex.join(','), scope.dexes);
  const quotes = parseQuoteParam(q.quote.join(','));
  if (q.markets === 'active') where.push(hasMarketsSql(scope, 'a.mint', 's', dexes, quotes));
  if (q.type.length > 0) where.push(`a.asset_type IN (${q.type.map(bind).join(',')})`);
  if (q.issuer.length > 0) where.push(`a.issuer_id IN (${q.issuer.map(bind).join(',')})`);
  if (q.fee === 'none') where.push(`COALESCE(a.current_transfer_fee_bps, 0) = 0`);
  if (q.fee === 'bearing') where.push(`COALESCE(a.current_transfer_fee_bps, 0) > 0`);
  if (q.new) {
    const since = now - NEW_POOL_WINDOW_MS;
    where.push(`((a.is_backfill = 0 AND a.first_seen >= ${bind(since)}) OR ${newPoolExistsSql('a.mint', since)})`);
  }
  if (q.search) {
    const p = bind(likePattern(q.search));
    const exact = bind(q.search);
    where.push(`(a.symbol LIKE ${p} ESCAPE '\\' OR a.name LIKE ${p} ESCAPE '\\' OR a.underlying_symbol LIKE ${p} ESCAPE '\\' OR a.mint = ${exact})`);
  }
  const { results } = await db
    .prepare(`${assetSelect(now)} ${ASSET_FROM} WHERE ${where.join(' AND ')} LIMIT ${MAX_RANKED_ROWS}`)
    .bind(...binds)
    .all<AssetWithRanking>();
  return results;
}

export async function getAsset(db: D1Database, mint: string, now: number): Promise<AssetWithRanking | null> {
  return db.prepare(`${assetSelect(now)} ${ASSET_FROM} WHERE a.mint = ?1`).bind(mint).first<AssetWithRanking>();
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

/** Structural DEX presence from the summary (names and pool counts, no volumes). */
export function dexPresence(r: RankingColumns): DexPresence[] {
  const breakdown = safeJsonParse<Partial<Record<Timeframe, { dexId: string; dexName: string; poolCount: number }[]>>>(r.dex_breakdown_json, {});
  return (breakdown['24h'] ?? []).map((d) => ({ dexId: d.dexId, dexName: dexDisplayName(d.dexId, d.dexName), poolCount: d.poolCount }));
}

/**
 * The price trend of each listed asset at `tf`: the stored price series (the token schedule appends a point per
 * refresh) windowed to the last `tf` before `now`, so a series that stops growing empties out with time rather than
 * showing an old line as current. One primary-key lookup per asset of the page.
 */
export async function sparklinesFor(db: D1Database, mints: readonly string[], tf: Timeframe, now: number): Promise<Map<string, SparkPoint[]>> {
  const out = new Map<string, SparkPoint[]>();
  if (mints.length === 0) return out;
  const ph = mints.map((_, i) => `?${i + 1}`).join(',');
  const { results } = await db
    .prepare(`SELECT mint, points_json FROM price_series WHERE mint IN (${ph})`)
    .bind(...mints)
    .all<{ mint: string; points_json: string }>();
  for (const r of results) out.set(r.mint, seriesSparkline(safeJsonParse<SparkPoint[]>(r.points_json, []), tf, now));
  return out;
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

export async function getFilters(db: D1Database, scope: DexScope = METEORA_SCOPE): Promise<FiltersResponse> {
  const has = hasMarketsSql(scope, 'a.mint');
  const [issuers, types, dexes] = await db.batch([
    db.prepare(
      `SELECT a.issuer_id AS id, MAX(a.issuer) AS name, COUNT(*) AS count FROM assets a LEFT JOIN asset_market_summary s ON s.mint = a.mint
       WHERE a.verification_status IN ('verified','corroborated') AND a.issuer_id IS NOT NULL AND ${has}
       GROUP BY a.issuer_id ORDER BY count DESC`,
    ),
    db.prepare(
      `SELECT a.asset_type AS id, COUNT(*) AS count FROM assets a LEFT JOIN asset_market_summary s ON s.mint = a.mint
       WHERE a.verification_status IN ('verified','corroborated') AND ${has} GROUP BY a.asset_type ORDER BY count DESC`,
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
    dexes: ((dexes?.results ?? []) as { id: string; name: string | null; poolCount: number }[])
      .filter((d) => !isTrackedFamily(dexFamily(d.id)) || (scope.dexes as readonly string[]).includes(dexFamily(d.id)))
      .map((d) => ({ ...d, name: dexDisplayName(d.id, d.name) })),
  };
}

export function statusView(r: SyncStateRow): SourceStatusView {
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

export async function getStatusBase(db: D1Database) {
  const [counts, states, tracked] = await Promise.all([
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
      .first<{ verified: number; corroborated: number; rejected: number; candidates: number; pools: number; assetsWithMarkets: number; dexes: number }>(),
    listSyncStates(db),
    db
      .prepare(
        `SELECT s.mint FROM asset_market_summary s JOIN assets a ON a.mint = s.mint
         LEFT JOIN token_market_state t ON t.mint = s.mint
         WHERE s.pool_count > 0 AND a.verification_status IN ('verified','corroborated')
         ORDER BY COALESCE(t.volume_24h, 0) DESC LIMIT 400`,
      )
      .all<{ mint: string }>(),
  ]);
  return {
    counts: counts ?? { verified: 0, corroborated: 0, rejected: 0, candidates: 0, pools: 0, assetsWithMarkets: 0, dexes: 0 },
    states,
    trackedMints: tracked.results.map((r) => r.mint),
  };
}
