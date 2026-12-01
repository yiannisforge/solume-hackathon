/**
 * Test doubles: scripted DEX APIs (real response shapes), a scripted Jupiter
 * provider, the live service and API app wired to them, and a JobContext on
 * the test D1 database.
 */
import { env } from 'cloudflare:workers';
import { createApp } from '../src/worker/api/app';
import { loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { LiveMarketCore, type LiveDeps } from '../src/worker/live/core';
import { TOKEN_SCHEDULES, TokenScheduler } from '../src/worker/live/token-scheduler';
import { loadLiveUniverse } from '../src/worker/live/universe';
import { ProviderLimiter } from '../src/worker/lib/provider-limiter';
import { loadTokenUniverse } from '../src/worker/services/token-markets';
import type { CandleWindowProvider } from '../src/worker/providers/market/types';
import type { TokenMarketProviderId } from '../src/shared/domain';
import type { JobContext } from '../src/worker/jobs/context';
import { createHttpClient, type FetchFn } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import type { DexEnrichmentProvider } from '../src/worker/providers/dex/types';
import type { NormalizedPool, PoolMarketData } from '../src/worker/providers/market/types';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from '../src/worker/providers/rwa/types';
import type { TokenMarketProvider, TokenMarketStats } from '../src/worker/providers/market/jupiter-tokens';
import type { PoolSource } from '../src/worker/providers/pools/types';
import type { Timeframe } from '../src/shared/domain';
import { dexFamily } from '../src/shared/eligibility';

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
  'underlying_snapshots',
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
    volume: { '5m': volume['5m'] ?? 0, '15m': null, '30m': null, '1h': volume['1h'] ?? 0, '6h': volume['6h'] ?? 0, '24h': volume['24h'] ?? 0 },
    priceChange: { '5m': 0.1, '15m': null, '30m': null, '1h': 0.5, '6h': -1, '24h': 2 },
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
      volume: { '5m': volume['5m'] ?? 0, '15m': null, '30m': null, '1h': volume['1h'] ?? 0, '6h': volume['6h'] ?? 0, '24h': volume['24h'] ?? 0 },
      priceChange: { '5m': change['5m'] ?? null, '15m': null, '30m': null, '1h': change['1h'] ?? null, '6h': change['6h'] ?? null, '24h': change['24h'] ?? null },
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
  tokens?: FakeTokenProvider;
  poolSources?: PoolSource[];
  sources?: RwaSourceAdapter[];
  enrichers?: DexEnrichmentProvider[];
  fetchFn?: FetchFn;
  now?: () => number;
  vars?: Record<string, string>;
}

export function testContext(opts: TestContextOptions = {}): JobContext {
  const config = loadConfig({ DB: env.DB, ENVIRONMENT: 'test', ...opts.vars } as unknown as Env);
  return {
    db: env.DB,
    config,
    http: createHttpClient(silentLogger, opts.fetchFn ?? fetchFrom({}), async () => undefined),
    log: silentLogger,
    now: opts.now ?? Date.now,
    rwaSources: opts.sources ?? [],
    enrichers: opts.enrichers ?? [],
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

// ---- Live service + API ------------------------------------------------------------

/**
 * The live service with its central jobs runnable on demand (production runs them from the LiveMarket alarm loop):
 * runCentralJobs() loads the universe from D1, refreshes every pool and the current bucket's Meteora history, ranks
 * every timeframe and runs the token schedule (every token due). Requests themselves never fetch anything.
 */
export class TestLiveCore extends LiveMarketCore {
  /** Run the central jobs before each testApp request (the harness stands in for the background loop). */
  autoRefresh = true;
  /** The token schedule writing this core's `tokens` (set right after construction). */
  scheduler!: TokenScheduler;

  /** The token schedule for these mints only, now (as its central slice would fetch them). */
  async refreshTokens(mints: string[]): Promise<void> {
    this.scheduler.setUniverse(mints.map((mint) => ({ mint, hasPools: true })));
    this.scheduler.dueNow();
    await this.scheduler.runSlice(Number.MAX_SAFE_INTEGER); // until nothing is due (on any test clock)
  }

  /** `families`: the DEXes switched on (production loads the universe for those only). */
  async runCentralJobs(families?: readonly string[]): Promise<void> {
    this.setUniverse(await loadLiveUniverse(env.DB, families));
    this.scheduler.setUniverse(await loadTokenUniverse(env.DB));
    this.scheduler.setListed(this.universeAssets().map((a) => a.mint));
    await this.refreshAll();
    this.scheduler.setPoolActivity(this.poolActivity());
    this.scheduler.dueNow();
    await this.scheduler.runSlice(Number.MAX_SAFE_INTEGER); // until nothing is due (on any test clock)
  }
}

/** Fixtures hold a handful of pools per DEX, so the production minimum percentile population (20) is lowered to 1 unless a test sets `lpMinUniverse`. */
export function liveCore(opts: { tokens?: TokenMarketProvider & Partial<CandleWindowProvider>; provider?: TokenMarketProviderId; fetchFn?: FetchFn; now?: () => number; windows?: LiveDeps['windows']; awaitBackground?: boolean; historyDelayMs?: number; lpMinUniverse?: number; lpPendingMax?: number; saveRanking?: LiveDeps['saveRanking']; windowTracked?: LiveDeps['windowTracked']; venues?: LiveDeps['venues']; persistPools?: LiveDeps['persistPools'] } = {}): TestLiveCore {
  const now = opts.now ?? Date.now;
  const providerKey = opts.provider ?? 'jupiter';
  const provider = opts.tokens ?? new FakeTokenProvider();
  const core = new TestLiveCore({
      http: createHttpClient(silentLogger, opts.fetchFn ?? fetchFrom({}), async () => undefined),
      log: silentLogger,
      now,
      ...(opts.windows ? { windows: opts.windows } : {}),
    // Deterministic background: tick() awaits the history pass, which starts as soon as a bucket opens (production:
    // not awaited, 20 s after the bucket opens).
    awaitBackground: opts.awaitBackground ?? true,
    historyDelayMs: opts.historyDelayMs ?? 0,
    lpMinUniverse: opts.lpMinUniverse ?? 1,
    ...(opts.lpPendingMax !== undefined ? { lpPendingMax: opts.lpPendingMax } : {}),
    ...(opts.saveRanking ? { saveRanking: opts.saveRanking } : {}),
    ...(opts.windowTracked ? { windowTracked: opts.windowTracked } : {}),
    ...(opts.venues ? { venues: opts.venues } : {}),
    ...(opts.persistPools ? { persistPools: opts.persistPools } : {}),
  });
  // A limiter far above any test's needs (the production limits are tested in central-fetch.test.ts).
  const limiter = new ProviderLimiter({ provider: providerKey, ratePerSec: 1_000, burst: 1_000, now });
  core.scheduler = new TokenScheduler({ provider, providerKey, schedule: TOKEN_SCHEDULES[providerKey], limiter, store: core.tokens, samples: core.samples, log: silentLogger, now, configured: true });
  return core;
}

/** The API app with an injected live service; `vars` override environment variables (e.g. LIVE_DEX_SCOPE). */
export function testApp(core: LiveMarketCore, vars: Record<string, string> = {}) {
  const app = createApp({ live: () => core });
  return async <T>(path: string, expectStatus = 200, init: RequestInit = {}): Promise<T> => {
    if (core instanceof TestLiveCore && core.autoRefresh) await core.runCentralJobs(loadConfig({ ...env, ...vars } as unknown as Env).dexes);
    const res = await app.request(path, init, { ...env, ...vars });
    if (res.status !== expectStatus) throw new Error(`${path} -> ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  };
}

// ---- Scripted DEX APIs (shapes copied from the real responses) ----------------------

type MeteoraWindows = Partial<Record<'30m' | '1h' | '2h' | '4h' | '12h' | '24h', number>>;

export function meteoraPoolJson(o: {
  address: string;
  x: string;
  xSymbol: string;
  y: string;
  ySymbol: string;
  volume: MeteoraWindows;
  fees?: MeteoraWindows;
  tvl?: number;
  binStep?: number;
  baseFeePct?: number;
  createdAt?: number;
  xPrice?: number;
  yPrice?: number;
  damm?: { dynamic: boolean };
  /** Windows the listing leaves without a fee figure (null, as the live API does for a pool without one). */
  omitFees?: ('1h' | '24h')[];
  /** Meteora's protocol_fees beside fees (absent by default: no observed LP share, as a pool without fees). */
  protocolFees?: MeteoraWindows;
}) {
  const w = (v: MeteoraWindows) => ({ '30m': 0, '1h': 0, '2h': 0, '4h': 0, '12h': 0, '24h': 0, ...v });
  const fees: Record<string, number | null> = w(o.fees ?? Object.fromEntries(Object.entries(o.volume).map(([k, v]) => [k, ((v ?? 0) * (o.baseFeePct ?? 0.1)) / 100])));
  for (const tf of o.omitFees ?? []) fees[tf] = null;
  return {
    address: o.address,
    name: `${o.xSymbol}-${o.ySymbol}`,
    token_x: { address: o.x, symbol: o.xSymbol, name: o.xSymbol, price: o.xPrice ?? 100 },
    token_y: { address: o.y, symbol: o.ySymbol, name: o.ySymbol, price: o.yPrice ?? 1 },
    created_at: o.createdAt ?? Date.now() - 30 * 86_400_000,
    tvl: o.tvl ?? 50_000,
    volume: w(o.volume),
    fees,
    ...(o.protocolFees ? { protocol_fees: w(o.protocolFees) } : {}),
    pool_config: o.damm
      ? { base_fee_pct: o.baseFeePct ?? 0.25, protocol_fee_pct: 20, dynamic_fee_initialized: o.damm.dynamic, has_fee_scheduler: false, is_fee_scheduler_active: false, concentrated_liquidity: false }
      : { bin_step: o.binStep ?? 10, base_fee_pct: o.baseFeePct ?? 0.1, max_fee_pct: 0, protocol_fee_pct: 10 },
    dynamic_fee_pct: 0,
    is_blacklisted: false,
  };
}

export function raydiumPoolJson(o: { id: string; mintA: string; symA: string; mintB: string; symB: string; feeRate: number; dynamic?: boolean; tvl?: number; dayVolume: number; tickSpacing?: number }) {
  return {
    type: 'Concentrated',
    programId: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
    id: o.id,
    mintA: { address: o.mintA, symbol: o.symA, name: o.symA },
    mintB: { address: o.mintB, symbol: o.symB, name: o.symB },
    price: 1,
    tvl: o.tvl ?? 100_000,
    feeRate: o.feeRate,
    openTime: '0',
    day: { volume: o.dayVolume, volumeFee: o.dayVolume * o.feeRate * (o.dynamic ? 1.1 : 1) },
    // Real Raydium CLMM configs: protocol 12 % and fund 4 % of the trade fee (rates per 1e6).
    config: { tickSpacing: o.tickSpacing ?? 60, tradeFeeRate: o.feeRate * 1e6, protocolFeeRate: 120_000, fundFeeRate: 40_000 },
    hasDynamicFee: o.dynamic ?? false,
    launchMigratePool: false,
  };
}

export function orcaPoolJson(o: {
  address: string;
  mintA: string;
  symA: string;
  mintB: string;
  symB: string;
  feeRate: number;
  adaptive: boolean;
  tvl?: number;
  volume24h: number;
  fees24h: number;
  tickSpacing?: number;
}) {
  return {
    address: o.address,
    poolType: 'whirlpool',
    tickSpacing: o.tickSpacing ?? 64,
    feeRate: o.feeRate,
    tokenMintA: o.mintA,
    tokenMintB: o.mintB,
    tokenA: { address: o.mintA, symbol: o.symA, name: o.symA },
    tokenB: { address: o.mintB, symbol: o.symB, name: o.symB },
    price: '100',
    tvlUsdc: String(o.tvl ?? 80_000),
    stats: { '24h': { volume: String(o.volume24h), fees: String(o.fees24h) } },
    adaptiveFeeEnabled: o.adaptive,
    protocolFeeRate: 1300,
    hasWarning: false,
  };
}

export interface HistoryBucketJson {
  timestamp: number;
  volume: number;
  fees: number;
  protocol_fees: number;
}

/**
 * A dense 6 h of 5-minute history buckets ending with the current partial bucket, as Meteora
 * serves them for start_time = E - 6 h, end_time = E: 72 complete buckets plus the one at E.
 */
export function historyBuckets(nowMs: number, per: { volume: number; fees: number }, count = 73): HistoryBucketJson[] {
  const end = Math.floor(nowMs / 1000 / 300) * 300;
  return Array.from({ length: count }, (_, i) => {
    const timestamp = end - (count - 1 - i) * 300;
    const partial = timestamp === end;
    return { timestamp, volume: partial ? 0 : per.volume, fees: partial ? 0 : per.fees, protocol_fees: partial ? 0 : per.fees / 9 };
  });
}

export interface DexApiScript {
  /** Meteora DLMM list per asset mint. */
  dlmm?: Record<string, unknown[]>;
  damm?: Record<string, unknown[]>;
  pro?: Record<string, unknown[]>;
  raydium?: unknown[];
  orca?: unknown[];
  /** 5-minute history buckets per pool address (GET /pools/{address}/volume/history). */
  history?: Record<string, HistoryBucketJson[]>;
  /** Pools the LIST endpoint leaves out (search-index miss) although GET /pools/{address} still serves them. */
  omitFromList?: string[];
  /** Make a host fail (HTTP 503) for the next N calls. */
  fail?: Partial<Record<'dlmm' | 'damm' | 'pro' | 'raydium' | 'orca', number>>;
}

/** Fetch that serves the DEX APIs from a script and records every URL called. */
export function dexApis(script: DexApiScript, calls: string[] = []): FetchFn {
  const fail = (key: keyof NonNullable<DexApiScript['fail']>) => {
    const n = script.fail?.[key] ?? 0;
    if (n <= 0) return false;
    script.fail![key] = n - 1;
    return true;
  };
  const meteora = (url: URL, key: 'dlmm' | 'damm' | 'pro', lists: Record<string, unknown[]> | undefined) => {
    if (fail(key)) return new Response('unavailable', { status: 503 });
    const m = url.pathname.match(/^\/pools\/([^/]+)(\/volume\/history)?$/);
    if (m?.[2]) {
      const data = script.history?.[m[1]!] ?? [];
      return Response.json({ start_time: Number(url.searchParams.get('start_time')), end_time: Number(url.searchParams.get('end_time')), timeframe: '5m', data });
    }
    if (m) {
      const p = Object.values(lists ?? {})
        .flat()
        .find((x) => (x as { address: string }).address === m[1]);
      return p ? Response.json(p) : new Response('not found', { status: 404 });
    }
    const omitted = new Set(script.omitFromList ?? []);
    const filter = url.searchParams.get('filter_by');
    if (filter) {
      // filter_by=token_x=[m1,m2] / token_y=[…]: every scripted pool whose X / Y token is one of the mints.
      const m2 = /^(token_x|token_y)=\[([^\]]*)\]$/.exec(filter);
      if (!m2) return new Response('bad filter', { status: 400 });
      const mints = new Set(m2[2]!.split(','));
      const all = Object.values(lists ?? {}).flat() as { address: string; token_x: { address: string }; token_y: { address: string } }[];
      const seen = new Set<string>();
      const data = all.filter((p) => !omitted.has(p.address) && mints.has(p[m2[1] as 'token_x' | 'token_y'].address) && !seen.has(p.address) && seen.add(p.address));
      return Response.json({ total: data.length, pages: 1, current_page: 1, page_size: 1000, data });
    }
    const q = url.searchParams.get('query') ?? '';
    return Response.json({ total: 0, data: (lists?.[q] ?? []).filter((x) => !omitted.has((x as { address: string }).address)) });
  };
  return async (input) => {
    calls.push(input);
    const url = new URL(input);
    if (url.host === 'dlmm.datapi.meteora.ag') return meteora(url, 'dlmm', script.dlmm);
    if (url.host === 'dlmm-pro.datapi.meteora.ag') return meteora(url, 'pro', script.pro);
    if (url.host === 'damm-v2.datapi.meteora.ag') return meteora(url, 'damm', script.damm);
    if (url.host === 'api-v3.raydium.io') {
      if (fail('raydium')) return new Response('unavailable', { status: 503 });
      const ids = (url.searchParams.get('ids') ?? '').split(',');
      return Response.json({ success: true, data: (script.raydium ?? []).filter((p) => ids.includes((p as { id: string }).id)) });
    }
    if (url.host === 'api.orca.so') {
      if (fail('orca')) return new Response('unavailable', { status: 503 });
      const ids = (url.searchParams.get('addresses') ?? '').split(',');
      return Response.json({ data: (script.orca ?? []).filter((p) => ids.includes((p as { address: string }).address)), meta: {} });
    }
    return new Response('not found', { status: 404 });
  };
}

/** An in-memory PoolSource (discovery + refresh) serving fixed pools per asset. */
export function staticPoolSource(id: string, dexIds: string[], poolsByMint: Map<string, NormalizedPool[]>, opts: { failTimes?: number } = {}): PoolSource & { calls: number } {
  let failures = opts.failTimes ?? 0;
  const src = {
    id,
    label: id,
    family: dexFamily(dexIds[0] ?? id.replace(/^pools:/, '')),
    refreshPerTick: 100,
    calls: 0,
    refreshes: (p: { dexId: string }) => dexIds.includes(p.dexId),
    async discoverEligiblePools(mint: string) {
      src.calls++;
      if (failures > 0) {
        failures--;
        throw new Error(`${id} unavailable`);
      }
      return poolsByMint.get(mint) ?? [];
    },
    async refreshPools(pools: { address: string }[]) {
      const all = [...poolsByMint.values()].flat();
      return pools.map((p) => all.find((x) => x.address === p.address)).filter((x): x is NormalizedPool => x !== undefined);
    },
  };
  return src;
}
