/**
 * CoinGecko as the primary token-market provider, with Jupiter as the labelled second source (TOKEN_MARKET_PROVIDER=coingecko).
 *
 * What must hold: every metric has one named source (never a blend); a CoinGecko price is only used with the mint's UI
 * multiplier read from the chain; token-wide volume stays Jupiter's, as fresh as when Jupiter is the provider; the
 * covered pools' sum appears only at the windows Jupiter does not have (15M / 30M) and says what it is; every reason
 * CoinGecko's price cannot stand sends that token to Jupiter whole, with the reason; Jupiter failing never costs the
 * tokens CoinGecko priced; and switching back to Jupiter needs no code and leaves no CoinGecko figure behind. No test
 * makes a real request.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AppConfigResponse, AssetListResponse } from '../src/shared/api-types';
import { TIMEFRAMES, TOKEN_MARKET_FALLBACK, TOKEN_MARKET_INFO, TOKEN_MARKET_PROVIDERS, tokenMarketSources, type Timeframe } from '../src/shared/domain';
import type { ActivityPool } from '../src/shared/market-activity';
import { effectiveTokenMarketProvider, loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { createHttpClient, RateLimitedError, type FetchFn } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import { RpcBusyError, type RpcClient } from '../src/worker/onchain/rpc';
import type { ActivitySnapshot } from '../src/worker/live/market-activity';
import { TOKEN_SCHEDULES, createTokenScheduler } from '../src/worker/live/token-scheduler';
import { SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM } from '../src/worker/providers/chain/token-fees';
import { KEYED_BATCH, UI_MULTIPLIER_TIMING, UiMultiplierStore, effectiveMultiplier, parseUiMultiplier } from '../src/worker/providers/chain/ui-multiplier';
import { CallBudgetError } from '../src/worker/providers/coingecko/budget';
import type { CoinGeckoClient, CoinPrice, OnchainTokenPrice } from '../src/worker/providers/coingecko/client';
import { COINGECKO_MARKET_ID, COINGECKO_SAMPLED_CHANGES, JUPITER_SAMPLED_CHANGES, PRIMARY_RULES, createCoinGeckoMarketProvider, poolVolumes } from '../src/worker/providers/market/coingecko-tokens';
import { JUPITER_MARKET_ID } from '../src/worker/providers/market/jupiter-tokens';
import { PartialTokenStatsError, type PoolVolumeIssue, type TokenFallbackReason, type TokenMarketProvider, type TokenMarketStats } from '../src/worker/providers/market/types';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { loadTokenSnapshots, persistTokenSnapshots } from '../src/worker/services/token-markets';
import { solReferenceOf } from '../src/worker/api/live-view';
import type { LiveResponse } from '../src/worker/live/core';
import { WSOL_MINT } from '../src/shared/eligibility';
import { FakeTokenProvider, USDC, addr, liveCore, resetDb, rwaAsset, staticSource, testApp, testContext } from './helpers';

beforeEach(resetDb);

/** Midday UTC: nothing here crosses a UTC day. */
const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
/** The trade CoinGecko's price comes from, in the fixtures: two minutes before the batch. */
const TRADED = T0 - 120_000;
const M = 60_000;
const X = addr('cgp-x');
const Y = addr('cgp-y');
const U = addr('cgp-unknown');

type Windows = Partial<Record<Timeframe, number | null>>;
const every = (v: number | null): Record<Timeframe, number | null> => Object.fromEntries(TIMEFRAMES.map((tf) => [tf, v])) as Record<Timeframe, number | null>;
const windows = (w: Windows): Record<Timeframe, number | null> => Object.fromEntries(TIMEFRAMES.map((tf) => [tf, tf in w ? (w[tf] ?? null) : 0])) as Record<Timeframe, number | null>;

function ap(label: string, mint: string, v: Windows, o: { reserve?: number | null; at?: number; quote?: string; asQuote?: boolean } = {}): ActivityPool {
  const other = o.quote ?? USDC;
  return {
    address: addr(`cgp-pool-${label}`),
    dexId: 'meteora',
    name: label,
    baseMint: o.asQuote ? other : mint,
    quoteMint: o.asQuote ? mint : other,
    volume: windows(v),
    buys: every(null),
    sells: every(null),
    buyUsd: every(null),
    sellUsd: every(null),
    reserveUsd: o.reserve === undefined ? 20_000 : o.reserve,
    at: o.at ?? T0 - M,
  };
}

const snapshotOf = (status: ActivitySnapshot['status'], pools: ActivityPool[] = []): ActivitySnapshot => ({ status, pools, discoveredAt: status === 'pending' ? null : T0 - 10 * M, discoveredPools: pools.length, truncated: false, tokenVolume24h: null });

// ---- Token-2022 UI multipliers ---------------------------------------------------------

const mintAccount = (owner: string, extensions?: unknown[]) => ({ owner, data: { program: 'spl-token-2022', parsed: { type: 'mint', info: { decimals: 8, ...(extensions ? { extensions } : {}) } } } });
const scaled = (multiplier: unknown, next: unknown, effectiveAt: unknown) => ({ extension: 'scaledUiAmountConfig', state: { authority: 'x', multiplier, newMultiplier: next, newMultiplierEffectiveTimestamp: effectiveAt } });

describe('UI multiplier: read from the mint account, never assumed', () => {
  it('a mint without the extension is 1; a scaled mint carries its current and scheduled multiplier', () => {
    expect(parseUiMultiplier(mintAccount(SPL_TOKEN_PROGRAM))).toEqual({ multiplier: 1, next: null });
    expect(parseUiMultiplier(mintAccount(TOKEN_2022_PROGRAM, [{ extension: 'transferFeeConfig', state: {} }]))).toEqual({ multiplier: 1, next: null });
    // The real shape (strings for the multipliers, a number for the time), as NFLXx carried it after its 10-for-1 split.
    const split = parseUiMultiplier(mintAccount(TOKEN_2022_PROGRAM, [scaled('1', '10', 1_763_000_000)]))!;
    expect(split).toEqual({ multiplier: 1, next: { multiplier: 10, effectiveAt: 1_763_000_000 } });
    expect(effectiveMultiplier(split, 1_763_000_000 * 1000 - 1)).toBe(1);
    expect(effectiveMultiplier(split, 1_763_000_000 * 1000)).toBe(10);
    // A dividend adjuster: both the same.
    expect(effectiveMultiplier(parseUiMultiplier(mintAccount(TOKEN_2022_PROGRAM, [scaled('1.0057', '1.0057', 0)]))!, T0)).toBe(1.0057);
  });

  it('anything unreadable is unknown (null), not 1', () => {
    expect(parseUiMultiplier(null)).toBeNull();
    expect(parseUiMultiplier(undefined)).toBeNull();
    expect(parseUiMultiplier(mintAccount('11111111111111111111111111111111'))).toBeNull(); // not a token program's account
    expect(parseUiMultiplier({ owner: TOKEN_2022_PROGRAM, data: ['AAAA', 'base64'] })).toBeNull(); // the RPC could not parse it
    expect(parseUiMultiplier({ owner: TOKEN_2022_PROGRAM, data: { parsed: { type: 'account', info: {} } } })).toBeNull(); // a token account, not a mint
    for (const bad of [scaled('0', '1', 0), scaled('abc', '1', 0), scaled('1', '-2', 0), scaled('1', '1', 'soon'), scaled(null, '1', 0)]) expect(parseUiMultiplier(mintAccount(TOKEN_2022_PROGRAM, [bad]))).toBeNull();
  });

  function store(answers: Record<string, (mints: string[]) => Response>, pool?: Pick<RpcClient, 'call'>) {
    const clock = { t: T0 };
    const calls: { url: string; mints: string[] }[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      const body = JSON.parse(String(init?.body)) as { method: string; params: [string[], unknown] };
      calls.push({ url, mints: body.params[0] });
      return (answers[url] ?? (() => new Response('nope', { status: 500 })))(body.params[0]);
    };
    const s = new UiMultiplierStore({ http: createHttpClient(silentLogger, fetchFn, async () => undefined), ...(pool ? { pool } : {}), endpoints: Object.keys(answers).map((url) => ({ url, batchSize: 100 })), log: silentLogger, now: () => clock.t });
    return { s, clock, calls };
  }
  const rpcResult = (accounts: unknown[]) => Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: accounts } });

  it('reads through the endpoints in order, keeps a reading for 3 hours at most, and never turns a failed read into 1', async () => {
    const accounts: Record<string, unknown> = { [X]: mintAccount(TOKEN_2022_PROGRAM, [scaled('1', '10', 1)]), [Y]: mintAccount(SPL_TOKEN_PROGRAM), [U]: null };
    let secondDown = false;
    const { s, clock, calls } = store({
      'https://rpc-one.test/': () => new Response('down', { status: 503 }),
      'https://rpc-two.test/': (mints) => (secondDown ? new Response('down', { status: 503 }) : rpcResult(mints.map((m) => accounts[m] ?? null))),
    });
    expect(s.get(X)).toBeNull(); // never read: unknown
    expect(s.due([X, Y, U])).toEqual([X, Y, U]);
    expect(await s.refresh([X, Y, U, 'not-an-address'])).toBe(2);
    expect(new Set(calls.map((c) => c.url))).toEqual(new Set(['https://rpc-one.test/', 'https://rpc-two.test/']));
    expect(calls.at(-1)!.mints).toEqual([X, Y, U]);
    expect([s.get(X), s.get(Y), s.get(U)]).toEqual([10, 1, null]); // a missing account stays unknown
    expect(s.due([X, Y])).toEqual([]);
    expect(s.due([U])).toEqual([]); // just tried: not again for two minutes
    clock.t += UI_MULTIPLIER_TIMING.retryMs;
    expect(s.due([X, U])).toEqual([U]);

    // Every endpoint failing: the held readings stand until they are too old, then the multiplier is unknown again.
    secondDown = true;
    clock.t = T0 + UI_MULTIPLIER_TIMING.refreshMs;
    expect(s.due([X])).toEqual([X]);
    expect(await s.refresh([X])).toBe(0);
    expect(s.get(X)).toBe(10);
    expect(s.diagnostics()).toMatchObject({ held: 2, scaled: 1, failures: 1 });
    clock.t = T0 + UI_MULTIPLIER_TIMING.maxAgeMs + 1;
    expect(s.get(X)).toBeNull();
    expect(s.get(Y)).toBeNull();
  });

  it('runs one read at a time', async () => {
    const { s, calls } = store({ 'https://rpc.test/': (mints) => rpcResult(mints.map(() => mintAccount(SPL_TOKEN_PROGRAM))) });
    const [a, b] = await Promise.all([s.refresh([X]), s.refresh([Y])]);
    expect([a, b]).toEqual([1, 1]); // the second call joined the first run
    expect(calls.length).toBe(1);
    expect(await s.refresh([])).toBe(0);
  });

  it('with the keyed endpoint in the on-chain RPC pool (the Helius key) the read goes through it, 100 mints a call, keyed only; the direct endpoints serve only when the key cannot', async () => {
    const many = Array.from({ length: 150 }, (_, i) => addr(`cgp-many-${i}`));
    let keyUp = true;
    let directUp = true;
    const pooled: { method: string; mints: string[]; opts: unknown }[] = [];
    const pool: Pick<RpcClient, 'call'> = {
      call: async <T>(method: string, params: unknown[], opts?: unknown): Promise<T> => {
        const mints = params[0] as string[];
        pooled.push({ method, mints, opts });
        if (!keyUp) throw new RpcBusyError('getMultipleAccounts: no RPC endpoint available now');
        return { context: { slot: 1 }, value: mints.map(() => mintAccount(TOKEN_2022_PROGRAM, [scaled('2', '2', 0)])) } as T;
      },
    };
    const { s, clock, calls } = store({ 'https://direct.test/': (mints) => (directUp ? rpcResult(mints.map(() => mintAccount(SPL_TOKEN_PROGRAM))) : new Response('down', { status: 503 })) }, pool);
    expect(await s.refresh(many)).toBe(150);
    expect(pooled.map((c) => [c.method, c.mints.length, c.opts])).toEqual([
      ['getMultipleAccounts', KEYED_BATCH, { keyedOnly: true }],
      ['getMultipleAccounts', 50, { keyedOnly: true }],
    ]);
    expect(calls.length).toBe(0); // the direct endpoint was not asked
    expect(s.get(many[0]!)).toBe(2);
    expect(s.diagnostics()).toMatchObject({ held: 150, reads: 150, keyedReads: 150, failures: 0 });

    // The key cannot take the read (cooling, paced out or out of credits): the direct endpoints, as before.
    keyUp = false;
    clock.t += UI_MULTIPLIER_TIMING.refreshMs;
    expect(await s.refresh([X])).toBe(1);
    expect(calls.map((c) => c.mints)).toEqual([[X]]);
    expect(s.get(X)).toBe(1);
    expect(s.diagnostics()).toMatchObject({ reads: 151, keyedReads: 150, failures: 0 });

    // Neither: the reading stands, and the failure says what the keyed endpoint answered first.
    directUp = false;
    clock.t += UI_MULTIPLIER_TIMING.refreshMs;
    expect(await s.refresh([X])).toBe(0);
    expect(s.get(X)).toBe(1);
    expect(s.diagnostics().lastFailure?.error).toMatch(/^keyed: getMultipleAccounts: no RPC endpoint available now · /);
  });
});

// ---- Volume from covered pools ---------------------------------------------------------

describe('poolVolumes: the token’s volume as the sum over its covered pools', () => {
  it('sums each of the token’s pools once, whichever side the token is on, and ignores other tokens’ pools', () => {
    const pools = [
      ap('a', X, { '5m': 10, '1h': 100, '24h': 6_000 }, { reserve: 30_000, at: T0 - M }),
      ap('b', X, { '1h': 20, '24h': 3_900 }, { reserve: 12_000, at: T0 - 2 * M, asQuote: true }),
      ap('idle', X, {}, { reserve: 999_999 }),
      ap('other', Y, { '1h': 5_000, '24h': 50_000 }),
    ];
    expect(poolVolumes(pools, X, T0)).toEqual({
      volume: { '5m': 10, '15m': 0, '30m': 0, '1h': 120, '6h': 0, '24h': 9_900 },
      stale: [],
      liquidityUsd: 42_000, // pools that traded in the last 24 hours only
      tracked24h: 9_900,
      oldestAt: T0 - 2 * M,
      pools: 3,
    });
    expect(poolVolumes(pools, U, T0)).toBeNull();
  });

  it('withholds a window resting on pool figures older than the window; keeps it when they are a negligible part', () => {
    const fresh = ap('fresh', X, { '5m': 1_000, '15m': 3_000, '24h': 50_000 }, { at: T0 - M });
    const old = (v5: number) => ap('old', X, { '5m': v5, '15m': 300, '24h': 5_000 }, { at: T0 - 10 * M });
    // $100 of the 5M sum is ten minutes old: it describes another five minutes. The 15M window still holds.
    expect(poolVolumes([fresh, old(100)], X, T0)).toMatchObject({ volume: { '5m': null, '15m': 3_300, '24h': 55_000 }, stale: ['5m'] });
    // Under 1 % of the sum: the figure stands.
    expect(poolVolumes([fresh, old(5)], X, T0)).toMatchObject({ volume: { '5m': 1_005 }, stale: [] });
    // A quiet token's zeros are not withheld for their age, and a window no pool reports is unavailable, not zero.
    expect(poolVolumes([ap('quiet', X, { '5m': 0, '15m': null }, { at: T0 - 40 * M })], X, T0)).toMatchObject({ volume: { '5m': 0, '15m': null }, stale: [] });
  });
});

// ---- The provider ----------------------------------------------------------------------

function rig() {
  const clock = { t: T0 };
  const onchain = new Map<string, OnchainTokenPrice>();
  const coin = new Map<string, CoinPrice>();
  const calls = { price: [] as string[][], coin: [] as string[][], lanes: new Set<string>() };
  const fail = { price: null as Error | null, coin: null as Error | null };
  const client = {
    async onchainPrices(mints: readonly string[], lane: string) {
      calls.price.push([...mints]);
      calls.lanes.add(`price:${lane}`);
      if (fail.price) throw fail.price;
      return new Map(mints.flatMap((m) => (onchain.has(m) ? [[m, onchain.get(m)!] as const] : [])));
    },
    async coinPrices(mints: readonly string[], lane: string) {
      calls.coin.push([...mints]);
      calls.lanes.add(`coin:${lane}`);
      if (fail.coin) throw fail.coin;
      return new Map(mints.flatMap((m) => (coin.has(m) ? [[m, coin.get(m)!] as const] : [])));
    },
  } as unknown as CoinGeckoClient;
  const snapshots = new Map<string, ActivitySnapshot>();
  const noted: [string, number | null][] = [];
  const multipliers = new Map<string, number>();
  const multiplierReads: string[][] = [];
  const jupiter = new FakeTokenProvider();
  const provider = createCoinGeckoMarketProvider({
    client,
    jupiter,
    activity: { snapshot: (m) => snapshots.get(m) ?? snapshotOf('pending'), noteTokenVolume: (m, usd) => void noted.push([m, usd]) },
    multipliers: { get: (m) => multipliers.get(m) ?? null, due: (mints) => mints.filter((m) => !multipliers.has(m)), refresh: async (mints) => multiplierReads.push([...mints]) },
    log: silentLogger,
    now: () => clock.t,
  });
  /** Jupiter's view of a token ($99.50 unless said otherwise: within the 1 % the price check allows), fetched at T0 from an update 30 seconds earlier. */
  const jupiterRow = (mint: string, price = 99.5, over: Partial<TokenMarketStats> = {}) => {
    jupiter.set(mint, { '5m': 7, '1h': 77, '6h': 777, '24h': 7_777 }, price, { '5m': 0.4, '1h': 1.1, '24h': 3 });
    Object.assign(jupiter.stats.get(mint)!, { capturedAt: T0, providerUpdatedAt: T0 - 30_000, source: JUPITER_MARKET_ID, ...over });
  };
  /** Everything CoinGecko needs to price `mint` (raw price 200 at multiplier 2 = $100), its covered pools, and Jupiter's view. */
  const healthy = (mint: string, volume24h = 10_000) => {
    onchain.set(mint, { priceUsd: 200, volume24hUsd: volume24h, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    multipliers.set(mint, 2);
    snapshots.set(mint, snapshotOf('ready', [ap(`${mint}-a`, mint, { '5m': 10, '15m': 30, '30m': 60, '1h': 100, '6h': 600, '24h': 6_000 }, { reserve: 30_000, at: T0 - M }), ap(`${mint}-b`, mint, { '1h': 20, '6h': 400, '24h': 3_900 }, { reserve: 12_000, at: T0 - 2 * M })]));
    jupiterRow(mint);
  };
  /** The same for a token whose multiplier is 1, as most are (raw price 100 = $100): nothing was converted, so nothing needs confirming. */
  const plain = (mint: string, volume24h = 10_000) => {
    healthy(mint, volume24h);
    onchain.set(mint, { priceUsd: 100, volume24hUsd: volume24h, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    multipliers.set(mint, 1);
  };
  const one = async (mint: string) => {
    const rows = await provider.getTokenStats([mint]);
    expect(rows.length).toBe(1);
    return rows[0]!;
  };
  return { clock, onchain, coin, calls, fail, snapshots, noted, multipliers, multiplierReads, jupiter, provider, healthy, plain, jupiterRow, one };
}

describe('CoinGecko provider: a token CoinGecko can price', () => {
  it('CoinGecko’s price ÷ the chain’s multiplier and its 24H change; Jupiter’s token-wide volume; the covered pools’ sum only at 15M / 30M, with its coverage', async () => {
    const r = rig();
    r.healthy(X);
    r.coin.set(X, { priceUsd: 100.5, updatedAt: T0 - M });
    expect(await r.one(X)).toEqual({
      mint: X,
      capturedAt: T0,
      providerUpdatedAt: TRADED, // the price's own time: the trade CoinGecko takes it from
      priceUsd: 100,
      liquidityUsd: 50_000,
      // 5M / 1H / 6H / 24H are Jupiter's token-wide windows — not the pools' 10 / 120 / 1,000 / 9,900.
      volume: { '5m': 7, '15m': 30, '30m': 60, '1h': 77, '6h': 777, '24h': 7_777 },
      priceChange: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 2.5 },
      source: COINGECKO_MARKET_ID,
      sampledChanges: ['5m', '15m', '30m', '1h', '6h'],
      volumeOrigin: { token: { source: JUPITER_MARKET_ID, fetchedAt: T0, updatedAt: T0 - 30_000, carried: false }, poolsIssue: null },
      coverage: { pools: 2, share: 0.99, tokenVolume24h: 10_000, asOf: T0 - 2 * M },
    } satisfies TokenMarketStats);
    // One Jupiter call for the batch, exactly as when Jupiter is the provider.
    expect(r.jupiter.batches).toEqual([1]);
    expect(r.calls.lanes).toEqual(new Set(['price:price', 'coin:crosscheck']));
    // The token-level volume read here is the collector's coverage reference: it is passed on, not fetched twice.
    expect(r.noted).toEqual([[X, 10_000]]);
    expect(r.provider.diagnostics()).toMatchObject({ known: 1, priced: 1, bySource: { coingecko: 1, jupiter: 0 }, fallbackReasons: {}, volume: { tokenWide: 1, carried: 0, unavailable: 0, poolWindows: 1, poolIssues: {} }, priceCalls: 1, crossCheckCalls: 1, jupiterCalls: 1 });
  });

  it('fills the cross-check call with the other priced tokens whose check is due, so the next batch needs none', async () => {
    const r = rig();
    r.healthy(X);
    r.healthy(Y);
    await r.provider.getTokenStats([X, Y]);
    expect(r.calls.coin).toEqual([[X, Y]]);
    // Five minutes on, both checks are due. The batch holds X only: the call carries Y as well…
    r.clock.t = T0 + PRIMARY_RULES.coinRefreshMs + 1_000;
    await r.provider.getTokenStats([X]);
    expect(r.calls.coin).toEqual([[X, Y], [X, Y]]);
    // …so Y's own batch, a moment later, makes no cross-check call of its own.
    r.clock.t += 30_000;
    await r.provider.getTokenStats([Y]);
    expect(r.calls.coin.length).toBe(2);
  });

  it('is still priced when a reference has nothing recent to say, fails, or CoinGecko reports no token-level volume', async () => {
    const stale = rig();
    stale.healthy(X);
    stale.coin.set(X, { priceUsd: 150, updatedAt: T0 - PRIMARY_RULES.coinMaxAgeMs - 1 }); // far off, but too old to judge by
    expect(await stale.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });

    const quiet = rig();
    quiet.plain(X);
    quiet.jupiterRow(X, 150, { providerUpdatedAt: T0 - PRIMARY_RULES.coinMaxAgeMs - 1 }); // Jupiter has not updated the token lately
    expect(await quiet.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });

    const down = rig();
    down.healthy(X);
    down.fail.coin = new Error('cross-check down');
    expect(await down.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID });

    const noRef = rig();
    noRef.healthy(X);
    noRef.onchain.set(X, { priceUsd: 200, volume24hUsd: null, change24hPct: null, reserveUsd: 50_000, lastTradeAt: TRADED });
    expect(await noRef.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, coverage: { pools: 2, share: null, tokenVolume24h: null }, priceChange: { '24h': null } });
  });

  it('withholds a 15M sum resting on pool figures older than 15 minutes; Jupiter’s windows are not judged by the pools’ age', async () => {
    const r = rig();
    r.plain(X);
    r.clock.t = T0 + 16 * M; // the pool figures are now 17–18 minutes old
    const s = await r.one(X);
    expect(s).toMatchObject({ source: COINGECKO_MARKET_ID, volume: { '5m': 7, '15m': null, '30m': 60, '1h': 77 }, volumeStale: ['15m'], volumeOrigin: { poolsIssue: null } });
  });

  it('passes on the windows Jupiter itself withheld, marked as Jupiter marks them', async () => {
    const r = rig();
    r.healthy(X);
    r.jupiterRow(X, 99.5, { volume: { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 7_777 }, volumeStale: ['5m'], volumeInconsistent: ['1h', '6h'] });
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, volume: { '5m': null, '15m': 30, '1h': null, '6h': null, '24h': 7_777 }, volumeStale: ['5m'], volumeInconsistent: ['1h', '6h'] });
  });

  it('has no token-wide volume when Jupiter does not know the token — never the pools’ sum in its place', async () => {
    const r = rig();
    r.plain(X);
    r.jupiter.stats.delete(X);
    const s = await r.one(X);
    expect(s).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100, volume: { '5m': null, '15m': 30, '30m': 60, '1h': null, '6h': null, '24h': null }, volumeOrigin: { token: null, poolsIssue: null } });
    expect(r.provider.diagnostics().volume).toMatchObject({ tokenWide: 0, unavailable: 1 });
  });
});

describe('CoinGecko provider: covered-pool volume (15M / 30M) is withheld with its reason; the price and Jupiter’s volume stand', () => {
  const cases: [PoolVolumeIssue, string, (r: ReturnType<typeof rig>) => void, boolean][] = [
    ['no_pools', 'CoinGecko lists no traded pool', (r) => r.snapshots.set(X, snapshotOf('no_pools')), false],
    ['pools_pending', 'its pools are not discovered yet', (r) => r.snapshots.delete(X), false],
    ['pools_pending', 'its pools are discovered but not all read yet', (r) => r.snapshots.set(X, snapshotOf('warming', [ap('w', X, { '24h': 9_900 })])), false],
    ['pools_stale', 'the oldest pool figure is over 45 minutes old', (r) => r.snapshots.set(X, snapshotOf('ready', [ap('s', X, { '24h': 9_900 }, { at: T0 - PRIMARY_RULES.poolsMaxAgeMs - 1 })])), true],
    ['low_coverage', 'tracked pools hold under 90 % of the token’s volume', (r) => r.onchain.set(X, { priceUsd: 200, volume24hUsd: 12_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED }), true],
  ];

  it.each(cases)('%s — %s', async (issue, _what, arrange, hasCoverage) => {
    const r = rig();
    r.healthy(X);
    arrange(r);
    const s = await r.one(X);
    expect(s).toMatchObject({ mint: X, source: COINGECKO_MARKET_ID, priceUsd: 100, volume: { '5m': 7, '15m': null, '30m': null, '1h': 77, '24h': 7_777 }, volumeOrigin: { token: { source: JUPITER_MARKET_ID, carried: false }, poolsIssue: issue } });
    expect(s.fallback).toBeUndefined();
    expect(s.coverage !== undefined).toBe(hasCoverage);
    expect(r.provider.diagnostics()).toMatchObject({ bySource: { coingecko: 1, jupiter: 0 }, volume: { tokenWide: 1, poolWindows: 0, poolIssues: { [issue]: 1 } } });
  });

  it('covers every declared issue', () => {
    const declared: Record<PoolVolumeIssue, true> = { no_pools: true, pools_pending: true, pools_stale: true, low_coverage: true };
    expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(Object.keys(declared)));
  });
});

describe('CoinGecko provider: every reason its price cannot stand sends the whole token to Jupiter, labelled', () => {
  const cases: [TokenFallbackReason, string, (r: ReturnType<typeof rig>) => void][] = [
    ['no_price', 'CoinGecko does not know the token', (r) => r.onchain.delete(X)],
    ['no_price', 'CoinGecko lists it without a price', (r) => r.onchain.set(X, { priceUsd: null, volume24hUsd: 5, change24hPct: null, reserveUsd: 50_000, lastTradeAt: TRADED })],
    ['stale_price', 'the trade CoinGecko prices it from is over an hour old', (r) => r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: T0 - PRIMARY_RULES.tradeMaxAgeMs - 1 })],
    ['stale_price', 'CoinGecko does not say when the price’s trade happened', (r) => r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: null })],
    ['multiplier_unknown', 'the mint’s UI multiplier has not been read', (r) => r.multipliers.delete(X)],
    ['thin_liquidity', 'its pools hold under $5,000', (r) => r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: PRIMARY_RULES.minReserveUsd - 1, lastTradeAt: TRADED })],
    ['price_disagrees', 'CoinGecko’s two prices are more than 1 % apart', (r) => r.coin.set(X, { priceUsd: 101.1, updatedAt: T0 - M })],
    ['price_disagrees', 'CoinGecko’s price and Jupiter’s current price are more than 1 % apart', (r) => r.jupiterRow(X, 98.9)],
    ['price_unconfirmed', 'its multiplier is not 1 and no recent second price confirms the converted price', (r) => r.jupiterRow(X, 99.5, { providerUpdatedAt: T0 - PRIMARY_RULES.coinMaxAgeMs - 1 })],
    ['coingecko_unavailable', 'CoinGecko does not answer', (r) => void (r.fail.price = new Error('boom'))],
    ['budget', 'Solume’s own call budget is spent', (r) => void (r.fail.price = new CallBudgetError('price', 'daily_cap'))],
  ];

  it.each(cases)('%s — %s', async (reason, _what, arrange) => {
    const r = rig();
    r.healthy(X);
    arrange(r);
    const s = await r.one(X);
    // Jupiter's own snapshot, untouched: its price, its windows (none at 15M / 30M), its changes — nothing of CoinGecko's.
    expect(s).toMatchObject({ mint: X, source: JUPITER_MARKET_ID, fallback: reason, priceUsd: r.jupiter.stats.get(X)!.priceUsd, sampledChanges: ['15m', '30m'], volume: { '5m': 7, '15m': null, '30m': null, '1h': 77, '24h': 7_777 }, priceChange: { '5m': 0.4, '1h': 1.1, '24h': 3 } });
    expect(s.coverage).toBeUndefined();
    expect(s.volumeOrigin).toBeUndefined();
    expect(r.jupiter.batches).toEqual([1]);
    expect(r.provider.diagnostics()).toMatchObject({ bySource: { coingecko: 0, jupiter: 1 }, fallbackReasons: { [reason]: 1 }, coingeckoFailures: reason === 'coingecko_unavailable' ? 1 : 0 });
  });

  it('covers every declared reason', () => {
    const declared: Record<TokenFallbackReason, true> = { coingecko_unavailable: true, budget: true, no_price: true, stale_price: true, multiplier_unknown: true, thin_liquidity: true, price_disagrees: true, price_unconfirmed: true };
    expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(Object.keys(declared)));
  });

  it('a price whose trade is exactly at the age limit still stands; one moment older does not', async () => {
    const r = rig();
    r.healthy(X);
    r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: T0 - PRIMARY_RULES.tradeMaxAgeMs });
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100, providerUpdatedAt: T0 - PRIMARY_RULES.tradeMaxAgeMs });
    const old = rig();
    old.healthy(X);
    old.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: T0 - PRIMARY_RULES.tradeMaxAgeMs - 1 });
    expect(await old.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'stale_price' });
  });

  it('asks for an unread multiplier beside the batch and prices the token from CoinGecko as soon as it is known', async () => {
    const r = rig();
    r.healthy(X);
    r.multipliers.delete(X);
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'multiplier_unknown' });
    expect(r.multiplierReads).toEqual([[X]]);
    r.multipliers.set(X, 2);
    r.clock.t += 30_000;
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
  });

  it('a token that left over its data quality stays on Jupiter for ten minutes (no flapping); an outage ends at once', async () => {
    const r = rig();
    r.healthy(X);
    r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 4_000, lastTradeAt: TRADED });
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'thin_liquidity' });
    r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    r.clock.t = T0 + M;
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'thin_liquidity' });
    r.clock.t = T0 + PRIMARY_RULES.dwellMs - 1_000;
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'thin_liquidity' });
    r.clock.t = T0 + PRIMARY_RULES.dwellMs + 1_000;
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID });

    const out = rig();
    out.healthy(X);
    out.fail.price = new Error('boom');
    expect(await out.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'coingecko_unavailable' });
    out.fail.price = null;
    out.clock.t = T0 + 30_000;
    expect(await out.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID });
  });

  it('a token waiting out a quality fallback is priced by CoinGecko again when Jupiter cannot serve it', async () => {
    const r = rig();
    r.plain(X);
    r.onchain.set(X, { priceUsd: 100, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 4_000, lastTradeAt: TRADED });
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'thin_liquidity' });
    r.onchain.set(X, { priceUsd: 100, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    r.clock.t = T0 + M;
    r.jupiter.failWith = new Error('jupiter down');
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
  });
});

describe('CoinGecko provider: a price converted by a multiplier other than 1 stands only when a second price confirms it', () => {
  /** CoinGecko prices some pools per displayed token and others per raw unit: the token-level price follows the last trade. */
  const OLD = { providerUpdatedAt: T0 - PRIMARY_RULES.coinMaxAgeMs - 1 };

  it('a recent Jupiter price, or CoinGecko’s own recent aggregated price, within 1 % confirms it', async () => {
    const byJupiter = rig();
    byJupiter.healthy(X); // multiplier 2, Jupiter at $99.50 updated 30 seconds ago
    expect(await byJupiter.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });

    const byCoin = rig();
    byCoin.healthy(X);
    byCoin.jupiterRow(X, 150, OLD); // Jupiter has not updated the token lately: it neither confirms nor contradicts
    byCoin.coin.set(X, { priceUsd: 100.4, updatedAt: T0 - M });
    expect(await byCoin.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
  });

  it('with no recent second price it gives way to Jupiter’s price, labelled — at once back when one confirms it', async () => {
    const r = rig();
    r.healthy(X);
    r.jupiterRow(X, 99.5, OLD);
    r.coin.set(X, { priceUsd: 100.4, updatedAt: T0 - PRIMARY_RULES.coinMaxAgeMs - 1 }); // too old to confirm anything
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'price_unconfirmed', priceUsd: 99.5 });
    expect(r.provider.diagnostics()).toMatchObject({ bySource: { coingecko: 0, jupiter: 1 }, fallbackReasons: { price_unconfirmed: 1 } });
    // No waiting period: the price was not found wrong, only unconfirmed.
    r.clock.t = T0 + 55_000;
    r.jupiterRow(X, 99.5, { providerUpdatedAt: T0 + 30_000 });
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
  });

  it('the measured case: a pool priced per displayed token at multiplier 8 is never served as an eighth of the price', async () => {
    // CoinGecko's token-level price is the displayed price already ($100): ÷ 8 would be $12.50.
    const wrongUnit = (r: ReturnType<typeof rig>) => {
      r.healthy(X);
      r.multipliers.set(X, 8);
      r.onchain.set(X, { priceUsd: 100, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    };
    // Jupiter current: the disagreement is seen, as before.
    const seen = rig();
    wrongUnit(seen);
    expect(await seen.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'price_disagrees', priceUsd: 99.5 });
    // Jupiter idle on the token and no aggregated price: nothing could show the error, so the price is not used.
    const idle = rig();
    wrongUnit(idle);
    idle.jupiterRow(X, 99.5, OLD);
    expect(await idle.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'price_unconfirmed', priceUsd: 99.5 });
    // Jupiter failing: the token keeps its last snapshot and is asked again; no CoinGecko price is stored for it.
    const down = rig();
    wrongUnit(down);
    down.plain(Y);
    down.jupiter.failWith = new Error('jupiter down');
    const err = await down.provider.getTokenStats([X, Y]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PartialTokenStatsError);
    expect((err as PartialTokenStatsError).rows.map((s) => [s.mint, s.source, s.priceUsd])).toEqual([[Y, COINGECKO_MARKET_ID, 100]]);
    expect((err as PartialTokenStatsError).failed).toEqual([X]);
  });

  it('Jupiter failing: a converted price still stands when the aggregated price confirms it, also for a token waiting out a fallback', async () => {
    const r = rig();
    r.healthy(X);
    r.coin.set(X, { priceUsd: 100.4, updatedAt: T0 - M });
    r.jupiter.failWith = new RateLimitedError('jupiter', 60_000);
    const err = await r.provider.getTokenStats([X]).then(
      () => null,
      (e: unknown) => e,
    );
    expect((err as PartialTokenStatsError).rows.map((s) => [s.mint, s.source, s.priceUsd])).toEqual([[X, COINGECKO_MARKET_ID, 100]]);
    expect((err as PartialTokenStatsError).failed).toEqual([]);

    // Without that confirmation a token waiting out a fallback does not return to CoinGecko while Jupiter is down.
    const waiting = rig();
    waiting.healthy(X);
    waiting.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 4_000, lastTradeAt: TRADED });
    expect(await waiting.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'thin_liquidity' });
    waiting.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 50_000, lastTradeAt: TRADED });
    waiting.clock.t = T0 + M;
    const down = new Error('jupiter down');
    waiting.jupiter.failWith = down;
    await expect(waiting.provider.getTokenStats([X])).rejects.toBe(down); // nothing answered: the last snapshot stays
  });

  it('no confirmation and no Jupiter price: nothing is stored for the token — its last snapshot stays and it is asked again', async () => {
    for (const arrange of [(r: ReturnType<typeof rig>) => void r.jupiter.stats.delete(X), (r: ReturnType<typeof rig>) => r.jupiterRow(X, 99.5, { priceUsd: null })]) {
      const r = rig();
      r.healthy(X);
      r.plain(Y);
      arrange(r);
      const err = await r.provider.getTokenStats([X, Y]).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(PartialTokenStatsError);
      const partial = err as PartialTokenStatsError;
      expect(partial.rows.map((s) => [s.mint, s.source])).toEqual([[Y, COINGECKO_MARKET_ID]]);
      expect(partial.failed).toEqual([X]);
      expect(String((partial.cause as Error).message)).toMatch(/no second price confirms/);
      expect(r.provider.diagnostics()).toMatchObject({ fallbackReasons: { price_unconfirmed: 1 }, jupiterFailures: 0 });
    }
  });

  it('a multiplier within the tolerance of 1 needs no confirmation: its conversion cannot move the price past the check', async () => {
    const r = rig();
    r.healthy(X);
    r.multipliers.set(X, 1.0057); // a dividend adjuster, as measured
    r.jupiter.stats.delete(X);
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 200 / 1.0057 });
    const above = rig();
    above.healthy(X);
    above.multipliers.set(X, 1.02);
    above.jupiterRow(X, 196, OLD);
    expect(await above.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'price_unconfirmed' });
  });
});

describe('CoinGecko provider: calls and failures', () => {
  it('a batch makes one CoinGecko price call and one Jupiter call, whatever serves each token', async () => {
    const r = rig();
    r.healthy(X);
    r.healthy(Y);
    r.onchain.delete(Y);
    const rows = await r.provider.getTokenStats([X, Y, X, 'not-an-address']);
    expect(rows.map((s) => [s.mint, s.source, s.fallback ?? null])).toEqual([[X, COINGECKO_MARKET_ID, null], [Y, JUPITER_MARKET_ID, 'no_price']]);
    expect(r.calls.price).toEqual([[X, Y]]);
    expect(r.jupiter.batches).toEqual([2]);
  });

  it('reuses a price read moments ago, fills a call with the stalest priced tokens, and leaves an unknown token alone for 6 hours', async () => {
    const r = rig();
    r.healthy(X);
    r.healthy(Y);
    await r.one(X);
    r.clock.t = T0 + 10_000;
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID }); // priced from the read ten seconds ago
    expect(r.calls.price).toEqual([[X]]);
    r.clock.t = T0 + 30_000;
    await r.one(Y);
    expect(r.calls.price).toEqual([[X], [Y, X]]); // X rides along: its price is refreshed without a call of its own

    r.jupiter.set(U, {}, 5);
    expect(await r.one(U)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'no_price' });
    const asked = r.calls.price.length;
    r.clock.t = T0 + 10 * M;
    await r.provider.getTokenStats([U]);
    expect(r.calls.price.length).toBe(asked); // CoinGecko said it has no price: not asked again yet
    r.clock.t = T0 + 30_000 + PRIMARY_RULES.unknownRecheckMs;
    await r.provider.getTokenStats([U]);
    expect(r.calls.price.at(-1)![0]).toBe(U);
    expect(r.calls.price.length).toBe(asked + 1);
    expect(r.calls.price.every((c) => c.length <= 100)).toBe(true);
  });

  it('cross-checks a token’s price at most every five minutes', async () => {
    const r = rig();
    r.healthy(X);
    for (const dt of [0, 55_000, 110_000, 4 * M]) {
      r.clock.t = T0 + dt;
      await r.one(X);
    }
    expect(r.calls.coin.length).toBe(1);
    r.clock.t = T0 + PRIMARY_RULES.coinRefreshMs + 1_000;
    await r.one(X);
    expect(r.calls.coin.length).toBe(2);
  });

  it('a token whose last CoinGecko trade is over an hour old is not asked every batch, nor cross-checked: it is asked when Jupiter shows it trading, or every 15 minutes', async () => {
    const r = rig();
    const D = addr('cgp-dormant');
    r.plain(X);
    r.plain(D);
    r.onchain.set(D, { priceUsd: 100, volume24hUsd: 500, change24hPct: 0, reserveUsd: 50_000, lastTradeAt: T0 - 2 * 60 * M });
    r.jupiterRow(D, 99.5, { volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 5, '24h': 500 } });
    // First seen: asked like any token, served by Jupiter with the reason; its aggregated price is not fetched (it is never consulted).
    const first = await r.provider.getTokenStats([X, D]);
    expect(first.map((x) => [x.mint, x.source, x.fallback ?? null])).toEqual([[X, COINGECKO_MARKET_ID, null], [D, JUPITER_MARKET_ID, 'stale_price']]);
    expect(r.calls.price).toEqual([[X, D]]);
    expect(r.calls.coin).toEqual([[X]]);

    // Its own batches make no CoinGecko call while nothing can have changed; the reason stays the true one.
    for (const dt of [55_000, 110_000, 10 * M]) {
      r.clock.t = T0 + dt;
      expect(await r.one(D)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'stale_price', priceUsd: 99.5 });
    }
    expect(r.calls.price.length).toBe(1);
    // In a call that goes out anyway it rides in a spare slot: first, once its recheck is near (so rechecks share calls).
    r.plain(Y);
    r.clock.t = T0 + 11 * M;
    await r.one(Y);
    expect(r.calls.price.at(-1)).toEqual([Y, D, X]);
    expect(r.calls.price.length).toBe(2);

    // Jupiter shows it trading (5-minute volume, in an answer newer than CoinGecko's): asked in its very next batch.
    r.clock.t = T0 + 12 * M;
    r.jupiterRow(D, 99.5, { capturedAt: T0 + 12 * M, volume: { '5m': 40, '15m': null, '30m': null, '1h': 40, '6h': 45, '24h': 540 } });
    await r.one(D); // this batch's Jupiter answer carries the signal
    expect(r.calls.price.length).toBe(2);
    r.clock.t = T0 + 13 * M;
    r.onchain.set(D, { priceUsd: 100, volume24hUsd: 540, change24hPct: 0, reserveUsd: 50_000, lastTradeAt: T0 + 12 * M });
    expect(await r.one(D)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
    expect(r.calls.price.at(-1)![0]).toBe(D);
    // Now that its price can stand, its reference was fetched before it was used.
    expect(r.calls.coin.at(-1)).toContain(D);

    // Without any signal it is asked again after the recheck interval at the latest.
    const q = rig();
    q.plain(D);
    q.onchain.set(D, { priceUsd: 100, volume24hUsd: 0, change24hPct: 0, reserveUsd: 50_000, lastTradeAt: null });
    q.jupiterRow(D, 99.5, { volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 0 } });
    await q.one(D);
    q.clock.t = T0 + PRIMARY_RULES.dormantRecheckMs - 1_000;
    await q.one(D);
    expect(q.calls.price.length).toBe(1);
    q.clock.t = T0 + PRIMARY_RULES.dormantRecheckMs;
    await q.one(D);
    expect(q.calls.price.length).toBe(2);
    expect(q.calls.coin.length).toBe(0);

    // Jupiter's word earns an early read. CoinGecko indexes a trade a little after Jupiter reports it, so when the
    // answer is still the old trade the next early reads follow after 2, 4 and 8 minutes, then at the ordinary recheck:
    // a return to CoinGecko pricing is not held back, and a token whose pool of reference stays idle is never asked
    // every batch. The reason shown stays the true one throughout.
    const s = rig();
    s.plain(D);
    s.onchain.set(D, { priceUsd: 100, volume24hUsd: 500, change24hPct: 0, reserveUsd: 50_000, lastTradeAt: T0 - 2 * 60 * M });
    const trading = (at: number) => s.jupiterRow(D, 99.5, { capturedAt: at, volume: { '5m': 40, '15m': null, '30m': null, '1h': 40, '6h': 45, '24h': 540 } });
    await s.one(D); // first read
    const reads: number[] = [];
    for (let minute = 1; minute <= 34; minute++) {
      s.clock.t = T0 + minute * M;
      trading(T0 + minute * M);
      const before = s.calls.price.length;
      expect(await s.one(D)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'stale_price' });
      if (s.calls.price.length > before) reads.push(minute);
    }
    // Minute 1's Jupiter answer carries the signal; then gaps of 2, 4, 8 and 15 minutes.
    expect(reads).toEqual([2, 4, 8, 16, 31]);
    // The moment CoinGecko shows the new trade the token is CoinGecko-priced again, and the run of early reads is over.
    s.clock.t = T0 + 46 * M;
    s.onchain.set(D, { priceUsd: 100, volume24hUsd: 540, change24hPct: 0, reserveUsd: 50_000, lastTradeAt: T0 + 45 * M });
    trading(T0 + 46 * M);
    expect(await s.one(D)).toMatchObject({ source: COINGECKO_MARKET_ID, priceUsd: 100 });
    // The tokens CoinGecko can price now are named as one call group, ahead of the rest.
    expect([r.provider.callGroup!(X), r.provider.callGroup!(addr('cgp-never-seen')), q.provider.callGroup!(D), s.provider.callGroup!(D)]).toEqual([0, 1, 1, 0]);
  });

  it('tells the pool collector when Jupiter shows a token trading in the last five minutes', async () => {
    const trading: string[] = [];
    const r = rig();
    r.plain(X);
    r.plain(Y);
    r.jupiterRow(Y, 99.5, { volume: { '5m': 0, '15m': null, '30m': null, '1h': 3, '6h': 5, '24h': 500 } });
    const provider = createCoinGeckoMarketProvider({
      client: { onchainPrices: async () => new Map(), coinPrices: async () => new Map() } as unknown as CoinGeckoClient,
      jupiter: r.jupiter,
      activity: { snapshot: () => snapshotOf('pending'), noteTokenVolume: () => undefined, noteTrading: (m) => void trading.push(m) },
      multipliers: { get: () => null, due: () => [], refresh: async () => 0 },
      log: silentLogger,
      now: () => r.clock.t,
    });
    await provider.getTokenStats([X, Y]);
    expect(trading).toEqual([X]);
  });

  it('Jupiter failing does not cost the tokens CoinGecko priced; with nothing else to give, its own error is thrown', async () => {
    const r = rig();
    r.plain(X);
    r.healthy(Y);
    r.onchain.delete(Y);
    const down = new Error('jupiter down');
    r.jupiter.failWith = down;
    const err = await r.provider.getTokenStats([X, Y]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PartialTokenStatsError);
    const partial = err as PartialTokenStatsError;
    expect(partial.rows.map((s) => [s.mint, s.source, s.priceUsd])).toEqual([[X, COINGECKO_MARKET_ID, 100]]);
    // Jupiter never answered for X: no token-wide volume is invented; the covered pools still give 15M / 30M.
    expect(partial.rows[0]).toMatchObject({ volume: { '5m': null, '15m': 30, '1h': null, '24h': null }, volumeOrigin: { token: null } });
    expect(partial.failed).toEqual([Y]);
    expect(partial.cause).toBe(down);
    await expect(r.provider.getTokenStats([Y])).rejects.toBe(down);
    expect(r.provider.diagnostics().jupiterFailures).toBe(2);
  });

  it('when Jupiter misses a batch its last volume is shown a little longer — each window by Jupiter’s own rule, ten minutes at most — and the price stays current', async () => {
    const r = rig();
    r.plain(X);
    await r.one(X);
    r.jupiter.failWith = new Error('jupiter down');

    r.clock.t = T0 + 55_000;
    r.onchain.set(X, { priceUsd: 100.3, volume24hUsd: 10_000, change24hPct: 2.6, reserveUsd: 50_000, lastTradeAt: TRADED });
    expect(await r.one(X)).toMatchObject({ source: COINGECKO_MARKET_ID, capturedAt: T0 + 55_000, priceUsd: 100.3, volume: { '5m': 7, '1h': 77, '24h': 7_777 }, volumeOrigin: { token: { source: JUPITER_MARKET_ID, fetchedAt: T0, updatedAt: T0 - 30_000, carried: true } } });
    expect(r.provider.diagnostics().volume).toMatchObject({ tokenWide: 0, carried: 1 });

    // Jupiter's update is now older than five minutes: its 5M figure no longer describes the last five minutes.
    r.clock.t = T0 + 5 * M;
    expect(await r.one(X)).toMatchObject({ volume: { '5m': null, '1h': 77, '24h': 7_777 }, volumeStale: ['5m'], volumeOrigin: { token: { carried: true } } });

    r.clock.t = T0 + PRIMARY_RULES.volumeCarryMs + 1_000;
    expect(await r.one(X)).toMatchObject({ priceUsd: 100.3, volume: { '5m': null, '1h': null, '6h': null, '24h': null }, volumeOrigin: { token: null } });

    // Jupiter answers again: its figures, as fetched.
    r.jupiter.failWith = null;
    r.clock.t += 55_000;
    expect(await r.one(X)).toMatchObject({ volume: { '5m': 7, '1h': 77 }, volumeOrigin: { token: { carried: false } } });
  });

  it('a 429 from Jupiter is passed on even when CoinGecko priced every token, so the schedule honours the pause', async () => {
    const r = rig();
    r.plain(X);
    const limited = new RateLimitedError('jupiter', 60_000);
    r.jupiter.failWith = limited;
    const err = await r.provider.getTokenStats([X]).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PartialTokenStatsError);
    expect((err as PartialTokenStatsError).rows.map((s) => [s.mint, s.source])).toEqual([[X, COINGECKO_MARKET_ID]]);
    expect((err as PartialTokenStatsError).failed).toEqual([]);
    expect((err as PartialTokenStatsError).cause).toBe(limited);
  });

  it('with CoinGecko down everything is served by Jupiter, exactly as before', async () => {
    const r = rig();
    r.healthy(X);
    r.healthy(Y);
    r.fail.price = new Error('boom');
    const rows = await r.provider.getTokenStats([X, Y]);
    expect(rows.map((s) => [s.source, s.fallback, s.priceUsd])).toEqual([[JUPITER_MARKET_ID, 'coingecko_unavailable', 99.5], [JUPITER_MARKET_ID, 'coingecko_unavailable', 99.5]]);
    expect(r.calls.coin).toEqual([]); // no second CoinGecko call into an outage
    expect(r.provider.diagnostics()).toMatchObject({ coingeckoFailures: 1, lastCoinGeckoFailure: { at: T0, error: 'boom' }, bySource: { coingecko: 0, jupiter: 2 } });
  });

  it('lists the tokens CoinGecko reports trading, busiest first, for the pool collector', async () => {
    const r = rig();
    r.healthy(X, 5_000);
    r.healthy(Y, 80_000);
    r.onchain.set(U, { priceUsd: null, volume24hUsd: 999_999, change24hPct: null, reserveUsd: null, lastTradeAt: TRADED });
    await r.provider.getTokenStats([X, Y, U]);
    expect(r.provider.tradedTokens()).toEqual([Y, X]);
  });
});

// ---- Schedule, storage and switching back -----------------------------------------------

/** A scripted two-source provider (the composite's contract), for the schedule and API tests. */
class ScriptedPrimary implements TokenMarketProvider {
  readonly id = COINGECKO_MARKET_ID;
  readonly label = 'scripted';
  readonly batchSize = 100;
  rows = new Map<string, TokenMarketStats>();
  calls = 0;
  failing: { mints: string[]; cause: unknown } | null = null;
  async getTokenStats(mints: string[]) {
    this.calls++;
    const answered = mints.filter((m) => !this.failing?.mints.includes(m)).flatMap((m) => (this.rows.has(m) ? [this.rows.get(m)!] : []));
    if (this.failing) throw new PartialTokenStatsError(answered, mints.filter((m) => this.failing!.mints.includes(m)), this.failing.cause);
    return answered;
  }
}

/** A CoinGecko-priced snapshot: Jupiter's token-wide windows, the covered pools' sum at 15M / 30M. */
const gecko = (mint: string, price: number, over: Partial<TokenMarketStats> = {}): TokenMarketStats => ({
  mint,
  capturedAt: T0,
  providerUpdatedAt: null,
  priceUsd: price,
  liquidityUsd: 50_000,
  volume: { '5m': 7, '15m': 30, '30m': 60, '1h': 77, '6h': 777, '24h': 7_777 },
  priceChange: { ...every(null), '24h': 2.5 },
  source: COINGECKO_MARKET_ID,
  sampledChanges: [...COINGECKO_SAMPLED_CHANGES],
  volumeOrigin: { token: { source: JUPITER_MARKET_ID, fetchedAt: T0, updatedAt: T0 - M, carried: false }, poolsIssue: null },
  coverage: { pools: 2, share: 0.99, tokenVolume24h: 10_000, asOf: T0 - M },
  ...over,
});
const jup = (mint: string, price: number, fallback: TokenFallbackReason, over: Partial<TokenMarketStats> = {}): TokenMarketStats => ({
  mint,
  capturedAt: T0,
  providerUpdatedAt: T0,
  priceUsd: price,
  liquidityUsd: 10_000,
  volume: { '5m': 7, '15m': null, '30m': null, '1h': 77, '6h': 777, '24h': 7_777 },
  priceChange: { '5m': 0.4, '15m': null, '30m': null, '1h': 1.1, '6h': null, '24h': 3 },
  source: JUPITER_MARKET_ID,
  fallback,
  sampledChanges: [...JUPITER_SAMPLED_CHANGES],
  ...over,
});
const held = (core: ReturnType<typeof liveCore>, mint: string) => core.snapshot({ tf: '1h', tokens: [mint], assets: [], mode: 'visible' }).tokens[mint]!;

describe('token schedule under the CoinGecko provider', () => {
  it('computes the short price changes from Solume’s own samples for a CoinGecko token, and only 15M / 30M for a Jupiter one', async () => {
    let t = T0;
    const tokens = new ScriptedPrimary();
    const core = liveCore({ tokens, provider: 'coingecko', now: () => t });
    const price = (i: number) => 100 * (1 + i / 1000);
    for (let i = 0; i <= 16; i++) {
      tokens.rows.set(X, gecko(X, price(i)));
      tokens.rows.set(Y, jup(Y, price(i), 'thin_liquidity'));
      await core.refreshTokens([X, Y]);
      t += M;
    }
    const x = held(core, X).stats!;
    const y = held(core, Y).stats!;
    // CoinGecko token: 5M and 15M from the samples (two observed prices), the 24H figure CoinGecko's own, 1H / 6H not
    // available until an hour / six hours of samples exist (never a guess).
    expect(x.priceChange['5m']).toBeCloseTo((price(16) / price(11) - 1) * 100, 10);
    expect(x.priceChange['15m']).toBeCloseTo((price(16) / price(1) - 1) * 100, 10);
    expect(x.changeWindows?.['5m']).toEqual({ start: T0 + 11 * M, end: T0 + 16 * M });
    expect([x.priceChange['1h'], x.priceChange['6h'], x.priceChange['24h']]).toEqual([null, null, 2.5]);
    // Jupiter token: Jupiter's own 5M / 1H / 24H untouched; 15M sampled, as it always was.
    expect([y.priceChange['5m'], y.priceChange['1h'], y.priceChange['24h']]).toEqual([0.4, 1.1, 3]);
    expect(y.priceChange['15m']).toBeCloseTo((price(16) / price(1) - 1) * 100, 10);
    expect(y.changeWindows?.['5m']).toBeUndefined();
    // Neither sampled figure is persisted (they are rebuilt from the samples).
    for (const row of core.scheduler.takeDirty()) for (const tf of row.stats!.sampledChanges ?? []) expect(row.stats!.priceChange[tf]).toBeNull();
  });

  it('stores what one source answered when the other fails; the rest keep their last snapshot and are retried', async () => {
    let t = T0;
    const tokens = new ScriptedPrimary();
    const core = liveCore({ tokens, provider: 'coingecko', now: () => t });
    tokens.rows.set(X, gecko(X, 100));
    tokens.rows.set(Y, jup(Y, 50, 'no_price'));
    await core.refreshTokens([X, Y]);
    expect([held(core, X).at, held(core, Y).at]).toEqual([T0, T0]);

    t = T0 + M;
    tokens.rows.set(X, gecko(X, 101));
    tokens.rows.set(Y, jup(Y, 51, 'no_price'));
    tokens.failing = { mints: [Y], cause: new Error('jupiter down') };
    await core.refreshTokens([X, Y]);
    expect(held(core, X)).toMatchObject({ at: T0 + M, stats: { priceUsd: 101 } });
    expect(held(core, Y)).toMatchObject({ at: T0, stats: { priceUsd: 50, source: JUPITER_MARKET_ID } }); // not blanked, not updated
    expect(core.scheduler.diagnostics()).toMatchObject({ failures: 1, lastFailure: { error: 'jupiter down' } });

    tokens.failing = null;
    t = T0 + M + 31_000; // the 30-second retry
    await core.refreshTokens([Y]);
    expect(held(core, Y)).toMatchObject({ at: t, stats: { priceUsd: 51 } });
  });

  it('a 429 from the failing source pauses the schedule instead of retrying into it', async () => {
    let t = T0;
    const tokens = new ScriptedPrimary();
    const core = liveCore({ tokens, provider: 'coingecko', now: () => t });
    tokens.rows.set(X, gecko(X, 100));
    tokens.rows.set(Y, jup(Y, 50, 'no_price'));
    tokens.failing = { mints: [Y], cause: new RateLimitedError('jupiter', 60_000) };
    await core.refreshTokens([X, Y]);
    expect(held(core, X).stats).toMatchObject({ priceUsd: 100 }); // CoinGecko's answer is kept
    const calls = tokens.calls;
    tokens.failing = null;
    t = T0 + 30_000;
    await core.refreshTokens([X, Y]);
    expect(tokens.calls).toBe(calls); // paused
    t = T0 + 61_000;
    await core.refreshTokens([X, Y]);
    expect(tokens.calls).toBeGreaterThan(calls);
    expect(held(core, Y).stats).toMatchObject({ priceUsd: 50 });
  });

  it('a 429 that left no token unanswered still stores the rows and pauses the schedule', async () => {
    let t = T0;
    const tokens = new ScriptedPrimary();
    const core = liveCore({ tokens, provider: 'coingecko', now: () => t });
    tokens.rows.set(X, gecko(X, 100));
    tokens.failing = { mints: [], cause: new RateLimitedError('jupiter', 60_000) };
    await core.refreshTokens([X]);
    expect(held(core, X)).toMatchObject({ at: T0, stats: { priceUsd: 100, source: COINGECKO_MARKET_ID } });
    const calls = tokens.calls;
    tokens.failing = null;
    t = T0 + 56_000; // its next refresh is due, but the pause holds
    await core.refreshTokens([X]);
    expect(tokens.calls).toBe(calls);
    t = T0 + 61_000;
    await core.refreshTokens([X]);
    expect(tokens.calls).toBe(calls + 1);
  });

  it('has Jupiter’s cadence and limiter, and cannot be built without the CoinGecko client', () => {
    expect(TOKEN_SCHEDULES.coingecko).toEqual(TOKEN_SCHEDULES.jupiter);
    expect(() => createTokenScheduler({ tokenMarketProvider: 'coingecko', gmgnApiKey: null, jupiterApiKey: null }, { http: createHttpClient(silentLogger, async () => new Response('{}'), async () => undefined), store: new Map(), log: silentLogger, now: () => T0 })).toThrow(/needs the CoinGecko client/);
  });
});

describe('storage and switching back to Jupiter', () => {
  async function seedAssets() {
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(X, 'XXX'), rwaAsset(Y, 'YYY')])] }));
  }

  it('each stored snapshot keeps the source that served it; Jupiter never loads a CoinGecko row as its own', async () => {
    await seedAssets();
    await persistTokenSnapshots(env.DB, [{ mint: X, stats: gecko(X, 100), at: T0, nextAt: T0 + 55_000 }, { mint: Y, stats: jup(Y, 50, 'thin_liquidity'), at: T0, nextAt: T0 + 55_000 }], COINGECKO_MARKET_ID);
    const both = await loadTokenSnapshots(env.DB, tokenMarketSources('coingecko'));
    expect(both.map((r) => [r.mint, r.stats?.source, r.stats?.priceUsd]).sort()).toEqual([[X, COINGECKO_MARKET_ID, 100], [Y, JUPITER_MARKET_ID, 50]].sort());
    // The CoinGecko-priced row holds all six windows (Jupiter's four, the covered pools' two); the Jupiter row has none at 15M / 30M.
    expect(both.find((r) => r.mint === X)!.stats!.volume).toEqual({ '5m': 7, '15m': 30, '30m': 60, '1h': 77, '6h': 777, '24h': 7_777 });
    expect(both.find((r) => r.mint === Y)!.stats!.volume['15m']).toBeNull();

    // TOKEN_MARKET_PROVIDER=jupiter: only Jupiter's own rows are restored; the CoinGecko-served token is fetched afresh.
    expect((await loadTokenSnapshots(env.DB, tokenMarketSources('jupiter'))).map((r) => r.mint)).toEqual([Y]);
    expect(await loadTokenSnapshots(env.DB, [])).toEqual([]);
  });

  it('the provider list, sources and fallback are declared in one place', () => {
    expect(TOKEN_MARKET_PROVIDERS).toEqual(['gmgn', 'jupiter', 'coingecko']);
    expect(TOKEN_MARKET_FALLBACK).toEqual({ gmgn: null, jupiter: null, coingecko: 'jupiter' });
    expect(tokenMarketSources('coingecko')).toEqual([COINGECKO_MARKET_ID, JUPITER_MARKET_ID]);
    expect(tokenMarketSources('jupiter')).toEqual([JUPITER_MARKET_ID]);
    expect(TOKEN_MARKET_INFO.coingecko.source).toBe(COINGECKO_MARKET_ID);
  });

  it('configuration: CoinGecko needs its key; without it (or with the variable set back) Solume runs on Jupiter', () => {
    expect(effectiveTokenMarketProvider('coingecko', 'CG-key')).toBe('coingecko');
    expect(effectiveTokenMarketProvider('CoinGecko ', 'CG-key')).toBe('coingecko');
    expect(effectiveTokenMarketProvider('coingecko', null)).toBe('jupiter');
    expect(effectiveTokenMarketProvider('jupiter', 'CG-key')).toBe('jupiter');
    expect(effectiveTokenMarketProvider(undefined, 'CG-key')).toBe('jupiter');
    expect(() => effectiveTokenMarketProvider('coingeko', 'CG-key')).toThrow();

    const config = (vars: Record<string, string>) => loadConfig({ ...env, COINGECKO_API_KEY: '', MARKET_ACTIVITY: 'off', TOKEN_MARKET_PROVIDER: 'jupiter', ...vars } as unknown as Env);
    const pick = (vars: Record<string, string>) => {
      const c = config(vars);
      return [c.tokenMarketProvider, c.activityCollector, c.marketActivity];
    };
    expect(pick({})).toEqual(['jupiter', false, false]);
    expect(pick({ COINGECKO_API_KEY: 'k' })).toEqual(['jupiter', false, false]); // a key alone switches nothing on
    expect(pick({ TOKEN_MARKET_PROVIDER: 'coingecko' })).toEqual(['jupiter', false, false]); // no key: Jupiter, no collector
    expect(pick({ TOKEN_MARKET_PROVIDER: 'coingecko', COINGECKO_API_KEY: 'k' })).toEqual(['coingecko', true, false]); // the provider without the panel
    expect(pick({ TOKEN_MARKET_PROVIDER: 'coingecko', COINGECKO_API_KEY: 'k', MARKET_ACTIVITY: 'on' })).toEqual(['coingecko', true, true]);
    expect(pick({ COINGECKO_API_KEY: 'k', MARKET_ACTIVITY: 'on' })).toEqual(['jupiter', true, true]); // the panel without the provider
  });
});

describe('the SOL/USD reference under the CoinGecko provider', () => {
  const live = (stats: Partial<TokenMarketStats>) => ({ tokens: { [WSOL_MINT]: { at: T0, source: COINGECKO_MARKET_ID, freshUntil: T0 + 100_000, stats: { mint: WSOL_MINT, priceUsd: 55, ...stats } } } }) as unknown as LiveResponse;

  it('names the source that priced SOL — Jupiter when CoinGecko’s price could not stand — with that source’s own time', () => {
    // Priced by CoinGecko: the price's own time is the trade it comes from.
    expect(solReferenceOf(live({ source: COINGECKO_MARKET_ID, providerUpdatedAt: TRADED }))).toEqual({ priceUsd: 55, at: T0, sourceAt: TRADED, freshUntil: T0 + 100_000, source: COINGECKO_MARKET_ID });
    // Priced by Jupiter (the fallback) under the same provider: never labelled CoinGecko.
    expect(solReferenceOf(live({ source: JUPITER_MARKET_ID, fallback: 'stale_price', providerUpdatedAt: T0 - 1_000 }))).toEqual({ priceUsd: 55, at: T0, sourceAt: T0 - 1_000, freshUntil: T0 + 100_000, source: JUPITER_MARKET_ID });
    // A snapshot that names no source (a single-source provider): the schedule's provider.
    expect(solReferenceOf(live({ providerUpdatedAt: null }))?.source).toBe(COINGECKO_MARKET_ID);
  });

  it('wrapped SOL priced from a trade made hours ago goes to Jupiter like any other token', async () => {
    const r = rig();
    r.healthy(X);
    r.onchain.set(X, { priceUsd: 200, volume24hUsd: 10_000, change24hPct: 2.5, reserveUsd: 5_000_000, lastTradeAt: T0 - 13 * 3_600_000 });
    expect(await r.one(X)).toMatchObject({ source: JUPITER_MARKET_ID, fallback: 'stale_price', priceUsd: r.jupiter.stats.get(X)!.priceUsd });
  });
});

describe('API under the CoinGecko provider: each asset names the source of its price and of its volume', () => {
  const VARS = { TOKEN_MARKET_PROVIDER: 'coingecko', COINGECKO_API_KEY: 'CG-test-key-never-logged', LIVE_DEX_SCOPE: 'tracked' };

  async function seed() {
    const now = Date.now();
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(X, 'XXX'), rwaAsset(Y, 'YYY'), rwaAsset(U, 'UUU')])] }));
    const tokens = new ScriptedPrimary();
    tokens.rows.set(X, gecko(X, 100, { capturedAt: now, volumeOrigin: { token: { source: JUPITER_MARKET_ID, fetchedAt: now, updatedAt: now - 20_000, carried: false }, poolsIssue: null }, coverage: { pools: 2, share: 0.99, tokenVolume24h: 10_000, asOf: now - M } }));
    tokens.rows.set(Y, jup(Y, 50, 'thin_liquidity', { capturedAt: now, providerUpdatedAt: now }));
    // Priced by CoinGecko, but Jupiter gave no volume and its pools are not collected yet.
    const { coverage: _none, ...bare } = gecko(U, 10, { capturedAt: now, volume: every(null), volumeOrigin: { token: null, poolsIssue: 'pools_pending' } });
    tokens.rows.set(U, bare);
    return { now, core: liveCore({ tokens, provider: 'coingecko', now: () => now }) };
  }

  it('/api/config names the provider and its fallback; without the key it is Jupiter’s configuration, unchanged', async () => {
    const { core } = await seed();
    const on = await testApp(core, VARS)<AppConfigResponse>('/api/config');
    expect(on.tokenMarket).toEqual({ provider: 'coingecko', label: 'CoinGecko', timeframes: [...TIMEFRAMES], changeTimeframes: [...TIMEFRAMES], fallback: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'] } });
    const jupiterOnly = await testApp(liveCore({}), { LIVE_DEX_SCOPE: 'tracked' })<AppConfigResponse>('/api/config');
    const keyless = await testApp(liveCore({}), { ...VARS, COINGECKO_API_KEY: '' })<AppConfigResponse>('/api/config');
    expect(keyless).toEqual(jupiterOnly);
    expect(jupiterOnly.tokenMarket).toMatchObject({ provider: 'jupiter' });
    expect(jupiterOnly.tokenMarket && 'fallback' in jupiterOnly.tokenMarket).toBe(false);
  });

  it('price source and volume source are named per asset and timeframe, with their times; a missing figure says why', async () => {
    const { now, core } = await seed();
    const api = testApp(core, VARS);
    const items = async (tf: Timeframe) => (await api<AssetListResponse>(`/api/assets?timeframe=${tf}&markets=all`)).items;
    const h1 = await items('1h');
    const x = h1.find((a) => a.mint === X)!;
    const y = h1.find((a) => a.mint === Y)!;
    // 1H: CoinGecko's price; the volume is Jupiter's token-wide window, with Solume's fetch time and Jupiter's update time.
    expect(x).toMatchObject({ priceUsd: 100, volume: 77, volumeIssue: null, headlineSource: { id: 'coingecko', label: 'CoinGecko', fallback: null }, headlineSourceAt: null, volumeSource: { id: 'jupiter', label: 'Jupiter', kind: 'token', at: now, sourceAt: now - 20_000 }, volumeCoverage: null });
    expect('carried' in x.volumeSource!).toBe(false);
    expect(y).toMatchObject({ priceUsd: 50, volume: 77, volumeIssue: null, headlineSource: { id: 'jupiter', label: 'Jupiter', fallback: 'thin_liquidity' }, volumeSource: { id: 'jupiter', label: 'Jupiter', kind: 'token', at: now, sourceAt: now }, volumeCoverage: null });
    expect(h1.find((a) => a.mint === U)).toMatchObject({ priceUsd: 10, volume: null, volumeIssue: 'source_unavailable', headlineSource: { id: 'coingecko' }, volumeSource: { id: 'jupiter', kind: 'token', at: null, sourceAt: null } });

    const m15 = await items('15m');
    // 15M: the covered pools' sum for a CoinGecko-priced asset, with its coverage; Jupiter has no such window, and the
    // asset says so rather than showing a dash without a reason.
    expect(m15.find((a) => a.mint === X)).toMatchObject({ volume: 30, volumeIssue: null, volumeSource: { id: 'coingecko', label: 'CoinGecko', kind: 'pools', at: now - M, sourceAt: null }, volumeCoverage: { pools: 2, share: 0.99, asOf: now - M } });
    expect(m15.find((a) => a.mint === Y)).toMatchObject({ volume: null, volumeIssue: 'no_window', volumeSource: null, volumeCoverage: null });
    expect(m15.find((a) => a.mint === U)).toMatchObject({ volume: null, volumeIssue: 'pools_pending', volumeSource: { id: 'coingecko', kind: 'pools', at: null }, volumeCoverage: null });
  });

  it('a figure Jupiter did not refresh says so', async () => {
    const { now, core } = await seed();
    const tokens = new ScriptedPrimary();
    tokens.rows.set(X, gecko(X, 100, { capturedAt: now, volumeOrigin: { token: { source: JUPITER_MARKET_ID, fetchedAt: now - 2 * M, updatedAt: now - 3 * M, carried: true }, poolsIssue: null } }));
    void core;
    const item = (await testApp(liveCore({ tokens, provider: 'coingecko', now: () => now }), VARS)<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((a) => a.mint === X)!;
    expect(item.volumeSource).toEqual({ id: 'jupiter', label: 'Jupiter', kind: 'token', at: now - 2 * M, sourceAt: now - 3 * M, carried: true });
  });

  it('under Jupiter the items carry neither field (the response is what it was)', async () => {
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(X, 'XXX')])] }));
    const tokens = new FakeTokenProvider();
    tokens.set(X, { '1h': 60, '24h': 900 }, 110);
    const item = (await testApp(liveCore({ tokens }), { LIVE_DEX_SCOPE: 'tracked' })<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.find((a) => a.mint === X)!;
    expect(item.priceUsd).toBe(110);
    expect('headlineSource' in item).toBe(false);
    expect('volumeSource' in item).toBe(false);
    expect('volumeCoverage' in item).toBe(false);
  });
});
