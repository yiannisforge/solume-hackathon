/**
 * Score-versus-row synchronisation (Phase 1 of the 24 Nov 2026 audit): every LP Score a request serves comes from the
 * same published pool state as the rows beside it — 1H / 24H re-ranked at every pool-state publish, bucket timeframes
 * ranked on the published bucket with the published TVL, one snapshot per /api/assets page, scores withdrawn with their
 * rows, sort keys on the same bucket rule — and Meteora is paced by one gate that backs off on 429 / 5xx.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse } from '../src/shared/api-types';
import { POOL_STALE_MAX_MS } from '../src/shared/domain';
import { createApp } from '../src/worker/api/app';
import { sameSnapshot } from '../src/worker/api/live-view';
import type { Env } from '../src/worker/env';
import { RateLimitedError, type FetchFn } from '../src/worker/lib/http';
import { createMeteoraGate, type LiveRequest, type LiveResponse } from '../src/worker/live/core';
import { decodeRankings, encodeRanking } from '../src/worker/live/lp-rankings';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { USDC, WSOL, addr, dexApis, historyBuckets, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext, type DexApiScript } from './helpers';

beforeEach(resetDb);

const NVDAX = addr('sync-NVDAx');
const TTWO = addr('sync-TTWO');
const M_NV_USDC = addr('sync-m-nv-usdc');
const M_NV_SOL = addr('sync-m-nv-sol');
const M_TT_USDC = addr('sync-m-tt-usdc');
const B = 300_000;
/** 170 s into a 5-minute bucket. */
const T0 = Math.floor(Date.now() / B) * B + 170_000;
const BOUNDARY = T0 - 170_000;
const VARS = { TOKEN_MARKET_PROVIDER: 'jupiter', LIVE_DEX_SCOPE: 'meteora', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' } as const;

interface PoolState {
  v1h: number;
  v24h: number;
  tvl: number;
}

/** A scripted Meteora whose listing figures follow `state` (mutate it between passes). */
function world(state: Record<string, PoolState>) {
  const calls: string[] = [];
  const dex: DexApiScript = { dlmm: {}, history: {} };
  const relist = () => {
    const P = (address: string, x: string, sym: string, y: string) => meteoraPoolJson({ address, x, xSymbol: sym, y, ySymbol: y === USDC ? 'USDC' : 'SOL', volume: { '1h': state[address]!.v1h, '24h': state[address]!.v24h }, tvl: state[address]!.tvl });
    dex.dlmm = { [NVDAX]: [P(M_NV_USDC, NVDAX, 'NVDAx', USDC), P(M_NV_SOL, NVDAX, 'NVDAx', WSOL)], [TTWO]: [P(M_TT_USDC, TTWO, 'TTWO', USDC)] };
  };
  const rehistory = (t: number, per: Record<string, number> = { [M_NV_USDC]: 1_000, [M_NV_SOL]: 100, [M_TT_USDC]: 300 }) => {
    dex.history = Object.fromEntries(Object.entries(per).map(([a, v]) => [a, historyBuckets(t, { volume: v, fees: v / 1_000 })]));
  };
  relist();
  rehistory(T0);
  const inner = dexApis(dex, calls);
  let hold: Promise<void> | null = null;
  let held = false;
  const fetchFn: FetchFn = async (url, init) => {
    // Pause the second page call of a listing (token_y side) while `hold` is set: a pool pass caught half-way.
    if (hold && url.includes('/pools?') && url.includes('token_y')) {
      held = true;
      await hold;
    }
    return inner(url, init);
  };
  return {
    dex,
    calls,
    fetchFn,
    relist,
    rehistory,
    pauseListing() {
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      return {
        held: () => held,
        release: () => {
          hold = null;
          held = false;
          release();
        },
      };
    },
  };
}

async function seedAssets() {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NVDAX, 'NVDAx'), rwaAsset(TTWO, 'TTWO')])] });
  await syncRwaSources(ctx);
  const P = (address: string, mint: string, sym: string, quote: string, v24: number) => pool(address, { mint, symbol: sym }, { mint: quote, symbol: quote === USDC ? 'USDC' : 'SOL' }, 'meteora', market({ '24h': v24 }, { liquidityUsd: 5_000 }));
  await ingestPools(ctx, [P(M_NV_USDC, NVDAX, 'NVDAx', USDC, 300_000), P(M_NV_SOL, NVDAX, 'NVDAx', WSOL, 40_000), P(M_TT_USDC, TTWO, 'TTWO', USDC, 100_000)], { via: 'reconciliation', backfill: () => true });
  await recomputeSummaries(ctx, [NVDAX, TTWO]);
}

const REFS = { [NVDAX]: [M_NV_USDC, M_NV_SOL], [TTWO]: [M_TT_USDC] } as Record<string, string[]>;
const QUOTE: Record<string, string> = { [M_NV_USDC]: USDC, [M_NV_SOL]: WSOL, [M_TT_USDC]: USDC };
const assetsReq = () => Object.entries(REFS).map(([mint, pools]) => ({ mint, pools: pools.map((address) => ({ address, dexId: 'meteora', baseMint: mint, quoteMint: QUOTE[address]!, poolCreatedAt: null })) }));

async function setup(state: Record<string, PoolState>, t: { now: number }) {
  await seedAssets();
  const w = world(state);
  const core = liveCore({ fetchFn: w.fetchFn, now: () => t.now });
  await core.runCentralJobs(['meteora']);
  const read = (tf: LiveRequest['tf']) => core.snapshot({ tf, tokens: [], assets: assetsReq(), mode: 'visible' });
  return { w, core, read };
}

/** Every scored row's figures equal its score's inputs (volume, LP fees, TVL; the interval for bucket timeframes). */
function expectRowsMatchScores(r: LiveResponse, tf: LiveRequest['tf']) {
  let checked = 0;
  for (const [address, row] of Object.entries(r.pools)) {
    const lp = r.lp[address];
    if (!lp) continue;
    checked++;
    expect(lp.volumeUsd, `${tf} ${address} volume`).toBe(row.volume[tf]);
    expect(lp.lpFeesUsd, `${tf} ${address} fees`).toBe(row.fees?.[tf]?.usd);
    expect(lp.liquidityUsd, `${tf} ${address} TVL`).toBe(row.liquidityUsd);
    if (lp.window) expect(lp.window.end, `${tf} ${address} interval`).toBe(row.windows?.[tf]?.end);
  }
  expect(checked).toBeGreaterThan(0);
}

describe('1H / 24H: re-ranked at every pool-state publish, so scores always equal the rows beside them', () => {
  it('after every pool refresh the 1H and 24H scores carry exactly the volume, LP fees and TVL the rows show, and read ranked', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core, read } = await setup(state, t);
    for (let pass = 0; pass < 4; pass++) {
      // Every pass moves every figure (as live pools do); the score must move with the row, not a pass later.
      for (const s of Object.values(state)) {
        s.v1h = Math.round(s.v1h * 1.07);
        s.v24h = Math.round(s.v24h * 1.01);
        s.tvl = Math.round(s.tvl * 0.97);
      }
      w.relist();
      t.now += 30_000;
      await core.tick();
      for (const tf of ['1h', '24h'] as const) {
        const r = read(tf);
        expectRowsMatchScores(r, tf);
        expect(r.lpStateByVenue!.meteora).toEqual({ status: 'ranked', rankedAt: t.now });
        expect(r.pools[M_NV_USDC]!.volume[tf]).toBe(tf === '1h' ? state[M_NV_USDC]!.v1h : state[M_NV_USDC]!.v24h);
      }
    }
  });

  it('a request during a pool pass sees the last PUBLISHED rows and their scores — never half a pass, never rows newer than the scores', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core, read } = await setup(state, t);
    const before = read('1h');
    state[M_NV_USDC]!.v1h = 99_000;
    state[M_NV_USDC]!.tvl = 410_000;
    w.relist();
    t.now += 30_000;
    const pause = w.pauseListing();
    const pass = core.tick();
    for (let i = 0; i < 50 && !pause.held(); i++) await new Promise((r) => setTimeout(r, 0));
    expect(pause.held()).toBe(true); // the pass has fetched the first listing page and waits on the second
    const mid = read('1h');
    expect(mid.generation).toBe(before.generation);
    expect(mid.pools[M_NV_USDC]!.volume['1h']).toBe(12_000); // the new figure is fetched but not published yet
    expect(mid.pools[M_NV_USDC]!.liquidityUsd).toBe(500_000);
    expectRowsMatchScores(mid, '1h');
    pause.release();
    await pass;
    const after = read('1h');
    expect(after.generation).toBe(before.generation + 1);
    expect(after.pools[M_NV_USDC]!.volume['1h']).toBe(99_000);
    expect(after.pools[M_NV_USDC]!.liquidityUsd).toBe(410_000);
    expectRowsMatchScores(after, '1h');
  });
});

describe('bucket timeframes: ranked on the published bucket with the published TVL', () => {
  it('a pool refresh inside a bucket re-ranks 5M / 15M / 30M / 6H with the TVL the rows now show (same bucket, still ranked)', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core, read } = await setup(state, t);
    state[M_NV_USDC]!.tvl = 250_000; // liquidity halves; the bucket's volume and fees do not change
    w.relist();
    t.now += 30_000; // still inside the same bucket (T0 is 170 s in)
    await core.tick();
    for (const tf of ['5m', '15m', '30m', '6h'] as const) {
      const r = read(tf);
      expectRowsMatchScores(r, tf);
      expect(r.lp[M_NV_USDC]!.liquidityUsd).toBe(250_000);
      expect(r.lpStateByVenue!.meteora!.status).toBe('ranked');
    }
  });

  it('pool-volume and Vol/TVL sort keys compare one bucket: a pool whose new bucket could not be fetched keeps its row (previous interval) but no key', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core, read } = await setup(state, t);
    expect(core.lpUniverse('5m', t.now).poolVolume[NVDAX]).toEqual({ USDC: 1_000, SOL: 100 });
    // Next bucket: M_NV_SOL's history is never served (all attempts fail); the others' is.
    t.now = BOUNDARY + B + 30_000;
    w.rehistory(t.now, { [M_NV_USDC]: 2_000, [M_TT_USDC]: 600 });
    await core.refreshAll(); // the whole pass at once (immediate retries) — it completes without M_NV_SOL
    const r = read('5m');
    expect(r.pools[M_NV_USDC]!.windows!['5m']!.end).toBe((BOUNDARY + B) / 1000);
    expect(r.pools[M_NV_SOL]!.windows!['5m']!.end).toBe(BOUNDARY / 1000); // shown, labelled with its own interval
    expect(r.pools[M_NV_SOL]!.volume['5m']).toBe(100);
    const u = core.lpUniverse('5m', t.now);
    expect(u.poolVolume[NVDAX]).toEqual({ USDC: 2_000 }); // no SOL key from the previous bucket
    expect(u.volTvlByQuote[NVDAX]!.SOL).toBeUndefined();
    expect(u.scores.has(M_NV_SOL)).toBe(false); // nor a score
    expect(u.stateByVenue.meteora!.status).toBe('ranked');
  });
});

describe('a score never outlives the rows it was ranked from', () => {
  it('when pool refreshes keep failing: rows stale after 60 s → scores read refreshing; rows withdrawn after 15 min → scores withdrawn (expired)', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core, read } = await setup(state, t);
    const rankedAt = t.now;
    w.dex.fail = { dlmm: 1_000_000 };
    t.now += 61_000;
    await core.tick();
    const stale = read('1h');
    expect(stale.pools[M_NV_USDC]!.stale).toBe(true);
    expect(stale.lpStateByVenue!.meteora).toEqual({ status: 'refreshing', rankedAt });
    expect(stale.lp[M_NV_USDC]).toBeDefined(); // the last complete ranking, beside the same (stale) rows
    t.now = rankedAt + POOL_STALE_MAX_MS + 1_000;
    await core.tick();
    const gone = read('1h');
    expect(gone.pools[M_NV_USDC]).toBeUndefined(); // rows withdrawn…
    for (const tf of ['1h', '24h'] as const) {
      const u = core.lpUniverse(tf, t.now);
      expect(u.stateByVenue.meteora).toEqual({ status: 'expired', rankedAt }); // …and their scores with them
      expect(u.scores.size).toBe(0);
    }
  });
});

describe('/api/assets: the page order, the score panel and the rows come from one published snapshot', () => {
  it('sameSnapshot: same generation and the same token snapshots', () => {
    const r = (generation: number, at: number) => ({ generation, tokens: { m: { at } } }) as unknown as LiveResponse;
    expect(sameSnapshot(r(3, 10), r(3, 10), ['m'])).toBe(true);
    expect(sameSnapshot(r(3, 10), r(4, 10), ['m'])).toBe(false);
    expect(sameSnapshot(r(3, 10), r(3, 11), ['m'])).toBe(false);
    expect(sameSnapshot(r(3, 10), r(3, 11), [])).toBe(true); // a token the page does not show does not matter
  });

  it('a publish landing between the headline read and the page read repeats both: the served page is consistent', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    const t = { now: T0 };
    const { w, core } = await setup(state, t);
    let requests = 0;
    let published = false;
    const live = {
      async request(req: LiveRequest): Promise<LiveResponse> {
        requests++;
        // The first page read: a pool pass publishes just before it (new figures, new generation).
        if (requests === 2 && !published) {
          published = true;
          state[M_NV_USDC]!.v1h = 77_000;
          w.relist();
          t.now += 30_000;
          await core.tick();
        }
        return core.request(req);
      },
    };
    const app = createApp({ live: () => live });
    const res = await app.request('/api/assets?timeframe=1h&sort=lp:usdc', {}, { ...env, ...VARS } as unknown as Env);
    const body = (await res.json()) as AssetListResponse;
    expect(requests).toBe(4); // headline + page, repeated once
    const nv = body.items.find((a) => a.mint === NVDAX)!;
    const row = nv.meteora!.usdc!;
    expect(row.volumes['1h']).toBe(77_000);
    expect(row.lp!.volumeUsd).toBe(77_000); // the row's own score: the same publish
    expect(nv.bestLpUsdc!.lp.volumeUsd).toBe(77_000); // the panel's score: the same publish
  });
});

describe("Meteora's shared request gate", () => {
  it('spaces calls at 150 ms; a 429 doubles the spacing and holds callers for Retry-After; a 5xx widens it by half; 20 good answers halve it back', async () => {
    let t = 0;
    const g = createMeteoraGate(150, 1_200, () => t, 20);
    expect(g.spacingMs).toBe(150);
    g.backoff('rate-limited', 4_000);
    expect(g.spacingMs).toBe(300);
    expect(g.stats.rateLimited).toBe(1);
    // The next caller waits for Retry-After (the gate's own clock: the next slot is at least 4 s away).
    const start = Date.now();
    const p = g.acquire();
    t = 0; // the gate computes the wait from its clock; with t frozen the wait is the full 4 s — just check it is pending
    let done = false;
    void p.then(() => (done = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false);
    void start;
    g.backoff('failed');
    expect(g.spacingMs).toBe(450);
    g.backoff('rate-limited');
    g.backoff('rate-limited');
    expect(g.spacingMs).toBe(1_200); // capped
    for (let i = 0; i < 19; i++) g.ok();
    expect(g.spacingMs).toBe(1_200);
    g.ok();
    expect(g.spacingMs).toBe(600);
    for (let i = 0; i < 40; i++) g.ok();
    expect(g.spacingMs).toBe(150); // never below the base
    expect(g.stats.maxSpacingMs).toBe(1_200);
  });

  it('a 429 from the history API backs the gate off (with the provider hint) and the pool is retried, not dropped', async () => {
    const state: Record<string, PoolState> = { [M_NV_USDC]: { v1h: 12_000, v24h: 300_000, tvl: 500_000 }, [M_NV_SOL]: { v1h: 2_000, v24h: 40_000, tvl: 60_000 }, [M_TT_USDC]: { v1h: 4_000, v24h: 100_000, tvl: 20_000 } };
    await seedAssets();
    const w = world(state);
    let limited = 1;
    const fetchFn: FetchFn = async (url, init) => {
      if (url.includes('/volume/history') && limited > 0) {
        limited--;
        return new Response('slow down', { status: 429, headers: { 'retry-after': '3' } });
      }
      return w.fetchFn(url, init);
    };
    const backoffs: { kind: string; ms: number | undefined }[] = [];
    const gate = { granted: 0, async acquire() {}, backoff: (kind: 'rate-limited' | 'failed', ms?: number) => void backoffs.push({ kind, ms }), ok() {} };
    const core = liveCore({ fetchFn, now: () => T0 });
    (core as unknown as { deps: { historyGate: typeof gate } }).deps.historyGate = gate;
    await core.runCentralJobs(['meteora']);
    expect(backoffs).toEqual([{ kind: 'rate-limited', ms: 3_000 }]);
    const h = (core.stats() as unknown as { history: { rateLimited: number; retried: number; unanswered: number } }).history;
    expect(h.rateLimited).toBe(1);
    expect(h.retried).toBe(1);
    expect(h.unanswered).toBe(0); // the retry got the bucket: nothing lost
    expect(core.lpUniverse('5m', T0).stateByVenue.meteora!.status).toBe('ranked');
  });

  it('RateLimitedError carries the provider hint separately from its conservative floor', () => {
    const e = new RateLimitedError('meteora', 30_000, 3_000);
    expect(e.retryAfterMs).toBe(30_000);
    expect(e.hintedMs).toBe(3_000);
    expect(new RateLimitedError('meteora', 30_000).hintedMs).toBeNull();
  });
});

describe('ranking checkpoints', () => {
  it('a bucket ranking checkpoints its bucket; earlier checkpoints without one still restore', () => {
    const base = { tf: '5m' as const, family: 'meteora', at: T0, universe: 1, pools: [] };
    const withBucket = decodeRankings(new Map(Object.entries(encodeRanking({ ...base, bucket: BOUNDARY / 1000 }))));
    expect(withBucket[0]!.bucket).toBe(BOUNDARY / 1000);
    const legacy = decodeRankings(new Map(Object.entries(encodeRanking(base))));
    expect(legacy[0]!.bucket).toBeUndefined();
  });
});
