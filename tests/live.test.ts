import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse } from '../src/shared/api-types';
import { computeVolumeSplit, selectMeteoraPools, type SplitPoolInput } from '../src/shared/markets';
import type { LiveDeps } from '../src/worker/live/core';
import { persistLiveUniverse } from '../src/worker/services/live-persist';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  dexApis,
  historyBuckets,
  liveCore,
  market,
  meteoraPoolJson,
  orcaPoolJson,
  pool,
  raydiumPoolJson,
  resetDb,
  rwaAsset,
  staticSource,
  testApp,
  testContext,
  type DexApiScript,
} from './helpers';

beforeEach(resetDb);

describe('volume split (Meteora share, top DEX)', () => {
  const p = (family: string, volume: number | null, volume24h: number | null, extra: Partial<SplitPoolInput> = {}): SplitPoolInput => ({ family, measured: true, live: true, volume, volume24h, ...extra });

  it('shares of live eligible pool volume by DEX family; top DEX; Meteora share', () => {
    const s = computeVolumeSplit([p('meteora', 45, 400), p('raydium', 31, 300), p('orca', 16, 200), p('meteora', 8, 100)], '24h');
    expect(s.status).toBe('ok');
    expect(s.total).toBe(100);
    expect(s.meteoraShare).toBeCloseTo(0.53, 6);
    expect(s.top).toMatchObject({ family: 'meteora', name: 'Meteora' });
    expect(s.shares.map((x) => `${x.name} ${Math.round(x.share * 100)}%`)).toEqual(['Meteora 53%', 'Raydium 31%', 'Orca 16%']);
  });

  it('a material pool without the timeframe makes the split unavailable; an immaterial one is ignored', () => {
    const material = computeVolumeSplit([p('meteora', 50, 1_000), p('raydium', null, 3_000)], '1h');
    expect(material).toMatchObject({ status: 'unavailable', reason: 'Raydium 1H short-window data not currently monitored', meteoraShare: null });
    const immaterial = computeVolumeSplit([p('meteora', 50, 1_000), p('raydium', null, 10)], '1h');
    expect(immaterial).toMatchObject({ status: 'ok', meteoraShare: 1 });
    // A pool with no 24h volume has none in shorter windows.
    expect(computeVolumeSplit([p('meteora', 50, 1_000), p('raydium', null, 0)], '1h')).toMatchObject({ status: 'ok', meteoraShare: 1 });
  });

  it('a pool not refreshed within 60 s → unavailable (refreshing); unmeasured DEXes are disclosed; no volume → none', () => {
    expect(computeVolumeSplit([p('meteora', 50, 100), p('raydium', 10, 100, { live: false })], '24h')).toMatchObject({ status: 'unavailable', refreshing: true });
    const disclosed = computeVolumeSplit([p('meteora', 50, 100), p('zerofi', null, null, { measured: false, live: false })], '24h');
    expect(disclosed).toMatchObject({ status: 'ok', meteoraShare: 1, unmeasured: ['ZeroFi'] });
    expect(computeVolumeSplit([p('meteora', 0, 0)], '1h')).toMatchObject({ status: 'none', total: 0 });
  });
});

describe('Meteora top-pool selection', () => {
  const c = (address: string, quoteKind: 'USDC' | 'SOL', volume: number | null, liquidityUsd = 1) => ({ address, quoteKind, volume, liquidityUsd });

  it('top USDC and top SOL pool by selected-timeframe volume; others exclude the primaries, sorted by volume', () => {
    const s = selectMeteoraPools([c('u1', 'USDC', 10), c('u2', 'USDC', 80), c('s1', 'SOL', 5), c('s2', 'SOL', 21), c('u3', 'USDC', null, 999)]);
    expect(s.usdc?.address).toBe('u2');
    expect(s.sol?.address).toBe('s2');
    expect(s.others.map((x) => x.address)).toEqual(['u1', 's1', 'u3']);
  });

  it('missing quote types: only the other is shown; neither → no Meteora section', () => {
    expect(selectMeteoraPools([c('u1', 'USDC', 3)])).toMatchObject({ usdc: { address: 'u1' }, sol: null, others: [] });
    expect(selectMeteoraPools([c('s1', 'SOL', 3)])).toMatchObject({ usdc: null, sol: { address: 's1' } });
    expect(selectMeteoraPools([])).toEqual({ usdc: null, sol: null, others: [] });
  });
});

// ---- Live service + API -----------------------------------------------------------

const TTWO = addr('TTWO-live');
const SPCX = addr('SPCX-live');
const QUIET = addr('QUIET-live');
const M_USDC_BIG = addr('m-usdc-big');
const M_USDC_SMALL = addr('m-usdc-small');
const M_SOL = addr('m-sol');
const DAMM_SOL = addr('damm-sol');
const RAY = addr('ray');
const ORCA = addr('orca');
const ZEROFI = addr('zerofi');

/**
 * TTWO trades on Meteora (two USDC DLMM pools, one SOL DLMM pool, one SOL DAMM v2
 * pool), Raydium, Orca and ZeroFi (no free source). The DEX APIs serve live values.
 */
async function seed(opts: { script?: Partial<DexApiScript>; now?: () => number; windows?: LiveDeps['windows'] } = {}) {
  const ctx = testContext({
    sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO'), rwaAsset(SPCX, 'SPCX'), rwaAsset(QUIET, 'QUIET')])],
  });
  await syncRwaSources(ctx);
  const T = (address: string, quote: string, dexId: string, v24 = 1_000) =>
    pool(address, { mint: TTWO, symbol: 'TTWO' }, { mint: quote, symbol: quote === USDC ? 'USDC' : 'SOL' }, dexId, market({ '24h': v24 }));
  await ingestPools(
    ctx,
    [
      T(M_USDC_BIG, USDC, 'meteora'),
      T(M_USDC_SMALL, USDC, 'meteora'),
      T(M_SOL, WSOL, 'meteora'),
      T(DAMM_SOL, WSOL, 'meteora-damm-v2'),
      T(RAY, WSOL, 'raydium-clmm'),
      T(ORCA, USDC, 'orca'),
      T(ZEROFI, USDC, 'zerofi'),
      pool(addr('spcx-m'), { mint: SPCX, symbol: 'SPCX' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 500 })),
    ],
    { via: 'reconciliation', backfill: () => true },
  );
  await recomputeSummaries(ctx, [TTWO, SPCX, QUIET]);
  const tokens = new FakeTokenProvider();
  tokens.set(TTWO, { '5m': 1_000, '1h': 40_000, '6h': 200_000, '24h': 900_000 }, 205);
  tokens.set(SPCX, { '5m': 10, '1h': 400, '6h': 2_000, '24h': 9_000 }, 30);
  const DLMM = (address: string, y: string, ySymbol: string, volume: Record<string, number>, binStep: number, baseFeePct: number) =>
    meteoraPoolJson({ address, x: TTWO, xSymbol: 'TTWO', y, ySymbol, volume, binStep, baseFeePct, tvl: 90_000 });
  const script: DexApiScript = {
    dlmm: {
      [TTWO]: [
        // 1h leader is the small pool; 24h leader is the big one.
        DLMM(M_USDC_BIG, USDC, 'USDC', { '30m': 1_000, '1h': 2_000, '12h': 50_000, '24h': 82_400 }, 4, 0.04),
        DLMM(M_USDC_SMALL, USDC, 'USDC', { '30m': 3_000, '1h': 6_000, '12h': 10_000, '24h': 20_000 }, 10, 0.1),
        DLMM(M_SOL, WSOL, 'SOL', { '30m': 500, '1h': 1_000, '12h': 15_000, '24h': 21_800 }, 10, 0.1),
      ],
      [SPCX]: [meteoraPoolJson({ address: addr('spcx-m'), x: SPCX, xSymbol: 'SPCX', y: USDC, ySymbol: 'USDC', volume: { '1h': 50, '24h': 900 } })],
    },
    damm: { [TTWO]: [meteoraPoolJson({ address: DAMM_SOL, x: TTWO, xSymbol: 'TTWO', y: WSOL, ySymbol: 'SOL', volume: { '1h': 100, '24h': 2_000 }, baseFeePct: 0.25, damm: { dynamic: false } })] },
    raydium: [raydiumPoolJson({ id: RAY, mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 60_000 })],
    orca: [orcaPoolJson({ address: ORCA, mintA: TTWO, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 3000, adaptive: true, volume24h: 13_800, fees24h: 42 })],
    // 5-minute history: $100 of volume per bucket; DLMM pools collect $0.10 of LP fees per bucket, the DAMM v2 pool $0.25.
    history: {
      [M_USDC_BIG]: historyBuckets(Date.now(), { volume: 100, fees: 0.1 }),
      [M_USDC_SMALL]: historyBuckets(Date.now(), { volume: 100, fees: 0.1 }),
      [M_SOL]: historyBuckets(Date.now(), { volume: 100, fees: 0.1 }),
      [DAMM_SOL]: historyBuckets(Date.now(), { volume: 100, fees: 0.25 }),
    },
    ...opts.script,
  };
  const calls: string[] = [];
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), ...(opts.now ? { now: opts.now } : {}), ...(opts.windows ? { windows: opts.windows } : {}) });
  return { ctx, core, api: testApp(core), calls, tokens, script };
}

describe('live service', () => {
  it('2/3. expanding an asset refreshes its pools immediately, Meteora first, and serves them live', async () => {
    const { api, calls } = await seed();
    const res = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    const hosts = calls.map((u) => new URL(u).host);
    expect(hosts[0]).toBe('dlmm.datapi.meteora.ag'); // Meteora is asked first
    expect(hosts.indexOf('api-v3.raydium.io')).toBeGreaterThan(hosts.indexOf('dlmm.datapi.meteora.ag'));
    expect(res.pools.every((p) => !p.measured || (p.liveAt !== null && res.generatedAt - p.liveAt <= 60_000))).toBe(true);
    // Meteora first, other DEXes after.
    expect(res.pools.slice(0, 4).every((p) => p.family === 'meteora')).toBe(true);
    expect(res.pools.map((p) => p.familyName)).toContain('ZeroFi');
  });

  it('4/5/7/10. top Meteora USDC and SOL pools follow the selected timeframe; others list the rest', async () => {
    const { api } = await seed();
    const d24 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(d24.meteora.usdc).toBe(M_USDC_BIG); // $82.4k vs $20k
    expect(d24.meteora.sol).toBe(M_SOL); // $21.8k vs DAMM v2 $2k
    expect(d24.meteora.others.sort()).toEqual([DAMM_SOL, M_USDC_SMALL].sort());
    const big = d24.pools.find((p) => p.address === M_USDC_BIG)!;
    expect(big).toMatchObject({ pair: 'TTWO / USDC', volumes: { '24h': 82_400 }, liquidityUsd: 90_000, enrichment: { summary: 'DLMM · Bin 4 · 0.04%' } });
    expect(big.fees['24h']).toMatchObject({ estimated: false });
    expect(big.links.map((l) => l.label)).toEqual(['Meteora', 'GMGN', 'DEX Screener', 'Solscan']);

    const h1 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(h1.meteora.usdc).toBe(M_USDC_SMALL); // $6k vs $2k in the last hour
    // 5m and 6h come from Meteora's 5-minute history (fetched because that timeframe is on screen): volume AND the
    // fees actually collected over the same 72 complete buckets — for dynamic-fee DLMM pools too (never volume × rate).
    const h6 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=6h`);
    const sol6 = h6.pools.find((p) => p.address === M_SOL)!;
    expect(sol6.volumes['6h']).toBe(7_200);
    expect(sol6.fees['6h']!.usd).toBeCloseTo(7.2, 6);
    expect(sol6.fees['6h']!.estimated).toBe(false);
    expect(sol6.windows!['6h']).toMatchObject({ buckets: 72, partial: true }); // rolling: [E − 6 h, fetch time]
    expect(sol6.windows!['6h']!.end - sol6.windows!['6h']!.start).toBeGreaterThanOrEqual(21_600);
    expect(sol6.windows!['6h']!.end - sol6.windows!['6h']!.start).toBeLessThan(21_900);
    const damm6 = h6.pools.find((p) => p.address === DAMM_SOL)!;
    expect(damm6.fees['6h']!.usd).toBeCloseTo(18, 6); // collected $0.25 × 72, reported as collected (not an estimate)
    expect(damm6.fees['6h']!.estimated).toBe(false);
    const m5 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=5m`);
    const sol5 = m5.pools.find((p) => p.address === M_SOL)!;
    expect(sol5.volumes['5m']).toBe(100);
    expect(sol5.fees['5m']).toEqual({ usd: 0.1, estimated: false });
    expect(sol5.windows!['5m']!.end - sol5.windows!['5m']!.start).toBe(300);
    expect(sol5.windows!['5m']!.partial).toBe(false); // the last COMPLETE interval, ended at a bucket boundary
    expect(sol5.windows!['5m']!.end % 300).toBe(0);
  });

  it('8/9. Meteora share and top DEX at 24h; unavailable at 1h because Raydium/Orca publish 24h only', async () => {
    const { api } = await seed();
    const d24 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    // Meteora 82.4k + 20k + 21.8k + 2k = 126.2k; Raydium 60k; Orca 13.8k → total 200k.
    expect(d24.split).toMatchObject({ status: 'ok', total: 200_000, top: { family: 'meteora' }, unmeasured: ['ZeroFi'] });
    expect(d24.split.meteoraShare).toBeCloseTo(0.631, 3);
    expect(d24.split.shares.map((s) => s.name)).toEqual(['Meteora', 'Raydium', 'Orca']);
    const h1 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(h1.split).toMatchObject({ status: 'unavailable', reason: 'Orca, Raydium 1H short-window data not currently monitored' });

    // The Markets row carries the same split for the visible page.
    const list = await api<AssetListResponse>('/api/assets?timeframe=24h');
    const row = list.items.find((a) => a.mint === TTWO)!;
    expect(row.split).toMatchObject({ status: 'ok', top: { family: 'meteora' } });
    expect(row.split!.meteoraShare).toBeCloseTo(0.631, 3);
    expect(row.headlineStatus).toBe('live');
  });

  it('on-chain windows: Raydium/Orca 5m/1h/6h from observed swaps; warming windows are never extrapolated', async () => {
    let status: 'complete' | 'warming' = 'warming';
    const windows: LiveDeps['windows'] = (address, now) => {
      if (address !== RAY && address !== ORCA) return null;
      const v = address === RAY ? 3_000 : 1_000;
      const w = { volume: { '5m': v / 10, '1h': v, '6h': v * 4 }, fees: { '5m': { usd: v / 4000, estimated: false }, '1h': { usd: v / 400, estimated: false }, '6h': { usd: v / 100, estimated: false } } };
      return status === 'complete'
        ? { at: now - 2_000, volume: w.volume, fees: w.fees, status: { '5m': 'complete', '1h': 'complete', '6h': 'complete' } }
        : { at: now - 2_000, volume: { '5m': w.volume['5m'] }, fees: { '5m': w.fees['5m'] }, status: { '5m': 'complete', '1h': 'warming', '6h': 'warming' } };
    };
    const { api } = await seed({ windows });
    // Observed for less than an hour: 1h is warming (—), 5m is already exact.
    const warm = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(warm.split).toMatchObject({ status: 'unavailable', reason: 'Orca, Raydium 1H volume warming up' });
    const ray = warm.pools.find((p) => p.address === RAY)!;
    expect(ray.volumes).toMatchObject({ '5m': 300, '1h': null, '6h': null, '24h': 60_000 });
    expect(ray.fees['1h']).toBeNull(); // never volume × rate while warming
    // LP-attributable: total on-chain swap fees (0.75) × the pool's LP share (84%: protocol 12% + fund 4% excluded).
    expect(ray.fees['5m']).toMatchObject({ estimated: false });
    expect(ray.fees['5m']!.usd).toBeCloseTo(0.63, 9);
    expect(ray.lpFeeShare).toBeCloseTo(0.84, 9);

    status = 'complete';
    const h1 = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    // Meteora 2k + 6k + 1k + DAMM 100 = 9.1k; Raydium 3k; Orca 1k → 13.1k measured; ZeroFi disclosed, not counted.
    expect(h1.split).toMatchObject({ status: 'ok', total: 13_100, top: { family: 'meteora' }, unmeasured: ['ZeroFi'] });
    expect(h1.split.meteoraShare).toBeCloseTo(9_100 / 13_100, 6);
    expect(h1.split.shares.map((s) => [s.name, s.volume])).toEqual([['Meteora', 9_100], ['Raydium', 3_000], ['Orca', 1_000]]);
    const r1 = h1.pools.find((p) => p.address === RAY)!;
    expect(r1.volumes['1h']).toBe(3_000);
    expect(r1.fees['1h']!.usd).toBeCloseTo(7.5 * 0.84, 9); // exact fees from the swap events × LP share
    expect(r1.fees['1h']!.estimated).toBe(false);
    expect(r1.windowSource).toEqual({ '5m': 'onchain', '15m': null, '30m': null, '1h': 'onchain', '6h': 'onchain', '24h': 'api' });
    expect(r1.volumes['24h']).toBe(60_000); // 24 h stays the DEX's own figure
    expect(r1.fees['24h']).toMatchObject({ estimated: false });
  });

  it('11. fee values are stable across repeated refreshes; a source omitting fee config never erases it', async () => {
    let t = Date.now();
    const { api, script, ctx, core } = await seed({ now: () => t });
    const first = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    // Structure persistence is the market tick's job now (never a visitor's request): run its pass once.
    await persistLiveUniverse(ctx, core, [TTWO]);
    const fees = (r: AssetPoolsResponse) => r.pools.map((p) => [p.address, p.fees['24h']?.usd ?? null, p.enrichment?.summary ?? null]);
    for (let i = 0; i < 3; i++) {
      t += 20_000;
      expect(fees(await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`))).toEqual(fees(first));
    }
    // Raydium now answers without its fee configuration: the stored structural config stays.
    script.raydium = [{ ...(script.raydium![0] as object), feeRate: null, hasDynamicFee: null, config: null }];
    t += 20_000;
    const after = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(after.pools.find((p) => p.address === RAY)!.enrichment?.summary).toBe('CLMM · Tick 60 · 0.25%');
  });

  it('14/15. when every provider fails, the last valid values stay — marked stale with their fetch time, never zeroed; pool values are withdrawn after 15 minutes', async () => {
    let t = Date.now();
    const { api, script, tokens, ctx, core } = await seed({ now: () => t });
    const fetchedAt = t;
    const live = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    await persistLiveUniverse(ctx, core, [TTWO]); // the market tick's structure pass (enrichment into D1)
    expect(live.pools.find((p) => p.address === M_USDC_BIG)!.volumes['24h']).toBe(82_400);
    // Every source fails from now on: 61 s later the last valid values are served, marked stale.
    script.fail = { dlmm: 99, damm: 99, raydium: 99, orca: 99 };
    tokens.failWith = new Error('jupiter down');
    t += 61_000;
    const later = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    const big = later.pools.find((p) => p.address === M_USDC_BIG)!;
    expect(big).toMatchObject({ liveAt: fetchedAt, stale: true, volumes: { '24h': 82_400 } });
    expect(big.liquidityUsd).not.toBeNull();
    // Token figures: the last valid snapshot, live until its scheduled refresh is overdue, then stale — never another source.
    t += 3 * 60_000;
    const list = await api<AssetListResponse>('/api/assets?timeframe=24h');
    const row = list.items.find((a) => a.mint === TTWO)!;
    expect(row).toMatchObject({ headlineAt: fetchedAt, headlineStatus: 'stale' });
    expect(row.volume).toBeGreaterThan(0);
    expect(row.priceUsd).not.toBeNull();
    // 15 minutes without a successful refresh: pool values are withdrawn (structure stays); token figures stay stale.
    t += 12 * 60_000;
    const gone = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    for (const p of gone.pools) {
      expect(p.liveAt).toBeNull();
      expect(p.volumes['24h']).toBeNull();
      expect(p.liquidityUsd).toBeNull();
    }
    expect(gone.pools.find((p) => p.address === M_USDC_BIG)!.enrichment?.summary).toBe('DLMM · Bin 4 · 0.04%'); // structure stays
    expect(gone.split).toMatchObject({ status: 'unavailable', refreshing: true });
    const still = (await api<AssetListResponse>('/api/assets?timeframe=24h')).items.find((a) => a.mint === TTWO)!;
    expect(still).toMatchObject({ headlineAt: fetchedAt, headlineStatus: 'stale' });
  });

  it('3. what is on screen changes nothing upstream: requests register no interest and fetch nothing; the central jobs refresh every asset on their own cadence', async () => {
    let t = Date.now();
    const { api, core, calls } = await seed({ now: () => t });
    await api<AssetListResponse>('/api/assets?timeframe=24h&limit=1'); // the central jobs ran once (harness)
    core.autoRefresh = false;
    calls.length = 0;
    for (const tf of ['5m', '15m', '30m', '1h', '6h', '24h']) {
      await api<AssetListResponse>(`/api/assets?timeframe=${tf}&limit=1`);
      await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=${tf}`);
      await api<AssetPoolsResponse>(`/api/assets/${SPCX}/pools?timeframe=${tf}`);
    }
    expect(calls).toEqual([]);
    expect(core.hasInterest()).toBe(false);
    // The background pass refreshes every universe asset — visible or not — in batched listings, 30 s apart.
    t += 30_000;
    await core.tick();
    expect(calls.some((u) => u.includes('filter_by=') && decodeURIComponent(u).includes(TTWO) && decodeURIComponent(u).includes(SPCX))).toBe(true);
    expect(calls.some((u) => u.includes('query='))).toBe(false); // never one listing per viewed asset
  });

  it('a Meteora pool the live listing discovers is shown at once and stored as structure', async () => {
    const NEW = addr('m-new');
    const { api, script, ctx, core } = await seed();
    (script.dlmm![TTWO] as unknown[]).push(
      meteoraPoolJson({ address: NEW, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 10, '24h': 50 }, createdAt: Date.now() - 3_600_000 }),
    );
    const res = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(res.pools.find((p) => p.address === NEW)).toMatchObject({ isNew: false, volumes: { '24h': 50 } }); // TTWO already had Meteora pools
    // Stored by the market tick's structure pass (a visitor's request writes nothing).
    expect(await env.DB.prepare(`SELECT 1 FROM pools WHERE address = ?1`).bind(NEW).first()).toBeNull();
    expect(await persistLiveUniverse(ctx, core, [TTWO])).toMatchObject({ discovered: 1 });
    expect(await env.DB.prepare(`SELECT dex_id, eligible FROM pools WHERE address = ?1`).bind(NEW).first()).toMatchObject({ dex_id: 'meteora', eligible: 1 });
  });

  it('12. no GeckoTerminal request is ever made', async () => {
    const { api, calls } = await seed();
    await api<AssetListResponse>('/api/assets?timeframe=1h');
    for (const tf of ['5m', '1h', '6h', '24h']) await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=${tf}`);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((u) => /gecko/i.test(u))).toBe(false);
  });
});
