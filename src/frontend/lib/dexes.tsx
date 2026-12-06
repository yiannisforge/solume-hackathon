import { createContext, useContext, useEffect, useState } from 'react';
import type { AppConfigResponse } from '../../shared/api-types';
import { DEFAULT_TOKEN_MARKET_PROVIDER, TIMEFRAMES, TOKEN_MARKET_FALLBACK, TOKEN_MARKET_INFO, TOKEN_MARKET_PROVIDERS, type Timeframe, type TokenMarketProviderId } from '../../shared/domain';
import { TRACKED_FAMILIES, type TrackedFamily } from '../../shared/venues';
import { apiGet } from './api';

/**
 * The token-market provider (server TOKEN_MARKET_PROVIDER, from GET /api/config): its name, the timeframes it reports
 * token volume for, and those with a token price change (its own windows plus any Solume computes from its samples).
 */
export interface TokenMarketView {
  provider: TokenMarketProviderId;
  label: string;
  timeframes: readonly Timeframe[];
  changeTimeframes: readonly Timeframe[];
  /**
   * The source that serves the assets the provider cannot (CoinGecko → Jupiter), with the windows IT reports token
   * volume for. Absent = the provider serves every asset itself; each asset then needs no source label of its own.
   */
  fallback?: { provider: TokenMarketProviderId; label: string; timeframes: readonly Timeframe[] };
}

export function tokenMarketView(provider: TokenMarketProviderId): TokenMarketView {
  const fallback = TOKEN_MARKET_FALLBACK[provider];
  return {
    provider,
    label: TOKEN_MARKET_INFO[provider].label,
    timeframes: TOKEN_MARKET_INFO[provider].timeframes,
    changeTimeframes: TOKEN_MARKET_INFO[provider].changeTimeframes,
    ...(fallback ? { fallback: { provider: fallback, label: TOKEN_MARKET_INFO[fallback].label, timeframes: TOKEN_MARKET_INFO[fallback].timeframes } } : {}),
  };
}

/** Outside a provider (component tests): the default provider. */
const TokenMarketContext = createContext<TokenMarketView>(tokenMarketView(DEFAULT_TOKEN_MARKET_PROVIDER));
export const TokenMarketProvider = TokenMarketContext.Provider;

export function useTokenMarket(): TokenMarketView {
  return useContext(TokenMarketContext);
}

/** The provider view from GET /api/config (this build's default when the response names none it knows). */
export function readTokenMarket(r: AppConfigResponse): TokenMarketView {
  const p = r.tokenMarket?.provider;
  if (!p || !(TOKEN_MARKET_PROVIDERS as readonly string[]).includes(p)) return tokenMarketView(DEFAULT_TOKEN_MARKET_PROVIDER);
  const timeframes = TIMEFRAMES.filter((tf) => r.tokenMarket!.timeframes.includes(tf));
  // A server without the field (the previous version, during a deploy) is read as this build's provider definition.
  const change = r.tokenMarket!.changeTimeframes ?? TOKEN_MARKET_INFO[p].changeTimeframes;
  const changeTimeframes = TIMEFRAMES.filter((tf) => change.includes(tf));
  // The fallback source, as the server names it; a server that names none (or one this build does not know) has none
  // for labelling purposes, unless this build's own definition of the provider has one.
  const fb = r.tokenMarket!.fallback;
  const known = fb && (TOKEN_MARKET_PROVIDERS as readonly string[]).includes(fb.provider) && fb.provider !== p ? fb : null;
  const builtIn = tokenMarketView(p).fallback;
  const fallback = known ? { provider: known.provider, label: known.label || TOKEN_MARKET_INFO[known.provider].label, timeframes: TIMEFRAMES.filter((tf) => known.timeframes.includes(tf)) } : builtIn;
  return { provider: p, label: r.tokenMarket!.label || TOKEN_MARKET_INFO[p].label, timeframes, changeTimeframes, ...(fallback ? { fallback } : {}) };
}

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

/**
 * Market Activity (CoinGecko on-chain pools; server MARKET_ACTIVITY plus its key, served by GET /api/config): whether
 * the card offers its panel. Off unless the server says it is on — outside a provider (component tests), on a server
 * without the field, and when the config read fails — so the panel simply does not exist there.
 */
const MarketActivityContext = createContext<boolean>(false);

export const MarketActivityProvider = MarketActivityContext.Provider;

export function useMarketActivity(): boolean {
  return useContext(MarketActivityContext);
}

/**
 * The optional integrations the server has enabled and configured (GET /api/config `integrations`): the Alpaca
 * underlying-market layer and Helius RPC reads. Only the page's provider attribution reads this. Off unless the server
 * says otherwise — outside a provider (component tests), on a server without the field, and when the config read fails.
 */
export interface IntegrationsView {
  underlying: boolean;
  helius: boolean;
}
export const NO_INTEGRATIONS: IntegrationsView = { underlying: false, helius: false };
const IntegrationsContext = createContext<IntegrationsView>(NO_INTEGRATIONS);

export const IntegrationsProvider = IntegrationsContext.Provider;

export function useIntegrations(): IntegrationsView {
  return useContext(IntegrationsContext);
}

export function readIntegrations(r: AppConfigResponse): IntegrationsView {
  return { underlying: r.integrations?.underlying === true, helius: r.integrations?.helius === true };
}

/** Retry a failed config read this many times (1 s, 2 s, 4 s) before rendering with every tracked DEX. */
const RETRIES = 3;

export interface AppConfigView {
  dexes: readonly TrackedFamily[];
  tokenMarket: TokenMarketView;
  marketActivity: boolean;
  integrations: IntegrationsView;
}

/** The enabled DEXes, the token-market provider and the Market Activity switch from the server; null until known (the app renders its content only once it is). */
export function useAppConfig(): AppConfigView | null {
  const [config, setConfig] = useState<AppConfigView | null>(null);
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = (attempt: number) => {
      apiGet<AppConfigResponse>('/api/config')
        .then((r) => {
          const on = TRACKED_FAMILIES.filter((f) => r.dexes?.includes(f));
          if (!cancelled) setConfig({ dexes: on.length > 0 ? on : TRACKED_FAMILIES, tokenMarket: readTokenMarket(r), marketActivity: r.marketActivity === true, integrations: readIntegrations(r) });
        })
        .catch(() => {
          if (cancelled) return;
          // The server still serves only the DEXes switched on and its own provider's figures; this only decides labels.
          if (attempt >= RETRIES) setConfig({ dexes: TRACKED_FAMILIES, tokenMarket: tokenMarketView(DEFAULT_TOKEN_MARKET_PROVIDER), marketActivity: false, integrations: NO_INTEGRATIONS });
          else timer = setTimeout(() => load(attempt + 1), 1_000 * 2 ** attempt);
        });
    };
    load(0);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, []);
  return config;
}
