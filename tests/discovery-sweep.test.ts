/**
 * Pool discovery: the full-universe Meteora sweep (every verified / corroborated asset about once an hour, whether or
 * not Jupiter knows it) and immediate storage of new pools the live service's central listing finds.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { runReconcile } from '../src/worker/jobs/reconcile';
import { meteoraDammPoolSource, meteoraPoolSource } from '../src/worker/providers/pools/meteora-pools';
import { DISCOVERY_SWEEP, discoverFreePools, persistDiscoveredPools } from '../src/worker/services/free-pools';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { USDC, WSOL, addr, count, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext, type DexApiScript } from './helpers';

beforeEach(resetDb);

const METEORA = [meteoraPoolSource, meteoraDammPoolSource];
const FAR = () => Date.now() + 60_000;

async function seed(mints: string[]) {
  await syncRwaSources(
    testContext({
      sources: [
        staticSource(
          'rwa:issuer',
          'first_party',
          mints.map((m, i) => rwaAsset(m, `A${i}x`)),
        ),
      ],
    }),
  );
}

const usdcPool = (
  address: string,
  mint: string,
  o: {
    v24?: number;
    v1?: number;
    tvl?: number;
    createdAt?: number;
    quote?: string;
  } = {},
) =>
  meteoraPoolJson({
    address,
    x: mint,
    xSymbol: 'Ax',
    y: o.quote ?? USDC,
    ySymbol: o.quote === WSOL ? 'SOL' : 'USDC',
    volume: { '1h': o.v1 ?? 100, '24h': o.v24 ?? 20_000 },
    tvl: o.tvl ?? 8_000,
    ...(o.createdAt ? { createdAt: o.createdAt } : {}),
  });

function sweepContext(script: DexApiScript, calls: string[] = []) {
  return testContext({ fetchFn: dexApis(script, calls), poolSources: METEORA });
}

/** The mints each batched listing asked for (filter_by=token_x=[…] / token_y=[…]). */
function listedMints(calls: string[]): Set<string> {
  const out = new Set<string>();
  for (const c of calls) {
    const f = new URL(c).searchParams.get('filter_by');
    const m = f ? /=\[([^\]]*)\]$/.exec(f) : null;
    m?.[1]!.split(',').forEach((x) => out.add(x));
  }
  return out;
}

const sweepState = async () =>
  JSON.parse((await env.DB.prepare(`SELECT cursor FROM source_sync_state WHERE source_id = 'job:reconcile'`).first<{ cursor: string }>())!.cursor) as { after: string | null; leaseUntil: number };

describe('full-universe Meteora discovery sweep', () => {
  it('discovers the pool of a verified asset Jupiter does not know (no token-market row), in batched listings only', async () => {
    const UNK = addr('unknown-to-jupiter');
    await seed([UNK]);
    expect(await count('token_market_state')).toBe(0);
    const calls: string[] = [];
    const stats = await runReconcile(sweepContext({ dlmm: { [UNK]: [usdcPool(addr('p-unk'), UNK)] } }, calls), { maxDurationMs: 30_000 });
    expect(await env.DB.prepare(`SELECT rwa_mint, eligible, quote_kind, discovered_via FROM pools WHERE address = ?1`).bind(addr('p-unk')).first()).toEqual({
      rwa_mint: UNK,
      eligible: 1,
      quote_kind: 'USDC',
      discovered_via: 'reconciliation',
    });
    // DLMM + DAMM v2, token_x + token_y: 4 listing calls for the whole (one-batch) universe; never a per-asset query.
    expect(calls).toHaveLength(4);
    expect(calls.every((c) => new URL(c).searchParams.has('filter_by'))).toBe(true);
    const free = stats['free'] as {
      poolsFound: number;
      newPools: number;
      sweep: { calls: number; universe: number; completedSweep: boolean };
    };
    expect(free).toMatchObject({
      poolsFound: 1,
      newPools: 1,
      sweep: { calls: 4, universe: 1, completedSweep: true },
    });
    expect(stats['stopped']).toBeNull();
    // The new pool joins the universe the live service loads (displayable: liquidity >= $100 / 24 h volume).
    const { loadLiveUniverse } = await import('../src/worker/live/universe');
    expect((await loadLiveUniverse(env.DB, ['meteora'])).find((a) => a.mint === UNK)?.pools.map((p) => p.address)).toEqual([addr('p-unk')]);
  });

  it('covers the whole universe once an hour (a quarter per 15-minute run, from a cursor); active assets are listed every run', async () => {
    const mints = Array.from({ length: 10 }, (_, i) => addr(`asset-${i}`)).sort();
    await seed(mints);
    const quietLate = mints[8]!;
    const activeLast = mints[9]!;
    // Only activeLast traded in the last hour (a recent Jupiter figure); everything else is quiet / unknown to Jupiter.
    await env.DB.prepare(`INSERT INTO token_market_state (mint, captured_at, source, volume_1h, volume_24h, next_refresh_at) VALUES (?1, ?2, 'market:jupiter', 5000, 90000, 0)`)
      .bind(activeLast, Date.now())
      .run();
    const script: DexApiScript = {
      dlmm: {
        [quietLate]: [usdcPool(addr('p-quiet'), quietLate)],
        [activeLast]: [usdcPool(addr('p-active'), activeLast)],
      },
    };
    const perRun = Math.ceil(mints.length / DISCOVERY_SWEEP.runsPerSweep);
    expect(perRun).toBe(3);
    const seen = new Set<string>();
    const found: string[][] = [];
    for (let run = 0; run < 4; run++) {
      const calls: string[] = [];
      const s = await discoverFreePools(sweepContext(script, calls), {
        maxAssets: 80,
        deadline: FAR(),
        spacingMs: 0,
      });
      listedMints(calls).forEach((m) => seen.add(m));
      found.push((await env.DB.prepare(`SELECT address FROM pools ORDER BY address`).all<{ address: string }>()).results.map((r) => r.address));
      expect(listedMints(calls).has(activeLast)).toBe(true); // every run
      expect(s.sweep?.completedSweep).toBe(run === 3); // the 4th run reaches the last asset
    }
    expect(found[0]).toEqual([addr('p-active')]); // the active asset first, outside its slice
    expect(found[1]).toEqual([addr('p-active')]);
    expect(found[2]).toEqual([addr('p-active'), addr('p-quiet')].sort()); // the quiet asset in its own slice (run 3)
    expect(seen).toEqual(new Set(mints)); // nothing skipped
    // The 4th run lists the remaining asset and ends the sweep; the next run starts again from the first asset.
    expect((await sweepState()).after).toBeNull();
    const calls: string[] = [];
    await discoverFreePools(sweepContext(script, calls), { maxAssets: 80, deadline: FAR(), spacingMs: 0 });
    // The new slice, plus the active assets: activeLast (Jupiter) and now quietLate, whose stored pool traded in the last hour.
    expect(listedMints(calls)).toEqual(new Set([...mints.slice(0, 3), quietLate, activeLast]));
  });

  it('two runs never sweep at once (lease); an expired lease is taken over, a finished run releases it', async () => {
    const A = addr('lease-asset');
    await seed([A]);
    const now = Date.now();
    await env.DB.prepare(`INSERT INTO source_sync_state (source_id, kind, cursor) VALUES ('job:reconcile', 'job', ?1)`)
      .bind(JSON.stringify({ after: null, leaseUntil: now + 60_000 }))
      .run();
    const calls: string[] = [];
    const held = await discoverFreePools(sweepContext({ dlmm: { [A]: [usdcPool(addr('p-lease'), A)] } }, calls), { maxAssets: 80, deadline: FAR(), spacingMs: 0 });
    expect(held.sweep).toEqual({ skipped: 'running' });
    expect(calls).toHaveLength(0);
    await env.DB.prepare(`UPDATE source_sync_state SET cursor = ?1 WHERE source_id = 'job:reconcile'`)
      .bind(JSON.stringify({ after: null, leaseUntil: now - 1 }))
      .run();
    const taken = await discoverFreePools(sweepContext({ dlmm: { [A]: [usdcPool(addr('p-lease'), A)] } }, calls), { maxAssets: 80, deadline: FAR(), spacingMs: 0 });
    expect(taken.sweep?.completedSweep).toBe(true);
    expect((await sweepState()).leaseUntil).toBe(0);
    expect(await count('pools', 'address = ?1', addr('p-lease'))).toBe(1);
  });

  it('a slow run stops at its deadline and the next run continues from the cursor (no backlog)', async () => {
    const mints = Array.from({ length: 6 }, (_, i) => addr(`slow-${i}`)).sort();
    await seed(mints);
    const calls: string[] = [];
    // Deadline already passed: nothing is listed, the cursor stays and the lease is released.
    const late = await discoverFreePools(sweepContext({}, calls), {
      maxAssets: 80,
      deadline: Date.now() - 1,
      spacingMs: 0,
    });
    expect(late.sweep).toMatchObject({ batches: 0, completedSweep: false });
    expect(calls).toHaveLength(0);
    expect(await sweepState()).toMatchObject({ after: null, leaseUntil: 0 });
    await discoverFreePools(sweepContext({}, calls), {
      maxAssets: 80,
      deadline: FAR(),
      spacingMs: 0,
    });
    expect([...listedMints(calls)]).toEqual(mints.slice(0, 2)); // ceil(6 / 4) = 2 per run, from the start
  });

  it('stores each pool once: repeated sweeps add no duplicates and leave stored pools, their state and history untouched', async () => {
    const A = addr('dup-asset');
    await seed([A]);
    const ctx = testContext();
    const OLD = addr('p-known');
    const capturedAt = Date.now() - 3 * 60_000;
    await ingestPools(ctx, [pool(OLD, { mint: A, symbol: 'Ax' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '5m': 40, '1h': 900, '24h': 50_000 }, { liquidityUsd: 9_000, capturedAt }))], {
      via: 'reconciliation',
      backfill: () => true,
    });
    const before = await env.DB.prepare(`SELECT * FROM pool_market_state WHERE pool_address = ?1`).bind(OLD).first();
    const script: DexApiScript = {
      dlmm: {
        [A]: [usdcPool(OLD, A, { v24: 70_000 }), usdcPool(addr('p-old-new'), A), usdcPool(addr('p-fresh'), A, { createdAt: Date.now() - 60_000 })],
      },
      damm: { [A]: [usdcPool(addr('p-damm'), A, { quote: WSOL })] },
    };
    for (let i = 0; i < 3; i++)
      await discoverFreePools(sweepContext(script), {
        maxAssets: 80,
        deadline: FAR(),
        spacingMs: 0,
      });
    expect(await count('pools', 'rwa_mint = ?1', A)).toBe(4);
    expect(await count('discovery_events', "event_type = 'pool_discovered' AND pool = ?1", addr('p-old-new'))).toBe(1);
    expect(await count('discovery_events', "event_type = 'pool_discovered' AND pool = ?1", OLD)).toBe(1); // only its original discovery
    // The stored, displayable pool is not rewritten by discovery: its state (incl. the history-derived 5M) is kept.
    expect(await env.DB.prepare(`SELECT * FROM pool_market_state WHERE pool_address = ?1`).bind(OLD).first()).toEqual(before);
    // NEW only for a pool created recently; an older pool found now is existing history.
    const flags = await env.DB.prepare(`SELECT address, is_backfill FROM pools WHERE rwa_mint = ?1 ORDER BY address`).bind(A).all<{ address: string; is_backfill: number }>();
    expect(Object.fromEntries(flags.results.map((r) => [r.address, r.is_backfill]))).toMatchObject({
      [addr('p-old-new')]: 1,
      [addr('p-fresh')]: 0,
      [addr('p-damm')]: 1,
    });
  });

  it('keeps every eligibility rule: SOL / USDC quotes only, no asset/asset pairs, no blacklisted or dust pools, verified assets only', async () => {
    const A = addr('elig-a');
    const B = addr('elig-b');
    const CAND = addr('elig-candidate');
    const REJ = addr('elig-rejected');
    await seed([A, B, REJ]);
    await env.DB.prepare(`UPDATE assets SET verification_status = 'rejected' WHERE mint = ?1`).bind(REJ).run();
    const blacklisted = {
      ...usdcPool(addr('p-black'), A),
      is_blacklisted: true,
    };
    const calls: string[] = [];
    // Two swept assets: one per run (a quarter of the universe, rounded up), so two runs make a full sweep.
    for (let run = 0; run < 2; run++)
      await discoverFreePools(
        sweepContext(
          {
            dlmm: {
              [A]: [
                usdcPool(addr('p-ok'), A),
                usdcPool(addr('p-usdt'), A, { quote: addr('USDT-mint') }), // another quote
                meteoraPoolJson({
                  address: addr('p-pair'),
                  x: A,
                  xSymbol: 'Ax',
                  y: B,
                  ySymbol: 'Bx',
                  volume: { '1h': 50, '24h': 9_000 },
                  tvl: 9_000,
                }), // asset/asset
                blacklisted,
                usdcPool(addr('p-dust'), A, { v1: 0, v24: 0, tvl: 50 }), // dust: under $100 and no 24 h volume
              ],
              [CAND]: [usdcPool(addr('p-cand'), CAND)], // an unverified mint's pool
              [REJ]: [usdcPool(addr('p-rej'), REJ)],
            },
          },
          calls,
        ),
        { maxAssets: 80, deadline: FAR(), spacingMs: 0 },
      );
    const stored = (
      await env.DB.prepare(`SELECT address FROM pools`).all<{
        address: string;
      }>()
    ).results.map((r) => r.address);
    expect(stored).toEqual([addr('p-ok')]);
    expect(listedMints(calls)).toEqual(new Set([A, B])); // rejected assets and candidates are not swept
    expect(await count('candidate_assets')).toBe(0); // discovery never creates candidates
  });

  it('a failed listing is retried once in the same run and never stalls the sweep', async () => {
    const A = addr('retry-asset');
    await seed([A]);
    // 3 consecutive 503s exhaust one listing call's own retries: the batch fails, then succeeds on its retry.
    const s = await discoverFreePools(
      sweepContext({
        dlmm: { [A]: [usdcPool(addr('p-retry'), A)] },
        fail: { dlmm: 3 },
      }),
      { maxAssets: 80, deadline: FAR(), spacingMs: 0 },
    );
    expect(s.sweep).toMatchObject({
      batches: 2,
      failedBatches: 1,
      completedSweep: true,
    });
    expect(await count('pools', 'address = ?1', addr('p-retry'))).toBe(1);
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'pools:meteora'`).first()).toMatchObject({ status: 'degraded' });
  });
});

describe('immediate storage of pools found by the live listing', () => {
  it('a new live pool of a universe asset is stored at once and joins the universe (refresh, history, scoring) without discovery', async () => {
    const T = addr('live-ttwo');
    await seed([T]);
    const KNOWN = addr('m-known');
    const NEW = addr('m-new');
    await ingestPools(testContext(), [pool(KNOWN, { mint: T, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 100_000 }, { liquidityUsd: 20_000 }))], {
      via: 'reconciliation',
      backfill: () => true,
    });
    const calls: string[] = [];
    const fetchFn = dexApis(
      {
        dlmm: {
          [T]: [
            usdcPool(KNOWN, T, { v24: 100_000, tvl: 20_000 }),
            usdcPool(NEW, T, {
              v1: 800,
              v24: 30_000,
              tvl: 15_000,
              quote: WSOL,
            }),
            usdcPool(addr('m-dust'), T, { v1: 0, v24: 0, tvl: 20 }),
            usdcPool(addr('m-usdt'), T, { quote: addr('USDT-mint') }),
          ],
        },
      },
      calls,
    );
    const persisted: string[][] = [];
    const core = liveCore({
      fetchFn,
      persistPools: async (pools) => {
        persisted.push(pools.map((p) => p.address));
        await persistDiscoveredPools(testContext(), pools);
      },
    });
    await core.runCentralJobs(['meteora']);
    // Stored in the same central pass, once; the dust pool and the other-quote pool are neither stored nor adopted.
    expect(persisted).toEqual([[NEW]]);
    expect(await env.DB.prepare(`SELECT rwa_mint, quote_kind FROM pools WHERE address = ?1`).bind(NEW).first()).toEqual({ rwa_mint: T, quote_kind: 'SOL' });
    expect(await count('pools', 'address IN (?1, ?2)', addr('m-dust'), addr('m-usdt'))).toBe(0);
    expect(
      core
        .universeAssets()
        .find((a) => a.mint === T)
        ?.pools.map((p) => p.address)
        .sort(),
    ).toEqual([KNOWN, NEW].sort());
    // In the history pass of the current bucket like any universe pool that traded (5M / 15M / 30M / 6H from Meteora's history).
    await core.runCentralJobs(['meteora']); // the universe reloaded from D1 now holds it
    expect(calls.some((c) => c.includes(`/pools/${NEW}/volume/history`))).toBe(true);
    // Found again on every pass: never stored twice.
    expect(persisted).toHaveLength(1);
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
    expect(await count('discovery_events', "event_type = 'pool_discovered' AND pool = ?1", NEW)).toBe(1);
    expect(core.stats().universe.adopted).toMatchObject({
      adopted: 1,
      persisted: 1,
      persistFailures: 0,
    });
  });

  it('a failed store is retried after the next universe reload (the pool is not lost)', async () => {
    const T = addr('live-retry');
    await seed([T]);
    const KNOWN = addr('r-known');
    const NEW = addr('r-new');
    await ingestPools(testContext(), [pool(KNOWN, { mint: T, symbol: 'Tx' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 100_000 }, { liquidityUsd: 20_000 }))], {
      via: 'reconciliation',
      backfill: () => true,
    });
    const fetchFn = dexApis({
      dlmm: { [T]: [usdcPool(KNOWN, T), usdcPool(NEW, T, { quote: WSOL })] },
    });
    let fail = true;
    const core = liveCore({
      fetchFn,
      persistPools: async (pools) => {
        if (fail) throw new Error('D1 unavailable');
        await persistDiscoveredPools(testContext(), pools);
      },
    });
    await core.runCentralJobs(['meteora']);
    expect(await count('pools', 'address = ?1', NEW)).toBe(0);
    expect(core.stats().universe.adopted).toMatchObject({
      adopted: 1,
      persisted: 0,
      persistFailures: 1,
    });
    fail = false;
    await core.runCentralJobs(['meteora']); // the reload from D1 does not hold it: found again, stored now
    expect(await count('pools', 'address = ?1', NEW)).toBe(1);
  });
});
