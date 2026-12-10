/**
 * The Market Activity panel: where an asset trades across CoinGecko-covered pools, with the DLMM share movement as its
 * headline. The wording is the feature: the share and the dollar volume are separate readings (a share that rose is
 * never called volume that rose), every figure is scoped to CoinGecko-covered pools, an undefined share is never a
 * zero percentage, and the attribution is always there. The card offers the panel only where the server switches it
 * on, and names no other DEX while it is closed.
 */
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import type { AssetListItem, LpVenueView, MarketActivityResponse, PoolView, SolReferenceView } from '../src/shared/api-types';
import { TIMEFRAMES, type Timeframe } from '../src/shared/domain';
import type { LpScore } from '../src/shared/lp-score';
import { MOVEMENT, computeMarketActivity, shareMovement, type ActivityPool, type DexActivity } from '../src/shared/market-activity';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { MarketActivityPanel, MarketActivityView } from '../src/frontend/components/MarketActivity';
import { ATTRIBUTION_TEXT, NO_POOLS_TEXT, SCOPE_LABEL, coverageText, foldDexes, movementReading, otherVenues, pendingText, ppText, ratioText, searchedText, shareText, utcClock } from '../src/frontend/lib/activity-text';
import { DexesProvider, MarketActivityProvider } from '../src/frontend/lib/dexes';
import { formatUsdCompact } from '../src/frontend/lib/format';
import { CurrencyProvider, SOL_SIGN, noteSolReference, resetSolReference, type DisplayCurrency } from '../src/frontend/lib/money';
import nvdaxFixture from './fixtures/market-activity-nvdax.json';
import tslaxFixture from './fixtures/market-activity-tslax.json';
import onycFixture from './fixtures/market-activity-onyc.json';

afterEach(resetSolReference);

const nvdax = nvdaxFixture.response1h as unknown as MarketActivityResponse;
const nvdax24 = nvdaxFixture.response24h as unknown as MarketActivityResponse;
const tslax = tslaxFixture.response1h as unknown as MarketActivityResponse;
const onyc = onycFixture.response1h as unknown as MarketActivityResponse;

const view = (data: MarketActivityResponse, props: { busy?: boolean; failing?: boolean } = {}) => renderToStaticMarkup(createElement(MarketActivityView, { data, ...props }));
/** What a reader sees: no tooltips, no tags. */
const visible = (html: string) => html.replace(/title="[^"]*"/g, '').replace(/aria-label="[^"]*"/g, '').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

/** Wording the panel must never use: volume said to have risen for a share that rose, the whole of Solana, advice. */
const VOLUME_ROSE = /volume (rose|increased|grew|climbed|jumped|surged|is up|was up|went up)|(rising|higher|more|growing) (dollar )?volume/i;
const FORBIDDEN = /all of Solana|\btotal\b|bullish|bearish|should (buy|sell)|\bpredict/i;
/** A zero percentage (0%, 0.0%, 0.00%) that is not the tail of another number, or NaN. */
const ZERO_OR_NAN = /(^|[^\d.,])0(\.0+)?%|NaN/;

// ---- synthetic responses (built with the shared calculation the Worker uses) -------------------------------------------

const MINT = 'So1umeTestMint11111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const NOW = 1_796_500_000_000;
const windows = (h1: number, h24: number, k = 1): Record<Timeframe, number | null> => ({ '5m': (h1 / 12) * k, '15m': (h1 / 4) * k, '30m': (h1 / 2) * k, '1h': h1 * k, '6h': Math.min(h24, h1 * 6) * k, '24h': h24 * k });
const pool = (address: string, dexId: string, h1: number, h24: number, over: Partial<ActivityPool> = {}): ActivityPool => ({
  address,
  dexId,
  name: null,
  baseMint: MINT,
  quoteMint: USDC,
  volume: windows(h1, h24),
  buys: windows(h1, h24, 0.01),
  sells: windows(h1, h24, 0.02),
  buyUsd: windows(h1, h24, 0.6),
  sellUsd: windows(h1, h24, 0.4),
  reserveUsd: 50_000,
  at: NOW - 20_000,
  ...over,
});
const response = (pools: ActivityPool[], timeframe: Timeframe = '1h', over: Partial<MarketActivityResponse> = {}): MarketActivityResponse => {
  const tracked = pools.reduce((s, p) => s + (p.volume['24h'] ?? 0), 0);
  return {
    mint: MINT,
    symbol: 'TESTx',
    timeframe,
    generatedAt: NOW,
    attribution: { label: 'Data by CoinGecko API', url: 'https://www.coingecko.com/en/api/' },
    status: 'ok',
    stale: false,
    activity: computeMarketActivity(pools, MINT, timeframe),
    coverage: { trackedPools: pools.length, discoveredPools: pools.length, truncated: false, trackedVolume24h: tracked, tokenVolume24h: tracked / 0.97, share: 0.97, discoveredAt: NOW - 60_000 },
    ...over,
  };
};
const empty = (status: 'pending' | 'no_pools' | 'off'): MarketActivityResponse =>
  response([], '1h', { status, activity: null, coverage: status === 'no_pools' ? { trackedPools: 0, discoveredPools: 0, truncated: false, trackedVolume24h: null, tokenVolume24h: null, share: null, discoveredAt: NOW } : null });

describe('Market Activity panel: the NVDAx capture (DLMM share up, DLMM dollar volume below its average)', () => {
  const html = view(nvdax);
  const text = visible(html);

  it('says the share rose although the dollar volume is below its 23-hour hourly average, and never that volume rose', () => {
    expect(nvdax.activity!.movement).toMatchObject({ status: 'towards', dlmmVolumeTrend: 'below' });
    expect(text).toContain('DLMM’s share rose in the last hour although its dollar volume is below its 23-hour hourly average: other venues slowed more.');
    expect(html).toContain('<span class="badge mact-tag tone-shift">Towards DLMM</span>');
    expect(text).not.toMatch(VOLUME_ROSE);
    expect(html).not.toMatch(VOLUME_ROSE); // tooltips and accessible names included
    expect(html).not.toMatch(FORBIDDEN);
  });

  it('shows the numbers behind it: both shares with their periods, the change in percentage points, the dollar volume against its average', () => {
    expect(text).toContain('DLMM market share movement');
    expect(html).toMatch(/<dt>Last hour<\/dt><dd><svg class="mact-meter"[^]*?<\/svg><span class="num">40\.84%<\/span>/);
    expect(html).toMatch(/<dt>The 23 hours before it<\/dt><dd><svg class="mact-meter"[^]*?<\/svg><span class="num">22\.85%<\/span>/);
    expect(html).toContain('<dt>Change in share</dt><dd class="num">+17.99 pp</dd>');
    expect(html).toMatch(/<dt>DLMM volume · last hour<\/dt><dd class="num">\$115k<\/dd>/);
    expect(html).toMatch(/<dt>DLMM hourly average · 23 hours before it<\/dt><dd class="num">\$139k<\/dd>/);
    expect(html).toMatch(/<dt>Last hour ÷ average<\/dt><dd class="num">0\.82×<span class="mact-sub"> below its average<\/span><\/dd>/);
    // The other covered venues over the same two periods: the evidence for "slowed more".
    expect(html).toMatch(/<dt>Other venues · last hour ÷ average<\/dt><dd class="num">0\.35×<\/dd>/);
    expect(html).toContain('traded $166k in the last hour against an hourly average of $469k over the 23 hours before it');
    // The two bars are drawn on one 0–100 scale, as SVG presentation attributes (no inline style).
    expect(html).toContain('<rect class="mact-meter-fill" x="0" y="0" width="40.8" height="4" rx="2"></rect>');
    expect(html).toContain('<rect class="mact-meter-fill" x="0" y="0" width="22.9" height="4" rx="2"></rect>');
    expect(html).not.toContain('style=');
    expect(text).toContain('over the same 61 pools.');
    expect(text).toContain('The share and the dollar volume are separate readings, and neither depends on the selected timeframe.');
  });

  it('carries the scope label and the CoinGecko attribution link', () => {
    expect(html).toContain(`<span class="flag mact-scope">${SCOPE_LABEL} only</span>`);
    expect(text).toContain('Pools CoinGecko does not index are not counted.');
    expect(text).toContain('Scope: CoinGecko-covered pools of NVDAx only; none of this enters the LP Score or the pool rows.');
    expect(html).toContain('<a class="mact-attribution" href="https://www.coingecko.com/en/api/" target="_blank" rel="noopener noreferrer">Data by CoinGecko API</a>');
    expect(ATTRIBUTION_TEXT).toBe('Data by CoinGecko API');
  });

  it('lists the DEXes of the selected timeframe with volume, share, liquidity and buys / sells', () => {
    expect(text).toContain('By DEX · 1H covered volume $281k · 28 of 61 pools traded');
    const row = (name: string) => new RegExp(`<div class="mact-row[^"]*" role="row"><span role="rowheader" class="mact-name">${name}<span class="mact-sub">([^<]*)</span></span>(.*?)</div>`).exec(html);
    const raydium = row('Raydium CLMM')!;
    expect(raydium[1]).toBe('6 pools');
    expect(visible(raydium[2]!)).toBe(' $116k 41.3% $2.95m 66.6% 469 / 484 ');
    expect(visible(row('Meteora DLMM')![2]!)).toBe(' $115k 40.8% $287k 6.5% 965 / 1,087 ');
    expect(visible(row('Orca')![2]!)).toBe(' $25.9k 9.2% $413k 9.3% 697 / 733 ');
    // Raydium CLMM first: the response's order (largest selected-timeframe volume) is kept.
    expect(html.indexOf('>Raydium CLMM<')).toBeLessThan(html.indexOf('>Meteora DLMM<'));
    expect(text).toContain('Liquidity is the liquidity of pools that traded in the last 24 hours. Pools that did not trade are left out on purpose');
  });

  it('breaks Meteora down by pool type: a type without pools is omitted, combined DLMM is always there', () => {
    const types = /<div class="mact-table mact-types"[^]*?<\/div><\/div><\/section>/.exec(html)![0];
    const names = [...types.matchAll(/role="rowheader" class="mact-name">([^<]+)</g)].map((m) => m[1]);
    expect(names).toEqual(['DLMM', 'DAMM v2', 'Combined DLMM']); // no DLMM Pro pool in this capture
    expect(visible(types)).toContain('DLMM 7 pools $115k 40.8%');
    expect(visible(types)).toContain('DAMM v2 2 pools $194 <0.1%'); // a genuine non-zero never reads as zero
    expect(visible(types)).toContain('Combined DLMM DLMM + DLMM Pro · 7 pools $115k 40.8%');
    expect(text).toContain('Meteora breakdown · 1H');
  });

  it('shows buying against selling the asset, as the server oriented it', () => {
    const sides = /<div class="mact-table mact-sides"[^]*?<\/div><\/div>/.exec(html)![0];
    expect(visible(sides)).toContain('Buying NVDAx 2,301 $147k 52.3%');
    expect(visible(sides)).toContain('Selling NVDAx 2,554 $134k 47.7%');
    expect(text).toContain('Counted from NVDAx’s side in every covered pool, including pools where NVDAx is the quote token.');
  });

  it('ends with coverage and freshness', () => {
    expect(text).toContain('61 pools tracked · covers 99% of CoinGecko’s 24h volume for this token');
    // The percentage is a 24-hour measure: what it cannot show (a pool that began trading after the search) is said.
    expect(text).toContain('Pools last searched 10s ago · a pool that began trading since is not counted yet');
    expect(text).toContain('Oldest figure fetched 9s ago');
    expect(text).not.toContain('stale');
    expect(text).not.toContain('Stale');
  });

  it('the share movement is the same whatever timeframe is selected; the timeframe sections follow the selection', () => {
    const h24 = view(nvdax24);
    const move = (h: string) => /<section class="mact-block mact-move"[^]*?<\/section>/.exec(h)![0];
    expect(nvdax24.activity!.movement.status).toBe('towards');
    expect(visible(move(h24))).toContain('DLMM’s share rose in the last hour');
    expect(visible(h24)).toContain('By DEX · 24H');
    expect(visible(h24)).toContain('Meteora breakdown · 24H');
    expect(visible(h24)).toContain('Buy / sell activity · 24H');
    expect(visible(h24)).not.toMatch(VOLUME_ROSE);
  });
});

describe('Market Activity panel: the TSLAx and ONYC captures', () => {
  it('TSLAx: the share moved away from DLMM, with its dollar volume stated separately', () => {
    const html = view(tslax);
    const text = visible(html);
    expect(tslax.activity!.movement).toMatchObject({ status: 'away', dlmmVolumeTrend: 'below' });
    expect(text).toContain('DLMM’s share fell in the last hour, and its dollar volume is below its 23-hour hourly average.');
    expect(html).toContain('<span class="badge mact-tag tone-shift">Away from DLMM</span>');
    for (const s of ['>8.01%<', '>18.30%<', '>-10.29 pp<', '>0.81×<']) expect(html).toContain(s);
    expect(text).toContain('Other (2 DEXes)');
    // Tracked volume and CoinGecko's token figure are fetched at different moments: above 100 % is said, not hidden.
    expect(text).toContain('30 pools tracked · covers 106% of CoinGecko’s 24h volume for this token (the two figures are fetched at different moments)');
    expect(html).not.toMatch(VOLUME_ROSE);
    expect(html).not.toMatch(FORBIDDEN);
  });

  it('ONYC: a steady share, with the dollar volume above its average said as a second, separate statement', () => {
    const text = visible(view(onyc));
    expect(onyc.activity!.movement).toMatchObject({ status: 'stable', dlmmVolumeTrend: 'above' });
    expect(text).toContain('DLMM’s share is steady: the last hour is within 5 percentage points of the 23 hours before it. Its dollar volume is above its 23-hour hourly average.');
    expect(view(onyc)).toContain('<span class="badge mact-tag tone-steady">Steady</span>');
    expect(text).not.toContain('Other ('); // four DEXes: nothing to fold
  });
});

describe('Market Activity wording (pure)', () => {
  const usd = formatUsdCompact;
  // DLMM and the other venues by their last hour and their hourly average over the 23 hours before it.
  const movement = (dlmm: [number, number], others: [number, number]) =>
    shareMovement([pool('d', 'meteora', dlmm[0], dlmm[0] + dlmm[1] * 23), pool('o', 'orca', others[0], others[0] + others[1] * 23)]);

  it('every share direction × dollar trend reads as two statements', () => {
    const cases: [ReturnType<typeof movement>, string, string | null, string][] = [
      [movement([8_000, 10_000], [10_000, 40_000]), 'towards', 'below', 'DLMM’s share rose in the last hour although its dollar volume is below its 23-hour hourly average: other venues slowed more.'],
      [movement([10_000, 10_000], [10_000, 40_000]), 'towards', 'in_line', 'DLMM’s share rose in the last hour while its dollar volume is in line with its 23-hour hourly average: other venues slowed.'],
      [movement([30_000, 10_000], [40_000, 40_000]), 'towards', 'above', 'DLMM’s share rose in the last hour, and its dollar volume is above its 23-hour hourly average.'],
      [movement([5_000, 0], [20_000, 40_000]), 'towards', null, 'DLMM’s share rose in the last hour. DLMM pools had no volume in the 23 hours before it, so its dollar volume has no hourly average to compare with.'],
      [movement([2_000, 1_000], [20_000, 2_000]), 'away', 'above', 'DLMM’s share fell in the last hour although its dollar volume is above its 23-hour hourly average: other venues grew more.'],
      [movement([10_000, 10_000], [40_000, 10_000]), 'away', 'in_line', 'DLMM’s share fell in the last hour while its dollar volume is in line with its 23-hour hourly average: other venues grew.'],
      [movement([2_000, 10_000], [10_000, 10_000]), 'away', 'below', 'DLMM’s share fell in the last hour, and its dollar volume is below its 23-hour hourly average.'],
      [movement([10_500, 10_000], [10_000, 10_000]), 'stable', 'in_line', 'DLMM’s share is steady: the last hour is within 5 percentage points of the 23 hours before it. Its dollar volume is in line with its 23-hour hourly average.'],
    ];
    for (const [m, status, trend, sentence] of cases) {
      expect(m.status, sentence).toBe(status);
      expect(m.dlmmVolumeTrend, sentence).toBe(trend);
      const r = movementReading(m, usd);
      expect(r.text).toBe(sentence);
      expect(r.text).not.toMatch(VOLUME_ROSE);
      expect(r.tone).toBe(status === 'stable' ? 'steady' : 'shift');
    }
    // "Slowed more" / "grew more" is what the other venues' own ratio shows.
    expect(otherVenues(cases[0]![0]).ratio).toBeLessThan(cases[0]![0].dlmmVolumeRatio!);
    expect(otherVenues(cases[4]![0]).ratio).toBeGreaterThan(cases[4]![0].dlmmVolumeRatio!);
  });

  it('thin, no trades and no DLMM volume say what cannot be read, with the thresholds from MOVEMENT', () => {
    const thin = movement([200, 300], [300, 400]);
    expect(thin.status).toBe('thin');
    expect(movementReading(thin, usd)).toEqual({ tag: 'Thin volume', tone: 'unread', text: `Too little covered volume to read a shift: a share is read only from at least ${usd(MOVEMENT.minHourlyUsd)} of covered volume in the last hour and ${usd(MOVEMENT.minHourlyUsd)} an hour over the 23 hours before it.` });
    const none = movement([0, 5_000], [0, 8_000]);
    expect(none.status).toBe('no_trades');
    expect(movementReading(none, usd)).toEqual({ tag: 'No trades', tone: 'unread', text: 'Nothing traded in the covered pools in the last hour, so there is no last-hour share to compare.' });
    const noDlmm = shareMovement([pool('o', 'orca', 5_000, 100_000), pool('r', 'raydium-clmm', 4_000, 90_000)]);
    expect(noDlmm.status).toBe('stable'); // 0 % against 0 %: not a steady DLMM share, there is none
    expect(movementReading(noDlmm, usd)).toEqual({ tag: 'No DLMM volume', tone: 'unread', text: 'No DLMM pool among the covered pools traded in the last 24 hours, so there is no DLMM share to follow.' });
  });

  it('shares, percentage points and ratios: an undefined value is a dash, a genuine non-zero never reads as zero', () => {
    expect(shareText(null)).toBe('—');
    expect(shareText(undefined)).toBe('—');
    expect(shareText(Number.NaN)).toBe('—');
    expect(shareText(0)).toBe('0%'); // a defined zero (the DEX did not trade while others did)
    expect(shareText(0.0000037)).toBe('<0.1%');
    expect(shareText(0.4084)).toBe('40.8%');
    expect(shareText(0.4084093758, 2)).toBe('40.84%');
    expect(shareText(1)).toBe('100.0%');
    expect(ppText(17.988)).toBe('+17.99 pp');
    expect(ppText(-10.2918)).toBe('-10.29 pp');
    expect(ppText(-0.001)).toBe('0.00 pp'); // never "-0.00"
    expect(ppText(null)).toBe('—');
    expect(ratioText(0.8248)).toBe('0.82×');
    expect(ratioText(12.44)).toBe('12.4×');
    expect(ratioText(null)).toBe('—');
  });

  it('coverage: pools tracked and the share of CoinGecko’s 24h token volume (rounded down), truncation and a missing reference said', () => {
    const c = { trackedPools: 61, discoveredPools: 100, truncated: false, trackedVolume24h: 1, tokenVolume24h: 1, share: 0.9979, discoveredAt: 0 };
    expect(coverageText(c)).toBe('61 pools tracked · covers 99% of CoinGecko’s 24h volume for this token');
    expect(coverageText({ ...c, trackedPools: 1, share: 1 })).toBe('1 pool tracked · covers 100% of CoinGecko’s 24h volume for this token');
    expect(coverageText({ ...c, truncated: true })).toBe('61 pools tracked · covers 99% of CoinGecko’s 24h volume for this token · more pools exist than were read (the smallest by 24h volume are left out)');
    expect(coverageText({ ...c, share: null, tokenVolume24h: null })).toBe('61 pools tracked · CoinGecko reports no 24h volume for this token to compare them with');
  });

  it('coverage: when the pools were last searched, and that a pool trading since then is not counted yet', () => {
    const now = Date.UTC(2026, 11, 5, 20);
    expect(searchedText(now - 3 * 3_600_000 - 5_000, now)).toBe('Pools last searched 3h ago · a pool that began trading since is not counted yet');
    expect(searchedText(now - 12 * 60_000, now)).toBe('Pools last searched 12m ago · a pool that began trading since is not counted yet');
    expect(searchedText(null, now)).toBeNull();
    expect(searchedText(0, now)).toBeNull();
  });
});

describe('Market Activity panel: folding the DEXes beyond the first six', () => {
  const shares = (html: string) => {
    const table = /<div class="mact-table mact-dexes"[^]*?<\/div><\/div>/.exec(html)![0];
    return [...table.matchAll(/data-label="Share">[^]*?<span class="num">([^<]*)<\/span>/g)].map((m) => m[1]!.replace('&lt;', '<'));
  };

  it('NVDAx (nine DEXes): six rows and "Other (3 DEXes)"; the shares shown add up to 100 %', () => {
    const dexes = nvdax.activity!.dexes as DexActivity[];
    expect(dexes).toHaveLength(9);
    const rows = foldDexes(dexes);
    expect(rows.map((r) => r.label)).toEqual(['Raydium CLMM', 'Meteora DLMM', 'Orca', 'PumpSwap', 'Raydium', 'Byreal', 'Other (3 DEXes)']);
    expect(rows.at(-1)).toMatchObject({ key: 'other', folded: 3, pools: 34, buys: 26, sells: 1 });
    expect(rows.reduce((s, r) => s + r.share!, 0)).toBeCloseTo(1, 9);
    expect(rows.reduce((s, r) => s + r.liquidityShare!, 0)).toBeCloseTo(1, 9);
    expect(rows.reduce((s, r) => s + r.volume, 0)).toBeCloseTo(nvdax.activity!.totals.volume, 6);
    const shown = shares(view(nvdax));
    expect(shown).toEqual(['41.3%', '40.8%', '9.2%', '4.2%', '2.8%', '1.6%', '<0.1%']);
    const sum = shown.reduce((s, x) => s + Number(x.replace(/[<%]/g, '')), 0);
    expect(Math.abs(sum - 100)).toBeLessThanOrEqual(0.5);
    expect(visible(view(nvdax))).toContain('Other (3 DEXes) 34 pools $195 <0.1% $90.4k 2.0% 26 / 1');
  });

  it('ten DEXes of uneven size: the folded row carries the rest, and the percentages shown sum to 100 % within rounding', () => {
    const ids = ['meteora', 'raydium-clmm', 'orca', 'pumpswap', 'raydium', 'byreal', 'meteora-damm-v2', 'zerofi', 'manifest', 'hadron'];
    const data = response(ids.map((id, i) => pool(`p${i}`, id, 9_000 - i * 700, 150_000 - i * 9_000)));
    const html = view(data);
    const shown = shares(html);
    expect(shown).toHaveLength(7);
    expect(visible(html)).toContain('Other (4 DEXes) 4 pools');
    const sum = shown.reduce((s, x) => s + Number(x.replace(/[<%]/g, '')), 0);
    expect(Math.abs(sum - 100)).toBeLessThanOrEqual(0.5);
    expect(Number(shown.at(-1)!.replace('%', ''))).toBeGreaterThan(15); // the fold is a real share here, not a rounding crumb
    // One DEX beyond the six is shown as itself (folding it would hide a name without saving a row).
    const seven = foldDexes(computeMarketActivity(ids.slice(0, 7).map((id, i) => pool(`p${i}`, id, 1_000, 30_000)), MINT, '1h').dexes);
    expect(seven).toHaveLength(7);
    expect(seven.every((r) => r.folded === 0)).toBe(true);
  });
});

describe('Market Activity panel: states', () => {
  it('thin: too little covered volume to read a shift (no "towards" / "away")', () => {
    const data = response([pool('d', 'meteora', 200, 7_000), pool('o', 'orca', 300, 9_000)]);
    expect(data.activity!.movement.status).toBe('thin');
    const html = view(data);
    expect(visible(html)).toContain('Too little covered volume to read a shift: a share is read only from at least $1,000 of covered volume in the last hour and $1,000 an hour over the 23 hours before it.');
    expect(html).toContain('<span class="badge mact-tag tone-unread">Thin volume</span>');
    expect(html).not.toMatch(/Towards DLMM|Away from DLMM|share (rose|fell)/);
    expect(html).not.toMatch(VOLUME_ROSE);
  });

  it('no trades in the last hour: the undefined shares are "no trades" or a dash, never 0 % or NaN', () => {
    const data = response([pool('d', 'meteora', 0, 5_000), pool('o', 'orca', 0, 8_000)]);
    expect(data.activity!.movement).toMatchObject({ status: 'no_trades', changePp: null });
    expect(data.activity!.movement.lastHour.share).toBeNull();
    expect(data.activity!.dexes.every((d) => d.share === null)).toBe(true);
    const html = view(data);
    const text = visible(html);
    expect(text).toContain('Nothing traded in the covered pools in the last hour, so there is no last-hour share to compare.');
    expect(html).toMatch(/<dt>Last hour<\/dt><dd><svg[^]*?<\/svg><span class="num">no trades<\/span>/);
    expect(html).toMatch(/<dt>The 23 hours before it<\/dt><dd><svg[^]*?<\/svg><span class="num">38\.46%<\/span>/);
    expect(html).toContain('<dt>Change in share</dt><dd class="num">—</dd>');
    expect(text).not.toMatch(ZERO_OR_NAN);
    expect(html).not.toMatch(/NaN|Infinity|undefined|null/);
    // Every share of the selected timeframe is a dash: by DEX, by Meteora pool type, buying against selling.
    expect([...html.matchAll(/data-label="Share">[^]*?<span class="num">([^<]*)<\/span>/g)].map((m) => m[1])).toEqual(['—', '—', '—', '—', '—', '—']);
    // The same pools at 24H have real shares: only the undefined ones are dashes.
    expect(visible(view(response([pool('d', 'meteora', 0, 5_000), pool('o', 'orca', 0, 8_000)], '24h')))).toContain('Orca 1 pool $8,000 61.5%');
  });

  it('pending: says what is actually happening, and when collection resumes, never an open-ended "collecting"', () => {
    const at = (h: number, m = 0) => Date.UTC(2026, 11, 9, h, m);
    const now = at(22, 38);
    expect(utcClock(at(23, 5), now)).toBe('23:05 UTC');
    expect(utcClock(Date.UTC(2026, 11, 10), now)).toBe('00:00 UTC tomorrow');
    const texts = {
      queued: pendingText({ state: 'queued', resumesAt: null }, now),
      allowance: pendingText({ state: 'allowance', resumesAt: Date.UTC(2026, 11, 10) }, now),
      soon: pendingText({ state: 'allowance', resumesAt: at(22, 52) }, now),
      past: pendingText({ state: 'allowance', resumesAt: at(22, 30) }, now),
      paused: pendingText({ state: 'paused', resumesAt: at(22, 40) }, now),
      retrying: pendingText({ state: 'retrying', resumesAt: at(22, 39) }, now),
      unavailable: pendingText({ state: 'unavailable', resumesAt: null }, now),
      old: pendingText(undefined, now),
    };
    expect(texts.queued).toBe('Fetching this token’s pools from CoinGecko now. The figures usually appear here within a minute.');
    expect(texts.old).toBe(texts.queued);
    expect(texts.allowance).toContain('request allowance has nothing left for collecting new pools right now');
    expect(texts.allowance).toContain('Collection resumes at about 00:00 UTC tomorrow');
    expect(texts.soon).toContain('Collection resumes at about 22:52 UTC');
    expect(texts.past).toContain('Collection resumes as the allowance is released');
    expect(texts.paused).toContain('requests are paused until 22:40 UTC');
    expect(texts.retrying).toContain('the next attempt is at 22:39 UTC');
    expect(texts.unavailable).toContain('No figures for this token right now');
    // Only the state in which a fetch really is under way says so.
    for (const [key, text] of Object.entries(texts)) expect(/Fetching|within a minute/.test(text), key).toBe(key === 'queued' || key === 'old');
    expect(Object.values(texts).join(' ')).not.toMatch(/Collecting from CoinGecko|NaN|undefined|null/);
    const html = view({ ...empty('pending'), generatedAt: now, collection: { state: 'allowance', resumesAt: Date.UTC(2026, 11, 10) } });
    expect(visible(html)).toContain(texts.allowance);
    expect(html).toContain('role="status"');
  });

  it('pending: a quiet collecting state with the attribution, no figures', () => {
    const html = view(empty('pending'));
    expect(visible(html)).toContain('Fetching this token’s pools from CoinGecko now. The figures usually appear here within a minute.');
    expect(html).toContain('role="status"');
    expect(html).not.toContain('mact-table');
    expect(html).not.toMatch(/\d%/);
    expect(html).toContain('>Data by CoinGecko API</a>');
  });

  it('warming: the figures, with a note that buy / sell volume is still filling in', () => {
    const html = view({ ...nvdax, status: 'warming' });
    expect(visible(html)).toContain('Still collecting from CoinGecko: the pools are known, but buy / sell volume is still filling in pool by pool, so those figures are incomplete for now.');
    expect(html).toContain('mact-table mact-dexes');
    expect(html).toContain('>40.84%<');
    expect(html).toContain('>Data by CoinGecko API</a>');
    expect(view(nvdax)).not.toContain('Still collecting');
  });

  it('no pools: says so in CoinGecko’s terms', () => {
    const html = view(empty('no_pools'));
    expect(NO_POOLS_TEXT).toBe('CoinGecko lists no pool of this token that traded in the last 24 hours.');
    expect(visible(html)).toContain(NO_POOLS_TEXT);
    expect(html).not.toContain('mact-table');
    expect(html).toContain('>Data by CoinGecko API</a>');
  });

  it('off renders nothing; a panel that has not loaded yet is a placeholder (fetched only once opened)', () => {
    expect(view(empty('off'))).toBe('');
    const loading = renderToStaticMarkup(createElement(MarketActivityPanel, { mint: MINT, timeframe: '1h' }));
    expect(loading).toBe('<div class="mact"><div class="skeleton block small"></div></div>');
  });

  it('freshness of the selected window: current says so quietly, partly late gets one line and a mark on the DEXes concerned, never a wall of warnings', () => {
    const fresh = [pool('fr-1', 'meteora', 1_200, 30_000), pool('fr-2', 'orca', 600, 9_000)];
    const withClock = (pools: ActivityPool[], tf: Timeframe) => response(pools, tf, { activity: computeMarketActivity(pools, MINT, tf, { now: NOW, maxAgeMs: 40 * 60_000 }) });
    // Current: no alert, no mark; the footer names the window and the oldest figure.
    const current = view(withClock(fresh, '5m'));
    expect(current).not.toContain('mact-alert');
    expect(current).not.toContain('mact-late');
    expect(visible(current)).toContain('5M current · oldest figure fetched 20s ago');
    // Partly late: an Orca figure fetched 9 minutes ago in a 5M view.
    const late = [fresh[0]!, pool('fr-2', 'orca', 600, 9_000, { at: NOW - 9 * 60_000 })];
    const partly = view(withClock(late, '5m'));
    const text = visible(partly);
    expect(text).toContain('Partly late: 33.3% of this 5M volume ($50, 1 pool) comes from pool figures fetched more than 5 minutes ago.');
    expect(text).toContain('5M partly late · oldest figure fetched 9m ago');
    expect(partly.match(/class="flag mact-late"/g)?.length).toBe(1);
    expect((partly.match(/class="mact-alert/g) ?? []).length).toBe(1);
    // The same pools in the 15M view are current: nothing is said.
    expect(view(withClock(late, '15m'))).not.toContain('mact-late');
    // Stale has its own note; the partly-late line is not stacked on top of it.
    const stale = view({ ...withClock(late, '5m'), stale: true });
    expect((stale.match(/class="mact-alert/g) ?? []).length).toBe(1);
    expect(visible(stale)).toContain('Stale ·');
  });

  it('stale: a visible note above the figures and beside the age; a failed refresh and a pending timeframe are said too', () => {
    const html = view({ ...nvdax, stale: true });
    const text = visible(html);
    expect(html).toContain('class="mact-alert mact-stale" role="status"');
    expect(text).toContain('Stale: these figures are older than the selected timeframe or their refresh schedule allows');
    expect(text).toContain('Stale · oldest figure fetched 9s ago');
    expect(html).toContain('>40.84%<'); // the last figures stay on screen
    expect(visible(view(nvdax, { failing: true }))).toContain('The last refresh failed: these are the last figures received.');
    expect(view(nvdax, { busy: true })).toContain('class="mact-panel is-busy" aria-label="NVDAx market intelligence" aria-busy="true"');
    expect(view(nvdax)).not.toContain('aria-busy');
  });

  it('coverage notes: a truncated pool list, pools left out of the comparison, pools without the selected window', () => {
    const truncated = visible(view({ ...nvdax, coverage: { ...nvdax.coverage!, truncated: true } }));
    expect(truncated).toContain('more pools exist than were read (the smallest by 24h volume are left out)');
    // A pool whose 1h exceeds its 24h is left out of both periods; a pool without a 5M figure is left out of the 5M figures.
    const odd = pool('x', 'orca', 9_000, 4_000);
    const gap = pool('g', 'raydium', 2_000, 50_000, { volume: { ...windows(2_000, 50_000), '5m': null } });
    const text = visible(view(response([pool('d', 'meteora', 3_000, 60_000), odd, gap], '5m')));
    expect(text).toContain('over the same 2 pools (1 pool left out of both periods: a figure was missing or inconsistent).');
    expect(text).toContain('1 pool without a 5M figure from CoinGecko is left out of the 5M figures.');
  });
});

describe('Market Activity panel: display currency', () => {
  const ref = (over: Partial<SolReferenceView> = {}): SolReferenceView => ({ priceUsd: 200, at: Date.now() - 10_000, sourceAt: Date.now() - 12_000, freshUntil: Date.now() + 100_000, source: 'market:jupiter', ...over });
  const inCurrency = (node: ReactNode, currency: DisplayCurrency) => renderToStaticMarkup(createElement(CurrencyProvider, { initial: currency, children: node }));

  it('SOL mode: every amount is a SOL equivalent at the shared reference, no dollar sign is left, percentages and ratios are unchanged', () => {
    noteSolReference(ref());
    for (const data of [nvdax, nvdax24, tslax, onyc, response([pool('d', 'meteora', 200, 7_000), pool('o', 'orca', 300, 9_000)])]) {
      const usd = visible(inCurrency(createElement(MarketActivityView, { data }), 'USD'));
      const sol = visible(inCurrency(createElement(MarketActivityView, { data }), 'SOL'));
      expect(usd).toMatch(/\$\d/);
      expect(sol).not.toContain('$');
      expect(sol).toContain(SOL_SIGN);
      // Everything that is not an amount reads the same in both currencies.
      const figures = (t: string) => t.match(/[+-]?\d[\d.,]*(%| pp|×)/g);
      expect(figures(sol)).toEqual(figures(usd));
    }
    const sol = inCurrency(createElement(MarketActivityView, { data: nvdax }), 'SOL');
    expect(sol).toMatch(new RegExp(`<dt>DLMM volume · last hour</dt><dd class="num" title="[^"]*">${SOL_SIGN}573</dd>`)); // 114,675 / 200
    expect(visible(sol)).toContain(`covered volume ${SOL_SIGN}1,404`);
    // The thin-volume threshold is an amount too.
    expect(visible(inCurrency(createElement(MarketActivityView, { data: response([pool('d', 'meteora', 200, 7_000), pool('o', 'orca', 300, 9_000)]) }), 'SOL'))).toContain(`at least ${SOL_SIGN}5.00 of covered volume in the last hour`);
  });

  it('a stale SOL reference: the panel shows USD, like the rest of the card', () => {
    noteSolReference(ref({ freshUntil: Date.now() - 1 }));
    const html = visible(inCurrency(createElement(MarketActivityView, { data: nvdax }), 'SOL'));
    expect(html).toContain('$115k');
    expect(html).not.toContain(SOL_SIGN);
  });
});

// ---- the card: the toggle exists only where the server switches Market Activity on ---------------------------------------

const lp = (score: number): LpScore => ({ score, estimated: false, feeSource: 'native', feeYield: 0.004, turnover: 2.4, volumeUsd: 820_000, lpFeesUsd: 820, liquidityUsd: 7_900_000, percentiles: { feeYield: 90, turnover: 80, fees: 75, volume: 70 }, universe: 110, family: 'meteora', thin: false, window: null });
const cardPool = (address: string, quoteKind: 'USDC' | 'SOL', score: number): PoolView =>
  ({
    network: 'solana', address, dexId: 'meteora', dexName: 'Meteora', family: 'meteora', familyName: 'Meteora', baseMint: 'M', quoteMint: 'U', pair: `NV / ${quoteKind}`, quoteKind, measured: true,
    liveAt: NOW, stale: false, volumes: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, 820_000])), fees: Object.fromEntries(TIMEFRAMES.map((tf) => [tf, { usd: 820, estimated: false }])),
    onchain: [], warming: [], unverified: [], feeModel: { kind: 'dynamic', ratePct: 0.1 }, lpFeeShare: null, windowSource: {}, lp: lp(score), lpReason: null, warmingObservedMs: {}, retained: {}, windows: null, priceUsd: 183.62, liquidityUsd: 7_900_000, poolCreatedAt: null, isNew: false,
    enrichment: { source: 'meteora', poolType: 'DLMM', binStep: 10, tickSpacing: null, feeRatePct: 0.1, variableFee: 'dynamic', summary: 'DLMM · Bin 10 · 0.10%' }, links: [],
  }) as unknown as PoolView;
const venue = { family: 'meteora', name: 'Meteora', ready: true, status: 'ranked', rankedAt: NOW, universe: 110, usdc: { address: 'P-USDC', family: 'meteora', dexName: 'Meteora', pair: 'NV / USDC', info: null, lp: lp(91) }, sol: { address: 'P-SOL', family: 'meteora', dexName: 'Meteora', pair: 'NV / SOL', info: null, lp: lp(74) } } as unknown as LpVenueView;
const asset = {
  mint: 'NVmint', symbol: 'NVDAx', name: 'NVIDIA xStock', issuer: 'Backed', issuerId: 'backed', assetType: 'stock', underlyingSymbol: 'NVDA', underlyingName: 'NVIDIA', status: 'verified', logoUrl: null,
  headlineAt: NOW, headlineStatus: 'live', headlineFreshUntil: NOW + 86_400_000_000, headlineWindow: null, priceUsd: 183.62, priceChange: 2.11, volume: 2_460_000, volumeIssue: null, poolCount: 2,
  dexes: [{ dexId: 'meteora', dexName: 'Meteora', poolCount: 2 }], split: null, sparkline: [[NOW - 100_000, 180], [NOW - 10_000, 183.62]], sparklineWindow: null,
  transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: NOW },
  bestLpSol: null, bestLpUsdc: null, volTvl: 0.1, solPoolVolume: null, usdcPoolVolume: null, solVolTvl: null, usdcVolTvl: null,
  meteora: null, venues: [{ family: 'meteora', name: 'Meteora', usdc: cardPool('P-USDC', 'USDC', 91), sol: cardPool('P-SOL', 'SOL', 74), otherCount: 3, volume: 1_148_000 }], lpVenues: [venue], links: [], isNew: false, hasNewPool: false,
  underlying: { symbol: 'NVDA', name: 'NVIDIA', type: 'equity', market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'closed', sessionLabel: 'NASDAQ · CLOSED', sessionDate: null, reference: null, divergence: null, unavailable: 'no_data', provenance: null },
  ranges: null,
} as unknown as AssetListItem;

describe('the card: the Market Intelligence button', () => {
  const card = (on: boolean | null) => {
    const el = createElement(AssetCard, { a: asset, timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] });
    return renderToStaticMarkup(createElement(DexesProvider, { value: ['meteora'] }, on === null ? el : createElement(MarketActivityProvider, { value: on }, el)));
  };
  // A labelled button with CoinGecko's symbol (its own file, at the 32 px its brand guide gives as the minimum), collapsed.
  const TOGGLE =
    /<button type="button" class="activity-toggle" aria-expanded="false" title="Show where NVDAx trades: [^"]*Data by CoinGecko API\."><img class="activity-mark" src="\/icons\/coingecko\.svg" alt="" width="32" height="32" decoding="async"\/><span class="activity-text"><span class="activity-label">Market Intelligence<\/span><span class="activity-by">DEX volume · DLMM market share<\/span><\/span><svg[^>]*><path[^>]*><\/path><\/svg><\/button>/;

  it('switched off (or no provider): the card has no Market Intelligence button or text at all', () => {
    for (const html of [card(false), card(null)]) {
      expect(html).not.toMatch(/market (activity|intelligence)/i);
      expect(html).not.toMatch(/gecko|mact|activity-toggle/i);
      expect(html).toContain('Verification details');
    }
    expect(card(false)).toBe(card(null));
  });

  it('switched on: one collapsed toggle after "Verification details"; closed, the card names no other DEX and loads nothing', () => {
    const html = card(true);
    expect(html).toMatch(TOGGLE);
    expect(html.match(/Market Intelligence/g)).toHaveLength(1);
    expect(html).not.toMatch(/Market activity/);
    expect(html).toMatch(/Verification details <svg[^>]*><path[^>]*><\/path><\/svg><\/button><button type="button" class="activity-toggle"/);
    // Closed: nothing of the panel is rendered (it is fetched only when opened), and no other DEX is named.
    expect(html).not.toMatch(/raydium|orca/i);
    // (The symbol on the button is also preloaded, as every image in the card is.)
    const without = html.replace(TOGGLE, '').replace('<link rel="preload" as="image" href="/icons/coingecko.svg"/>', '');
    expect(without).not.toMatch(/gecko|mact|skeleton/i);
    // Apart from the toggle itself, the card's markup is exactly the markup without the feature.
    expect(without).toBe(card(false));
  });
});
