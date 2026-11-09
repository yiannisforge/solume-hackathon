/**
 * Tokenized-asset source synchronisation (discovery system A).
 *
 * For each adapter: fetch its catalogue, record exact-mint evidence, then
 * re-evaluate every mint whose evidence changed using the verification policy.
 * Admitted mints are written to `assets`; mints with insufficient independent
 * evidence go to `candidate_assets`. Writes are change-driven, so a steady-state
 * sync touches very few rows.
 */
import type { AssetStatus } from '../../shared/domain';
import {
  assetInsertStatement,
  assetsByMints,
  assetRowUnchanged,
  assetUpdateStatement,
  candidatePromoteStatement,
  candidatesByMints,
  candidateUpsertStatement,
  evidenceByMints,
  evidenceForSource,
  evidenceUpsertStatement,
  touchAssetsLastSeen,
  type AssetProfile,
  type AssetRow,
  type EvidenceRow,
} from '../db/assets';
import { eventStatement, runBatched } from '../db/events';
import { getSyncState, recordDisabled, recordFailure, recordSuccess } from '../db/sync-state';
import { errorMessage } from '../lib/log';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from '../providers/rwa/types';
import type { JobContext } from '../jobs/context';
import { isStablecoin, looksLikeProtocolToken } from './classify';
import { resolveVerification, type EvidenceInput } from './verification';

/** Re-observe unchanged evidence at most this often. */
const EVIDENCE_REFRESH_MS = 6 * 3_600_000;

export interface SourceRunStats {
  sourceId: string;
  status: 'synced' | 'skipped' | 'disabled' | 'failed';
  listed?: number;
  evidenceWritten?: number;
  error?: string;
}

export interface SourceSyncReport {
  sources: SourceRunStats[];
  evaluated: number;
  admitted: number;
  updated: number;
  /** Re-evaluated with the same outcome as the stored row: nothing rewritten. */
  unchanged: number;
  candidates: number;
}

/** Stable fingerprint of the fields we persist, to detect upstream changes. */
export function payloadHash(a: DiscoveredRwaAsset): string {
  const s = [a.symbol, a.name, a.issuerId, a.assetType, a.underlyingSymbol, a.underlyingName, a.isin, a.listingActive ? 1 : 0].join('|');
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

export function isAdmissible(a: Pick<DiscoveredRwaAsset, 'mint' | 'symbol' | 'name'>): boolean {
  return !isStablecoin(a) && !looksLikeProtocolToken({ mint: a.mint, name: a.name });
}

export function toEvidenceInput(row: EvidenceRow, weights: ReadonlyMap<string, number>): EvidenceInput {
  return {
    sourceId: row.source_id,
    strength: row.strength,
    evidenceType: row.evidence_type,
    observedAt: row.observed_at,
    weight: weights.get(row.source_id) ?? 1,
  };
}

export interface Listing {
  source: RwaSourceAdapter;
  asset: DiscoveredRwaAsset;
  firstSync: boolean;
}

export async function syncRwaSources(ctx: JobContext, opts: { force?: boolean; onlySourceIds?: string[] } = {}): Promise<SourceSyncReport> {
  const { db, log } = ctx;
  const now = ctx.now();
  const report: SourceSyncReport = { sources: [], evaluated: 0, admitted: 0, updated: 0, unchanged: 0, candidates: 0 };

  /** mint -> listings from this run (all adapters that listed it now). */
  const listings = new Map<string, Listing[]>();
  const changed = new Set<string>();
  const listedByFirstParty = new Set<string>();

  for (const source of ctx.rwaSources) {
    if (opts.onlySourceIds && !opts.onlySourceIds.includes(source.id)) continue;
    const disabled = source.disabledReason();
    if (disabled) {
      await recordDisabled(db, source.id, 'rwa_source', source.label, disabled);
      report.sources.push({ sourceId: source.id, status: 'disabled', error: disabled });
      continue;
    }
    const state = await getSyncState(db, source.id);
    if (!opts.force && state?.last_success && now - state.last_success < source.minSyncIntervalMs) {
      report.sources.push({ sourceId: source.id, status: 'skipped' });
      continue;
    }

    const started = Date.now();
    try {
      const discovered = await source.discoverAssets({ http: ctx.http, log });
      const unique = new Map<string, DiscoveredRwaAsset>();
      for (const a of discovered) if (!unique.has(a.mint) && isAdmissible(a)) unique.set(a.mint, a);

      const existing = await evidenceForSource(db, source.id);
      const writes = [];
      for (const asset of unique.values()) {
        const hash = payloadHash(asset);
        const prev = existing.get(asset.mint);
        const prevHash = prev?.metadata_json ? (JSON.parse(prev.metadata_json) as { hash?: string }).hash : undefined;
        const firstSync = !state?.last_success;
        const list = listings.get(asset.mint) ?? [];
        list.push({ source, asset, firstSync });
        listings.set(asset.mint, list);
        if (source.strength === 'first_party') listedByFirstParty.add(asset.mint);

        if (!prev || prevHash !== hash || now - prev.observed_at > EVIDENCE_REFRESH_MS) {
          changed.add(asset.mint);
          writes.push(listingEvidenceStatement(db, source, asset, now));
        }
      }
      await runBatched(db, writes);
      const stats = { listed: unique.size, evidenceWritten: writes.length, durationMs: Date.now() - started };
      await recordSuccess(db, source.id, 'rwa_source', source.label, now, stats);
      log.info('rwa_source.synced', { source: source.id, ...stats });
      report.sources.push({ sourceId: source.id, status: 'synced', listed: unique.size, evidenceWritten: writes.length });
    } catch (err) {
      const msg = errorMessage(err);
      await recordFailure(db, source.id, 'rwa_source', source.label, now, msg);
      log.error('rwa_source.failed', { source: source.id, error: msg, durationMs: Date.now() - started });
      report.sources.push({ sourceId: source.id, status: 'failed', error: msg });
    }
  }

  // Mints to evaluate: evidence changed, or listed by an issuer but not yet admitted.
  const allListed = [...listings.keys()];
  const assets = await assetsByMints(db, allListed);
  for (const mint of listedByFirstParty) if (!assets.has(mint)) changed.add(mint);
  const toEvaluate = [...changed];
  report.evaluated = toEvaluate.length;

  const outcome = await evaluateMints(ctx, toEvaluate, listings, assets);
  report.admitted = outcome.admitted;
  report.updated = outcome.updated;
  report.unchanged = outcome.unchanged;
  report.candidates = outcome.candidates;

  // Keep last_seen current for admitted mints that are still listed but were not rewritten (cheap, bounded).
  const stillListed = allListed.filter((m) => assets.has(m) && !outcome.written.has(m));
  await touchAssetsLastSeen(db, stillListed, now, now - EVIDENCE_REFRESH_MS);

  log.info('rwa_sync.complete', { evaluated: report.evaluated, admitted: report.admitted, updated: report.updated, unchanged: report.unchanged, candidates: report.candidates });
  return report;
}

/**
 * Apply the verification policy to `mints` using all stored evidence, writing
 * admissions, status changes, candidate records and promotions.
 */
export async function evaluateMints(
  ctx: JobContext,
  toEvaluate: string[],
  listings: ReadonlyMap<string, Listing[]>,
  knownAssets?: Map<string, AssetRow>,
): Promise<{ admitted: number; updated: number; unchanged: number; candidates: number; written: Set<string> }> {
  const { db } = ctx;
  const now = ctx.now();
  const out = { admitted: 0, updated: 0, unchanged: 0, candidates: 0, written: new Set<string>() };
  if (toEvaluate.length === 0) return out;
  const weights = new Map(ctx.rwaSources.map((s) => [s.id, s.corroborationWeight]));
  const assets = knownAssets ?? (await assetsByMints(db, toEvaluate));
  const evidence = await evidenceByMints(db, toEvaluate);
  const candidates = await candidatesByMints(db, toEvaluate);
  const stmts: D1PreparedStatement[] = [];

  for (const mint of toEvaluate) {
    const rows = evidence.get(mint) ?? [];
    const existing = assets.get(mint) ?? null;
    const decision = resolveVerification(
      rows.map((r) => toEvidenceInput(r, weights)),
      existing?.status_override ?? null,
    );
    const thisRun = listings.get(mint) ?? [];
    const profile = buildProfile(mint, thisRun, rows, existing);
    if (!profile) continue;

    if (decision.status === 'verified' || decision.status === 'corroborated' || (decision.status === 'rejected' && existing)) {
      const status = decision.status as AssetStatus;
      const summary = {
        reason: decision.reason,
        source: decision.primary?.sourceId ?? null,
        observedAt: decision.primary?.observedAt ?? null,
        thirdPartyWeight: decision.thirdPartyWeight,
      };
      if (!existing) {
        const isBackfill = thisRun.length > 0 && thisRun.every((l) => l.firstSync);
        stmts.push(assetInsertStatement(db, profile, status, decision.primary?.sourceId ?? null, summary, isBackfill, now));
        stmts.push(eventStatement(db, { type: 'asset_admitted', mint, source: decision.primary?.sourceId ?? null, detail: { status } }, now));
        out.admitted++;
        out.written.add(mint);
      } else if (assetRowUnchanged(existing, profile, status, decision.primary?.sourceId ?? null, summary)) {
        // Re-observed evidence, same decision and profile: the stored row already says this.
        out.unchanged++;
      } else {
        stmts.push(assetUpdateStatement(db, profile, status, decision.primary?.sourceId ?? null, summary, now));
        if (existing.verification_status !== status) {
          stmts.push(eventStatement(db, { type: 'asset_status_changed', mint, detail: { from: existing.verification_status, to: status } }, now));
        }
        out.updated++;
        out.written.add(mint);
      }
      const cand = candidates.get(mint);
      if (cand && (cand.status === 'candidate' || cand.status === 'review') && status !== 'rejected') {
        stmts.push(candidatePromoteStatement(db, mint, status, now));
        stmts.push(eventStatement(db, { type: 'candidate_promoted', mint, detail: { status } }, now));
      }
    } else if (decision.status === 'candidate' && !existing) {
      const cand = candidates.get(mint);
      if (cand?.status === 'rejected') continue;
      const sources = [...new Set(rows.filter((r) => r.strength === 'third_party').map((r) => r.source_id))];
      stmts.push(
        candidateUpsertStatement(
          db,
          {
            mint,
            symbol: profile.symbol,
            name: profile.name,
            sourcePool: null,
            sourceDex: null,
            reason: `Listed by independent registry (${sources.join(', ')}); ${decision.reason}`,
            score: decision.thirdPartyWeight * 2,
            evidence: { thirdPartySources: sources, thirdPartyWeight: decision.thirdPartyWeight },
          },
          now,
        ),
      );
      if (!cand) {
        stmts.push(eventStatement(db, { type: 'candidate_created', mint, source: sources[0] ?? null, detail: { reason: 'independent_registry' } }, now));
        out.candidates++;
      }
    }
  }
  await runBatched(db, stmts);
  return out;
}

/**
 * Choose display fields: a first-party listing from this run, else the stored
 * asset (so a third-party sync never overwrites issuer-supplied fields), else
 * the best third-party listing, else stored evidence metadata.
 */
function buildProfile(mint: string, thisRun: Listing[], rows: EvidenceRow[], existing: AssetRow | null): AssetProfile | null {
  const rank = (l: Listing) => (l.source.strength === 'first_party' ? 3 : l.asset.issuerId !== 'unattributed' ? 2 : 1);
  const sorted = [...thisRun].sort((a, b) => rank(b) - rank(a));
  const hints = thisRun.map((l) => l.asset.marketHintUsd).filter((h): h is number => h !== null);
  const best = sorted[0]?.source.strength === 'first_party' || !existing ? sorted[0] : undefined;
  if (best) {
    const a = best.asset;
    const attributed = thisRun.find((l) => l.asset.issuerId !== 'unattributed')?.asset;
    return {
      mint,
      symbol: a.symbol,
      name: a.name,
      issuerName: a.issuerId !== 'unattributed' ? a.issuerName : (attributed?.issuerName ?? existing?.issuer ?? null),
      issuerId: a.issuerId !== 'unattributed' ? a.issuerId : (attributed?.issuerId ?? existing?.issuer_id ?? null),
      assetType: a.assetType,
      underlyingSymbol: a.underlyingSymbol ?? existing?.underlying_symbol ?? null,
      underlyingName: a.underlyingName ?? existing?.underlying_name ?? null,
      isin: a.isin,
      logoUrl: a.logoUrl,
      listingActive: thisRun.some((l) => l.asset.listingActive),
      marketHintUsd: hints.length > 0 ? Math.max(...hints) : null,
      metadata: { ...a.metadata, sources: thisRun.map((l) => l.source.id) },
    };
  }
  if (existing) {
    return {
      mint,
      symbol: existing.symbol,
      name: existing.name,
      issuerName: existing.issuer,
      issuerId: existing.issuer_id,
      assetType: existing.asset_type,
      underlyingSymbol: existing.underlying_symbol,
      underlyingName: existing.underlying_name,
      isin: existing.isin,
      logoUrl: existing.logo_url,
      listingActive: existing.listing_active === 1,
      marketHintUsd: hints.length > 0 ? Math.max(...hints) : existing.market_hint_usd,
      metadata: existing.metadata_json ? (JSON.parse(existing.metadata_json) as Record<string, unknown>) : {},
    };
  }
  // Evidence from an earlier run of another source (e.g. third-party sync on a different cadence).
  const ev = rows.find((r) => r.metadata_json);
  if (!ev?.metadata_json) return null;
  const m = JSON.parse(ev.metadata_json) as { symbol?: string; name?: string; issuer?: string; assetType?: AssetProfile['assetType'] };
  return {
    mint,
    symbol: m.symbol ?? '?',
    name: m.name ?? mint,
    issuerName: ev.issuer_id && ev.issuer_id !== 'unattributed' ? (m.issuer ?? null) : null,
    issuerId: ev.issuer_id && ev.issuer_id !== 'unattributed' ? ev.issuer_id : null,
    assetType: m.assetType ?? 'other',
    underlyingSymbol: null,
    underlyingName: null,
    isin: null,
    logoUrl: null,
    listingActive: true,
    marketHintUsd: null,
    metadata: {},
  };
}

export function listingEvidenceStatement(db: D1Database, source: RwaSourceAdapter, asset: DiscoveredRwaAsset, now: number): D1PreparedStatement {
  return evidenceUpsertStatement(
    db,
    {
      mint: asset.mint,
      sourceId: source.id,
      sourceType: source.sourceType,
      strength: source.strength,
      evidenceType: 'exact_mint_listing',
      reference: asset.sourceReference,
      issuerId: asset.issuerId,
      metadata: { hash: payloadHash(asset), symbol: asset.symbol, name: asset.name, issuer: asset.issuerName, assetType: asset.assetType, ...asset.metadata },
    },
    now,
  );
}

/**
 * On-demand exact-mint lookups for brand-new candidates: ask every adapter that
 * supports lookupMint(), record any listing as evidence, then re-evaluate.
 */
export async function lookupCandidateMints(ctx: JobContext, mints: string[]): Promise<{ looked: number; found: number; admitted: number }> {
  const lookups = ctx.rwaSources.filter((s) => s.lookupMint && s.disabledReason() === null);
  const out = { looked: 0, found: 0, admitted: 0 };
  if (mints.length === 0 || lookups.length === 0) return out;
  const now = ctx.now();
  const listings = new Map<string, Listing[]>();
  const stmts: D1PreparedStatement[] = [];
  for (const mint of mints) {
    for (const source of lookups) {
      out.looked++;
      try {
        const asset = await source.lookupMint!(mint, { http: ctx.http, log: ctx.log });
        if (!asset || asset.mint !== mint || !isAdmissible(asset)) continue;
        out.found++;
        stmts.push(listingEvidenceStatement(ctx.db, source, asset, now));
        listings.set(mint, [...(listings.get(mint) ?? []), { source, asset, firstSync: false }]);
      } catch (err) {
        ctx.log.warn('candidate.lookup_failed', { source: source.id, mint, error: errorMessage(err) });
      }
    }
  }
  await runBatched(ctx.db, stmts);
  const result = await evaluateMints(ctx, [...listings.keys()], listings);
  out.admitted = result.admitted;
  return out;
}
