/** Typed client for Solume's own Worker API (the browser never calls third parties). */
import type { ApiErrorBody } from '../../shared/api-types';

export class ApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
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
  const res = await fetch(buildUrl(path, params), { signal: signal ?? null, headers: { accept: 'application/json', ...(opts.manual ? { [REFRESH_HEADER]: '1' } : {}) } });
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    try {
      const body = (await res.json()) as ApiErrorBody;
      if (body?.error?.message) message = body.error.message;
    } catch {
      // non-JSON error body
    }
    throw new ApiRequestError(message, res.status);
  }
  return (await res.json()) as T;
}
