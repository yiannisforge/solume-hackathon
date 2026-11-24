/**
 * Central-fetch architecture: reader requests never call an upstream provider; the central jobs (LiveMarket alarm loop)
 * fetch pool state, Meteora history (once per pool and 5-minute bucket, paced) and token-market data from the ONE
 * selected provider (GMGN or Jupiter), with a global limiter; failures keep the last valid data, marked stale.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse } from '../src/shared/api-types';
import { TIMEFRAMES } from '../src/shared/domain';
import { gmgnUnitsPerSec, loadConfig, tokenMarketProvider } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { createHttpClient, type FetchFn } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import { ProviderLimiter, ProviderPausedError } from '../src/worker/lib/provider-limiter';
import { LIVE_TIMING } from '../src/worker/live/core';
import { TOKEN_SCHEDULES, TokenScheduler, createTokenScheduler, slot, type LiveToken } from '../src/worker/live/token-scheduler';
import { CANDLE_MS, GMGN_MARKET_ID, GMGN_WEIGHT, createGmgnMarketProvider, normalizeGmgnInfo, usdField, windowsFromCandles, type GmgnCandle } from '../src/worker/providers/market/gmgn-tokens';
import { JUPITER_MARKET_ID } from '../src/worker/providers/market/jupiter-tokens';
import type { TokenMarketStats } from '../src/worker/providers/market/types';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { loadTokenSnapshots, persistTokenSnapshots } from '../src/worker/services/token-markets';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { USDC, WSOL, addr, dexApis, historyBuckets, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testApp, testContext, type DexApiScript } from './helpers';

beforeEach(resetDb);

const NVDAX = addr('cf-NVDAx');
const TTWO = addr('cf-TTWO');
const IDLE = addr('cf-IDLE');
const M_NV_USDC = addr('cf-m-nv-usdc');
const M_NV_SOL = addr('cf-m-nv-sol');
const M_TT_USDC = addr('cf-m-tt-usdc');
const M_IDLE = addr('cf-m-idle');
const GMGN_KEY = 'gmgn-test-key-never-logged';

/** A fixed clock 170 s into a 5-minute bucket (past the candle delay and every token's staggered candle slot). */
const T0 = Math.floor(Date.now() / CANDLE_MS) * CANDLE_MS + 170_000;
const BOUNDARY = T0 - 170_000;

// ---- Scripted GMGN OpenAPI (shapes from the real responses, 2026-11-03) ---------------------------------------------

interface GmgnToken {
  price: number;
  /** Price at the start of each rolling window. */
  start?: Partial<Record<'5m' | '1h' | '6h' | '24h', number>>;
  volume: Record<'5m' | '1h' | '6h' | '24h', number>;
  /** Candles by buckets before the boundary (0 = in progress): [volume USD, open, close]. */
  candles?: Record<number, [number, number, number]>;
}

interface GmgnScript {
  tokens: Record<string, GmgnToken>;
  /** HTTP status for every request (e.g. 429, 500); 0 = normal. */
  status?: number;
  resetAt?: number;
  /** Reply "token not found" for these mints. */
  unknown?: string[];
}

function gmgnApi(script: GmgnScript, calls: { url: string; headers: Record<string, string> }[]): FetchFn {
  return async (url, init) => {
    calls.push({ url, headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)) });
    if (script.status) return new Response(JSON.stringify({ code: script.status, error: 'RATE_LIMIT_EXCEEDED' }), { status: script.status, headers: script.resetAt ? { 'x-ratelimit-reset': String(script.resetAt) } : {} });
    const u = new URL(url);
    const mint = u.searchParams.get('address')!;
    const t = script.tokens[mint];
    if (!t || script.unknown?.includes(mint)) return Response.json({ code: 40004, error: 'TOKEN_NOT_FOUND', message: 'token not found' });
    if (u.pathname === '/v1/token/info') {
      const p = (k: '5m' | '1h' | '6h' | '24h') => String(t.start?.[k] ?? t.price);
      return Response.json({
        code: 0,
        data: {
          address: mint,
          symbol: 'X',
          logo: 'https://gmgn.ai/external-res/x.webp',
          liquidity: '1993715.5',
          price: { price: String(t.price), price_1m: String(t.price), price_5m: p('5m'), price_1h: p('1h'), price_6h: p('6h'), price_24h: p('24h'), volume_5m: String(t.volume['5m']), volume_1h: String(t.volume['1h']), volume_6h: String(t.volume['6h']), volume_24h: String(t.volume['24h']), hot_level: 0 },
        },
      });
    }
    if (u.pathname === '/v1/market/token_kline') {
      const to = Number(u.searchParams.get('to'));
      const list = Object.entries(t.candles ?? {}).map(([back, [usd, open, close]]) => {
        const mid = (open + close) / 2;
        return { time: to - Number(back) * CANDLE_MS, open: String(open), close: String(close), high: String(Math.max(open, close)), low: String(Math.min(open, close)), volume: String(usd), amount: String(usd / mid), source: '' };
      });
      return Response.json({ code: 0, data: { list: list.sort((a, b) => a.time - b.time) } });
    }
    return new Response('not found', { status: 404 });
  };
}

/** Scripted Jupiter Tokens API v2 search (the real shape). */
function jupiterApi(stats: Record<string, { price: number; v: Record<'5m' | '1h' | '6h' | '24h', number> }>, calls: string[]): FetchFn {
  return async (url) => {
    calls.push(url);
    const q = new URL(url).searchParams.get('query') ?? '';
    const w = (v: number) => ({ buyVolume: v / 2, sellVolume: v / 2, priceChange: 0.5 });
    return Response.json(
      q
        .split(',')
        .filter((m) => stats[m])
        .map((m) => ({ id: m, usdPrice: stats[m]!.price, liquidity: 1_000, updatedAt: new Date(T0 - 1_000).toISOString(), stats5m: w(stats[m]!.v['5m']), stats1h: w(stats[m]!.v['1h']), stats6h: w(stats[m]!.v['6h']), stats24h: w(stats[m]!.v['24h']) })),
    );
  };
}

/** Every host the code under test reaches, recorded. */
function world(opts: { gmgn?: GmgnScript; dex?: Partial<DexApiScript> } = {}) {
  const dexCalls: string[] = [];
  const gmgnCalls: { url: string; headers: Record<string, string> }[] = [];
  const jupCalls: string[] = [];
  const gmgn: GmgnScript = opts.gmgn ?? {
    tokens: {
      [NVDAX]: { price: 205.6, start: { '5m': 205.4, '1h': 205.68, '6h': 203.93, '24h': 208.05 }, volume: { '5m': 1_658, '1h': 45_959, '6h': 337_006, '24h': 2_831_760 }, candles: { 0: [406, 205.33, 205.6], 1: [1_404, 205.41, 205.33], 2: [13_925, 205.65, 205.41], 3: [258, 205.56, 205.65], 4: [5_090, 205.69, 205.56], 5: [1_682, 205.76, 205.69], 6: [1_785, 205.75, 205.76], 7: [882, 205.7, 205.75] } },
      [TTWO]: { price: 193.2, start: { '5m': 193.2, '1h': 192.1, '6h': 190, '24h': 188 }, volume: { '5m': 0, '1h': 2_000, '6h': 9_000, '24h': 40_000 }, candles: { 4: [1_200, 192.5, 193.0], 9: [800, 192.1, 192.5] } },
      [IDLE]: { price: 1.05, start: { '1h': 1.05 }, volume: { '5m': 0, '1h': 0, '6h': 0, '24h': 120 } },
    },
  };
  const dex: DexApiScript = {
    dlmm: {
      [NVDAX]: [
        meteoraPoolJson({ address: M_NV_USDC, x: NVDAX, xSymbol: 'NVDAx', y: USDC, ySymbol: 'USDC', volume: { '1h': 12_000, '24h': 300_000 }, tvl: 500_000 }),
        meteoraPoolJson({ address: M_NV_SOL, x: NVDAX, xSymbol: 'NVDAx', y: WSOL, ySymbol: 'SOL', volume: { '1h': 2_000, '24h': 40_000 }, tvl: 60_000 }),
      ],
      [TTWO]: [meteoraPoolJson({ address: M_TT_USDC, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 4_000, '24h': 100_000 }, tvl: 20_000 })],
      [IDLE]: [meteoraPoolJson({ address: M_IDLE, x: IDLE, xSymbol: 'IDLE', y: USDC, ySymbol: 'USDC', volume: { '1h': 0, '24h': 0 }, tvl: 5_000 })],
    },
    history: {
      [M_NV_USDC]: historyBuckets(T0, { volume: 1_000, fees: 1 }),
      [M_NV_SOL]: historyBuckets(T0, { volume: 100, fees: 0.2 }),
      [M_TT_USDC]: historyBuckets(T0, { volume: 300, fees: 0.3 }),
    },
    ...opts.dex,
  };
  const dexFetch = dexApis(dex, dexCalls);
  const gmgnFetch = gmgnApi(gmgn, gmgnCalls);
  const jupFetch = jupiterApi({ [NVDAX]: { price: 204, v: { '5m': 5_000, '1h': 100_000, '6h': 600_000, '24h': 3_500_000 } }, [TTWO]: { price: 193, v: { '5m': 0, '1h': 2_100, '6h': 9_100, '24h': 41_000 } } }, jupCalls);
  const fetchFn: FetchFn = (url, init) => (url.startsWith('https://openapi.gmgn.ai') ? gmgnFetch(url, init) : /jup\.ag/.test(url) ? jupFetch(url, init) : dexFetch(url, init));
  const historyCalls = () => dexCalls.filter((u) => u.includes('/volume/history'));
  const listCalls = () => dexCalls.filter((u) => u.includes('/pools?'));
  return { fetchFn, dexCalls, gmgnCalls, jupCalls, gmgn, dex, historyCalls, listCalls, total: () => dexCalls.length + gmgnCalls.length + jupCalls.length };
}

async function seedAssets() {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NVDAX, 'NVDAx'), rwaAsset(TTWO, 'TTWO'), rwaAsset(IDLE, 'IDLE')])] });
  await syncRwaSources(ctx);
  const P = (address: string, mint: string, sym: string, quote: string, v24: number) => pool(address, { mint, symbol: sym }, { mint: quote, symbol: quote === USDC ? 'USDC' : 'SOL' }, 'meteora', market({ '24h': v24 }, { liquidityUsd: 5_000 }));
  await ingestPools(ctx, [P(M_NV_USDC, NVDAX, 'NVDAx', USDC, 300_000), P(M_NV_SOL, NVDAX, 'NVDAx', WSOL, 40_000), P(M_TT_USDC, TTWO, 'TTWO', USDC, 100_000), P(M_IDLE, IDLE, 'IDLE', USDC, 0)], { via: 'reconciliation', backfill: () => true });
  await recomputeSummaries(ctx, [NVDAX, TTWO, IDLE]);
  return ctx;
}

/** The live service with the REAL provider adapter for `provider`, behind the scripted world. */
function centralCore(w: ReturnType<typeof world>, provider: 'gmgn' | 'jupiter', now: () => number, gmgnKey: string | null = GMGN_KEY) {
  const http = createHttpClient(silentLogger, w.fetchFn, async () => undefined);
  const core = liveCore({ fetchFn: w.fetchFn, now, provider });
  // The production builder: only the selected provider exists (a generous limiter here; the real one is tested below).
  core.scheduler = createTokenScheduler({ tokenMarketProvider: provider, gmgnApiKey: gmgnKey, jupiterApiKey: 'jup-test-key' }, { http, store: core.tokens, log: silentLogger, now });
  (core.scheduler as unknown as { deps: { limiter: ProviderLimiter } }).deps.limiter = new ProviderLimiter({ provider, ratePerSec: 1_000, burst: 1_000, now });
  return core;
}

const VARS = { gmgn: { TOKEN_MARKET_PROVIDER: 'gmgn', LIVE_DEX_SCOPE: 'meteora', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' }, jupiter: { TOKEN_MARKET_PROVIDER: 'jupiter', LIVE_DEX_SCOPE: 'meteora', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' } } as const;

/** Every reader request the scanner makes: every timeframe, list (with sorts and filters), asset detail and pools. */
async function readEverything(api: ReturnType<typeof testApp>) {
  for (const tf of TIMEFRAMES) {
    for (const sort of ['volume', 'change', 'price', 'liquidity', 'pool_volume:usdc', 'lp:usdc']) await api<AssetListResponse>(`/api/assets?timeframe=${tf}&sort=${sort}`);
    await api<AssetListResponse>(`/api/assets?timeframe=${tf}&quote=USDC&minFees=1&all=1`);
    await api(`/api/assets/${NVDAX}?timeframe=${tf}`);
    for (const m of [NVDAX, TTWO, IDLE]) await api<AssetPoolsResponse>(`/api/assets/${m}/pools?timeframe=${tf}`);
  }
}

// ---- 1. Reader requests never reach a provider ------------------------------------------------------------------------

describe('reader requests never call an upstream provider', () => {
  for (const provider of ['gmgn', 'jupiter'] as const) {
    it(`${provider}: every API read (all timeframes, sorts, filters, pools) makes zero GMGN, Jupiter, Meteora listing or Meteora history calls`, async () => {
      await seedAssets();
      const w = world();
      const core = centralCore(w, provider, () => T0);
      await core.runCentralJobs(['meteora']); // the central jobs, once
      core.autoRefresh = false;
      const before = { dex: w.dexCalls.length, gmgn: w.gmgnCalls.length, jup: w.jupCalls.length, history: w.historyCalls().length };
      expect(before.history).toBeGreaterThan(0);
      expect(provider === 'gmgn' ? before.gmgn : before.jup).toBeGreaterThan(0);
      const api = testApp(core, VARS[provider]);
      await readEverything(api);
      expect({ dex: w.dexCalls.length, gmgn: w.gmgnCalls.length, jup: w.jupCalls.length, history: w.historyCalls().length }).toEqual(before);
    });
  }

  it('many readers share one cache: 1, 10 or 100 concurrent readers add no upstream call and see identical figures', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const api = testApp(core, VARS.gmgn);
    const calls = w.total();
    for (const readers of [1, 10, 100]) {
      const lists = await Promise.all(Array.from({ length: readers }, () => api<AssetListResponse>('/api/assets?timeframe=15m')));
      const fig = (l: AssetListResponse) => JSON.stringify(l.items.map((a) => [a.mint, a.priceUsd, a.volume, a.priceChange, a.headlineAt]));
      expect(new Set(lists.map(fig)).size).toBe(1);
      expect(w.total()).toBe(calls);
    }
  });

  it('the central jobs populate the cache: before their first pass a reader gets no figures (and fetches none); after it, every figure with its fetch time and source', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    core.autoRefresh = false;
    const api = testApp(core, VARS.gmgn);
    const cold = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(w.total()).toBe(0);
    expect(cold.items.find((a) => a.mint === NVDAX)).toMatchObject({ headlineStatus: 'refreshing', priceUsd: null, volume: null });
    await core.runCentralJobs(['meteora']);
    const warm = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(warm.items.find((a) => a.mint === NVDAX)).toMatchObject({ headlineStatus: 'live', headlineAt: T0, priceUsd: 205.6, volume: 45_959 });
    expect(core.tokens.get(NVDAX)!.source).toBe(GMGN_MARKET_ID);
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    expect(pools.pools.find((p) => p.address === M_NV_USDC)).toMatchObject({ liveAt: T0, stale: false, volumes: { '1h': 12_000 } });
  });
});

// ---- 2. Meteora history: central, once per pool and bucket, paced, shared ---------------------------------------------

describe('Meteora history is fetched centrally: once per pool and 5-minute bucket, paced, one response for every bucket timeframe', () => {
  it('one call per traded pool per bucket serves 5M / 15M / 30M / 6H; later passes in the bucket ask nothing; the next bucket asks once again', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const gate = { n: 0, async acquire() { this.n++; }, get granted() { return this.n; } };
    const core = centralCore(w, 'gmgn', () => t);
    (core as unknown as { deps: { historyGate: typeof gate } }).deps.historyGate = gate;
    await core.runCentralJobs(['meteora']);
    // Three pools traded in the last 24 h; the idle one is 0 from its listing and costs no call.
    expect(w.historyCalls().map((u) => new URL(u).pathname.split('/')[2]).sort()).toEqual([M_NV_USDC, M_NV_SOL, M_TT_USDC].sort());
    // Every Meteora call — the 3 history calls and the listing calls — passes the one shared pacing gate.
    expect(gate.n).toBe(3 + w.listCalls().length);
    const pool = core.pools.get(M_NV_USDC)!;
    expect(pool.volume).toMatchObject({ '5m': 1_000, '15m': 3_000, '30m': 6_000, '1h': 12_000, '24h': 300_000 });
    expect(pool.windows).toMatchObject({ '5m': { buckets: 1, partial: false, end: BOUNDARY / 1000 }, '15m': { buckets: 3, partial: false }, '30m': { buckets: 6, partial: false } });
    expect(core.pools.get(M_IDLE)!.volume).toMatchObject({ '5m': 0, '15m': 0, '30m': 0, '6h': 0 });
    // The rest of the bucket: pool state every 30 s, no history call.
    for (let i = 0; i < 4; i++) {
      t += 30_000;
      await core.tick();
    }
    expect(w.listCalls().length).toBeGreaterThan(2);
    expect(w.historyCalls()).toHaveLength(3);
    // The next bucket (history fixture follows the clock): one call per pool again.
    w.dex.history = { [M_NV_USDC]: historyBuckets(t + 60_000, { volume: 2_000, fees: 2 }), [M_NV_SOL]: historyBuckets(t + 60_000, { volume: 100, fees: 0.2 }), [M_TT_USDC]: historyBuckets(t + 60_000, { volume: 300, fees: 0.3 }) };
    t = BOUNDARY + CANDLE_MS + 60_000;
    await core.tick();
    expect(w.historyCalls()).toHaveLength(6);
    expect(core.pools.get(M_NV_USDC)!.volume['5m']).toBe(2_000);
  });

  it('the production pass is paced (≤ 6.7 calls/s across history and listings, backing off to ≤ 0.83/s, starting 20 s into the bucket) and retries a lagging pool a bounded number of times', () => {
    expect(LIVE_TIMING.historySpacingMs).toBe(150);
    expect(LIVE_TIMING.historyMaxSpacingMs).toBe(1_200);
    expect(LIVE_TIMING.historyDelayMs).toBe(20_000);
    expect(LIVE_TIMING.historyAttempts).toBe(3);
    expect(LIVE_TIMING.universeRefreshAfterMs).toBe(30_000);
  });

  it('while a bucket is being fetched, the previous bucket stays on screen (with its interval) and is never ranked against the new one', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    const rankedAt = core.lpUniverse('5m', t).stateByVenue.meteora!.rankedAt;
    expect(core.lpUniverse('5m', t).stateByVenue.meteora!.status).toBe('ranked');
    // The next bucket opens; its history is not served yet (Meteora lags): pool state refreshes, history waits.
    w.dex.history = {};
    t = BOUNDARY + CANDLE_MS + 5_000;
    await core.tick();
    const p = core.snapshot({ tf: '5m', tokens: [], assets: [{ mint: NVDAX, pools: [{ address: M_NV_USDC, dexId: 'meteora', baseMint: NVDAX, quoteMint: USDC, poolCreatedAt: null }] }], mode: 'visible' }).pools[M_NV_USDC]!;
    expect(p.volume['5m']).toBe(1_000); // the previous bucket's figure, not blanked…
    expect(p.windows!['5m']!.end).toBe(BOUNDARY / 1000); // …with the interval it measures
    // The pool refresh re-ranked the PREVIOUS bucket (with this refresh's TVL) — never a half-fetched new one: the score
    // still describes the row's interval and reads refreshing until the new bucket is in.
    const u = core.lpUniverse('5m', t);
    expect(u.stateByVenue.meteora!.rankedAt).toBeGreaterThan(rankedAt!);
    expect(u.stateByVenue.meteora!.status).toBe('refreshing');
    expect(u.scores.get(M_NV_USDC)!.window!.end).toBe(BOUNDARY / 1000);
    expect(u.scores.get(M_NV_USDC)!.volumeUsd).toBe(1_000);
  });

  it('rows and the score beside them switch bucket together: mid-pass every row keeps the previous bucket and the score reads refreshing for that same bucket; at completion both move', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    const ref = { address: M_NV_USDC, dexId: 'meteora', baseMint: NVDAX, quoteMint: USDC, poolCreatedAt: null };
    const row = () => core.snapshot({ tf: '5m', tokens: [], assets: [{ mint: NVDAX, pools: [ref] }], mode: 'visible' }).pools[M_NV_USDC]!;
    const scoreOf = () => core.lpUniverse('5m', t);
    const before = row();
    expect(before.volume['5m']).toBe(1_000);
    expect(scoreOf().stateByVenue.meteora!.status).toBe('ranked');
    expect(scoreOf().scores.get(M_NV_USDC)!.window!.end).toBe(before.windows!['5m']!.end);

    // The next bucket: M_NV_USDC's new bucket ($2,000) is served at once, M_NV_SOL's is not yet (Meteora lags), so the
    // pass waits for its retry. Before this change the USDC row switched to $2,000 here while the score still described
    // the previous bucket (the MRNA case: a new bucket's $0 beside the old bucket's 91).
    t = BOUNDARY + CANDLE_MS + 30_000;
    w.dex.history = { [M_NV_USDC]: historyBuckets(t, { volume: 2_000, fees: 2 }), [M_TT_USDC]: historyBuckets(t, { volume: 300, fees: 0.3 }) };
    await core.tick();
    const mid = row();
    expect(mid.volume['5m']).toBe(1_000); // still the previous bucket, although its new bucket has been fetched
    expect(mid.windows!['5m']!.end).toBe(BOUNDARY / 1000);
    expect(scoreOf().stateByVenue.meteora!.status).toBe('refreshing'); // honest: the current bucket is not ranked yet
    expect(scoreOf().scores.get(M_NV_USDC)!.window!.end).toBe(mid.windows!['5m']!.end); // same interval as the row

    // The lagging pool is served; its retry completes the pass: every row and the ranking move to the new bucket at once.
    w.dex.history = { ...w.dex.history, [M_NV_SOL]: historyBuckets(t, { volume: 100, fees: 0.2 }) };
    t += 31_000;
    await core.tick();
    const after = row();
    expect(after.volume['5m']).toBe(2_000);
    expect(after.windows!['5m']!.end).toBe((BOUNDARY + CANDLE_MS) / 1000);
    expect(scoreOf().stateByVenue.meteora!.status).toBe('ranked');
    expect(scoreOf().scores.get(M_NV_USDC)!.window!.end).toBe(after.windows!['5m']!.end);
    expect(scoreOf().scores.get(M_NV_USDC)!.volumeUsd).toBe(2_000);
  });
});

// ---- 3. GMGN adapter ---------------------------------------------------------------------------------------------------

describe('GMGN OpenAPI adapter', () => {
  it('token info → the normalised model: price, 5M / 1H / 6H / 24H USD volume and change from the window start prices; the key travels only in the X-APIKEY header', async () => {
    const w = world();
    const http = createHttpClient(silentLogger, w.fetchFn, async () => undefined);
    const p = createGmgnMarketProvider({ http, apiKey: GMGN_KEY, acquire: async () => undefined, now: () => T0, clientId: () => 'cid' });
    const [s] = await p.getTokenStats([NVDAX]);
    expect(s).toMatchObject({ mint: NVDAX, priceUsd: 205.6, source: GMGN_MARKET_ID, volume: { '5m': 1_658, '1h': 45_959, '6h': 337_006, '24h': 2_831_760, '15m': null, '30m': null } });
    expect(s!.priceChange['1h']).toBeCloseTo((205.6 / 205.68 - 1) * 100, 10);
    expect(s!.priceChange['24h']).toBeCloseTo((205.6 / 208.05 - 1) * 100, 10);
    const call = w.gmgnCalls[0]!;
    expect(call.url).toMatch(/^https:\/\/openapi\.gmgn\.ai\/v1\/token\/info\?chain=sol&address=/);
    expect(call.url).not.toContain(GMGN_KEY);
    expect(call.url).toContain('client_id=cid');
    expect(call.headers['X-APIKEY']).toBe(GMGN_KEY);
  });

  const candle = (time: number, usd: number, open: number, close: number): GmgnCandle => ({ time, open: String(open), close: String(close), high: String(Math.max(open, close)), low: String(Math.min(open, close)), volume: String(usd), amount: String(usd / ((open + close) / 2)) });

  it('15M volume = Σ the last 3 complete 5-minute candles, 30M = Σ the last 6; the in-progress candle and older ones are excluded', () => {
    const B = BOUNDARY;
    const list = [7, 6, 5, 4, 3, 2, 1].map((back) => candle(B - back * CANDLE_MS, 2 ** back, 100, 100)).concat([candle(B, 99_999, 100, 100)]);
    const wnd = windowsFromCandles(list, B)!;
    expect(wnd.volume['15m']).toBe(2 + 4 + 8);
    expect(wnd.volume['30m']).toBe(2 + 4 + 8 + 16 + 32 + 64);
    expect(wnd.windows['15m']).toEqual({ start: (B - 15 * 60_000) / 1000, end: B / 1000, buckets: 3, partial: false });
    expect(wnd.windows['30m']).toEqual({ start: (B - 30 * 60_000) / 1000, end: B / 1000, buckets: 6, partial: false });
    // A candle GMGN does not list had no trade: it counts 0 (never interpolated).
    const sparse = windowsFromCandles([candle(B - 2 * CANDLE_MS, 500, 10, 11)], B)!;
    expect(sparse.volume).toEqual({ '15m': 500, '30m': 500 });
  });

  it('15M / 30M price change: close of the last complete candle ÷ open of the candle at the window start − 1 (else the previous close)', () => {
    const B = BOUNDARY;
    const list = [candle(B - 7 * CANDLE_MS, 1, 90, 95), candle(B - 6 * CANDLE_MS, 1, 95, 100), candle(B - 3 * CANDLE_MS, 1, 104, 106), candle(B - 2 * CANDLE_MS, 1, 106, 108), candle(B - CANDLE_MS, 1, 108, 110), candle(B, 1, 110, 200)];
    const wnd = windowsFromCandles(list, B)!;
    expect(wnd.priceChange['15m']).toBeCloseTo((110 / 104 - 1) * 100, 10); // opens at B − 15 min
    expect(wnd.priceChange['30m']).toBeCloseTo((110 / 95 - 1) * 100, 10); // the candle at B − 30 min opened at 95
    // No trade at the window start: the price then was the last close before it.
    const gap = windowsFromCandles([candle(B - 9 * CANDLE_MS, 1, 50, 52), candle(B - 2 * CANDLE_MS, 1, 52, 55)], B)!;
    expect(gap.priceChange['15m']).toBeCloseTo((55 / 52 - 1) * 100, 10);
    expect(gap.priceChange['30m']).toBeCloseTo((55 / 52 - 1) * 100, 10);
  });

  it('candle USD volume is checked against the candle prices: the real response (volume = USD), a swapped one, an inconsistent one (rejected)', () => {
    // Real NVDAx candles (2026-11-03): volume 7265.03 USD, amount 35.30 tokens at ~$205.8.
    const real: GmgnCandle[] = [{ time: 1_793_700_000_000, open: '205.68120644', close: '205.83802723', high: '206.18353855', low: '205.62443586', volume: '7265.029158781', amount: '35.29596427' }];
    expect(usdField(real)).toBe('volume');
    expect(usdField(real.map((c) => ({ ...c, volume: c.amount, amount: c.volume })))).toBe('amount');
    expect(() => usdField(real.map((c) => ({ ...c, volume: '10', amount: '10' })))).toThrow(/does not match its prices/);
  });

  it('no trade in the last hour: 15M / 30M volume is 0 without a candle call; the change is 0 only when GMGN’s 1H start price equals the price', () => {
    const base = { address: IDLE, liquidity: '1', price: { price: '1.05', price_5m: '1.05', price_1h: '1.05', price_6h: '1.05', price_24h: '1.02', volume_5m: '0', volume_1h: '0', volume_6h: '0', volume_24h: '120' } };
    const s = normalizeGmgnInfo(base, T0)!;
    expect(s.volume).toMatchObject({ '15m': 0, '30m': 0 });
    expect(s.priceChange).toMatchObject({ '15m': 0, '30m': 0 });
    const moved = normalizeGmgnInfo({ ...base, price: { ...base.price, price_1h: '1.04' } }, T0)!;
    expect(moved.priceChange).toMatchObject({ '15m': null, '30m': null });
  });

  it('a token GMGN does not know is "no data" (not an error); a 429 surfaces at once — no in-request retry — with its reset time', async () => {
    const w = world();
    w.gmgn.unknown = [TTWO];
    const http = createHttpClient(silentLogger, w.fetchFn, async () => undefined);
    const p = createGmgnMarketProvider({ http, apiKey: GMGN_KEY, acquire: async () => undefined, now: () => T0 });
    expect(await p.getTokenStats([TTWO])).toEqual([]);
    w.gmgn.status = 429;
    w.gmgn.resetAt = Math.floor(Date.now() / 1000) + 120;
    const n = w.gmgnCalls.length;
    await expect(p.getTokenStats([NVDAX])).rejects.toMatchObject({ name: 'RateLimitedError' });
    expect(w.gmgnCalls.length).toBe(n + 1);
    const err = await p.getTokenStats([NVDAX]).catch((e: { retryAfterMs: number }) => e);
    expect((err as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(100_000);
  });
});

// ---- 4. One provider, selected by one value; no fallback, no blending ----------------------------------------------------

describe('TOKEN_MARKET_PROVIDER selects the only provider that runs', () => {
  it('parses one value: unset = jupiter; gmgn | jupiter (any case); anything else is a configuration error', () => {
    expect(tokenMarketProvider(undefined)).toBe('jupiter');
    expect(tokenMarketProvider(' JUPITER ')).toBe('jupiter');
    expect(tokenMarketProvider('gmgn')).toBe('gmgn');
    expect(() => tokenMarketProvider('dexscreener')).toThrow(/TOKEN_MARKET_PROVIDER/);
    // Solume's own GMGN cap: optional, clamped below GMGN's 5 units/s.
    expect(gmgnUnitsPerSec(undefined)).toBeNull();
    expect(gmgnUnitsPerSec('2.5')).toBe(2.5);
    expect(gmgnUnitsPerSec('9')).toBe(4.5);
    expect(gmgnUnitsPerSec('0.1')).toBe(0.5);
    expect(gmgnUnitsPerSec('abc')).toBeNull();
    expect(loadConfig({ ...env, TOKEN_MARKET_PROVIDER: 'gmgn', GMGN_API_KEY: ' k ' } as unknown as Env)).toMatchObject({ tokenMarketProvider: 'gmgn', gmgnApiKey: 'k' });
  });

  for (const [selected, other] of [['gmgn', 'jupiter'], ['jupiter', 'gmgn']] as const) {
    it(`${selected} selected: only ${selected} is called by the central schedule; ${other} makes zero requests`, async () => {
      await seedAssets();
      const w = world();
      const core = centralCore(w, selected, () => T0);
      await core.runCentralJobs(['meteora']);
      expect(selected === 'gmgn' ? w.gmgnCalls.length : w.jupCalls.length).toBeGreaterThan(0);
      expect(other === 'gmgn' ? w.gmgnCalls.length : w.jupCalls.length).toBe(0);
      for (const t of core.tokens.values()) expect(t.source).toBe(selected === 'gmgn' ? GMGN_MARKET_ID : JUPITER_MARKET_ID);
      expect(core.scheduler.diagnostics().provider).toBe(selected);
    });
  }

  it('GMGN selected without a key: nothing is fetched, token figures are unavailable — Jupiter is never used instead', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0, null);
    await core.runCentralJobs(['meteora']);
    expect(w.gmgnCalls).toHaveLength(0);
    expect(w.jupCalls).toHaveLength(0);
    expect(core.scheduler.diagnostics()).toMatchObject({ configured: false, provider: 'gmgn' });
    core.autoRefresh = false;
    const list = await testApp(core, VARS.gmgn)<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.items.every((a) => a.priceUsd === null && a.volume === null)).toBe(true);
  });

  it('GMGN failing: the last GMGN snapshot is served stale — never a Jupiter figure, never blended', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    w.gmgn.status = 500;
    t += 10 * 60_000;
    await core.runCentralJobs(['meteora']);
    expect(w.jupCalls).toHaveLength(0);
    core.autoRefresh = false;
    const a = (await testApp(core, VARS.gmgn)<AssetListResponse>('/api/assets?timeframe=1h')).items.find((x) => x.mint === NVDAX)!;
    expect(a).toMatchObject({ headlineStatus: 'stale', headlineAt: T0, priceUsd: 205.6, volume: 45_959 });
  });

  it('a snapshot or stored row from the other provider is never served or used to sort', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    core.autoRefresh = false;
    // A Jupiter snapshot left in memory and a Jupiter row in D1 (e.g. from before the switch).
    const jup: TokenMarketStats = { mint: TTWO, capturedAt: T0, providerUpdatedAt: null, priceUsd: 1, liquidityUsd: 1, volume: { '5m': 9e9, '15m': null, '30m': null, '1h': 9e9, '6h': 9e9, '24h': 9e9 }, priceChange: { '5m': 1, '15m': null, '30m': null, '1h': 1, '6h': 1, '24h': 1 }, source: JUPITER_MARKET_ID };
    core.tokens.set(TTWO, { at: T0, stats: jup, source: JUPITER_MARKET_ID, freshUntil: T0 + 60_000 } satisfies LiveToken);
    await persistTokenSnapshots(env.DB, [{ mint: NVDAX, stats: { ...jup, mint: NVDAX }, at: T0, nextAt: T0 }], JUPITER_MARKET_ID);
    expect(await loadTokenSnapshots(env.DB, GMGN_MARKET_ID)).toEqual([]);
    const list = await testApp(core, VARS.gmgn)<AssetListResponse>('/api/assets?timeframe=1h&sort=volume&direction=desc&all=1');
    for (const m of [NVDAX, TTWO]) expect(list.items.find((a) => a.mint === m)).toMatchObject({ priceUsd: null, volume: null });
  });
});

// ---- 5. GMGN figures through the API -----------------------------------------------------------------------------------

describe('GMGN token figures through the API', () => {
  it('5M / 1H / 6H / 24H from GMGN’s rolling windows; 15M / 30M from its complete 5-minute candles (with their interval); sorting uses them', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const api = testApp(core, VARS.gmgn);
    const nv = async (tf: string) => (await api<AssetListResponse>(`/api/assets?timeframe=${tf}`)).items.find((a) => a.mint === NVDAX)!;
    expect(await nv('5m')).toMatchObject({ volume: 1_658, headlineWindow: null });
    expect(await nv('1h')).toMatchObject({ volume: 45_959 });
    expect(await nv('6h')).toMatchObject({ volume: 337_006 });
    expect(await nv('24h')).toMatchObject({ volume: 2_831_760 });
    const m15 = await nv('15m');
    expect(m15.volume).toBe(1_404 + 13_925 + 258);
    expect(m15.priceChange).toBeCloseTo((205.33 / 205.56 - 1) * 100, 10);
    expect(m15.headlineWindow).toEqual({ start: (BOUNDARY - 15 * 60_000) / 1000, end: BOUNDARY / 1000, buckets: 3, partial: false });
    const m30 = await nv('30m');
    expect(m30.volume).toBe(1_404 + 13_925 + 258 + 5_090 + 1_682 + 1_785);
    expect(m30.priceChange).toBeCloseTo((205.33 / 205.75 - 1) * 100, 10);
    // TTWO traded only 20 and 45 minutes ago: 15M = 0, 30M = its one candle in the window.
    const tt = (await api<AssetListResponse>('/api/assets?timeframe=30m')).items.find((a) => a.mint === TTWO)!;
    expect(tt.volume).toBe(1_200);
    // IDLE: no trade in the last hour — 0 without any candle call.
    expect(w.gmgnCalls.filter((c) => c.url.includes('token_kline') && c.url.includes(IDLE))).toHaveLength(0);
    expect((await api<AssetListResponse>('/api/assets?timeframe=15m')).items.find((a) => a.mint === IDLE)).toMatchObject({ volume: 0, priceChange: 0 });
    // A token sort at 15M ranks by GMGN's 15M volume (available: no substitution).
    const order = (await api<AssetListResponse>('/api/assets?timeframe=15m&sort=volume&direction=desc')).items.map((a) => a.mint);
    expect(order[0]).toBe(NVDAX);
    expect(order.indexOf(TTWO)).toBeGreaterThan(order.indexOf(NVDAX));
    // The total is GMGN's, over the live snapshots.
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h')).totalVolume).toBe(45_959 + 2_000 + 0);
  });

  it('candles: one kline call per traded token per 5-minute bucket serves both 15M and 30M', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    const klines = () => w.gmgnCalls.filter((c) => c.url.includes('token_kline'));
    expect(klines().map((c) => new URL(c.url).searchParams.get('address')).sort()).toEqual([NVDAX, TTWO].sort());
    // Later in the same bucket: info refreshes as scheduled, no new kline.
    t += 3 * 60_000;
    await core.scheduler.runSlice(t + 10_000);
    expect(klines()).toHaveLength(2);
    // The next bucket, past the candle delay: once more per traded token.
    t = BOUNDARY + CANDLE_MS + TOKEN_SCHEDULES.gmgn.candleDelayMs! + TOKEN_SCHEDULES.gmgn.candleSpreadMs + 1_000;
    await core.scheduler.runSlice(t + 10_000);
    expect(klines()).toHaveLength(4);
  });

  it('Jupiter selected: 5M / 1H / 6H / 24H as before; 15M / 30M stay unavailable (—), never fabricated', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'jupiter', () => T0);
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const api = testApp(core, VARS.jupiter);
    const nv = async (tf: string) => (await api<AssetListResponse>(`/api/assets?timeframe=${tf}`)).items.find((a) => a.mint === NVDAX)!;
    expect(await nv('5m')).toMatchObject({ volume: 5_000, priceUsd: 204 });
    expect(await nv('24h')).toMatchObject({ volume: 3_500_000 });
    for (const tf of ['15m', '30m']) {
      expect(await nv(tf)).toMatchObject({ volume: null, priceChange: null, priceUsd: 204 });
      expect((await api<AssetListResponse>(`/api/assets?timeframe=${tf}`)).totalVolume).toBeNull();
    }
  });
});

// ---- 6. Rate limits ------------------------------------------------------------------------------------------------------

describe('production configuration: Jupiter active, GMGN dormant', () => {
  it('wrangler.jsonc selects Jupiter; the scheduler built for it is Jupiter and needs no GMGN secret', () => {
    const v = (name: string) => env.TEST_WRANGLER.match(new RegExp(`"${name}":\\s*"([^"]*)"`))?.[1];
    expect(v('TOKEN_MARKET_PROVIDER')).toBe('jupiter');
    expect(env.TEST_WRANGLER).not.toMatch(/"GMGN_API_KEY"/);
    expect(v('DEX_RAYDIUM')).toBe('off');
    expect(v('DEX_ORCA')).toBe('off');
    const http = createHttpClient(silentLogger, async () => new Response('[]'), async () => undefined);
    const s = createTokenScheduler({ tokenMarketProvider: tokenMarketProvider(v('TOKEN_MARKET_PROVIDER')), gmgnApiKey: null, jupiterApiKey: 'k' }, { http, store: new Map(), log: silentLogger, now: () => T0 });
    expect(s.diagnostics()).toMatchObject({ provider: 'jupiter', source: JUPITER_MARKET_ID, configured: true });
  });

  it('Jupiter for the production universe: few full 100-token calls, listed and traded assets ≈ every minute, well below Jupiter’s limit', async () => {
    // Production counts (Nov 2026): 113 listed assets, 103 other tokens traded in the last hour, 218 in 24 h,
    // 360 known but quiet, 3,889 unknown.
    const groups: [string, number][] = [['listed', 113], ['hot', 103], ['warm', 218], ['cold', 360], ['unknown', 3_889]];
    const mints: string[] = [];
    const groupOf = new Map<string, string>();
    for (const [g, n] of groups) {
      for (let i = 0; i < n; i++) {
        const m = addr(`jup-${g}-${i}`);
        mints.push(m);
        groupOf.set(m, g);
      }
    }
    let t = T0;
    const stats = (mint: string): TokenMarketStats | null => {
      const g = groupOf.get(mint)!;
      if (g === 'unknown') return null;
      const traded = g === 'listed' || g === 'hot';
      return { mint, capturedAt: t, providerUpdatedAt: t, priceUsd: 1, liquidityUsd: 1, volume: { '5m': 0, '15m': null, '30m': null, '1h': traded ? 100 : 0, '6h': 0, '24h': g === 'cold' ? 0 : 100 }, priceChange: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, source: JUPITER_MARKET_ID };
    };
    const sched = TOKEN_SCHEDULES.jupiter;
    const limiter = new ProviderLimiter({ provider: 'jupiter', ratePerSec: sched.limit.ratePerSec, burst: sched.limit.burst, now: () => t, sleep: async (ms) => void (t += ms) });
    let calls = 0;
    let tokensAsked = 0;
    const lastInfo = new Map<string, number>();
    const provider = {
      id: JUPITER_MARKET_ID,
      label: 'sim',
      batchSize: 100,
      async getTokenStats(ms: string[]) {
        await limiter.acquire(1);
        calls++;
        tokensAsked += ms.length;
        ms.forEach((m) => lastInfo.set(m, t));
        return ms.map(stats).filter((s): s is TokenMarketStats => s !== null);
      },
    };
    const s = new TokenScheduler({ provider, providerKey: 'jupiter', schedule: sched, limiter, store: new Map<string, LiveToken>(), log: silentLogger, now: () => t, configured: true });
    s.setUniverse(mints.map((mint) => ({ mint, hasPools: groupOf.get(mint) === 'listed' })));
    s.setListed(mints.filter((m) => groupOf.get(m) === 'listed'));
    const every = (g: string) => sched.every[g as 'hot'];
    s.restore(
      mints.map((mint, i) => {
        const at = t - Math.floor((((i * 7919) % 1000) / 1000) * every(groupOf.get(mint)!));
        lastInfo.set(mint, at);
        return { mint, at, stats: stats(mint) };
      }),
    );
    const start = t;
    const from = start + 40 * 60_000;
    let callsAt = 0;
    const maxAge: Record<string, number> = {};
    while (t < start + 100 * 60_000) {
      if (t >= from && callsAt === 0) callsAt = calls;
      await s.runSlice(t + 5 * 60_000);
      t += 5_000;
      if (t < from) continue;
      for (const m of mints) {
        const g = groupOf.get(m)!;
        maxAge[g] = Math.max(maxAge[g] ?? 0, t - (lastInfo.get(m) ?? 0));
      }
    }
    const perMin = (calls - callsAt) / ((t - from) / 60_000);
    // ≈ 4 calls/min of full batches (a free Jupiter key allows 60/min; Solume's own cap is 30/min).
    expect(perMin).toBeLessThanOrEqual(6);
    expect(tokensAsked / calls).toBeGreaterThanOrEqual(90);
    // Listed and traded assets ≈ every minute (55 s cadence + up to 15 s batching); the rest on their tiers.
    expect(maxAge['listed']).toBeLessThanOrEqual(75_000);
    expect(maxAge['hot']).toBeLessThanOrEqual(75_000);
    expect(maxAge['warm']).toBeLessThanOrEqual(5 * 60_000 + 30_000);
    expect(maxAge['cold']).toBeLessThanOrEqual(30 * 60_000 + 60_000);
    expect(maxAge['unknown']).toBeLessThanOrEqual(30 * 60_000 + 60_000);
  }, 240_000);
});

describe('rate limiting: one global limiter per provider, well below its limit', () => {
  it('the limiter spaces requests at its rate, pauses everything on a 429 until the reset (≥ 30 s, doubling), backs off on repeated failures', async () => {
    let t = 0;
    const lim = new ProviderLimiter({ provider: 'gmgn', ratePerSec: 4, burst: 4, now: () => t, sleep: async (ms) => void (t += ms) });
    for (let i = 0; i < 40; i++) await lim.acquire(1);
    expect(t).toBeGreaterThanOrEqual(9_000); // 40 units at 4/s (after the 4-unit burst)
    expect(t).toBeLessThanOrEqual(9_100);
    lim.rateLimited(5_000);
    expect(lim.paused()).toBe(t + 30_000); // at least 30 s
    await expect(lim.acquire(1)).rejects.toBeInstanceOf(ProviderPausedError);
    t += 30_001;
    lim.rateLimited(90_000);
    expect(lim.paused()).toBe(t + 90_000); // the provider's reset when longer
    t += 90_001;
    lim.rateLimited(0);
    expect(lim.paused()).toBe(t + 120_000); // third strike: 30 s × 2²
    t += 120_001;
    lim.succeeded();
    lim.rateLimited(0);
    expect(lim.paused()).toBe(t + 30_000); // a success resets the backoff
    t += 30_001;
    for (let i = 0; i < 2; i++) lim.failed();
    expect(lim.paused()).toBeNull();
    lim.failed(); // third consecutive failure
    expect(lim.paused()).toBe(t + 10_000);
    expect(lim.stats()).toMatchObject({ rateLimited: 4, failures: 3 });
  });

  it('a 429 stops the slice at once (no further request), keeps every snapshot, and resumes after the reset; slices never overlap', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    (core.scheduler as unknown as { deps: { limiter: ProviderLimiter } }).deps.limiter = new ProviderLimiter({ provider: 'gmgn', ratePerSec: 1_000, burst: 1_000, now: () => t });
    await core.runCentralJobs(['meteora']);
    const snap = core.tokens.get(NVDAX)!;
    w.gmgn.status = 429;
    w.gmgn.resetAt = Math.floor(Date.now() / 1000) + 30; // GMGN sends wall-clock unix seconds
    core.scheduler.dueNow();
    const n = w.gmgnCalls.length;
    const [a, b] = await Promise.all([core.scheduler.runSlice(t + 10_000), core.scheduler.runSlice(t + 10_000)]);
    expect([a.stoppedBy, b.stoppedBy].sort()).toEqual(['rate_limited', 'running']);
    expect(w.gmgnCalls.length).toBe(n + 1); // exactly one request, then everything stops
    expect(core.tokens.get(NVDAX)).toEqual(snap); // nothing blanked
    expect((await core.scheduler.runSlice(t + 10_000)).stoppedBy).toBe('paused');
    expect(w.gmgnCalls.length).toBe(n + 1);
    w.gmgn.status = 0;
    t += 61_000;
    await core.scheduler.runSlice(t + 10_000);
    expect(w.gmgnCalls.length).toBeGreaterThan(n + 1);
    expect(core.scheduler.diagnostics().limiter.rateLimited).toBe(1);
  });

  it('the GMGN schedule for the production universe: Option A cadence met, Solume’s cap never exceeded (simulated over an hour through the real limiter, measured route weights)', async () => {
    // Production counts (local copy of D1, 2026-11-03 12:30 UTC): 113 assets with eligible Meteora pools (97 traded in the
    // last hour), 103 other tokens traded in the last hour, 218 in 24 h, 360 known but quiet, 3,889 unknown.
    const groups: [string, number][] = [['listed-hot', 97], ['listed-quiet', 16], ['hot', 103], ['warm', 218], ['cold', 360], ['unknown', 3_889]];
    const mints: string[] = [];
    const groupOf = new Map<string, string>();
    for (const [g, n] of groups) {
      for (let i = 0; i < n; i++) {
        const m = addr(`sim-${g}-${i}`);
        mints.push(m);
        groupOf.set(m, g);
      }
    }
    let t = T0;
    const traded = (g: string) => g === 'listed-hot' || g === 'hot';
    const stats = (mint: string): TokenMarketStats | null => {
      const g = groupOf.get(mint)!;
      if (g === 'unknown') return null;
      return { mint, capturedAt: t, providerUpdatedAt: null, priceUsd: 1, liquidityUsd: 1, volume: { '5m': 0, '15m': null, '30m': null, '1h': traded(g) ? 100 : 0, '6h': 0, '24h': g === 'cold' ? 0 : 100 }, priceChange: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, source: GMGN_MARKET_ID };
    };
    const sched = TOKEN_SCHEDULES.gmgn;
    const limiter = new ProviderLimiter({ provider: 'gmgn', ratePerSec: sched.limit.ratePerSec, burst: sched.limit.burst, now: () => t, sleep: async (ms) => void (t += ms) });
    let units = 0;
    const perSecond = new Map<number, number>();
    const spend = async (w: number) => {
      await limiter.acquire(w); // as the real adapter does before every request
      units += w;
      const sec = Math.floor(t / 1000);
      perSecond.set(sec, (perSecond.get(sec) ?? 0) + w);
    };
    const lastInfo = new Map<string, number>();
    const lastCandle = new Map<string, number>();
    const provider = {
      id: GMGN_MARKET_ID,
      label: 'sim',
      batchSize: 1,
      async getTokenStats(ms: string[]) {
        await spend(GMGN_WEIGHT.info);
        ms.forEach((m) => lastInfo.set(m, t));
        return ms.map(stats).filter((s): s is TokenMarketStats => s !== null);
      },
      async candleWindows(m: string, boundary: number) {
        await spend(GMGN_WEIGHT.kline);
        lastCandle.set(m, boundary);
        return null;
      },
    };
    const store = new Map<string, LiveToken>();
    const s = new TokenScheduler({ provider, providerKey: 'gmgn', schedule: sched, limiter, store, log: silentLogger, now: () => t, configured: true });
    s.setUniverse(mints.map((mint) => ({ mint, hasPools: groupOf.get(mint)!.startsWith('listed') })));
    s.setListed(mints.filter((m) => groupOf.get(m)!.startsWith('listed')));
    const every = (g: string) => (g.startsWith('listed') ? sched.every.listed : sched.every[g as 'hot']);
    // Steady state: every token was last refreshed at a point within its own interval.
    s.restore(
      mints.map((mint, i) => {
        const at = t - Math.floor((((i * 7919) % 1000) / 1000) * every(groupOf.get(mint)!));
        lastInfo.set(mint, at);
        return { mint, at, stats: stats(mint) };
      }),
    );
    const start = t;
    const measureFrom = start + 40 * 60_000; // past the start-up catch-up (every traded token's candles due at once)
    let unitsAtMeasure = 0;
    const maxAge: Record<string, number> = {};
    let maxListedCandleLag = 0;
    let maxOtherCandleLag = 0;
    while (t < start + 100 * 60_000) {
      if (t >= measureFrom && unitsAtMeasure === 0) unitsAtMeasure = units;
      await s.runSlice(t + 5 * 60_000);
      t += 5_000; // the alarm loop
      if (t < measureFrom) continue;
      const b = Math.floor(t / CANDLE_MS) * CANDLE_MS;
      for (const m of mints) {
        const g = groupOf.get(m)!;
        maxAge[g] = Math.max(maxAge[g] ?? 0, t - (lastInfo.get(m) ?? 0));
        if (g === 'listed-hot' && t - b > sched.candleDelayMs! + sched.candleSpreadMs + 10_000) maxListedCandleLag = Math.max(maxListedCandleLag, b - (lastCandle.get(m) ?? 0));
        if (g === 'hot' && t >= start + 40 * 60_000 && t - b > sched.candleDelayMs! + sched.candleSpreadMs + 10_000) maxOtherCandleLag = Math.max(maxOtherCandleLag, b - (lastCandle.get(m) ?? 0));
      }
    }
    const perSec = (units - unitsAtMeasure) / ((t - measureFrom) / 1000);
    // Never above Solume's cap (80 % of GMGN's 5 units/s) in any second; the cap leaves GMGN's bucket unfilled.
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(sched.limit.burst + sched.limit.ratePerSec);
    expect(perSec).toBeLessThanOrEqual(sched.limit.ratePerSec);
    expect(sched.limit.ratePerSec / sched.limit.providerRatePerSec).toBeLessThanOrEqual(0.8);
    expect(perSec).toBeGreaterThan(3.0); // Option A: ≈ 3.6 units/s for this universe, inside the cap
    // Option A: listed ≤ 128 s, other traded ≤ 10 min, 24 h-traded ≤ 30 min (plus the alarm granularity).
    expect(maxAge['listed-hot']).toBeLessThanOrEqual(128_000);
    expect(maxAge['listed-quiet']).toBeLessThanOrEqual(128_000);
    expect(maxAge['hot']).toBeLessThanOrEqual(10 * 60_000 + 10_000);
    expect(maxAge['warm']).toBeLessThanOrEqual(30 * 60_000 + 30_000);
    // 15M / 30M candles never starve: listed every bucket (at worst one behind), other traded tokens every 6 buckets.
    expect(maxListedCandleLag).toBeLessThanOrEqual(CANDLE_MS);
    expect(maxOtherCandleLag).toBeLessThanOrEqual(6 * CANDLE_MS);
  }, 240_000);

  it('candle fetches are staggered across the bucket (a fixed slot per token), never one burst at the boundary', () => {
    const slots = Array.from({ length: 200 }, (_, i) => slot(addr(`slot-${i}`), TOKEN_SCHEDULES.gmgn.candleSpreadMs));
    expect(Math.min(...slots)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...slots)).toBeLessThan(TOKEN_SCHEDULES.gmgn.candleSpreadMs);
    expect(new Set(slots.map((x) => Math.floor(x / 10_000))).size).toBeGreaterThanOrEqual(10); // spread over the window
    expect(slot(addr('slot-1'), 120_000)).toBe(slot(addr('slot-1'), 120_000)); // stable per token
  });

  it('listed assets (eligible pools on an enabled DEX) refresh every 2 minutes (Option A) and are brought forward as soon as they are listed', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    expect(core.scheduler.diagnostics().byTier.listed).toBe(3); // NVDAx, TTWO, IDLE have eligible Meteora pools
    const at = core.tokens.get(IDLE)!.at;
    expect(core.tokens.get(IDLE)!.freshUntil).toBe(at + 120_000 + 60_000);
    t += 121_000;
    const n = w.gmgnCalls.filter((c) => c.url.includes('token/info')).length;
    await core.scheduler.runSlice(t + 10_000);
    expect(w.gmgnCalls.filter((c) => c.url.includes('token/info')).length).toBe(n + 3); // all three, after 2 minutes
    expect(core.scheduler.diagnostics().listedFreshness).toMatchObject({ assets: 3, maxSec: 0 });
  });
});

// ---- 7. Failures never erase valid data ----------------------------------------------------------------------------------

describe('failures keep the last valid data (marked stale), never zero', () => {
  it('a failing provider leaves every snapshot as it was (values and fetch time); it is served stale after its freshness', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    const before = core.tokens.get(NVDAX)!;
    w.gmgn.status = 500;
    for (let i = 0; i < 5; i++) {
      t += 60_000;
      await core.runCentralJobs(['meteora']);
    }
    expect(core.tokens.get(NVDAX)).toEqual(before);
    core.autoRefresh = false;
    const a = (await testApp(core, VARS.gmgn)<AssetListResponse>('/api/assets?timeframe=1h')).items.find((x) => x.mint === NVDAX)!;
    expect(a).toMatchObject({ headlineStatus: 'stale', headlineAt: T0, volume: 45_959, priceUsd: 205.6 });
    expect(core.scheduler.diagnostics().stale).toBeGreaterThan(0);
  });

  it('a token with data that GMGN suddenly reports nothing for keeps its snapshot; only repeated empty answers make it unknown', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    w.gmgn.unknown = [NVDAX];
    for (let i = 0; i < 2; i++) {
      t += 5 * 60_000;
      core.scheduler.dueNow();
      await core.scheduler.runSlice(t + 10_000);
      expect(core.tokens.get(NVDAX)!.stats!.priceUsd).toBe(205.6);
    }
    t += 5 * 60_000;
    core.scheduler.dueNow();
    await core.scheduler.runSlice(t + 10_000);
    expect(core.tokens.get(NVDAX)!.stats).toBeNull();
  });

  it('Meteora failing: pools keep their last valid values (stale) — never zeroed — and the D1 state is not overwritten by a failed refresh', async () => {
    await seedAssets();
    let t = T0;
    const w = world();
    const core = centralCore(w, 'gmgn', () => t);
    await core.runCentralJobs(['meteora']);
    w.dex.fail = { dlmm: 1_000 };
    t += 90_000;
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const p = (await testApp(core, VARS.gmgn)<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`)).pools.find((x) => x.address === M_NV_USDC)!;
    expect(p).toMatchObject({ liveAt: T0, stale: true, volumes: { '1h': 12_000 } });
  });

  it('migration 0011 keeps existing data: a pre-0011 price series (source NULL) is extended by Jupiter, never restarted; another provider starts its own', async () => {
    await seedAssets();
    const old: [number, number][] = [
      [T0 - 3 * 3_600_000, 200],
      [T0 - 3_600_000, 204],
    ];
    await env.DB.prepare(`INSERT INTO price_series (mint, updated_at, points_json, source) VALUES (?1, ?2, ?3, NULL)`).bind(NVDAX, T0 - 3_600_000, JSON.stringify(old)).run();
    const stats = (source: string): TokenMarketStats => ({ mint: NVDAX, capturedAt: T0, providerUpdatedAt: null, priceUsd: 205, liquidityUsd: 1, volume: { '5m': 1, '15m': null, '30m': null, '1h': 1, '6h': 1, '24h': 1_000 }, priceChange: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 }, source });
    await persistTokenSnapshots(env.DB, [{ mint: NVDAX, stats: stats(JUPITER_MARKET_ID), at: T0, nextAt: T0 + 55_000 }], JUPITER_MARKET_ID);
    const row = await env.DB.prepare(`SELECT points_json, source FROM price_series WHERE mint = ?1`).bind(NVDAX).first<{ points_json: string; source: string }>();
    expect(row!.source).toBe(JUPITER_MARKET_ID);
    expect(JSON.parse(row!.points_json)).toEqual([...old, [T0, 205]]); // the existing points kept, the new one appended
    // A different provider never extends Jupiter's series.
    await persistTokenSnapshots(env.DB, [{ mint: NVDAX, stats: stats(GMGN_MARKET_ID), at: T0 + 60_000, nextAt: T0 + 120_000 }], GMGN_MARKET_ID);
    const g = await env.DB.prepare(`SELECT points_json, source FROM price_series WHERE mint = ?1`).bind(NVDAX).first<{ points_json: string; source: string }>();
    expect(g!.source).toBe(GMGN_MARKET_ID);
    expect(JSON.parse(g!.points_json)).toHaveLength(1);
  });

  it('D1: successful refreshes are persisted per provider (15M / 30M included) and restored after a restart with their fetch time', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    await core.runCentralJobs(['meteora']);
    const rows = core.scheduler.takeDirty();
    expect(rows.length).toBeGreaterThan(0);
    await persistTokenSnapshots(env.DB, rows, GMGN_MARKET_ID);
    const stored = await loadTokenSnapshots(env.DB, GMGN_MARKET_ID);
    const nv = stored.find((r) => r.mint === NVDAX)!;
    expect(nv).toMatchObject({ at: T0, stats: { volume: { '15m': 1_404 + 13_925 + 258, '1h': 45_959 } } });
    // A restarted object serves the restored snapshot before any request to GMGN.
    const fresh = centralCore(world(), 'gmgn', () => T0 + 30_000);
    fresh.scheduler.setUniverse([{ mint: NVDAX, hasPools: true }]);
    expect(fresh.scheduler.restore(stored)).toBe(stored.length);
    expect(fresh.tokens.get(NVDAX)).toMatchObject({ at: T0, source: GMGN_MARKET_ID });
    expect(fresh.scheduler.diagnostics().due).toBe(0); // refreshed on its own schedule, not all at once
    // A restored "no data" token keeps the unknown cadence: neither due nor stale before its interval ends.
    const unknown = centralCore(world(), 'gmgn', () => T0 + 60_000);
    unknown.scheduler.setUniverse([{ mint: IDLE, hasPools: false }]);
    unknown.scheduler.restore([{ mint: IDLE, at: T0, stats: null }]);
    expect(unknown.tokens.get(IDLE)!.freshUntil).toBe(T0 + TOKEN_SCHEDULES.gmgn.every.unknown + 60_000);
    expect(unknown.scheduler.diagnostics()).toMatchObject({ due: 0, stale: 0, byTier: { unknown: 1 } });
  });
});

// ---- 8. Unchanged product scope -------------------------------------------------------------------------------------------

describe('scope unchanged by the central jobs', () => {
  it('Raydium and Orca stay asleep: with their flags off the central jobs neither list, refresh nor rank them', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    await testApp(core, VARS.gmgn)<AssetListResponse>('/api/assets?timeframe=1h');
    expect(w.dexCalls.some((u) => /raydium|orca/.test(new URL(u).host))).toBe(false);
  });

  it('Meteora pool figures through the API are the exact bucket constructions (5M = 1, 15M = 3, 30M = 6 complete buckets; 1H / 24H native)', async () => {
    await seedAssets();
    const w = world();
    const core = centralCore(w, 'gmgn', () => T0);
    await core.runCentralJobs(['meteora']);
    core.autoRefresh = false;
    const api = testApp(core, VARS.gmgn);
    const vol = async (tf: string) => (await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=${tf}`)).pools.find((p) => p.address === M_NV_USDC)!;
    expect((await vol('5m')).volumes['5m']).toBe(1_000);
    expect((await vol('15m')).volumes['15m']).toBe(3_000);
    expect((await vol('15m')).fees['15m']).toEqual({ usd: 3, estimated: false });
    expect((await vol('30m')).volumes['30m']).toBe(6_000);
    expect((await vol('1h')).volumes['1h']).toBe(12_000);
    expect((await vol('24h')).volumes['24h']).toBe(300_000);
  });
});
