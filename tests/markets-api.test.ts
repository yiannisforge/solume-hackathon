import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, AssetPoolsResponse, CandidateListResponse, FiltersResponse, StatusResponse } from '../src/shared/api-types';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { refreshTokenMarkets } from '../src/worker/services/token-markets';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  count,
  dexApis,
  liveCore,
  market,
  meteoraPoolJson,
  pool,
  raydiumPoolJson,
  resetDb,
  rwaAsset,
  staticSource,
  testApp,
  testContext,
} from './helpers';
import { env } from 'cloudflare:workers';

const TTWO = addr('TTWO-mint');
const QUIET = addr('QUIET-mint'); // trades on Jupiter but has no eligible pool
const FEE = addr('FEE-mint');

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
    { via: 'reconciliation' },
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
  // The live native sources serve the same eligible pools.
  const calls: string[] = [];
  const fetchFn = dexApis(
    {
      dlmm: {
        [TTWO]: [meteoraPoolJson({ address: addr('m'), x: TTWO, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 1_000, '24h': 12_000 } })],
        [FEE]: [meteoraPoolJson({ address: addr('fee-pool'), x: FEE, xSymbol: 'FEE', y: USDC, ySymbol: 'USDC', volume: { '1h': 10, '24h': 100 } })],
      },
      raydium: [raydiumPoolJson({ id: addr('r'), mintA: TTWO, symA: 'TTWO', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 8_000 })],
    },
    calls,
  );
  const core = liveCore({ tokens, fetchFn });
  return { ctx, api: testApp(core), core, calls };
}

beforeEach(resetDb);

describe('Markets API after eligibility rules', () => {
  it('9. Pump.fun (and other ineligible) volume does not affect Markets', async () => {
    const { api } = await seed();
    expect(await count('pools', 'eligible = 1')).toBe(3);
    expect(await count('pools', "dex_id IN ('pump-fun','pumpswap')")).toBe(0); // never stored as markets
    const list = await api<AssetListResponse>('/api/assets?timeframe=24h');
    const ttwo = list.items.find((a) => a.mint === TTWO)!;
    expect(ttwo).toMatchObject({ volume: 20_000, poolCount: 2, headlineStatus: 'live' });
    // Live eligible pool volume only: Meteora 12k + Raydium 8k (Pump.fun, PumpSwap, USDT never counted).
    expect(ttwo.split).toMatchObject({ status: 'ok', total: 20_000, meteoraShare: 0.6, top: { family: 'meteora' } });
    expect(list.totalVolume).toBe(21_000); // TTWO + FEE (QUIET hidden: no eligible pool)

    const pools = await api<AssetPoolsResponse>(`/api/assets/${TTWO}/pools?timeframe=24h`);
    expect(pools.pools.map((p) => p.pair)).toEqual(['TTWO / USDC', 'TTWO / SOL']);
    expect(pools.pools.every((p) => p.quoteKind === 'USDC' || p.quoteKind === 'SOL')).toBe(true);

    const filters = await api<FiltersResponse>('/api/filters');
    expect(filters.dexes.map((d) => d.id).sort()).toEqual(['meteora', 'raydium-clmm']);
    const status = await api<StatusResponse>('/api/status');
    expect(status.counts).toMatchObject({ pools: 3, dexes: 2 });
    expect(status.live.liveAssets).toBe(2);
  });

  it('18/19. assets without eligible pools are hidden by default and shown with "include assets without pools"', async () => {
    const { api } = await seed();
    const def = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(def.items.map((a) => a.symbol)).not.toContain('QUIET');
    const all = await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all');
    const quiet = all.items.find((a) => a.symbol === 'QUIET')!;
    expect(quiet).toMatchObject({ poolCount: 0, volume: 900, split: null }); // trades elsewhere, no eligible Solume pool
    expect(quiet.dexes).toEqual([]);
  });

  it('transfer-fee filter and API field', async () => {
    const { api } = await seed();
    const bearing = await api<AssetListResponse>('/api/assets?fee=bearing');
    expect(bearing.items.map((a) => a.symbol)).toEqual(['FEE']);
    expect(bearing.items[0]!.transferFee).toMatchObject({ currentBps: 100, mutable: true, tokenProgram: 'token-2022' });
    const none = await api<AssetListResponse>('/api/assets?fee=none');
    expect(none.items.map((a) => a.symbol)).toEqual(['TTWO']);
  });

  it('14. the candidate / verification backend still works without a Candidates nav item', async () => {
    const { ctx, api } = await seed();
    const mint = addr('maybe-stock');
    await ingestPools(ctx, [pool(addr('cand-pool'), { mint, symbol: 'NVDAx', name: 'NVIDIA xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 1 }))], {
      via: 'reconciliation',
    });
    const c = await api<CandidateListResponse>('/api/candidates');
    expect(c.items.map((x) => x.mint)).toContain(mint);
    expect(await count('assets', 'mint = ?1', mint)).toBe(0);
    expect((await api<CandidateListResponse>('/api/candidates?status=candidate')).items.length).toBeGreaterThan(0);
  });
});
