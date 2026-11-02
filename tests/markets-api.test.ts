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
    const { api, core } = await seed();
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
    // Provider / job health is owner-only now.
    const status = await testApp(core, { ADMIN_TOKEN: 'owner' })<StatusResponse>('/api/status', 200, { headers: { authorization: 'Bearer owner' } });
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

  it('14. the candidate / verification backend still works, behind the owner token (no public page or endpoint)', async () => {
    const { ctx, api, core } = await seed();
    const mint = addr('maybe-stock');
    await ingestPools(ctx, [pool(addr('cand-pool'), { mint, symbol: 'NVDAx', name: 'NVIDIA xStock' }, { mint: USDC, symbol: 'USDC' }, 'raydium', market({ '1h': 1 }))], {
      via: 'reconciliation',
    });
    await api<unknown>('/api/candidates', 404); // no ADMIN_TOKEN configured: not found
    const owner = testApp(core, { ADMIN_TOKEN: 'owner' });
    await owner<unknown>('/api/candidates', 401); // configured, no bearer token
    const auth = { headers: { authorization: 'Bearer owner' } };
    const c = await owner<CandidateListResponse>('/api/candidates', 200, auth);
    expect(c.items.map((x) => x.mint)).toContain(mint);
    expect(await count('assets', 'mint = ?1', mint)).toBe(0);
    expect((await owner<CandidateListResponse>('/api/candidates?status=candidate', 200, auth)).items.length).toBeGreaterThan(0);
  });

  it('1. Meteora-focused "has markets": an asset with only Raydium / Orca pools is hidden unless "Include assets without Meteora pools" is on', async () => {
    const { api: multiDex, core } = await seed();
    // SYRUPUSDC-like: verified, trading on Jupiter, with an Orca and a Raydium CPMM pool but no Meteora pool.
    const SYRUP = addr('SYRUP-mint');
    const extra = testContext({ sources: [staticSource('rwa:issuer-2', 'first_party', [rwaAsset(SYRUP, 'SYRUPUSDC', { issuerId: 'maple', issuerName: 'Maple' })])] });
    await syncRwaSources(extra);
    await ingestPools(
      extra,
      [
        pool(addr('syrup-orca'), { mint: SYRUP, symbol: 'SYRUPUSDC' }, { mint: USDC, symbol: 'USDC' }, 'orca', market({ '1h': 5_000, '24h': 90_000 })),
        pool(addr('syrup-ray'), { mint: SYRUP, symbol: 'SYRUPUSDC' }, { mint: WSOL, symbol: 'SOL' }, 'raydium-cpmm', market({ '1h': 500, '24h': 9_000 })),
      ],
      { via: 'reconciliation' },
    );
    await recomputeSummaries(extra, [SYRUP]);
    const syrupTokens = new FakeTokenProvider();
    syrupTokens.set(SYRUP, { '1h': 777, '24h': 7_770 });
    await refreshTokenMarkets(extra, syrupTokens, 2);
    const api = testApp(core, { LIVE_DEX_SCOPE: 'meteora' });

    const def = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(def.items.map((a) => a.symbol).sort()).toEqual(['FEE', 'TTWO']); // Meteora pools only count
    expect(def.total).toBe(2);
    expect(def.items.find((a) => a.symbol === 'TTWO')!.meteora!.usdc).not.toBeNull();
    const all = await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all');
    expect(all.items.map((a) => a.symbol).sort()).toEqual(['FEE', 'QUIET', 'SYRUPUSDC', 'TTWO']);
    expect(all.total).toBe(4);
    expect(all.items.find((a) => a.symbol === 'SYRUPUSDC')).toMatchObject({ poolCount: 2, meteora: { usdc: null, sol: null, otherCount: 0 } });
    // Search, sort, pagination and filters all work on the filtered set (no empty slots for hidden assets).
    expect((await api<AssetListResponse>('/api/assets?search=SYRUP')).total).toBe(0);
    expect((await api<AssetListResponse>('/api/assets?search=SYRUP&markets=all')).items.map((a) => a.symbol)).toEqual(['SYRUPUSDC']);
    expect((await api<AssetListResponse>('/api/assets?sort=symbol&direction=asc')).items.map((a) => a.symbol)).toEqual(['FEE', 'TTWO']);
    const page = await api<AssetListResponse>('/api/assets?limit=1&offset=1&sort=symbol&direction=asc');
    expect(page.items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect(page.total).toBe(2);
    expect((await api<AssetListResponse>('/api/assets?issuer=maple')).total).toBe(0);
    expect((await api<AssetListResponse>('/api/assets?issuer=maple&markets=all')).total).toBe(1);
    const filters = await api<FiltersResponse>('/api/filters');
    expect(filters.issuers.find((i) => i.id === 'maple')).toBeUndefined();
    expect(filters.issuers.find((i) => i.id === 'backpack')).toMatchObject({ count: 1 });
    // The retained multi-DEX scope (LIVE_DEX_SCOPE=all) still counts any eligible pool as a market.
    expect((await multiDex<AssetListResponse>('/api/assets?timeframe=1h')).items.map((a) => a.symbol).sort()).toEqual(['FEE', 'SYRUPUSDC', 'TTWO']);
  });

  it('6. DEX × quote selection: the universe is "has an eligible pool on a selected DEX in a selected quote", in the query, combined with every other filter', async () => {
    const { ctx, core } = await seed();
    // FEE gets a Meteora SOL pool as well as its USDC pool; TTWO has a Meteora USDC pool and a Raydium SOL pool.
    await ingestPools(ctx, [pool(addr('fee-sol'), { mint: FEE, symbol: 'FEE' }, { mint: WSOL, symbol: 'SOL' }, 'meteora', market({ '1h': 5, '24h': 50 }))], { via: 'reconciliation' });
    await recomputeSummaries(ctx, [FEE]);
    const tracked = testApp(core, { LIVE_DEX_SCOPE: 'tracked' });
    const symbols = async (q: string, app = tracked) => (await app<AssetListResponse>(`/api/assets?timeframe=1h&${q}`)).items.map((a) => a.symbol).sort();
    // Default: every tracked DEX, both quotes.
    expect(await symbols('')).toEqual(['FEE', 'TTWO']);
    // Quote only.
    expect(await symbols('quote=usdc')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('quote=sol')).toEqual(['FEE', 'TTWO']); // TTWO's SOL pool is on Raydium, a tracked DEX
    expect(await symbols('quote=sol,usdc')).toEqual(['FEE', 'TTWO']);
    // DEX only.
    expect(await symbols('dex=meteora')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('dex=raydium')).toEqual(['TTWO']);
    expect(await symbols('dex=orca')).toEqual([]); // TTWO's Orca pool is USDT-quoted: not eligible
    expect(await symbols('dex=meteora,raydium')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('dex=raydium,orca')).toEqual(['TTWO']);
    // Combined.
    expect(await symbols('dex=raydium&quote=usdc')).toEqual([]); // TTWO has Raydium SOL but no Raydium USDC
    expect(await symbols('dex=raydium&quote=sol')).toEqual(['TTWO']);
    expect(await symbols('dex=meteora&quote=sol')).toEqual(['FEE']);
    expect(await symbols('dex=meteora,orca&quote=sol')).toEqual(['FEE']);
    expect(await symbols('dex=orca&quote=sol')).toEqual([]);
    expect(await symbols('dex=meteora,raydium,orca&quote=usdc')).toEqual(['FEE', 'TTWO']);
    // Legacy URLs degrade to everything: `all`, `both`, unknown tokens.
    expect(await symbols('quote=all')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('quote=both')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('dex=all')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('quote=eth')).toEqual(['FEE', 'TTWO']);
    expect(await symbols('dex=pumpswap')).toEqual(['FEE', 'TTWO']);
    // "Include assets without matching pools" lifts the pool requirement entirely (no hidden Meteora prerequisite).
    expect(await symbols('dex=raydium&quote=usdc&markets=all')).toEqual(['FEE', 'QUIET', 'TTWO']);
    expect(await symbols('quote=sol&markets=all')).toEqual(['FEE', 'QUIET', 'TTWO']);
    // Combined with search, issuer, type, fee and verification filters; counts and pages follow the filtered set.
    expect(await symbols('dex=raydium&search=TTWO')).toEqual(['TTWO']);
    expect(await symbols('dex=raydium&search=FEE')).toEqual([]);
    expect(await symbols('quote=sol&issuer=prestocks')).toEqual(['FEE']);
    expect(await symbols('dex=raydium&issuer=prestocks')).toEqual([]);
    expect(await symbols('quote=usdc&type=stock')).toEqual(['TTWO']);
    expect(await symbols('quote=usdc&fee=bearing')).toEqual(['FEE']);
    expect(await symbols('quote=usdc&status=verified')).toEqual(['FEE', 'TTWO']);
    expect((await tracked<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium')).total).toBe(1);
    expect((await tracked<AssetListResponse>('/api/assets?timeframe=1h&dex=raydium&quote=usdc')).total).toBe(0);
    const page = await tracked<AssetListResponse>('/api/assets?timeframe=1h&quote=usdc&sort=symbol&direction=asc&limit=1&offset=1');
    expect(page.items.map((a) => a.symbol)).toEqual(['TTWO']);
    expect(page.total).toBe(2);
    // Under LIVE_DEX_SCOPE=meteora (or DEX_RAYDIUM / DEX_ORCA off) only Meteora pools are markets. A DEX that is not
    // switched on is read like any unknown `dex` value — every enabled DEX — so an old `dex=raydium` URL shows the
    // Meteora universe (never a Raydium-only selection, never an empty page naming a DEX the product does not offer).
    for (const vars of [{ LIVE_DEX_SCOPE: 'meteora' }, { DEX_RAYDIUM: 'off', DEX_ORCA: 'off' }] as Record<string, string>[]) {
      const meteoraOnly = testApp(core, vars);
      expect(await symbols('quote=sol', meteoraOnly)).toEqual(['FEE']);
      expect(await symbols('dex=raydium', meteoraOnly)).toEqual(['FEE', 'TTWO']);
      expect(await symbols('dex=raydium&quote=sol', meteoraOnly)).toEqual(['FEE']);
      expect(await symbols('', meteoraOnly)).toEqual(['FEE', 'TTWO']);
    }
  });
});

describe('7. progressive loading (server-side pages)', () => {
  it('consecutive limit / offset pages of one query cover every asset once, in a stable order, with the same total; a page past the end is empty', async () => {
    const { core } = await seed();
    const api = testApp(core, { LIVE_DEX_SCOPE: 'meteora' });
    const base = '/api/assets?timeframe=1h&markets=all&sort=symbol&direction=asc';
    const all = await api<AssetListResponse>(`${base}&limit=50`);
    expect(all.total).toBeGreaterThanOrEqual(3);
    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const page = await api<AssetListResponse>(`${base}&limit=1&offset=${offset}`);
      expect(page.total).toBe(all.total); // the filtered count never changes from page to page
      expect(page.offset).toBe(offset);
      if (page.items.length === 0) break;
      seen.push(...page.items.map((a) => a.mint));
      offset += page.items.length;
      pages++;
    }
    expect(pages).toBe(all.total);
    expect(new Set(seen).size).toBe(seen.length); // no duplicates
    expect(seen).toEqual(all.items.map((a) => a.mint)); // no skipped assets, same order as the one-shot list
    const beyond = await api<AssetListResponse>(`${base}&limit=20&offset=${all.total + 20}`);
    expect(beyond.items).toEqual([]);
    expect(beyond.total).toBe(all.total);
    // A filter change is a different query with its own count, from offset 0.
    const filtered = await api<AssetListResponse>('/api/assets?timeframe=1h&quote=usdc&limit=20&offset=0');
    expect(filtered.offset).toBe(0);
    expect(filtered.total).toBeLessThan(all.total);
  });
});
