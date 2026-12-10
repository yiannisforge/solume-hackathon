/**
 * Solana RPC access for the on-chain collector (HTTP + WebSocket).
 *
 * Measured (Oct 2026):
 *   api.mainnet-beta.solana.com   403 "Your IP or provider is blocked" from Cloudflare (HTTP and WS)
 *   rpc.solanatracker.io/public   WS: logsSubscribe confirmed and streaming. HTTP: since late Oct 2026 a small keyless
 *                                 quota per window (~15–20 calls from Cloudflare), then JSON-RPC -32401 "The free public
 *                                 RPC now requires an API key" with HTTP 429 and a counting-down Retry-After (a free
 *                                 key exists, but needs a sign-up).
 *   solana-rpc.publicnode.com     HTTP serves getSignaturesForAddress / getTransaction / getMultipleAccounts keyless
 *                                 (≤ 10 accounts per getMultipleAccounts); throttles Cloudflare's shared egress (-32005).
 *   Keyless capacity measured together: ~15–25 successful requests a minute.
 *
 * The keyed endpoint (one Helius API key, see helius.ts; at most one per client) comes first; when it cannot take a
 * request (cooling, paced out, out of credits) a keyless endpoint does, and a keyless endpoint never delays it. The
 * keyed endpoint has a credit bucket: refilled at min(daily limit / day, what is left of the monthly limit over the
 * rest of the UTC month), holding at most ten minutes of it. Usage and the bucket are persisted, so a deploy neither
 * resets the budget nor hands out a fresh burst.
 *
 * Every endpoint is tried by health and pace, not blindly in order: each has its own state —
 *   healthy  → requests spaced by its current interval (starts at startIntervalMs, eased toward minIntervalMs by
 *              successes; doubled on a throttle);
 *   cooling  → nothing is sent until its cooldown ends (server Retry-After, else exponential backoff);
 *   probing  → after a cooldown exactly one request is let through; success closes it, failure cools it again longer.
 * A throttle or failure on one endpoint never cools another. Solana Tracker's "requires an API key" (-32401) is its
 * keyless quota: a throttle (Retry-After, else backoff 15 s doubling to 10 min). On a keyed endpoint -32401 / HTTP
 * 401 / 403 / "max usage" mean the key itself is refused: it cools for 30 minutes (doubling to 6 h). When no endpoint
 * can take a request within a short wait the call fails fast with RpcBusyError and NOTHING is sent, so callers can
 * stop for the tick without counting a provider failure. URLs (which can carry a key) never appear in errors or stats.
 *
 * An optional provider can be put before the keyless ones with the SOLANA_RPC_URL / SOLANA_WS_URL secrets.
 */
import type { HttpClient } from '../lib/http';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';

export interface RpcEndpoint {
  name: string;
  /** JSON-RPC over HTTP; null = WebSocket only. */
  http: string | null;
  ws: string | null;
  /** Fastest spacing between requests (adaptive pacing never goes below it). */
  minIntervalMs?: number;
  /** Spacing to start with (eased toward minIntervalMs by successes); defaults to minIntervalMs. */
  startIntervalMs?: number;
  /** The keyed endpoint: its credit limits per UTC day / month. It serves before the keyless ones. At most one per client. */
  credits?: { daily: number; monthly: number };
}

export function rpcEndpoints(env: { SOLANA_RPC_URL?: string; SOLANA_WS_URL?: string }): RpcEndpoint[] {
  const custom = env.SOLANA_RPC_URL?.trim();
  const customWs = env.SOLANA_WS_URL?.trim();
  return [
    ...(custom ? [{ name: 'custom', http: custom, ws: customWs || custom.replace(/^http/, 'ws'), minIntervalMs: 250 }] : []),
    // Keyless HTTP that still serves the collector's methods; never used for the stream.
    { name: 'publicnode', http: 'https://solana-rpc.publicnode.com', ws: null, minIntervalMs: 1_000 },
    // The stream (logsSubscribe) still works keyless; its HTTP is kept as a last resort in case the keyless tier returns.
    { name: 'solanatracker-public', http: 'https://rpc.solanatracker.io/public', ws: 'wss://rpc.solanatracker.io/public', minIntervalMs: 1_000 },
  ];
}

/** Per-endpoint counters for diagnostics and the minute stats line (cumulative). */
export interface RpcEndpointStats {
  name: string;
  state: 'healthy' | 'cooling' | 'probing' | 'ws-only' | 'exhausted';
  requests: number;
  ok: number;
  throttled: number;
  authRequired: number;
  failed: number;
  timeouts: number;
  unsupported: number;
  methodErrors: number;
  consecutiveFailures: number;
  intervalMs: number;
  cooldownSec: number;
  lastOkAt: number | null;
  lastError: string | null;
  /** The keyed endpoint: credits used today / this UTC month, their limits, the current refill rate and bucket. */
  credits?: { today: number; dailyLimit: number; month: number; monthlyLimit: number; perMin: number; tokens: number };
}

export interface RpcStats {
  /** Calls refused locally because no endpoint could take them (nothing was sent). */
  busy: number;
  endpoints: RpcEndpointStats[];
  byMethod: Record<string, number>;
}

/** Credits used by the keyed endpoint (persisted so a restart cannot reset the guard or refill the bucket). */
export interface CreditUsage {
  day: string;
  dayUsed: number;
  month: string;
  monthUsed: number;
  tokens: number;
  at: number;
}

export interface RpcCallOptions {
  /** Only the keyed endpoint may serve the call (a request shaped for it, such as 100 accounts a call): when it cannot, nothing is sent to a keyless one. */
  keyedOnly?: boolean;
}

export interface RpcClient {
  /** Throws RpcBusyError when nothing could be sent. */
  call<T>(method: string, params: unknown[], opts?: RpcCallOptions): Promise<T>;
  health(): { name: string; ok: number; failed: number; lastError: string | null; cooldownUntil: number }[];
  /** Roughly how many requests can be sent within this many milliseconds (healthy endpoints, pace, credits). */
  capacity?(withinMs: number): number;
  /** Sustainable requests per second: the keyless share plus the keyed endpoint's current credit refill rate. */
  budgetPerSec?(): number;
  stats?(): RpcStats;
  /** The keyed endpoint's credit usage, under its name (persisted across restarts). */
  usage?(): Record<string, CreditUsage>;
  restoreUsage?(saved: Record<string, CreditUsage> | undefined): void;
}

class RpcError extends Error {
  constructor(
    message: string,
    readonly kind: 'throttle' | 'auth' | 'transient' | 'unsupported' | 'method',
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/** No endpoint could take the request now (all cooling, or none free within the wait): nothing was sent. */
export class RpcBusyError extends Error {
  override name = 'RpcBusyError';
}

export const isRpcBusy = (err: unknown): boolean => err instanceof RpcBusyError || (err instanceof Error && err.name === 'RpcBusyError');

export const RPC_LIMITS = {
  /** Wait this long for an endpoint's next pacing slot inside one call; beyond it the call is refused (RpcBusyError). */
  maxWaitMs: 1_500,
  /** A request still unanswered after this is a transient failure (keeps one call from holding the 10 s alarm tick). */
  timeoutMs: 8_000,
  /** Throttle / transient backoff: base, doubled per consecutive failure, capped. A server Retry-After wins when longer. */
  backoffBaseMs: 15_000,
  backoffMaxMs: 10 * 60_000,
  transientBaseMs: 5_000,
  /** Credentials refused: base cooldown, doubled per consecutive refusal, capped. */
  authBaseMs: 30 * 60_000,
  authMaxMs: 6 * 3_600_000,
  /** A method an endpoint does not serve is skipped there for this long. */
  unsupportedMs: 30 * 60_000,
  /** Pace: doubled on a throttle up to this; each success brings it 3 % back toward the endpoint's minimum. */
  maxIntervalMs: 10_000,
  recovery: 0.97,
  /** Keyless endpoints together: the sustainable rate the collector plans with (measured ~0.3–0.4/s, bursts ~1/s). */
  keylessPerSec: 1,
  /** The keyed endpoint's credit bucket holds this much of its refill rate (at least creditBurstMin). */
  creditBurstMs: 10 * 60_000,
  creditBurstMin: 20,
  /** Endpoints one call may try (a slow failure on each must not hold the 10 s tick). */
  maxAttempts: 3,
} as const;

interface CreditState {
  daily: number;
  monthly: number;
  day: string;
  dayUsed: number;
  month: string;
  monthUsed: number;
  tokens: number;
  at: number;
}

interface EndpointState {
  e: RpcEndpoint;
  base: number;
  intervalMs: number;
  nextAt: number;
  cooldownUntil: number;
  /** After a cooldown: let one request through before trusting the endpoint again. */
  halfOpen: boolean;
  inFlight: number;
  backoffMs: number;
  authBackoffMs: number;
  unsupportedUntil: Map<string, number>;
  credit: CreditState | null;
  requests: number;
  ok: number;
  throttled: number;
  authRequired: number;
  failed: number;
  timeouts: number;
  unsupported: number;
  methodErrors: number;
  consecutiveFailures: number;
  lastOkAt: number | null;
  lastError: string | null;
}

export interface RpcClientOptions {
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxWaitMs?: number;
}

const DAY_MS = 86_400_000;
const dayOf = (t: number) => new Date(t).toISOString().slice(0, 10);
const monthOf = (t: number) => new Date(t).toISOString().slice(0, 7);
const monthEnd = (t: number) => {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
};

/** Errors and stats never carry a key: strip anything that looks like one. */
const redactKeys = (s: string) => s.replace(/(api[-_]?key=)[^&\s"']*/gi, '$1…');
/** An endpoint URL reduced to scheme and host: a key may sit in its path or query (a private RPC URL usually has one). */
const hostOnly = (url: string) => { try { const u = new URL(url); return `${u.protocol}//${u.host}/…`; } catch { return '…'; } };

const parseRetryAfter = (v: string | null): number | null => {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s)) return s >= 1 ? s * 1000 : null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : null;
};

/** JSON-RPC / HTTP failure → what it says about the endpoint. */
function classify(status: number, body: { error?: { code?: number; message?: string } } | null, retryAfterMs: number | null, keyed: boolean): RpcError | null {
  const err = body?.error;
  const msg = err?.message ?? '';
  const code = err?.code;
  if (keyed && (code === -32401 || status === 401 || status === 403 || /invalid api key|max usage|usage limit|credits? (exhausted|exceeded)/i.test(msg)))
    return new RpcError(`key refused (${code ?? status})`, 'auth');
  if (err) {
    if (code === -32401 || /api key|unauthori[sz]ed|forbidden/i.test(msg)) {
      // Solana Tracker's keyless tier says "requires an API key" when its per-window quota is used up, usually as
      // HTTP 429 with a counting-down Retry-After, sometimes without one; it answers again within minutes. Measured
      // in production (31 Oct 2026): treating the bare refusal as a key requirement idled the endpoint for 30 min.
      return new RpcError(retryAfterMs !== null ? `keyless quota used up (${code ?? status})` : `keyless refusal, backing off (${code ?? status})`, 'throttle', retryAfterMs);
    }
    if (code === 429 || code === -32429 || /rate limit|too many requests/i.test(msg)) return new RpcError(`rate limited (${code})`, 'throttle', retryAfterMs);
    if (code === -32601 || /method not found|not supported|not available on this|history is not available/i.test(msg)) return new RpcError(`unsupported: ${msg.slice(0, 80)}`, 'unsupported');
    // -32005 node behind, -32004 block not available, 5xx-style server errors: try elsewhere / later.
    if (code === -32005 || code === -32004 || code === -32603 || (typeof code === 'number' && code <= -32000 && code > -32100)) return new RpcError(`node error ${code}: ${msg.slice(0, 80)}`, 'transient');
    return new RpcError(`${code ?? ''} ${msg.slice(0, 100)}`.trim(), 'method');
  }
  if (status === 429) return new RpcError('rate limited (HTTP 429)', 'throttle', retryAfterMs);
  if (status === 401 || status === 403) return new RpcError(`HTTP ${status}`, 'auth');
  if (status >= 400) return new RpcError(`HTTP ${status}`, 'transient');
  return null;
}

export function createRpcClient(_http: HttpClient | null, endpoints: RpcEndpoint[], log: Logger, now: () => number = Date.now, opts: RpcClientOptions = {}): RpcClient {
  const fetchFn = opts.fetchFn ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const maxWaitMs = opts.maxWaitMs ?? RPC_LIMITS.maxWaitMs;
  // Errors and stats never carry a key: neither as a query parameter nor inside an endpoint's own URL.
  const endpointUrls = endpoints.flatMap((e) => [e.http, e.ws]).filter((u): u is string => !!u).sort((x, y) => y.length - x.length);
  const redact = (text: string) => endpointUrls.reduce((t, u) => t.split(u).join(hostOnly(u)), redactKeys(text));

  /** Credits per millisecond: the daily limit spread over a day, never faster than the month's remainder allows. */
  const rateOf = (c: CreditState, t: number): number => {
    if (c.dayUsed >= c.daily || c.monthUsed >= c.monthly) return 0;
    return Math.min(c.daily / DAY_MS, (c.monthly - c.monthUsed) / Math.max(3_600_000, monthEnd(t) - t));
  };
  const burstOf = (c: CreditState, t: number) => Math.max(RPC_LIMITS.creditBurstMin, rateOf(c, t) * RPC_LIMITS.creditBurstMs);
  const refill = (c: CreditState, t: number) => {
    if (c.day !== dayOf(t)) Object.assign(c, { day: dayOf(t), dayUsed: 0 });
    if (c.month !== monthOf(t)) Object.assign(c, { month: monthOf(t), monthUsed: 0 });
    const rate = rateOf(c, t);
    c.tokens = rate === 0 ? Math.min(c.tokens, 0) : Math.min(burstOf(c, t), c.daily - c.dayUsed, c.monthly - c.monthUsed, c.tokens + Math.max(0, t - c.at) * rate);
    c.at = t;
  };

  const t0 = now();
  const state: EndpointState[] = endpoints.map((e) => {
    const credit: CreditState | null = e.credits ? { daily: e.credits.daily, monthly: e.credits.monthly, day: dayOf(t0), dayUsed: 0, month: monthOf(t0), monthUsed: 0, tokens: 0, at: t0 } : null;
    if (credit) credit.tokens = burstOf(credit, t0);
    return {
      e,
      base: e.minIntervalMs ?? 1_000,
      intervalMs: Math.max(e.minIntervalMs ?? 1_000, e.startIntervalMs ?? 0),
      nextAt: 0,
      cooldownUntil: 0,
      halfOpen: false,
      inFlight: 0,
      backoffMs: RPC_LIMITS.backoffBaseMs,
      authBackoffMs: RPC_LIMITS.authBaseMs,
      unsupportedUntil: new Map(),
      credit,
      requests: 0,
      ok: 0,
      throttled: 0,
      authRequired: 0,
      failed: 0,
      timeouts: 0,
      unsupported: 0,
      methodErrors: 0,
      consecutiveFailures: 0,
      lastOkAt: null,
      lastError: null,
    };
  });
  // One keyed endpoint at most: the client is never built with a second one.
  const keyedAll = state.filter((s) => s.credit !== null && s.e.http !== null);
  if (keyedAll.length > 1) throw new Error('RPC client: at most one keyed endpoint');
  const keyed: EndpointState | null = keyedAll[0] ?? null;
  const keyless = state.filter((s) => s.credit === null);
  let busy = 0;
  const byMethod: Record<string, number> = {};

  const outOfCredits = (s: EndpointState, t: number) => {
    if (!s.credit) return false;
    refill(s.credit, t);
    return s.credit.tokens < 1;
  };
  const usable = (s: EndpointState, method: string, t: number) =>
    s.e.http !== null && s.cooldownUntil <= t && (s.unsupportedUntil.get(method) ?? 0) <= t && !(s.halfOpen && s.inFlight > 0) && !outOfCredits(s, t);
  /** The keyed endpoint first; when it cannot take the request, the keyless endpoint that is free soonest. */
  const pick = (method: string, exclude: Set<EndpointState>, keyedOnly = false): EndpointState | null => {
    const t = now();
    const ready = (s: EndpointState) => !exclude.has(s) && usable(s, method, t) && s.nextAt - t <= maxWaitMs;
    if (keyed && ready(keyed)) return keyed;
    if (keyedOnly) return null;
    let best: EndpointState | null = null;
    for (const s of keyless) {
      if (!ready(s)) continue;
      if (!best || Math.max(s.nextAt, t) < Math.max(best.nextAt, t)) best = s;
    }
    return best;
  };

  const cool = (s: EndpointState, err: RpcError) => {
    const t = now();
    s.halfOpen = true;
    s.consecutiveFailures++;
    if (err.kind === 'auth') {
      s.authRequired++;
      s.cooldownUntil = t + s.authBackoffMs;
      s.authBackoffMs = Math.min(RPC_LIMITS.authMaxMs, s.authBackoffMs * 2);
    } else if (err.kind === 'throttle') {
      s.throttled++;
      s.cooldownUntil = t + Math.max(err.retryAfterMs ?? 0, s.backoffMs);
      s.backoffMs = Math.min(RPC_LIMITS.backoffMaxMs, s.backoffMs * 2);
      s.intervalMs = Math.min(RPC_LIMITS.maxIntervalMs, s.intervalMs * 2);
    } else {
      s.failed++;
      s.cooldownUntil = t + Math.max(RPC_LIMITS.transientBaseMs, s.backoffMs / 3);
      s.backoffMs = Math.min(RPC_LIMITS.backoffMaxMs, s.backoffMs * 2);
    }
  };

  async function request<T>(s: EndpointState, method: string, params: unknown[]): Promise<T> {
    let res: Response;
    try {
      res = await fetchFn(s.e.http!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: AbortSignal.timeout(RPC_LIMITS.timeoutMs),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
        s.timeouts++;
        throw new RpcError('timeout', 'transient');
      }
      throw new RpcError(`network: ${redact(errorMessage(err)).slice(0, 80)}`, 'transient');
    }
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
    type Body = { result?: T; error?: { code?: number; message?: string } };
    let body: Body | null;
    try {
      body = (await res.json()) as Body;
    } catch {
      body = null;
    }
    const bad = classify(res.status, body, retryAfter, s.credit !== null);
    if (bad) throw bad;
    if (body === null || !('result' in body)) throw new RpcError('empty response', 'transient');
    return body.result as T;
  }

  return {
    async call<T>(method: string, params: unknown[], callOpts: RpcCallOptions = {}): Promise<T> {
      byMethod[method] = (byMethod[method] ?? 0) + 1;
      const tried = new Set<EndpointState>();
      let lastErr: RpcError | null = null;
      for (;;) {
        const s = tried.size < RPC_LIMITS.maxAttempts ? pick(method, tried, callOpts.keyedOnly === true) : null;
        if (!s) {
          if (lastErr) throw new Error(`${method}: ${lastErr.message}`);
          busy++;
          throw new RpcBusyError(`${method}: no RPC endpoint available now`);
        }
        const t = now();
        const wait = Math.max(0, s.nextAt - t);
        // Reserve the slot (and the credit) before waiting, so concurrent callers spread over later slots.
        s.nextAt = Math.max(s.nextAt, t) + s.intervalMs;
        if (s.credit) {
          s.credit.tokens -= 1;
          s.credit.dayUsed++;
          s.credit.monthUsed++;
        }
        if (wait > 0) await sleep(wait);
        tried.add(s);
        s.requests++;
        s.inFlight++;
        try {
          const result = await request<T>(s, method, params);
          s.ok++;
          s.halfOpen = false;
          s.consecutiveFailures = 0;
          s.lastOkAt = now();
          s.backoffMs = RPC_LIMITS.backoffBaseMs;
          s.authBackoffMs = RPC_LIMITS.authBaseMs;
          s.intervalMs = Math.max(s.base, s.intervalMs * RPC_LIMITS.recovery);
          return result;
        } catch (err) {
          const e = err instanceof RpcError ? err : new RpcError(redact(errorMessage(err)).slice(0, 100), 'transient');
          s.lastError = `${method}: ${e.message}`.slice(0, 160);
          if (e.kind === 'method') {
            // A genuine answer (e.g. invalid params): not the endpoint's fault, and no other endpoint would differ.
            s.methodErrors++;
            throw new Error(`${method}: ${e.message}`, { cause: err });
          }
          if (e.kind === 'unsupported') {
            s.unsupported++;
            s.unsupportedUntil.set(method, now() + RPC_LIMITS.unsupportedMs);
          } else cool(s, e);
          log.warn('rpc.failed', { endpoint: s.e.name, method, kind: e.kind, error: e.message, cooldownSec: Math.round(Math.max(0, s.cooldownUntil - now()) / 1000) });
          lastErr = e;
        } finally {
          s.inFlight--;
        }
      }
    },
    capacity(withinMs: number): number {
      const t = now();
      let n = 0;
      for (const s of state) {
        if (s.e.http === null || s.cooldownUntil > t || outOfCredits(s, t)) continue;
        let m: number;
        if (s.halfOpen) m = s.inFlight > 0 ? 0 : 1;
        else {
          const start = Math.max(0, s.nextAt - t);
          m = start <= withinMs ? 1 + Math.floor((withinMs - start) / s.intervalMs) : 0;
        }
        n += s.credit ? Math.min(m, Math.floor(s.credit.tokens)) : m;
      }
      return n;
    },
    budgetPerSec(): number {
      const t = now();
      let r = keyless.some((s) => s.e.http !== null) ? RPC_LIMITS.keylessPerSec : 0;
      if (keyed) {
        refill(keyed.credit!, t);
        // A key refused or cooling for long is not planned with (the keyless endpoints carry on within their own budget).
        if (keyed.cooldownUntil - t < 60_000) r += rateOf(keyed.credit!, t) * 1000;
      }
      return r;
    },
    stats(): RpcStats {
      const t = now();
      return {
        busy,
        byMethod: { ...byMethod },
        endpoints: state.map((s) => {
          const c = s.credit;
          if (c) refill(c, t);
          return {
            name: s.e.name,
            state: s.e.http === null ? 'ws-only' : s.cooldownUntil > t ? 'cooling' : c && rateOf(c, t) === 0 ? 'exhausted' : s.halfOpen ? 'probing' : 'healthy',
            requests: s.requests,
            ok: s.ok,
            throttled: s.throttled,
            authRequired: s.authRequired,
            failed: s.failed,
            timeouts: s.timeouts,
            unsupported: s.unsupported,
            methodErrors: s.methodErrors,
            consecutiveFailures: s.consecutiveFailures,
            intervalMs: Math.round(s.intervalMs),
            cooldownSec: Math.max(0, Math.round((s.cooldownUntil - t) / 1000)),
            lastOkAt: s.lastOkAt,
            lastError: s.lastError,
            ...(c
              ? { credits: { today: c.dayUsed, dailyLimit: c.daily, month: c.monthUsed, monthlyLimit: c.monthly, perMin: Math.round(rateOf(c, t) * 600_000) / 10, tokens: Math.floor(c.tokens) } }
              : {}),
          };
        }),
      };
    },
    usage() {
      const c = keyed?.credit;
      return keyed && c ? { [keyed.e.name]: { day: c.day, dayUsed: c.dayUsed, month: c.month, monthUsed: c.monthUsed, tokens: c.tokens, at: c.at } } : {};
    },
    restoreUsage(saved) {
      if (!saved || typeof saved !== 'object' || !keyed) return;
      const t = now();
      const u = saved[keyed.e.name];
      if (!u || typeof u.monthUsed !== 'number' || typeof u.dayUsed !== 'number') return;
      const c = keyed.credit!;
      if (u.day === dayOf(t)) c.dayUsed = Math.max(c.dayUsed, u.dayUsed);
      if (u.month === monthOf(t)) c.monthUsed = Math.max(c.monthUsed, u.monthUsed);
      // The bucket continues from where it was: a restart does not hand out a fresh burst.
      if (typeof u.tokens === 'number' && typeof u.at === 'number' && u.at <= t) {
        c.tokens = Math.min(c.tokens, u.tokens);
        c.at = u.at;
      }
      refill(c, t);
    },
    health: () => state.map((s) => ({ name: s.e.name, ok: s.ok, failed: s.failed + s.throttled + s.authRequired, lastError: s.lastError, cooldownUntil: s.cooldownUntil })),
  };
}

/** getTransaction options for current transaction formats (v0 and v1). */
export const TX_OPTIONS = { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' } as const;
