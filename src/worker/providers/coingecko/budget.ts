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
 *   - a pace through the day: at any moment only a share of the cap is spendable — a tenth at 00:00 UTC, the rest
 *     released until 24:00 in proportion to how much each part of the day is expected to need (market-pace.ts: more
 *     while the US market is open, never nothing) — so a day that wants more than the cap is held back a little
 *     where it matters least, instead of running dry in the last hours of the UTC day. What an hour leaves unspent
 *     stays spendable for the rest of the day;
 *   - lanes with ceilings, measured against what is spendable so far: as the spend approaches it, the least valuable
 *     work stops first (discovery and quiet pools at 85 %, opened panels and cross-checks at 90 %, busy pools at 95 %,
 *     prices only at 100 %);
 *   - a small reserve per lane (discovery, opened panels, quiet pools, cross-checks): work a higher lane would
 *     otherwise starve keeps a minimum of its own, up to 98 % of what is spendable (the last 2 % are the prices');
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

/**
 * A lane's own minimum (share of what is spendable so far): while it has spent less than this it may go on past its
 * ceiling, up to RESERVE_CEILING. Without it busy pools — allowed up to 95 % — would hold the spend above the 85 % at
 * which discovery stops: an asset never collected would then stay uncollected however much of the day is left.
 * Opened panels are reserved the whole of their own share (LANE_SHARE_MAX): what a reader is looking at keeps its
 * 30-second refresh ahead of background work, up to the limit that lane always had.
 */
export const LANE_RESERVE: Partial<Record<CallLane, number>> = { discovery: 0.08, pools_warm: 0.08, watch: 0.15, crosscheck: 0.04 };
/** Reserved work stops here: the rest of what is spendable is the price lane's alone. */
export const RESERVE_CEILING = 0.98;
/** Share of the day's cap spendable at 00:00 UTC; the rest becomes spendable until 24:00 UTC, by the pace weights. */
export const PACE_LEAD = 0.1;
/** A counter this far above the released line (share of the cap, and calls) is re-based; at most this often per UTC day. */
export const REBASE_MIN_SHARE = 0.01;
export const REBASE_MIN_CALLS = 20;
export const REBASE_MAX = 3;
const DAY_MS = 86_400_000;
/** The pace weights are read in steps of this length, and re-read this often (the trading calendar may arrive late). */
const PACE_STEP_MS = 5 * 60_000;
const PACE_REFRESH_MS = 30 * 60_000;

export const DEFAULT_DAILY_CALLS = 18_000;
/** Credits of the month the plan cap never plans to spend: room for manual checks and for what is spent between readings. */
export const PLAN_RESERVE_CALLS = 5_000;
/** Hard bounds of COINGECKO_DAILY_CALLS: never zero (use the feature switches to turn CoinGecko off), never the whole month in a day. */
export const DAILY_CALLS_RANGE = { min: 500, max: 100_000 } as const;

export class CallBudgetError extends Error {
  constructor(
    readonly lane: CallLane,
    /** daily_cap = nothing more today; pace = not yet (the day's cap is released through the day); lane_cap = the lane's own maximum; paused = CoinGecko said wait. */
    readonly reason: 'daily_cap' | 'pace' | 'lane_cap' | 'paused',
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
  /**
   * Set when the counter was found above what the pace had released (a deployment or restart onto a counter run up
   * without pacing, or the cap falling during the day): from that moment the pace spreads what is LEFT of the cap over
   * what is left of the day, instead of holding every lane until the original line catches up. `used` and `byLane` are
   * the counters at that moment, `released` the share of the day's weight that lay before it. Stored with the counter,
   * so a restart continues the same line and is not given a second start.
   */
  base?: { at: number; used: number; byLane: Partial<Record<CallLane, number>>; released: number; times?: number };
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
  /** The pace: the share of the cap released so far today, the calls that is, and the spend as a share of them (1 = at the line). */
  pace: { share: number; spendable: number; load: number };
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
  /** Share of the cap spendable at 00:00 UTC (default PACE_LEAD); 1 = no pacing, the whole cap from the first minute. */
  paceLead?: number;
  /**
   * Relative demand at a moment (unix ms), any positive scale: the rest of the cap is released in proportion to it
   * over the UTC day. Omitted = the same weight all day (a linear release).
   */
  paceWeight?: (ms: number) => number;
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
  private readonly paceLead: number;
  private readonly paceWeight: ((ms: number) => number) | null;
  /** The day's weights summed step by step (cumulative[i] = share of the day's weight before step i), and when they were read. */
  private paceCurve: { dayStart: number; at: number; cumulative: number[] } | null = null;
  private state: CallBudgetState;
  private refused: Partial<Record<CallLane, number>> = {};
  private failedAttempts = 0;
  private lastSuccessAt: number | null = null;
  private dirty = false;
  private plan: PlanAllowance | null = null;

  constructor(opts: CallBudgetOptions = {}) {
    this.dailyCap = opts.dailyCap ?? DEFAULT_DAILY_CALLS;
    this.now = opts.now ?? Date.now;
    this.paceLead = Math.min(1, Math.max(0, opts.paceLead ?? PACE_LEAD));
    this.paceWeight = opts.paceWeight ?? null;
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

  /** The share of the day's weight that lies before each step of the UTC day of `now` (linear without weights). */
  private curve(now: number): number[] {
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    const held = this.paceCurve;
    if (held && held.dayStart === dayStart && now - held.at < PACE_REFRESH_MS) return held.cumulative;
    const steps = DAY_MS / PACE_STEP_MS;
    const weights: number[] = [];
    for (let i = 0; i < steps; i++) {
      // A weight that is missing, not finite or not positive counts as 1: the pace can never stall on bad input.
      let w = 1;
      try {
        const v = this.paceWeight ? this.paceWeight(dayStart + (i + 0.5) * PACE_STEP_MS) : 1;
        if (Number.isFinite(v) && v > 0) w = v;
      } catch {
        w = 1;
      }
      weights.push(w);
    }
    const total = weights.reduce((a, b) => a + b, 0);
    const cumulative = [0];
    for (const w of weights) cumulative.push(cumulative[cumulative.length - 1]! + w / total);
    this.paceCurve = { dayStart, at: now, cumulative };
    return cumulative;
  }

  /** The share of the day's cap released so far: `paceLead` at 00:00 UTC, 1 at 24:00, by the pace weights between. */
  paceShare(): number {
    const now = this.now();
    if (!this.paceWeight) return this.paceLead + (1 - this.paceLead) * ((now % DAY_MS) / DAY_MS);
    const c = this.curve(now);
    const x = (now % DAY_MS) / PACE_STEP_MS;
    const i = Math.min(c.length - 2, Math.floor(x));
    return this.paceLead + (1 - this.paceLead) * (c[i]! + (c[i + 1]! - c[i]!) * (x - i));
  }

  /** The first moment of today (unix ms) at which `share` of the cap is released, or null when today never releases that much. */
  private whenReleased(share: number): number | null {
    const now = this.now();
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    let need = (share - this.paceLead) / (1 - this.paceLead);
    if (!Number.isFinite(need) || need >= 1) return null;
    // After a re-base the share is of the remaining day's weight: back to a share of the whole day's.
    const b = this.state.base;
    if (b) need = b.released + Math.max(0, need) * (1 - b.released);
    if (need <= 0) return dayStart;
    const c = this.curve(now);
    let i = 0;
    while (i < c.length - 2 && c[i + 1]! < need) i++;
    const span = c[i + 1]! - c[i]!;
    return Math.ceil(dayStart + (i + (span > 0 ? (need - c[i]!) / span : 0)) * PACE_STEP_MS);
  }

  /** The share of the day's weight that lies before `now` (0 at 00:00 UTC, 1 at the day's end). */
  private releasedWeight(now: number): number {
    if (!this.paceWeight) return (now % DAY_MS) / DAY_MS;
    const c = this.curve(now);
    const x = (now % DAY_MS) / PACE_STEP_MS;
    const i = Math.min(c.length - 2, Math.floor(x));
    return c[i]! + (c[i + 1]! - c[i]!) * (x - i);
  }

  /**
   * What the pace measures: the counters, the cap and the released share, counted from the day's start or, after a
   * re-base (CallBudgetState.base), from the moment of the re-base: calls made since, the cap that was left then, and
   * the share of the REMAINING day's weight that has passed since (with the same lead).
   */
  private frame(): { used: number; cap: number; share: number; mine: (lane: CallLane) => number } {
    const cap = this.effectiveCap();
    const b = this.state.base;
    if (!b) return { used: this.state.used, cap, share: this.paceShare(), mine: (lane) => this.state.byLane[lane] ?? 0 };
    const rest = 1 - b.released;
    const passed = rest > 0 ? Math.min(1, Math.max(0, (this.releasedWeight(this.now()) - b.released) / rest)) : 1;
    return {
      used: Math.max(0, this.state.used - b.used),
      cap: Math.max(0, cap - b.used),
      share: this.paceLead + (1 - this.paceLead) * passed,
      mine: (lane) => Math.max(0, (this.state.byLane[lane] ?? 0) - (b.byLane[lane] ?? 0)),
    };
  }

  /**
   * The counter is at or above everything the pace has released: no lane's own spending can do that (the lower lanes
   * stop below the line and prices cannot outrun it), so it was inherited or the cap fell. Holding every lane until
   * the line catches up would stop prices and collection for hours with allowance left; instead the pace starts again
   * from here over what is left. The day's cap, the plan cap and every lane's limits are unchanged, and the day still
   * cannot be spent before it ends.
   */
  private rebase(): void {
    if (this.paceLead >= 1) return;
    const f = this.frame();
    // Only a real jump counts (1 % of the cap, at least 20 calls): a counter creeping up to the line call by call is
    // the pace doing its work and must go on waiting. At most REBASE_MAX times a day, so the lead cannot be re-granted
    // over and over.
    const times = this.state.base?.times ?? 0;
    if (f.cap <= 0 || times >= REBASE_MAX || f.used - f.cap * f.share < Math.max(REBASE_MIN_CALLS, this.effectiveCap() * REBASE_MIN_SHARE)) return;
    const now = this.now();
    this.state.base = { at: now, used: this.state.used, byLane: { ...this.state.byLane }, released: this.releasedWeight(now), times: times + 1 };
    this.dirty = true;
  }

  /** The day's spend as a share of what is spendable so far (1 = at the line; above 0.85 the lowest lanes wait). */
  load(): number {
    this.roll();
    const f = this.frame();
    const line = f.cap * f.share;
    return line > 0 ? f.used / line : Number.POSITIVE_INFINITY;
  }

  /**
   * Why a lane may not start a call right now; null = it may. Never waits, never counts.
   * `calls` asks for that many calls in a row (a discovery reads several pages): every limit is then tested as it
   * will stand before the last of them, so the answer for more than one call is never more permissive than for one.
   */
  blocked(lane: CallLane, calls = 1): CallBudgetError['reason'] | null {
    this.roll();
    const extra = Math.max(0, Math.floor(calls) - 1);
    if (this.limiter.paused(this.now()) !== null) return 'paused';
    const own = LANE_SHARE_MAX[lane];
    const mine = this.state.byLane[lane] ?? 0;
    // Reading the plan's counters is what can lift a plan cap again: it is held to the configured cap only, unpaced.
    if (lane === 'usage') return this.state.used >= this.dailyCap ? 'daily_cap' : own !== undefined && mine >= this.dailyCap * own ? 'lane_cap' : null;
    const cap = this.effectiveCap();
    const reserve = LANE_RESERVE[lane];
    // Against the whole day: nothing the rest of the day could still release would let this lane go on.
    const used = this.state.used + extra;
    if (used >= cap * LANE_CEILING[lane] && (reserve === undefined || mine + extra >= cap * reserve || used >= cap * RESERVE_CEILING)) return 'daily_cap';
    if (own !== undefined && mine + extra >= this.dailyCap * own) return 'lane_cap';
    // Against what is released so far (counted from the re-base, if the counter was once found above the line).
    this.rebase();
    const f = this.frame();
    const line = f.cap * f.share;
    // A lane with a share of its own has that share released through the day like everything else: reader-driven
    // work can spend, at any moment, only its share of what is released so far — never the whole day's by the afternoon.
    if (own !== undefined && f.mine(lane) + extra >= line * own) return 'pace';
    if (f.used + extra < line * LANE_CEILING[lane]) return null;
    if (reserve !== undefined && f.mine(lane) + extra < line * reserve && f.used + extra < line * RESERVE_CEILING) return null;
    return 'pace';
  }

  /**
   * When a blocked lane can next start a call (unix ms): the end of a pause, the moment the pace releases enough for
   * it (an estimate: other lanes go on spending meanwhile), or the next UTC midnight. null = it is not blocked.
   */
  resumesAt(lane: CallLane): number | null {
    const reason = this.blocked(lane);
    if (reason === null) return null;
    const now = this.now();
    if (reason === 'paused') return this.limiter.paused(now);
    const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
    if (reason !== 'pace' || this.paceLead >= 1) return dayStart + DAY_MS;
    const f = this.frame();
    const cap = f.cap;
    const reserve = LANE_RESERVE[lane];
    const mine = f.mine(lane);
    // The smallest released share at which either rule above lets the lane through.
    let share = f.used / (cap * LANE_CEILING[lane]);
    if (reserve !== undefined) share = Math.min(share, Math.max(mine / (cap * reserve), f.used / (cap * RESERVE_CEILING)));
    const own = LANE_SHARE_MAX[lane];
    if (own !== undefined) share = Math.max(share, mine / (cap * own));
    const at = Number.isFinite(share) ? this.whenReleased(share) : null;
    return at === null ? dayStart + DAY_MS : Math.max(now + 1_000, at);
  }

  /** May the lane start `calls` calls in a row right now (see `blocked`). */
  allows(lane: CallLane, calls = 1): boolean {
    return this.blocked(lane, calls) === null;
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
      // spendable: the counter value up to which the pace lets the top lane spend right now.
      pace: { share: this.frame().share, spendable: Math.floor((this.state.base?.used ?? 0) + this.frame().cap * this.frame().share), load: Number.isFinite(this.load()) ? this.load() : -1 },
      refused: { ...this.refused },
      failedAttempts: this.failedAttempts,
      lastSuccessAt: this.lastSuccessAt,
      limiter: this.limiter.stats(),
    };
  }

  /** The day's counters, for the owner's storage. */
  snapshot(): CallBudgetState {
    const b = this.state.base;
    return { day: this.state.day, used: this.state.used, byLane: { ...this.state.byLane }, byEndpoint: { ...this.state.byEndpoint }, ...(b ? { base: { ...b, byLane: { ...b.byLane } } } : {}) };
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
    const b = stored.base;
    // A re-base made before the restart continues; one that cannot be read is made again at the first call.
    if (b && Number.isFinite(b.at) && Number.isFinite(b.used) && Number.isFinite(b.released) && b.used >= 0 && b.used <= this.state.used && b.released >= 0 && b.released < 1 && utcDay(b.at) === stored.day) {
      this.state.base = { at: b.at, used: Math.floor(b.used), byLane: { ...(b.byLane ?? {}) }, released: b.released, times: Number.isFinite(b.times) ? Math.max(1, Math.floor(b.times!)) : 1 };
    }
  }
}
