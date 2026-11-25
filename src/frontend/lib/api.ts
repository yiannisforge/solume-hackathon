/** Typed client for Solume's own Worker API (the browser never calls third parties). */
import type { ApiErrorBody } from '../../shared/api-types';
import { noteServerTime } from './clock';

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The server's Retry-After (ms), when it sent one (429 rate limit, 503 maintenance). */
    readonly retryAfterMs: number | null = null,
  ) {
    super(message);
  }
}

/** Retry-After as seconds or an HTTP date, in ms from now; null when absent or unusable. */
export function parseRetryAfterMs(v: string | null, now = Date.now()): number | null {
  if (!v) return null;
  const s = Number(v);
  if (Number.isFinite(s) && s >= 0) return s * 1_000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - now) : null;
}

export type QueryParams = Record<string, string | number | boolean | undefined | null>;

export function buildUrl(path: string, params: QueryParams = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    qs.set(k, String(v));
  }
  const s = qs.toString();
  return s ? `${path}?${s}` : path;
}

/** Sent on a manual refresh (the Live pill): the server answers from the live service now instead of its shared cache. */
export const REFRESH_HEADER = 'x-solume-refresh';

export async function apiGet<T>(path: string, params: QueryParams = {}, signal?: AbortSignal, opts: { manual?: boolean } = {}): Promise<T> {
  const sentAt = Date.now();
  const res = await fetch(buildUrl(path, params), { signal: signal ?? null, headers: { accept: 'application/json', ...(opts.manual ? { [REFRESH_HEADER]: '1' } : {}) } });
  // The server's clock (Date + time spent in a shared cache): the page measures every age against it.
  const date = res.headers.get('date');
  if (date) noteServerTime(Date.parse(date), Number(res.headers.get('age') ?? 0) || 0, sentAt, Date.now());
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as ApiErrorBody;
      if (body?.error?.message) message = body.error.message;
    } catch {
      // non-JSON error body
    }
    throw new ApiRequestError(message, res.status, parseRetryAfterMs(res.headers.get('retry-after')));
  }
  return (await res.json()) as T;
}
