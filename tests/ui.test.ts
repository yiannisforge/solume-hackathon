import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetListItem, BestLpView, PoolView } from '../src/shared/api-types';
import type { LpScore } from '../src/shared/lp-score';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { TokenIcon, tokenInitials } from '../src/frontend/components/common';
import { TimeframeSelect } from '../src/frontend/components/TimeframeSelect';
import { TransferFeeBadge } from '../src/frontend/components/TransferFee';
import { liveLabel } from '../src/frontend/lib/live';

const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

const lp = (score: number, over: Partial<LpScore> = {}): LpScore => ({
  score,
  estimated: false,
  feeSource: 'native',
  feeYield: 0.002,
  turnover: 2,
  volumeUsd: 10_000,
  lpFeesUsd: 20,
  liquidityUsd: 5_000,
  percentiles: { feeYield: 90, turnover: 80, volume: 70 },
  universe: 120,
  thin: false,
  ...over,
});

const pool = (address: string, pair: string, over: Partial<PoolView> = {}): PoolView =>
  ({
    network: 'solana',
    address,
    dexId: 'meteora',
    dexName: 'Meteora (DLMM)',
    family: 'meteora',
    familyName: 'Meteora',
    baseMint: 'TTWO',
    quoteMint: USDC,
    pair,
    quoteKind: 'USDC',
    measured: true,
    liveAt: Date.now() - 4_000,
    volumes: { '5m': 900, '1h': 20_000, '6h': 70_000, '24h': 200_000 },
    fees: { '5m': null, '1h': { usd: 40, estimated: false }, '6h': null, '24h': { usd: 400, estimated: false } },
    onchain: [],
    warming: [],
    unverified: [],
    feeModel: { kind: 'dynamic', ratePct: 0.1 },
    lp1h: lp(97),
    lp24h: lp(88),
    priceUsd: 205,
    liquidityUsd: 50_000,
    poolCreatedAt: Date.now() - 90 * 86_400_000,
    isNew: false,
    enrichment: { source: 'pools:meteora', poolType: 'DLMM', binStep: 10, tickSpacing: null, feeRatePct: 0.1, variableFee: 'dynamic', summary: 'DLMM · Bin 10 · 0.10%' },
    links: [
      { label: 'Meteora', url: `https://app.meteora.ag/dlmm/${address}`, native: true },
      { label: 'GMGN', url: 'https://gmgn.ai/sol/token/TTWO' },
      { label: 'DEX Screener', url: `https://dexscreener.com/solana/${address}` },
      { label: 'Solscan', url: `https://solscan.io/account/${address}` },
    ],
    ...over,
  }) as PoolView;

const best = (address: string, pair: string, score: number, estimated = false): BestLpView => ({ address, dexName: 'Meteora', pair, lp: lp(score, { estimated, feeSource: estimated ? 'estimate' : 'native' }) });

const asset = (overrides: Partial<AssetListItem> = {}): AssetListItem => ({
  mint: 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo',
  symbol: 'TTWO',
  name: 'Take-Two Interactive Software - Backpack Securities',
  issuer: 'Backpack Securities',
  issuerId: 'backpack',
  assetType: 'stock',
  underlyingSymbol: 'TTWO',
  underlyingName: 'Take-Two Interactive Software, Inc.',
  status: 'verified',
  logoUrl: null,
  headlineAt: Date.now() - 5_000,
  headlineStatus: 'live',
  priceUsd: 205,
  priceChange: 0.06,
  volume: 1_450_000,
  poolCount: 2,
  dexes: [{ dexId: 'meteora', dexName: 'Meteora', poolCount: 1 }],
  split: null,
  sparkline: [],
  transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: Date.now() },
  bestLp1h: best('P-USDC', 'TTWO / USDC', 97),
  bestLp24h: best('P-OTHER', 'TTWO / SOL', 91, true),
  meteora: { usdc: pool('P-USDC', 'TTWO / USDC'), sol: pool('P-SOL', 'TTWO / SOL', { quoteKind: 'SOL', lp1h: lp(60), lp24h: lp(70) }), otherCount: 4 },
  links: [
    { label: 'Solscan', url: 'https://solscan.io/token/TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo' },
    { label: 'GMGN', url: 'https://gmgn.ai/sol/token/TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo' },
  ],
  isNew: false,
  hasNewPool: false,
  ...overrides,
});

const card = (tf: '5m' | '1h' | '6h' | '24h', a: AssetListItem) =>
  renderToStaticMarkup(createElement(AssetCard, { a, timeframe: tf, lpReady: true, othersOpen: false, onToggleOthers: () => undefined }));

describe('Markets UI (cards)', () => {
  it('10. the global timeframe control offers 5M/1H/6H/24H; the card shows that timeframe’s change and volume', () => {
    const select = renderToStaticMarkup(createElement(TimeframeSelect, { value: '1h', onChange: () => undefined }));
    expect(select).toContain('role="group" aria-label="Timeframe"');
    expect([...select.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])).toEqual(['5M', '1H', '6H', '24H']);
    expect(select.match(/aria-pressed="true"/g)).toHaveLength(1);

    const m5 = card('5m', asset({ volume: 51_000, priceChange: -0.01 }));
    expect(m5).toContain('$51.0k');
    expect(m5).toContain('-0.01%');
    expect(m5).toContain('>5M change<');
    expect(m5).toContain('>5M volume<');
    const d24 = card('24h', asset({ volume: 14_250_000, priceChange: 1.2 }));
    expect(d24).toContain('$14.3m');
    expect(d24).toContain('+1.20%');
    // Visible pools follow the timeframe too (pool volume 900 at 5m, 200k at 24h).
    expect(m5).toContain('>$900<');
    expect(d24).toContain('>$200k<');
    expect(d24).not.toMatch(/Meteora share|Top DEX|gecko/i);
  });

  it('1H and 24H LP scores are shown whatever the timeframe (also 5M and 6H), with their source pool', () => {
    for (const tf of ['5m', '1h', '6h', '24h'] as const) {
      const html = card(tf, asset());
      expect(html).toContain('>1H LP<');
      expect(html).toContain('>24H LP<');
      expect(html).toMatch(/class="lp-score lp-t1 ">97</);
      expect(html).toContain('≈ 91'); // estimated 24H best keeps ≈
      expect(html).toContain('title="TTWO / USDC · Meteora');
    }
    const none = card('1h', asset({ bestLp1h: null, bestLp24h: null }));
    expect((none.match(/class="lp-head-score"><span class="muted"[^>]*>—</g) ?? []).length).toBe(2);
  });

  it('Top USDC / Top SOL rows, BEST tags, and a note when the best-scoring pool is in other pools', () => {
    const html = card('1h', asset());
    expect(html).toContain('>Top USDC<');
    expect(html).toContain('>Top SOL<');
    expect(html).toContain('>BEST 1H<'); // the USDC pool holds the best 1H score
    expect(html).not.toContain('>BEST 24H<'); // the best 24H pool is not visible…
    expect(html).toContain('Best 24H score: TTWO / SOL, in other pools'); // …so the card says where it is
    expect(html).toContain('View other pools (4)');
    for (const h of ['Pool', 'Volume', 'Fees', 'Liquidity', '1H LP', '24H LP', 'LP Yield', 'Vol/TVL', 'Pool info', 'Updated', 'Links']) expect(html).toContain(`>${h}<`);
    expect(html).toContain('Meteora ↗');
    expect(html).toContain('>DEX Screener<');
    // One pool holding both best scores gets one combined tag (and no note).
    const both = card('1h', asset({ bestLp24h: best('P-USDC', 'TTWO / USDC', 91) }));
    expect(both).toContain('>BEST 1H · 24H<');
    expect(both).not.toContain('in other pools');
    // Only one pool: only that row.
    const one = card('1h', asset({ meteora: { usdc: pool('P-USDC', 'TTWO / USDC'), sol: null, otherCount: 0 } }));
    expect(one).toContain('>Top USDC<');
    expect(one).not.toContain('>Top SOL<');
    expect(one).not.toContain('View other pools');
  });

  it('token details and a collapsed verification toggle', () => {
    const html = card('1h', asset());
    for (const k of ['Issuer', 'Type', 'Mint', 'Verified', 'Transfer fee', 'Links']) expect(html).toContain(`<dt>${k}</dt>`);
    expect(html).toContain('Backpack Securities');
    expect(html).toMatch(/aria-expanded="false"[^>]*>Verification details/);
    expect(html).not.toContain('evidence-table');
  });

  it('logos: the image when there is one; otherwise an initials badge with a stable tone', () => {
    expect(card('1h', asset())).toMatch(/class="token-icon token-icon-lg fallback tone-\d"[^>]*>TT</);
    expect(card('1h', asset({ logoUrl: 'https://example.org/ttwo.png' }))).toContain('src="https://example.org/ttwo.png"');
    expect(tokenInitials('NVDAx')).toBe('NV');
    expect(tokenInitials('$WIF')).toBe('WI');
    expect(tokenInitials('')).toBe('?');
    const a = renderToStaticMarkup(createElement(TokenIcon, { url: null, symbol: 'SPCX' }));
    expect(renderToStaticMarkup(createElement(TokenIcon, { url: null, symbol: 'SPCX' }))).toBe(a);
    expect(renderToStaticMarkup(createElement(TokenIcon, { url: 'javascript:alert(1)', symbol: 'X' }))).toContain('fallback');
  });

  it('15. a headline or pool value older than 60 s is never shown as current', () => {
    const old = Date.now() - 61_000;
    const html = card('1h', asset({ headlineAt: old, meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { liveAt: old }), sol: null, otherCount: 0 } }));
    expect(html).not.toContain('$205');
    expect(html).not.toContain('$1.45m');
    expect(html).not.toContain('>$20.0k<'); // the pool's 1H volume
  });

  it('header indicator: "Live · 23s" only while every visible part is ≤ 60 s; otherwise "Refreshing…"', () => {
    const now = 1_000_000_000;
    expect(liveLabel([{ oldestAt: now - 23_000, refreshing: false }, { oldestAt: now - 5_000, refreshing: false }], now)).toEqual({ live: true, label: 'Live · 23s' });
    expect(liveLabel([{ oldestAt: now - 61_000, refreshing: false }], now).label).toBe('Refreshing…');
    expect(liveLabel([{ oldestAt: now - 5_000, refreshing: true }], now).label).toBe('Refreshing…');
    expect(liveLabel([{ oldestAt: null, refreshing: false }], now).label).toBe('Refreshing…');
  });

  it('transfer-fee cell: plain 0%, prominent non-zero fee, and "0% · mutable"', () => {
    const base = asset().transferFee!;
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: base }))).toContain('>0%<');
    const warn = renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 100, mutable: true } }));
    expect(warn).toContain('fee-warn');
    expect(warn).toContain('⚠ 1.00%');
    expect(renderToStaticMarkup(createElement(TransferFeeBadge, { fee: { ...base, hasTransferFee: true, currentBps: 0, mutable: true } }))).toContain('0% · mutable');
  });
});
