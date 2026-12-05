import type { LiveMarket } from './live/durable';

/**
 * Worker bindings, vars and secrets. Secrets are optional: Solume runs in a
 * degraded-but-functional mode without any of them.
 */
export interface Env {
  DB: D1Database;
  /** Live market data (≤ 60 s): one Durable Object holding current values in memory. */
  LIVE: DurableObjectNamespace<LiveMarket>;
  /**
   * Workers rate-limit bindings (wrangler.jsonc "ratelimits"), keyed by client IP: public reads, the heavier asset
   * detail / pools routes, and the owner routes. Optional so local tools and tests without the bindings still run.
   */
  API_RL?: RateLimit;
  API_RL_HEAVY?: RateLimit;
  ADMIN_RL?: RateLimit;

  // Plain vars (wrangler.jsonc "vars")
  ENVIRONMENT?: string;
  LOG_LEVEL?: string;
  NEW_BADGE_HOURS?: string;
  SOLANA_RPC_URL?: string;
  /** Optional WebSocket endpoint paired with SOLANA_RPC_URL (free-tier provider only). */
  SOLANA_WS_URL?: string;
  /** On-chain 5m/1h/6h layer for Raydium/Orca: off | shadow (collect + diagnostics only) | on (authoritative). */
  ONCHAIN_WINDOWS?: string;
  /** meteora | tracked | all — which DEXes the live service, the pools endpoint and the scheduled discovery / refresh cover. */
  LIVE_DEX_SCOPE?: string;
  /**
   * DEX feature flags: on | off (unset = on). A DEX switched off is asleep — not discovered, refreshed, streamed,
   * ranked or shown — while its code, data and stored rankings stay intact; switching it back on and deploying wakes it.
   */
  DEX_METEORA?: string;
  DEX_RAYDIUM?: string;
  DEX_ORCA?: string;
  /**
   * Support ("buy me a coffee") — intentionally PUBLIC values, returned by GET /api/support:
   * a Stripe hosted Payment Link and a receiving Solana wallet address. Never a key.
   */
  SUPPORT_STRIPE_URL?: string;
  SUPPORT_SOLANA_ADDRESS?: string;
  /**
   * Emergency switch: on (default) | off. Off = every public /api route answers 503 "temporarily unavailable" (the
   * owner routes keep working with the bearer token); the static site still loads and shows the notice. Changing the
   * variable in the dashboard takes effect without a code deploy; re-enabling Cloudflare Access on the hostname is the
   * other, instant, switch.
   */
  PUBLIC_ACCESS?: string;
  /**
   * Shared edge cache for the public GET routes: on (default) | off. On, identical requests within a few seconds are
   * answered from the data centre's cache instead of the Durable Object (request coalescing); the values inside keep
   * their own fetch times and the ≤ 60 s rule. Off in tests.
   */
  EDGE_CACHE?: string;
  /**
   * The badge API (/api/badge/v1/*, read by the Solana Breakpoint badge app): on (default) | off. Off answers 503 with
   * retry-after on those routes only — the app says "PAUSED" and keeps what it shows — and the website is untouched.
   * A plain variable: changing it in the dashboard takes effect without a code deploy.
   */
  BADGE_API?: string;
  /** The Helius key in the on-chain RPC pool: on | off. One keyed endpoint ("helius") with its own pace and credit budget. */
  HELIUS_LANE?: string;
  /** The key's credit limits per UTC day / month: one number each (defaults 27000 / 850000). */
  HELIUS_KEY_DAILY_CREDITS?: string;
  HELIUS_KEY_MONTHLY_CREDITS?: string;
  /** The key's request rate ceiling (default 5/s; Helius Free allows 10/s). */
  HELIUS_KEY_MAX_RPS?: string;
  /** Underlying research snapshots (5-minute) retention in days (default 90). */
  UNDERLYING_RESEARCH_RETENTION_DAYS?: string;
  /**
   * Token-market provider (token price, token volume, price change): jupiter | coingecko | gmgn (default jupiter).
   * coingecko needs COINGECKO_API_KEY (without it Solume runs on Jupiter) and serves each token from one source:
   * CoinGecko, or — labelled, with the reason — Jupiter when CoinGecko cannot serve it honestly. jupiter and gmgn are
   * fetched alone. A provider that is not selected makes no request; figures are never blended within a token.
   */
  TOKEN_MARKET_PROVIDER?: string;
  /** Solume's own GMGN rate cap in rate-limit units per second (default 4; clamped to 0.5–4.5, below GMGN's 5). */
  GMGN_RATE_UNITS_PER_SEC?: string;

  // Optional secrets (wrangler secret put ...)
  TOKENS_XYZ_API_KEY?: string;
  JUPITER_API_KEY?: string;
  /** GMGN OpenAPI key (secret only; sent only in the X-APIKEY header to openapi.gmgn.ai; never logged or exposed). */
  GMGN_API_KEY?: string;
  ADMIN_TOKEN?: string;
  /** The Helius API key (a secret; exactly one is read; never logged or exposed: the endpoint is named "helius"). */
  HELIUS_API_KEY_1?: string;
  /**
   * Underlying market-data layer (Alpaca): on (default) | off. Off = no Alpaca request is made and nothing from the
   * layer is served (underlying reference, premium / discount, market highs / lows, the New York session from the
   * Alpaca calendar), while the embedded calendars of the other exchanges keep working. Reversible without touching
   * the secrets. Public redistribution of Alpaca data is unresolved (see README).
   */
  UNDERLYING_MARKET_DATA?: string;
  /** Alpaca Market Data (Basic) credentials: secrets only, server-side only, never logged or exposed. */
  ALPACA_API_KEY_ID?: string;
  /**
   * Market Activity (cross-DEX volume, DEX share, DLMM share movement from CoinGecko's on-chain pools): on | off
   * (default off). On needs COINGECKO_API_KEY; without the key, or off, no CoinGecko request is made and the panel is
   * not offered — everything else works exactly as before. A plain variable: no code deploy to switch.
   */
  MARKET_ACTIVITY?: string;
  /** Solume's own cap on CoinGecko calls per UTC day (default 18000; the plan's remaining credits can lower it: budget.ts). */
  COINGECKO_DAILY_CALLS?: string;
  /** CoinGecko Pro API key: a secret only, sent only in a request header to CoinGecko, never logged or exposed. */
  COINGECKO_API_KEY?: string;
  ALPACA_API_SECRET_KEY?: string;
}
