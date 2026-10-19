/**
 * Worker bindings, vars and secrets. Secrets are optional: Solume runs in a
 * degraded-but-functional mode without any of them.
 */
export interface Env {
  DB: D1Database;

  // Plain vars (wrangler.jsonc "vars")
  ENVIRONMENT?: string;
  LOG_LEVEL?: string;
  MARKET_API_TIER?: string;
  MARKET_CALLS_PER_MINUTE?: string;
  MARKET_DAILY_CALL_LIMIT?: string;
  NEW_BADGE_HOURS?: string;
  STALE_AFTER_MINUTES?: string;
  SOLANA_RPC_URL?: string;

  // Optional secrets (wrangler secret put ...)
  COINGECKO_API_KEY?: string;
  TOKENS_XYZ_API_KEY?: string;
  JUPITER_API_KEY?: string;
  ADMIN_TOKEN?: string;
}
