/**
 * Resilient outbound HTTP for provider adapters: timeouts, bounded retries with
 * exponential backoff + jitter, and 429 / Retry-After handling.
 *
 * Only adapters call this, with URLs they construct themselves from fixed
 * provider base URLs. Nothing here accepts a URL from an API caller.
 */
import { errorMessage, type Logger } from './log';

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly status: number | null,
  ) {
    super(message);
    this.name = 'ProviderError';
  }
}

export class RateLimitedError extends ProviderError {
  constructor(
    provider: string,
    readonly retryAfterMs: number,
    /** The provider's own Retry-After / reset hint (ms) when it sent a usable one; retryAfterMs is the conservative floor. */
    readonly hintedMs: number | null = null,
  ) {
    super(`${provider} rate limited (retry after ${Math.round(retryAfterMs / 1000)}s)`, provider, 429);
    this.name = 'RateLimitedError';
  }
}

export interface HttpRequestOptions {
  provider: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  /** Longest Retry-After we are willing to sleep through inside one request. */
  maxRetryWaitMs?: number;
  /** Return null instead of throwing on 404. */
  allowNotFound?: boolean;
  /** POST with this JSON body (e.g. JSON-RPC). */
  jsonBody?: unknown;
}

export interface HttpClient {
  getJson<T = unknown>(url: string, opts: HttpRequestOptions): Promise<T | null>;
  getText(url: string, opts: HttpRequestOptions): Promise<string | null>;
  /** Upstream requests sent so far, by provider id (every attempt; diagnostics). */
  requests?(): Record<string, number>;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function parseRetryAfter(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - now);
  return null;
}

/** X-RateLimit-Reset as an absolute unix time in seconds (GMGN) → ms to wait; null when absent or not a unix time. */
export function parseRateLimitReset(value: string | null, now = Date.now()): number | null {
  const seconds = Number(value);
  if (!value || !Number.isFinite(seconds) || seconds < 1e9) return null;
  return Math.max(0, seconds * 1000 - now);
}

/** Strip query strings so keys passed as query parameters never reach logs. */
function redact(url: string): string {
  const i = url.indexOf('?');
  return i === -1 ? url : `${url.slice(0, i)}?…`;
}

/** The same for URLs quoted inside an error's text (a runtime's network error can name the URL it failed on). */
export function redactText(text: string): string {
  return text.replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']*/g, '$1?…');
}

export function createHttpClient(log: Logger, fetchFn: FetchFn = (i, init) => fetch(i, init), sleepFn = sleep): HttpClient {
  const counts: Record<string, number> = {};
  async function request(url: string, opts: HttpRequestOptions): Promise<Response | null> {
    const retries = opts.retries ?? 2;
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const maxRetryWaitMs = opts.maxRetryWaitMs ?? 8_000;
    let lastError: unknown = null;

    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        counts[opts.provider] = (counts[opts.provider] ?? 0) + 1;
        const res = await fetchFn(url, {
          method: opts.jsonBody === undefined ? 'GET' : 'POST',
          headers: {
            accept: 'application/json',
            'user-agent': 'Solume/1.0 (+https://solume.fun)',
            ...(opts.jsonBody === undefined ? {} : { 'content-type': 'application/json' }),
            ...opts.headers,
          },
          ...(opts.jsonBody === undefined ? {} : { body: JSON.stringify(opts.jsonBody) }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (res.status === 404 && opts.allowNotFound) return null;
        if (res.ok) return res;

        if (res.status === 429) {
          // Some providers send "Retry-After: 0"; treat sub-second values as unknown.
          const hinted = parseRetryAfter(res.headers.get('retry-after')) ?? parseRateLimitReset(res.headers.get('x-ratelimit-reset'));
          const waitMs = hinted !== null && hinted >= 1_000 ? hinted : 5_000 * 2 ** attempt;
          await res.body?.cancel();
          if (attempt < retries && waitMs <= maxRetryWaitMs) {
            log.warn('http.retry', { provider: opts.provider, url: redact(url), status: 429, attempt, waitMs });
            await sleepFn(waitMs);
            continue;
          }
          throw new RateLimitedError(opts.provider, Math.max(waitMs, 30_000), hinted !== null && hinted >= 1_000 ? hinted : null);
        }

        const retryable = res.status >= 500 || res.status === 408;
        await res.body?.cancel();
        lastError = new ProviderError(`${opts.provider} HTTP ${res.status}`, opts.provider, res.status);
        if (!retryable) throw lastError;
      } catch (err) {
        if (err instanceof RateLimitedError) throw err;
        if (err instanceof ProviderError && err.status !== null && err.status < 500 && err.status !== 408) throw err;
        lastError = err;
      }

      if (attempt < retries) {
        const backoff = 400 * 2 ** attempt + Math.floor(Math.random() * 250);
        log.warn('http.retry', { provider: opts.provider, url: redact(url), attempt, backoffMs: backoff, error: redactText(errorMessage(lastError)) });
        await sleepFn(backoff);
      }
    }

    if (lastError instanceof ProviderError) throw lastError;
    throw new ProviderError(`${opts.provider} request failed: ${redactText(errorMessage(lastError))}`, opts.provider, null);
  }

  return {
    async getJson<T>(url: string, opts: HttpRequestOptions): Promise<T | null> {
      const res = await request(url, opts);
      if (!res) return null;
      try {
        return (await res.json()) as T;
      } catch (err) {
        throw new ProviderError(`${opts.provider} returned invalid JSON: ${errorMessage(err)}`, opts.provider, res.status);
      }
    },
    async getText(url: string, opts: HttpRequestOptions): Promise<string | null> {
      const res = await request(url, opts);
      return res ? res.text() : null;
    },
    requests: () => ({ ...counts }),
  };
}
