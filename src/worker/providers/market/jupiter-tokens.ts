/**
 * Jupiter Tokens API v2: token-level market data (headline price, change and
 * volume across all venues Jupiter indexes).
 *
 * GET {base}/tokens/v2/search?query=<up to 100 comma-separated mints>
 *   keyless:  https://lite-api.jup.ag   (~0.5 req/s, per IP)
 *   free key: https://api.jup.ag        (x-api-key, 1 req/s per organisation)
 *
 * Each token carries stats5m / stats1h / stats6h / stats24h with buyVolume,
 * sellVolume and priceChange (percent), plus usdPrice and liquidity.
 */
import { z } from 'zod';
import type { Timeframe } from '../../../shared/domain';
import type { HttpClient } from '../../lib/http';
import type { RequestGate } from '../../lib/rate-budget';
import { isSolanaAddress, num, parseTime } from '../../lib/util';

export const JUPITER_MARKET_ID = 'market:jupiter';
export const JUPITER_BATCH_SIZE = 100;

export interface TokenMarketStats {
  mint: string;
  capturedAt: number;
  providerUpdatedAt: number | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  volume: Record<Timeframe, number | null>;
  priceChange: Record<Timeframe, number | null>;
  /** Token icon Jupiter lists (https only); a logo fallback for assets whose catalogue has none. */
  iconUrl?: string | null;
}

const windowSchema = z
  .object({
    priceChange: z.number().nullish(),
    buyVolume: z.number().nullish(),
    sellVolume: z.number().nullish(),
  })
  .nullish();

const tokenSchema = z.object({
  id: z.string(),
  icon: z.string().nullish(),
  usdPrice: z.number().nullish(),
  liquidity: z.number().nullish(),
  updatedAt: z.string().nullish(),
  stats5m: windowSchema,
  stats1h: windowSchema,
  stats6h: windowSchema,
  stats24h: windowSchema,
});

const WINDOW_KEYS: Record<Timeframe, 'stats5m' | 'stats1h' | 'stats6h' | 'stats24h'> = {
  '5m': 'stats5m',
  '1h': 'stats1h',
  '6h': 'stats6h',
  '24h': 'stats24h',
};

export function normalizeJupiterStats(raw: unknown, capturedAt: number): TokenMarketStats | null {
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.id)) return null;
  const t = parsed.data;
  const volume = {} as Record<Timeframe, number | null>;
  const priceChange = {} as Record<Timeframe, number | null>;
  for (const tf of Object.keys(WINDOW_KEYS) as Timeframe[]) {
    const w = t[WINDOW_KEYS[tf]];
    // A missing window means "no trades in that window" for Jupiter; 0 volume.
    volume[tf] = w ? (num(w.buyVolume) ?? 0) + (num(w.sellVolume) ?? 0) : 0;
    priceChange[tf] = w ? num(w.priceChange) : null;
  }
  return {
    mint: t.id,
    capturedAt,
    providerUpdatedAt: parseTime(t.updatedAt),
    priceUsd: num(t.usdPrice),
    liquidityUsd: num(t.liquidity),
    volume,
    priceChange,
    iconUrl: t.icon && /^https:\/\/\S+$/.test(t.icon) ? t.icon : null,
  };
}

export interface JupiterMarketOptions {
  http: HttpClient;
  gate: RequestGate;
  apiKey: string | null;
  now?: () => number;
}

export interface TokenMarketProvider {
  readonly id: string;
  readonly label: string;
  readonly batchSize: number;
  getTokenStats(mints: string[]): Promise<TokenMarketStats[]>;
}

export function createJupiterMarketProvider(opts: JupiterMarketOptions): TokenMarketProvider {
  const base = opts.apiKey ? 'https://api.jup.ag' : 'https://lite-api.jup.ag';
  const headers: Record<string, string> = opts.apiKey ? { 'x-api-key': opts.apiKey } : {};
  const now = opts.now ?? Date.now;
  return {
    id: JUPITER_MARKET_ID,
    label: opts.apiKey ? 'Jupiter Tokens API (key)' : 'Jupiter Tokens API (keyless)',
    batchSize: JUPITER_BATCH_SIZE,
    async getTokenStats(mints) {
      const valid = [...new Set(mints.filter(isSolanaAddress))];
      if (valid.length === 0) return [];
      if (valid.length > JUPITER_BATCH_SIZE) throw new Error(`batch too large: ${valid.length}`);
      await opts.gate.acquire();
      const json = await opts.http.getJson(`${base}/tokens/v2/search?query=${valid.join(',')}`, {
        provider: JUPITER_MARKET_ID,
        headers,
        retries: 1,
        timeoutMs: 15_000,
      });
      if (!Array.isArray(json)) throw new Error('Jupiter search: unexpected response shape');
      const t = now();
      const wanted = new Set(valid);
      return json.map((x) => normalizeJupiterStats(x, t)).filter((x): x is TokenMarketStats => x !== null && wanted.has(x.mint));
    },
  };
}
