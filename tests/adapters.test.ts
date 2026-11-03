import { describe, expect, it } from 'vitest';
import { normalizeBackpackAsset, backpackAdapter } from '../src/worker/providers/rwa/backpack';
import { findCsvLink, normalizeOndoCsvRow, ondoAdapter, parseSolanaTokenRows } from '../src/worker/providers/rwa/ondo';
import { xStocksAdapter } from '../src/worker/providers/rwa/xstocks';
import { normalizeSuperstateInstrument } from '../src/worker/providers/rwa/superstate';
import { normalizeJupiterToken } from '../src/worker/providers/rwa/jupiter';
import { meteoraDlmmEnrichment, parseMeteoraDlmmPool } from '../src/worker/providers/dex/meteora';
import { parseCsvObjects } from '../src/worker/lib/csv';
import { createHttpClient } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import xstocksPage from './fixtures/xstocks-assets-page.json';
import backpackAssets from './fixtures/backpack-assets.json';
import meteoraPool from './fixtures/meteora-dlmm-pool.json';
import ondoCsv from './fixtures/ondo-tokens.csv?raw';
import ondoMarkdown from './fixtures/ondo-addresses.md?raw';
import meteoraHistory from './fixtures/meteora-history-5m.json';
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
  it('5m and 6h Meteora volume AND collected LP fees from the real 5-minute history (same 72 complete buckets, explicit bounds)', async () => {
    const { windowsFromHistory, historyRange, H6_BUCKETS } = await import('../src/worker/providers/pools/meteora-pools');
    const fx = meteoraHistory as { start_time: number; end_time: number; data: { timestamp: number; volume: number; fees: number; protocol_fees: number }[] };
    // The fixture was fetched with end_time = E (a bucket boundary): 72 complete buckets plus the partial one at E.
    const nowMs = (fx.end_time + 47) * 1000;
    expect(historyRange(nowMs)).toEqual({ start: fx.end_time - H6_BUCKETS * 300, boundary: fx.end_time, requestEnd: fx.end_time + 300 });
    const w = windowsFromHistory(fx.data, nowMs);
    const complete = fx.data.filter((b) => b.timestamp < fx.end_time);
    expect(complete).toHaveLength(72);
    // 6h = the 72 complete buckets plus the in-progress bucket at E (0 in this fixture, which was fetched with end_time = E): [E − 6 h, fetch time].
    expect(w.h6).toMatchObject({ start: fx.end_time - 21_600, end: fx.end_time + 47, buckets: 72 });
    expect(w.h6!.volume).toBeCloseTo(complete.reduce((s, b) => s + b.volume, 0), 6);
    expect(w.h6!.fees!).toBeCloseTo(complete.reduce((s, b) => s + b.fees, 0), 6);
    // The partial bucket at E exists in the response but is never counted; protocol fees are not LP fees and are not added.
    expect(fx.data.find((b) => b.timestamp === fx.end_time)).toBeDefined();
    expect(w.h6!.fees!).toBeLessThan(complete.reduce((s, b) => s + b.fees + b.protocol_fees, 0));
    const last = complete[complete.length - 1]!;
    expect(w.m5).toEqual({ volume: last.volume, fees: last.fees, start: fx.end_time - 300, end: fx.end_time });
    // Without the newest complete bucket (history lagging) nothing is produced rather than a short window.
    expect(windowsFromHistory(fx.data.filter((b) => b.timestamp !== fx.end_time - 300), nowMs)).toEqual({ m5: null, m15: null, m30: null, h6: null });
    // The in-progress bucket (cumulative to the fetch) is added to 6h but never to 5m, which stays the last complete interval.
    const withPartial = fx.data.map((b) => (b.timestamp === fx.end_time ? { ...b, volume: 1_234.5, fees: 0.4321 } : b));
    const wp = windowsFromHistory(withPartial, nowMs);
    expect(wp.h6!.volume).toBeCloseTo(w.h6!.volume + 1_234.5, 6);
    expect(wp.h6!.fees!).toBeCloseTo(w.h6!.fees! + 0.4321, 6);
    expect(wp.m5).toEqual(w.m5);
    expect(wp.h6!.end - wp.h6!.start).toBe(21_600 + 47);
    // Off-grid or out-of-range buckets are ignored; a null fee anywhere in the window makes the fee sum unavailable, never partial.
    const noisy = [...fx.data, { ...last, timestamp: last.timestamp + 17 }, { ...last, timestamp: fx.end_time + 300 }];
    expect(windowsFromHistory(noisy, nowMs).h6!.volume).toBeCloseTo(w.h6!.volume, 6);
    const nullFee = fx.data.map((b) => (b.timestamp === fx.end_time - 900 ? { ...b, fees: null } : b));
    expect(windowsFromHistory(nullFee as never, nowMs).h6!.fees).toBeNull();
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
