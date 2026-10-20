/**
 * Pool ingestion (discovery system B), shared by the new-pool feed, the
 * presence sweep and known-mint reconciliation.
 *
 * - A pool attaches to an admitted asset only when it is eligible: the asset's
 *   exact mint against canonical USDC or WSOL, not on a Pump.fun DEX.
 * - (network, address) is the identity: the same pool from two feeds is one row.
 * - Mints we do not know are screened by candidate heuristics, which can only
 *   ever create CANDIDATE records.
 */
import {
  admittedAssetsByMints,
  candidatesByMints,
  candidateUpsertStatement,
  evidenceByMints,
  evidenceUpsertStatement,
  knownUnderlyings,
  type AssetRow,
} from '../db/assets';
import { eventStatement, runBatched } from '../db/events';
import {
  existingPoolAddresses,
  marketStateStatement,
  poolUpsertStatement,
  refreshScheduleStatement,
  sourceEnrichmentStatement,
  type DiscoveredVia,
} from '../db/pools';
import type { NormalizedPool, TokenRef } from '../providers/market/types';
import type { JobContext } from '../jobs/context';
import { eligibleAssetSide, eligibleQuote, type QuoteKind } from '../../shared/eligibility';
import { assessCandidate } from './candidates';
import { isQuoteOrStable } from './classify';
import { nextRefreshAt } from './refresh-policy';

export interface IngestOptions {
  via: DiscoveredVia;
  /** Pools found while backfilling an asset's history are not flagged NEW unless recently created. */
  backfill?: (pool: NormalizedPool) => boolean;
  /** Screen unknown mints for candidates (default true). */
  screenCandidates?: boolean;
}

export interface IngestResult {
  poolsSeen: number;
  poolsAttached: number;
  newPools: number;
  candidatesCreated: number;
  attachedAssetMints: Set<string>;
  newCandidateMints: string[];
}

export async function ingestPools(ctx: JobContext, pools: readonly NormalizedPool[], opts: IngestOptions): Promise<IngestResult> {
  const { db } = ctx;
  const now = ctx.now();
  const result: IngestResult = {
    poolsSeen: pools.length,
    poolsAttached: 0,
    newPools: 0,
    candidatesCreated: 0,
    attachedAssetMints: new Set(),
    newCandidateMints: [],
  };
  if (pools.length === 0) return result;

  // Same pool twice in one batch (e.g. two pages, two feeds): keep one.
  const unique = new Map<string, NormalizedPool>();
  for (const p of pools) unique.set(`${p.network}:${p.address}`, p);

  const mints = [...new Set([...unique.values()].flatMap((p) => [p.base.mint, p.quote.mint]))];
  const admitted = await admittedAssetsByMints(db, mints);

  // Only eligible pools become markets: the exact asset mint against canonical
  // USDC or WSOL, outside the Pump.fun family. Everything else is ignored here
  // (its unknown mints are still screened as candidates below).
  const marketMints = new Set<string>();
  const attachable: { pool: NormalizedPool; rwaMint: string; quote: QuoteKind }[] = [];
  for (const pool of unique.values()) {
    for (const m of [pool.base.mint, pool.quote.mint]) if (admitted.has(m)) marketMints.add(m);
    const sides = { baseMint: pool.base.mint, quoteMint: pool.quote.mint, dexId: pool.dexId };
    const rwaMint = eligibleAssetSide(sides, (m) => admitted.has(m));
    const quote = rwaMint ? eligibleQuote(sides, rwaMint) : null;
    if (rwaMint && quote) attachable.push({ pool, rwaMint, quote });
  }
  const known = await existingPoolAddresses(db, 'solana', attachable.map((a) => a.pool.address));
  const stmts: D1PreparedStatement[] = [];

  for (const { pool, rwaMint, quote } of attachable) {
    const isNew = !known.has(pool.address);
    const createdRecently = pool.poolCreatedAt !== null && now - pool.poolCreatedAt <= ctx.config.newBadgeMs;
    const isBackfill = isNew && !createdRecently && (opts.backfill?.(pool) ?? false);
    stmts.push(poolUpsertStatement(db, pool, rwaMint, opts.via, isBackfill, now, quote));
    if (pool.enrichment) stmts.push(sourceEnrichmentStatement(db, pool.network, pool.address, pool.enrichment, now));
    const state = marketStateStatement(db, pool);
    if (state) {
      stmts.push(state);
      stmts.push(refreshScheduleStatement(db, pool.network, pool.address, now, nextRefreshAt(pool.market, pool.poolCreatedAt, now), null));
    }
    if (isNew) {
      result.newPools++;
      stmts.push(
        eventStatement(db, { type: 'pool_discovered', mint: rwaMint, pool: pool.address, source: opts.via, detail: { dex: pool.dexId, backfill: isBackfill } }, now),
      );
    }
    result.attachedAssetMints.add(rwaMint);
    result.poolsAttached++;
  }
  if (marketMints.size > 0) {
    const list = [...marketMints];
    for (let i = 0; i < list.length; i += 90) {
      const part = list.slice(i, i + 90);
      const ph = part.map((_, j) => `?${j + 1}`).join(',');
      stmts.push(db.prepare(`UPDATE assets SET has_markets = 1 WHERE has_markets = 0 AND mint IN (${ph})`).bind(...part));
    }
  }
  await runBatched(db, stmts);

  if (opts.screenCandidates !== false) {
    const created = await screenUnknownMints(ctx, [...unique.values()], admitted);
    result.candidatesCreated = created.length;
    result.newCandidateMints = created;
  }
  return result;
}

/** Screen non-admitted, non-quote mints from pools. Returns newly created candidate mints. */
async function screenUnknownMints(ctx: JobContext, pools: NormalizedPool[], admitted: Map<string, AssetRow>): Promise<string[]> {
  const { db } = ctx;
  const now = ctx.now();
  const tokens = new Map<string, { token: TokenRef; pool: NormalizedPool }>();
  for (const pool of pools) {
    for (const token of [pool.base, pool.quote]) {
      if (admitted.has(token.mint) || isQuoteOrStable(token) || tokens.has(token.mint)) continue;
      tokens.set(token.mint, { token, pool });
    }
  }
  if (tokens.size === 0) return [];

  const mints = [...tokens.keys()];
  const [existingCandidates, evidence] = await Promise.all([candidatesByMints(db, mints), evidenceByMints(db, mints)]);
  let underlyings: Set<string> | null = null;
  const stmts: D1PreparedStatement[] = [];
  const created: string[] = [];

  for (const [mint, { token, pool }] of tokens) {
    const existing = existingCandidates.get(mint);
    if (existing) {
      if (existing.status !== 'rejected') stmts.push(db.prepare(`UPDATE candidate_assets SET last_seen = ?2 WHERE mint = ?1`).bind(mint, now));
      continue;
    }
    // An independent registry already lists this exact mint (but below the corroboration threshold).
    const registry = (evidence.get(mint) ?? []).filter((e) => e.strength === 'third_party');

    underlyings ??= await knownUnderlyings(db);
    const assessment = assessCandidate(token, { dexId: pool.dexId, knownUnderlyings: underlyings });
    if (!assessment.isCandidate && registry.length === 0) continue;

    const reasons = assessment.signals.filter((s) => s.weight > 0).map((s) => s.detail);
    if (registry.length > 0) reasons.unshift(`listed by ${registry.map((r) => r.source_id).join(', ')}`);
    stmts.push(
      candidateUpsertStatement(
        db,
        {
          mint,
          symbol: token.symbol,
          name: token.name,
          sourcePool: pool.address,
          sourceDex: pool.dexId,
          reason: reasons.join('; ') || 'market activity',
          score: assessment.score + registry.length * 2,
          evidence: { signals: assessment.signals, pool: { address: pool.address, dex: pool.dexId, name: pool.name, createdAt: pool.poolCreatedAt } },
        },
        now,
      ),
    );
    stmts.push(
      evidenceUpsertStatement(
        db,
        {
          mint,
          sourceId: 'heuristic:pool-screen',
          sourceType: 'heuristic',
          strength: 'heuristic',
          evidenceType: 'heuristic_match',
          reference: `pool:${pool.address}`,
          issuerId: null,
          metadata: { score: assessment.score, signals: assessment.signals },
        },
        now,
      ),
    );
    stmts.push(eventStatement(db, { type: 'candidate_created', mint, pool: pool.address, source: pool.dexId, detail: { score: assessment.score } }, now));
    created.push(mint);
  }
  await runBatched(db, stmts);
  if (created.length > 0) ctx.log.info('candidates.created', { count: created.length, mints: created.slice(0, 10) });
  return created;
}
