/**
 * One shared limiter per upstream provider (lives in the LiveMarket Durable Object, the only place that fetches
 * token-market data, so it is global): a token bucket in the provider's own rate-limit units ("weight"), set well
 * below the provider's documented limit, plus a pause after a 429 or repeated failures.
 *
 *   - acquire(w) waits until w units are available (requests are spaced, never burst beyond `burst`);
 *   - rateLimited(ms): no request at all until the provider's reset time (Retry-After / X-RateLimit-Reset), and at
 *     least 30 s, doubling per consecutive 429 up to 5 minutes — requests sent during a cooldown can extend a ban;
 *   - failed(): after 3 consecutive failures, a pause of 10 s doubling up to 5 minutes (an outage is not hammered);
 *   - succeeded() resets both.
 * While paused, acquire() throws ProviderPausedError at once (the caller keeps its last good data and moves on).
 */
export class ProviderPausedError extends Error {
  constructor(
    readonly provider: string,
    readonly until: number,
  ) {
    super(`${provider} paused until ${new Date(until).toISOString()}`);
    this.name = 'ProviderPausedError';
  }
}

export interface ProviderLimiterOptions {
  provider: string;
  /** Sustained units per second. */
  ratePerSec: number;
  /** Most units available at once. */
  burst: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface ProviderLimiterStats {
  provider: string;
  ratePerSec: number;
  burst: number;
  /** Requests granted and units spent since start. */
  granted: number;
  units: number;
  /** 429 responses and other failures since start. */
  rateLimited: number;
  failures: number;
  pausedUntil: number | null;
  lastRateLimitedAt: number | null;
}

const RATE_LIMIT_MIN_PAUSE_MS = 30_000;
const MAX_PAUSE_MS = 5 * 60_000;
const FAILURES_BEFORE_PAUSE = 3;
const FAILURE_PAUSE_MS = 10_000;

export class ProviderLimiter {
  private tokens: number;
  private refilledAt: number;
  private pausedUntil = 0;
  private strikes = 0;
  private consecutiveFailures = 0;
  private queue: Promise<void> = Promise.resolve();
  private readonly counters = { granted: 0, units: 0, rateLimited: 0, failures: 0, lastRateLimitedAt: null as number | null };
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ProviderLimiterOptions) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.tokens = opts.burst;
    this.refilledAt = this.now();
  }

  /** The time requests may resume, or null when not paused. */
  paused(now = this.now()): number | null {
    return this.pausedUntil > now ? this.pausedUntil : null;
  }

  /** Wait for `weight` units (in order of arrival); throws ProviderPausedError while the provider is paused. */
  acquire(weight = 1): Promise<void> {
    const run = this.queue.then(() => this.take(weight));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private refill(now: number) {
    this.tokens = Math.min(this.opts.burst, this.tokens + ((now - this.refilledAt) / 1000) * this.opts.ratePerSec);
    this.refilledAt = now;
  }

  private async take(weight: number): Promise<void> {
    const w = Math.min(weight, this.opts.burst);
    let now = this.now();
    if (this.pausedUntil > now) throw new ProviderPausedError(this.opts.provider, this.pausedUntil);
    this.refill(now);
    if (this.tokens < w) {
      await this.sleep(Math.ceil(((w - this.tokens) / this.opts.ratePerSec) * 1000));
      now = this.now();
      if (this.pausedUntil > now) throw new ProviderPausedError(this.opts.provider, this.pausedUntil);
      this.refill(now);
    }
    this.tokens -= w;
    this.counters.granted++;
    this.counters.units += weight;
  }

  /** The provider answered 429: stop every request until its reset time (≥ 30 s, doubling per repeat, ≤ 5 min). */
  rateLimited(retryAfterMs: number): void {
    const now = this.now();
    this.strikes++;
    this.counters.rateLimited++;
    this.counters.lastRateLimitedAt = now;
    const backoff = Math.min(MAX_PAUSE_MS, RATE_LIMIT_MIN_PAUSE_MS * 2 ** (this.strikes - 1));
    this.pausedUntil = Math.max(this.pausedUntil, now + Math.max(retryAfterMs, backoff));
    this.tokens = 0;
  }

  /** A request failed (not a 429): after a few in a row, pause with exponential backoff. */
  failed(): void {
    this.counters.failures++;
    this.consecutiveFailures++;
    if (this.consecutiveFailures < FAILURES_BEFORE_PAUSE) return;
    const pause = Math.min(MAX_PAUSE_MS, FAILURE_PAUSE_MS * 2 ** (this.consecutiveFailures - FAILURES_BEFORE_PAUSE));
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + pause);
  }

  succeeded(): void {
    this.strikes = 0;
    this.consecutiveFailures = 0;
  }

  stats(): ProviderLimiterStats {
    const now = this.now();
    return { provider: this.opts.provider, ratePerSec: this.opts.ratePerSec, burst: this.opts.burst, ...this.counters, pausedUntil: this.paused(now) };
  }
}
