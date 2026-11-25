import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AssetListItem, BestLpView, PoolView } from '../src/shared/api-types';
import type { LpScore } from '../src/shared/lp-score';
import { AssetCard } from '../src/frontend/components/AssetCard';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { Links, SERVICE_ICONS, TokenIcon, tokenInitials } from '../src/frontend/components/common';
import { Sparkline, TrendBox, seriesTrend } from '../src/frontend/components/Sparkline';
import { TimeframeSelect } from '../src/frontend/components/TimeframeSelect';
import { TransferFeeBadge } from '../src/frontend/components/TransferFee';
import { changeClass, formatPct } from '../src/frontend/lib/format';
import { liveLabel, windowLabel } from '../src/frontend/lib/live';
import { tokenVolumeTip } from '../src/frontend/lib/timeframes';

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
  percentiles: { feeYield: 90, turnover: 80, fees: 75, volume: 70 },
  universe: 120,
  thin: false,
  window: null,
  family: 'meteora',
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
    fees: { '5m': { usd: 0.4, estimated: false }, '1h': { usd: 40, estimated: false }, '6h': { usd: 140, estimated: false }, '24h': { usd: 400, estimated: false } },
    onchain: [],
    warming: [],
    unverified: [],
    feeModel: { kind: 'dynamic', ratePct: 0.1 },
    lpFeeShare: null,
    windowSource: { '5m': 'meteora', '1h': 'meteora', '6h': 'meteora', '24h': 'meteora' },
    lp: lp(97),
    lpReason: null,
    warmingObservedMs: {},
    windows: { '5m': { start: 1_792_674_000, end: 1_792_674_300, buckets: 1, partial: false }, '6h': { start: 1_792_652_700, end: 1_792_674_467, buckets: 72, partial: true } },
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

const best = (address: string, pair: string, score: number, estimated = false): BestLpView => ({
  address,
  family: 'meteora',
  dexName: 'Meteora',
  pair,
  info: 'DLMM · Bin 5 · 0.02%',
  lp: lp(score, { estimated, feeSource: estimated ? 'estimate' : 'native' }),
});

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
  sparkline: [
    [1, 100],
    [2, 101],
    [3, 102],
  ],
  transferFee: { tokenProgram: 'token-2022', hasTransferFee: false, currentBps: 0, maxFee: null, pendingBps: null, pendingEpoch: null, mutable: false, extensions: [], checkedAt: Date.now() },
  bestLpSol: best('P-SOL', 'TTWO / SOL', 60),
  bestLpUsdc: best('P-USDC', 'TTWO / USDC', 97),
  volTvl: 4,
  solPoolVolume: 10_600,
  usdcPoolVolume: 105_000,
  solVolTvl: 0.23,
  usdcVolTvl: 2.2,
  meteora: { usdc: pool('P-USDC', 'TTWO / USDC'), sol: pool('P-SOL', 'TTWO / SOL', { quoteKind: 'SOL', lp: lp(60) }), otherCount: 4 },
  venues: [],
  lpVenues: [],
  links: [
    { label: 'Solscan', url: 'https://solscan.io/token/TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo' },
    { label: 'Solana Explorer', url: 'https://explorer.solana.com/address/TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo' },
    { label: 'GMGN', url: 'https://gmgn.ai/sol/token/TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo' },
  ],
  isNew: false,
  hasNewPool: false,
  underlying: {
    symbol: 'TTWO',
    name: 'Take-Two Interactive Software, Inc.',
    type: 'equity',
    market: 'US',
    marketLabel: 'US',
    currency: 'USD',
    session: 'core',
    sessionLabel: 'US · CORE',
    sessionDate: '2026-10-26',
    reference: { price: 203.84, at: Date.now() - 8_000, kind: 'quote_mid', feed: 'iex', sourceLabel: 'IEX reference', sessionDate: '2026-10-26', isClose: false },
    divergence: { pct: 0.569, kind: 'premium', comparison: 'TOKEN / UNDERLYING', tokenPrice: 205, tokenAt: Date.now() - 5_000 },
    unavailable: null,
    provenance: 'backpack:exchange=US',
  },
  ...overrides,
});

// Meteora selected alone: the single-DEX view with that venue's SOL / USDC tiles (the fixtures are Meteora-only assets).
const card = (tf: '5m' | '1h' | '6h' | '24h', a: AssetListItem) =>
  renderToStaticMarkup(createElement(AssetCard, { a, timeframe: tf, lpReady: true, othersOpen: false, onToggleOthers: () => undefined, dexes: ['meteora'] }));

describe('Markets UI (cards)', () => {
  it('10. the global timeframe control offers 5M/1H/6H/24H; the card shows that timeframe’s change and TOKEN volume', () => {
    const select = renderToStaticMarkup(createElement(TimeframeSelect, { value: '1h', onChange: () => undefined }));
    expect(select).toContain('role="group" aria-label="Timeframe"');
    expect([...select.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((m) => m[1])).toEqual(['5M', '15M', '30M', '1H', '6H', '24H']);
    expect(select.match(/aria-pressed="true"/g)).toHaveLength(1);

    const m5 = card('5m', asset({ volume: 51_000, priceChange: -0.01 }));
    expect(m5).toContain('$51.0k');
    expect(m5).toContain('-0.01%');
    expect(m5).toContain('>5M change<');
    expect(m5).toMatch(/>\s*5M token volume\s*</); // explicit: Jupiter token-level volume, not Meteora pool volume
    expect(m5).not.toMatch(/>5M volume</);
    // The token-volume label carries a tap-friendly explanation naming both windows and both clocks (source vs fetch).
    const sourceAt = Date.UTC(2026, 10, 21, 21, 27, 40);
    const withSource = card('5m', asset({ volume: 518, headlineAt: sourceAt + 140_000, headlineSourceAt: sourceAt }));
    expect(withSource).toContain('role="tooltip"');
    expect(withSource).toContain('Jupiter last updated this token at 21:27:40 UTC, so its rolling 5M window ends there');
    expect(withSource).toContain('Solume fetched it 2m 20s later, at 21:30:00 UTC');
    expect(withSource).toContain('at 5M the last complete 5-minute interval, which ended before the fetch');
    expect(withSource).toContain('a single pool can show more than the token figure over a short window');
    expect(card('1h', asset({ volume: 5_000, headlineAt: sourceAt + 1_000, headlineSourceAt: sourceAt }))).toContain('at 1H the DEX&#x27;s own rolling figure at the pool&#x27;s last refresh'); // apostrophes are HTML-escaped
    expect(withSource).toContain('Neither is adjusted to the other');
    expect(tokenVolumeTip('1h', { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], changeTimeframes: ['5m', '15m', '30m', '1h', '6h', '24h'] }, { headlineAt: null, headlineSourceAt: null }, false)).toBe("1H token volume: Jupiter's figure for the last 1H (Jupiter's rolling window).");
    const d24 = card('24h', asset({ volume: 14_250_000, priceChange: 1.2 }));
    expect(d24).toContain('$14.3m');
    expect(d24).toContain('+1.20%');
    expect(d24).toMatch(/>\s*24H token volume\s*</);
    // Visible pools follow the timeframe too (pool volume 900 at 5m, 200k at 24h); the pool column stays "Volume".
    expect(m5).toContain('>$900<');
    expect(d24).toContain('>$200k<');
    expect(d24).toContain('>Volume<');
    expect(d24).not.toMatch(/Meteora share|Top DEX|gecko/i);
  });

  it('the score matrix: one row per DEX, a SOL and a USDC column, each cell the pool&#39;s score with its fees and TVL and its source pool in the tooltip', () => {
    for (const tf of ['5m', '1h', '6h', '24h'] as const) {
      const html = card(tf, asset());
      expect(html).toContain('class="lp-matrix cols-2"');
      expect(html).toContain(`>${tf.toUpperCase()} LP Score<`);
      expect(html).toContain('>METEORA<');
      // Quote column headers carry the self-hosted SOL (black disc) and USDC marks.
      expect(html).toContain('src="/icons/quote-sol.svg"');
      expect(html).toContain('src="/icons/quote-usdc.svg"');
      expect(html).not.toMatch(/>1H LP<|>24H LP</);
      expect(html).toMatch(/class="lpm-score lp-score lp-t1 ">97</); // USDC
      expect(html).toMatch(/class="lpm-score lp-score lp-t3 ">60</); // SOL
      expect(html).toContain('title="TTWO / USDC · Meteora');
      expect(html).toContain('title="TTWO / SOL · Meteora');
      // Column order: SOL before USDC.
      expect(html.indexOf('>60<')).toBeLessThan(html.indexOf('>97<'));
    }
    expect(card('1h', asset({ bestLpSol: best('P-OTHER', 'TTWO / SOL', 91, true) }))).toContain('≈ 91'); // estimated keeps ≈
    // A quote with no scoreable pool shows — and never borrows the other quote's score.
    const noSol = card('1h', asset({ bestLpSol: null }));
    expect((noSol.match(/class="lpm-cell is-none"/g) ?? []).length).toBe(1);
    expect(noSol).toMatch(/class="lpm-score lp-score lp-t1 ">97</);
    const none = card('1h', asset({ bestLpSol: null, bestLpUsdc: null }));
    expect((none.match(/class="lpm-cell is-none"/g) ?? []).length).toBe(2);
  });

  it('top rows: one per venue and quote, marked by position rather than TOP / BEST chips; venue, quote and pool type on the row; seven columns', () => {
    const html = card('1h', asset());
    expect((html.match(/class="pool-row is-primary"/g) ?? []).length).toBe(2);
    expect(html).not.toMatch(/>Top USDC<|>Top SOL<|>BEST (USDC|SOL)</);
    expect(html).toContain('class="dex-tag dex-meteora"');
    expect(html).toContain('class="pool-quote">USDC<');
    expect(html).toContain('class="pool-quote">SOL<');
    expect(html).toContain('class="pool-detail">DLMM 0.10%<');
    expect(html).toContain('bin step 10'); // in the row tooltip, not the row
    expect(html).not.toContain('in other pools');
    expect(html).toContain('View other pools (4)');
    for (const h of ['Pool', 'Volume', 'Fees', 'TVL', 'LP Score', 'Vol/TVL']) expect(html).toContain(`>${h}<`);
    expect(html).not.toMatch(/>Pool info<|>Updated<|>Liquidity<|>LP Yield<|>Yield<|>Fees\/TVL</); // (the token's own Links row in the details stays)
    // The score matrix names the pool each score comes from, even when it is not a visible row.
    const hidden = card('6h', asset({ bestLpSol: best('P-OTHER', 'TTWO / SOL', 91) }));
    expect(hidden).toContain('title="TTWO / SOL · Meteora');
    expect(hidden).toContain('>91<');
    // Only one pool: only that row.
    const one = card('1h', asset({ meteora: { usdc: pool('P-USDC', 'TTWO / USDC'), sol: null, otherCount: 0 } }));
    expect((one.match(/class="pool-row is-primary"/g) ?? []).length).toBe(1);
    expect(one).not.toContain('class="pool-quote">SOL<');
    expect(one).not.toContain('View other pools');
  });

  it('5M / 6H fees and volume name the exact Meteora interval they cover; 5M is explicitly the last COMPLETE interval, never a rolling one', () => {
    const h6 = card('6h', asset());
    expect(h6).toContain('6H LP fees collected on Meteora between 07:05 and 13:07 UTC (rolling: 72 complete five-minute buckets plus the in-progress one, current to the fetch)');
    expect(h6).toContain('6H volume traded on Meteora between 07:05 and 13:07 UTC (rolling:');
    expect(h6).toContain('Window: rolling 6H to the fetch'); // 6H is current to the fetch: the score tooltip says so
    const m5 = card('5m', asset({ bestLpSol: null, meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { lp: lp(97, { window: { start: 1_792_674_000, end: 1_792_674_300, buckets: 1, partial: false } }) }), sol: null, otherCount: 0 } }));
    expect(m5).toContain('5M LP fees collected on Meteora in the last complete 5-minute interval 13:00–13:05 UTC (ended ');
    expect(m5).toContain('Meteora reports whole 5-minute buckets, so this is not a rolling window ending now');
    expect(m5).toContain('Meteora: the last complete 5-minute interval');
    // The pool row's LP Score tooltip inherits the window semantics of its inputs.
    expect(m5).toContain('Window: the last complete 5-minute interval 13:00–13:05 UTC (ended before the fetch; not a rolling 5 minutes ending now)');
    // The card's score box names the interval at 5M…
    const m5best = card('5m', asset({ bestLpSol: null, bestLpUsdc: { address: 'P-USDC', family: 'meteora', dexName: 'Meteora', pair: 'TTWO / USDC', info: null, lp: lp(97, { window: { start: 1_792_674_000, end: 1_792_674_300, buckets: 1, partial: false } }) } }));
    expect(m5best).toContain('Window: the last complete 5-minute interval 13:00–13:05 UTC (ended before the fetch; not a rolling 5 minutes ending now)');
    // …and a rolling window (6H / 1H / 24H) says so instead.
    expect(card('1h', asset())).toContain('1H LP fees reported by the DEX (rolling 1H to the fetch');
    expect(card('1h', asset())).toContain('Window: rolling 1H to the fetch');
    expect(card('6h', asset({ meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { lp: lp(80, { window: { start: 1_792_652_700, end: 1_792_674_467, buckets: 72, partial: true } }) }), sol: null, otherCount: 0 } }))).toContain(
      'Window: 07:05–13:07 UTC, rolling to the fetch (72 complete five-minute buckets plus the in-progress one)',
    );
    // The block's freshness stamp is data freshness, not the measurement window.
    expect(m5).toContain('Age of the oldest value in these rows');
  });

  it('external links are self-hosted service logos with the exact destination, a tooltip and an accessible name', () => {
    const html = card('1h', asset());
    expect(html).toContain('href="https://app.meteora.ag/dlmm/P-USDC"');
    expect(html).toContain('src="/icons/meteora.svg"');
    expect(html).toContain('aria-label="Open this pool on Meteora"');
    expect(html).toContain('src="/icons/dexscreener.png"');
    expect(html).toContain('title="Pool on DEX Screener"');
    expect(html).toContain('src="/icons/solscan.png"');
    expect(html).toContain('title="Pool account on Solscan"');
    expect(html).toContain('src="/icons/gmgn.svg"');
    expect(html).toContain('title="Token chart on GMGN"');
    expect(html).toContain('src="/icons/solana-explorer.svg"');
    expect(html).toContain('title="Token on Solana Explorer"');
    expect(html).toContain('title="Token on Solscan"');
    expect(html).not.toMatch(/>DEX Screener<|>Solscan<|>GMGN<|>Meteora ↗</); // no repeated text links
    expect(html).toMatch(/<a class="svc-link native-link [^"]*" href="https:\/\/app\.meteora\.ag/);
    expect(html.match(/rel="noopener noreferrer"/g)!.length).toBeGreaterThanOrEqual(11);
    for (const src of Object.values(SERVICE_ICONS)) expect(src).toMatch(/^\/icons\//); // never hot-linked
    // A service without a logo keeps a text link.
    expect(renderToStaticMarkup(createElement(Links, { links: [{ label: 'Birdeye', url: 'https://birdeye.so/x', native: true }] }))).toContain('>Birdeye</a>');
  });

  it('8. change colour follows the DISPLAYED value: green up, red down, amber for anything that reads 0.00%', () => {
    expect(formatPct(0.001)).toBe('0.00%');
    expect(formatPct(-0.004)).toBe('0.00%'); // never "-0.00%"
    expect(formatPct(0.006)).toBe('+0.01%');
    expect(formatPct(-0.35)).toBe('-0.35%');
    expect(formatPct(0)).toBe('0.00%');
    expect(changeClass(0.001)).toBe('flat');
    expect(changeClass(-0.004)).toBe('flat');
    expect(changeClass(0)).toBe('flat');
    expect(changeClass(0.006)).toBe('up');
    expect(changeClass(-0.35)).toBe('down');
    expect(changeClass(null)).toBe('flat');
    expect(card('1h', asset({ priceChange: 0.72 }))).toContain('class="num up">+0.72%<');
    expect(card('1h', asset({ priceChange: -0.72 }))).toContain('class="num down">-0.72%<');
    expect(card('1h', asset({ priceChange: 0.003 }))).toContain('class="num flat">0.00%<');
    expect(card('1h', asset({ priceChange: -0.003 }))).toContain('class="num flat">0.00%<');
  });

  it('9. the price trend sits in a labelled chart box, tied to the timeframe and coloured by its movement', () => {
    const up = card('1h', asset({ priceChange: 0.72 }));
    expect(up).toMatch(/class="trend-box trend-up"/);
    expect(up).toMatch(/Price trend <span class="trend-tf">1H<\/span>/);
    expect(card('6h', asset({ priceChange: -2 }))).toMatch(/class="trend-box trend-down"[^>]*>.*trend-tf">6H</);
    expect(card('24h', asset({ priceChange: 0.001 }))).toMatch(/class="trend-box trend-flat"/);
    // Without a live change the box follows the series itself, by the same rounding rule.
    expect(
      seriesTrend([
        [1, 100],
        [2, 100.0001],
      ]),
    ).toBe('flat');
    expect(
      seriesTrend([
        [1, 100],
        [2, 99],
      ]),
    ).toBe('down');
    expect(renderToStaticMarkup(createElement(TrendBox, { points: [], timeframeLabel: '1H' }))).toContain('Collecting price history');
    expect(
      renderToStaticMarkup(
        createElement(Sparkline, {
          points: [
            [1, 1],
            [2, 2],
          ],
        }),
      ),
    ).toContain('class="spark up"');
  });

  it('underlying divergence: neutral direction colour, sign + PREMIUM / DISCOUNT kept, session-aware risk badge by absolute gap, accessible tooltips; LP Scores untouched', () => {
    const base = asset().underlying;
    const live = (pct: number, kind: 'premium' | 'discount') => asset({ underlying: { ...base, divergence: { ...base.divergence!, pct, kind } } });
    const close = (pct: number, kind: 'premium' | 'discount') =>
      asset({ underlying: { ...base, reference: { ...base.reference!, kind: 'last_close', feed: 'sip_daily', sourceLabel: 'Last close', isClose: true }, session: 'closed', sessionLabel: 'NASDAQ · CLOSED', divergence: { ...base.divergence!, pct, kind, comparison: 'TOKEN / LAST CLOSE' } } });
    const up = card('1h', live(2, 'premium'));
    expect(up).toContain('>+2.00% <span class="under-kind">PREMIUM</span>');
    expect(up).toMatch(/class="num neutral"[^>]*>\+2\.00%/); // not green
    expect(up).not.toMatch(/card-under[^]*class="num up"/);
    expect(up).toContain('>HIGH CONVERGENCE RISK<');
    expect(up).toContain('risk risk-high tone-orange');
    const down = card('1h', live(-2, 'discount'));
    expect(down).toContain('>-2.00% <span class="under-kind">DISCOUNT</span>');
    expect(down).toMatch(/class="num neutral"[^>]*>-2\.00%/); // not red
    expect(down).toContain('>HIGH CONVERGENCE RISK<'); // same severity as +2 %
    expect(down).toContain('risk risk-high tone-orange');
    expect(card('1h', live(0.28, 'premium'))).not.toContain('class="risk');
    expect(card('1h', live(0.7, 'discount'))).toContain('>NOTICEABLE DIVERGENCE<');
    expect(card('1h', live(1.5, 'premium'))).toContain('>ELEVATED CONVERGENCE RISK<');
    expect(card('1h', live(-5, 'discount'))).toContain('risk risk-extreme tone-red">EXTREME DIVERGENCE<');
    // Against the last close: wider bands, "repricing" wording, never "convergence".
    const c2 = card('1h', close(2, 'premium'));
    expect(c2).toContain('>+2.00% <span class="under-kind">PREMIUM</span>');
    expect(c2).toContain('>ELEVATED REPRICING RISK<');
    expect(c2).not.toContain('CONVERGENCE');
    expect(c2).toContain('Token / last close');
    expect(card('1h', close(-0.5, 'discount'))).not.toContain('class="risk');
    expect(card('1h', close(-0.5, 'discount'))).toContain('>-0.50% <span class="under-kind">DISCOUNT</span>');
    expect(card('1h', close(4, 'premium'))).toContain('>HIGH REPRICING RISK<');
    // Tooltips: a keyboard / touch operable button with the explanation in a tooltip-role panel.
    expect(up).toMatch(/<button type="button" class="tip-btn tip-glyph" aria-label="About Token \/ underlying" aria-describedby="[^"]+" aria-expanded="false">/);
    expect(up).toContain('role="tooltip"');
    expect(up).toContain('Premium means the token is trading above the underlying reference price. Discount means it is trading below. This does not predict which price will move');
    expect(up).toContain('Larger gaps may increase the risk of rapid repricing');
    expect(c2).toContain('When the underlying market is closed, the comparison uses its last available closing price.');
    expect(c2).toContain('the gap may reflect new information, thin on-chain liquidity or temporary dislocation');
    expect(up).toMatch(/<button type="button" class="tip-btn tip-badge" aria-describedby="[^"]+" aria-expanded="false"><span class="risk/);
    // The badge changes nothing else on the card: LP Scores and the pool rows are byte-identical with and without a gap.
    const strip = (html: string) => html.replace(/<dl class="card-under[^]*?<\/dl>/, '');
    expect(strip(card('1h', live(5, 'premium')))).toBe(strip(card('1h', live(0.01, 'premium'))));
    expect(card('1h', live(5, 'premium'))).toMatch(/class="lp-score lp-t1 ">97</);
  });

  it('token details and a collapsed verification toggle; the card is three sections (overview, ranges + details, pools)', () => {
    const html = card('1h', asset());
    // (React hoists image preloads ahead of the article.)
    expect(html).toMatch(/<article class="card" aria-label="[^"]*"><div class="card-top"><div class="card-id">/);
    expect(html).toMatch(/<div class="card-figs"><dl class="card-market">[^]*<\/dl><dl class="card-under[^]*<\/dl><\/div><div class="card-lp">/);
    expect(html).toContain('</div><div class="card-mid"><span class="card-cap" aria-hidden="true">1H high / low</span><dl class="card-ranges" aria-label="1H highs and lows"><div class="hl hl-onchain">');
    expect(html).toMatch(/<div class="hl hl-market">[^]*<\/dl><div class="card-spark">/);
    expect(html).toMatch(/<div class="card-meta"><dl class="card-details"><div><dt>Issuer<\/dt>/);
    expect(html).toMatch(/<\/dl><button type="button" class="row-toggle ver-toggle"/);
    expect(html.match(/class="hl /g)).toHaveLength(2);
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

  it('15. a late or failing refresh keeps the last valid values on screen, marked stale; pool values are withdrawn after 15 minutes', () => {
    const late = Date.now() - 4 * 60_000;
    const html = card('1h', asset({ headlineAt: late, headlineStatus: 'stale', headlineFreshUntil: late + 210_000, meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { liveAt: Date.now() - 61_000 }), sol: null, otherCount: 0 } }));
    expect(html).toContain('$205'); // the last valid token price…
    expect(html).toContain('is-stale'); // …marked stale…
    expect(html).toContain('Stale: the last successful Jupiter refresh was at'); // …with its fetch time
    expect(html).toContain('>$20.0k<'); // the pool's last valid 1H volume
    const gone = card('1h', asset({ meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { liveAt: Date.now() - 16 * 60_000 }), sol: null, otherCount: 0 } }));
    expect(gone).not.toContain('>$20.0k<');
    const none = card('1h', asset({ headlineAt: null, headlineStatus: 'refreshing' }));
    expect(none).not.toContain('$205');
    const fresh = card('1h', asset({ headlineAt: Date.now() - 59_000, meteora: { usdc: pool('P-USDC', 'TTWO / USDC', { liveAt: Date.now() - 59_000 }), sol: null, otherCount: 0 } }));
    expect(fresh).toContain('$205');
    expect(fresh).toContain('>$20.0k<');
    expect(fresh).not.toContain('is-stale');
  });

  it('header indicator: "Live · 23s" only while every visible part is ≤ 60 s; "Stale" while a refresh is late or failing; otherwise "Updating…" (values stay on screen)', () => {
    const now = 1_000_000_000;
    expect(liveLabel([{ oldestAt: now - 23_000, refreshing: false }, { oldestAt: now - 5_000, refreshing: false }], now)).toEqual({ live: true, label: 'Live · 23s', failing: null });
    expect(liveLabel([{ oldestAt: now - 61_000, refreshing: false }], now)).toEqual({ live: false, label: 'Stale · 61s', failing: null });
    expect(liveLabel([{ oldestAt: now - 5_000, refreshing: false, stale: true }], now)).toEqual({ live: false, label: 'Stale', failing: null });
    expect(liveLabel([{ oldestAt: now - 5_000, refreshing: true }], now).label).toBe('Updating…');
    expect(liveLabel([{ oldestAt: null, refreshing: false }], now).label).toBe('Updating…');
    // Fetch freshness vs measurement window: at 5M the indicator also names the complete interval the pools measure.
    expect(windowLabel([{ oldestAt: now - 5_000, refreshing: false, window: { label: '5M pools', start: 1_792_674_000, end: 1_792_674_300 } }])).toBe('5M pools measure 13:00–13:05 UTC');
    expect(windowLabel([{ oldestAt: now - 5_000, refreshing: false }])).toBeNull();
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

describe('About page and site chrome', () => {
  const about = renderToStaticMarkup(createElement(AboutPage));
  const text = about.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');

  it('semantic headings: one h1, one h2 per section in reading order, h3 sub-topics; a searchable FAQ of native disclosure elements', () => {
    expect((about.match(/<h1/g) ?? []).length).toBe(1);
    const h2s = [...about.matchAll(/<h2 id="about-[a-z]+">([^<]+)<\/h2>/g)].map((m) => m[1]);
    expect(h2s).toEqual(['What is Solume?', 'Understanding the dashboard', 'Data sources', 'Timeframes and availability', 'Freshness and accuracy', 'Risks and limitations', 'FAQ']);
    expect((about.match(/<section class="about-section" aria-labelledby="about-/g) ?? []).length).toBe(7);
    const h3s = [...about.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
    expect(h3s).toEqual(['Asset overview', 'Highs and lows', 'LP Score', 'Pool table', 'Labels, badges, verification and the toolbar', 'Display currency (USD / SOL)', 'Summary tiles', 'General', 'Data and timeframes', 'Liquidity pools', 'Verification and coverage']);
    // Tables carry a caption and column headers; cells carry their column name for the phone layout.
    expect(about.match(/<table class="about-table about-table-[a-z]+"><caption>/g)).toHaveLength(3);
    expect(about).toContain('<th scope="col">5M</th>');
    expect(about).toMatch(/<td data-label="5M">/);
    // The FAQ: every entry is a details/summary pair, keyboard-operable without script; the search box is labelled.
    const faq = (about.match(/<details class="faq-item"><summary>/g) ?? []).length;
    expect(faq).toBeGreaterThanOrEqual(36);
    expect(about).toContain('<span class="ctl-label">Search the FAQ</span><input type="search"');
    expect(text).toContain(`${faq} questions`);
  });

  it('the required FAQ questions are all present', () => {
    for (const q of [
      'What is Solume?', 'Is Solume free?', 'Can I trade or provide liquidity directly through Solume?', 'Which DEXes does Solume track?', 'What are tokenised stocks?', 'Are tokenised stocks the same as owning shares?',
      'Why are some values missing on the 15-minute and 30-minute timeframes?', 'Why do some metrics show a dash (—)?', 'Why is the token price different from the underlying stock price?', 'Why does the underlying price sometimes stop updating?', 'Why do prices change when the US stock market is closed?', 'What does SAMPLED mean next to the on-chain high / low?', 'Why are on-chain highs/lows different from Nasdaq highs/lows?', 'Why do some assets have no underlying price?', 'How frequently does Solume update?', 'What does the Live indicator mean?', 'Why does manually refreshing not always change the values?',
      'What is Meteora DLMM?', 'What is DAMM v2?', 'What is the difference between SOL and USDC pools?', 'What does LP Score mean?', 'How is LP Score calculated?', 'What do pool fees represent?', 'What is the fee-efficiency input of the LP Score (fees ÷ TVL)?', 'Why can a pool show high volume but relatively low TVL?', 'Does a high LP Score mean a pool is safe?', 'Can I lose money providing liquidity?',
      'What does “Issuer” verified mean?', 'What does “Independent” mean?', 'What is a transfer fee?', 'Why are some assets marked private or pre-IPO?', 'Why is an asset or pool missing?', 'Where does Solume obtain its data?',
    ]) expect(about, q).toContain(`<summary>${q}</summary>`);
  });

  it('data sources carry the Jupiter attribution', () => {
    expect(about).toContain('Powered by <a href="https://jup.ag/"');
  });

  it('LP Score: a relative ranking with the 45 / 20 / 25 / 10 weights and the 20-pool minimum population, 0–100, no promise of profit, independent SOL / USDC scores, fees outside the score', () => {
    expect(text).toContain('comparison of observed pool activity , not a predicted return or a recommendation');
    expect(text).toContain('a high score is no guide to future results');
    expect(text).not.toMatch(/opportunity ranking/i);
    expect(text).toContain('pools that generate more LP fees and trading activity relative to the liquidity competing for those fees generally rank more highly');
    expect(text).toContain('fee efficiency (45 %), trading volume relative to liquidity (20 %), absolute LP fees earned (25 %) and absolute volume (10 %)');
    expect(text).toContain('A score is published only when at least 20 pools of that DEX traded in the selected timeframe');
    expect(text).toContain('0 – 100');
    expect(text).toContain('at least $100 of liquidity');
    // The fee-efficiency ratio is documented as an LP Score input (not a column): Solume's own, non-annualised, on total TVL.
    expect(text).toContain('LP fees for the selected timeframe ÷ current TVL, as a percentage');
    expect(text).toContain('That ratio is not shown as a column');
    expect(text).toContain('not annualised');
    expect(text).toContain('not the liquidity in the active bins');
    expect(about).not.toContain('<dt>Fees/TVL</dt>');
    // Timeframe availability is stated from the implementation: no token window at 15M / 30M, bucketed pool windows.
    expect(text).toContain('reports 5M, 1H, 6H and 24H windows only');
    expect(text).toContain('the last 1, 3 and 6 complete buckets');
    // Data sources name the real providers and nothing dormant as active.
    for (const s of ['Jupiter Tokens API', 'Meteora data API', 'Alpaca Markets', 'Solana RPC', 'xStocks (Backed)', 'Backpack', 'Ondo', 'Superstate', 'PreStocks', 'tokens.xyz', 'RWA Sonar']) expect(text).toContain(s);
    expect(about).not.toMatch(/GMGN[^<]*(data source|provider)/);
    expect(about).toContain('switched off and is never blended in');
  });

  it('no footer: the card has no footer element and no old footer wording appears in the card or About', () => {
    const card = renderToStaticMarkup(createElement(AssetCard, { a: asset(), timeframe: '1h', lpReady: true, othersOpen: false, onToggleOthers: () => undefined }));
    for (const html of [card, about]) {
      expect(html).not.toContain('<footer');
      expect(html).not.toMatch(/Read-only market discovery|not investment advice|Support Solume|Live = refreshed/);
    }
  });
});
