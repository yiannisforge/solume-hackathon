/**
 * GeckoTerminal / CoinGecko Onchain adapter.
 *
 * - "public": keyless GeckoTerminal API, https://api.geckoterminal.com/api/v2 (10 calls/min)
 * - "demo":   CoinGecko Demo onchain API, https://api.coingecko.com/api/v3/onchain (x-cg-demo-api-key)
 * - "pro":    CoinGecko paid onchain API, https://pro-api.coingecko.com/api/v3/onchain (x-cg-pro-api-key)
 *
 * All three expose the same JSON:API resources, so one parser serves every tier.
 */
import { z } from 'zod';
import type { MarketApiTier } from '../../config';
import type { HttpClient } from '../../lib/http';
import type { RequestGate } from '../../lib/rate-budget';
import { clampString, isSolanaAddress, num, parseTime } from '../../lib/util';
import type { Timeframe } from '../../../shared/domain';
import type {
  MarketDataProvider,
  NormalizedPool,
  PoolMarketData,
  PoolPage,
  TokenPresence,
  TokenRef,
  TxCounts,
} from './types';

const NETWORK = 'solana';
export const GECKOTERMINAL_PROVIDER_ID = 'market:geckoterminal';

const BASE_URLS: Record<MarketApiTier, string> = {
  public: 'https://api.geckoterminal.com/api/v2',
  demo: 'https://api.coingecko.com/api/v3/onchain',
  pro: 'https://pro-api.coingecko.com/api/v3/onchain',
};

// ---- Response schemas (only the fields Solume reads) ----------------------

const windowed = z.record(z.string(), z.union([z.string(), z.number(), z.null()])).nullish();
const txWindow = z.object({ buys: z.number().nullish(), sells: z.number().nullish() }).nullish();

const relRef = z.object({ data: z.object({ id: z.string(), type: z.string() }).nullish() }).nullish();

const poolResource = z.object({
  id: z.string(),
  type: z.literal('pool'),
  attributes: z.object({
    address: z.string(),
    name: z.string().nullish(),
    pool_created_at: z.string().nullish(),
    base_token_price_usd: z.union([z.string(), z.number()]).nullish(),
    quote_token_price_usd: z.union([z.string(), z.number()]).nullish(),
    fdv_usd: z.union([z.string(), z.number()]).nullish(),
    reserve_in_usd: z.union([z.string(), z.number()]).nullish(),
    volume_usd: windowed,
    price_change_percentage: windowed,
    transactions: z.record(z.string(), txWindow).nullish(),
  }),
  relationships: z.object({
    base_token: relRef,
    quote_token: relRef,
    dex: relRef,
  }),
});

const includedResource = z.object({
  id: z.string(),
  type: z.string(),
  attributes: z
    .object({
      address: z.string().nullish(),
      name: z.string().nullish(),
      symbol: z.string().nullish(),
    })
    .loose(),
  relationships: z.unknown().optional(),
});

const poolListResponse = z.object({
  data: z.array(z.unknown()),
  included: z.array(z.unknown()).nullish(),
});

const tokenResource = z.object({
  id: z.string(),
  attributes: z.object({
    address: z.string(),
    name: z.string().nullish(),
    symbol: z.string().nullish(),
  }),
  relationships: z
    .object({
      top_pools: z.object({ data: z.array(z.object({ id: z.string() })).nullish() }).nullish(),
    })
    .nullish(),
});

const tokenListResponse = z.object({
  data: z.array(z.unknown()),
  included: z.array(z.unknown()).nullish(),
});

type PoolResource = z.infer<typeof poolResource>;
type IncludedResource = z.infer<typeof includedResource>;

// ---- Normalisation ---------------------------------------------------------

const TF_KEYS: Record<Timeframe, string> = { '5m': 'm5', '1h': 'h1', '6h': 'h6', '24h': 'h24' };

/** "solana_<address>" -> "<address>" */
function stripNetwork(id: string | undefined | null): string | null {
  if (!id) return null;
  const i = id.indexOf('_');
  const addr = i === -1 ? id : id.slice(i + 1);
  return isSolanaAddress(addr) ? addr : null;
}

function windowValues(src: Record<string, string | number | null> | null | undefined): Record<Timeframe, number | null> {
  return {
    '5m': num(src?.[TF_KEYS['5m']]),
    '1h': num(src?.[TF_KEYS['1h']]),
    '6h': num(src?.[TF_KEYS['6h']]),
    '24h': num(src?.[TF_KEYS['24h']]),
  };
}

function txValues(src: PoolResource['attributes']['transactions']): Partial<Record<Timeframe, TxCounts>> | null {
  if (!src) return null;
  const out: Partial<Record<Timeframe, TxCounts>> = {};
  for (const tf of Object.keys(TF_KEYS) as Timeframe[]) {
    const w = src[TF_KEYS[tf]];
    if (w) out[tf] = { buys: w.buys ?? 0, sells: w.sells ?? 0 };
  }
  return out;
}

/** Split "AAA / BBB" pool names when token metadata is not included. */
function symbolsFromName(name: string | null | undefined): [string | null, string | null] {
  if (!name) return [null, null];
  const parts = name.split(' / ');
  if (parts.length !== 2) return [null, null];
  const quote = (parts[1] ?? '').replace(/\s+\d+(\.\d+)?%$/, '');
  return [clampString(parts[0], 40), clampString(quote, 40)];
}

export function normalizeGeckoPool(
  raw: unknown,
  included: Map<string, IncludedResource>,
  capturedAt: number,
): NormalizedPool | null {
  const parsed = poolResource.safeParse(raw);
  if (!parsed.success) return null;
  const p = parsed.data;
  const a = p.attributes;
  if (!isSolanaAddress(a.address)) return null;

  const baseId = p.relationships.base_token?.data?.id;
  const quoteId = p.relationships.quote_token?.data?.id;
  const baseMint = stripNetwork(baseId);
  const quoteMint = stripNetwork(quoteId);
  if (!baseMint || !quoteMint) return null;

  const [nameBase, nameQuote] = symbolsFromName(a.name);
  const token = (id: string | undefined, mint: string, fallback: string | null): TokenRef => {
    const inc = id ? included.get(`token:${id}`) : undefined;
    return {
      mint,
      symbol: clampString(inc?.attributes.symbol, 40) ?? fallback,
      name: clampString(inc?.attributes.name, 120),
    };
  };

  const dexId = clampString(p.relationships.dex?.data?.id, 64) ?? 'unknown';
  const dexName = clampString(included.get(`dex:${dexId}`)?.attributes.name, 80);

  const market: PoolMarketData = {
    capturedAt,
    basePriceUsd: num(a.base_token_price_usd),
    quotePriceUsd: num(a.quote_token_price_usd),
    volume: windowValues(a.volume_usd),
    priceChange: windowValues(a.price_change_percentage),
    liquidityUsd: num(a.reserve_in_usd),
    fdvUsd: num(a.fdv_usd),
    transactions: txValues(a.transactions),
  };

  return {
    network: NETWORK,
    address: a.address,
    dexId,
    dexName,
    name: clampString(a.name, 120),
    base: token(baseId, baseMint, nameBase),
    quote: token(quoteId, quoteMint, nameQuote),
    poolCreatedAt: parseTime(a.pool_created_at),
    market,
    source: GECKOTERMINAL_PROVIDER_ID,
  };
}

function indexIncluded(raw: unknown[] | null | undefined): Map<string, IncludedResource> {
  const map = new Map<string, IncludedResource>();
  for (const item of raw ?? []) {
    const parsed = includedResource.safeParse(item);
    if (parsed.success) map.set(`${parsed.data.type}:${parsed.data.id}`, parsed.data);
  }
  return map;
}

// ---- Adapter ---------------------------------------------------------------

export interface GeckoTerminalOptions {
  http: HttpClient;
  gate: RequestGate;
  tier: MarketApiTier;
  apiKey: string | null;
  maxBatchSize: number;
  now?: () => number;
}

export function createGeckoTerminalProvider(opts: GeckoTerminalOptions): MarketDataProvider {
  const base = BASE_URLS[opts.tier];
  const now = opts.now ?? Date.now;
  const headers: Record<string, string> = {};
  if (opts.apiKey && opts.tier === 'pro') headers['x-cg-pro-api-key'] = opts.apiKey;
  if (opts.apiKey && opts.tier === 'demo') headers['x-cg-demo-api-key'] = opts.apiKey;

  async function get(path: string, allowNotFound = false): Promise<unknown> {
    await opts.gate.acquire();
    return opts.http.getJson(`${base}${path}`, {
      provider: GECKOTERMINAL_PROVIDER_ID,
      headers,
      allowNotFound,
      // Keep retries low: every retry spends rate budget.
      retries: 1,
    });
  }

  function parsePools(json: unknown): NormalizedPool[] {
    const parsed = poolListResponse.safeParse(json);
    if (!parsed.success) return [];
    const included = indexIncluded(parsed.data.included);
    const t = now();
    return parsed.data.data
      .map((raw) => normalizeGeckoPool(raw, included, t))
      .filter((p): p is NormalizedPool => p !== null);
  }

  const assertAddresses = (list: string[]) => {
    const valid = list.filter(isSolanaAddress);
    if (valid.length > opts.maxBatchSize) throw new Error(`batch too large: ${valid.length}`);
    return valid;
  };

  return {
    id: GECKOTERMINAL_PROVIDER_ID,
    label: opts.tier === 'public' ? 'GeckoTerminal (public)' : `CoinGecko Onchain (${opts.tier})`,
    maxBatchSize: opts.maxBatchSize,

    async getNewPools(page) {
      const json = await get(`/networks/${NETWORK}/new_pools?page=${Math.max(1, Math.floor(page))}&include=base_token,quote_token,dex`);
      return parsePools(json);
    },

    async getPoolsForToken(mint, page) {
      if (!isSolanaAddress(mint)) return { pools: [], hasMore: false };
      const p = Math.max(1, Math.floor(page));
      const json = await get(`/networks/${NETWORK}/tokens/${mint}/pools?page=${p}&include=base_token,quote_token,dex`, true);
      if (json === null) return { pools: [], hasMore: false };
      const pools = parsePools(json);
      // Provider pages hold up to 20 pools; a full page means there may be more.
      const raw = poolListResponse.safeParse(json);
      const rawCount = raw.success ? raw.data.data.length : 0;
      return { pools, hasMore: rawCount >= 20 && p < 10 } satisfies PoolPage;
    },

    async getPoolMarketData(addresses) {
      const valid = assertAddresses(addresses);
      if (valid.length === 0) return [];
      const json = await get(`/networks/${NETWORK}/pools/multi/${valid.join(',')}?include=base_token,quote_token,dex`);
      return parsePools(json);
    },

    async getTokenPresence(mints) {
      const valid = assertAddresses(mints);
      if (valid.length === 0) return [];
      const json = await get(`/networks/${NETWORK}/tokens/multi/${valid.join(',')}?include=top_pools`);
      const parsed = tokenListResponse.safeParse(json);
      if (!parsed.success) return [];
      const included = indexIncluded(parsed.data.included);
      const t = now();
      const poolsById = new Map<string, NormalizedPool>();
      for (const raw of parsed.data.included ?? []) {
        const pool = normalizeGeckoPool(raw, included, t);
        const id = (raw as { id?: string }).id;
        if (pool && id) poolsById.set(id, pool);
      }
      const out: TokenPresence[] = [];
      for (const raw of parsed.data.data) {
        const tok = tokenResource.safeParse(raw);
        if (!tok.success || !isSolanaAddress(tok.data.attributes.address)) continue;
        const ids = tok.data.relationships?.top_pools?.data ?? [];
        const topPools = ids.map((r) => poolsById.get(r.id)).filter((p): p is NormalizedPool => p !== undefined);
        out.push({
          mint: tok.data.attributes.address,
          symbol: clampString(tok.data.attributes.symbol, 40),
          name: clampString(tok.data.attributes.name, 120),
          hasPools: ids.length > 0,
          topPools,
        });
      }
      return out;
    },
  };
}
