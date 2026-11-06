/**
 * Multi-DEX restoration (Meteora + Raydium + Orca): exact-mint discovery, canonical quotes,
 * pool-type classification, tracked-scope live serving, venue selection, DEX volume
 * attribution, DEX filter, failure isolation and an unchanged Meteora-only LP Score.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListItem, AssetListResponse, AssetPoolsResponse, PoolView } from '../src/shared/api-types';
import { isEligiblePool, isExcludedDex } from '../src/shared/eligibility';
import { computeVolumeSplit } from '../src/shared/markets';
import { QUOTE_KINDS, TRACKED_FAMILIES, dexParam, parseDexParam, parseQuoteParam, quoteParam, selectVenuePools, selectionLabel, toggleSelection, venueTag, volumeAttribution } from '../src/shared/venues';
import { AssetCard, filterVenues, narrowQuotes } from '../src/frontend/components/AssetCard';
import { MultiSeg } from '../src/frontend/components/FilterSeg';
import { DexVolume, TOKEN_SOURCE_COMPATIBLE } from '../src/frontend/components/DexVolume';
import { PoolRow } from '../src/frontend/components/PoolRows';
import { LP_UNIVERSE_FAMILY, type LiveDeps } from '../src/worker/live/core';
import { loadLiveUniverse } from '../src/worker/live/universe';
import { createHttpClient } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import { normalizeOrcaPool, orcaPoolSource } from '../src/worker/providers/pools/orca-pools';
import { normalizeRaydiumPool, raydiumPoolSource } from '../src/worker/providers/pools/raydium-pools';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import orcaFixture from './fixtures/orca-pools.json';
import raydiumFixture from './fixtures/raydium-pools-mint.json';
import {
  FakeTokenProvider,
  USDC,
  WSOL,
  addr,
  dexApis,
  fetchFrom,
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

const SPCX = 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb';
const FAKE_SPCX = addr('fake-SPCX-same-symbol');

// ---- Discovery: exact mint, canonical quotes, classification -----------------------------

describe('Raydium / Orca discovery (exact mint identity, canonical quotes)', () => {
  const ctx = (routes: Record<string, () => Response>) => ({ http: createHttpClient(silentLogger, fetchFrom(routes), async () => undefined), log: silentLogger, now: () => 1_000 });

  it('Raydium: /pools/info/mint per canonical quote; pools pairing the exact mint with WSOL / USDC only; CLMM / CPMM / AMM v4 classified by program id', async () => {
    const realRows = (raydiumFixture as { data: { data: unknown[] } }).data.data;
    // A same-symbol impostor (symbol "SPCX", other mint) and an AMM v4 pool, both served by the API for the query.
    const impostor = { ...(realRows[0] as object), id: addr('ray-impostor'), mintA: { address: FAKE_SPCX, symbol: 'SPCX', name: 'SpaceX (fake)' } };
    const ammV4 = { ...raydiumPoolJson({ id: addr('ray-amm'), mintA: SPCX, symA: 'SPCX', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 10 }), type: 'Standard', programId: '675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8', config: null };
    const memeQuote = raydiumPoolJson({ id: addr('ray-meme'), mintA: SPCX, symA: 'SPCX', mintB: addr('MEME'), symB: 'MEME', feeRate: 0.0025, dayVolume: 10 });
    const calls: string[] = [];
    const pools = await raydiumPoolSource.discoverEligiblePools(
      SPCX,
      ctx({
        'https://api-v3.raydium.io/pools/info/mint': () => {
          calls.push('mint');
          // Like the real endpoint, every served row pairs the queried mints (the impostor pairs the same symbol, not the mint).
          return Response.json({ success: true, data: { data: [...realRows, impostor, ammV4, memeQuote] } });
        },
      }),
    );
    expect(calls).toEqual(['mint', 'mint']); // one query per canonical quote (USDC, WSOL)
    expect(pools.every((p) => p.base.mint === SPCX)).toBe(true); // exact mint: the same-symbol impostor is dropped
    expect(pools.some((p) => p.address === addr('ray-impostor'))).toBe(false);
    expect(pools.every((p) => p.quote.mint === USDC || p.quote.mint === WSOL)).toBe(true); // canonical quotes only
    expect(pools.some((p) => p.address === addr('ray-meme'))).toBe(false);
    const byType = new Map(pools.map((p) => [p.address, p.dexId]));
    expect(byType.get('7tJVK2uEaK1tKEykDHQ8KHdaV3aXrVuSH1J4u3xgkS7U')).toBe('raydium-clmm');
    expect(byType.get('Ftr7NoJJrZVPTSksVQd8cRy1amh3NBqMmUBdwQ5dsWeB')).toBe('raydium-cpmm'); // "Standard" + CPMM program
    expect(byType.get(addr('ray-amm'))).toBe('raydium'); // "Standard" + AMM v4 program
    const clmm = pools.find((p) => p.address === '7tJVK2uEaK1tKEykDHQ8KHdaV3aXrVuSH1J4u3xgkS7U')!;
    expect(clmm).toMatchObject({ dexName: 'Raydium (CLMM)', quote: { mint: WSOL } });
    expect(clmm.enrichment).toMatchObject({ poolType: 'CLMM', feeInfo: { tickSpacing: 60, feeRatePct: 0.6, feeModel: 'fixed' } });
    expect(clmm.market!.liquidityUsd).toBeCloseTo(585_992.72, 2);
    expect(clmm.market!.volume['24h']).toBeCloseTo(814_777.08, 1);
    expect(clmm.enrichment?.feeInfo?.lpFeeShare).toBeCloseTo(0.84, 9); // 1 − (protocol 12% + fund 4%)
  });

  it('Raydium pool fields: fee config, TVL, price, 24h volume / fees, created time; an unknown program is not a Raydium pool', () => {
    const p = normalizeRaydiumPool(raydiumPoolJson({ id: addr('r1'), mintA: SPCX, symA: 'SPCX', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 5_000, tvl: 250_000, tickSpacing: 10 }), 7)!;
    expect(p).toMatchObject({ dexId: 'raydium-clmm', address: addr('r1'), base: { mint: SPCX }, quote: { mint: USDC } });
    expect(p.market).toMatchObject({ liquidityUsd: 250_000, capturedAt: 7 });
    expect(p.market!.volume['24h']).toBe(5_000);
    expect(p.market!.fees?.['24h']?.usd).toBeCloseTo(12.5, 6);
    expect(p.enrichment).toMatchObject({ poolType: 'CLMM', feeInfo: { tickSpacing: 10, feeRatePct: 0.25, feeModel: 'fixed', lpFeeShare: 0.84 } });
    expect(normalizeRaydiumPool({ ...raydiumPoolJson({ id: addr('r2'), mintA: SPCX, symA: 'SPCX', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 1 }), programId: addr('unknown-program') }, 7)).toBeNull();
  });

  it('Orca: /pools?tokensBothOf per canonical quote; Whirlpool program pools with exact mint; fee rate, tick spacing, TVL, 24h volume / fees', async () => {
    // The fixture is a real /pools response: two BABANGA / USDC whirlpools and one unrelated WSOL pool (not this mint).
    const BABANGA = 'BABANGA4JE7Kkam4nTrALAwAVgsNJUuFJnnkF7S16BZp';
    const fixtureRows = (orcaFixture as { data: unknown[] }).data;
    const impostor = { ...(fixtureRows[0] as object), address: addr('orca-impostor'), tokenMintA: FAKE_SPCX, tokenA: { address: FAKE_SPCX, symbol: 'BABANGA', name: 'fake' } };
    const splash = { ...orcaPoolJson({ address: addr('orca-splash'), mintA: BABANGA, symA: 'BABANGA', mintB: WSOL, symB: 'SOL', feeRate: 10_000, adaptive: false, volume24h: 50, fees24h: 0.5 }), poolType: 'splashpool', tickSpacing: 32_896 };
    const calls: string[] = [];
    const pools = await orcaPoolSource.discoverEligiblePools(
      BABANGA,
      ctx({
        'https://api.orca.so/v2/solana/pools': () => {
          calls.push('both');
          // The real endpoint answers per tokensBothOf pair; a mock serving every row for both queries must not double-list a pool.
          const n = calls.length;
          return Response.json({ data: n === 1 ? [...fixtureRows, impostor] : [splash, fixtureRows[2]], meta: {} });
        },
      }),
    );
    expect(calls).toEqual(['both', 'both']);
    expect(pools.map((p) => p.address).sort()).toEqual(['6EVgUURuvprazVdpd717E9uqruHcqRPbhRKDm5Czdidu', '8YU7gLMh4T8RuGepxAuigTqZeGfBn3TDS6tnuj951XbW', addr('orca-splash')].sort());
    expect(pools.every((p) => p.base.mint === BABANGA && (p.quote.mint === USDC || p.quote.mint === WSOL))).toBe(true);
    expect(pools.some((p) => p.address === addr('orca-impostor'))).toBe(false); // same symbol, other mint
    expect(pools.some((p) => p.address === '4RbPzfze9MsZ1Y6z3N5G8unFm3NYHpY7caHxnSeg7UzJ')).toBe(false); // served by the API, not this mint
    const whirl = pools.find((p) => p.address === '6EVgUURuvprazVdpd717E9uqruHcqRPbhRKDm5Czdidu')!;
    expect(whirl).toMatchObject({ dexId: 'orca', dexName: 'Orca' });
    expect(whirl.enrichment).toMatchObject({ poolType: 'Whirlpool', feeInfo: { tickSpacing: 64, feeRatePct: 0.3 } });
    expect(whirl.market!.liquidityUsd).toBeCloseTo(188_404.14, 1);
    expect(whirl.market!.volume['24h']).toBeGreaterThan(0);
    expect(whirl.market!.fees?.['24h']?.usd).toBeGreaterThan(0);
    expect(whirl.enrichment?.feeInfo?.lpFeeShare).toBeCloseTo(0.87, 9); // 1 − protocolFeeRate 1300 / 10 000
    expect(pools.find((p) => p.address === addr('orca-splash'))!.enrichment).toMatchObject({ poolType: 'Splash', feeInfo: { tickSpacing: null } });
    // Token identity is checked against the mint fields, never the symbol.
    expect(normalizeOrcaPool({ ...orcaPoolJson({ address: addr('o-x'), mintA: BABANGA, symA: 'BABANGA', mintB: USDC, symB: 'USDC', feeRate: 400, adaptive: false, volume24h: 1, fees24h: 0 }), tokenMintA: FAKE_SPCX }, 1)).toBeNull();
  });

  it('eligibility: Pump.fun stays excluded; non-canonical quotes and same-symbol mints are never eligible', () => {
    expect(isExcludedDex('pump-fun')).toBe(true);
    expect(isEligiblePool({ baseMint: SPCX, quoteMint: USDC, dexId: 'pumpswap' }, SPCX)).toBe(false);
    expect(isEligiblePool({ baseMint: SPCX, quoteMint: USDC, dexId: 'raydium-clmm' }, SPCX)).toBe(true);
    expect(isEligiblePool({ baseMint: SPCX, quoteMint: WSOL, dexId: 'orca' }, SPCX)).toBe(true);
    expect(isEligiblePool({ baseMint: SPCX, quoteMint: addr('USDT'), dexId: 'orca' }, SPCX)).toBe(false);
    expect(isEligiblePool({ baseMint: FAKE_SPCX, quoteMint: USDC, dexId: 'raydium-clmm' }, SPCX)).toBe(false);
  });
});

// ---- Presentation rules (pure) --------------------------------------------------------

describe('venue selection, tags and attribution (pure rules)', () => {
  const c = (address: string, family: string, quoteKind: 'USDC' | 'SOL' | null, volume: number | null, liquidityUsd = 1) => ({ address, family, quoteKind, volume, liquidityUsd });

  it('top USDC and top SOL pool per tracked venue by timeframe volume; others per venue; venues ordered by live volume; no pool listed twice; untracked DEXes ignored', () => {
    const v = selectVenuePools([
      c('m-u1', 'meteora', 'USDC', 100),
      c('m-u2', 'meteora', 'USDC', 900),
      c('m-s', 'meteora', 'SOL', 50),
      c('r-u', 'raydium', 'USDC', 5_000),
      c('r-s1', 'raydium', 'SOL', 20),
      c('r-s2', 'raydium', 'SOL', null, 999_999),
      c('o-s', 'orca', 'SOL', 300),
      c('z-u', 'zerofi', 'USDC', 1_000_000),
    ]);
    expect(v.map((x) => [x.family, x.usdc?.address ?? null, x.sol?.address ?? null, x.others.map((o) => o.address), x.volume])).toEqual([
      ['raydium', 'r-u', 'r-s1', ['r-s2'], 5_020],
      ['meteora', 'm-u2', 'm-s', ['m-u1'], 1_050],
      ['orca', null, 'o-s', [], 300],
    ]);
    const listed = v.flatMap((x) => [x.usdc?.address, x.sol?.address, ...x.others.map((o) => o.address)]).filter(Boolean);
    expect(new Set(listed).size).toBe(listed.length);
    expect(listed).not.toContain('z-u');
    // Venues without any live volume sort last, Meteora → Raydium → Orca among ties.
    expect(selectVenuePools([c('o', 'orca', 'USDC', null), c('m', 'meteora', 'USDC', null), c('r', 'raydium', 'SOL', null)]).map((x) => x.family)).toEqual(['meteora', 'raydium', 'orca']);
  });

  it('venue tags name the DEX and pool type in small caps text', () => {
    expect(venueTag('raydium', 'CLMM')).toBe('RAYDIUM · CLMM');
    expect(venueTag('raydium', 'CPMM')).toBe('RAYDIUM · CPMM');
    expect(venueTag('orca', 'Whirlpool')).toBe('ORCA · WHIRLPOOL');
    expect(venueTag('meteora', 'DLMM')).toBe('METEORA · DLMM');
    expect(venueTag('orca', null)).toBe('ORCA');
  });

  it('attribution: shares of the tracked total; "Other / unattributed" only when timeframes match, windows are rolling, the source is compatible and token ≥ tracked; never double-counted', () => {
    const split = computeVolumeSplit(
      [
        { family: 'raydium', measured: true, live: true, volume: 220_000, volume24h: 2_000_000 },
        { family: 'meteora', measured: true, live: true, volume: 120_000, volume24h: 1_000_000 },
        { family: 'orca', measured: true, live: true, volume: 60_000, volume24h: 500_000 },
        { family: 'zerofi', measured: false, live: false, volume: null, volume24h: null },
      ],
      '1h',
    );
    const base = { split, tokenVolume: 500_000, timeframe: '1h' as const, tokenTimeframe: '1h' as const, poolWindowsRolling: true, tokenSourceCompatible: true };
    const ok = volumeAttribution(base);
    expect(ok.status).toBe('ok');
    expect(ok.trackedTotal).toBe(400_000);
    expect(ok.rows.map((r) => `${r.name} ${Math.round(r.share * 100)}%`)).toEqual(['Raydium 55%', 'Meteora 30%', 'Orca 15%']);
    expect(ok.rows.reduce((s, r) => s + r.volume, 0)).toBe(400_000); // Σ rows = tracked total, nothing counted twice
    expect(ok.residual).toEqual({ volume: 100_000, share: 0.2 });
    expect(ok.unmeasured).toEqual(['ZeroFi']);
    // Every single justification failing removes the residual (the rows stay).
    expect(volumeAttribution({ ...base, tokenTimeframe: '24h' }).residual).toBeNull();
    expect(volumeAttribution({ ...base, poolWindowsRolling: false }).residual).toBeNull();
    expect(volumeAttribution({ ...base, tokenSourceCompatible: false }).residual).toBeNull();
    expect(volumeAttribution({ ...base, tokenVolume: 399_999 }).residual).toBeNull(); // token < tracked: a negative residual is never shown
    expect(volumeAttribution({ ...base, tokenVolume: null }).residual).toBeNull();
    expect(volumeAttribution({ ...base, tokenSourceCompatible: false }).rows.length).toBe(3);
    // Unavailable / empty splits carry their reason and no rows.
    expect(volumeAttribution({ ...base, split: null })).toMatchObject({ status: 'unavailable', reason: 'Pool data not requested', rows: [] });
    expect(volumeAttribution({ ...base, split: computeVolumeSplit([{ family: 'meteora', measured: true, live: false, volume: 1, volume24h: 1 }], '1h') })).toMatchObject({ status: 'unavailable', reason: 'Pool data refreshing' });
    expect(volumeAttribution({ ...base, split: computeVolumeSplit([{ family: 'meteora', measured: true, live: true, volume: 0, volume24h: 0 }], '1h') })).toMatchObject({ status: 'none', trackedTotal: 0 });
  });

  it('the UI never shows a residual in this phase (token-source compatibility is not established): "Tracked DEX volume" instead', () => {
    expect(TOKEN_SOURCE_COMPATIBLE).toBe(false);
    const split = computeVolumeSplit(
      [
        { family: 'raydium', measured: true, live: true, volume: 220_000, volume24h: 2_000_000 },
        { family: 'meteora', measured: true, live: true, volume: 180_000, volume24h: 1_000_000 },
      ],
      '1h',
    );
    const html = renderToStaticMarkup(createElement(DexVolume, { split: { ...split, asOf: Date.now() }, tokenVolume: 900_000, timeframe: '1h', tokenLive: true }));
    expect(html).toContain('DEX volume · 1H');
    expect(html).toContain('class="dexvol-row dex-raydium"');
    expect(html).toContain('>Raydium<');
    expect(html).toContain('>$220k<');
    expect(html).toContain('>55%<');
    expect(html).toContain('>Meteora<');
    expect(html).toContain('>45%<');
    expect(html).toContain('Tracked DEX volume');
    expect(html).toContain('>$400k<');
    expect(html).not.toContain('unattributed');
    expect(html).toContain('TOKEN VOLUME is asset-level trading activity');
    expect(html).toContain('DEX / POOL VOLUME is activity observed in specific Solume-tracked pools');
    expect(html).toContain('DEX share represents Solume-tracked venues (Meteora, Raydium and Orca) only. Trading may also occur on other Solana venues.');
    const none = renderToStaticMarkup(createElement(DexVolume, { split: { ...computeVolumeSplit([{ family: 'meteora', measured: true, live: true, volume: 0, volume24h: 0 }], '5m'), asOf: Date.now() }, tokenVolume: 10, timeframe: '5m', tokenLive: true }));
    expect(none).toContain('dexvol is-empty');
    expect(none).toContain('No tracked pool volume in this window');
  });

  it('scanner selection: DEX and quote are multi-select, URL round-trips cleanly, legacy values degrade to everything; LP Score universes are untouched', () => {
    // Parsing: absent / unknown / legacy tokens mean everything; order is always the tracked order.
    expect(parseDexParam(null)).toEqual(['meteora', 'raydium', 'orca']);
    expect(parseDexParam('all')).toEqual(['meteora', 'raydium', 'orca']);
    expect(parseDexParam('orca,meteora')).toEqual(['meteora', 'orca']);
    expect(parseDexParam('raydium-clmm,pumpswap')).toEqual(['meteora', 'raydium', 'orca']);
    expect(parseDexParam(' Raydium ')).toEqual(['raydium']);
    expect(parseQuoteParam(undefined)).toEqual(['SOL', 'USDC']);
    expect(parseQuoteParam('both')).toEqual(['SOL', 'USDC']);
    expect(parseQuoteParam('all')).toEqual(['SOL', 'USDC']);
    expect(parseQuoteParam('usdc')).toEqual(['USDC']);
    expect(parseQuoteParam('sol,eth')).toEqual(['SOL']);
    // Serialising: the default needs no parameter.
    expect(dexParam(['meteora', 'raydium', 'orca'])).toBeNull();
    expect(dexParam(['orca', 'raydium'])).toBe('raydium,orca');
    expect(quoteParam(['SOL', 'USDC'])).toBeNull();
    expect(quoteParam(['USDC'])).toBe('usdc');
    for (const v of [null, 'meteora', 'meteora,orca', 'raydium,orca,meteora']) expect(dexParam(parseDexParam(v))).toBe(v === null || v === 'raydium,orca,meteora' ? null : v);
    // Toggling keeps at least one value and the tracked order; the last one stays.
    expect(toggleSelection(['meteora', 'raydium', 'orca'], 'raydium', TRACKED_FAMILIES)).toEqual(['meteora', 'orca']);
    expect(toggleSelection(['orca'], 'meteora', TRACKED_FAMILIES)).toEqual(['meteora', 'orca']);
    expect(toggleSelection(['orca'], 'orca', TRACKED_FAMILIES)).toEqual(['orca']);
    expect(toggleSelection(['SOL'], 'SOL', QUOTE_KINDS)).toEqual(['SOL']);
    // The narrowed-universe label: nothing when everything is selected.
    expect(selectionLabel(['meteora', 'raydium', 'orca'], ['SOL', 'USDC'])).toBeNull();
    expect(selectionLabel(['raydium', 'orca'], ['USDC'])).toBe('Raydium + Orca · USDC');
    expect(selectionLabel(['meteora', 'raydium', 'orca'], ['SOL'])).toBe('SOL');
    // Card-side narrowing: venues by DEX, a venue's top pools by quote.
    const venues = [{ family: 'raydium' }, { family: 'meteora' }, { family: 'orca' }];
    expect(filterVenues(venues, ['meteora', 'raydium', 'orca']).map((v) => v.family)).toEqual(['raydium', 'meteora', 'orca']);
    expect(filterVenues(venues, ['orca']).map((v) => v.family)).toEqual(['orca']);
    expect(narrowQuotes({ usdc: 'u', sol: 's', otherCount: 2 }, ['SOL'])).toEqual({ usdc: null, sol: 's', otherCount: 2 });
    expect(LP_UNIVERSE_FAMILY).toBe('meteora');
    // The control: every option an aria-pressed toggle, lit = selected, the last one marked as pinned (aria-disabled), no "All".
    const html = renderToStaticMarkup(createElement(MultiSeg, { label: 'DEX', options: TRACKED_FAMILIES.map((f) => ({ value: f, label: f.toUpperCase() })), selected: ['orca'], onChange: () => undefined }));
    expect(html).toContain('aria-label="DEX"');
    expect((html.match(/aria-pressed="true"/g) ?? []).length).toBe(1);
    expect((html.match(/aria-pressed="false"/g) ?? []).length).toBe(2);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('at least one dex stays selected');
    expect(html).not.toContain('>ALL<');
  });
});

// ---- Live service under LIVE_DEX_SCOPE=tracked ------------------------------------------

const NVDAX = addr('NVDAx-live');
const OTHER = addr('other-asset');
const M_USDC = addr('nv-m-usdc');
const M_SOL = addr('nv-m-sol');
const R_USDC = addr('nv-r-usdc');
const R_SOL = addr('nv-r-sol');
const R_SOL_SMALL = addr('nv-r-sol-small');
const R_CPMM = addr('nv-r-cpmm');
const O_USDC = addr('nv-o-usdc');
const ZEROFI = addr('nv-zerofi');
const PUMP = addr('nv-pump');
const FAKE_RAY = addr('fake-ray');

/** NVDAx with Meteora (USDC, SOL), Raydium (CLMM USDC, two CLMM SOL, CPMM SOL), Orca (USDC), ZeroFi and a Pump.fun pool. */
export async function seedTracked(opts: { script?: Partial<DexApiScript>; windows?: LiveDeps['windows']; now?: () => number; lpUniverse?: boolean } = {}) {
  const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NVDAX, 'NVDAx'), rwaAsset(OTHER, 'OTHER')])] });
  await syncRwaSources(ctx);
  const P = (address: string, quote: string, dexId: string, v24: number) => pool(address, { mint: NVDAX, symbol: 'NVDAx' }, { mint: quote, symbol: quote === USDC ? 'USDC' : 'SOL' }, dexId, market({ '24h': v24 }));
  await ingestPools(
    ctx,
    [
      P(M_USDC, USDC, 'meteora', 300_000),
      P(M_SOL, WSOL, 'meteora', 40_000),
      P(R_USDC, USDC, 'raydium-clmm', 1_690_000),
      P(R_SOL, WSOL, 'raydium-clmm', 409_000),
      P(R_SOL_SMALL, WSOL, 'raydium-clmm', 26_000),
      P(R_CPMM, WSOL, 'raydium-cpmm', 19),
      P(O_USDC, USDC, 'orca', 814_000),
      P(ZEROFI, USDC, 'zerofi', 100_000),
      P(PUMP, WSOL, 'pump-fun', 5_000_000),
      // A same-symbol token with its own Raydium pool: a different asset, never NVDAx's.
      pool(FAKE_RAY, { mint: OTHER, symbol: 'NVDAx' }, { mint: USDC, symbol: 'USDC' }, 'raydium-clmm', market({ '24h': 9_000_000 })),
    ],
    { via: 'reconciliation', backfill: () => true },
  );
  await recomputeSummaries(ctx, [NVDAX, OTHER]);
  const tokens = new FakeTokenProvider();
  tokens.set(NVDAX, { '5m': 5_000, '1h': 100_000, '6h': 600_000, '24h': 3_500_000 }, 190);
  tokens.set(OTHER, { '5m': 1, '1h': 10, '6h': 60, '24h': 240 }, 1);
  const script: DexApiScript = {
    dlmm: {
      [NVDAX]: [
        meteoraPoolJson({ address: M_USDC, x: NVDAX, xSymbol: 'NVDAx', y: USDC, ySymbol: 'USDC', volume: { '30m': 6_000, '1h': 12_000, '12h': 150_000, '24h': 300_000 }, binStep: 10, baseFeePct: 0.1, tvl: 500_000 }),
        meteoraPoolJson({ address: M_SOL, x: NVDAX, xSymbol: 'NVDAx', y: WSOL, ySymbol: 'SOL', volume: { '30m': 1_000, '1h': 2_000, '12h': 20_000, '24h': 40_000 }, binStep: 20, baseFeePct: 0.2, tvl: 60_000 }),
      ],
    },
    raydium: [
      raydiumPoolJson({ id: R_USDC, mintA: NVDAX, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 0.001, dayVolume: 1_690_000, tvl: 3_100_000, tickSpacing: 10 }),
      raydiumPoolJson({ id: R_SOL, mintA: WSOL, symA: 'WSOL', mintB: NVDAX, symB: 'NVDAx', feeRate: 0.0025, dayVolume: 409_000, tvl: 262_000 }),
      raydiumPoolJson({ id: R_SOL_SMALL, mintA: NVDAX, symA: 'NVDAx', mintB: WSOL, symB: 'WSOL', feeRate: 0.0025, dayVolume: 26_000, tvl: 113_000 }),
      { ...raydiumPoolJson({ id: R_CPMM, mintA: WSOL, symA: 'WSOL', mintB: NVDAX, symB: 'NVDAx', feeRate: 0.0025, dayVolume: 19, tvl: 1_700 }), type: 'Standard', programId: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C' },
      raydiumPoolJson({ id: FAKE_RAY, mintA: OTHER, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 9_000_000 }),
    ],
    orca: [orcaPoolJson({ address: O_USDC, mintA: NVDAX, symA: 'NVDAx', mintB: USDC, symB: 'USDC', feeRate: 400, adaptive: false, tvl: 317_000, volume24h: 814_000, fees24h: 3_256 })],
    history: { [M_USDC]: historyBuckets(Date.now(), { volume: 1_000, fees: 1 }), [M_SOL]: historyBuckets(Date.now(), { volume: 100, fees: 0.2 }) },
    ...opts.script,
  };
  const calls: string[] = [];
  const core = liveCore({ tokens, fetchFn: dexApis(script, calls), ...(opts.windows ? { windows: opts.windows } : {}), ...(opts.now ? { now: opts.now } : {}), ...(opts.lpUniverse ? { awaitBackground: true } : {}) });
  const api = testApp(core, { LIVE_DEX_SCOPE: 'tracked' });
  if (opts.lpUniverse) {
    // The LP universe (Meteora pools only) from D1; first use activates it and one background pass ranks it.
    core.setUniverse(await loadLiveUniverse(env.DB));
    await api<AssetListResponse>('/api/assets?timeframe=1h&limit=1');
    await core.tick();
  }
  return { ctx, core, api, calls, script, tokens };
}

/** On-chain windows for the Raydium / Orca pools: complete for every short timeframe. */
export const onchainWindows =
  (perPool: Record<string, number>): NonNullable<LiveDeps['windows']> =>
  (address, now) => {
  const v = perPool[address];
  if (v === undefined) return null;
  const fee = (x: number) => ({ usd: x * 0.0025, estimated: false });
  return { at: now - 2_000, volume: { '5m': v / 12, '1h': v, '6h': v * 5 }, fees: { '5m': fee(v / 12), '1h': fee(v), '6h': fee(v * 5) }, status: { '5m': 'complete', '1h': 'complete', '6h': 'complete' } };
};

describe('live pools under LIVE_DEX_SCOPE=tracked', () => {
  it('serves Meteora, Raydium and Orca pools of the exact mint; excludes the same-symbol mint, Pump.fun and untracked DEXes from figures; venues carry top USDC / SOL per DEX', async () => {
    const { api, calls } = await seedTracked({ windows: onchainWindows({ [R_USDC]: 60_000, [R_SOL]: 20_000, [R_SOL_SMALL]: 1_000, [R_CPMM]: 1, [O_USDC]: 30_000 }) });
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const addresses = res.pools.map((p) => p.address);
    expect(addresses).toEqual(expect.arrayContaining([M_USDC, M_SOL, R_USDC, R_SOL, R_SOL_SMALL, R_CPMM, O_USDC]));
    expect(addresses).not.toContain(FAKE_RAY); // exact mint, never symbol
    expect(addresses).not.toContain(PUMP); // Pump.fun stays excluded
    expect(res.pools.every((p) => p.baseMint === NVDAX)).toBe(true);
    // Raydium / Orca rows are refreshed from the batch endpoints (one call each: 5 Raydium ids, 1 Orca address).
    expect(calls.filter((u) => u.startsWith('https://api-v3.raydium.io/pools/info/ids')).length).toBe(1);
    expect(calls.filter((u) => u.startsWith('https://api.orca.so/v2/solana/pools?addresses=')).length).toBe(1);
    const by = new Map(res.pools.map((p) => [p.address, p]));
    const rU = by.get(R_USDC)!;
    expect(rU).toMatchObject({ family: 'raydium', dexId: 'raydium-clmm', quoteKind: 'USDC', measured: true, liquidityUsd: 3_100_000 });
    expect(rU.enrichment?.summary).toBe('CLMM · Tick 10 · 0.10%');
    expect(rU.volumes).toEqual({ '5m': 5_000, '15m': null, '30m': null, '1h': 60_000, '6h': 300_000, '24h': 1_690_000 });
    expect(rU.windowSource).toEqual({ '5m': 'onchain', '15m': null, '30m': null, '1h': 'onchain', '6h': 'onchain', '24h': 'api' });
    expect(rU.onchain).toEqual(['5m', '1h', '6h']);
    expect(rU.windows?.['1h']).toMatchObject({ partial: true, buckets: 360 }); // a rolling window (10-s buckets), labelled as such
    expect(rU.lpFeeShare).toBeCloseTo(0.84, 9);
    expect(rU.fees['1h']!.usd).toBeCloseTo(60_000 * 0.0025 * 0.84, 6); // on-chain total swap fees × LP share
    expect(rU.fees['24h']!.usd).toBeCloseTo(1_690_000 * 0.001 * 0.84, 6); // API 24h total fees × LP share
    expect(rU.lp).toMatchObject({ family: 'raydium' }); // scored within Raydium's own universe (central ranking), never against Meteora
    expect(by.get(R_SOL)).toMatchObject({ quoteKind: 'SOL', pair: 'NVDAx / SOL' }); // WSOL as mintA is still the quote
    expect(by.get(R_CPMM)).toMatchObject({ dexId: 'raydium-cpmm', quoteKind: 'SOL' });
    expect(by.get(R_CPMM)!.enrichment?.poolType).toBe('CPMM');
    const o = by.get(O_USDC)!;
    expect(o).toMatchObject({ family: 'orca', dexId: 'orca', quoteKind: 'USDC', liquidityUsd: 317_000 });
    expect(o.enrichment?.poolType).toBe('Whirlpool');
    expect(o.lpFeeShare).toBeCloseTo(0.87, 9);
    expect(o.volumes['1h']).toBe(30_000);
    expect(o.lp).toMatchObject({ family: 'orca' }); // scored within Orca's own universe (central ranking)
    // ZeroFi (no free source) is outside the tracked scope: not listed, no figure, nothing to attribute.
    expect(by.has(ZEROFI)).toBe(false);
    expect(res.pools.every((p) => ['meteora', 'raydium', 'orca'].includes(p.family))).toBe(true);
    // Venues: top USDC / SOL per DEX, ordered by live 1H volume (Raydium 81k, Orca 30k, Meteora 14k); others are the rest.
    expect(res.venues.map((v) => [v.family, v.usdc, v.sol, v.others, v.volume])).toEqual([
      ['raydium', R_USDC, R_SOL, [R_SOL_SMALL, R_CPMM], 81_001],
      ['orca', O_USDC, null, [], 30_000],
      ['meteora', M_USDC, M_SOL, [], 14_000],
    ]);
    // The Meteora block is unchanged.
    expect(res.meteora).toEqual({ usdc: M_USDC, sol: M_SOL, others: [] });
    // The split attributes live pool volume by tracked DEX (percentages of the tracked total only).
    expect(res.split).toMatchObject({ status: 'ok', total: 125_001, top: { family: 'raydium' }, unmeasured: [] });
    expect(res.split!.shares.map((s) => [s.name, s.volume])).toEqual([['Raydium', 81_001], ['Orca', 30_000], ['Meteora', 14_000]]);
  });

  it('asset list cards carry venues (top pool per DEX / quote) alongside the Meteora block; the LP Score stays Meteora-only', async () => {
    const { api } = await seedTracked({ windows: onchainWindows({ [R_USDC]: 60_000, [R_SOL]: 20_000, [R_SOL_SMALL]: 1_000, [R_CPMM]: 1, [O_USDC]: 30_000 }), lpUniverse: true });
    const list = await api<AssetListResponse>('/api/assets?timeframe=1h');
    expect(list.lpReady).toBe(true);
    const a = list.items.find((x) => x.mint === NVDAX)!;
    expect(a.venues.map((v) => [v.family, v.usdc?.address ?? null, v.sol?.address ?? null, v.otherCount])).toEqual([
      ['raydium', R_USDC, R_SOL, 2],
      ['orca', O_USDC, null, 0],
      ['meteora', M_USDC, M_SOL, 0],
    ]);
    expect(a.meteora).toMatchObject({ usdc: { address: M_USDC }, sol: { address: M_SOL }, otherCount: 0 });
    expect(a.bestLpUsdc?.address).toBe(M_USDC); // best LP pools are Meteora pools even when Raydium carries 5× the volume
    expect(a.bestLpSol?.address).toBe(M_SOL);
    expect(a.meteora!.usdc!.lp?.score).toBeTypeOf('number');
    // Raydium / Orca pools carry their own venue's score (never a Meteora one); headline tiles stay Meteora.
    for (const v of a.venues) for (const p of [v.usdc, v.sol]) if (p?.lp) expect(p.lp.family).toBe(p.family);
    expect(a.lpVenues.map((v) => [v.family, v.ready, v.sol?.family ?? null, v.usdc?.family ?? null])).toEqual([
      ['meteora', true, 'meteora', 'meteora'],
      ['raydium', true, 'raydium', 'raydium'],
      ['orca', true, null, 'orca'],
    ]);
    // Each pool is ranked within its own family's universe.
    const pools = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    for (const p of pools.pools) if (p.lp) expect(p.lp.family).toBe(p.family);
    expect(pools.pools.filter((p) => p.lp !== null && p.family === 'meteora').length).toBe(2);
    expect(pools.lpReadyByVenue).toEqual({ meteora: true, raydium: true, orca: true });
    expect(pools.pools.find((p) => p.address === M_USDC)!.lp!.universe).toBe(2);
    // The default universe is every tracked DEX: the same-symbol asset's own Raydium USDC pool lists it (no hidden Meteora prerequisite).
    expect(list.items.map((x) => x.mint).sort()).toEqual([NVDAX, OTHER].sort());
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&markets=all')).items.map((x) => x.mint).sort()).toEqual([NVDAX, OTHER].sort());
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&quote=usdc')).items.map((x) => x.mint).sort()).toEqual([NVDAX, OTHER].sort());
    // Narrowed to Meteora, or to SOL, OTHER (Raydium USDC only) leaves the universe.
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&dex=meteora')).items.map((x) => x.mint)).toEqual([NVDAX]);
    expect((await api<AssetListResponse>('/api/assets?timeframe=1h&quote=sol')).items.map((x) => x.mint)).toEqual([NVDAX]);
  });

  it('Raydium / Orca short timeframes are — until the on-chain window is complete; 24H is the labelled API value', async () => {
    const { api } = await seedTracked(); // no collector windows at all
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=1h`);
    const r = res.pools.find((p) => p.address === R_USDC)!;
    expect(r.volumes).toEqual({ '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 1_690_000 });
    expect(r.fees['1h']).toBeNull(); // never volume × rate
    expect(r.windowSource).toEqual({ '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': 'api' });
    // Rendered: — with the not-monitored wording on both the volume and the fee cell (never "does not publish").
    const row = renderToStaticMarkup(createElement(PoolRow, { pool: r, timeframe: '1h', now: Date.now() }));
    expect((row.match(/Short-window data not currently monitored\. This pool is outside Solume&#x27;s current live observation set\. Protocol-level 24H data may still be available\./g) ?? []).length).toBe(2);
    expect(row).not.toContain('publish');
    expect(res.split).toMatchObject({ status: 'unavailable', reason: 'Orca, Raydium 1H short-window data not currently monitored' });
    expect(res.venues.find((v) => v.family === 'raydium')).toMatchObject({ usdc: R_USDC, sol: R_SOL, volume: null });
    // Meteora rows are complete regardless.
    expect(res.pools.find((p) => p.address === M_USDC)!.volumes['1h']).toBe(12_000);
    // 24H: the API's rolling figure, attributable.
    const d = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=24h`);
    expect(d.split).toMatchObject({ status: 'ok', top: { family: 'raydium' } });
    expect(d.split!.total).toBe(300_000 + 40_000 + 1_690_000 + 409_000 + 26_000 + 19 + 814_000);
    expect(d.pools.find((p) => p.address === R_USDC)!.windowSource['24h']).toBe('api');
  });

  it('a Raydium outage leaves Meteora and Orca pools live and the Meteora block intact; the split says what is refreshing', async () => {
    let t = Date.now();
    const { api, script } = await seedTracked({ now: () => t, windows: onchainWindows({ [R_USDC]: 60_000, [R_SOL]: 20_000, [R_SOL_SMALL]: 1_000, [R_CPMM]: 1, [O_USDC]: 30_000 }), lpUniverse: true });
    await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=24h`);
    script.fail = { raydium: 50 };
    t += 70_000; // every value expires; the next refresh fails for Raydium only
    const res = await api<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=24h`);
    const live = (a: string) => (res.pools.find((p) => p.address === a)!.liveAt ?? 0) >= t - 60_000;
    expect(live(M_USDC)).toBe(true);
    expect(live(M_SOL)).toBe(true);
    expect(live(O_USDC)).toBe(true);
    expect(live(R_USDC)).toBe(false);
    // Raydium's last valid snapshot stays, marked stale with its fetch time — never blanked, never zeroed.
    expect(res.pools.find((p) => p.address === R_USDC)).toMatchObject({ stale: true, liveAt: t - 70_000, volumes: { '24h': 1_690_000 } });
    expect(res.pools.find((p) => p.address === M_USDC)!.stale).toBe(false);
    expect(res.meteora).toEqual({ usdc: M_USDC, sol: M_SOL, others: [] });
    expect(res.venues.find((v) => v.family === 'meteora')).toMatchObject({ usdc: M_USDC, sol: M_SOL, volume: 340_000 });
    expect(res.split!.asOf).toBe(t - 70_000); // the split says how old its oldest figure is
    // Meteora rows keep their LP Score; the asset list still serves NVDAx with its Meteora scores.
    expect(res.pools.find((p) => p.address === M_USDC)!.lp).not.toBeNull();
    const list = await api<AssetListResponse>('/api/assets?timeframe=24h');
    expect(list.items.find((x) => x.mint === NVDAX)!.bestLpUsdc?.address).toBe(M_USDC);
  });

  it('LIVE_DEX_SCOPE=meteora serves no Raydium / Orca venue and calls no Raydium / Orca API; tracked never includes untracked DEX figures', async () => {
    const { core, calls } = await seedTracked();
    const meteoraOnly = testApp(core, { LIVE_DEX_SCOPE: 'meteora' });
    const res = await meteoraOnly<AssetPoolsResponse>(`/api/assets/${NVDAX}/pools?timeframe=24h`);
    expect(res.venues.map((v) => v.family)).toEqual(['meteora']);
    expect(res.pools.map((p) => p.family)).toEqual(['meteora', 'meteora']); // Raydium / Orca pools are not served at all
    expect(res.meteora).toEqual({ usdc: M_USDC, sol: M_SOL, others: [] });
    expect(calls.some((u) => u.includes('raydium.io') || u.includes('orca.so'))).toBe(false);
  });
});

// ---- Card rendering with venues and the DEX filter --------------------------------------

describe('card: venue rows, DEX tags, DEX filter', () => {
  const now = Date.now();
  const pv = (address: string, family: 'meteora' | 'raydium' | 'orca', quoteKind: 'USDC' | 'SOL', over: Partial<PoolView> = {}): PoolView =>
    ({
      network: 'solana',
      address,
      dexId: family === 'raydium' ? 'raydium-clmm' : family,
      dexName: family === 'raydium' ? 'Raydium (CLMM)' : family === 'orca' ? 'Orca (Whirlpool)' : 'Meteora (DLMM)',
      family,
      familyName: family === 'raydium' ? 'Raydium' : family === 'orca' ? 'Orca' : 'Meteora',
      baseMint: NVDAX,
      quoteMint: quoteKind === 'USDC' ? USDC : WSOL,
      pair: `NVDAx / ${quoteKind}`,
      quoteKind,
      measured: true,
      liveAt: now - 3_000,
      volumes: { '5m': 100, '15m': null, '30m': null, '1h': 1_000, '6h': 5_000, '24h': 20_000 },
      fees: { '5m': { usd: 0.2, estimated: false }, '15m': null, '30m': null, '1h': { usd: 2, estimated: false }, '6h': { usd: 10, estimated: false }, '24h': { usd: 40, estimated: false } },
      onchain: family === 'meteora' ? [] : ['5m', '1h', '6h'],
      warming: [],
      unverified: [],
      feeModel: { kind: 'fixed', ratePct: 0.25 },
      lpFeeShare: family === 'meteora' ? null : 0.84,
      windowSource: family === 'meteora' ? { '5m': 'meteora', '15m': null, '30m': null, '1h': 'meteora', '6h': 'meteora', '24h': 'meteora' } : { '5m': 'onchain', '15m': null, '30m': null, '1h': 'onchain', '6h': 'onchain', '24h': 'api' },
      lp: null,
      lpReason: 'No LP Score (fixture reason)',
      warmingObservedMs: {},
      windows: null,
      priceUsd: 190,
      liquidityUsd: 100_000,
      poolCreatedAt: now - 90 * 86_400_000,
      isNew: false,
      enrichment: { source: 'x', poolType: family === 'raydium' ? 'CLMM' : family === 'orca' ? 'Whirlpool' : 'DLMM', binStep: null, tickSpacing: 10, feeRatePct: 0.25, variableFee: 'fixed', summary: 'CLMM · Tick 10 · 0.25%' },
      links: [],
      ...over,
    }) as PoolView;
  const item = (over: Partial<AssetListItem> = {}): AssetListItem =>
    ({
      mint: NVDAX,
      symbol: 'NVDAx',
      name: 'NVIDIA xStock',
      issuer: 'Backed',
      issuerId: 'backed',
      assetType: 'stock',
      underlyingSymbol: 'NVDA',
      underlyingName: 'NVIDIA',
      status: 'verified',
      logoUrl: null,
      headlineAt: now - 5_000,
      headlineStatus: 'live',
      priceUsd: 190,
      priceChange: 0.1,
      volume: 100_000,
      poolCount: 4,
      dexes: [],
      split: {
        asOf: now,
        ...computeVolumeSplit(
        [
          { family: 'raydium', measured: true, live: true, volume: 2_000, volume24h: 40_000 },
          { family: 'meteora', measured: true, live: true, volume: 1_000, volume24h: 20_000 },
          { family: 'orca', measured: true, live: true, volume: 1_000, volume24h: 20_000 },
        ],
        '1h',
      ),
      },
      sparkline: [],
      transferFee: null,
      bestLpSol: null,
      bestLpUsdc: null,
      volTvl: null,
      solPoolVolume: null,
      usdcPoolVolume: null,
      solVolTvl: null,
      usdcVolTvl: null,
      meteora: { usdc: pv('m-u', 'meteora', 'USDC'), sol: null, otherCount: 0 },
      lpVenues: [],
      venues: [
        { family: 'raydium', name: 'Raydium', usdc: pv('r-u', 'raydium', 'USDC', { volumes: { '5m': 200, '15m': null, '30m': null, '1h': 2_000, '6h': 10_000, '24h': 40_000 } }), sol: pv('r-s', 'raydium', 'SOL'), otherCount: 2, volume: 3_000 },
        { family: 'meteora', name: 'Meteora', usdc: pv('m-u', 'meteora', 'USDC'), sol: null, otherCount: 0, volume: 1_000 },
        { family: 'orca', name: 'Orca', usdc: pv('o-u', 'orca', 'USDC'), sol: null, otherCount: 1, volume: 1_000 },
      ],
      links: [],
      isNew: false,
      hasNewPool: false,
      underlying: { symbol: 'NVDA', name: 'NVIDIA', type: 'equity', market: 'US', marketLabel: 'US', currency: 'USD', session: 'closed', sessionLabel: 'US · CLOSED', sessionDate: '2026-10-29', reference: null, divergence: null, unavailable: null, provenance: null },
      ...over,
    }) as unknown as AssetListItem;
  const card = (a: AssetListItem, dexes: readonly ('meteora' | 'raydium' | 'orca')[] = TRACKED_FAMILIES, quotes: readonly ('SOL' | 'USDC')[] = QUOTE_KINDS, includeAll = false) =>
    renderToStaticMarkup(createElement(AssetCard, { a, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes, quotes, includeAll }));

  it('ALL: one row per venue and quote with its venue tag and quote, the DEX volume line and the other-pools count summed over venues', () => {
    const html = card(item());
    expect(html).toContain('class="dex-tag dex-raydium"');
    expect(html).toContain('class="dex-tag dex-orca"');
    expect(html).toContain('class="dex-tag dex-meteora"');
    expect((html.match(/class="pool-row is-primary"/g) ?? []).length).toBe(4); // r-u, r-s, m-u, o-u
    expect((html.match(/class="pool-quote">USDC</g) ?? []).length).toBe(3);
    expect((html.match(/class="pool-quote">SOL</g) ?? []).length).toBe(1);
    expect(html).not.toMatch(/>Top USDC<|>Top SOL<|>BEST (USDC|SOL)</); // position (the violet edge) marks a venue's top row, not chips
    expect(html.indexOf('class="dex-tag dex-raydium"')).toBeLessThan(html.indexOf('class="dex-tag dex-meteora"')); // venue order = live volume
    expect(html).toContain('DEX volume · 1H');
    expect(html).toContain('>Raydium<');
    expect(html).toContain('>50%<');
    expect(html).toContain('Tracked DEX volume');
    expect(html).not.toContain('unattributed');
    expect(html).toContain('View other pools (3)'); // 2 Raydium + 0 Meteora + 1 Orca
    // Non-Meteora rows without a score carry the server's exact reason.
    expect(html).toContain('No LP Score (fixture reason)');
    // The token-volume label explains TOKEN VOLUME vs DEX / POOL VOLUME.
    expect(html).toContain('1H token volume: TOKEN VOLUME is asset-level trading activity');
  });

  it('DEX × quote selection shows only matching venues and quotes, counts other pools of those venues, and keeps the DEX volume line per asset', () => {
    const orca = card(item(), ['orca']);
    expect(orca).toContain('class="dex-tag dex-orca"');
    expect(orca).not.toContain('class="dex-tag dex-raydium"');
    expect(orca).not.toContain('class="dex-tag dex-meteora"');
    expect(orca).toContain('View other pools (1)');
    expect(orca).toContain('DEX volume · 1H'); // attribution is per asset, not per filter
    const ray = card(item(), ['raydium']);
    expect((ray.match(/class="dex-tag dex-raydium"/g) ?? []).length).toBe(2);
    expect(ray).toContain('View other pools (2)');
    // Quote narrowing: Raydium + SOL leaves the single Raydium SOL row; Meteora + Orca + USDC leaves their USDC rows.
    const raySol = card(item(), ['raydium'], ['SOL']);
    expect((raySol.match(/class="dex-tag dex-raydium"/g) ?? []).length).toBe(1);
    expect(raySol).toContain('class="pool-quote">SOL<');
    expect(raySol).not.toContain('class="pool-quote">USDC<');
    const mo = card(item(), ['meteora', 'orca'], ['USDC']);
    expect(mo).toContain('class="dex-tag dex-meteora"');
    expect(mo).toContain('class="dex-tag dex-orca"');
    expect(mo).not.toContain('class="dex-tag dex-raydium"');
    expect(mo).not.toContain('class="pool-quote">SOL<');
    const noMeteora = item({ venues: [{ family: 'raydium', name: 'Raydium', usdc: pv('r-u', 'raydium', 'USDC'), sol: null, otherCount: 0, volume: 1 }] });
    const none = card(noMeteora, ['meteora']);
    // Matching Meteora pools may exist but be dust or inactive (not listed): the card says none meets Solume's requirements.
    const requirement = (label: string) => `No ${label} pool currently meets Solume&#x27;s liquidity or trading activity requirements.`;
    expect(none).toContain(requirement('Meteora SOL or USDC'));
    expect(none).not.toContain('class="dex-tag dex-meteora"');
    expect(none).not.toContain('No eligible');
    // The wording follows the selected quote currency.
    expect(card(noMeteora, ['meteora'], ['USDC'])).toContain(requirement('Meteora USDC'));
    expect(card(noMeteora, ['meteora'], ['SOL'])).toContain(requirement('Meteora SOL'));
    // "Include assets without matching pools": the card says plainly that nothing matches the current filters.
    const incl = card(item({ venues: [{ family: 'raydium', name: 'Raydium', usdc: pv('r-u', 'raydium', 'USDC'), sol: null, otherCount: 0, volume: 1 }] }), ['orca'], ['SOL'], true);
    expect(incl).toContain('No pool matches the current filters (Orca · SOL).');
  });

  it('score block: one venue × quote matrix for the selected DEXes and quotes, each cell with its pool&#39;s fees and TVL; no headline tile, no cross-DEX pick', () => {
    const lp = (score: number, address: string, dexName: string) => ({
      address,
      pair: 'NVDAx / USDC',
      dexName,
      info: null,
      lp: { score, timeframe: '1h', feeYield: 0.001, turnover: 0.5, volumeUsd: 1_000, lpFeesUsd: 2, liquidityUsd: 2_000, feeSource: 'native', estimated: false, thin: false, family: dexName.toLowerCase(), universe: 10, percentiles: { feeYield: 50, turnover: 50, fees: 50, volume: 50 }, window: null },
    });
    const lpVenues = [
      { family: 'meteora', name: 'Meteora', ready: true, universe: 30, sol: null, usdc: lp(82, 'm-u', 'Meteora') },
      { family: 'raydium', name: 'Raydium', ready: true, universe: 30, sol: lp(67, 'r-s', 'Raydium'), usdc: lp(91, 'r-u', 'Raydium') },
      { family: 'orca', name: 'Orca', ready: true, universe: 30, sol: null, usdc: lp(84, 'o-u', 'Orca') },
    ] as unknown as AssetListItem['lpVenues'];
    const a = item({ lpVenues, bestLpUsdc: lpVenues[0]!.usdc, bestLpSol: null });
    // Several DEXes: three venue rows × two quote columns; every score with the pool's fees and TVL under it.
    const multi = card(a);
    expect(multi).toContain('class="lp-matrix cols-2"');
    expect(multi).toContain('>1H LP Score<');
    expect(multi).not.toContain('class="lp-head"');
    expect(multi).not.toContain('lp-venues');
    for (const name of ['METEORA', 'RAYDIUM', 'ORCA']) expect(multi).toContain(`>${name}<`);
    for (const s of ['82', '67', '91', '84']) expect(multi).toContain(`>${s}<`);
    expect((multi.match(/class="lpm-fees"/g) ?? []).length).toBe(4);
    expect(multi).toMatch(/class="lpm-fees"[^>]*>\$2</);
    expect(multi).toMatch(/class="lpm-tvl"[^>]*>\$2,000</);
    expect((multi.match(/class="lpm-cell is-none"/g) ?? []).length).toBe(2); // Meteora SOL and Orca SOL: no scoreable pool
    expect(multi).not.toMatch(/best overall|best across/i);
    // Only the selected quotes appear in the matrix.
    const multiSol = card(a, TRACKED_FAMILIES, ['SOL']);
    expect(multiSol).toContain('class="lp-matrix cols-1"');
    expect(multiSol).toContain('>67<');
    expect(multiSol).not.toContain('>91<');
    expect(multiSol).not.toContain('>82<');
    // One DEX: the matrix has that one row; scores from its own universe; no chip names a best pool.
    const ray = card(a, ['raydium']);
    expect(ray).toContain('>RAYDIUM<');
    expect(ray).not.toContain('>METEORA<');
    expect(ray).toContain('>91<');
    expect(ray).toContain('>67<');
    expect(ray).not.toMatch(/BEST (USDC|SOL)/);
    // One DEX, one quote: a single cell.
    const orcaUsdc = card(a, ['orca'], ['USDC']);
    expect(orcaUsdc).toContain('class="lp-matrix cols-1"');
    expect(orcaUsdc).toContain('>ORCA<');
    expect(orcaUsdc).toContain('>84<');
  });

  it('a response without venues (older worker) still renders the Meteora pair', () => {
    const html = card(item({ venues: [] }));
    expect(html).toContain('class="dex-tag dex-meteora"');
    expect(html).not.toContain('class="dex-tag dex-raydium"');
  });
});

// ---- D1 sanity: the seeded universe is what the tests above assume -----------------------
describe('D1 fixtures', () => {
  it('pool rows keep the exact mint and canonical quote per DEX', async () => {
    await seedTracked();
    const rows = await env.DB.prepare('SELECT address, dex_id, base_mint, quote_mint FROM pools WHERE base_mint = ?1 ORDER BY address').bind(NVDAX).all<{ address: string; dex_id: string; base_mint: string; quote_mint: string }>();
    expect(rows.results.length).toBe(8); // the Pump.fun pool is never stored
    expect(rows.results.every((r) => r.quote_mint === USDC || r.quote_mint === WSOL)).toBe(true);
    expect(rows.results.map((r) => r.dex_id).sort()).toEqual(['meteora', 'meteora', 'orca', 'raydium-clmm', 'raydium-clmm', 'raydium-clmm', 'raydium-cpmm', 'zerofi']);
    expect(rows.results.some((r) => r.address === PUMP)).toBe(false);
  });
});
