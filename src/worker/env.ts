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

  // Optional secrets (wrangler secret put ...)
  TOKENS_XYZ_API_KEY?: string;
  JUPITER_API_KEY?: string;
  ADMIN_TOKEN?: string;
}
