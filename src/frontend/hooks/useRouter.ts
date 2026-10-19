import { useCallback, useEffect, useState } from 'react';

/** Minimal History-API router: Solume has four pages, no router library needed. */
export function usePathname(): string {
  const [path, setPath] = useState(() => window.location.pathname);
  useEffect(() => {
    const onPop = () => setPath(window.location.pathname);
    window.addEventListener('popstate', onPop);
    window.addEventListener('solume:navigate', onPop);
    return () => {
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('solume:navigate', onPop);
    };
  }, []);
  return path;
}

export function navigate(to: string): void {
  if (to === window.location.pathname + window.location.search) return;
  window.history.pushState(null, '', to);
  window.dispatchEvent(new Event('solume:navigate'));
  window.scrollTo({ top: 0 });
}

/** Query-string backed state for shareable screener views. */
export function useQueryState(): [URLSearchParams, (patch: Record<string, string | null>) => void] {
  const [search, setSearch] = useState(() => window.location.search);
  useEffect(() => {
    const onChange = () => setSearch(window.location.search);
    window.addEventListener('popstate', onChange);
    window.addEventListener('solume:navigate', onChange);
    return () => {
      window.removeEventListener('popstate', onChange);
      window.removeEventListener('solume:navigate', onChange);
    };
  }, []);
  const update = useCallback((patch: Record<string, string | null>) => {
    const params = new URLSearchParams(window.location.search);
    for (const [k, v] of Object.entries(patch)) {
      if (v === null || v === '') params.delete(k);
      else params.set(k, v);
    }
    const qs = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${qs ? `?${qs}` : ''}`);
    setSearch(qs ? `?${qs}` : '');
  }, []);
  return [new URLSearchParams(search), update];
}
