/** Structural discovery history (retained 90 days by housekeeping). */
export type DiscoveryEventType =
  | 'asset_admitted'
  | 'asset_status_changed'
  | 'pool_discovered'
  | 'candidate_created'
  | 'candidate_promoted';

export interface DiscoveryEvent {
  type: DiscoveryEventType;
  mint?: string | null;
  pool?: string | null;
  source?: string | null;
  detail?: Record<string, unknown>;
}

export function eventStatement(db: D1Database, e: DiscoveryEvent, now: number): D1PreparedStatement {
  return db
    .prepare(`INSERT INTO discovery_events (occurred_at, event_type, mint, pool, source, detail_json) VALUES (?1, ?2, ?3, ?4, ?5, ?6)`)
    .bind(now, e.type, e.mint ?? null, e.pool ?? null, e.source ?? null, e.detail ? JSON.stringify(e.detail) : null);
}

/** Run statements in D1 batches (each batch is atomic). */
export async function runBatched(db: D1Database, statements: D1PreparedStatement[], size = 80): Promise<void> {
  for (let i = 0; i < statements.length; i += size) {
    await db.batch(statements.slice(i, i + size));
  }
}
