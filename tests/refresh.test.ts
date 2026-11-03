/**
 * Stale-while-revalidate: a refresh in flight (or a failed one) never erases a value
 * that is still within the 60 s live window; a successful refresh replaces it
 * atomically; a value only becomes — once it is genuinely older than 60 s.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse } from '../src/shared/api-types';
import type { FetchFn } from '../src/worker/lib/http';
import { loadLiveUniverse } from '../src/worker/live/universe';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { FakeTokenProvider, USDC, WSOL, addr, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testApp, testContext, type DexApiScript } from './helpers';

const TTWO = addr('swr-ttwo');
const M_USDC = addr('swr-m-usdc');
const M_SOL = addr('swr-m-sol');

beforeEach(resetDb);

async function seed(opts: { now: () => number; extraAssets?: number }) {
  const extra = Array.from({ length: opts.extraAssets ?? 0 }, (_, i) => ({ mint: addr(`swr-x${i}`), symbol: `X${i}` }));
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO'), ...extra.map((e) => rwaAsset(e.mint, e.symbol))])] });
  await syncRwaSources(ctx);
  await ingestPools(
    ctx,
    [
      pool(M_USDC, { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
      pool(M_SOL, { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'meteora', market({ '24h': 1_000 })),
      ...extra.flatMap((e) => [
        pool(addr(`${e.symbol}-u`), { mint: e.mint, symbol: e.symbol }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 1_000 })),
        pool(addr(`${e.symbol}-s`), { mint: e.mint, symbol: e.symbol }, { mint: WSOL, symbol: 'SOL' }, 'meteora', market({ '24h': 1_000 })),
      ]),
    ],
    { via: 'reconciliation', backfill: () => true },
  );
  await recomputeSummaries(ctx, [TTWO, ...extra.map((e) => e.mint)]);
  const tokens = new FakeTokenProvider();
  tokens.set(TTWO, { '1h': 40_000, '24h': 900_000 }, 205);
  for (const e of extra) tokens.set(e.mint, { '1h': 1_000, '24h': 10_000 }, 10);
  const script: DexApiScript = {
    dlmm: {
      [TTWO]: [
        meteoraPoolJson({ address: M_USDC, x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 2_000, '24h': 82_400 }, tvl: 90_000 }),
        meteoraPoolJson({ address: M_SOL, x: TTWO, xSymbol: 'TTWO', y: WSOL, ySymbol: 'SOL', volume: { '1h': 1_000, '24h': 21_800 }, tvl: 12_000 }),
      ],
      ...Object.fromEntries(
        extra.map((e) => [
          e.mint,
          [
            meteoraPoolJson({ address: addr(`${e.symbol}-u`), x: e.mint, xSymbol: e.symbol, y: USDC, ySymbol: 'USDC', volume: { '1h': 100, '24h': 1_000 } }),
            meteoraPoolJson({ address: addr(`${e.symbol}-s`), x: e.mint, xSymbol: e.symbol, y: WSOL, ySymbol: 'SOL', volume: { '1h': 100, '24h': 1_000 } }),
          ],
        ]),
      ),
    },
    damm: {},
  };
  const calls: string[] = [];
  const inner = dexApis(script, calls);
  // Controls: hold list requests until released; make listings for some assets fail outright.
  let release: (() => void) | null = null;
  let held: Promise<void> | null = null;
  const failing = new Set<string>();
  // A failing asset fails everywhere Meteora answers for it: its own listing, the batched listing (background ranking:
  // its pools are left out), and a direct fetch of one of its pools.
  const poolsOf = (mint: string) => ((script.dlmm![mint] ?? []) as { address: string }[]).map((p) => p.address);
  const fetchFn: FetchFn = async (url, init) => {
    const u = new URL(url);
    const q = u.searchParams.get('query');
    if (q && u.pathname === '/pools') {
      if (failing.has(q)) return new Response('unavailable', { status: 503 });
      if (held) await held;
    }
    if (u.searchParams.get('filter_by') && held) await held;
    if ([...failing].some((m) => poolsOf(m).some((a) => u.pathname.endsWith(`/pools/${a}`)))) return new Response('unavailable', { status: 503 });
    const res = await inner(url, init);
    if (!u.searchParams.get('filter_by') || failing.size === 0) return res;
    const body = (await res.json()) as { data: { token_x: { address: string }; token_y: { address: string } }[] };
    const data = body.data.filter((p) => !failing.has(p.token_x.address) && !failing.has(p.token_y.address));
    return Response.json({ ...body, total: data.length, data });
  };
  const core = liveCore({ tokens, fetchFn, now: opts.now, awaitBackground: true });
  core.setUniverse(await loadLiveUniverse(ctx.db));
  const api = testApp(core, { LIVE_DEX_SCOPE: 'meteora' });
  return {
    api,
    core,
    script,
    calls,
    tokens,
    failing,
    hold: () => {
      held = new Promise<void>((r) => {
        release = r;
      });
    },
    release: () => {
      release?.();
      held = null;
    },
    extra,
  };
}

const usdcRow = (r: AssetListResponse) => r.items.find((a) => a.mint === TTWO)!.meteora!.usdc!;

describe('stale-while-revalidate', () => {
  it('a central refresh in flight does not erase a still-valid value; the reply replaces it atomically when it lands', async () => {
    let t = Date.now();
    const { api, core, script, hold, release } = await seed({ now: () => t });
    const first = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(usdcRow(first)).toMatchObject({ volumes: { '24h': 82_400 }, liveAt: t });
    const fetchedAt = t;
    core.autoRefresh = false;

    // 30 s later the central pool pass is due; the upstream is slow (held). Readers are answered at once…
    hold();
    t += 30_000;
    (script.dlmm![TTWO]![0] as { volume: Record<string, number> }).volume['24h'] = 90_000;
    const pass = core.refreshPools();
    const during = await api<AssetListResponse>('/api/assets?timeframe=24h');
    // …with the previous value, still only 30 s old — not blank, not the new figure.
    expect(usdcRow(during)).toMatchObject({ volumes: { '24h': 82_400 }, liveAt: fetchedAt });
    expect(during.items.find((a) => a.mint === TTWO)).toMatchObject({ headlineStatus: 'live', priceUsd: 205 });

    // The slow reply lands: the next read shows the new value with its own fetch time (one atomic replacement).
    release();
    await pass;
    t += 1_000;
    const after = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(usdcRow(after)).toMatchObject({ volumes: { '24h': 90_000 }, liveAt: fetchedAt + 30_000 });
  });

  it('a failed refresh keeps the last valid value (marked stale, with its fetch time) — never zero, never another source — until pool values are withdrawn at 15 minutes', async () => {
    let t = Date.now();
    const { api, failing, tokens } = await seed({ now: () => t });
    const fetchedAt = t;
    await api<AssetListResponse>('/api/assets?timeframe=24h');
    failing.add(TTWO);
    tokens.failWith = new Error('jupiter down');
    t += 45_000;
    const stillFresh = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(usdcRow(stillFresh).volumes['24h']).toBe(82_400); // 45 s old: still live
    expect(usdcRow(stillFresh).stale).toBe(false);
    expect(stillFresh.items.find((a) => a.mint === TTWO)).toMatchObject({ headlineStatus: 'live', volume: 900_000 });
    t += 16_000; // 61 s since the fetch: the last valid pool value, marked stale
    const late = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(usdcRow(late)).toMatchObject({ volumes: { '24h': 82_400 }, liveAt: fetchedAt, stale: true });
    t += 2 * 60_000; // the token refresh is overdue too: its last valid snapshot, stale
    const row = (await api<AssetListResponse>('/api/assets?timeframe=24h')).items.find((a) => a.mint === TTWO)!;
    expect(row).toMatchObject({ headlineStatus: 'stale', headlineAt: fetchedAt, volume: 900_000 });
    t += 13 * 60_000; // past 15 minutes: pool values withdrawn
    const expired = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(expired.items.find((a) => a.mint === TTWO)!.meteora!.usdc?.liveAt ?? null).toBeNull();
  });

  it('a known pool the listing omits is re-fetched directly and keeps its values; a pool that is really gone becomes missing', async () => {
    let t = Date.now();
    const { api, script, calls } = await seed({ now: () => t });
    await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    // The search index skips TTWO/USDC for one listing; GET /pools/{address} still has it.
    script.omitFromList = [M_USDC];
    t += 30_000;
    calls.length = 0;
    const res = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(calls.some((u) => u.endsWith(`/pools/${M_USDC}`))).toBe(true);
    expect(res.pools.find((p) => p.address === M_USDC)).toMatchObject({ liveAt: t, volumes: { '24h': 82_400 } });
    // Now the pool is gone from Meteora altogether (list and detail): it is marked missing and not displayed.
    script.dlmm![TTWO] = script.dlmm![TTWO]!.filter((p) => (p as { address: string }).address !== M_USDC);
    t += 30_000;
    const gone = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(gone.pools.map((p) => p.address)).toEqual([M_SOL]);
  });

  it('a coverage dip serves the previous complete ranking (refreshing), never a partial one; it expires after its lifetime', async () => {
    let t = Date.now();
    const { api, core, failing, extra } = await seed({ now: () => t, extraAssets: 4 }); // 5 assets × 2 pools = 10 pools
    await api<AssetListResponse>('/api/assets?timeframe=1h&limit=1');
    await core.tick();
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h')).lpReady).toBe(true);
    // One asset's listing starts failing: after its snapshots expire, coverage is 8 / 10 = 80 % → still ready.
    failing.add(extra[0]!.mint);
    t += 61_000;
    await core.tick();
    const dip = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(dip.lpReady).toBe(true);
    expect(dip.lpStateByVenue!.meteora!.status).toBe('refreshing'); // 80 % is not a complete universe: no re-rank
    const ttwo = dip.items.find((a) => a.mint === TTWO)!.bestLpUsdc;
    expect(ttwo).not.toBeNull();
    // Two more fail: 4 / 10 live — the previous complete ranking is still what is served (same score), not a partial one.
    failing.add(extra[1]!.mint);
    failing.add(extra[2]!.mint);
    t += 61_000;
    await core.tick();
    const off = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(off.lpReady).toBe(true);
    expect(off.lpStateByVenue!.meteora!.status).toBe('refreshing');
    expect(off.items.find((a) => a.mint === TTWO)!.bestLpUsdc!.lp).toEqual(ttwo!.lp);
    // Past the 1H lifetime with no complete replacement: expired, no score.
    t += 60 * 60_000;
    await core.tick();
    const stale = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(stale.lpReady).toBe(false);
    expect(stale.lpStateByVenue!.meteora!.status).toBe('expired');
    expect(stale.items.find((a) => a.mint === TTWO)!.bestLpUsdc).toBeNull();
    // Recovery: everything answers again → ranked anew once ≥ 90 % is live.
    failing.clear();
    t += 61_000;
    await core.tick();
    const back = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(back.lpReady).toBe(true);
    expect(back.lpStateByVenue!.meteora!.status).toBe('ranked');
  });
});
