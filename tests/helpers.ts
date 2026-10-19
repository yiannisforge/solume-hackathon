/**
 * Test doubles: an in-memory market provider, a scripted fetch, and a
 * JobContext wired to the test D1 database.
 */
import { env } from 'cloudflare:workers';
import { loadConfig } from '../src/worker/config';
import type { JobContext } from '../src/worker/jobs/context';
import { createHttpClient, type FetchFn } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import type { DexEnrichmentProvider } from '../src/worker/providers/dex/types';
import type { MarketDataProvider, NormalizedPool, PoolMarketData, TokenPresence } from '../src/worker/providers/market/types';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from '../src/worker/providers/rwa/types';
import type { TokenMarketProvider, TokenMarketStats } from '../src/worker/providers/market/jupiter-tokens';
import type { PoolSource } from '../src/worker/providers/pools/types';
import type { Timeframe } from '../src/shared/domain';

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
export const WSOL = 'So11111111111111111111111111111111111111112';

const TABLES = [
  'assets',
  'verification_evidence',
  'candidate_assets',
  'pools',
  'pool_market_state',
  'token_market_state',
  'asset_market_summary',
  'price_series',
  'source_sync_state',
  'rate_limit_windows',
  'discovery_events',
];

export async function resetDb(): Promise<void> {
  await env.DB.batch(TABLES.map((t) => env.DB.prepare(`DELETE FROM ${t}`)));
}

/** Deterministic fake base58 address (44 chars) from a short label. */
export function addr(label: string): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let h = 0;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  let out = '';
  for (let i = 0; i < 44; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    out += alphabet[h % alphabet.length];
  }
  return out;
}

export function market(volume: Partial<Record<Timeframe, number>>, opts: Partial<PoolMarketData> = {}): PoolMarketData {
  return {
    capturedAt: Date.now(),
    basePriceUsd: 100,
    quotePriceUsd: 1,
    volume: { '5m': volume['5m'] ?? 0, '1h': volume['1h'] ?? 0, '6h': volume['6h'] ?? 0, '24h': volume['24h'] ?? 0 },
    priceChange: { '5m': 0.1, '1h': 0.5, '6h': -1, '24h': 2 },
    liquidityUsd: 50_000,
    fdvUsd: null,
    transactions: null,
    ...opts,
  };
}

export function pool(
  address: string,
  base: { mint: string; symbol?: string; name?: string },
  quote: { mint: string; symbol?: string },
  dexId: string,
  m: PoolMarketData | null,
  extra: Partial<NormalizedPool> = {},
): NormalizedPool {
  return {
    network: 'solana',
    address,
    dexId,
    dexName: dexId.toUpperCase(),
    name: `${base.symbol ?? '?'} / ${quote.symbol ?? '?'}`,
    base: { mint: base.mint, symbol: base.symbol ?? null, name: base.name ?? null },
    quote: { mint: quote.mint, symbol: quote.symbol ?? null, name: null },
    poolCreatedAt: Date.now() - 30 * 24 * 3_600_000,
    market: m,
    source: 'market:test',
    ...extra,
  };
}

/** Scriptable in-memory market provider. */
export class FakeMarketProvider implements MarketDataProvider {
  readonly id = 'market:geckoterminal';
  readonly label = 'Fake market provider';
  readonly maxBatchSize = 30;
  newPools: NormalizedPool[] = [];
  poolsByToken = new Map<string, NormalizedPool[]>();
  marketByPool = new Map<string, NormalizedPool>();
  failWith: Error | null = null;
  /** When set, only the next N calls fail with failWith. */
  failTimes: number | null = null;
  calls: string[] = [];

  private check(name: string) {
    this.calls.push(name);
    if (!this.failWith) return;
    if (this.failTimes === null) throw this.failWith;
    if (this.failTimes > 0) {
      this.failTimes--;
      throw this.failWith;
    }
  }
  async getNewPools() {
    this.check('getNewPools');
    return this.newPools;
  }
  async getPoolsForToken(mint: string, page: number) {
    this.check('getPoolsForToken');
    const all = this.poolsByToken.get(mint) ?? [];
    return { pools: all.slice((page - 1) * 20, page * 20), hasMore: all.length > page * 20 };
  }
  async getPoolMarketData(addresses: string[]) {
    this.check('getPoolMarketData');
    return addresses.map((a) => this.marketByPool.get(a)).filter((p): p is NormalizedPool => p !== undefined);
  }
  async getTokenPresence(mints: string[]): Promise<TokenPresence[]> {
    this.check('getTokenPresence');
    return mints.map((mint) => {
      const pools = this.poolsByToken.get(mint) ?? [];
      return { mint, symbol: null, name: null, hasPools: pools.length > 0, topPools: pools.slice(0, 1) };
    });
  }
}

/** Scriptable Jupiter-like token provider (records batch sizes). */
export class FakeTokenProvider implements TokenMarketProvider {
  readonly id = 'market:jupiter';
  readonly label = 'Fake token provider';
  readonly batchSize = 100;
  stats = new Map<string, TokenMarketStats>();
  batches: number[] = [];
  failWith: Error | null = null;
  async getTokenStats(mints: string[]) {
    this.batches.push(mints.length);
    if (this.failWith) throw this.failWith;
    return mints.map((m) => this.stats.get(m)).filter((s): s is TokenMarketStats => s !== undefined);
  }
  set(mint: string, volume: Partial<Record<Timeframe, number>>, price = 100, change: Partial<Record<Timeframe, number>> = {}) {
    this.stats.set(mint, {
      mint,
      capturedAt: Date.now(),
      providerUpdatedAt: Date.now(),
      priceUsd: price,
      liquidityUsd: 10_000,
      volume: { '5m': volume['5m'] ?? 0, '1h': volume['1h'] ?? 0, '6h': volume['6h'] ?? 0, '24h': volume['24h'] ?? 0 },
      priceChange: { '5m': change['5m'] ?? null, '1h': change['1h'] ?? null, '6h': change['6h'] ?? null, '24h': change['24h'] ?? null },
    });
  }
}

export function staticSource(
  id: string,
  strength: 'first_party' | 'third_party',
  assets: DiscoveredRwaAsset[],
  weight = strength === 'first_party' ? 0 : 1,
): RwaSourceAdapter {
  return {
    id,
    label: `Test source ${id}`,
    sourceType: strength === 'first_party' ? 'issuer_api' : 'independent_registry',
    strength,
    corroborationWeight: weight,
    minSyncIntervalMs: 0,
    disabledReason: () => null,
    discoverAssets: async () => assets,
  };
}

export function rwaAsset(mint: string, symbol: string, extra: Partial<DiscoveredRwaAsset> = {}): DiscoveredRwaAsset {
  return {
    mint,
    symbol,
    name: `${symbol} Test Asset`,
    issuerId: 'testissuer',
    issuerName: 'Test Issuer',
    assetType: 'stock',
    underlyingSymbol: symbol.replace(/x$/, ''),
    underlyingName: `${symbol} Inc.`,
    isin: null,
    logoUrl: null,
    listingActive: true,
    marketHintUsd: null,
    sourceReference: `https://issuer.example/${symbol}`,
    metadata: {},
    ...extra,
  };
}

export function fetchFrom(routes: Record<string, () => Response | Promise<Response>>): FetchFn {
  return async (url) => {
    for (const [prefix, handler] of Object.entries(routes)) if (url.startsWith(prefix)) return handler();
    return new Response('not found', { status: 404 });
  };
}

export interface TestContextOptions {
  provider?: FakeMarketProvider;
  tokens?: FakeTokenProvider;
  poolSources?: PoolSource[];
  sources?: RwaSourceAdapter[];
  enrichers?: DexEnrichmentProvider[];
  fetchFn?: FetchFn;
  now?: () => number;
  vars?: Record<string, string>;
}

export function testContext(opts: TestContextOptions = {}): JobContext {
  const provider = opts.provider ?? new FakeMarketProvider();
  const config = loadConfig({ DB: env.DB, ENVIRONMENT: 'test', ...opts.vars });
  return {
    db: env.DB,
    config,
    http: createHttpClient(silentLogger, opts.fetchFn ?? fetchFrom({}), async () => undefined),
    log: silentLogger,
    now: opts.now ?? Date.now,
    rwaSources: opts.sources ?? [],
    enrichers: opts.enrichers ?? [],
    market: () => provider,
    tokenMarket: () => opts.tokens ?? new FakeTokenProvider(),
    poolSources: opts.poolSources ?? [],
  };
}

export async function count(table: string, where = '1=1', ...binds: unknown[]): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
    .bind(...binds)
    .first<{ n: number }>();
  return row?.n ?? 0;
}
