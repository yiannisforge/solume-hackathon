import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, CandidateListResponse, FiltersResponse, StatusResponse } from '../src/shared/api-types';
import { createApp } from '../src/worker/api/app';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import { FakeTokenProvider, USDC, WSOL, addr, count, market, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';

const TTWO = addr('TTWO-mint');
const QUIET = addr('QUIET-mint'); // trades on Jupiter but has no eligible pool
const FEE = addr('FEE-mint');
const app = createApp();
const api = async <T>(path: string): Promise<T> => {
  const res = await app.request(path, {}, env);
  expect(res.status, path).toBe(200);
  return (await res.json()) as T;
};

async function seed() {
  const ctx = testContext({
    sources: [
      staticSource('rwa:issuer', 'first_party', [
        rwaAsset(TTWO, 'TTWO', { issuerId: 'backpack', issuerName: 'Backpack Securities' }),
        rwaAsset(QUIET, 'QUIET'),
        rwaAsset(FEE, 'FEE', { issuerId: 'prestocks', issuerName: 'PreStocks', assetType: 'private_equity' }),
      ]),
    ],
  });
  await syncRwaSources(ctx);
  // Eligible pools, a huge Pump.fun pool, a PumpSwap meme pair and a USDT pool.
  await ingestPools(
    ctx,
    [
      pool(addr('m'), { mint: TTWO, symbol: 'TTWO' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 1_000 })),
      pool(addr('r'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'WSOL' }, 'raydium-clmm', market({ '1h': 500 })),
      pool(addr('pf'), { mint: TTWO, symbol: 'TTWO' }, { mint: WSOL, symbol: 'SOL' }, 'pump-fun', market({ '1h': 50_000_000 }), { poolCreatedAt: Date.now() - 60_000 }),
      pool(addr('ps'), { mint: addr('meme'), symbol: 'MEME' }, { mint: TTWO, symbol: 'TTWO' }, 'pumpswap', market({ '1h': 40_000_000 })),
      pool(addr('usdt'), { mint: TTWO, symbol: 'TTWO' }, { mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', symbol: 'USDT' }, 'orca', market({ '1h': 30_000_000 })),
      pool(addr('fee-pool'), { mint: FEE, symbol: 'FEE' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '1h': 10 })),
    ],
    { via: 'new_pool_feed' },
  );
  await recomputeSummaries(ctx, [TTWO, QUIET, FEE]);
  const tokens = new FakeTokenProvider();
  tokens.set(TTWO, { '1h': 2_000, '24h': 20_000 });
  tokens.set(QUIET, { '1h': 900, '24h': 9_000 });
  tokens.set(FEE, { '1h': 100, '24h': 1_000 });
  await refreshTokenMarkets(ctx, tokens, 2);
  await env.DB.prepare(`UPDATE assets SET token_program = 'token-2022', has_transfer_fee = 1, current_transfer_fee_bps = 100, transfer_fee_config_authority_present = 1, transfer_fee_last_checked = ?2 WHERE mint = ?1`)
    .bind(FEE, Date.now())
    .run();
  return ctx;
}

beforeEach(resetDb);

describe('Markets API after eligibility rules', () => {
  it('9. Pump.fun (and other ineligible) volume does not affect Markets', async () => {
    await seed();
    expect(await count('pools', 'eligible = 1')).toBe(3);
    expect(await count('pools', "dex_id IN ('pump-fun','pumpswap')")).toBe(0); // never stored as markets
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    const ttwo = list.items.find((a) => a.mint === TTWO)!;
    expect(ttwo).toMatchObject({ volume: 2_000, poolVolume: 1_500, poolCount: 2 });
    expect(ttwo.dexes.map((d) => d.dexId)).toEqual(['meteora', 'raydium-clmm']);
    expect(ttwo.hasNewPool).toBe(true); // from the eligible new pools only
    expect(list.totalVolume).toBe(2_100); // TTWO + FEE (QUIET hidden: no eligible pool)

    const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=1h`);
    expect(pools.pools.map((p) => p.pair)).toEqual(['TTWO / USDC', 'TTWO / SOL']);
    expect(pools.pools.every((p) => p.quoteKind === 'USDC' || p.quoteKind === 'SOL')).toBe(true);
    expect(pools.totalVolume).toBe(1_500);

    const filters = await api<FiltersResponse>('/api/filters');
    expect(filters.dexes.map((d) => d.id).sort()).toEqual(['meteora', 'raydium-clmm']);
    const status = await api<StatusResponse>('/api/status');
    expect(status.counts).toMatchObject({ pools: 3, dexes: 2 });
  });

  it('18/19. assets without eligible pools are hidden by default and shown with "include assets without pools"', async () => {
    await seed();
    const def = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(def.items.map((a) => a.symbol)).not.toContain('QUIET');
    const all = await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all');
    const quiet = all.items.find((a) => a.symbol === 'QUIET')!;
    expect(quiet).toMatchObject({ poolCount: 0, poolVolume: 0, volume: 900 }); // trades elsewhere, no eligible Solume pool
    expect(quiet.dexes).toEqual([]);
  });

  it('transfer-fee filter and API field', async () => {
    await seed();
    const bearing = await api<AssetListResponse>('/api/assets?fee=bearing');
    expect(bearing.items.map((a) => a.symbol)).toEqual(['FEE']);
    expect(bearing.items[0]!.transferFee).toMatchObject({ currentBps: 100, mutable: true, tokenProgram: 'token-2022' });
    const none = await api<AssetListResponse>('/api/assets?fee=none');
    expect(none.items.map((a) => a.symbol)).toEqual(['TTWO']);
  });

  it('New-only filter', async () => {
    await seed();
    const fresh = await api<AssetListResponse>('/api/assets?new=1');
    expect(fresh.items.map((a) => a.symbol).sort()).toEqual(['FEE', 'TTWO']); // their eligible pools are new
  });

  it('14. the candidate / verification backend still works without a Candidates nav item', async () => {
    const ctx = await seed();
    const mint = addr('maybe-stock');
    await ingestPools(ctx, [pool(addr('cand-pool'), { mint, symbol: 'NVDAx', name: 'NVIDIA xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 1 }))], {
      via: 'new_pool_feed',
    });
    const c = await api<CandidateListResponse>('/api/candidates');
    expect(c.items.map((x) => x.mint)).toContain(mint);
    expect(await count('assets', 'mint = ?1', mint)).toBe(0);
    // The SPA still serves the secondary route.
    expect((await app.request('/api/candidates?status=candidate', {}, env)).status).toBe(200);
  });
});
