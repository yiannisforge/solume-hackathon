import { z } from 'zod';
import type { Env } from './env';

export interface AppConfig {
  environment: string;
  isProduction: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  newBadgeMs: number;
  tokensXyzApiKey: string | null;
  jupiterApiKey: string | null;
  adminToken: string | null;
  /** Free Solana RPC endpoints, tried in order (Token-2022 fee inspection). */
  solanaRpcEndpoints: { url: string; batchSize: number }[];
  /** Jupiter Tokens API calls per minute (keyless ~0.5 req/s per IP; free key 1 req/s). */
  jupiterCallsPerMinute: number;
  /** On-chain short-window layer: off | shadow | on (see src/worker/onchain). */
  onchainWindows: 'off' | 'shadow' | 'on';
  /**
   * Live pools and scheduled pool work: meteora = Meteora only; tracked = the venues Solume measures (Meteora,
   * Raydium, Orca; the product since the multi-DEX restoration); all = every free source and every stored DEX.
   */
  liveDexScope: 'meteora' | 'tracked' | 'all';
  /** Public support configuration (no secrets): null = not configured, the UI shows a "not set up yet" state. */
  support: { stripeUrl: string | null; solanaAddress: string | null };
  /** Alpaca Market Data credentials (Basic plan); null = underlying market intelligence unavailable (Markets still work). */
  alpaca: { keyId: string; secretKey: string } | null;
  /** Retention for the 5-minute underlying research snapshots. */
  researchRetentionMs: number;
}

/** A Stripe hosted Payment Link (the only kind of support URL the UI will send people to). */
const STRIPE_PAYMENT_LINK = /^https:\/\/(buy|donate)\.stripe\.com\/[A-Za-z0-9_-]+$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const optionalNumber = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : Number(v)))
  .pipe(z.number().positive().finite().optional());

const varsSchema = z.object({
  ENVIRONMENT: z.string().optional().default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  NEW_BADGE_HOURS: optionalNumber,
  UNDERLYING_RESEARCH_RETENTION_DAYS: optionalNumber,
});

const nonEmpty = (v: string | undefined): string | null => (v && v.trim() !== '' ? v.trim() : null);

export function loadConfig(env: Env): AppConfig {
  const vars = varsSchema.parse({
    ENVIRONMENT: env.ENVIRONMENT,
    LOG_LEVEL: env.LOG_LEVEL || undefined,
    NEW_BADGE_HOURS: env.NEW_BADGE_HOURS,
    UNDERLYING_RESEARCH_RETENTION_DAYS: env.UNDERLYING_RESEARCH_RETENTION_DAYS,
  });
  const alpacaKey = nonEmpty(env.ALPACA_API_KEY_ID);
  const alpacaSecret = nonEmpty(env.ALPACA_API_SECRET_KEY);

  return {
    environment: vars.ENVIRONMENT,
    isProduction: vars.ENVIRONMENT === 'production',
    logLevel: vars.LOG_LEVEL,
    newBadgeMs: (vars.NEW_BADGE_HOURS ?? 24) * 3_600_000,
    tokensXyzApiKey: nonEmpty(env.TOKENS_XYZ_API_KEY),
    jupiterApiKey: nonEmpty(env.JUPITER_API_KEY),
    adminToken: nonEmpty(env.ADMIN_TOKEN),
    // Measured from Cloudflare's edge (Oct 2026): api.mainnet-beta.solana.com blocks
    // Workers ("Your IP or provider is blocked"); PublicNode, OnFinality and
    // OmniaTech answer 429 (shared egress IPs); Solana Tracker's public RPC works
    // and accepts 100 accounts per call. PublicNode (10 per call) is the fallback.
    solanaRpcEndpoints: [
      ...(nonEmpty(env.SOLANA_RPC_URL) ? [{ url: nonEmpty(env.SOLANA_RPC_URL)!, batchSize: 100 }] : []),
      { url: 'https://rpc.solanatracker.io/public', batchSize: 100 },
      { url: 'https://solana-rpc.publicnode.com', batchSize: 10 },
    ],
    jupiterCallsPerMinute: nonEmpty(env.JUPITER_API_KEY) ? 50 : 20,
    onchainWindows: env.ONCHAIN_WINDOWS === 'on' || env.ONCHAIN_WINDOWS === 'shadow' ? env.ONCHAIN_WINDOWS : 'off',
    liveDexScope: env.LIVE_DEX_SCOPE === 'meteora' ? 'meteora' : env.LIVE_DEX_SCOPE === 'tracked' ? 'tracked' : 'all',
    support: {
      stripeUrl: STRIPE_PAYMENT_LINK.test(nonEmpty(env.SUPPORT_STRIPE_URL) ?? '') ? nonEmpty(env.SUPPORT_STRIPE_URL) : null,
      solanaAddress: SOLANA_ADDRESS.test(nonEmpty(env.SUPPORT_SOLANA_ADDRESS) ?? '') ? nonEmpty(env.SUPPORT_SOLANA_ADDRESS) : null,
    },
    alpaca: alpacaKey && alpacaSecret ? { keyId: alpacaKey, secretKey: alpacaSecret } : null,
    researchRetentionMs: (vars.UNDERLYING_RESEARCH_RETENTION_DAYS ?? 90) * 86_400_000,
  };
}
