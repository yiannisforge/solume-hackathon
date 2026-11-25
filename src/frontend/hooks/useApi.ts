import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiRequestError, apiGet, buildUrl, type QueryParams } from '../lib/api';
import { clockNow } from '../lib/clock';
import { beginRequest, useRefresh } from '../lib/refresh';

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  /** True only while there is no data yet. */
  loading: boolean;
  /** True while refetching with data already shown. */
  refreshing: boolean;
  /**
   * The last refresh failed while earlier data is still shown: that data is the last valid answer, not a current one.
   * Cleared by the next successful answer.
   */
  failing: boolean;
  /** When the current run of failures began (page clock), or null. */
  failedSince: number | null;
  /** When the next automatic attempt will be made after a failure (page clock), or null when polling normally. */
  retryAt: number | null;
  reload: () => void;
}

/** Longest wait between automatic attempts while a request keeps failing. */
export const MAX_BACKOFF_MS = 5 * 60_000;

/**
 * Wait before the next automatic attempt after `failures` consecutive failures: the poll interval doubled per failure
 * (10 s, 20 s, 40 s … up to 5 min), and never sooner than the server's Retry-After.
 */
export function backoffMs(failures: number, pollMs: number, retryAfterMs: number | null): number {
  const exp = Math.min(MAX_BACKOFF_MS, pollMs * 2 ** Math.max(0, failures - 1));
  return Math.max(exp, Math.min(MAX_BACKOFF_MS, retryAfterMs ?? 0));
}

/**
 * Fetch from the Solume API, keeping the previous data on screen while a new
 * request (or a periodic refresh) is in flight. Errors keep the last good data but say so (`failing`), and the
 * automatic polling backs off (exponentially, honouring Retry-After) instead of hammering a failing server. A manual
 * refresh (the Live pill) refetches every mounted hook at once; a tab that comes back to the foreground refetches at
 * once when its data has aged past the poll interval (background tabs throttle timers, so the next tick could
 * otherwise be a long way off) — unless a backoff is still running.
 */
export function useApi<T>(path: string | null, params: QueryParams = {}, refreshMs?: number): ApiState<T> {
  const key = path ? buildUrl(path, params) : null;
  const [state, setState] = useState<{ key: string | null; data: T | null; error: string | null; inFlight: boolean; failedSince: number | null; retryAt: number | null }>({
    key: null,
    data: null,
    error: null,
    inFlight: key !== null,
    failedSince: null,
    retryAt: null,
  });
  const [nonce, setNonce] = useState(0);
  const lastKey = useRef<string | null>(null);
  const lastAt = useRef(0);
  const failures = useRef(0);
  /** No automatic attempt before this (device clock). */
  const holdUntil = useRef(0);
  const { epoch } = useRefresh();
  const lastEpoch = useRef(epoch);

  useEffect(() => {
    if (!key || !path) return;
    const controller = new AbortController();
    const keyChanged = lastKey.current !== key;
    lastKey.current = key;
    if (keyChanged) {
      failures.current = 0;
      holdUntil.current = 0;
    }
    // A manual refresh (the Live pill) bypasses the server's shared cache; polls and key changes use it.
    const manual = lastEpoch.current !== epoch;
    lastEpoch.current = epoch;
    setState((s) => ({ ...s, inFlight: true, ...(keyChanged ? { error: null, failedSince: null, retryAt: null } : {}) }));
    const done = beginRequest();
    apiGet<T>(path, params, controller.signal, { manual })
      .then((data) => {
        lastAt.current = Date.now();
        failures.current = 0;
        holdUntil.current = 0;
        setState({ key, data, error: null, inFlight: false, failedSince: null, retryAt: null });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        failures.current++;
        const wait = backoffMs(failures.current, refreshMs ?? 10_000, err instanceof ApiRequestError ? err.retryAfterMs : null);
        holdUntil.current = Date.now() + wait;
        const at = clockNow();
        setState((s) => ({ ...s, inFlight: false, error: err instanceof Error ? err.message : 'Request failed', failedSince: s.failedSince ?? at, retryAt: refreshMs ? at + wait : null }));
      })
      .finally(done);
    return () => {
      controller.abort();
      done();
    };
    // `params` is captured through `key`; `epoch` is the manual refresh.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, nonce, epoch]);

  useEffect(() => {
    if (!refreshMs || !key) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === 'visible' && Date.now() >= holdUntil.current) setNonce((n) => n + 1);
    }, refreshMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAt.current >= refreshMs && Date.now() >= holdUntil.current) setNonce((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refreshMs, key]);

  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return {
    data: state.data,
    error: state.error,
    loading: state.data === null && state.error === null,
    refreshing: state.inFlight && state.data !== null,
    failing: state.error !== null && state.data !== null,
    failedSince: state.failedSince,
    retryAt: state.retryAt,
    reload,
  };
}
