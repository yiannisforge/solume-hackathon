/**
 * CoinGecko API client (Pro host): the on-chain DEX endpoints Solume uses, normalised. Data by CoinGecko API.
 *
 *   GET /onchain/networks/solana/tokens/{mint}/pools?sort=h24_volume_usd_desc&page=N   20 pools a page
 *   GET /onchain/networks/solana/pools/multi/{addresses}                               up to 50 pools a call
 *   GET /onchain/simple/networks/solana/token_price/{mints}                            up to 100 tokens a call
 *   GET /simple/token_price/solana?contract_addresses=…                                up to 100 tokens a call
 *   GET /key                                                                           the account's usage counters
 *
 * Called only from the LiveMarket Durable Object's schedule (never by a reader's request), every call through
 * Solume's CallBudget. The key travels in the x-cg-pro-api-key header only: it is never placed in a URL, so the HTTP
 * client's logs (which record URLs without query strings) cannot carry it. Without a key the client is unconfigured
 * and makes no request at all.
 *
 * Measured 5 Dec 2026 (4,000 authenticated calls): sorted by 24h volume the pool pages are strictly ordered with no
 * duplicate across pages; rolling windows never contradict each other; /pools/multi returns every requested pool with
 * the same DEX and token identities; CoinGecko's DEX ids match Meteora's own pool types (230 of 230).
 */
import { z } from 'zod';
import { TIMEFRAMES, type Timeframe } from '../../../shared/domain';
import type { ActivityPool } from '../../../shared/market-activity';
import { RateLimitedError, type HttpClient } from '../../lib/http';
import { chunk, isSolanaAddress, num } from '../../lib/util';
import type { CallBudget, CallLane } from './budget';

export const COINGECKO_ID = 'coingecko';
export const COINGECKO_BASE = 'https://pro-api.coingecko.com/api/v3';
export const POOLS_PER_PAGE = 20;
export const POOLS_PER_CALL = 50;
export const TOKENS_PER_CALL = 100;

/** CoinGecko's window keys. */
const WINDOW: Record<Timeframe, 'm5' | 'm15' | 'm30' | 'h1' | 'h6' | 'h24'> = { '5m': 'm5', '15m': 'm15', '30m': 'm30', '1h': 'h1', '6h': 'h6', '24h': 'h24' };

const numeric = z.union([z.string(), z.number()]).nullish();
const windows = z.record(z.string(), numeric).nullish();
const poolSchema = z.object({
  attributes: z.object({
    address: z.string(),
    name: z.string().nullish(),
    volume_usd: windows,
    buy_volume_usd: windows,
    sell_volume_usd: windows,
    transactions: z.record(z.string(), z.object({ buys: numeric, sells: numeric }).nullish()).nullish(),
    reserve_in_usd: numeric,
    base_token_price_usd: numeric,
    quote_token_price_usd: numeric,
  }),
  relationships: z.object({
    base_token: z.object({ data: z.object({ id: z.string() }) }),
    quote_token: z.object({ data: z.object({ id: z.string() }) }),
    dex: z.object({ data: z.object({ id: z.string() }) }),
  }),
});
const poolListSchema = z.object({ data: z.array(z.unknown()) });

const onchainPriceSchema = z.object({
  data: z.object({
    attributes: z.object({
      token_prices: z.record(z.string(), numeric),
      h24_volume_usd: z.record(z.string(), numeric).nullish(),
      h24_price_change_percentage: z.record(z.string(), numeric).nullish(),
      total_reserve_in_usd: z.record(z.string(), numeric).nullish(),
      last_trade_timestamp: z.record(z.string(), numeric).nullish(),
    }),
  }),
});

const coinPriceSchema = z.record(z.string(), z.object({ usd: numeric, last_updated_at: numeric }).nullish());

const keySchema = z.object({
  plan: z.string().nullish(),
  rate_limit_request_per_minute: numeric,
  monthly_call_credit: numeric,
  current_total_monthly_calls: numeric,
  current_remaining_monthly_calls: numeric,
});

/** A pool as the client returns it: the activity fields plus the two token prices (USD per raw token unit). */
export interface CoinGeckoPool extends ActivityPool {
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
}

/** Token-level on-chain figures. The price is per RAW token unit: a mint's Token-2022 UI multiplier is not applied. */
export interface OnchainTokenPrice {
  /** null = CoinGecko knows the token but has no active pool to price it from. */
  priceUsd: number | null;
  volume24hUsd: number | null;
  change24hPct: number | null;
  /** Both sides of every pool of the token, USD (a liquidity floor for trusting the price). */
  reserveUsd: number | null;
  /**
   * When the trade this price comes from happened (unix ms): the on-chain price is the last trade's price in the pool
   * CoinGecko's routing picks for the token, however long ago that was. null = CoinGecko did not say.
   */
  lastTradeAt: number | null;
}

/** CoinGecko's aggregated (coin-level) price for a contract, with its own update time (unix ms). */
export interface CoinPrice {
  priceUsd: number | null;
  updatedAt: number | null;
}

export interface KeyUsage {
  plan: string | null;
  ratePerMinute: number | null;
  monthlyCredit: number | null;
  usedThisMonth: number | null;
  remainingThisMonth: number | null;
}

const stripNetwork = (id: string): string => id.replace(/^solana_/, '');

/** One pool object → the normalised shape; null when it is not a usable Solana pool row. */
export function normalizePool(raw: unknown, at: number): CoinGeckoPool | null {
  const parsed = poolSchema.safeParse(raw);
  if (!parsed.success) return null;
  const a = parsed.data.attributes;
  const baseMint = stripNetwork(parsed.data.relationships.base_token.data.id);
  const quoteMint = stripNetwork(parsed.data.relationships.quote_token.data.id);
  if (!isSolanaAddress(a.address) || !isSolanaAddress(baseMint) || !isSolanaAddress(quoteMint)) return null;
  const nonNegative = (v: unknown): number | null => {
    const n = num(v);
    return n !== null && n >= 0 ? n : null;
  };
  const per = (f: (key: string) => unknown): Record<Timeframe, number | null> => Object.fromEntries(TIMEFRAMES.map((tf) => [tf, nonNegative(f(WINDOW[tf]))])) as Record<Timeframe, number | null>;
  return {
    address: a.address,
    dexId: parsed.data.relationships.dex.data.id,
    name: a.name ?? null,
    baseMint,
    quoteMint,
    volume: per((k) => a.volume_usd?.[k]),
    buys: per((k) => a.transactions?.[k]?.buys),
    sells: per((k) => a.transactions?.[k]?.sells),
    buyUsd: per((k) => a.buy_volume_usd?.[k]),
    sellUsd: per((k) => a.sell_volume_usd?.[k]),
    reserveUsd: nonNegative(a.reserve_in_usd),
    basePriceUsd: nonNegative(a.base_token_price_usd),
    quotePriceUsd: nonNegative(a.quote_token_price_usd),
    at,
  };
}

export interface CoinGeckoClientOptions {
  http: HttpClient;
  /** null = not configured: every method throws CoinGeckoUnconfiguredError without a request. */
  apiKey: string | null;
  budget: CallBudget;
  now?: () => number;
  baseUrl?: string;
}

export class CoinGeckoUnconfiguredError extends Error {
  constructor() {
    super('coingecko is not configured (COINGECKO_API_KEY missing)');
    this.name = 'CoinGeckoUnconfiguredError';
  }
}

export class CoinGeckoClient {
  private readonly now: () => number;
  private readonly base: string;

  constructor(private readonly opts: CoinGeckoClientOptions) {
    this.now = opts.now ?? Date.now;
    this.base = opts.baseUrl ?? COINGECKO_BASE;
  }

  get configured(): boolean {
    return this.opts.apiKey !== null;
  }

  get budget(): CallBudget {
    return this.opts.budget;
  }

  /** One budgeted GET. A 429 pauses the whole budget until CoinGecko's reset; any other failure counts towards a pause. */
  private async get(path: string, lane: CallLane, endpoint: string, allowNotFound = false): Promise<unknown> {
    if (this.opts.apiKey === null) throw new CoinGeckoUnconfiguredError();
    await this.opts.budget.acquire(lane);
    try {
      const json = await this.opts.http.getJson(`${this.base}${path}`, {
        provider: COINGECKO_ID,
        headers: { 'x-cg-pro-api-key': this.opts.apiKey },
        // No silent retry: a retried call is another call against the plan's per-minute limit. The schedule retries.
        retries: 0,
        timeoutMs: 12_000,
        allowNotFound,
      });
      this.opts.budget.succeeded(lane, endpoint);
      return json;
    } catch (err) {
      if (err instanceof RateLimitedError) this.opts.budget.rateLimited(err.retryAfterMs);
      else this.opts.budget.failed();
      throw err;
    }
  }

  private pools(json: unknown): CoinGeckoPool[] {
    const list = poolListSchema.safeParse(json);
    if (!list.success) throw new Error('coingecko returned an unexpected pool list');
    const at = this.now();
    const out: CoinGeckoPool[] = [];
    for (const row of list.data.data) {
      const p = normalizePool(row, at);
      if (p) out.push(p);
    }
    return out;
  }

  /**
   * One page of a token's pools, largest 24h volume first (the default order mixes volume with liquidity and can leave
   * a third of an asset's volume beyond page 5). `full` = the page was full, so another may exist. An unknown token
   * (404) has no pools.
   */
  async tokenPools(mint: string, page: number, lane: CallLane): Promise<{ pools: CoinGeckoPool[]; full: boolean }> {
    if (!isSolanaAddress(mint)) throw new Error('invalid mint');
    const json = await this.get(`/onchain/networks/solana/tokens/${mint}/pools?sort=h24_volume_usd_desc&page=${Math.max(1, Math.floor(page))}`, lane, 'token_pools', true);
    if (json === null) return { pools: [], full: false };
    const list = poolListSchema.safeParse(json);
    const rows = list.success ? list.data.data.length : 0;
    return { pools: this.pools(json), full: rows >= POOLS_PER_PAGE };
  }

  /** Up to 50 pools by address, with buy / sell USD volume. Addresses CoinGecko does not know are simply absent. */
  async poolsMulti(addresses: readonly string[], lane: CallLane): Promise<CoinGeckoPool[]> {
    const valid = [...new Set(addresses.filter(isSolanaAddress))].slice(0, POOLS_PER_CALL);
    if (valid.length === 0) return [];
    const json = await this.get(`/onchain/networks/solana/pools/multi/${valid.join(',')}?include_volume_breakdown=true`, lane, 'pools_multi', true);
    return json === null ? [] : this.pools(json);
  }

  /**
   * Token-level on-chain price, 24h volume, 24h change, total reserve and the time of the trade the price comes from, for
   * up to 100 mints (absent = unknown to CoinGecko). `include_inactive_source` is what makes CoinGecko report that time
   * (`last_trade_timestamp`); it also returns the last price of a token none of whose pools is active any more, which
   * the caller's age rule then rejects.
   */
  async onchainPrices(mints: readonly string[], lane: CallLane): Promise<Map<string, OnchainTokenPrice>> {
    const valid = [...new Set(mints.filter(isSolanaAddress))].slice(0, TOKENS_PER_CALL);
    const out = new Map<string, OnchainTokenPrice>();
    if (valid.length === 0) return out;
    const json = await this.get(`/onchain/simple/networks/solana/token_price/${valid.join(',')}?include_24hr_vol=true&include_24hr_price_change=true&include_total_reserve_in_usd=true&include_inactive_source=true`, lane, 'onchain_price', true);
    if (json === null) return out;
    const parsed = onchainPriceSchema.safeParse(json);
    if (!parsed.success) throw new Error('coingecko returned an unexpected token price response');
    const a = parsed.data.data.attributes;
    const wanted = new Set(valid);
    for (const mint of Object.keys(a.token_prices)) {
      if (!wanted.has(mint)) continue;
      const price = num(a.token_prices[mint]);
      const volume = num(a.h24_volume_usd?.[mint]);
      const reserve = num(a.total_reserve_in_usd?.[mint]);
      const traded = num(a.last_trade_timestamp?.[mint]);
      out.set(mint, {
        priceUsd: price !== null && price > 0 ? price : null,
        volume24hUsd: volume !== null && volume >= 0 ? volume : null,
        change24hPct: num(a.h24_price_change_percentage?.[mint]),
        reserveUsd: reserve !== null && reserve >= 0 ? reserve : null,
        // Unix seconds.
        lastTradeAt: traded !== null && traded > 0 ? Math.round(traded * 1000) : null,
      });
    }
    return out;
  }

  /** CoinGecko's coin-level price by contract address for up to 100 mints: an independent cross-check of the on-chain price. */
  async coinPrices(mints: readonly string[], lane: CallLane): Promise<Map<string, CoinPrice>> {
    const valid = [...new Set(mints.filter(isSolanaAddress))].slice(0, TOKENS_PER_CALL);
    const out = new Map<string, CoinPrice>();
    if (valid.length === 0) return out;
    const json = await this.get(`/simple/token_price/solana?contract_addresses=${valid.join(',')}&vs_currencies=usd&include_last_updated_at=true`, lane, 'coin_price');
    const parsed = coinPriceSchema.safeParse(json);
    if (!parsed.success) throw new Error('coingecko returned an unexpected coin price response');
    const wanted = new Set(valid);
    for (const [mint, v] of Object.entries(parsed.data)) {
      if (!wanted.has(mint) || !v) continue;
      const price = num(v.usd);
      const updated = num(v.last_updated_at);
      out.set(mint, { priceUsd: price !== null && price > 0 ? price : null, updatedAt: updated !== null && updated > 0 ? updated * 1000 : null });
    }
    return out;
  }

  /** The account's own counters (plan limit, credits used and left this month). Costs one credit. */
  async keyUsage(): Promise<KeyUsage> {
    const parsed = keySchema.safeParse(await this.get('/key', 'usage', 'key'));
    if (!parsed.success) throw new Error('coingecko returned an unexpected usage response');
    const k = parsed.data;
    return { plan: k.plan ?? null, ratePerMinute: num(k.rate_limit_request_per_minute), monthlyCredit: num(k.monthly_call_credit), usedThisMonth: num(k.current_total_monthly_calls), remainingThisMonth: num(k.current_remaining_monthly_calls) };
  }
}

/** Addresses in calls of at most 50 (the /pools/multi limit). */
export const poolBatches = (addresses: readonly string[]): string[][] => chunk(addresses, POOLS_PER_CALL);
