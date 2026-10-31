/**
 * One Helius API key as the keyed endpoint of the on-chain RPC pool (rpc.ts): the secret HELIUS_API_KEY_1 becomes the
 * endpoint "helius", with its own health, pacing and credit budget, preferred over the keyless endpoints (which stay
 * as the fallback). Exactly one key is ever read, and Solume stays within that key's allowance.
 *
 * Helius Free (docs, Oct 2026): 10 RPC requests/s, 1M credits/month; getSignaturesForAddress, getTransaction and
 * getMultipleAccounts cost 1 credit each. By default:
 *   - pace: starts at 2 requests/s and ramps on successes to at most HELIUS_KEY_MAX_RPS (default 5, half the limit);
 *   - credits: a refill rate of at most HELIUS_KEY_DAILY_CREDITS a day (default 27,000) that also spreads what is left
 *     of HELIUS_KEY_MONTHLY_CREDITS (default 850,000) over the rest of the UTC month; at either limit the key takes
 *     nothing until the next day / month and the keyless endpoints (or the caller's own fallback) carry on.
 * The key never appears in logs, errors, diagnostics or responses: only the endpoint name.
 */
import type { RpcEndpoint } from './rpc';

export const HELIUS_DEFAULTS = {
  monthlyCredits: 850_000,
  dailyCredits: 27_000,
  maxRps: 5,
  startRps: 2,
} as const;

/** The keyed endpoint's name (what logs, diagnostics and the stored credit usage call it). */
export const HELIUS_ENDPOINT = 'helius';

export interface HeliusConfig {
  mode: 'off' | 'on';
  /** The one key (secret HELIUS_API_KEY_1); null = not configured. */
  key: string | null;
  monthlyCredits: number;
  dailyCredits: number;
  maxRps: number;
}

const positive = (v: unknown, d: number) => (typeof v === 'string' && v.trim() !== '' && Number(v) > 0 ? Number(v) : d);

export function heliusConfig(env: Record<string, unknown>): HeliusConfig {
  const raw = env.HELIUS_API_KEY_1;
  return {
    mode: env.HELIUS_LANE === 'on' ? 'on' : 'off',
    key: typeof raw === 'string' && raw.trim() !== '' ? raw.trim() : null,
    monthlyCredits: positive(env.HELIUS_KEY_MONTHLY_CREDITS, HELIUS_DEFAULTS.monthlyCredits),
    dailyCredits: positive(env.HELIUS_KEY_DAILY_CREDITS, HELIUS_DEFAULTS.dailyCredits),
    maxRps: Math.min(9, positive(env.HELIUS_KEY_MAX_RPS, HELIUS_DEFAULTS.maxRps)),
  };
}

/** The key as an HTTP-only RPC endpoint (the live stream stays on its current provider): one, or none when off / not configured. */
export function heliusEndpoints(cfg: HeliusConfig): RpcEndpoint[] {
  if (cfg.mode !== 'on' || cfg.key === null) return [];
  return [
    {
      name: HELIUS_ENDPOINT,
      http: `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(cfg.key)}`,
      ws: null,
      minIntervalMs: Math.round(1000 / cfg.maxRps),
      startIntervalMs: Math.round(1000 / Math.min(cfg.maxRps, HELIUS_DEFAULTS.startRps)),
      credits: { daily: cfg.dailyCredits, monthly: cfg.monthlyCredits },
    },
  ];
}

/** The name the endpoint's credit usage was stored under before it was renamed. */
const EARLIER_ENDPOINT = 'helius-1';

/**
 * Credit usage as stored: the count kept under the endpoint's earlier name carries over, so the budget is neither
 * reset nor refilled by the change of name.
 */
export function heliusUsage<T>(saved: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!saved || typeof saved !== 'object' || saved[HELIUS_ENDPOINT] !== undefined || saved[EARLIER_ENDPOINT] === undefined) return saved;
  return { ...saved, [HELIUS_ENDPOINT]: saved[EARLIER_ENDPOINT] };
}
