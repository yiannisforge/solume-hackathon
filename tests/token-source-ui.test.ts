/**
 * Source-aware token labels. Under the CoinGecko token-market provider each METRIC has one named source and the API
 * says which: the price and its change are CoinGecko's (every change but 24H sampled) or — where CoinGecko's price
 * cannot stand — Jupiter's, with the reason; token volume (5M / 1H / 6H / 24H) is Jupiter's for every asset; 15M / 30M
 * volume is the sum over the token's CoinGecko-covered pools Solume tracks, never token-wide, for CoinGecko-priced
 * assets only. Every text that names a source must name the figure's own; a covered-pool sum is never called token
 * volume; a fallback is visible on the card; each figure carries its own times; CoinGecko is credited wherever its
 * data is used. Under Jupiter and GMGN nothing changes at all.
 */
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetListItem, LpVenueView, PoolView, PoolVolumeIssueView, TokenFallbackReasonView } from '../src/shared/api-types';
import { TIMEFRAMES, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../src/shared/domain';
import type { LpScore } from '../src/shared/lp-score';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { solReferenceText } from '../src/frontend/components/CurrencyControl';
import { TokenSourceLine } from '../src/frontend/components/DataCredit';
import { PoolRow, volumeNote } from '../src/frontend/components/PoolRows';
import { sourceVolumeText, tokenVolumeText } from '../src/frontend/components/DexVolume';
import { SortMenu, sortLabel, sortOptions } from '../src/frontend/components/SortMenu';
import { TrendBox } from '../src/frontend/components/Sparkline';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { DexesProvider, MarketActivityProvider, TokenMarketProvider, readTokenMarket, tokenMarketView, type TokenMarketView } from '../src/frontend/lib/dexes';
import { sampledChangePending, sampledChangeText, staleTokenText, tokenVolumeTip, tokenVolumeUnavailable } from '../src/frontend/lib/timeframes';
import {
  ATTRIBUTION_TEXT,
  COINGECKO_API_URL,
  FALLBACK_REASON_TEXT,
  POOL_ISSUE_TEXT,
  aggregateVolumeLabel,
  priceTimesText,
  priceTitle,
  aggregateVolumeNote,
  fallbackTag,
  hasSecondSource,
  isSampled,
  noWindowText,
  poolRowHeadlineNote,
  referenceLabel,
  sortVolumeNote,
  sourceLineText,
  tokenSource,
  volumeIssueText,
  volumeLabel,
  volumeShortLabel,
  volumeSource,
} from '../src/frontend/lib/token-source';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { effectiveSort } from '../src/frontend/pages/MarketsPage';

const JUP = tokenMarketView('jupiter');
const GMGN = tokenMarketView('gmgn');
const CG = tokenMarketView('coingecko');

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
/** HTML attribute encoding of a tooltip (React escapes quotes and apostrophes). */
const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** What a reader sees without hovering: no tooltips (title, aria-label, tooltip panels), no tags. */
const visible = (html: string) =>
  html
    .replace(/<span role="tooltip"[^>]*>[^<]*<\/span>/g, '')
    .replace(/title="[^"]*"/g, '')
    .replace(/aria-label="[^"]*"/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
/** Everything a reader can reach, tooltips included, as plain text. */
const all = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const lp = (score: number): LpScore => ({ score, estimated: false, feeSource: 'native', feeYield: 0.004, turnover: 2.4, volumeUsd: 820_000, lpFeesUsd: 820, liquidityUsd: 7_900_000, percentiles: { feeYield: 90, turnover: 80, fees: 75, volume: 70 }, universe: 110, family: 'meteora', thin: false, window: null });
const cardPool = (address: string, quoteKind: 'USDC' | 'SOL', score: number): PoolView =>
  ({
    network: 'solana', address, dexId: 'meteora', dexName: 'Meteora', family: 'meteora', familyName: 'Meteora', baseMint: 'M', quoteMint: 'U', pair: `NV / ${quoteKind}`, quoteKind, measured: true,
    liveAt: NOW, stale: false, volumes: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, 820_000])), fees: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, { usd: 820, estimated: false }])),
    onchain: [], warming: [], unverified: [], feeModel: { kind: 'dynamic', ratePct: 0.1 }, lpFeeShare: null, windowSource: {}, lp: lp(score), lpReason: null, warmingObservedMs: {}, retained: {}, windows: null, priceUsd: 183.62, liquidityUsd: 7_900_000, poolCreatedAt: null, isNew: false,
    enrichment: { source: 'meteora', poolType: 'DLMM', binStep: 10, tickSpacing: null, feeRatePct: 0.1, variableFee: 'dynamic', summary: 'DLMM · Bin 10 · 0.10%' }, links: [],
  }) as unknown as PoolView;
const venue = { family: 'meteora', name: 'Meteora', ready: true, status: 'ranked', rankedAt: NOW, universe: 110, usdc: { address: 'P-USDC', family: 'meteora', dexName: 'Meteora', pair: 'NV / USDC', info: null, lp: lp(91) }, sol: { address: 'P-SOL', family: 'meteora', dexName: 'Meteora', pair: 'NV / SOL', info: null, lp: lp(74) } } as unknown as LpVenueView;

/** A live asset as the list serves it under the Jupiter provider (no per-asset source fields). */
const asset = (over: Partial<AssetListItem> = {}): AssetListItem =>
  ({
    mint: 'NVmint', symbol: 'NVDAx', name: 'NVIDIA xStock', issuer: 'Backed', issuerId: 'backed', assetType: 'stock', underlyingSymbol: 'NVDA', underlyingName: 'NVIDIA', status: 'verified', logoUrl: null,
    headlineAt: NOW, headlineStatus: 'live', headlineFreshUntil: NOW + 86_400_000_000, headlineWindow: null, headlineSourceAt: NOW - 20_000, headlineChangeWindow: null, priceUsd: 183.62, priceChange: 2.11, volume: 2_460_000, volumeIssue: null, changeIssue: null, poolCount: 2,
    dexes: [{ dexId: 'meteora', dexName: 'Meteora', poolCount: 2 }], split: null, sparkline: [[NOW - 100_000, 180], [NOW - 10_000, 183.62]], sparklineWindow: null,
    transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: NOW },
    bestLpSol: null, bestLpUsdc: null, volTvl: 0.1, solPoolVolume: null, usdcPoolVolume: null, solVolTvl: null, usdcVolTvl: null,
    meteora: null, venues: [{ family: 'meteora', name: 'Meteora', usdc: cardPool('P-USDC', 'USDC', 91), sol: cardPool('P-SOL', 'SOL', 74), otherCount: 3, volume: 1_148_000 }], lpVenues: [venue], links: [], isNew: false, hasNewPool: false,
    underlying: { symbol: 'NVDA', name: 'NVIDIA', type: 'equity', market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'closed', sessionLabel: 'NASDAQ · CLOSED', sessionDate: null, reference: null, divergence: null, unavailable: 'no_data', provenance: null },
    ranges: null,
    ...over,
  }) as unknown as AssetListItem;

const COVERAGE = { pools: 4, share: 0.973, asOf: NOW - 95_000 };
/** Jupiter's token-wide window as the API names it: fetched now, from an update 20 seconds earlier. */
const JUP_VOL = { id: 'jupiter', label: 'Jupiter', kind: 'token', at: NOW, sourceAt: NOW - 20_000 } as const;
/** The covered pools' sum: the oldest pool figure is its "as of". */
const POOL_VOL = { id: 'coingecko', label: 'CoinGecko', kind: 'pools', at: COVERAGE.asOf, sourceAt: null } as const;
const isPoolTf = (tf: Timeframe) => tf === '15m' || tf === '30m';
/** The same asset priced by CoinGecko, as the list serves it at a token-wide window: Jupiter's token volume. */
const priced = (over: Partial<AssetListItem> = {}) => asset({ headlineSource: { id: 'coingecko', label: 'CoinGecko', fallback: null }, headlineSourceAt: null, volumeSource: JUP_VOL, volumeCoverage: null, ...over });
/** …and at 15M / 30M: the sum over its CoinGecko-covered pools, with its coverage. */
const pooled = (over: Partial<AssetListItem> = {}) => priced({ volumeSource: POOL_VOL, volumeCoverage: COVERAGE, ...over });
const cg = (tf: Timeframe, over: Partial<AssetListItem> = {}) => (isPoolTf(tf) ? pooled(over) : priced(over));
/** …and priced by Jupiter instead, for a reason: Jupiter's figures, and no volume at 15M / 30M. */
const fallen = (reason: TokenFallbackReasonView | null, over: Partial<AssetListItem> = {}) => asset({ headlineSource: { id: 'jupiter', label: 'Jupiter', fallback: reason }, volumeSource: JUP_VOL, volumeCoverage: null, ...over });
const fallenAt = (tf: Timeframe, reason: TokenFallbackReasonView | null, over: Partial<AssetListItem> = {}) => (isPoolTf(tf) ? fallen(reason, { volumeSource: null, volume: null, volumeIssue: 'no_window', ...over }) : fallen(reason, over));

const inProvider = (tm: TokenMarketView, el: ReactNode, activity = false) =>
  renderToStaticMarkup(createElement(DexesProvider, { value: ['meteora'] }, createElement(TokenMarketProvider, { value: tm }, createElement(MarketActivityProvider, { value: activity }, el))));
const card = (tm: TokenMarketView, a: AssetListItem, timeframe: Timeframe = '1h') => inProvider(tm, createElement(AssetCard, { a, timeframe, lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] }));

const REASONS = Object.keys(FALLBACK_REASON_TEXT) as TokenFallbackReasonView[];
const POOL_ISSUES = Object.keys(POOL_ISSUE_TEXT) as PoolVolumeIssueView[];
const TOKEN_TFS = TIMEFRAMES.filter((tf) => !isPoolTf(tf));
const POOL_TFS = TIMEFRAMES.filter(isPoolTf);

// ---------------------------------------------------------------------------------------------------------------------

describe('the config: the second source reaches the page', () => {
  it('this build knows CoinGecko has Jupiter beside it, and that Jupiter and GMGN have no second source', () => {
    expect(CG).toEqual({ provider: 'coingecko', label: 'CoinGecko', timeframes: TIMEFRAMES, changeTimeframes: TIMEFRAMES, fallback: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'] } });
    expect(JUP.fallback).toBeUndefined();
    expect(GMGN.fallback).toBeUndefined();
    expect('fallback' in JUP).toBe(false);
    expect([hasSecondSource(CG), hasSecondSource(JUP), hasSecondSource(GMGN)]).toEqual([true, false, false]);
  });

  it('/api/config is read with its fallback; a server that names none leaves a single-source provider without one', () => {
    const cgView = readTokenMarket({ dexes: ['meteora'], tokenMarket: { provider: 'coingecko', label: 'CoinGecko', timeframes: [...TIMEFRAMES], changeTimeframes: [...TIMEFRAMES], fallback: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'] } } });
    expect(cgView).toEqual(CG);
    const jup = readTokenMarket({ dexes: ['meteora'], tokenMarket: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], changeTimeframes: [...TIMEFRAMES] } });
    expect(jup).toEqual(JUP);
    expect('fallback' in jup).toBe(false);
    // A fallback this build does not know, or one naming the provider itself, is not taken from the response.
    const odd = readTokenMarket({ dexes: [], tokenMarket: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m'], fallback: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m'] } } });
    expect(odd.fallback).toBeUndefined();
  });
});

describe('the per-asset source views: one for the price, one for the volume at a timeframe', () => {
  it('Jupiter / GMGN: one source for every figure, whatever the asset carries', () => {
    for (const a of [undefined, asset(), priced(), pooled(), fallen('no_price')]) {
      const j = tokenSource(JUP, a);
      expect(j).toMatchObject({ ...JUP, served: 'single', reason: null, sources: ['Jupiter'], sampledChanges: ['15m', '30m'] });
      expect(tokenSource(GMGN, a)).toMatchObject({ served: 'single', label: 'GMGN', sampledChanges: [] });
      expect(volumeSource(JUP, '1h', a)).toMatchObject({ kind: 'token', label: 'Jupiter', coverage: null, carried: false, priceLabel: null });
      expect(volumeSource(JUP, '15m', a)).toMatchObject({ kind: 'none', label: 'Jupiter' });
      expect(volumeSource(GMGN, '15m', a)).toMatchObject({ kind: 'token', label: 'GMGN' });
      expect(volumeLabel(volumeSource(JUP, '1h', a))).toBe('token volume');
      expect(volumeShortLabel(volumeSource(JUP, '15m', a))).toBe('token volume');
      expect(fallbackTag(j)).toBeNull();
    }
    // The figure's times are the headline's own.
    expect(volumeSource(JUP, '1h', asset())).toMatchObject({ at: NOW, sourceAt: NOW - 20_000 });
  });

  it('CoinGecko-priced: every change but 24H sampled; Jupiter’s token volume at its four windows; covered pools at 15M / 30M', () => {
    const s = tokenSource(CG, priced());
    expect(s).toMatchObject({ provider: 'coingecko', label: 'CoinGecko', served: 'primary', reason: null, sources: ['CoinGecko', 'Jupiter'] });
    for (const tf of TIMEFRAMES) expect(isSampled(s, tf), tf).toBe(tf !== '24h');
    for (const tf of TOKEN_TFS) {
      const v = volumeSource(CG, tf, cg(tf));
      expect(v, tf).toEqual({ kind: 'token', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], coverage: null, at: NOW, sourceAt: NOW - 20_000, carried: false, priceLabel: 'CoinGecko' });
      expect(volumeShortLabel(v)).toBe('token volume');
    }
    for (const tf of POOL_TFS) {
      const v = volumeSource(CG, tf, cg(tf));
      expect(v, tf).toEqual({ kind: 'pools', label: 'CoinGecko', timeframes: ['5m', '1h', '6h', '24h'], coverage: COVERAGE, at: COVERAGE.asOf, sourceAt: null, carried: false, priceLabel: null });
      expect(volumeLabel(v)).toBe('covered-pool volume');
      expect(volumeShortLabel(v)).toBe('covered vol');
    }
    expect(volumeSource(CG, '1h', priced({ volumeSource: { ...JUP_VOL, carried: true } })).carried).toBe(true);
    expect(fallbackTag(s)).toBeNull();
  });

  it('Jupiter-priced under CoinGecko: Jupiter’s windows, 15M / 30M sampled, token volume, the reason kept, no 15M / 30M volume', () => {
    const s = tokenSource(CG, fallen('thin_liquidity'));
    expect(s).toMatchObject({ provider: 'jupiter', label: 'Jupiter', served: 'fallback', reason: 'thin_liquidity', primaryLabel: 'CoinGecko', timeframes: ['5m', '1h', '6h', '24h'] });
    for (const tf of TIMEFRAMES) {
      expect(isSampled(s, tf), tf).toBe(isPoolTf(tf));
      const v = volumeSource(CG, tf, fallenAt(tf, 'thin_liquidity'));
      expect(v.kind, tf).toBe(isPoolTf(tf) ? 'none' : 'token');
      expect(v, tf).toMatchObject({ label: 'Jupiter', priceLabel: null, coverage: null });
      expect(volumeLabel(v)).toBe('token volume');
    }
  });

  it('no snapshot yet under CoinGecko: the price source is not known; the volume’s source at each timeframe is', () => {
    const s = tokenSource(CG, asset());
    expect(s).toMatchObject({ served: 'pending', sources: ['CoinGecko', 'Jupiter'] });
    expect(volumeSource(CG, '1h', asset())).toMatchObject({ kind: 'token', label: 'Jupiter', at: null, sourceAt: null, priceLabel: null });
    expect(volumeSource(CG, '15m', asset())).toMatchObject({ kind: 'pools', label: 'CoinGecko', coverage: null, at: null });
    // Without an asset (aggregates, sort labels): the same.
    expect(volumeSource(CG, '6h')).toMatchObject({ kind: 'token', label: 'Jupiter' });
    expect(volumeSource(CG, '30m')).toMatchObject({ kind: 'pools', label: 'CoinGecko' });
    expect(tokenVolumeTip('1h', volumeSource(CG, '1h', asset()), { headlineAt: null }, false)).toBe("1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window).");
  });
});

describe('Jupiter provider: the card and its texts are exactly what they were', () => {
  it('per-asset source fields change nothing, and nothing names CoinGecko, a fallback or covered pools', () => {
    for (const tf of TIMEFRAMES) {
      const plain = card(JUP, asset(), tf);
      expect(card(JUP, asset({ headlineSource: { id: 'coingecko', label: 'CoinGecko', fallback: null }, volumeSource: POOL_VOL, volumeCoverage: COVERAGE }), tf), tf).toBe(plain);
      expect(card(JUP, fallen('no_price'), tf), tf).toBe(plain);
      expect(plain).not.toMatch(/gecko|covered|src-tag|via Jupiter|instead of/i);
      // Outside any provider (the default) the card is the Jupiter card.
      expect(renderToStaticMarkup(createElement(DexesProvider, { value: ['meteora'] }, createElement(AssetCard, { a: asset(), timeframe: tf, lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] })))).toBe(plain);
    }
  });

  it('the pinned wording: price, token volume, its explanation, the 15M reason and the sampled change', () => {
    const html = card(JUP, asset());
    expect(html).toContain('<dt title="Token price (Jupiter). Fetched by Solume at 12:00:00 UTC; Jupiter last updated it at 11:59:40 UTC">Price</dt>');
    expect(visible(html)).toContain('1H token volume');
    expect(html).toContain(attr(`${tokenVolumeTip('1h', JUP, asset())} ${tokenVolumeText(['meteora'], 'Jupiter')}`));
    expect(tokenVolumeTip('1h', JUP, { headlineAt: null, headlineSourceAt: null }, false)).toBe("1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window).");
    expect(tokenVolumeTip('1h', JUP, asset(), false)).toBe(
      "1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window). Jupiter last updated this token at 11:59:40 UTC, so its rolling 1H window ends there — Solume fetched it 20s later, at 12:00:00 UTC.",
    );
    expect(tokenVolumeUnavailable('15m', JUP)).toBe(
      "Not available at 15M: Jupiter, Solume's token-market source, reports token volume for 5M, 1H, 6H and 24H only. Solume does not estimate a 15M figure from overlapping Jupiter windows or from Meteora pool volume, because neither measures the token's 15M volume accurately. Each pool's own 15M volume is shown in the pool rows.",
    );
    expect(sampledChangePending('15m', JUP)).toBe(
      "15M price change not available yet: Solume computes it from its own samples of Jupiter's price and needs one from 15 minutes ago, within 90 seconds. It appears once that much price history has been observed, and is never interpolated across a gap.",
    );
    expect(sampledChangeText('30m', JUP, { start: NOW - 1_800_000, end: NOW })).toBe(
      "30M price change: Jupiter's price at 12:00:00 UTC against its price at 11:30:00 UTC, 30m 0s earlier. Jupiter reports no 30M window, so Solume computes this change from its own samples of Jupiter's price, taken about once a minute. It compares two observed prices and is never interpolated.",
    );
    expect(volumeIssueText('source_stale', '5m', volumeSource(JUP, '5m'))).toBe('5M token volume withheld: Jupiter last updated this token longer ago than 5M, so its 5M figure no longer describes the last 5M.');
    expect(volumeIssueText('source_inconsistent', '5m', volumeSource(JUP, '5m'))).toContain("Jupiter's rolling windows currently contradict each other");
    expect(sourceVolumeText(['meteora'], volumeSource(JUP, '1h'))).toBe(tokenVolumeText(['meteora'], 'Jupiter'));
    expect(card(JUP, asset({ volume: null, volumeIssue: 'source_stale' }), '5m')).toContain(attr('5M token volume withheld: Jupiter last updated this token longer ago than 5M'));
  });

  it('aggregates and sort labels keep their names; no note, no attribution, no source line', () => {
    expect(aggregateVolumeLabel('5m', JUP)).toBe('5M token volume');
    expect(sortLabel('volume', '5m', JUP)).toBe('5M token volume');
    expect(sortLabel('volume', '5m')).toBe('5M token volume');
    for (const tf of TIMEFRAMES) {
      expect(aggregateVolumeNote(tf, JUP)).toBe('');
      expect(sortVolumeNote(tf, JUP)).toBe('');
    }
    expect(sourceLineText(JUP)).toBe('');
    for (const tm of [JUP, GMGN]) {
      expect(sortOptions('1h', ['meteora'], ['USDC'], tm).find((o) => o.key === 'volume')).toEqual({ key: 'volume', label: '1H token volume', group: 'Asset', naturalDirection: 'desc' });
      expect(inProvider(tm, createElement(TokenSourceLine))).toBe('');
    }
    const tile = inProvider(JUP, createElement(SummaryCards, { stats: { total: 3, totalVolume: 1_234_567, volumeCount: 3, liveCount: 3 }, timeframe: '1h', narrowed: null, includeAll: false, minFees: 0, markets: null, now: 0 }));
    expect(tile).toContain('<span class="summary-label">1H token volume</span>');
    expect(tile).toContain('<span class="summary-sub">Jupiter · 3 assets</span>');
    expect(tile).toContain('Sum of the current Jupiter token-level volume for the selected timeframe over 3 assets with a current figure.');
    expect(tile).not.toMatch(/gecko|covered/i);
  });
});

describe('a CoinGecko-priced asset', () => {
  it('5M / 1H / 6H / 24H: CoinGecko’s price, Jupiter’s token volume — named as such, with both of its times', () => {
    for (const tf of TOKEN_TFS) {
      const html = card(CG, priced(), tf);
      const l = TIMEFRAME_LABEL_SHORT[tf];
      expect(html, tf).toContain(`${l} token volume<span class="tip  tip-figure">`);
      expect(html, tf).toContain(`<dt title="${attr('Token price (CoinGecko’s on-chain price for the token, in the token’s displayed units). Fetched by Solume at 12:00:00 UTC')}">Price</dt>`);
      expect(html, tf).toContain(`aria-label="How the ${l} token volume is measured"`);
      expect(html, tf).not.toMatch(/src-tag|via Jupiter/);
      expect(all(html), tf).not.toMatch(/covered/i);
      expect(html, tf).toContain('$2.46m');
    }
    const vol = volumeSource(CG, '1h', priced());
    const tip = tokenVolumeTip('1h', vol, priced(), false);
    expect(tip).toBe(
      "1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window). Jupiter last updated this token at 11:59:40 UTC, so its rolling 1H window ends there — Solume fetched it 20s later, at 12:00:00 UTC. This asset's price comes from CoinGecko; its token volume from Jupiter, across every venue Jupiter indexes. Each figure has one source.",
    );
    const html = card(CG, priced());
    expect(html).toContain(`<dt class="has-tip" title="${attr(`${tip} ${tokenVolumeText(['meteora'], 'Jupiter')}`)}"`);
    expect(html).toContain(attr(`${tokenVolumeTip('1h', vol, priced())} ${tokenVolumeText(['meteora'], 'Jupiter')}`));
    expect(sourceVolumeText(['meteora'], vol)).toBe(tokenVolumeText(['meteora'], 'Jupiter'));
  });

  it('a figure Jupiter did not refresh says so; after a restart the times are simply absent', () => {
    const carried = priced({ volumeSource: { ...JUP_VOL, at: NOW - 120_000, sourceAt: NOW - 150_000, carried: true } });
    const tip = tokenVolumeTip('1h', volumeSource(CG, '1h', carried), carried, false);
    expect(tip).toContain('Jupiter last updated this token at 11:57:30 UTC, so its rolling 1H window ends there — Solume fetched it 30s later, at 11:58:00 UTC.');
    expect(tip).toContain("Jupiter did not answer Solume's latest refresh, so this is its previous figure; it is shown for a few minutes at most.");
    expect(card(CG, carried)).toContain(attr("Jupiter did not answer Solume's latest refresh"));
    const restored = priced({ volumeSource: { ...JUP_VOL, at: null, sourceAt: null } });
    expect(tokenVolumeTip('1h', volumeSource(CG, '1h', restored), restored, false)).toBe(
      "1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window). This asset's price comes from CoinGecko; its token volume from Jupiter, across every venue Jupiter indexes. Each figure has one source.",
    );
  });

  it('15M / 30M: covered-pool volume — never called token volume — with the pools, their coverage, what is left out and the oldest figure', () => {
    for (const tf of POOL_TFS) {
      const html = card(CG, pooled(), tf);
      const l = TIMEFRAME_LABEL_SHORT[tf];
      // The figure label holds one short line: "covered vol", with the full name opening its tooltip and naming its help.
      expect(html, tf).toContain(`${l} covered vol<span class="tip  tip-figure">`);
      expect(html, tf).toContain(`<dt class="has-tip" title="${attr(`${l} covered-pool volume: the sum of the ${l} volume of the 4 CoinGecko-covered pools Solume tracks for this token`)}`);
      expect(html, tf).toContain(`aria-label="How the ${l} covered-pool volume is measured"`);
      expect(visible(html), tf).not.toMatch(/token volume/i);
      expect(all(html), tf).not.toMatch(/token volume/i);
      expect(html, tf).not.toMatch(/src-tag|via Jupiter/);
      expect(html, tf).toContain('$2.46m');
    }
    const vol = volumeSource(CG, '15m', pooled());
    const tip = tokenVolumeTip('15m', vol, pooled(), false);
    expect(tip).toBe(
      "15M covered-pool volume: the sum of the 15M volume of the 4 CoinGecko-covered pools Solume tracks for this token — not the token's volume across every venue. Their 24H volume is 97% of CoinGecko’s own token-level 24H volume for this token. Pools CoinGecko does not index are not counted. The oldest pool figure in the sum was fetched at 11:58:25 UTC; Solume built this snapshot 1m 35s later, at 12:00:00 UTC.",
    );
    expect(card(CG, pooled(), '15m')).toContain(attr(tip));
    // With the pool rows beneath: they are the DEX's own figures, said without calling the sum a token figure.
    expect(tokenVolumeTip('15m', vol, pooled())).toContain("The pool rows below show the DEX's own figure for each pool over its own interval — at 15M the last 3 complete 5-minute intervals, which ended before the fetch — so a pool row and this sum come from different sources and windows and need not agree.");
    expect(sourceVolumeText(['meteora'], vol)).toBe(
      'COVERED-POOL VOLUME is the volume CoinGecko reports for the token’s pools that Solume tracks through it, added up; it is not the token’s volume across every venue. POOL VOLUME is activity observed in specific Solume-tracked Meteora pools, as the DEX itself reports it. The two are not expected to match: sources, coverage and measurement differ.',
    );
    // A Meteora-only deployment names no other DEX on the card.
    expect(card(CG, pooled(), '15m')).not.toMatch(/raydium|orca/i);
  });

  it('coverage wording: rounded down, above 100 explained, one pool, no token-level figure, not reported yet', () => {
    const tip = (volumeCoverage: AssetListItem['volumeCoverage']) => {
      const a = pooled({ volumeCoverage, volumeSource: { ...POOL_VOL, at: volumeCoverage?.asOf ?? null } });
      return tokenVolumeTip('30m', volumeSource(CG, '30m', a), { headlineAt: null }, false);
    };
    expect(tip({ pools: 12, share: 0.9999, asOf: NOW })).toContain('of the 12 CoinGecko-covered pools Solume tracks for this token');
    expect(tip({ pools: 12, share: 0.9999, asOf: NOW })).toContain('Their 24H volume is 99% of CoinGecko’s own token-level 24H volume for this token.');
    expect(tip({ pools: 3, share: 1.057, asOf: NOW })).toContain('Their 24H volume is 106% of CoinGecko’s own token-level 24H volume for this token (the two are read at different moments, so it can pass 100%).');
    expect(tip({ pools: 1, share: 0.93, asOf: NOW })).toBe(
      "30M covered-pool volume: the 30M volume of the one CoinGecko-covered pool Solume tracks for this token — not the token's volume across every venue. Its 24H volume is 93% of CoinGecko’s own token-level 24H volume for this token. Pools CoinGecko does not index are not counted. That pool's figure was fetched at 12:00:00 UTC.",
    );
    expect(tip({ pools: 5, share: null, asOf: NOW })).toContain('CoinGecko reports no token-level 24H volume for this token, so the share these pools hold is not known.');
    // After a restart the coverage is not known until the next refresh: said, never guessed.
    expect(tip(null)).toContain('the CoinGecko-covered pools Solume tracks for this token');
    expect(tip(null)).toContain('How many pools that is, and the share of the token’s volume they hold, are reported after the next refresh.');
    for (const c of [COVERAGE, { pools: 1, share: null, asOf: NOW }, null]) expect(tip(c)).toContain('Pools CoinGecko does not index are not counted.');
  });

  it('a withheld figure says why, in its own source’s terms, and nothing is put in its place', () => {
    // Covered-pool volume: every reason the pools' sum cannot stand.
    const pools = volumeSource(CG, '15m', pooled());
    expect(POOL_ISSUES).toEqual(['no_pools', 'pools_pending', 'pools_stale', 'low_coverage']);
    for (const issue of POOL_ISSUES) {
      const text = volumeIssueText(issue, '15m', pools);
      expect(text, issue).toBe(`15M covered-pool volume withheld: ${POOL_ISSUE_TEXT[issue]} Solume does not put another figure in its place.`);
      expect(card(CG, pooled({ volume: null, volumeIssue: issue }), '15m'), issue).toContain(`title="${attr(text)}"`);
    }
    expect(POOL_ISSUE_TEXT.low_coverage).toBe('the pools Solume tracks through CoinGecko hold too small a share of CoinGecko’s own 24H volume for this token, so their sum would understate it.');
    const stalePools = volumeIssueText('source_stale', '15m', pools);
    expect(stalePools).toBe('15M covered-pool volume withheld: too much of the sum rests on CoinGecko pool figures fetched longer ago than 15M, so it would not describe the last 15M. It returns once those pools have been read again.');
    const poolsHtml = card(CG, pooled({ volume: null, volumeIssue: 'source_stale' }), '15m');
    expect(poolsHtml).toContain(`title="${attr(stalePools)}"`);
    expect(all(poolsHtml)).not.toMatch(/Jupiter last updated/);

    // Token volume: Jupiter's own reasons, and the case where Jupiter gave no figure at all.
    const token = volumeSource(CG, '5m', priced());
    expect(volumeIssueText('source_stale', '5m', token)).toBe('5M token volume withheld: Jupiter last updated this token longer ago than 5M, so its 5M figure no longer describes the last 5M.');
    expect(card(CG, priced({ volume: null, volumeIssue: 'source_stale' }), '5m')).toContain(attr('5M token volume withheld: Jupiter last updated this token longer ago than 5M'));
    expect(volumeIssueText('source_inconsistent', '5m', token)).toContain("Jupiter's rolling windows currently contradict each other");
    const none = volumeIssueText('source_unavailable', '1h', volumeSource(CG, '1h', priced()));
    expect(none).toBe('1H token volume not available: Jupiter gave Solume no figure for this token at its last refreshes. Solume does not put the sum of CoinGecko’s pool figures in its place, because that is not token-wide volume.');
    expect(card(CG, priced({ volume: null, volumeIssue: 'source_unavailable', volumeSource: { ...JUP_VOL, at: null, sourceAt: null } }))).toContain(`title="${attr(none)}"`);

    // A stale snapshot names the price's source.
    const s = tokenSource(CG, priced());
    expect(staleTokenText(s, NOW - 180_000, NOW)).toContain('the last successful CoinGecko refresh was at 11:57:00 UTC (3 min ago)');
    expect(card(CG, priced({ headlineStatus: 'stale' }))).toContain(attr('Stale: the last successful CoinGecko refresh was at'));
  });

  it('sampled per timeframe: 5M–6H are Solume’s own (two sample times, or pending), 24H is CoinGecko’s', () => {
    const w = { start: NOW - 3_600_000, end: NOW };
    const s = tokenSource(CG, priced());
    const text = sampledChangeText('1h', s, w);
    expect(text).toBe(
      "1H price change: the token price Solume held at 12:00:00 UTC against the one it held at 11:00:00 UTC, 1h 0m earlier. CoinGecko's own token-level price change covers 24H only, so Solume computes this change from its own samples of the token price, taken about once a minute. It compares two observed prices and is never interpolated. Each sample is the price from the source serving the asset when it was taken (CoinGecko or Jupiter; CoinGecko now).",
    );
    for (const tf of ['5m', '15m', '30m', '1h', '6h'] as const) {
      const win = { start: NOW - 1000, end: NOW };
      expect(card(CG, cg(tf, { headlineChangeWindow: win }), tf), tf).toContain(attr(sampledChangeText(tf, s, win)));
      // Not enough history yet: a dash with the reason, never an estimate.
      const pending = card(CG, cg(tf, { priceChange: null, headlineChangeWindow: null }), tf);
      expect(pending, tf).toContain(`<dd class="num na" title="${attr(sampledChangePending(tf, s))}">—</dd>`);
    }
    expect(sampledChangePending('5m', s)).toBe(
      "5M price change not available yet: CoinGecko's own token-level price change covers 24H only, so Solume computes it from its own samples of the token price (from CoinGecko now) and needs one from 5 minutes ago, within 90 seconds. It appears once that much price history has been observed, and is never interpolated across a gap.",
    );
    expect(sampledChangePending('1h', s)).toContain('needs one from 1 hour ago, within 90 seconds');
    expect(sampledChangePending('6h', s)).toContain('needs one from 6 hours ago, within 90 seconds');
    // 24H: CoinGecko's own figure, never described as sampled.
    const day = card(CG, priced(), '24h');
    expect(day).toContain(attr("Price change over the last 24H (CoinGecko's rolling window)"));
    expect(day).not.toMatch(/computes this change|not available yet/);
    expect(day).toContain('+2.11%');
  });

  it('price samples are not attributed to one source: the trend and the on-chain range say either', () => {
    const html = card(CG, priced());
    expect(all(html)).toContain('Price over the last 1H (price samples, each from the source serving the asset when it was taken: CoinGecko or Jupiter)');
    expect(all(html)).toContain('(each at the time its price was fetched; nothing is drawn where there is no sample)');
    expect(all(html)).toContain('the highest and lowest CoinGecko / Jupiter token prices Solume sampled');
    // One source: named, as before.
    expect(all(renderToStaticMarkup(createElement(TrendBox, { points: [[NOW - 1000, 1], [NOW, 2]], timeframeLabel: '1H' })))).toContain("Price over the last 1H (Jupiter price samples); colour follows the samples drawn\n2 samples, 11:59:59–12:00:00 UTC (each at the time Jupiter's price was fetched; nothing is drawn where there is no sample)");
  });
});

describe('a Jupiter-priced asset under CoinGecko (the fallback)', () => {
  it('the tag: “via Jupiter” beside the price, opening its reason; one sentence for every reason and for “not known yet”', () => {
    for (const reason of [...REASONS, null]) {
      const a = fallen(reason);
      const tag = fallbackTag(tokenSource(CG, a))!;
      expect(tag.label).toBe('via Jupiter');
      const why = reason ? `Priced by Jupiter instead of CoinGecko: ${FALLBACK_REASON_TEXT[reason]}` : 'Priced by Jupiter instead of CoinGecko; the reason is reported after the next refresh.';
      expect(tag.text, String(reason)).toBe(`${why} This asset’s price and price change come from Jupiter, exactly as Jupiter reports them; a figure is never a blend of the two sources.`);
      const html = card(CG, a);
      // A real button (keyboard and touch), with the reason as its description.
      expect(html, String(reason)).toMatch(
        new RegExp(`>Price</dt><dd class="num">\\$183\\.62</dd><dd class="src-via"><span class="tip  src-tag"><button type="button" class="tip-btn tip-badge" aria-describedby="[^"]+" aria-expanded="false">via Jupiter</button><span role="tooltip" id="[^"]+" class="tip-panel">`),
      );
      expect(html, String(reason)).toContain(`class="tip-panel">${attr(tag.text)}</span>`);
      expect(html.match(/via Jupiter/g), String(reason)).toHaveLength(1);
      expect(html).toContain(attr('Token price (Jupiter: CoinGecko’s price could not be used for this asset)'));
    }
    // Every reason has its own sentence, ending as a sentence; the pools' state is no longer a reason to change the price source.
    expect(REASONS).toEqual(['coingecko_unavailable', 'budget', 'no_price', 'stale_price', 'multiplier_unknown', 'thin_liquidity', 'price_disagrees', 'price_unconfirmed']);
    expect(FALLBACK_REASON_TEXT.stale_price).toBe('CoinGecko’s on-chain price for this token comes from a trade made too long ago to stand as its price now.');
    expect(new Set(Object.values(FALLBACK_REASON_TEXT)).size).toBe(REASONS.length);
    for (const t of [...Object.values(FALLBACK_REASON_TEXT), ...Object.values(POOL_ISSUE_TEXT)]) expect(t).toMatch(/\.$/);
    expect(FALLBACK_REASON_TEXT.no_price).toBe('CoinGecko reports no on-chain price for this token.');
    expect(FALLBACK_REASON_TEXT.price_unconfirmed).toBe(
      'this token’s on-chain multiplier is not 1, so CoinGecko’s price has to be converted into the token’s displayed units, and no second recent price (CoinGecko’s own aggregated price, or Jupiter’s) was there to confirm the result.',
    );
    expect(FALLBACK_REASON_TEXT.price_disagrees).toBe('CoinGecko’s on-chain price for this token disagrees with a second reference (CoinGecko’s own aggregated price, or Jupiter’s current price).');
  });

  it('its figures read as Jupiter’s: token volume, Jupiter’s explanation, no covered-pool wording', () => {
    const a = fallen('thin_liquidity');
    const html = card(CG, a);
    expect(visible(html)).toContain('1H token volume');
    expect(all(html)).not.toMatch(/covered-pool/i);
    // The same explanation as under the Jupiter provider: no second source to mention.
    expect(html).toContain(attr(`${tokenVolumeTip('1h', JUP, a)} ${tokenVolumeText(['meteora'], 'Jupiter')}`));
    expect(tokenVolumeTip('1h', volumeSource(CG, '1h', a), a)).toBe(tokenVolumeTip('1h', JUP, a));
    expect(html).toContain(attr("Price change over the last 1H (Jupiter's rolling window)"));
    expect(card(CG, fallen('budget', { volume: null, volumeIssue: 'source_stale' }), '5m')).toContain(attr('5M token volume withheld: Jupiter last updated this token longer ago than 5M'));
    expect(card(CG, fallen('budget', { headlineStatus: 'stale' }))).toContain(attr('Stale: the last successful Jupiter refresh was at'));
  });

  it('15M / 30M: no volume (no_window, with the reason about this asset); the change is sampled', () => {
    for (const tf of POOL_TFS) {
      const l = TIMEFRAME_LABEL_SHORT[tf];
      const a = fallenAt(tf, 'thin_liquidity');
      const s = tokenSource(CG, a);
      const why = `Not available at ${l}: this asset is served by Jupiter, and Jupiter reports token volume for 5M, 1H, 6H and 24H only, so no ${l} token volume is shown for it. Solume does not estimate one from overlapping Jupiter windows or from pool volume. Each pool's own ${l} volume is shown in the pool rows.`;
      expect(noWindowText(tf, s)).toBe(why);
      expect(tokenVolumeUnavailable(tf, s)).toBe(why);
      expect(volumeIssueText('no_window', tf, volumeSource(CG, tf, a))).toBe(why);
      const win = { start: NOW - 900_000, end: NOW };
      const html = card(CG, fallenAt(tf, 'thin_liquidity', { headlineChangeWindow: win }), tf);
      expect(html).toContain(`<dd class="num strong na" title="${attr(why)}">—</dd>`);
      expect(html).toContain(`aria-label="Why there is no ${l} token volume"`);
      expect(visible(html)).toContain(`${l} token volume`);
      expect(all(html)).not.toMatch(/covered vol/);
      // The change: two of Solume's samples, because Jupiter has no such window — the earlier one may predate the fallback.
      const change = sampledChangeText(tf, s, win);
      expect(change).toContain(`Jupiter reports no ${l} window, so Solume computes this change from its own samples of the token price`);
      expect(change).toContain('(CoinGecko or Jupiter; Jupiter now)');
      expect(html).toContain(attr(change));
      expect(html).toContain('+2.11%');
    }
    // At Jupiter's own windows nothing is sampled and the volume is shown.
    const hour = card(CG, fallen('thin_liquidity'));
    expect(hour).toContain('$2.46m');
    expect(hour).not.toMatch(/computes this change/);
  });
});

describe('aggregates and sort labels under CoinGecko: one measure per timeframe, named', () => {
  const note = (l: string) => `Jupiter reports no ${l} token volume, so at ${l} each card shows the volume of the token’s CoinGecko-covered pools that Solume tracks, added up — not the token’s volume across every venue; pools CoinGecko does not index are not counted. Assets priced by Jupiter have no ${l} figure.`;

  it('the summary tile: Jupiter’s token volume at its windows; covered-pool volume, named and explained, at 15M / 30M', () => {
    const tile = (timeframe: Timeframe, stats = { total: 5, totalVolume: 1_234_567, volumeCount: 3, liveCount: 4 }) => inProvider(CG, createElement(SummaryCards, { stats, timeframe, narrowed: null, includeAll: false, minFees: 0, markets: null, now: 0 }));
    for (const tf of TOKEN_TFS) {
      const l = TIMEFRAME_LABEL_SHORT[tf];
      const html = tile(tf);
      expect(aggregateVolumeLabel(tf, CG)).toBe(`${l} token volume`);
      expect(aggregateVolumeNote(tf, CG)).toBe('');
      expect(html, tf).toContain(`<span class="summary-label">${l} token volume</span>`);
      expect(html, tf).toContain('<span class="summary-value">$1.23m</span><span class="summary-sub">Jupiter · 3 assets</span>');
      expect(all(html), tf).toContain('Sum of the current Jupiter token-level volume for the selected timeframe over 3 assets with a current figure. 1 live asset has no figure for this window (withheld or unavailable): left out, not counted as $0. 1 asset has no current token snapshot and is not included.');
      expect(all(html), tf).toContain(tokenVolumeText(['meteora'], 'Jupiter'));
      expect(all(html), tf).not.toMatch(/covered/i);
    }
    for (const tf of POOL_TFS) {
      const l = TIMEFRAME_LABEL_SHORT[tf];
      const html = tile(tf);
      expect(aggregateVolumeLabel(tf, CG)).toBe(`${l} covered-pool volume`);
      expect(aggregateVolumeNote(tf, CG)).toBe(note(l));
      expect(html, tf).toContain(`<span class="summary-label">${l} covered-pool volume</span>`);
      expect(html, tf).toContain('<span class="summary-value">$1.23m</span><span class="summary-sub">CoinGecko · 3 assets</span>');
      expect(html, tf).toContain(`title="${attr(`Sum of the covered-pool volume shown on each card for the selected timeframe, over 3 assets with a current figure. ${note(l)} 1 live asset has no figure for this window (withheld or unavailable): left out, not counted as $0. 1 asset has no current token snapshot and is not included.`)}"`);
      expect(visible(html), tf).not.toMatch(/token volume/i);
      expect(all(html), tf).not.toMatch(/token-level volume|TOKEN VOLUME is/);
    }
  });

  it('the sort: “token volume” as ever at Jupiter’s windows; “covered-pool volume” with its note at 15M / 30M; available at every timeframe', () => {
    for (const tf of TIMEFRAMES) {
      const l = TIMEFRAME_LABEL_SHORT[tf];
      const o = sortOptions(tf, ['meteora'], ['SOL', 'USDC'], CG).find((x) => x.key === 'volume')!;
      expect(o.unavailable).toBeUndefined();
      if (isPoolTf(tf)) {
        expect(o.label).toBe(`${l} covered-pool volume`);
        expect(o.note).toBe(sortVolumeNote(tf, CG));
        expect(o.note).toBe(`Orders assets by the ${l} covered-pool volume shown on each card. ${note(l)}`);
      } else {
        expect(o).toEqual({ key: 'volume', label: `${l} token volume`, group: 'Asset', naturalDirection: 'desc' });
        expect(sortVolumeNote(tf, CG)).toBe('');
      }
      expect(sortLabel('volume', tf, CG)).toBe(o.label);
      expect(effectiveSort('volume', tf, ['meteora'], ['SOL', 'USDC'], CG)).toBe('volume');
      expect(effectiveSort('change', tf, ['meteora'], ['SOL', 'USDC'], CG)).toBe('change');
    }
    const menu = (timeframe: Timeframe) => inProvider(CG, createElement(SortMenu, { timeframe, dexes: ['meteora'], quotes: ['SOL', 'USDC'], sort: 'volume', direction: 'desc', onChange: () => undefined, initialOpen: true }));
    const hour = menu('1h');
    expect(hour).toContain('class="sort-current">1H token volume<');
    expect(hour).toContain('title="Sorted by 1H token volume, high to low"');
    expect(all(hour)).not.toMatch(/covered/i);
    expect(hour).not.toContain('aria-disabled');
    const quarter = menu('15m');
    expect(quarter).toContain('class="sort-current">15M covered-pool volume<');
    expect(quarter).toContain(`title="${attr(`Sorted by 15M covered-pool volume, high to low. ${sortVolumeNote('15m', CG)}`)}"`);
    expect(quarter).toContain(`title="${attr(sortVolumeNote('15m', CG))}"`);
    expect(visible(quarter)).not.toMatch(/token volume/i);
    expect(quarter).not.toContain('aria-disabled');
    // Pool sorts keep their names.
    expect(sortLabel('pool_volume:usdc', '1h', CG)).toBe('1H USDC Pool volume');
  });
});

describe('other texts that named the token source: the pool rows and the SOL/USD reference', () => {
  it('a pool row’s volume tooltip names the source of the card’s own volume under CoinGecko, and reads as before under Jupiter', () => {
    const end = Math.floor(NOW / 1000) - 60;
    const p = { ...cardPool('P-USDC', 'USDC', 91), windows: { '5m': { start: end - 300, end, buckets: 1, partial: false }, '15m': { start: end - 900, end, buckets: 3, partial: false } } } as unknown as PoolView;
    const single = "The card's token volume is the token-market provider's rolling window ending at its own update time, over every venue it indexes: a different interval and source, never reconciled with this figure.";
    const token = "The card's token volume is Jupiter's rolling window ending at its own update time, over every venue it indexes: a different interval and source, never reconciled with this figure.";
    const pools = "The card's covered-pool volume is the sum of CoinGecko's rolling figures for the token's pools that Solume tracks through it: a different interval and source, never reconciled with this figure.";
    for (const tf of TIMEFRAMES) {
      expect(poolRowHeadlineNote(JUP, tf)).toBeNull();
      expect(poolRowHeadlineNote(GMGN, tf)).toBeNull();
      expect(poolRowHeadlineNote(CG, tf)).toBe(isPoolTf(tf) ? pools : token);
    }
    expect(volumeNote(p, '5m', NOW)).toContain(single);
    expect(volumeNote(p, '5m', NOW, token)).toBe(volumeNote(p, '5m', NOW).replace(single, token));
    const row = (tm: TokenMarketView, timeframe: Timeframe) => all(inProvider(tm, createElement(PoolRow, { pool: p, timeframe, now: NOW })));
    expect(row(JUP, '5m')).toContain(single);
    expect(row(JUP, '5m')).not.toMatch(/gecko/i);
    expect(row(CG, '5m')).toContain(token);
    expect(row(CG, '5m')).not.toContain(single);
    expect(row(CG, '15m')).toContain(pools);
    expect(row(CG, '15m')).not.toMatch(/token volume/i);
  });

  it('the price names its source and both of its times, each for what it is', () => {
    const at = { headlineAt: NOW, headlineSourceAt: NOW - 125_000 };
    // CoinGecko's on-chain price is the last trade's price: its own time is that trade's.
    const cgPriced = tokenSource(CG, priced());
    expect(priceTitle(cgPriced, at)).toBe('Token price (CoinGecko’s on-chain price for the token, in the token’s displayed units). Fetched by Solume at 12:00:00 UTC; the trade CoinGecko takes this price from was at 11:57:55 UTC');
    // Jupiter's price (the fallback, or Jupiter as the provider): Jupiter's update time, called that.
    expect(priceTitle(tokenSource(CG, fallen('stale_price')), at)).toBe('Token price (Jupiter: CoinGecko’s price could not be used for this asset). Fetched by Solume at 12:00:00 UTC; Jupiter last updated it at 11:57:55 UTC');
    expect(priceTitle(tokenSource(JUP, asset()), at)).toBe('Token price (Jupiter). Fetched by Solume at 12:00:00 UTC; Jupiter last updated it at 11:57:55 UTC');
    // A time that is not known is not invented.
    expect(priceTimesText(cgPriced, { headlineAt: NOW, headlineSourceAt: null })).toBe('Fetched by Solume at 12:00:00 UTC');
    expect(priceTimesText(cgPriced, { headlineAt: null, headlineSourceAt: NOW })).toBeNull();
    expect(priceTitle(cgPriced)).toBe('Token price (CoinGecko’s on-chain price for the token, in the token’s displayed units)');
    // On the card: the tooltip of the Price label.
    expect(card(CG, priced({ headlineSourceAt: NOW - 125_000 }))).toContain(attr('the trade CoinGecko takes this price from was at 11:57:55 UTC'));
  });

  it('the SOL/USD reference names the source that priced wrapped SOL', () => {
    const ref = { priceUsd: 200, at: NOW - 10_000, sourceAt: NOW - 12_000, freshUntil: NOW + 100_000, source: 'market:jupiter' };
    expect(referenceLabel('market:jupiter')).toBe('Jupiter');
    expect(referenceLabel('market:gmgn')).toBe('GMGN');
    expect(referenceLabel('market:coingecko')).toBe('CoinGecko');
    expect(referenceLabel(undefined)).toBe('Jupiter');
    expect(solReferenceText(ref, NOW, 'USD')).toContain("SOL/USD reference: $200.00 — SOL's price from Jupiter, fetched by Solume at 11:59:50 UTC (Jupiter last updated it at 11:59:48 UTC).");
    // CoinGecko's on-chain price is its last trade's: the price's own time is that trade's, and is called that.
    const fromCg = solReferenceText({ ...ref, source: 'market:coingecko' }, NOW, 'USD');
    expect(fromCg).toContain("SOL/USD reference: $200.00 — SOL's price from CoinGecko, fetched by Solume at 11:59:50 UTC (the trade CoinGecko takes it from was at 11:59:48 UTC).");
    expect(fromCg).not.toMatch(/Jupiter|last updated it/);
    expect(solReferenceText({ ...ref, source: 'market:coingecko', sourceAt: null }, NOW, 'USD')).toContain("SOL's price from CoinGecko, fetched by Solume at 11:59:50 UTC.");
    expect(solReferenceText(null, NOW, 'USD')).toContain('not available yet (Jupiter, refreshed about every minute');
    expect(solReferenceText(null, NOW, 'USD', 'CoinGecko or Jupiter')).toContain('not available yet (CoinGecko or Jupiter, refreshed about every minute');
  });
});

describe('attribution: “Data by CoinGecko API” wherever CoinGecko’s data is used, and nowhere else', () => {
  const LINK = `<a class="cg-credit" href="${COINGECKO_API_URL}" target="_blank" rel="noopener noreferrer">Data by CoinGecko API</a>`;
  const about = (tm: TokenMarketView, activity: boolean) => inProvider(tm, createElement(AboutPage), activity);
  const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  const count = (html: string, re: RegExp) => (html.match(re) ?? []).length;

  it('the source summary (About page, Data sources): under CoinGecko only, naming each figure’s source and linking the attribution', () => {
    expect(ATTRIBUTION_TEXT).toBe('Data by CoinGecko API');
    expect(COINGECKO_API_URL).toBe('https://www.coingecko.com/en/api/');
    expect(inProvider(CG, createElement(TokenSourceLine))).toBe(
      `<p class="source-line">Token prices: CoinGecko. Token volume: Jupiter; at 15M and 30M, CoinGecko-covered pools (“covered vol”). Assets CoinGecko cannot price use Jupiter, marked “via Jupiter”. ${LINK}</p>`,
    );
    for (const tm of [JUP, GMGN]) expect(inProvider(tm, createElement(TokenSourceLine), true)).toBe('');
  });

  it('About, Jupiter with Market Intelligence off: unchanged — no CoinGecko row, no attribution, the same tables and FAQ', () => {
    const base = about(JUP, false);
    // Outside the token-market and Market Intelligence providers (their defaults) the page is the same page.
    expect(base).toBe(renderToStaticMarkup(createElement(DexesProvider, { value: ['meteora'] }, createElement(AboutPage))));
    expect(base).not.toMatch(/gecko/i);
    expect(base).toContain('Powered by <a href="https://jup.ag/"');
    expect(base).toContain('switched off and is never blended in');
    expect(text(base)).toContain('reports 5M, 1H, 6H and 24H windows only');
    expect(base.match(/<table class="about-table about-table-[a-z]+"><caption>/g)).toHaveLength(3);
    expect(count(base, /<section class="about-section" aria-labelledby="about-/g)).toBe(7);
  });

  it('About, CoinGecko: the sources, the figures and the FAQ name each figure’s source truthfully, with the attribution', () => {
    const base = about(JUP, false);
    const html = about(CG, false);
    const t = text(html);
    expect(html.match(new RegExp(LINK.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'), 'g'))).toHaveLength(1);
    expect(html).toContain('>CoinGecko API</a> (on-chain data)');
    // The summary of the two sources (moved here from under the Markets page's clocks) heads the Data sources section;
    // the linked attribution stays once, in CoinGecko's row.
    expect(html).toContain('<p class="source-line">Token prices: CoinGecko. Token volume: Jupiter; at 15M and 30M, CoinGecko-covered pools (“covered vol”). Assets CoinGecko cannot price use Jupiter, marked “via Jupiter”.</p>');
    expect(base).not.toContain('source-line');
    expect(html).toContain('>Jupiter Tokens API</a> (token volume; price fallback)');
    expect(html).toContain('Powered by <a href="https://jup.ag/"');
    // Same sections and tables; one more source row, two more availability rows, two more questions.
    expect(html.match(/<table class="about-table about-table-[a-z]+"><caption>/g)).toHaveLength(3);
    expect(count(html, /<section class="about-section" aria-labelledby="about-/g)).toBe(7);
    expect(count(html, /<tr>/g)).toBe(count(base, /<tr>/g) + 3);
    expect(count(html, /<details class="faq-item"><summary>/g)).toBe(count(base, /<details class="faq-item"><summary>/g) + 2);
    expect(html).toContain('<summary>What is covered-pool volume?</summary>');
    expect(html).toContain('<summary>What does “via Jupiter” mean on a card?</summary>');
    // The figures: one named source per figure; token volume is Jupiter's; covered-pool volume is not token-wide; the fallback is labelled.
    expect(t).toContain('Each figure on a card has one named source.');
    expect(t).toContain('Token volume comes from Jupiter for every asset. No figure is a blend of the two.');
    expect(t).toContain('Token volume is Jupiter’s figure for the token across every Solana venue Jupiter indexes');
    expect(t).toContain('an asset priced by CoinGecko shows covered-pool volume (labelled covered vol ): the volume CoinGecko reports for each of the token’s pools that Solume tracks through it, added up. It is not the token’s volume across every venue: pools CoinGecko does not index are not counted.');
    expect(t).toContain('For an asset priced by CoinGecko, 24H is CoinGecko’s own token-level figure and every shorter timeframe is Solume’s own');
    expect(t).toContain('At 5M, 1H, 6H and 24H it is Jupiter’s token volume. At 15M and 30M, where Jupiter has no window, it is covered-pool volume');
    expect(t).toContain('Each token figure has one named source — CoinGecko for the price, Jupiter for token volume and for the price of an asset CoinGecko cannot price — and no figure is a blend of the two.');
    expect(t).toContain('Covered-pool volume is a sum over the pools Solume tracks, not token-wide volume');
    expect(t).toContain('which is why token volume stays with Jupiter');
    for (const row of ['Price change (CoinGecko-priced)', 'Price change (via Jupiter)', 'Token volume (Jupiter)', 'Covered-pool volume (CoinGecko-priced)']) expect(html).toContain(`>${row}</`);
    // Nothing left that would be false with two sources, or that describes one source per asset.
    expect(t).not.toContain('never blended in or used as a fallback');
    expect(t).not.toContain('no paid data');
    expect(t).not.toMatch(/CoinGecko, Solume’s token-market source|every Solana venue CoinGecko indexes|CoinGecko has no (15M or 30M )?window|CoinGecko’s rolling/);
    expect(t).not.toMatch(/served whole|mixes two measures|covered-pool volume at every timeframe|price, change and volume come from/);
    expect(t).toContain('your browser never calls CoinGecko, Jupiter, Meteora, Alpaca or an RPC node');
    // The Legal and Privacy pages are untouched by this; the About page still gives no advice.
    expect(t).not.toMatch(/bullish|bearish|should (buy|sell)/i);
  });

  it('About, Jupiter with Market Intelligence on: CoinGecko is listed for the panel only, with the attribution; the rest is unchanged', () => {
    const base = about(JUP, false);
    const html = about(JUP, true);
    const t = text(html);
    expect(html).toContain(LINK);
    expect(html).toContain('>CoinGecko API</a> (on-chain data)');
    expect(t).toContain('The Market Intelligence panel only; no other figure on the card.');
    expect(t).toContain('Covers only the pools CoinGecko indexes, not all of Solana.');
    expect(html).not.toContain('price fallback');
    expect(t).toContain('switched off and is never blended in or used as a fallback');
    expect(t).toContain('The token’s current price in USD as reported by Jupiter, Solume’s token-market source.');
    expect(count(html, /<tr>/g)).toBe(count(base, /<tr>/g) + 1);
    expect(count(html, /<details class="faq-item"><summary>/g)).toBe(count(base, /<details class="faq-item"><summary>/g));
    expect(t).not.toMatch(/covered-pool volume|via Jupiter/);
    // Both on: one row, serving both purposes.
    const both = about(CG, true);
    expect(count(both, /<tr>/g)).toBe(count(base, /<tr>/g) + 3);
    expect(text(both)).toContain('with the pool’s DEX and its buy and sell volume for the Market Intelligence panel');
    expect(text(both)).toContain('Also the Market Intelligence panel');
  });
});
