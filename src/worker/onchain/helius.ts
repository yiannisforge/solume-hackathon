/**
 * Helius Free-tier HTTP lane for high-value on-chain work, under one budget.
 *
 * Helius Free (docs, Oct 2026): 10 RPC requests/s and 1M credits/month per
 * project; a standard RPC call costs 1 credit (WebSocket data 2 credits /
 * 0.1 MB, so the stream stays on the free provider). The lane uses one API key
 * (HELIUS_API_KEY_1) and stays inside that allowance:
 *   - ≤ 8 requests/s (token bucket, below the 10/s limit), ≤ 6 in flight;
 *   - a daily and a monthly credit guard (defaults 30k / 900k, configurable);
 *     at ≥ 80 % only expanded-asset, gap and missing-swap work may use the lane,
 *     at 100 % none (the free provider takes over).
 * On a 429, timeout or 5xx the key backs off (exponential + jitter) and the
 * work goes to the free provider meanwhile. A 429 also drops the rate for 30 s.
 * The key never appears in logs, errors or diagnostics.
 */
import type { Logger } from '../lib/log';

export type HeliusPriority = 'expanded' | 'gap' | 'repair' | 'recovery';
const ESSENTIAL: ReadonlySet<HeliusPriority> = new Set(['expanded', 'gap', 'repair']);

export const HELIUS_LIMITS = {
  /** Request rate of the lane (documented Free limit: 10/s per project). */
  ratePerSec: 8,
  burst: 10,
  maxInFlight: 6,
  timeoutMs: 10_000,
  /** After a 429 the rate drops to this for penaltyMs. */
  penaltyRatePerSec: 2,
  penaltyMs: 30_000,
  backoffBaseMs: 2_000,
  backoffMaxMs: 60_000,
  /** Guard: above this share of a credit budget only essential work uses the lane. */
  guardShare: 0.8,
  /** Probe mode: one getHealth this often (the key is validated without carrying work). */
  probeEveryMs: 5 * 60_000,
} as const;

export type HeliusMode = 'off' | 'probe' | 'on';

export interface HeliusConfig {
  /** The API key (secret HELIUS_API_KEY_1); null = not configured. */
  key: string | null;
  mode: HeliusMode;
  dailyCredits: number;
  monthlyCredits: number;
}

export function heliusConfig(env: Record<string, unknown>): HeliusConfig {
  const raw = env.HELIUS_API_KEY_1;
  const key = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
  const mode = env.HELIUS_LANE === 'on' || env.HELIUS_LANE === 'probe' ? env.HELIUS_LANE : 'off';
  const num = (v: unknown, d: number) => (typeof v === 'string' && Number(v) > 0 ? Number(v) : d);
  return { key, mode, dailyCredits: num(env.HELIUS_DAILY_CREDITS, 30_000), monthlyCredits: num(env.HELIUS_MONTHLY_CREDITS, 900_000) };
}

/** Raised when the lane cannot (or may not) serve a request: callers defer the work to the free provider. */
export class HeliusUnavailable extends Error {}

export interface UsageRecord {
  day: string;
  dayCredits: number;
  month: string;
  monthCredits: number;
}

export interface HeliusPool {
  readonly configured: boolean;
  readonly mode: HeliusMode;
  /** Requests the lane would accept now for this priority (0 = use the free provider). */
  capacity(priority: HeliusPriority): number;
  /** Mode, key health and credit guard allow this priority (ignoring momentary tokens). */
  allows(priority: HeliusPriority): boolean;
  call<T>(method: string, params: unknown[], priority: HeliusPriority): Promise<T>;
  /** Probe mode: validate the key with a cheap call, without carrying work. */
  probe(): Promise<void>;
  usage(): UsageRecord;
  restoreUsage(u: UsageRecord | undefined): void;
  stats(): Record<string, unknown>;
}

const HOUR = 3_600_000;
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);

export function createHeliusPool(cfg: HeliusConfig, log: Logger, now: () => number = Date.now, fetchFn: typeof fetch = fetch): HeliusPool {
  const key = cfg.key;
  let tokens: number = HELIUS_LIMITS.burst;
  let lastRefill = now();
  let penaltyUntil = 0;
  let inFlight = 0;
  let ok = 0;
  let failed = 0;
  let rateLimited = 0;
  /** Timestamps of recent requests / 429s / failures (last hour). */
  const recent: number[] = [];
  const recent429: number[] = [];
  const recentFail: number[] = [];
  let cooldownUntil = 0;
  let backoffMs: number = HELIUS_LIMITS.backoffBaseMs;
  let lastProbeAt = 0;
  let lastProbeOk: boolean | null = null;
  let usage: UsageRecord = { day: dayOf(now()), dayCredits: 0, month: monthOf(now()), monthCredits: 0 };

  const refill = () => {
    const t = now();
    const rate = t < penaltyUntil ? HELIUS_LIMITS.penaltyRatePerSec : HELIUS_LIMITS.ratePerSec;
    tokens = Math.min(HELIUS_LIMITS.burst, tokens + ((t - lastRefill) / 1000) * rate);
    lastRefill = t;
    if (usage.day !== dayOf(t)) usage = { ...usage, day: dayOf(t), dayCredits: 0 };
    if (usage.month !== monthOf(t)) usage = { ...usage, month: monthOf(t), monthCredits: 0 };
  };
  const prune = (a: number[]) => {
    const cut = now() - HOUR;
    while (a.length > 0 && a[0]! < cut) a.shift();
  };
  const healthy = () => key !== null && cooldownUntil <= now();
  const guardShare = () => Math.max(usage.dayCredits / cfg.dailyCredits, usage.monthCredits / cfg.monthlyCredits);
  const allowed = (p: HeliusPriority) => {
    const g = guardShare();
    return g < 1 && (g < HELIUS_LIMITS.guardShare || ESSENTIAL.has(p));
  };

  async function once<T>(apiKey: string, method: string, params: unknown[]): Promise<T> {
    inFlight++;
    recent.push(now());
    usage = { ...usage, dayCredits: usage.dayCredits + 1, monthCredits: usage.monthCredits + 1 };
    try {
      const res = await fetchFn(`https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(apiKey)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(HELIUS_LIMITS.timeoutMs),
      });
      if (res.status === 429) throw Object.assign(new HeliusUnavailable('helius: rate limited (429)'), { kind: '429' });
      if (res.status >= 500) throw Object.assign(new HeliusUnavailable(`helius: HTTP ${res.status}`), { kind: 'transient' });
      if (!res.ok) throw Object.assign(new HeliusUnavailable(`helius: HTTP ${res.status}`), { kind: 'client' });
      const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string } };
      if (json.error) {
        // -32429 / "rate limit" in a JSON-RPC error body is a throttle too.
        const throttled = json.error.code === -32429 || /rate limit|too many/i.test(json.error.message ?? '');
        throw Object.assign(new HeliusUnavailable(`helius: ${method} error ${json.error.code ?? ''}`.trim()), { kind: throttled ? '429' : 'rpc' });
      }
      ok++;
      backoffMs = HELIUS_LIMITS.backoffBaseMs;
      return json.result as T;
    } catch (err) {
      const kind =
        (err as { kind?: string }).kind ?? (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError') ? 'transient' : 'transient');
      failed++;
      if (kind === 'rpc') throw err; // a valid answer (e.g. bad params): not a key health problem
      if (kind === '429') {
        rateLimited++;
        recent429.push(now());
        penaltyUntil = now() + HELIUS_LIMITS.penaltyMs; // slow everything down
      } else recentFail.push(now());
      // Back off (exponential with jitter); never hammer a throttled key.
      cooldownUntil = now() + backoffMs * (0.75 + Math.random() * 0.5);
      backoffMs = Math.min(HELIUS_LIMITS.backoffMaxMs, backoffMs * 2);
      // Sanitised: the message never carries the key or the URL.
      throw err instanceof HeliusUnavailable ? err : new HeliusUnavailable(`helius: ${kind === 'transient' ? 'timeout / network error' : kind}`);
    } finally {
      inFlight--;
    }
  }

  return {
    configured: key !== null,
    mode: cfg.mode,
    allows: (priority) => cfg.mode === 'on' && allowed(priority) && healthy(),
    capacity(priority) {
      if (cfg.mode !== 'on' || !allowed(priority) || !healthy()) return 0;
      refill();
      return Math.max(0, Math.min(Math.floor(tokens), HELIUS_LIMITS.maxInFlight - inFlight));
    },
    async call<T>(method: string, params: unknown[], priority: HeliusPriority): Promise<T> {
      if (cfg.mode !== 'on' || key === null) throw new HeliusUnavailable('lane off');
      if (!allowed(priority)) throw new HeliusUnavailable('credit guard');
      refill();
      if (tokens < 1 || inFlight >= HELIUS_LIMITS.maxInFlight) throw new HeliusUnavailable('lane at capacity');
      if (!healthy()) throw new HeliusUnavailable('key backing off');
      tokens -= 1;
      try {
        return await once<T>(key, method, params);
      } catch (err) {
        if ((err as { kind?: string }).kind !== 'rpc') log.warn('helius.failed', { method, error: err instanceof Error ? err.message : 'error' });
        throw err;
      }
    },
    async probe() {
      if (cfg.mode === 'off' || key === null) return;
      if (now() - lastProbeAt < HELIUS_LIMITS.probeEveryMs || cooldownUntil > now()) return;
      lastProbeAt = now();
      refill();
      if (tokens < 1) return;
      tokens -= 1;
      try {
        await once(key, 'getHealth', []);
        lastProbeOk = true;
      } catch {
        lastProbeOk = false;
      }
    },
    usage: () => usage,
    restoreUsage(u) {
      if (!u) return;
      const t = now();
      usage = {
        day: dayOf(t),
        dayCredits: u.day === dayOf(t) ? u.dayCredits : 0,
        month: monthOf(t),
        monthCredits: u.month === monthOf(t) ? u.monthCredits : 0,
      };
    },
    stats() {
      refill();
      prune(recent);
      prune(recent429);
      prune(recentFail);
      return {
        mode: cfg.mode,
        configured: key !== null,
        healthy: healthy(),
        requestsLastHour: recent.length,
        rateLimitedLastHour: recent429.length,
        failuresLastHour: recentFail.length,
        inFlight,
        ratePerSec: now() < penaltyUntil ? HELIUS_LIMITS.penaltyRatePerSec : HELIUS_LIMITS.ratePerSec,
        credits: {
          today: usage.dayCredits,
          dailyBudget: cfg.dailyCredits,
          month: usage.monthCredits,
          monthlyBudget: cfg.monthlyCredits,
          guard: guardShare() >= 1 ? 'stopped' : guardShare() >= HELIUS_LIMITS.guardShare ? 'essential-only' : 'normal',
        },
        // Counters only — no key material.
        ok,
        failed,
        rateLimited,
        cooldownSec: Math.max(0, Math.round((cooldownUntil - now()) / 1000)),
        probe: lastProbeOk,
      };
    },
  };
}
