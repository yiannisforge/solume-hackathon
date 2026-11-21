import { useCallback, useEffect, useRef, useState } from 'react';
import { apiGet, buildUrl, type QueryParams } from '../lib/api';
import { beginRequest, useRefresh } from '../lib/refresh';

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  /** True only while there is no data yet. */
  loading: boolean;
  /** True while refetching with data already shown. */
  refreshing: boolean;
  reload: () => void;
}

/**
 * Fetch from the Solume API, keeping the previous data on screen while a new
 * request (or a periodic refresh) is in flight. Errors keep the last good data. A manual refresh (the Live pill)
 * refetches every mounted hook; a tab that comes back to the foreground refetches at once when its data has aged past
 * the poll interval (background tabs throttle timers, so the next tick could otherwise be a long way off).
 */
export function useApi<T>(path: string | null, params: QueryParams = {}, refreshMs?: number): ApiState<T> {
  const key = path ? buildUrl(path, params) : null;
  const [state, setState] = useState<{ key: string | null; data: T | null; error: string | null; inFlight: boolean }>({
    key: null,
    data: null,
    error: null,
    inFlight: key !== null,
  });
  const [nonce, setNonce] = useState(0);
  const lastKey = useRef<string | null>(null);
  const lastAt = useRef(0);
  const { epoch } = useRefresh();
  const lastEpoch = useRef(epoch);

  useEffect(() => {
    if (!key || !path) return;
    const controller = new AbortController();
    const keyChanged = lastKey.current !== key;
    lastKey.current = key;
    // A manual refresh (the Live pill) bypasses the server's shared cache; polls and key changes use it.
    const manual = lastEpoch.current !== epoch;
    lastEpoch.current = epoch;
    setState((s) => ({ ...s, inFlight: true, ...(keyChanged ? { error: null } : {}) }));
    const done = beginRequest();
    apiGet<T>(path, params, controller.signal, { manual })
      .then((data) => {
        lastAt.current = Date.now();
        setState({ key, data, error: null, inFlight: false });
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState((s) => ({ ...s, inFlight: false, error: err instanceof Error ? err.message : 'Request failed' }));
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
      if (document.visibilityState === 'visible') setNonce((n) => n + 1);
    }, refreshMs);
    const onVisible = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastAt.current >= refreshMs) setNonce((n) => n + 1);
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
    reload,
  };
}
