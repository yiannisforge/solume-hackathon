import { z } from 'zod';
import type { Env } from './env';

export type MarketApiTier = 'public' | 'demo' | 'pro';

export interface AppConfig {
  environment: string;
  isProduction: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  market: {
    tier: MarketApiTier;
    apiKey: string | null;
    /** Total provider calls per minute across all jobs. */
    callsPerMinute: number;
    /** Budget lanes (sum = callsPerMinute) so jobs cannot starve each other. */
    lanes: { tick: number; reconcile: number };
    /** Minimum spacing between consecutive calls from one job (burst protection). */
    minSpacingMs: number;
    /** Optional daily allowance per lane, paced evenly (quota-capped keys). */
    dailyLanes: { tick: number; reconcile: number } | null;
    /** Max addresses per multi-address request for the tier. */
    multiBatchSize: number;
  };
  newBadgeMs: number;
  staleAfterMs: number;
  tokensXyzApiKey: string | null;
  jupiterApiKey: string | null;
  adminToken: string | null;
  /** Free Solana RPC endpoints, tried in order (Token-2022 fee inspection). */
  solanaRpcEndpoints: { url: string; batchSize: number }[];
  /** Jupiter Tokens API calls per minute (keyless ~0.5 req/s per IP; free key 1 req/s). */
  jupiterCallsPerMinute: number;
}

/**
 * Default per-minute budgets, kept below provider limits. The keyless
 * GeckoTerminal API documents 10 calls/min but was measured (Oct 2026) to
 * return 429 after ~5 calls in quick succession, so Solume stays at 4/min with
 * calls spaced apart.
 */
const DEFAULT_CALLS_PER_MINUTE: Record<MarketApiTier, number> = {
  public: 4,
  demo: 25, // CoinGecko Demo: 30 calls/min (plus a monthly cap)
  pro: 400, // CoinGecko paid plans: 500+ calls/min
};

const MIN_SPACING_MS: Record<MarketApiTier, number> = { public: 4_000, demo: 1_500, pro: 0 };

/**
 * CoinGecko Demo keys carry ~10,000 calls/month; 320/day stays under that with
 * margin. Paid plans and the keyless API have no daily cap here.
 */
const DEFAULT_DAILY_LIMIT: Record<MarketApiTier, number | null> = { public: null, demo: 320, pro: null };

const MULTI_BATCH_SIZE: Record<MarketApiTier, number> = {
  public: 30,
  demo: 30,
  pro: 50,
};

const optionalNumber = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : Number(v)))
  .pipe(z.number().positive().finite().optional());

const varsSchema = z.object({
  ENVIRONMENT: z.string().optional().default('development'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional().default('info'),
  MARKET_API_TIER: z.enum(['public', 'demo', 'pro']).optional().default('public'),
  MARKET_CALLS_PER_MINUTE: optionalNumber,
  MARKET_DAILY_CALL_LIMIT: optionalNumber,
  NEW_BADGE_HOURS: optionalNumber,
  STALE_AFTER_MINUTES: optionalNumber,
});

const nonEmpty = (v: string | undefined): string | null => (v && v.trim() !== '' ? v.trim() : null);

export function loadConfig(env: Env): AppConfig {
  const vars = varsSchema.parse({
    ENVIRONMENT: env.ENVIRONMENT,
    LOG_LEVEL: env.LOG_LEVEL || undefined,
    MARKET_API_TIER: env.MARKET_API_TIER || undefined,
    MARKET_CALLS_PER_MINUTE: env.MARKET_CALLS_PER_MINUTE,
    MARKET_DAILY_CALL_LIMIT: env.MARKET_DAILY_CALL_LIMIT,
    NEW_BADGE_HOURS: env.NEW_BADGE_HOURS,
    STALE_AFTER_MINUTES: env.STALE_AFTER_MINUTES,
  });

  const apiKey = nonEmpty(env.COINGECKO_API_KEY);
  // A keyed tier without a key degrades to the keyless public API.
  const tier: MarketApiTier = vars.MARKET_API_TIER !== 'public' && !apiKey ? 'public' : vars.MARKET_API_TIER;

  const callsPerMinute = Math.max(2, Math.floor(vars.MARKET_CALLS_PER_MINUTE ?? DEFAULT_CALLS_PER_MINUTE[tier]));
  const daily = vars.MARKET_DAILY_CALL_LIMIT ?? DEFAULT_DAILY_LIMIT[tier];

  return {
    environment: vars.ENVIRONMENT,
    isProduction: vars.ENVIRONMENT === 'production',
    logLevel: vars.LOG_LEVEL,
    market: {
      tier,
      apiKey: tier === 'public' ? null : apiKey,
      callsPerMinute,
      lanes: splitLanes(callsPerMinute),
      minSpacingMs: MIN_SPACING_MS[tier],
      dailyLanes: daily === null ? null : splitLanes(Math.max(2, Math.floor(daily))),
      multiBatchSize: MULTI_BATCH_SIZE[tier],
    },
    newBadgeMs: (vars.NEW_BADGE_HOURS ?? 24) * 3_600_000,
    staleAfterMs: (vars.STALE_AFTER_MINUTES ?? 15) * 60_000,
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
  };
}

/** Reserve roughly a quarter of the budget for reconciliation (at least 1 call/min). */
export function splitLanes(callsPerMinute: number): { tick: number; reconcile: number } {
  const reconcile = Math.max(1, Math.floor(callsPerMinute * 0.25));
  return { tick: callsPerMinute - reconcile, reconcile };
}
