/**
 * Shared per-minute call budget backed by D1.
 *
 * Cron invocations run independently (and can overlap), so an in-memory limiter
 * is not enough. Each provider call atomically claims one slot in the current
 * one-minute window of its *lane* with a single UPSERT. Lanes (e.g. "tick",
 * "reconcile") have fixed shares that sum to the provider limit, so one job can
 * never starve another. A provider-wide cooldown (set after a 429) blocks all
 * lanes, and calls from one gate are spaced to avoid bursts.
 */
import type { Logger } from './log';

export class BudgetExhaustedError extends Error {
  constructor(
    readonly provider: string,
    /** cooldown = provider recently rate-limited us; limit/daily = our own budget. */
    readonly reason: 'limit' | 'daily' | 'cooldown' = 'limit',
  ) {
    super(`${provider} call budget exhausted (${reason})`);
    this.name = 'BudgetExhaustedError';
  }
}

export interface RequestGate {
  /** Claim one call or throw BudgetExhaustedError. */
  acquire(): Promise<void>;
  /** Calls granted to this gate so far. */
  readonly granted: number;
}

export interface RateBudgetOptions {
  /** Provider id; also the source_sync_state row holding any cooldown. */
  provider: string;
  /** Budget lane; windows are counted per lane. Defaults to the provider id. */
  lane?: string;
  /** Calls per one-minute window for this lane. */
  limitPerMinute: number;
  /** Total calls this gate may make in its lifetime (per job run). */
  maxCalls?: number;
  /** If set, wait for the next window instead of failing, until this epoch ms. */
  waitUntil?: number;
  /** Minimum spacing between consecutive calls from this gate. */
  minSpacingMs?: number;
  /**
   * Optional daily allowance for this lane, paced evenly across the UTC day
   * (for quota-capped keys such as CoinGecko Demo's monthly credits).
   */
  dailyLimit?: number;
  log?: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const WINDOW_MS = 60_000;
const DAY_MS = 86_400_000;
/** Calls a paced daily lane may run ahead of its even schedule. */
const DAILY_BURST = 3;

/** Calls allowed so far today when `dailyLimit` is spread evenly over the day. */
export function pacedAllowance(dailyLimit: number, now: number): number {
  const elapsed = (now % DAY_MS) / DAY_MS;
  return Math.min(dailyLimit, Math.floor(dailyLimit * elapsed) + DAILY_BURST);
}

export function createD1RateGate(db: D1Database, opts: RateBudgetOptions): RequestGate {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lane = opts.lane ?? opts.provider;
  let granted = 0;
  let lastGrantAt = 0;

  async function claim(): Promise<boolean> {
    const windowStart = Math.floor(now() / WINDOW_MS) * WINDOW_MS;
    const row = await db
      .prepare(
        `INSERT INTO rate_limit_windows (provider, window_start, used) VALUES (?1, ?2, 1)
         ON CONFLICT (provider, window_start) DO UPDATE SET used = used + 1 WHERE used < ?3
         RETURNING used`,
      )
      .bind(lane, windowStart, opts.limitPerMinute)
      .first<{ used: number }>();
    return row !== null && row.used <= opts.limitPerMinute;
  }

  async function claimDaily(): Promise<boolean> {
    if (opts.dailyLimit === undefined) return true;
    const t = now();
    const row = await db
      .prepare(
        `INSERT INTO rate_limit_windows (provider, window_start, used) VALUES (?1, ?2, 1)
         ON CONFLICT (provider, window_start) DO UPDATE SET used = used + 1 WHERE used < ?3
         RETURNING used`,
      )
      .bind(`${lane}:day`, Math.floor(t / DAY_MS) * DAY_MS, pacedAllowance(opts.dailyLimit, t))
      .first<{ used: number }>();
    return row !== null;
  }

  async function cooldownUntil(): Promise<number | null> {
    const row = await db
      .prepare(`SELECT cooldown_until FROM source_sync_state WHERE source_id = ?1`)
      .bind(opts.provider)
      .first<{ cooldown_until: number | null }>();
    const until = row?.cooldown_until ?? null;
    return until !== null && until > now() ? until : null;
  }

  return {
    get granted() {
      return granted;
    },
    async acquire() {
      if (opts.maxCalls !== undefined && granted >= opts.maxCalls) throw new BudgetExhaustedError(opts.provider);
      if (opts.limitPerMinute <= 0) throw new BudgetExhaustedError(opts.provider);

      for (;;) {
        const until = await cooldownUntil();
        if (until !== null) {
          if (opts.waitUntil === undefined || until + 1_000 > opts.waitUntil) {
            opts.log?.warn('budget.cooldown', { provider: opts.provider, lane, until });
            throw new BudgetExhaustedError(opts.provider, 'cooldown');
          }
          await sleep(until - now() + 500);
          continue;
        }

        const spacing = (opts.minSpacingMs ?? 0) - (now() - lastGrantAt);
        if (granted > 0 && spacing > 0) await sleep(spacing);

        // Daily pacing first: when it says no, waiting a minute rarely helps.
        if (!(await claimDaily())) throw new BudgetExhaustedError(opts.provider, 'daily');
        if (await claim()) {
          granted++;
          lastGrantAt = now();
          return;
        }
        const nextWindow = (Math.floor(now() / WINDOW_MS) + 1) * WINDOW_MS;
        if (opts.waitUntil === undefined || nextWindow + 1_000 > opts.waitUntil) {
          throw new BudgetExhaustedError(opts.provider);
        }
        // Jitter so concurrent waiters do not stampede the new window.
        await sleep(nextWindow - now() + 250 + Math.floor(Math.random() * 1_500));
      }
    },
  };
}

/** Gate with no limit, for tests and providers without published limits. */
export function unlimitedGate(): RequestGate {
  let granted = 0;
  return {
    get granted() {
      return granted;
    },
    async acquire() {
      granted++;
    },
  };
}
