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
import { TOKEN_MARKET_TIMEFRAMES, type Timeframe, type TokenTimeframe } from '../../../shared/domain';
import type { HttpClient } from '../../lib/http';
import type { RequestGate } from '../../lib/rate-budget';
import { isSolanaAddress, num, parseTime } from '../../lib/util';
import type { TokenMarketProvider, TokenMarketStats } from './types';

export type { TokenMarketProvider, TokenMarketStats } from './types';

export const JUPITER_MARKET_ID = 'market:jupiter';
export const JUPITER_BATCH_SIZE = 100;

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

/** Jupiter's windows. It has none for 15M / 30M: those stay null (unavailable), never derived from another window. */
const WINDOW_KEYS: Record<TokenTimeframe, 'stats5m' | 'stats1h' | 'stats6h' | 'stats24h'> = {
  '5m': 'stats5m',
  '1h': 'stats1h',
  '6h': 'stats6h',
  '24h': 'stats24h',
};

/**
 * Nested rolling windows: every trade in the last 5 minutes is also in the last hour, 6 hours and 24 hours, so
 * 5M ≤ 1H ≤ 6H ≤ 24H. Jupiter refreshes its windows asynchronously, so a shorter window may briefly exceed a longer one
 * by a little; beyond this tolerance the figures contradict each other.
 */
export const NESTED_VOLUME_TOLERANCE = { ratio: 1.1, usd: 100 } as const;
const NESTED: readonly TokenTimeframe[] = TOKEN_MARKET_TIMEFRAMES;

/**
 * Windows involved in a gross contradiction (a shorter window's volume above a longer one's beyond the tolerance):
 * both sides, since which one is wrong cannot be told from the figures. Compares Jupiter's windows with each other
 * only — never with Solume's tracked DEX volume (untracked venues legitimately make token volume larger).
 */
export function inconsistentWindows(volume: Readonly<Record<Timeframe, number | null>>): Timeframe[] {
  const bad = new Set<Timeframe>();
  for (let i = 0; i < NESTED.length; i++) {
    for (let j = i + 1; j < NESTED.length; j++) {
      const short = volume[NESTED[i]!];
      const long = volume[NESTED[j]!];
      if (short === null || long === null) continue;
      if (short > long * NESTED_VOLUME_TOLERANCE.ratio + NESTED_VOLUME_TOLERANCE.usd) {
        bad.add(NESTED[i]!);
        bad.add(NESTED[j]!);
      }
    }
  }
  return NESTED.filter((tf) => bad.has(tf));
}

const WINDOW_MS: Record<TokenTimeframe, number> = { '5m': 5 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000 };

/**
 * Jupiter computes a token's windows when it updates the token (`updatedAt`). A window reporting volume from an update
 * older than the window itself no longer describes it — those trades have since left it — so it is withheld. (An
 * empty window from an old update stays 0: Jupiter updates a token when it trades, so no update means no new trades.
 * Sampled 2026-11-01: every non-zero 5M figure came from an update under 5 minutes old.)
 */
export function staleWindows(volume: Readonly<Record<Timeframe, number | null>>, providerUpdatedAt: number | null, capturedAt: number): Timeframe[] {
  if (providerUpdatedAt === null) return [];
  return NESTED.filter((tf) => (volume[tf] ?? 0) > 0 && capturedAt - providerUpdatedAt > WINDOW_MS[tf]);
}

/** Price-change windows Jupiter's last update no longer reaches (update older than the window). */
export function staleChanges(change: Readonly<Record<Timeframe, number | null>>, providerUpdatedAt: number | null, capturedAt: number): Timeframe[] {
  if (providerUpdatedAt === null) return [];
  return NESTED.filter((tf) => change[tf] !== null && capturedAt - providerUpdatedAt > WINDOW_MS[tf]);
}

export function normalizeJupiterStats(raw: unknown, capturedAt: number): TokenMarketStats | null {
  const parsed = tokenSchema.safeParse(raw);
  if (!parsed.success || !isSolanaAddress(parsed.data.id)) return null;
  const t = parsed.data;
  // 15M / 30M: Jupiter exposes no such window — unavailable (null), never estimated from another window.
  const volume: Record<Timeframe, number | null> = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };
  const priceChange: Record<Timeframe, number | null> = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };
  // Each timeframe reads only its own window (5M stats5m, 1H stats1h, 6H stats6h, 24H stats24h): buy + sell volume,
  // never volumeChange, liquidity or another window — and no window ever stands in for a missing one.
  for (const tf of TOKEN_MARKET_TIMEFRAMES) {
    const w = t[WINDOW_KEYS[tf]];
    // A missing window means "no trades in that window" for Jupiter (sampled: never absent while a shorter window traded); 0 volume.
    volume[tf] = w ? (num(w.buyVolume) ?? 0) + (num(w.sellVolume) ?? 0) : 0;
    priceChange[tf] = w ? num(w.priceChange) : null;
  }
  // Windows that no longer describe themselves, then contradictory nested windows, are withheld (—): never corrected or interpolated.
  const providerUpdatedAt = parseTime(t.updatedAt);
  const stale = staleWindows(volume, providerUpdatedAt, capturedAt);
  for (const tf of stale) volume[tf] = null;
  // A price change whose window ended before the provider's last update describes an earlier interval, not the last
  // 5M / 1H / …: withheld like the volume (never shown as the current window's change, never replaced by another).
  const changeStale = staleChanges(priceChange, providerUpdatedAt, capturedAt);
  for (const tf of changeStale) priceChange[tf] = null;
  const inconsistent = inconsistentWindows(volume);
  for (const tf of inconsistent) volume[tf] = null;
  return {
    mint: t.id,
    capturedAt,
    providerUpdatedAt,
    priceUsd: num(t.usdPrice),
    liquidityUsd: num(t.liquidity),
    volume,
    priceChange,
    source: JUPITER_MARKET_ID,
    iconUrl: t.icon && /^https:\/\/\S+$/.test(t.icon) ? t.icon : null,
    ...(inconsistent.length > 0 ? { volumeInconsistent: inconsistent } : {}),
    ...(stale.length > 0 ? { volumeStale: stale } : {}),
    ...(changeStale.length > 0 ? { changeStale } : {}),
  };
}

export interface JupiterMarketOptions {
  http: HttpClient;
  gate: RequestGate;
  apiKey: string | null;
  now?: () => number;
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
