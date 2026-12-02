/**
 * Badge API (GET /api/badge/v1/*): the compact view of Markets the Solana Breakpoint badge app reads.
 *
 * It must be the web API's own data — same assets, order, figures, freshness and LP Scores — in a body a badge can
 * receive (under 3 KB, small numbers, pages), without an upstream call or a D1 write, behind the existing protections.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, PoolView } from '../src/shared/api-types';
import {
  BADGE_API_VERSION,
  BADGE_ASSET_FLAG,
  BADGE_HEADLINE,
  BADGE_LP_STATE,
  BADGE_MAX_BYTES,
  BADGE_NO_SCORE,
  BADGE_PAGE,
  BADGE_POOL_FLAG,
  BADGE_REFRESH_SECONDS,
  BADGE_SORTS,
  BADGE_SORT_CODES,
  badgeAge,
  badgeBytes,
  badgeNumber,
  badgeText,
  type BadgeAssetResponse,
  type BadgeMarketsResponse,
  type BadgePoolRow,
} from '../src/shared/badge';
import { TIMEFRAMES } from '../src/shared/domain';
import { WSOL_MINT } from '../src/shared/eligibility';
import { gmgnTokenLink, nativePoolLink } from '../src/shared/pools';
import { BADGE_HEAVY_PATH, CACHE_HEADER, REFRESH_HEADER, cacheKeyUrl, CACHE_PARAMS, createApp, rateLimitBucket } from '../src/worker/api/app';
import { fit } from '../src/worker/api/badge';
import { BADGE_KEY_URL, createBadgeVerifier } from '../src/worker/api/badge-auth';
import type { Env } from '../src/worker/env';
import { persistLiveUniverse } from '../src/worker/services/live-persist';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, WSOL, addr, dexApis, historyBuckets, liveCore, market, meteoraPoolJson, pool, raydiumPoolJson, resetDb, rwaAsset, staticSource, testApp, testContext, type DexApiScript } from './helpers';
import proRaw from './fixtures/meteora-dlmm-pro-pool.json';
import marketsFixture from './fixtures/badge-markets-v1.json';
import assetFixture from './fixtures/badge-asset-v1.json';

beforeEach(resetDb);

const ALPHA = addr('badge-alpha');
const BRAVO = addr('badge-bravo');
const CHARLIE = addr('badge-charlie');
const DELTA = addr('badge-delta');
const LONG = addr('badge-long-symbol');
const QUIET = addr('badge-quiet'); // trades, but has no pool
const RAYONLY = addr('badge-raydium-only'); // its only pool is on Raydium
const REJECTED = addr('badge-rejected');

const A_SOL = addr('badge-a-dlmm-sol');
const A_USDC = addr('badge-a-dlmm-usdc');
const A_DAMM = addr('badge-a-damm-usdc');
const A_PRO = addr('badge-a-pro-sol');
const A_DUST = addr('badge-a-dust-usdc');
const B_USDC = addr('badge-b-dlmm-usdc');
const C_SOL = addr('badge-c-dlmm-sol');
const D_USDC = addr('badge-d-dlmm-usdc');
const L_USDC = addr('badge-l-dlmm-usdc');
const R_RAY = addr('badge-r-raydium');

/** A fixed instant for the scenarios whose output is compared byte for byte (2026-12-01T12:00:00Z). */
const FIXED = Date.UTC(2026, 11, 1, 12, 0, 0);

async function seed(opts: { now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  const ctx = testContext({
    now,
    sources: [
      staticSource('rwa:issuer', 'first_party', [
        rwaAsset(ALPHA, 'ALPHAx', { name: 'Alpha Industries xStock' }),
        rwaAsset(BRAVO, 'BRAVO', { assetType: 'etf' }),
        rwaAsset(CHARLIE, 'CHARLIE', { assetType: 'private_equity' }),
        rwaAsset(DELTA, 'DELTA'),
        rwaAsset(LONG, 'POLYMARKETX', { name: 'Polymärket — a name far longer than the forty characters a badge keeps of it' }),
        rwaAsset(QUIET, 'QUIET'),
        rwaAsset(RAYONLY, 'RAYONLY'),
      ]),
    ],
  });
  await syncRwaSources(ctx);
  const m = (v1h: number, v24h: number, liquidityUsd: number) => market({ '1h': v1h, '24h': v24h }, { liquidityUsd });
  const usdc = { mint: USDC, symbol: 'USDC' };
  const sol = { mint: WSOL, symbol: 'SOL' };
  await ingestPools(
    ctx,
    [
      pool(A_SOL, { mint: ALPHA, symbol: 'ALPHAx' }, sol, 'meteora', m(5_000, 60_000, 40_000)),
      pool(A_USDC, { mint: ALPHA, symbol: 'ALPHAx' }, usdc, 'meteora', m(3_000, 30_000, 100_000)),
      pool(A_DAMM, { mint: ALPHA, symbol: 'ALPHAx' }, usdc, 'meteora-damm-v2', m(800, 9_000, 20_000)),
      pool(A_PRO, sol, { mint: ALPHA, symbol: 'ALPHAx' }, 'meteora-dlmm-pro', m(2_000, 10_000, 10_000)),
      pool(A_DUST, { mint: ALPHA, symbol: 'ALPHAx' }, usdc, 'meteora', m(5, 40, 50)),
      pool(B_USDC, { mint: BRAVO, symbol: 'BRAVO' }, usdc, 'meteora', m(9_000, 80_000, 30_000)),
      pool(C_SOL, { mint: CHARLIE, symbol: 'CHARLIE' }, sol, 'meteora', m(7_000, 20_000, 5_000)),
      pool(D_USDC, { mint: DELTA, symbol: 'DELTA' }, usdc, 'meteora', m(100, 1_000, 900_000)),
      pool(L_USDC, { mint: LONG, symbol: 'POLYMARKETX' }, usdc, 'meteora', m(400, 4_000, 60_000)),
      pool(R_RAY, { mint: RAYONLY, symbol: 'RAYONLY' }, usdc, 'raydium-clmm', m(50_000, 500_000, 100_000)),
    ],
    { via: 'reconciliation' },
  );
  await recomputeSummaries(ctx, [ALPHA, BRAVO, CHARLIE, DELTA, LONG, QUIET, RAYONLY]);
  const tokens = new FakeTokenProvider();
  tokens.set(ALPHA, { '5m': 4_000, '1h': 50_000, '6h': 300_000, '24h': 1_299_469.4124597772 }, 421.1999796383827, { '5m': 0.01, '1h': -0.6770134543744185, '6h': 1.5, '24h': 12.3456789 });
  tokens.set(BRAVO, { '1h': 40_000, '24h': 400_000 }, 0.012345678, { '1h': 0.001, '24h': -150.25 });
  tokens.set(CHARLIE, { '1h': 30_000, '24h': 300_000 }, 12_345.678, { '1h': 2.5 });
  tokens.set(DELTA, { '1h': 20_000, '24h': 200_000 }, 1.0004);
  tokens.set(LONG, { '1h': 10_000, '24h': 100_000 }, 7.5, { '1h': 0 });
  tokens.set(QUIET, { '1h': 900_000, '24h': 9_000_000 }, 3);
  tokens.set(RAYONLY, { '1h': 800_000, '24h': 8_000_000 }, 4);
  tokens.set(WSOL_MINT, { '5m': 1e6, '1h': 1e7 }, 142.31);
  await refreshTokenMarkets(ctx, tokens, 2);
  const dlmm = (address: string, x: string, sym: string, y: string, ySym: string, v1h: number, v24h: number, tvl: number, binStep: number, baseFeePct: number) =>
    meteoraPoolJson({ address, x, xSymbol: sym, y, ySymbol: ySym, volume: { '1h': v1h, '24h': v24h }, tvl, binStep, baseFeePct });
  const proToken = { ...proRaw.token_y, address: ALPHA, symbol: 'ALPHAx', name: 'ALPHAx' };
  const pro = { ...proRaw, address: A_PRO, token_x: { ...proRaw.token_x, address: WSOL }, token_y: proToken, name: 'SOL-ALPHAx', tvl: 10_000, volume: { ...proRaw.volume, '1h': 2_000, '24h': 10_000 }, fees: { ...proRaw.fees, '1h': 2, '24h': 10 }, limit_order_fees: { ...proRaw.limit_order_fees, '1h': 0.5, '24h': 1 } };
  const calls: string[] = [];
  const script: DexApiScript = {
    dlmm: {
      [ALPHA]: [dlmm(A_SOL, ALPHA, 'ALPHAx', WSOL, 'SOL', 5_000, 60_000, 40_000, 20, 0.2), dlmm(A_USDC, ALPHA, 'ALPHAx', USDC, 'USDC', 3_000, 30_000, 100_000, 10, 0.1), dlmm(A_DUST, ALPHA, 'ALPHAx', USDC, 'USDC', 5, 40, 50, 200, 0.8)],
      [BRAVO]: [dlmm(B_USDC, BRAVO, 'BRAVO', USDC, 'USDC', 9_000, 80_000, 30_000, 4, 0.04)],
      [CHARLIE]: [dlmm(C_SOL, CHARLIE, 'CHARLIE', WSOL, 'SOL', 7_000, 20_000, 5_000, 80, 0.25)],
      [DELTA]: [dlmm(D_USDC, DELTA, 'DELTA', USDC, 'USDC', 100, 1_000, 900_000, 1, 0.01)],
      [LONG]: [dlmm(L_USDC, LONG, 'POLYMARKETX', USDC, 'USDC', 400, 4_000, 60_000, 25, 0.25)],
    },
    // A fixed-fee DAMM v2 pool whose 1H fee figure Meteora leaves out: Solume shows its ≈ estimate (volume × rate × LP share).
    damm: { [ALPHA]: [meteoraPoolJson({ address: A_DAMM, x: ALPHA, xSymbol: 'ALPHAx', y: USDC, ySymbol: 'USDC', volume: { '1h': 800, '24h': 9_000 }, tvl: 20_000, baseFeePct: 0.25, damm: { dynamic: false }, omitFees: ['1h'], protocolFees: { '24h': 5.625 } })] },
    pro: { [ALPHA]: [pro] },
    raydium: [raydiumPoolJson({ id: R_RAY, mintA: RAYONLY, symA: 'RAYONLY', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 500_000 })],
    history: Object.fromEntries([A_SOL, A_USDC, A_DAMM, A_PRO, B_USDC, C_SOL].map((a) => [a, historyBuckets(now(), { volume: 100, fees: 0.5 })])),
  };
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), now });
  core.scheduler.pin(WSOL_MINT, { filler: true });
  return { ctx, api: testApp(core), core, calls, script, tokens };
}

/** Every number is one a badge holds exactly enough: a 32-bit integer, or a figure of at most seven significant digits. */
function assertBadgeNumbers(value: unknown, path = '$'): void {
  if (typeof value === 'number') {
    expect(Number.isFinite(value), path).toBe(true);
    if (!(Number.isInteger(value) && Math.abs(value) < 2 ** 31)) expect(Number(value.toPrecision(7)), `${path} = ${value}`).toBe(value);
  } else if (Array.isArray(value)) value.forEach((v, i) => assertBadgeNumbers(v, `${path}[${i}]`));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) assertBadgeNumbers(v, `${path}.${k}`);
}

describe('GET /api/badge/v1/markets', () => {
  it('is the web list, projected: same assets, order and figures for every sort and timeframe', async () => {
    const { api, core } = await seed({ now: () => FIXED });
    await api('/api/badge/v1/markets'); // the central jobs ran once (harness)
    core.autoRefresh = false;
    for (const tf of TIMEFRAMES) {
      for (const s of BADGE_SORT_CODES) {
        const web = await api<AssetListResponse>(`/api/assets?timeframe=${tf}&sort=${BADGE_SORTS[s]}&dex=meteora&limit=8`);
        const badge = await api<BadgeMarketsResponse>(`/api/badge/v1/markets?tf=${tf}&s=${s}`);
        const label = `${tf} ${s}`;
        expect(badge.rows.map((r) => r[1]), label).toEqual(web.items.map((a) => a.mint));
        expect(badge.total, label).toBe(web.total);
        const t = web.generatedAt;
        for (const [i, a] of web.items.entries()) {
          const [symbol, , price, change, volume, lpSol, lpUsdc, metric, status, age, freshFor] = badge.rows[i]!;
          expect(symbol, label).toBe(badgeText(a.symbol, 10));
          expect(price, label).toBe(badgeNumber(a.priceUsd, 7));
          expect(change, label).toBe(a.priceChange === null ? null : Math.abs(a.priceChange) >= 100 ? badgeNumber(a.priceChange) : Number(a.priceChange.toFixed(4)));
          expect(volume, label).toBe(badgeNumber(a.volume));
          expect(lpSol, label).toBe(a.bestLpSol?.lp.score ?? null);
          expect(lpUsdc, label).toBe(a.bestLpUsdc?.lp.score ?? null);
          expect(metric, label).toBe(s === 'pvs' ? badgeNumber(a.solPoolVolume) : s === 'pvu' ? badgeNumber(a.usdcPoolVolume) : s === 'vts' ? badgeNumber(a.solVolTvl, 4) : s === 'vtu' ? badgeNumber(a.usdcVolTvl, 4) : null);
          expect(status, label).toBe(BADGE_HEADLINE[a.headlineStatus]);
          expect(age, label).toBe(badgeAge(a.headlineAt, t));
          expect(freshFor, label).toBe(Math.round((a.headlineFreshUntil! - t) / 1000));
        }
        expect(badge.sol?.[0], label).toBe(badgeNumber(web.solReference!.priceUsd, 7));
        expect(badge.lp[0], label).toBe(web.lpReadyByVenue['meteora'] ? 1 : 0);
        expect(badge.lp[3], label).toBe(web.lpUniverseByVenue['meteora'] ?? 0);
      }
    }
  });

  it('lists verified assets with a Meteora pool only; a page is one small, badge-safe body', async () => {
    const { api } = await seed();
    const res = await api<BadgeMarketsResponse>('/api/badge/v1/markets');
    // Defaults: 1H, by token volume, one screen. QUIET (no pool) and RAYONLY (no Meteora pool) are not Markets of the badge.
    expect(res).toMatchObject({ v: BADGE_API_VERSION, tf: '1h', s: 'vol', o: 0, total: 5, r: BADGE_REFRESH_SECONDS, tv: 1, tc: 1 });
    expect(res.rows.map((r) => r[0])).toEqual(['ALPHAx', 'BRAVO', 'CHARLIE', 'DELTA', 'POLYMARKET']); // symbols cut at 10 characters
    expect(Object.keys(res).sort()).toEqual(['lp', 'o', 'r', 'rows', 's', 'sol', 't', 'tc', 'tf', 'total', 'tv', 'v']);
    for (const row of res.rows) expect(row).toHaveLength(13);
    // One clock value, in unix seconds; everything else is an age relative to it.
    expect(Math.abs(res.t - Date.now() / 1000)).toBeLessThan(120);
    expect(res.sol).toEqual([142.31, expect.any(Number), expect.any(Number)]);
    expect(res.sol![2]).toBeGreaterThan(0);
    expect(res.lp).toEqual([1, BADGE_LP_STATE.ranked, expect.any(Number), expect.any(Number)]);
    const alpha = res.rows[0]!;
    expect(alpha.slice(0, 5)).toEqual(['ALPHAx', ALPHA, 421.2, -0.677, 50_000]);
    expect(alpha[8]).toBe(BADGE_HEADLINE.live);
    expect(alpha[9]).toBeLessThan(60);
    expect(alpha[10]).toBeGreaterThan(0);
    expect(alpha[11]).toBeLessThan(60); // its pools were refreshed within the minute
    assertBadgeNumbers(res);
    expect(badgeBytes(res)).toBeLessThan(BADGE_MAX_BYTES);
  });

  it('pages by offset; the largest page of the longest rows still fits a badge answer', async () => {
    const { api } = await seed();
    const all = await api<BadgeMarketsResponse>('/api/badge/v1/markets?n=12');
    const p1 = await api<BadgeMarketsResponse>('/api/badge/v1/markets?n=2');
    const p2 = await api<BadgeMarketsResponse>('/api/badge/v1/markets?n=2&o=2');
    const p3 = await api<BadgeMarketsResponse>('/api/badge/v1/markets?n=2&o=4');
    expect([...p1.rows, ...p2.rows, ...p3.rows].map((r) => r[1])).toEqual(all.rows.map((r) => r[1]));
    expect([p1.o, p2.o, p3.o, p1.total, p3.rows.length]).toEqual([0, 2, 4, 5, 1]);
    // Past the end: no rows, the total still says where the end is.
    expect(await api<BadgeMarketsResponse>('/api/badge/v1/markets?o=50')).toMatchObject({ o: 50, total: 5, rows: [] });
    // 12 rows of 44-character mints, 10-character symbols and seven-digit figures (addresses are 44 characters here).
    const widest = all.rows.map((r) => [r[0].padEnd(10, 'W'), r[1], 12345.67, -123.4567, 123456.7, 100, 100, 1234567, 1, 86400, -86400, 86400, 31]);
    expect(badgeBytes({ ...all, rows: Array.from({ length: BADGE_PAGE.markets.max }, (_, i) => widest[i % widest.length]) })).toBeLessThan(BADGE_MAX_BYTES);
  });

  it('the size that is kept under 3 KB is the size a badge receives: the body inside the badge server\'s JSON answer', async () => {
    // The badge server passes the body on as a JSON string: each quote and backslash in it costs one more byte there.
    const body = { v: 1, rows: [['A"B\\C', 'x']] };
    const sent = new TextEncoder().encode(JSON.stringify(body)).length;
    expect(badgeBytes(body)).toBe(new TextEncoder().encode(JSON.stringify({ body: JSON.stringify(body) })).length - '{"body":""}'.length);
    expect(badgeBytes(body)).toBeGreaterThan(sent);
    // The worst a page can be: every figure at its longest, symbols and names made of the characters that double.
    const worstRow = (i: number) => ['"\\"\\"\\"\\"\\', addr(`worst-${i}`).padEnd(44, 'z'), -0.000123456, -123456.7, 1.23457e-7, 100, 100, -0.000123456, 3, 4294967, -4294967, 4294967, 31];
    const envelope = { v: BADGE_API_VERSION, t: 4_294_967_295, tf: '15m', r: 600, sol: [0.000123456, 4294967, -4294967], lp: [1, 3, 4294967, 99999], tv: 1, tc: 2 };
    const markets = (n: number) => ({ ...envelope, s: 'pvu', o: 10_000, total: 99_999, rows: Array.from({ length: n }, (_, i) => worstRow(i)) });
    // A badge screen (8 rows) fits whatever is in it, and so does the largest page a caller may ask for (12).
    expect(badgeBytes(markets(BADGE_PAGE.markets.default))).toBeLessThan(BADGE_MAX_BYTES);
    expect(badgeBytes(markets(BADGE_PAGE.markets.max))).toBeLessThan(BADGE_MAX_BYTES);
    const worstPool = (i: number) => [addr(`worst-pool-${i}`).padEnd(44, 'z'), 2, 1, 16384, 0.000123456, -0.000123456, 1.23457e-7, -0.000123456, 100, 4294967, 31, 8];
    const head = ['"\\"\\"\\"\\"\\', '"\\'.repeat(20), -0.000123456, -123456.7, 1.23457e-7, 100, 100, 3, 4294967, -4294967, 31, 'Commodity token'];
    const asset = (n: number) => ({ ...envelope, a: head, o: 10_000, total: 99_999, pools: Array.from({ length: n }, (_, i) => worstPool(i)) });
    expect(badgeBytes(asset(BADGE_PAGE.pools.default))).toBeLessThan(BADGE_MAX_BYTES);
    expect(badgeBytes(asset(BADGE_PAGE.pools.max))).toBeLessThan(BADGE_MAX_BYTES);
    // With the envelope the badge server adds ({"status":200,"type":"application/json; charset=UTF-8","truncated":false,
    // "body":"…"}: under 100 bytes), a full answer is far inside the 4,095 bytes the firmware keeps.
    expect(BADGE_MAX_BYTES + 100).toBeLessThan(3_500);
    // Through the routes, for every timeframe, sort and page size, and every asset: never over.
    const { api } = await seed();
    let largest = 0;
    for (const tf of TIMEFRAMES) {
      let page: BadgeMarketsResponse | undefined;
      for (const s of BADGE_SORT_CODES) {
        page = await api<BadgeMarketsResponse>(`/api/badge/v1/markets?tf=${tf}&s=${s}&n=${BADGE_PAGE.markets.max}`);
        largest = Math.max(largest, badgeBytes(page));
      }
      for (const row of page!.rows) largest = Math.max(largest, badgeBytes(await api<BadgeAssetResponse>(`/api/badge/v1/assets/${row[1]}?tf=${tf}&n=${BADGE_PAGE.pools.max}`)));
    }
    expect(largest).toBeGreaterThan(300);
    expect(largest).toBeLessThan(BADGE_MAX_BYTES);
  });

  it('no page the API can write is over the limit, so none is ever cut; the cut behind it works all the same', () => {
    // Rows as long as a row can be, their symbols made of characters that double on the way to the badge.
    const worst = (n: number) => Array.from({ length: n }, (_, i) => ['"\\"\\"\\"\\"\\', addr(`cut-${i}`).padEnd(44, 'z'), -0.000123456, -123456.7, 1.23457e-7, 100, 100, -0.000123456, 3, 4294967, -4294967, 4294967, 31]);
    const body = (rows: unknown[]) => ({ v: BADGE_API_VERSION, t: 4_294_967_295, tf: '15m', r: 600, sol: [0.000123456, 4294967, -4294967], lp: [1, 3, 4294967, 99999], tv: 1, tc: 2, s: 'pvu', o: 0, total: 99_999, rows });
    // The largest page anyone may ask for (12 rows), at its worst: under the limit with room to spare.
    const largest = worst(BADGE_PAGE.markets.max);
    expect(badgeBytes(body(largest))).toBeLessThan(2_500);
    expect(fit(body(largest), largest).rows).toHaveLength(BADGE_PAGE.markets.max);
    // Were a page ever larger (a longer row format, a larger page limit), rows are dropped from the end until it fits.
    const many = worst(40);
    expect(badgeBytes(body(many))).toBeGreaterThan(BADGE_MAX_BYTES);
    const cut = fit(body(many), many);
    expect(badgeBytes(cut)).toBeLessThanOrEqual(BADGE_MAX_BYTES);
    expect(cut.rows.length).toBeGreaterThan(BADGE_PAGE.markets.max);
    expect(cut.rows.length).toBeLessThan(40);
    expect(cut.total).toBe(99_999);
  });

  it('rejects anything but its own parameters', async () => {
    const { api } = await seed();
    for (const q of ['tf=2h', 's=price', 's=lp:sol:raydium', 'n=0', 'n=13', 'n=abc', 'o=-1', 'o=1.5', 'o=20000']) {
      expect(await api<{ error: { code: string } }>(`/api/badge/v1/markets?${q}`, 400), q).toMatchObject({ error: { code: 'invalid_request' } });
    }
    // Only v1 exists; other methods and unknown badge routes answer like the rest of the API.
    await api('/api/badge/v2/markets', 404);
    await api('/api/badge/markets', 404);
    await api('/api/badge/v1/markets', 405, { method: 'POST' });
  });

  it('token figures the source has no window for are null with the reason in the envelope (never estimated)', async () => {
    const t = FIXED;
    const { api } = await seed({ now: () => t });
    // Jupiter reports no 15M window: no token volume at all; the change is the one Solume computes from its samples,
    // and with a single sample so far it is not available yet.
    const m15 = await api<BadgeMarketsResponse>('/api/badge/v1/markets?tf=15m');
    expect(m15).toMatchObject({ tv: 0, tc: 2 });
    for (const row of m15.rows) {
      expect(row[4]).toBeNull();
      expect(row[3]).toBeNull();
      expect(row[2]).not.toBeNull(); // the price is current whatever the timeframe
    }
    expect(await api<BadgeMarketsResponse>('/api/badge/v1/markets?tf=24h')).toMatchObject({ tv: 1, tc: 1 });
  });
});

describe('GET /api/badge/v1/assets/:mint', () => {
  it('an asset with its Meteora pools: DLMM, DLMM Pro and DAMM v2, in the web order with the web figures', async () => {
    const { api, core } = await seed({ now: () => FIXED });
    await api('/api/badge/v1/markets');
    core.autoRefresh = false;
    for (const tf of TIMEFRAMES) {
      const web = await api<AssetPoolsResponse>(`/api/assets/${ALPHA}/pools?timeframe=${tf}&dex=meteora`);
      const list = await api<AssetListResponse>(`/api/assets?timeframe=${tf}&dex=meteora&search=${ALPHA}`);
      const badge = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?tf=${tf}&n=10`);
      const meteora = web.pools.filter((p) => p.family === 'meteora');
      expect(badge.pools.map((p) => p[0]), tf).toEqual(meteora.map((p) => p.address));
      expect(badge.total, tf).toBe(meteora.length);
      for (const [i, p] of meteora.entries()) {
        const [, kind, quote, step, feePct, volume, fees, liquidity, lp, age, flags] = badge.pools[i]!;
        expect(kind, tf).toBe({ meteora: 0, 'meteora-dlmm-pro': 1, 'meteora-damm-v2': 2 }[p.dexId]);
        expect(quote, tf).toBe(p.quoteKind === 'SOL' ? 0 : 1);
        expect(step, tf).toBe(p.enrichment?.binStep ?? p.enrichment?.tickSpacing ?? null);
        expect(feePct, tf).toBe(badgeNumber(p.enrichment?.feeRatePct, 4));
        expect(volume, tf).toBe(badgeNumber(p.volumes[tf]));
        expect(fees, tf).toBe(badgeNumber(p.fees[tf]?.usd));
        expect(liquidity, tf).toBe(badgeNumber(p.liquidityUsd));
        expect(lp, tf).toBe(p.lp?.score ?? null);
        expect(age, tf).toBe(badgeAge(p.liveAt, web.generatedAt));
        expect((flags & BADGE_POOL_FLAG.feesEstimated) !== 0, tf).toBe(p.fees[tf]?.estimated === true);
        expect((flags & BADGE_POOL_FLAG.lpEstimated) !== 0, tf).toBe(p.lp?.estimated === true);
      }
      // The asset's own figures are the list row's (the same headline, the same best LP Score per quote).
      const item = list.items[0]!;
      expect(badge.a.slice(0, 7), tf).toEqual(['ALPHAx', 'Alpha Industries xStock', badgeNumber(item.priceUsd, 7), item.priceChange === null ? null : Number(item.priceChange.toFixed(4)), badgeNumber(item.volume), item.bestLpSol?.lp.score ?? null, item.bestLpUsdc?.lp.score ?? null]);
      assertBadgeNumbers(badge);
      expect(badgeBytes(badge), tf).toBeLessThan(BADGE_MAX_BYTES);
    }
  });

  it('each pool kind carries what applies to it: bin step, tick spacing, base fee, estimated fees, no-score reason', async () => {
    const { api } = await seed();
    const res = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    expect(Object.keys(res).sort()).toEqual(['a', 'lp', 'o', 'pools', 'r', 'sol', 't', 'tc', 'tf', 'total', 'tv', 'v']);
    expect(res.a).toHaveLength(12);
    expect(res.a[11]).toBe('Stock');
    const by = new Map(res.pools.map((p) => [p[0], p]));
    for (const p of res.pools) expect(p).toHaveLength(12);
    // DLMM: bin step and base fee (always dynamic, so not flagged as "+ dynamic").
    expect(by.get(A_SOL)!.slice(1, 5)).toEqual([0, 0, 20, 0.2]);
    expect(by.get(A_USDC)!.slice(1, 5)).toEqual([0, 1, 10, 0.1]);
    expect(by.get(A_SOL)![10] & BADGE_POOL_FLAG.variableFee).toBe(0);
    // DLMM Pro: tick spacing instead of a bin step, base fee + dynamic; its 1H fees are LP fees (limit-order fees taken out).
    const pro = by.get(A_PRO)!;
    expect(pro.slice(1, 7)).toEqual([1, 0, proRaw.pool_config.tick_spacing, proRaw.pool_config.base_fee_pct, 2_000, 1.5]);
    expect(pro[10] & BADGE_POOL_FLAG.variableFee).toBe(BADGE_POOL_FLAG.variableFee);
    // DAMM v2: no step; a fixed fee whose missing 1H figure is Solume's ≈ estimate, and so is the score's fee input.
    const damm = by.get(A_DAMM)!;
    expect(damm.slice(1, 5)).toEqual([2, 1, null, 0.25]);
    expect(damm[6]).toBeGreaterThan(0);
    expect(damm[10] & BADGE_POOL_FLAG.feesEstimated).toBe(BADGE_POOL_FLAG.feesEstimated);
    expect(damm[8] === null || (damm[10] & BADGE_POOL_FLAG.lpEstimated) !== 0).toBe(true);
    // Under $100 of liquidity: shown (it traded), never scored, with the reason.
    const dust = by.get(A_DUST)!;
    expect([dust[7], dust[8], dust[11]]).toEqual([50, null, BADGE_NO_SCORE.dust]);
    for (const p of res.pools) if (p[8] !== null) expect(p[11]).toBe(BADGE_NO_SCORE.scored);
    // The links the badge builds for its QR codes are Solume's own patterns for each kind.
    expect(nativePoolLink('meteora', A_SOL)?.url).toBe(`https://app.meteora.ag/dlmm/${A_SOL}`);
    expect(nativePoolLink('meteora-dlmm-pro', A_PRO)?.url).toBe(`https://app.meteora.ag/dlmm-pro/${A_PRO}`);
    expect(nativePoolLink('meteora-damm-v2', A_DAMM)?.url).toBe(`https://app.meteora.ag/dammv2/${A_DAMM}`);
    expect(gmgnTokenLink(ALPHA)?.url).toBe(`https://gmgn.ai/sol/token/${ALPHA}`);
  });

  it('pages the pools; `pool` narrows to one of them', async () => {
    const { api } = await seed();
    const all = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    expect(all.total).toBe(5);
    const p1 = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=2`);
    const p2 = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=2&o=2`);
    const p3 = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=2&o=4`);
    expect([...p1.pools, ...p2.pools, ...p3.pools].map((p) => p[0])).toEqual(all.pools.map((p) => p[0]));
    expect([p1.total, p2.o, p3.pools.length]).toEqual([5, 2, 1]);
    const one = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?pool=${A_PRO}`);
    expect(one).toMatchObject({ total: 1, o: 0 });
    expect(one.pools.map((p) => p[0])).toEqual([A_PRO]);
    expect(one.a[0]).toBe('ALPHAx');
    // A pool of another asset, or none: no row (the app says the pool is unavailable), never someone else's pool.
    expect(await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?pool=${B_USDC}`)).toMatchObject({ total: 0, pools: [] });
    // The default page is one badge screen.
    expect((await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}`)).pools).toHaveLength(BADGE_PAGE.pools.default);
  });

  it('only admitted assets: unknown, rejected and malformed mints are refused; Meteora pools only', async () => {
    const { api, ctx } = await seed();
    await api(`/api/badge/v1/assets/${addr('badge-nobody')}`, 404);
    await api('/api/badge/v1/assets/not-a-mint', 400);
    await api(`/api/badge/v1/assets/${ALPHA}?n=11`, 400);
    await api(`/api/badge/v1/assets/${ALPHA}?pool=short`, 400);
    await ctx.db.prepare(`INSERT INTO assets (mint, symbol, name, asset_type, verification_status, first_seen, last_seen) SELECT ?1, 'NOPE', 'Rejected', asset_type, 'rejected', first_seen, last_seen FROM assets WHERE mint = ?2`).bind(REJECTED, ALPHA).run();
    await api(`/api/badge/v1/assets/${REJECTED}`, 404);
    // An asset whose only pool is on Raydium is a verified asset, but the badge shows no pool for it.
    expect(await api<BadgeAssetResponse>(`/api/badge/v1/assets/${RAYONLY}`)).toMatchObject({ total: 0, pools: [] });
    // An asset without pools still answers with its headline.
    const quiet = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${QUIET}`);
    expect(quiet.a.slice(0, 5)).toEqual(['QUIET', 'QUIET Test Asset', 3, null, 900_000]);
  });
});

describe('freshness on the badge follows the live rules', () => {
  it('before the first refresh: token figures are "refreshing" and LP Scores are warming up (nothing invented)', async () => {
    const { api, core } = await seed();
    core.autoRefresh = false; // the central jobs have not run yet
    const res = await api<BadgeMarketsResponse>('/api/badge/v1/markets');
    expect(res.lp.slice(0, 3)).toEqual([0, BADGE_LP_STATE.warming, null]);
    expect(res.sol).toBeNull();
    for (const row of res.rows) {
      expect(row.slice(2, 8)).toEqual([null, null, null, null, null, null]);
      expect(row.slice(8, 11)).toEqual([BADGE_HEADLINE.refreshing, null, null]);
    }
    const asset = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    expect(asset.a[7]).toBe(BADGE_HEADLINE.refreshing);
    for (const p of asset.pools) expect([p[5], p[6], p[7], p[8], p[9], p[11]]).toEqual([null, null, null, null, null, BADGE_NO_SCORE.notRefreshed]);
  });

  it('a late refresh serves the last valid values with their age (stale after 60 s); pool values are withdrawn after 15 minutes', async () => {
    let t = FIXED;
    const { api, script, tokens, ctx, core } = await seed({ now: () => t });
    const live = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    await persistLiveUniverse(ctx, core, [ALPHA]); // the market tick's structure pass (bin step, fee into D1)
    const sol = live.pools.find((p) => p[0] === A_SOL)!;
    expect([sol[5], sol[9]]).toEqual([5_000, 0]);
    expect([live.a[7], live.a[8]]).toEqual([BADGE_HEADLINE.live, 0]);
    // Every source fails from now on.
    script.fail = { dlmm: 999, damm: 999, pro: 999, raydium: 999, orca: 999 };
    tokens.failWith = new Error('jupiter down');
    t += 61_000;
    const late = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    const lateSol = late.pools.find((p) => p[0] === A_SOL)!;
    expect([lateSol[5], lateSol[7], lateSol[9]]).toEqual([5_000, 40_000, 61]); // the same figures, 61 s old: the app marks them stale
    // The token snapshot goes stale once its scheduled refresh is overdue: still the last valid figures, with their age.
    t += 3 * 60_000;
    const stale = await api<BadgeMarketsResponse>('/api/badge/v1/markets');
    const alpha = stale.rows.find((r) => r[1] === ALPHA)!;
    expect(alpha.slice(2, 5)).toEqual([421.2, -0.677, 50_000]);
    expect([alpha[8], alpha[9]]).toEqual([BADGE_HEADLINE.stale, 241]);
    expect(alpha[10]).toBeLessThan(0);
    expect(alpha[11]).toBe(241);
    expect(stale.sol![2]).toBeLessThan(0); // the SOL reference is overdue too: the app shows USD
    // 15 minutes without a refresh: pool figures and scores are gone (structure stays), the token stays stale.
    t += 12 * 60_000;
    const gone = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?n=10`);
    expect(gone.total).toBeGreaterThan(0);
    for (const p of gone.pools) expect([p[5], p[6], p[7], p[8], p[9], p[11]]).toEqual([null, null, null, null, null, BADGE_NO_SCORE.notRefreshed]);
    expect(gone.pools.find((p) => p[0] === A_SOL)!.slice(1, 5)).toEqual([0, 0, 20, 0.2]);
    expect([gone.a[2], gone.a[7]]).toEqual([421.2, BADGE_HEADLINE.stale]);
  });
});

describe('the badge API changes nothing and exposes nothing else', () => {
  it('a request reads the cache: no upstream call, no D1 write, no interest registered', async () => {
    const { core, calls } = await seed();
    await core.runCentralJobs(['meteora', 'raydium', 'orca']);
    const sql: string[] = [];
    const record = <T extends object>(target: T): T =>
      new Proxy(target, {
        get(obj, prop, receiver) {
          const value = Reflect.get(obj, prop, receiver) as unknown;
          if (prop === 'prepare') return (q: string) => (sql.push(q), (value as (q: string) => unknown).call(obj, q));
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(obj) : value;
        },
      });
    const app = createApp({ live: () => core });
    const e = { ...env, DB: record(env.DB) } as unknown as Env;
    calls.length = 0;
    for (const tf of TIMEFRAMES) {
      for (const s of BADGE_SORT_CODES) expect((await app.request(`/api/badge/v1/markets?tf=${tf}&s=${s}`, {}, e)).status).toBe(200);
      expect((await app.request(`/api/badge/v1/assets/${ALPHA}?tf=${tf}`, { headers: { [REFRESH_HEADER]: '1' } }, e)).status).toBe(200);
      expect((await app.request(`/api/badge/v1/assets/${ALPHA}?tf=${tf}&pool=${A_PRO}`, {}, e)).status).toBe(200);
    }
    expect(calls).toEqual([]);
    expect(core.hasInterest()).toBe(false);
    expect(sql.length).toBeGreaterThan(0);
    for (const q of sql) expect(q.trim()).toMatch(/^SELECT\b/i);
  });

  it('carries no underlying-market data, links, logos or owner fields', async () => {
    const { api } = await seed();
    const bodies = [JSON.stringify(await api('/api/badge/v1/markets?n=12')), JSON.stringify(await api(`/api/badge/v1/assets/${ALPHA}?n=10`))];
    for (const body of bodies) {
      expect(body).not.toMatch(/underlying|reference|premium|divergence|session|alpaca|ranges|evidence|isin|logo|http|admin|token/i);
    }
    // Owner routes stay owner routes however they are spelled from under the badge prefix.
    await api('/api/badge/v1/../../status', 404);
    await api('/api/badge/%2e%2e/status', 404);
    await api('/api/badge/v1/status', 404);
    await api('/api/badge/v1/admin/jobs/reconcile', 404);
  });

  it('sits behind the maintenance switch and the security headers like every public route', async () => {
    const { core } = await seed();
    const app = createApp({ live: () => core });
    const paused = await app.request('/api/badge/v1/markets', {}, { ...env, PUBLIC_ACCESS: 'off' } as unknown as Env);
    expect(paused.status).toBe(503);
    expect(paused.headers.get('retry-after')).toBe('300');
    expect(badgeBytes(await paused.json())).toBeLessThan(BADGE_MAX_BYTES);
    const ok = await app.request('/api/badge/v1/markets', {}, env);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('cache-control')).toBe('no-store');
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ok.headers.get('x-robots-tag')).toBe('noindex, nofollow');
    expect(ok.headers.get('content-type')).toContain('application/json');
  });

  it('has its own switch: BADGE_API=off pauses the badge routes alone, warm cache or not, and the website is untouched', async () => {
    const { core } = await seed();
    await core.runCentralJobs(['meteora', 'raydium', 'orca']);
    let verified = 0;
    const app = createApp({ live: () => core, badgeVerifier: async () => (verified++, { badge: 'B', user: 'u' }) });
    const on = { ...env, EDGE_CACHE: 'on' } as unknown as Env;
    const off = { ...on, BADGE_API: 'off' } as unknown as Env;
    const signed = { 'x-badge-signature': 'x' };
    const list = '/api/badge/v1/markets?tf=24h&s=lpu';
    expect((await app.request(list, { headers: signed }, on)).status).toBe(200); // and a copy is in the edge cache
    expect(verified).toBe(1);
    let liveCalls = 0;
    const original = core.request.bind(core);
    core.request = async (req) => (liveCalls++, original(req));
    for (const path of [list, `/api/badge/v1/assets/${ALPHA}?tf=1h`, '/api/badge/v1/nothing']) {
      const res = await app.request(path, { headers: signed }, off);
      expect([res.status, res.headers.get('retry-after'), res.headers.get(CACHE_HEADER)], path).toEqual([503, '300', null]);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe('maintenance');
    }
    expect([verified, liveCalls]).toEqual([1, 0]); // paused: no signature is checked, nothing is read
    // Everything else answers as always.
    expect((await app.request('/api/assets?timeframe=1h', {}, off)).status).toBe(200);
    expect((await app.request(`/api/assets/${ALPHA}/pools?timeframe=1h`, {}, off)).status).toBe(200);
    expect((await app.request('/api/health', {}, off)).status).toBe(200);
    // Switched back on, the routes answer again.
    expect((await app.request(list, {}, on)).status).toBe(200);
  });

  it('shares the edge cache: identical polls cost one live read; a manual refresh bypasses the copy', async () => {
    const { core } = await seed();
    await core.runCentralJobs(['meteora', 'raydium', 'orca']);
    let liveCalls = 0;
    const original = core.request.bind(core);
    core.request = async (req) => (liveCalls++, original(req));
    const app = createApp({ live: () => core });
    const on = { ...env, EDGE_CACHE: 'on' } as unknown as Env;
    const path = `/api/badge/v1/assets/${ALPHA}?tf=6h&n=3`;
    const first = await app.request(path, {}, on);
    expect(first.headers.get(CACHE_HEADER)).toBe('miss');
    const cost = liveCalls;
    // Another badge, the same view: served from the shared copy whatever else its request carries.
    const second = await app.request(`${path}&utm=x`, { headers: { 'x-badge-id': 'ABC123' } }, on);
    expect(second.headers.get(CACHE_HEADER)).toBe('hit');
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(await second.json()).toEqual(await first.json());
    expect(liveCalls).toBe(cost);
    const manual = await app.request(path, { headers: { [REFRESH_HEADER]: '1' } }, on);
    expect(manual.headers.get(CACHE_HEADER)).toBe('bypass');
    expect(liveCalls).toBe(cost * 2);
    expect(cacheKeyUrl('https://solume.fun/api/badge/v1/markets?n=8&x=1&tf=1h&s=vol&o=0', CACHE_PARAMS.badgeMarkets)).toBe('https://solume.fun/api/badge/v1/markets?n=8&o=0&s=vol&tf=1h');
  });
});

describe('rate limiting: a badge is counted as itself, everything else per IP', () => {
  type Call = { key: string };
  const stub = (success: boolean, calls: Call[] = []) => ({ calls, limit: async (o: { key: string }) => (calls.push({ key: o.key }), { success }) }) as unknown as RateLimit & { calls: Call[] };

  /** The badge server: an Ed25519 key, its /api/http/key answer and the signed headers of a request (solana-os docs/LUA_API.md). */
  async function badgeServer() {
    const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
    const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
    const key = { id: '9d2b7e41c0a8f356', alg: 'Ed25519', key: btoa(String.fromCharCode(...raw)) };
    const fetches: string[] = [];
    const state = { fail: false };
    const fetchKey = async (url: string) => (fetches.push(url), state.fail ? new Response('down', { status: 503 }) : Response.json(key));
    let serial = 0;
    const sign = async (path: string, over: Partial<Record<'app' | 'badge' | 'user' | 'time' | 'request' | 'key' | 'method' | 'signedUrl', string>> = {}) => {
      // Every request has its own id, as the badge server gives it (a repeated one is a replay: tests/badge-auth.test.ts).
      const h = { app: 'solume', badge: '7K2Q9M', user: '2f1c8a3e-77aa-4c1d-9b1e-0a1b2c3d4e5f', time: String(Date.now()), request: (++serial).toString(16).padStart(16, '0'), key: key.id, method: 'GET', ...over };
      const emptyHash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array()))].map((b) => b.toString(16).padStart(2, '0')).join('');
      const signed = ['badge-http-v1', h.method, over.signedUrl ?? `http://localhost${path}`, emptyHash, h.app, h.badge, h.user, h.time, h.request].join('\n');
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(signed)));
      return {
        'user-agent': 'SolanaOS-Badge/1',
        'cf-connecting-ip': '198.51.100.7', // the badge server's address: the same for every badge
        'x-badge-app': h.app,
        'x-badge-id': h.badge,
        'x-badge-user': h.user,
        'x-badge-time': h.time,
        'x-badge-request': h.request,
        'x-badge-key': h.key,
        'x-badge-signature': btoa(String.fromCharCode(...sig)),
      };
    };
    return { fetchKey, fetches, sign, state };
  }

  it('the buckets: the list under the public ceiling, an asset with its pools under the heavier one', () => {
    expect(rateLimitBucket('/api/badge/v1/markets', false)).toBe('api');
    expect(rateLimitBucket(`/api/badge/v1/assets/${ALPHA}`, false)).toBe('heavy');
    expect(BADGE_HEAVY_PATH.test('/api/badge/v1/assets')).toBe(false);
  });

  it('a request the badge server signed is counted per badge; unsigned, forged or expired ones per IP; all are served', async () => {
    const { core } = await seed();
    await core.runCentralJobs(['meteora', 'raydium', 'orca']);
    const server = await badgeServer();
    const app = createApp({ live: () => core, badgeVerifier: createBadgeVerifier({ fetch: server.fetchKey }) });
    const api = stub(true);
    const heavy = stub(true);
    const e = { ...env, API_RL: api, API_RL_HEAVY: heavy, ADMIN_RL: stub(true) } as unknown as Env;
    const list = '/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8';
    const detail = `/api/badge/v1/assets/${ALPHA}?tf=1h`;
    const ip = { key: '198.51.100.7' };
    const send = async (path: string, headers: Record<string, string>) => expect((await app.request(path, { headers }, e)).status).toBe(200);

    // Two badges behind the badge server's one address: each its own key, in the route's own bucket.
    await send(list, await server.sign(list));
    await send(list, await server.sign(list, { badge: 'e9X2B1', request: 'aaaaaaaaaaaaaaaa' }));
    await send(detail, await server.sign(detail));
    expect(api.calls).toEqual([{ key: 'badge:7K2Q9M' }, { key: 'badge:e9X2B1' }]);
    expect(heavy.calls).toEqual([{ key: 'badge:7K2Q9M' }]);
    expect(server.fetches).toEqual([BADGE_KEY_URL]); // the key is fetched once and kept

    // Everything else is counted per IP exactly as before — and still answered (the data is public).
    api.calls.length = 0;
    const good = await server.sign(list);
    await send(list, { 'cf-connecting-ip': '203.0.113.9' }); // a browser, curl
    await send(list, { ...good, 'x-badge-id': 'ZZZZZZ' }); // another badge's id on a signature that does not cover it
    await send(`${list}&x=1`, good); // a signature for another URL
    await send(list, { ...good, 'x-badge-signature': btoa('x'.repeat(64)) }); // not a signature of the key
    await send(list, await server.sign(list, { app: 'someone-else' })); // signed, but for another app
    await send(list, await server.sign(list, { time: String(Date.now() - 5 * 60_000) })); // an old request replayed
    await send(list, await server.sign(list, { key: 'ffffffffffffffff' })); // a key the badge server does not have
    await send(list, { ...good, 'x-badge-signature': '%%%' }); // not base64
    expect(api.calls).toEqual([{ key: '203.0.113.9' }, ip, ip, ip, ip, ip, ip, ip]);
    expect(server.fetches).toHaveLength(1); // an unknown key id cannot make Solume fetch again within the minute

    // Routes outside the badge API never look at badge headers.
    api.calls.length = 0;
    await send('/api/assets?timeframe=1h', await server.sign('/api/assets?timeframe=1h'));
    expect(api.calls).toEqual([ip]);
  });

  it('a limited badge gets 429 before any live read; when the key cannot be fetched badges fall back to the IP ceiling', async () => {
    const { core } = await seed();
    await core.runCentralJobs(['meteora', 'raydium', 'orca']);
    let liveCalls = 0;
    const original = core.request.bind(core);
    core.request = async (req) => (liveCalls++, original(req));
    const server = await badgeServer();
    const list = '/api/badge/v1/markets?tf=1h';
    const limited = stub(false);
    const app = createApp({ live: () => core, badgeVerifier: createBadgeVerifier({ fetch: server.fetchKey }) });
    const res = await app.request(list, { headers: await server.sign(list) }, { ...env, API_RL: limited } as unknown as Env);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('10');
    expect(limited.calls).toEqual([{ key: 'badge:7K2Q9M' }]);
    expect(liveCalls).toBe(0);
    // The badge server's key endpoint is down: nothing breaks, the request is served and counted per IP.
    server.state.fail = true;
    const open = stub(true);
    const down = createApp({ live: () => core, badgeVerifier: createBadgeVerifier({ fetch: server.fetchKey }) });
    expect((await down.request(list, { headers: await server.sign(list) }, { ...env, API_RL: open } as unknown as Env)).status).toBe(200);
    expect(open.calls).toEqual([{ key: '198.51.100.7' }]);
  });
});

describe('the wire format the badge app is tested against', () => {
  // The Lua app's tests (badge/tests) read these two files: what the API answers for this scenario at a fixed instant.
  // If a change here is intended, it is a new API version unless the app reads it the same way; then update the files
  // from the "received" side of the failure.
  it('GET /api/badge/v1/markets and /assets/:mint answer exactly the fixtures', async () => {
    let t = FIXED;
    const { api, core } = await seed({ now: () => t });
    await api('/api/badge/v1/markets');
    core.autoRefresh = false;
    t += 12_000;
    expect(await api<BadgeMarketsResponse>('/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8')).toEqual(marketsFixture);
    expect(await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?tf=1h&o=0&n=5`)).toEqual(assetFixture);
    // What the app has to draw is in them: the three pool kinds, an estimated fee and score, a pool without a score.
    const pools = assetFixture.pools as unknown as BadgePoolRow[];
    expect(new Set(pools.map((p) => p[1]))).toEqual(new Set([0, 1, 2]));
    expect(pools.some((p) => (p[10] & BADGE_POOL_FLAG.feesEstimated) !== 0)).toBe(true);
    expect(pools.some((p) => p[8] === null && p[11] === BADGE_NO_SCORE.dust)).toBe(true);
    expect(marketsFixture.rows.some((r) => ((r[12] as number) & BADGE_ASSET_FLAG.lpUsdcEstimated) !== 0)).toBe(true);
  });
});

// The asset view the web serves stays the source: a badge pool row never shows a pool the web hides.
describe('consistency with the web pools view', () => {
  it('never lists a pool that /api/assets/:mint/pools does not', async () => {
    const { api, core } = await seed();
    await api('/api/badge/v1/markets');
    core.autoRefresh = false;
    const web = await api<AssetPoolsResponse>(`/api/assets/${ALPHA}/pools?timeframe=24h`);
    const badge = await api<BadgeAssetResponse>(`/api/badge/v1/assets/${ALPHA}?tf=24h&n=10`);
    const shown = new Set(web.pools.map((p: PoolView) => p.address));
    for (const p of badge.pools) expect(shown.has(p[0])).toBe(true);
  });
});
