import type { LiveMarket } from './live/durable';

/**
 * Worker bindings, vars and secrets. Secrets are optional: Solume runs in a
 * degraded-but-functional mode without any of them.
 */
export interface Env {
  DB: D1Database;
  /** Live market data (≤ 60 s): one Durable Object holding current values in memory. */
  LIVE: DurableObjectNamespace<LiveMarket>;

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
   * Support ("buy me a coffee") — intentionally PUBLIC values, returned by GET /api/support:
   * a Stripe hosted Payment Link and a receiving Solana wallet address. Never a key.
   */
  SUPPORT_STRIPE_URL?: string;
  SUPPORT_SOLANA_ADDRESS?: string;
  /** Helius Free HTTP lane: off | probe (validate the key only) | on. One key, one budget. */
  HELIUS_LANE?: string;
  /** Credit guards for the lane (defaults 30000 / 900000; Free = 1M credits/month per project). */
  HELIUS_DAILY_CREDITS?: string;
  HELIUS_MONTHLY_CREDITS?: string;
  /** Underlying research snapshots (5-minute) retention in days (default 90). */
  UNDERLYING_RESEARCH_RETENTION_DAYS?: string;

  // Optional secrets (wrangler secret put ...)
  TOKENS_XYZ_API_KEY?: string;
  JUPITER_API_KEY?: string;
  ADMIN_TOKEN?: string;
  /** Helius Free API key (a secret; never logged or exposed). */
  HELIUS_API_KEY_1?: string;
  /** Alpaca Market Data (Basic) credentials: secrets only, server-side only, never logged or exposed. */
  ALPACA_API_KEY_ID?: string;
  ALPACA_API_SECRET_KEY?: string;
}
