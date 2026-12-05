/**
 * Solume's own budget for the CoinGecko API: one instance, inside the LiveMarket Durable Object (the only place
 * CoinGecko is called), so it is global.
 *
 * CoinGecko's Analyst plan gives 500,000 call credits a month at up to 500 calls a minute; a successful call costs
 * one credit (measured 5 Dec 2026: the usage endpoint itself included; a 429 costs none). Solume stays far below both:
 *   - a daily cap (COINGECKO_DAILY_CALLS, default 18,000) counted per UTC day;
 *   - a second cap from the plan's own counters: the credits left this month, less a reserve, spread evenly over the
 *     days left in the month. The lower of the two applies, so the month's credits cannot run out before it ends,
 *     whatever else spends from the same key;
 *   - lanes with ceilings: as the day's spend approaches the cap, the least valuable work stops first (discovery and
 *     quiet pools at 85 %, opened panels and cross-checks at 90 %, busy pools at 95 %, prices only at 100 %);
 *   - a token bucket that spaces calls (2 a second, never a burst above 6) and pauses everything after a 429 until
 *     CoinGecko's reset time, or after repeated failures (ProviderLimiter).
 * A lane that may not spend throws CallBudgetError at once: the caller keeps its last good data and says how old it is.
 * The day's counters are persisted by the owner (snapshot / restore), so a restart can neither reset the cap nor
 * refill it.
 */
import { ProviderLimiter, ProviderPausedError, type ProviderLimiterStats } from '../../lib/provider-limiter';

export type CallLane = 'price' | 'pools_hot' | 'watch' | 'crosscheck' | 'discovery' | 'pools_warm' | 'usage';

/** Share of the daily cap up to which a lane may still start a call. */
export const LANE_CEILING: Record<CallLane, number> = {
  price: 1,
  usage: 1,
  pools_hot: 0.95,
  watch: 0.9,
  crosscheck: 0.9,
  discovery: 0.85,
  pools_warm: 0.85,
};

/** A lane's own daily maximum (share of the cap), whatever else is left: reader-driven work can never take the budget. */
export const LANE_SHARE_MAX: Partial<Record<CallLane, number>> = { watch: 0.15, usage: 0.01 };

export const DEFAULT_DAILY_CALLS = 18_000;
/** Credits of the month the plan cap never plans to spend: room for manual checks and for what is spent between readings. */
export const PLAN_RESERVE_CALLS = 5_000;
/** Hard bounds of COINGECKO_DAILY_CALLS: never zero (use the feature switches to turn CoinGecko off), never the whole month in a day. */
export const DAILY_CALLS_RANGE = { min: 500, max: 100_000 } as const;

export class CallBudgetError extends Error {
  constructor(
    readonly lane: CallLane,
    readonly reason: 'daily_cap' | 'lane_cap' | 'paused',
  ) {
    super(`coingecko call refused (${lane}: ${reason})`);
    this.name = 'CallBudgetError';
  }
}

export interface CallBudgetState {
  /** UTC day (YYYY-MM-DD) the counters belong to. */
  day: string;
  used: number;
  byLane: Partial<Record<CallLane, number>>;
  byEndpoint: Record<string, number>;
}

/** The plan's own counters, as last read from CoinGecko, and the daily cap they allow. */
export interface PlanAllowance {
  /** Credits left in the plan's month at the reading. */
  remaining: number;
  at: number;
  /** Calls a day the remaining credits allow until the month ends (this UTC day included). */
  dailyCap: number;
  daysLeft: number;
}

export interface CallBudgetStats extends CallBudgetState {
  /** The configured cap (COINGECKO_DAILY_CALLS). */
  dailyCap: number;
  /** The cap in force: the configured one, or the plan's if that is lower. */
  effectiveCap: number;
  plan: PlanAllowance | null;
  remainingToday: number;
  /** Calls refused by Solume's own budget today (per lane), and attempts that failed (no credit charged). */
  refused: Partial<Record<CallLane, number>>;
  failedAttempts: number;
  lastSuccessAt: number | null;
  limiter: ProviderLimiterStats;
}

export interface CallBudgetOptions {
  dailyCap?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Sustained calls per second and burst (defaults 2 and 6: at most ~120 a minute against the plan's 500). */
  ratePerSec?: number;
  burst?: number;
}

const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** UTC days left in the month of `ms`, that day included. */
export function daysLeftInMonth(ms: number): number {
  const d = new Date(ms);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  return last - d.getUTCDate() + 1;
}

/** COINGECKO_DAILY_CALLS → a cap within DAILY_CALLS_RANGE; unset or invalid = the default. */
export function dailyCallCap(value: string | undefined): number {
  const n = Number((value ?? '').trim());
  if (!value || value.trim() === '' || !Number.isFinite(n) || n <= 0) return DEFAULT_DAILY_CALLS;
  return Math.round(Math.min(DAILY_CALLS_RANGE.max, Math.max(DAILY_CALLS_RANGE.min, n)));
}

export class CallBudget {
  readonly dailyCap: number;
  private readonly now: () => number;
  private readonly limiter: ProviderLimiter;
  private state: CallBudgetState;
  private refused: Partial<Record<CallLane, number>> = {};
  private failedAttempts = 0;
  private lastSuccessAt: number | null = null;
  private dirty = false;
  private plan: PlanAllowance | null = null;

  constructor(opts: CallBudgetOptions = {}) {
    this.dailyCap = opts.dailyCap ?? DEFAULT_DAILY_CALLS;
    this.now = opts.now ?? Date.now;
    this.limiter = new ProviderLimiter({ provider: 'coingecko', ratePerSec: opts.ratePerSec ?? 2, burst: opts.burst ?? 6, now: this.now, ...(opts.sleep ? { sleep: opts.sleep } : {}) });
    this.state = { day: utcDay(this.now()), used: 0, byLane: {}, byEndpoint: {} };
  }

  private roll(): void {
    const day = utcDay(this.now());
    if (day === this.state.day) return;
    this.state = { day, used: 0, byLane: {}, byEndpoint: {} };
    this.refused = {};
    this.dirty = true;
  }

  /**
   * The plan's remaining credits, as CoinGecko reports them (the usage endpoint, read a few times a day). The credits
   * that were left when this UTC day began — what is left now plus what this instance spent today — less the reserve,
   * spread evenly over the days left in the month, is the most a day may spend. Null (unknown) lifts the plan cap.
   */
  notePlanRemaining(remaining: number | null): void {
    this.roll();
    if (remaining === null || !Number.isFinite(remaining) || remaining < 0) {
      this.plan = null;
      return;
    }
    const at = this.now();
    const daysLeft = daysLeftInMonth(at);
    this.plan = { remaining, at, daysLeft, dailyCap: Math.max(0, Math.floor((remaining + this.state.used - PLAN_RESERVE_CALLS) / daysLeft)) };
  }

  /** The cap in force today: the configured one, or the plan's when the remaining credits allow less. */
  effectiveCap(): number {
    return this.plan ? Math.min(this.dailyCap, this.plan.dailyCap) : this.dailyCap;
  }

  /** Why a lane may not start a call right now; null = it may. Never waits, never counts. */
  blocked(lane: CallLane): CallBudgetError['reason'] | null {
    this.roll();
    if (this.limiter.paused(this.now()) !== null) return 'paused';
    const cap = this.effectiveCap();
    // Reading the plan's counters is what can lift a plan cap again: it is held to the configured cap only.
    if (this.state.used >= (lane === 'usage' ? this.dailyCap : cap) * LANE_CEILING[lane]) return 'daily_cap';
    const own = LANE_SHARE_MAX[lane];
    if (own !== undefined && (this.state.byLane[lane] ?? 0) >= this.dailyCap * own) return 'lane_cap';
    return null;
  }

  allows(lane: CallLane): boolean {
    return this.blocked(lane) === null;
  }

  /** Claim one call for a lane (waits for the limiter's spacing) or throw CallBudgetError. Count it with succeeded(). */
  async acquire(lane: CallLane): Promise<void> {
    const reason = this.blocked(lane);
    if (reason) {
      this.refused[lane] = (this.refused[lane] ?? 0) + 1;
      throw new CallBudgetError(lane, reason);
    }
    try {
      await this.limiter.acquire(1);
    } catch (err) {
      if (err instanceof ProviderPausedError) {
        this.refused[lane] = (this.refused[lane] ?? 0) + 1;
        throw new CallBudgetError(lane, 'paused');
      }
      throw err;
    }
  }

  /** A call was answered (one credit spent). */
  succeeded(lane: CallLane, endpoint: string): void {
    this.roll();
    this.state.used++;
    this.state.byLane[lane] = (this.state.byLane[lane] ?? 0) + 1;
    this.state.byEndpoint[endpoint] = (this.state.byEndpoint[endpoint] ?? 0) + 1;
    this.lastSuccessAt = this.now();
    this.dirty = true;
    this.limiter.succeeded();
  }

  /** A call failed without a 429 (no credit charged; repeated failures pause the provider). */
  failed(): void {
    this.failedAttempts++;
    this.limiter.failed();
  }

  /** CoinGecko answered 429: nothing is sent until its reset time (at least 30 s, doubling per repeat). */
  rateLimited(retryAfterMs: number): void {
    this.limiter.rateLimited(retryAfterMs);
  }

  pausedUntil(): number | null {
    return this.limiter.paused(this.now());
  }

  stats(): CallBudgetStats {
    this.roll();
    return {
      ...this.snapshot(),
      dailyCap: this.dailyCap,
      effectiveCap: this.effectiveCap(),
      plan: this.plan ? { ...this.plan } : null,
      remainingToday: Math.max(0, this.effectiveCap() - this.state.used),
      refused: { ...this.refused },
      failedAttempts: this.failedAttempts,
      lastSuccessAt: this.lastSuccessAt,
      limiter: this.limiter.stats(),
    };
  }

  /** The day's counters, for the owner's storage. */
  snapshot(): CallBudgetState {
    return { day: this.state.day, used: this.state.used, byLane: { ...this.state.byLane }, byEndpoint: { ...this.state.byEndpoint } };
  }

  /** True once since the last call when the counters changed (the owner then persists snapshot()). */
  takeDirty(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  /** Counters stored before a restart: kept when they belong to today and are ahead of this instance's. */
  restore(stored: CallBudgetState | null | undefined): void {
    this.roll();
    if (!stored || typeof stored !== 'object' || stored.day !== this.state.day || !Number.isFinite(stored.used) || stored.used <= this.state.used) return;
    this.state = { day: stored.day, used: Math.max(0, Math.floor(stored.used)), byLane: { ...(stored.byLane ?? {}) }, byEndpoint: { ...(stored.byEndpoint ?? {}) } };
  }
}
