/** Structural discovery history (retained 90 days by housekeeping) and resilient D1 batch execution. */
import { errorMessage } from '../lib/log';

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

/**
 * Append-only history, written idempotently: the same event (type, mint, pool,
 * source) at the same instant is inserted once, so a batch retried after a lost
 * D1 reply cannot duplicate it.
 */
export function eventStatement(db: D1Database, e: DiscoveryEvent, now: number): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO discovery_events (occurred_at, event_type, mint, pool, source, detail_json)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6
       WHERE NOT EXISTS (SELECT 1 FROM discovery_events WHERE occurred_at = ?1 AND event_type = ?2 AND mint IS ?3 AND pool IS ?4 AND source IS ?5)`,
    )
    .bind(now, e.type, e.mint ?? null, e.pool ?? null, e.source ?? null, e.detail ? JSON.stringify(e.detail) : null);
}

/**
 * Transient D1 failures ("D1_ERROR: Network connection lost", resets, timeouts,
 * internal errors, SQLITE_BUSY): worth one bounded retry. Anything else (a
 * constraint violation, a bad statement, a missing table) is not.
 */
export function isTransientD1Error(err: unknown): boolean {
  const m = errorMessage(err);
  if (!/D1_|SQLITE_BUSY|Network connection lost/i.test(m)) return false;
  return /network connection lost|connection|reset|timeout|timed out|internal error|unavailable|SQLITE_BUSY|storage caused object to be reset|overloaded/i.test(m);
}

/** Bounded backoff for a transient D1 failure: 3 retries at 250 ms, 1 s, 3 s (≈ 4 s in total). */
export const D1_RETRY_BACKOFF_MS = [250, 1_000, 3_000] as const;

export interface D1RetryOptions {
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (attempt: number, error: string) => void;
}

/**
 * Run a D1 operation, retrying transient failures with bounded backoff. Callers
 * pass idempotent work only (upserts, conditional inserts, one atomic batch): a
 * batch that did commit before its reply was lost is simply re-applied with no
 * further effect.
 */
export async function withD1Retry<T>(run: () => Promise<T>, opts: D1RetryOptions = {}): Promise<T> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      const backoff = D1_RETRY_BACKOFF_MS[attempt];
      if (backoff === undefined || !isTransientD1Error(err)) throw err;
      opts.onRetry?.(attempt + 1, errorMessage(err));
      await sleep(backoff);
    }
  }
}

/** Run statements in D1 batches (each batch is atomic; a transient failure of a batch is retried). */
export async function runBatched(db: D1Database, statements: D1PreparedStatement[], size = 80): Promise<void> {
  for (let i = 0; i < statements.length; i += size) {
    const part = statements.slice(i, i + size);
    await withD1Retry(() => db.batch(part));
  }
}
