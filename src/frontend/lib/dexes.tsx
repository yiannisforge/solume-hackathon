import { createContext, useContext, useEffect, useState } from 'react';
import type { AppConfigResponse } from '../../shared/api-types';
import { TRACKED_FAMILIES, type TrackedFamily } from '../../shared/venues';
import { apiGet } from './api';

/**
 * The DEXes switched on (server feature flags DEX_METEORA / DEX_RAYDIUM / DEX_ORCA, served by GET /api/config). Every
 * DEX control, label and explanation reads this, so a DEX switched off simply does not exist in the UI. Outside a
 * provider (component tests) every tracked DEX is on.
 */
const DexesContext = createContext<readonly TrackedFamily[]>(TRACKED_FAMILIES);

export const DexesProvider = DexesContext.Provider;

export function useDexes(): readonly TrackedFamily[] {
  return useContext(DexesContext);
}

/** Retry a failed config read this many times (1 s, 2 s, 4 s) before rendering with every tracked DEX. */
const RETRIES = 3;

/** The enabled DEXes from the server; null until known (the app renders its content only once it is). */
export function useEnabledDexes(): readonly TrackedFamily[] | null {
  const [dexes, setDexes] = useState<readonly TrackedFamily[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (attempt: number) => {
      apiGet<AppConfigResponse>('/api/config')
        .then((r) => {
          const on = TRACKED_FAMILIES.filter((f) => r.dexes?.includes(f));
          if (!cancelled) setDexes(on.length > 0 ? on : TRACKED_FAMILIES);
        })
        .catch(() => {
          if (cancelled) return;
          // The server still serves only the DEXes switched on; this only decides which controls are drawn.
          if (attempt >= RETRIES) setDexes(TRACKED_FAMILIES);
          else timer = setTimeout(() => load(attempt + 1), 1_000 * 2 ** attempt);
        });
    };
    load(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);
  return dexes;
}
