/** Assets, verification evidence and candidates. */
import type { AssetStatus, AssetType, CandidateStatus } from '../../shared/domain';
import { chunk, safeJsonParse } from '../lib/util';
import type { EvidenceInput } from '../services/verification';

export interface AssetRow {
  mint: string;
  symbol: string;
  name: string;
  issuer: string | null;
  issuer_id: string | null;
  asset_type: AssetType;
  underlying_symbol: string | null;
  underlying_name: string | null;
  isin: string | null;
  logo_url: string | null;
  verification_status: AssetStatus;
  verification_source: string | null;
  verification_evidence: string | null;
  status_override: AssetStatus | null;
  status_override_reason: string | null;
  first_seen: number;
  last_seen: number;
  verified_at: number | null;
  is_backfill: number;
  listing_active: number;
  market_hint_usd: number | null;
  has_markets: number;
  presence_checked_at: number | null;
  next_presence_check_at: number;
  pools_reconciled_at: number | null;
  next_reconcile_at: number;
  metadata_json: string | null;
  token_program: string | null;
  has_transfer_fee: number | null;
  current_transfer_fee_bps: number | null;
  max_transfer_fee: string | null;
  pending_transfer_fee_bps: number | null;
  pending_transfer_fee_epoch: number | null;
  transfer_fee_config_authority_present: number | null;
  transfer_fee_last_checked: number | null;
  token_extensions: string | null;
  free_pool_sync_at: number | null;
}

export interface EvidenceRow {
  id: number;
  asset_mint: string;
  source_id: string;
  source_type: string;
  strength: EvidenceInput['strength'];
  evidence_type: string;
  source_reference: string | null;
  issuer_id: string | null;
  first_observed_at: number;
  observed_at: number;
  metadata_json: string | null;
}

export interface CandidateRow {
  mint: string;
  symbol: string | null;
  name: string | null;
  first_seen: number;
  last_seen: number;
  source_pool: string | null;
  source_dex: string | null;
  reason: string;
  score: number;
  evidence_json: string | null;
  status: CandidateStatus;
  status_note: string | null;
  status_changed_at: number | null;
}

const IN_CHUNK = 90;

async function selectIn<T>(db: D1Database, sqlPrefix: string, values: string[], suffix = ''): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunk([...new Set(values)], IN_CHUNK)) {
    const ph = part.map((_, i) => `?${i + 1}`).join(',');
    const { results } = await db.prepare(`${sqlPrefix} (${ph}) ${suffix}`).bind(...part).all<T>();
    out.push(...results);
  }
  return out;
}

export async function assetsByMints(db: D1Database, mints: string[]): Promise<Map<string, AssetRow>> {
  const rows = await selectIn<AssetRow>(db, `SELECT * FROM assets WHERE mint IN`, mints);
  return new Map(rows.map((r) => [r.mint, r]));
}

/** Admitted (verified / corroborated) assets among `mints`. */
export async function admittedAssetsByMints(db: D1Database, mints: string[]): Promise<Map<string, AssetRow>> {
  const rows = await selectIn<AssetRow>(db, `SELECT * FROM assets WHERE mint IN`, mints, `AND verification_status IN ('verified','corroborated')`);
  return new Map(rows.map((r) => [r.mint, r]));
}

export async function evidenceByMints(db: D1Database, mints: string[]): Promise<Map<string, EvidenceRow[]>> {
  const rows = await selectIn<EvidenceRow>(db, `SELECT * FROM verification_evidence WHERE asset_mint IN`, mints);
  const map = new Map<string, EvidenceRow[]>();
  for (const r of rows) {
    const list = map.get(r.asset_mint) ?? [];
    list.push(r);
    map.set(r.asset_mint, list);
  }
  return map;
}

export async function evidenceForSource(db: D1Database, sourceId: string): Promise<Map<string, EvidenceRow>> {
  const { results } = await db
    .prepare(`SELECT * FROM verification_evidence WHERE source_id = ?1 AND evidence_type = 'exact_mint_listing'`)
    .bind(sourceId)
    .all<EvidenceRow>();
  return new Map(results.map((r) => [r.asset_mint, r]));
}

export interface EvidenceWrite {
  mint: string;
  sourceId: string;
  sourceType: string;
  strength: EvidenceInput['strength'];
  evidenceType: string;
  reference: string | null;
  issuerId: string | null;
  metadata: Record<string, unknown>;
}

export function evidenceUpsertStatement(db: D1Database, e: EvidenceWrite, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO verification_evidence (asset_mint, source_id, source_type, strength, evidence_type, source_reference, issuer_id,
                                          first_observed_at, observed_at, metadata_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8, ?9)
       ON CONFLICT (asset_mint, source_id, evidence_type) DO UPDATE SET
         source_type = excluded.source_type, strength = excluded.strength, source_reference = excluded.source_reference,
         issuer_id = excluded.issuer_id, observed_at = excluded.observed_at, metadata_json = excluded.metadata_json`,
    )
    .bind(e.mint, e.sourceId, e.sourceType, e.strength, e.evidenceType, e.reference, e.issuerId, now, JSON.stringify(e.metadata));
}

export interface AssetProfile {
  mint: string;
  symbol: string;
  name: string;
  issuerName: string | null;
  issuerId: string | null;
  assetType: AssetType;
  underlyingSymbol: string | null;
  underlyingName: string | null;
  isin: string | null;
  logoUrl: string | null;
  listingActive: boolean;
  marketHintUsd: number | null;
  metadata: Record<string, unknown>;
}

export function assetInsertStatement(
  db: D1Database,
  p: AssetProfile,
  status: AssetStatus,
  source: string | null,
  evidenceSummary: Record<string, unknown>,
  isBackfill: boolean,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO assets (mint, symbol, name, issuer, issuer_id, asset_type, underlying_symbol, underlying_name, isin, logo_url,
                           verification_status, verification_source, verification_evidence, first_seen, last_seen, verified_at,
                           is_backfill, listing_active, market_hint_usd, metadata_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?14, ?15, ?16, ?17, ?18)
       ON CONFLICT (mint) DO NOTHING`,
    )
    .bind(
      p.mint,
      p.symbol,
      p.name,
      p.issuerName,
      p.issuerId,
      p.assetType,
      p.underlyingSymbol,
      p.underlyingName,
      p.isin,
      p.logoUrl,
      status,
      source,
      JSON.stringify(evidenceSummary),
      now,
      isBackfill ? 1 : 0,
      p.listingActive ? 1 : 0,
      p.marketHintUsd,
      JSON.stringify(p.metadata),
    );
}

export function assetUpdateStatement(
  db: D1Database,
  p: AssetProfile,
  status: AssetStatus,
  source: string | null,
  evidenceSummary: Record<string, unknown>,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE assets SET symbol = ?2, name = ?3, issuer = ?4, issuer_id = ?5, asset_type = ?6, underlying_symbol = ?7,
         underlying_name = ?8, isin = COALESCE(?9, isin), logo_url = COALESCE(?10, logo_url), verification_status = ?11,
         verification_source = ?12, verification_evidence = ?13, last_seen = ?14,
         verified_at = CASE WHEN verification_status <> ?11 THEN ?14 ELSE verified_at END,
         listing_active = ?15, market_hint_usd = COALESCE(?16, market_hint_usd), metadata_json = ?17
       WHERE mint = ?1`,
    )
    .bind(
      p.mint,
      p.symbol,
      p.name,
      p.issuerName,
      p.issuerId,
      p.assetType,
      p.underlyingSymbol,
      p.underlyingName,
      p.isin,
      p.logoUrl,
      status,
      source,
      JSON.stringify(evidenceSummary),
      now,
      p.listingActive ? 1 : 0,
      p.marketHintUsd,
      JSON.stringify(p.metadata),
    );
}

/**
 * Whether the stored row already holds everything assetUpdateStatement would write, so re-evaluating re-observed
 * (unchanged) evidence rewrites nothing. Not compared: last_seen (touchAssetsLastSeen keeps it current), the evidence
 * summary's observedAt and the metadata's `sources` (which adapters happened to list the mint in this run) — no code
 * reads either, and both differ from run to run without any change to the asset.
 */
export function assetRowUnchanged(existing: AssetRow, p: AssetProfile, status: AssetStatus, source: string | null, evidenceSummary: Record<string, unknown>): boolean {
  const same = (a: unknown, b: unknown) => (a ?? null) === (b ?? null);
  // COALESCE(?, column): a null leaves the stored value in place.
  const coalesced = (next: unknown, stored: unknown) => next === null || next === undefined || next === stored;
  const without = (o: Record<string, unknown>, key: string) => JSON.stringify(Object.fromEntries(Object.entries(o).filter(([k]) => k !== key)));
  return (
    same(p.symbol, existing.symbol) &&
    same(p.name, existing.name) &&
    same(p.issuerName, existing.issuer) &&
    same(p.issuerId, existing.issuer_id) &&
    same(p.assetType, existing.asset_type) &&
    same(p.underlyingSymbol, existing.underlying_symbol) &&
    same(p.underlyingName, existing.underlying_name) &&
    coalesced(p.isin, existing.isin) &&
    coalesced(p.logoUrl, existing.logo_url) &&
    same(status, existing.verification_status) &&
    same(source, existing.verification_source) &&
    (p.listingActive ? 1 : 0) === existing.listing_active &&
    coalesced(p.marketHintUsd, existing.market_hint_usd) &&
    without(evidenceSummary, 'observedAt') === without(safeJsonParse<Record<string, unknown>>(existing.verification_evidence, {}), 'observedAt') &&
    without(p.metadata, 'sources') === without(safeJsonParse<Record<string, unknown>>(existing.metadata_json, {}), 'sources')
  );
}

export async function touchAssetsLastSeen(db: D1Database, mints: string[], now: number, olderThan: number): Promise<void> {
  const stmts = chunk(mints, IN_CHUNK - 2).map((part) => {
    const ph = part.map((_, i) => `?${i + 3}`).join(',');
    return db.prepare(`UPDATE assets SET last_seen = ?1 WHERE last_seen < ?2 AND mint IN (${ph})`).bind(now, olderThan, ...part);
  });
  for (const group of chunk(stmts, 50)) if (group.length > 0) await db.batch(group);
}

export async function candidatesByMints(db: D1Database, mints: string[]): Promise<Map<string, CandidateRow>> {
  const rows = await selectIn<CandidateRow>(db, `SELECT * FROM candidate_assets WHERE mint IN`, mints);
  return new Map(rows.map((r) => [r.mint, r]));
}

export interface CandidateWrite {
  mint: string;
  symbol: string | null;
  name: string | null;
  sourcePool: string | null;
  sourceDex: string | null;
  reason: string;
  score: number;
  evidence: Record<string, unknown>;
}

export function candidateUpsertStatement(db: D1Database, c: CandidateWrite, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO candidate_assets (mint, symbol, name, first_seen, last_seen, source_pool, source_dex, reason, score, evidence_json, status)
       VALUES (?1, ?2, ?3, ?4, ?4, ?5, ?6, ?7, ?8, ?9, 'candidate')
       ON CONFLICT (mint) DO UPDATE SET
         last_seen = excluded.last_seen,
         symbol = COALESCE(candidate_assets.symbol, excluded.symbol),
         name = COALESCE(candidate_assets.name, excluded.name),
         source_pool = COALESCE(candidate_assets.source_pool, excluded.source_pool),
         source_dex = COALESCE(candidate_assets.source_dex, excluded.source_dex),
         reason = CASE WHEN excluded.score >= candidate_assets.score THEN excluded.reason ELSE candidate_assets.reason END,
         score = MAX(candidate_assets.score, excluded.score),
         evidence_json = CASE WHEN excluded.score >= candidate_assets.score THEN excluded.evidence_json ELSE candidate_assets.evidence_json END`,
    )
    .bind(c.mint, c.symbol, c.name, now, c.sourcePool, c.sourceDex, c.reason.slice(0, 300), c.score, JSON.stringify(c.evidence));
}

export function candidatePromoteStatement(db: D1Database, mint: string, status: AssetStatus, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE candidate_assets SET status = 'promoted', status_note = ?2, status_changed_at = ?3
       WHERE mint = ?1 AND status IN ('candidate', 'review')`,
    )
    .bind(mint, `admitted as ${status}`, now);
}

export async function knownUnderlyings(db: D1Database): Promise<Set<string>> {
  const { results } = await db
    .prepare(`SELECT DISTINCT underlying_symbol AS s FROM assets WHERE underlying_symbol IS NOT NULL AND verification_status IN ('verified','corroborated')`)
    .all<{ s: string }>();
  return new Set(results.map((r) => r.s.toUpperCase()));
}
