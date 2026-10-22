/** Health / cursor bookkeeping for sources, providers and jobs. */
import type { SourceHealth } from '../../shared/domain';
import { withD1Retry } from './events';

export type SyncKind = 'rwa_source' | 'market_provider' | 'dex_enrichment' | 'job';

export interface SyncStateRow {
  source_id: string;
  kind: SyncKind;
  label: string | null;
  status: SourceHealth;
  last_attempt: number | null;
  last_success: number | null;
  last_failure: number | null;
  consecutive_failures: number;
  error: string | null;
  cooldown_until: number | null;
  cursor: string | null;
  stats_json: string | null;
}

export async function getSyncState(db: D1Database, sourceId: string): Promise<SyncStateRow | null> {
  return db.prepare(`SELECT * FROM source_sync_state WHERE source_id = ?1`).bind(sourceId).first<SyncStateRow>();
}

export async function listSyncStates(db: D1Database): Promise<SyncStateRow[]> {
  const { results } = await db.prepare(`SELECT * FROM source_sync_state ORDER BY kind, source_id`).all<SyncStateRow>();
  return results;
}

/** Every write here is an idempotent upsert, so a transient D1 failure is retried. */
const run = (stmt: D1PreparedStatement) => withD1Retry(() => stmt.run());

export async function recordSuccess(
  db: D1Database,
  sourceId: string,
  kind: SyncKind,
  label: string,
  now: number,
  stats: Record<string, unknown> | null = null,
  status: SourceHealth = 'healthy',
): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, label, status, last_attempt, last_success, consecutive_failures, error, stats_json)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5, 0, NULL, ?6)
       ON CONFLICT (source_id) DO UPDATE SET kind = ?2, label = ?3, status = ?4, last_attempt = ?5, last_success = ?5,
         consecutive_failures = 0, error = NULL, stats_json = COALESCE(?6, stats_json)`,
      )
      .bind(sourceId, kind, label, status, now, stats ? JSON.stringify(stats) : null),
  );
}

export async function recordFailure(
  db: D1Database,
  sourceId: string,
  kind: SyncKind,
  label: string,
  now: number,
  error: string,
  cooldownUntil: number | null = null,
): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, label, status, last_attempt, last_failure, consecutive_failures, error, cooldown_until)
       VALUES (?1, ?2, ?3, 'failing', ?4, ?4, 1, ?5, ?6)
       ON CONFLICT (source_id) DO UPDATE SET kind = ?2, label = ?3, last_attempt = ?4, last_failure = ?4,
         consecutive_failures = consecutive_failures + 1,
         status = CASE WHEN consecutive_failures + 1 >= 3 OR last_success IS NULL THEN 'failing' ELSE 'degraded' END,
         error = ?5, cooldown_until = COALESCE(?6, cooldown_until)`,
      )
      .bind(sourceId, kind, label, now, error.slice(0, 500), cooldownUntil),
  );
}

export async function recordDisabled(db: D1Database, sourceId: string, kind: SyncKind, label: string, reason: string): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, label, status, error) VALUES (?1, ?2, ?3, 'disabled', ?4)
       ON CONFLICT (source_id) DO UPDATE SET kind = ?2, label = ?3, status = 'disabled', error = ?4`,
      )
      .bind(sourceId, kind, label, reason),
  );
}

export async function setCursor(db: D1Database, sourceId: string, kind: SyncKind, cursor: string | null): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, cursor) VALUES (?1, ?2, ?3)
       ON CONFLICT (source_id) DO UPDATE SET cursor = ?3`,
      )
      .bind(sourceId, kind, cursor),
  );
}

/** Mark the start of an attempt (used as a soft lock against overlapping runs). */
export async function recordAttempt(db: D1Database, sourceId: string, kind: SyncKind, label: string, now: number): Promise<void> {
  await run(
    db
      .prepare(
        `INSERT INTO source_sync_state (source_id, kind, label, last_attempt) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT (source_id) DO UPDATE SET last_attempt = ?4`,
      )
      .bind(sourceId, kind, label, now),
  );
}
