import { describe, expect, it } from 'vitest';
import { normalizeBackpackAsset, backpackAdapter } from '../src/worker/providers/rwa/backpack';
import { findCsvLink, normalizeOndoCsvRow, ondoAdapter, parseSolanaTokenRows } from '../src/worker/providers/rwa/ondo';
import { xStocksAdapter } from '../src/worker/providers/rwa/xstocks';
import { normalizeSuperstateInstrument } from '../src/worker/providers/rwa/superstate';
import { normalizeJupiterToken } from '../src/worker/providers/rwa/jupiter';
import { createGeckoTerminalProvider } from '../src/worker/providers/market/geckoterminal';
import { meteoraDlmmEnrichment, parseMeteoraDlmmPool } from '../src/worker/providers/dex/meteora';
import { parseCsvObjects } from '../src/worker/lib/csv';
import { createHttpClient } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import { unlimitedGate } from '../src/worker/lib/rate-budget';
import xstocksPage from './fixtures/xstocks-assets-page.json';
import backpackAssets from './fixtures/backpack-assets.json';
import gtPoolsMulti from './fixtures/gt-pools-multi.json';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import ondoCsv from './fixtures/ondo-tokens.csv?raw';
import ondoMarkdown from './fixtures/ondo-addresses.md?raw';
import meteoraOhlcv from './fixtures/meteora-ohlcv-5m.json';
import raydiumPools from './fixtures/raydium-pools-mint.json';
import { fetchFrom } from './helpers';

const json = (body: unknown) => () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });
const text = (body: string) => () => new Response(body);
const ctx = (routes: Parameters<typeof fetchFrom>[0]) => ({ http: createHttpClient(silentLogger, fetchFrom(routes), async () => undefined), log: silentLogger });

describe('xStocks adapter', () => {
  it('maps Solana deployments to exact mints and skips assets without one', async () => {
    const assets = await xStocksAdapter.discoverAssets(ctx({ 'https://api.xstocks.fi/': json(xstocksPage) }));
    expect(assets.map((a) => a.symbol)).toEqual(['TTWOx', 'TSLAx', 'GLDx', 'SGOVx']);
    const ttwo = assets[0]!;
    expect(ttwo).toMatchObject({
      mint: 'XssvmC28hqLgtT5kf8R8eAv3mejy4XftJ6MXB8QywTa',
      issuerId: 'xstocks',
      assetType: 'stock',
      underlyingSymbol: 'TTWO',
      underlyingName: 'Take-Two Interactive Software',
    });
    expect(assets.find((a) => a.symbol === 'GLDx')?.assetType).toBe('commodity');
    expect(assets.find((a) => a.symbol === 'SGOVx')?.assetType).toBe('treasury');
  });

  it('fails loudly on an unexpected response so existing data is preserved', async () => {
    await expect(xStocksAdapter.discoverAssets(ctx({ 'https://api.xstocks.fi/': json({ nope: true }) }))).rejects.toThrow(/unexpected/);
  });
});

describe('Backpack adapter', () => {
  it('admits suffixed equities with Solana mints and ignores crypto assets', async () => {
    const assets = await backpackAdapter.discoverAssets(ctx({ 'https://api.backpack.exchange/': json(backpackAssets) }));
    const symbols = assets.map((a) => a.symbol);
    expect(symbols).toContain('TTWO');
    expect(symbols).not.toContain('SOL');
    expect(symbols).not.toContain('USDC');
    const ttwo = assets.find((a) => a.symbol === 'TTWO')!;
    expect(ttwo).toMatchObject({ mint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo', issuerId: 'backpack', issuerName: 'Backpack Securities', listingActive: true });
    expect(assets.find((a) => a.symbol === 'USO')?.assetType).toBe('commodity');
    expect(assets.some((a) => !a.listingActive)).toBe(true); // disabled listing kept, flagged inactive
  });

  it('returns null for a non-equity asset', () => {
    expect(normalizeBackpackAsset({ symbol: 'BONK', tokens: [{ blockchain: 'Solana', contractAddress: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263' }] })).toBeNull();
  });
});

describe('Ondo adapter', () => {
  it('resolves the CSV link from addresses.md and reads documented Solana fund tokens', () => {
    expect(findCsvLink(ondoMarkdown)).toMatch(/^https:\/\/www\.dropbox\.com\/.*Ondo-GM-Tokens.*dl=1/);
    const rows = parseSolanaTokenRows(ondoMarkdown);
    expect(rows).toContainEqual({ symbol: 'OUSG', mint: 'i7u4r16TcsJTgq1kAG8opmVZyVnAKBwLKu6ZPMwzxNc' });
    expect(rows).toContainEqual({ symbol: 'USDY', mint: 'A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6' });
  });

  it('parses the token CSV, excluding the USDon currency token', async () => {
    const assets = await ondoAdapter.discoverAssets(
      ctx({ 'https://docs.ondo.finance/addresses.md': text(ondoMarkdown), 'https://www.dropbox.com/': text(ondoCsv) }),
    );
    const symbols = assets.map((a) => a.symbol);
    expect(symbols).toEqual(expect.arrayContaining(['OUSG', 'USDY', 'TSLAon', 'GLDon']));
    expect(symbols).not.toContain('USDon');
    expect(assets.find((a) => a.symbol === 'TSLAon')).toMatchObject({ issuerId: 'ondo', assetType: 'stock', underlyingSymbol: 'TSLA' });
    expect(assets.find((a) => a.symbol === 'GLDon')?.assetType).toBe('commodity');
    expect(assets.find((a) => a.symbol === 'OUSG')?.assetType).toBe('treasury');
    const usdon = parseCsvObjects(ondoCsv).find((r) => r['Symbol'] === 'USDon')!;
    expect(normalizeOndoCsvRow(usdon, 'x')).toBeNull();
  });
});

describe('Superstate & Jupiter normalisation', () => {
  it('skips test instruments and maps funds/equities', () => {
    const fund = normalizeSuperstateInstrument({
      id: 1,
      type: 'fund',
      symbol: 'USTB',
      name: 'Invesco Short Duration US Government Securities Fund',
      deployments: [{ chain: 'solana', cluster: 'mainnet_beta', address: 'CCz3SGVziFeLYk2xfEstkiqJfYkjaSWb2GCABYsVcjo2' }],
    });
    expect(fund?.assetType).toBe('treasury');
    expect(
      normalizeSuperstateInstrument({ id: 5, type: 'equity', symbol: 'PLAS', name: 'PLASTIC INC (test)', deployments: [{ chain: 'solana', address: 'EMFTTUntNWDoGwdWUs4wrycYWRKDfot1J2XMB62Q6z24' }] }),
    ).toBeNull();
  });

  it('only accepts Jupiter tokens tagged rwa and attributes issuer from tags', () => {
    const base = 'https://lite-api.jup.ag';
    const t = normalizeJupiterToken({ id: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo', name: 'Take-Two - Backpack Securities', symbol: 'TTWO', tags: ['verified', 'stocks', 'rwa', 'backpack'], liquidity: 1_000_000 }, base);
    expect(t).toMatchObject({ issuerId: 'backpack', marketHintUsd: 1_000_000 });
    expect(normalizeJupiterToken({ id: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', name: 'Bonk', symbol: 'BONK', tags: ['verified'] }, base)).toBeNull();
  });
});

describe('GeckoTerminal adapter', () => {
  it('normalises pools with dex identity, mints, native windows and creation time', async () => {
    const provider = createGeckoTerminalProvider({
      http: createHttpClient(silentLogger, fetchFrom({ 'https://api.geckoterminal.com/': json(gtPoolsMulti) }), async () => undefined),
      gate: unlimitedGate(),
      tier: 'public',
      apiKey: null,
      maxBatchSize: 30,
    });
    const pools = await provider.getPoolMarketData(['6PTm7MkUmtsLU7w6dWrMHJAt8PnzoCgcZdKyTKEhUAPL']);
    expect(pools.length).toBe(4);
    const zerofi = pools.find((p) => p.dexId === 'zerofi')!; // a DEX Solume has no special knowledge of
    expect(zerofi.dexName).toBe('ZeroFi');
    expect(zerofi.base).toMatchObject({ mint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo', symbol: 'TTWO' });
    expect(zerofi.quote.mint).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    expect(zerofi.market?.volume['5m']).toBeCloseTo(1410.2200025881, 6);
    expect(zerofi.market?.volume['24h']).toBeCloseTo(354637.260646647, 6);
    expect(pools.find((p) => p.dexId === 'meteora')?.dexName).toBe('Meteora');
  });

  it('sends the CoinGecko key only on keyed tiers', async () => {
    const seen: { url: string; headers: Headers }[] = [];
    const provider = createGeckoTerminalProvider({
      http: createHttpClient(
        silentLogger,
        async (url, init) => {
          seen.push({ url, headers: new Headers(init?.headers) });
          return new Response(JSON.stringify({ data: [] }));
        },
        async () => undefined,
      ),
      gate: unlimitedGate(),
      tier: 'pro',
      apiKey: 'test-key',
      maxBatchSize: 50,
    });
    await provider.getNewPools(1);
    expect(seen[0]?.url).toMatch(/^https:\/\/pro-api\.coingecko\.com\/api\/v3\/onchain\/networks\/solana\/new_pools/);
    expect(seen[0]?.headers.get('x-cg-pro-api-key')).toBe('test-key');
  });
});

describe('Meteora DLMM enrichment (req 16)', () => {
  const pool = {
    network: 'solana',
    address: 'F1mbBZYKXGFx5nraY3cK4RgNR5EuShntQ8xDKDD5HY1z',
    dexId: 'meteora',
    baseMint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo',
    quoteMint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  };

  it('takes bin step and fees from the Data API response', () => {
    const e = parseMeteoraDlmmPool(meteoraPool, pool);
    expect(e).toMatchObject({ status: 'ok', poolType: 'DLMM', binStep: meteoraPool.pool_config.bin_step });
    expect(e.feeInfo?.['baseFeePct']).toBe(meteoraPool.pool_config.base_fee_pct);
  });

  it('applies only to Meteora DLMM pools; a 404 means "not a DLMM pool" (no invented bin step)', async () => {
    expect(meteoraDlmmEnrichment.supports({ ...pool, dexId: 'raydium-clmm' })).toBe(false);
    expect(meteoraDlmmEnrichment.supports({ ...pool, dexId: 'meteora-damm-v2' })).toBe(false);
    const e = await meteoraDlmmEnrichment.enrich(pool, ctx({}));
    expect(e).toMatchObject({ status: 'not_applicable', binStep: null });
  });

  it('rejects a response describing a different pool', () => {
    expect(() => parseMeteoraDlmmPool({ ...meteoraPool, address: 'So11111111111111111111111111111111111111112' }, pool)).toThrow(/mismatch/);
  });
});

describe('free pool sources (Meteora Data API, Raydium API)', () => {
  it('derives 5m / 1h / 6h Meteora pool volume from real 5-minute candles', async () => {
    const { windowsFromCandles } = await import('../src/worker/providers/pools/meteora-pools');
    const candles = (meteoraOhlcv as { data: { timestamp: number; volume: number }[] }).data;
    const end = (meteoraOhlcv as { end_time: number }).end_time * 1000;
    const w = windowsFromCandles(candles, end);
    const last = candles.find((c) => c.timestamp === Math.floor(end / 1000 / 300) * 300 - 300)!;
    expect(w.m5).toBe(last.volume);
    const hourSum = candles.filter((c) => c.timestamp >= end / 1000 - 3600).reduce((s, c) => s + c.volume, 0);
    expect(w.h1).toBeCloseTo(hourSum, 6);
    expect(w.h6).toBeGreaterThanOrEqual(w.h1);
  });

  it('normalises real Raydium pools (CLMM / CPMM program ids, 24h only, WSOL quote)', async () => {
    const { normalizeRaydiumPool } = await import('../src/worker/providers/pools/raydium-pools');
    const rows = (raydiumPools as { data: { data: unknown[] } }).data.data.map((r) => normalizeRaydiumPool(r, 1)!);
    expect(rows[0]).toMatchObject({ dexId: 'raydium-clmm', dexName: 'Raydium (CLMM)' });
    expect(rows.some((r) => r.dexId === 'raydium-cpmm')).toBe(true);
    expect(rows[0]!.quote.mint).toBe('So11111111111111111111111111111111111111112');
    expect(rows[0]!.market?.volume['1h']).toBeNull(); // not reported by Raydium: never invented
    expect(rows[0]!.market?.volume['24h']).toBeGreaterThan(0);
  });
});
