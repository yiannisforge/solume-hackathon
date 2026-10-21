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
  /** Live pools: Meteora only (the product) or every live source (Raydium / Orca kept available). */
  liveDexScope: 'meteora' | 'all';
}

const optionalNumber = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : Number(v)))
  .pipe(z.number().positive().finite().optional());

const varsSchema = z.object({
  ENVIRONMENT: z.string().optional().default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  NEW_BADGE_HOURS: optionalNumber,
});

const nonEmpty = (v: string | undefined): string | null => (v && v.trim() !== '' ? v.trim() : null);

export function loadConfig(env: Env): AppConfig {
  const vars = varsSchema.parse({
    ENVIRONMENT: env.ENVIRONMENT,
    LOG_LEVEL: env.LOG_LEVEL || undefined,
    NEW_BADGE_HOURS: env.NEW_BADGE_HOURS,
  });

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
    liveDexScope: env.LIVE_DEX_SCOPE === 'meteora' ? 'meteora' : 'all',
  };
}
