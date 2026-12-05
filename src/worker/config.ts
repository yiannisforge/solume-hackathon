import { z } from 'zod';
import { DEFAULT_TOKEN_MARKET_PROVIDER, TOKEN_MARKET_PROVIDERS, type TokenMarketProviderId } from '../shared/domain';
import { TRACKED_FAMILIES, type TrackedFamily } from '../shared/venues';
import type { Env } from './env';
import { dailyCallCap } from './providers/coingecko/budget';

export interface AppConfig {
  environment: string;
  isProduction: boolean;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  newBadgeMs: number;
  tokensXyzApiKey: string | null;
  jupiterApiKey: string | null;
  /** GMGN OpenAPI key (secret GMGN_API_KEY); null = GMGN unavailable (never replaced by another provider). */
  gmgnApiKey: string | null;
  /** The token-market provider (TOKEN_MARKET_PROVIDER): the only one fetched, the only source of token figures. */
  tokenMarketProvider: TokenMarketProviderId;
  /** Solume's GMGN rate cap, units per second (GMGN_RATE_UNITS_PER_SEC; null = the schedule's default). */
  gmgnUnitsPerSec: number | null;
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
  /**
   * The tracked DEXes switched on (DEX_METEORA / DEX_RAYDIUM / DEX_ORCA; LIVE_DEX_SCOPE=meteora narrows to Meteora),
   * in Meteora, Raydium, Orca order. Everything customer-facing and every scheduled / live job covers only these; a
   * DEX switched off keeps its code, tables and stored rankings untouched.
   */
  dexes: TrackedFamily[];
  /** Public support configuration (no secrets): null = not configured, the UI shows a "not set up yet" state. */
  support: { stripeUrl: string | null; solanaAddress: string | null };
  /** UNDERLYING_MARKET_DATA: false = the Alpaca layer is switched off (no requests, nothing served) whatever the secrets. */
  underlyingMarketData: boolean;
  /** Alpaca Market Data credentials (Basic plan); null = underlying market intelligence unavailable (Markets still work). */
  alpaca: { keyId: string; secretKey: string } | null;
  /** Retention for the 5-minute underlying research snapshots. */
  researchRetentionMs: number;
  /** PUBLIC_ACCESS: false = public API routes answer 503 (owner routes unaffected). */
  publicAccess: boolean;
  /** EDGE_CACHE: shared per-data-centre cache in front of the public GET routes (a few seconds). */
  edgeCache: boolean;
  /** BADGE_API: false = /api/badge/v1/* answers 503 (the website and every other route unaffected). */
  badgeApi: boolean;
  /** CoinGecko Pro API key (secret COINGECKO_API_KEY); null = no CoinGecko request is ever made. */
  coingeckoApiKey: string | null;
  /** Market Activity is switched on AND has its key (MARKET_ACTIVITY=on + COINGECKO_API_KEY): otherwise the panel does not exist. */
  marketActivity: boolean;
  /** The CoinGecko pool collector runs: the panel is on, or CoinGecko is the token-market provider (and the key is set). */
  activityCollector: boolean;
  /** Solume's cap on CoinGecko calls per UTC day (COINGECKO_DAILY_CALLS). */
  coingeckoDailyCalls: number;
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

/** What a request may serve: the live scope and the DEXes switched on. */
export type DexScope = Pick<AppConfig, 'liveDexScope' | 'dexes'>;

const DEX_FLAGS: Record<TrackedFamily, keyof Env> = { meteora: 'DEX_METEORA', raydium: 'DEX_RAYDIUM', orca: 'DEX_ORCA' };

/**
 * The DEXes switched on: each flag is on unless set to "off"; LIVE_DEX_SCOPE=meteora keeps only Meteora. Meteora is
 * the product's base (asset universe, "has markets"): with every flag off it stays on rather than serving nothing.
 */
export function enabledDexes(env: Partial<Record<keyof Env, unknown>>, scope: AppConfig['liveDexScope']): TrackedFamily[] {
  const on = TRACKED_FAMILIES.filter((f) => String(env[DEX_FLAGS[f]] ?? 'on').trim().toLowerCase() !== 'off' && (scope !== 'meteora' || f === 'meteora'));
  return on.length > 0 ? on : ['meteora'];
}

/** TOKEN_MARKET_PROVIDER: gmgn | jupiter | coingecko (case-insensitive); unset = jupiter; anything else is a configuration error. */
export function tokenMarketProvider(value: string | undefined): TokenMarketProviderId {
  const v = (value ?? '').trim().toLowerCase();
  if (v === '') return DEFAULT_TOKEN_MARKET_PROVIDER;
  if ((TOKEN_MARKET_PROVIDERS as readonly string[]).includes(v)) return v as TokenMarketProviderId;
  throw new Error(`TOKEN_MARKET_PROVIDER must be one of ${TOKEN_MARKET_PROVIDERS.join(', ')}`);
}

/** GMGN_RATE_UNITS_PER_SEC: a number clamped to [0.5, 4.5] (never at GMGN's own 5); unset or invalid = default. */
export function gmgnUnitsPerSec(value: string | undefined): number | null {
  const n = Number((value ?? '').trim());
  if (!value || value.trim() === '' || !Number.isFinite(n) || n <= 0) return null;
  return Math.min(4.5, Math.max(0.5, n));
}

/**
 * The provider actually used. CoinGecko without its key runs on Jupiter: removing the COINGECKO_API_KEY secret (or
 * setting TOKEN_MARKET_PROVIDER=jupiter) is a complete switch back, with no CoinGecko request left.
 */
export function effectiveTokenMarketProvider(value: string | undefined, coingeckoApiKey: string | null): TokenMarketProviderId {
  const requested = tokenMarketProvider(value);
  return requested === 'coingecko' && coingeckoApiKey === null ? 'jupiter' : requested;
}

export function loadConfig(env: Env): AppConfig {
  const vars = varsSchema.parse({
    ENVIRONMENT: env.ENVIRONMENT,
    LOG_LEVEL: env.LOG_LEVEL || undefined,
    NEW_BADGE_HOURS: env.NEW_BADGE_HOURS,
    UNDERLYING_RESEARCH_RETENTION_DAYS: env.UNDERLYING_RESEARCH_RETENTION_DAYS,
  });
  const underlyingMarketData = (env.UNDERLYING_MARKET_DATA ?? 'on').trim().toLowerCase() !== 'off';
  const alpacaKey = underlyingMarketData ? nonEmpty(env.ALPACA_API_KEY_ID) : null;
  const alpacaSecret = underlyingMarketData ? nonEmpty(env.ALPACA_API_SECRET_KEY) : null;
  const liveDexScope: AppConfig['liveDexScope'] = env.LIVE_DEX_SCOPE === 'meteora' ? 'meteora' : env.LIVE_DEX_SCOPE === 'tracked' ? 'tracked' : 'all';
  const dexes = enabledDexes(env, liveDexScope);
  // The on-chain layer serves Raydium / Orca only: with both asleep there is nothing to stream, audit or backfill.
  const onchainWanted = dexes.includes('raydium') || dexes.includes('orca');

  return {
    environment: vars.ENVIRONMENT,
    isProduction: vars.ENVIRONMENT === 'production',
    logLevel: vars.LOG_LEVEL,
    newBadgeMs: (vars.NEW_BADGE_HOURS ?? 24) * 3_600_000,
    tokensXyzApiKey: nonEmpty(env.TOKENS_XYZ_API_KEY),
    jupiterApiKey: nonEmpty(env.JUPITER_API_KEY),
    gmgnApiKey: nonEmpty(env.GMGN_API_KEY),
    tokenMarketProvider: effectiveTokenMarketProvider(env.TOKEN_MARKET_PROVIDER, nonEmpty(env.COINGECKO_API_KEY)),
    gmgnUnitsPerSec: gmgnUnitsPerSec(env.GMGN_RATE_UNITS_PER_SEC),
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
    onchainWindows: onchainWanted && (env.ONCHAIN_WINDOWS === 'on' || env.ONCHAIN_WINDOWS === 'shadow') ? env.ONCHAIN_WINDOWS : 'off',
    liveDexScope,
    dexes,
    support: {
      stripeUrl: STRIPE_PAYMENT_LINK.test(nonEmpty(env.SUPPORT_STRIPE_URL) ?? '') ? nonEmpty(env.SUPPORT_STRIPE_URL) : null,
      solanaAddress: SOLANA_ADDRESS.test(nonEmpty(env.SUPPORT_SOLANA_ADDRESS) ?? '') ? nonEmpty(env.SUPPORT_SOLANA_ADDRESS) : null,
    },
    underlyingMarketData,
    alpaca: alpacaKey && alpacaSecret ? { keyId: alpacaKey, secretKey: alpacaSecret } : null,
    researchRetentionMs: (vars.UNDERLYING_RESEARCH_RETENTION_DAYS ?? 90) * 86_400_000,
    publicAccess: (env.PUBLIC_ACCESS ?? 'on').trim().toLowerCase() !== 'off',
    edgeCache: (env.EDGE_CACHE ?? 'on').trim().toLowerCase() !== 'off',
    badgeApi: (env.BADGE_API ?? 'on').trim().toLowerCase() !== 'off',
    coingeckoApiKey: nonEmpty(env.COINGECKO_API_KEY),
    marketActivity: (env.MARKET_ACTIVITY ?? 'off').trim().toLowerCase() === 'on' && nonEmpty(env.COINGECKO_API_KEY) !== null,
    activityCollector: nonEmpty(env.COINGECKO_API_KEY) !== null && ((env.MARKET_ACTIVITY ?? 'off').trim().toLowerCase() === 'on' || tokenMarketProvider(env.TOKEN_MARKET_PROVIDER) === 'coingecko'),
    coingeckoDailyCalls: dailyCallCap(env.COINGECKO_DAILY_CALLS),
  };
}
