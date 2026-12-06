/**
 * The liquid-glass interface: the floating header with the supplied brand assets and the pill navigation, the summary
 * tiles above the scanner (figures from the list response only), and the stylesheet's glass foundation (tokens, the
 * blur fallback, the phone bottom bar, reduced motion).
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MarketStatusResponse, MarketStatusView } from '../src/shared/underlying';
import { SiteHeader, StatusPill } from '../src/frontend/App';
import { reportLive, windowParts } from '../src/frontend/lib/live';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { MarketStripView } from '../src/frontend/components/MarketStrip';
import { SOCIAL, SocialLinks } from '../src/frontend/components/SocialLinks';
import { DexesProvider, TokenMarketProvider, tokenMarketView } from '../src/frontend/lib/dexes';

const styles = String(env.TEST_STYLES);
const rule = (selector: string) => {
  const i = styles.indexOf(`\n${selector} {`);
  return i < 0 ? '' : styles.slice(i, styles.indexOf('\n}', i));
};

describe('header: floating glass bar, supplied brand assets, pill navigation', () => {
  const html = renderToStaticMarkup(createElement(SiteHeader, { path: '/', status: null }));

  it('shows the supplied symbol and the white wordmark as images (never a redrawn mark), inside the glass bar', () => {
    expect(html).toContain('<header class="header"><div class="header-bar">');
    expect(html).toMatch(/<img class="brand-mark" src="\/brand\/solume-symbol-128\.png" alt="" width="28" height="28"/);
    expect(html).toMatch(/<img class="brand-word" src="\/brand\/solume-wordmark-white-80\.png" alt="Solume"/);
    expect(html).not.toContain('solume-mark.png');
    expect(html).not.toContain('solume-wordmark.svg');
    // No tagline beside the logo.
    expect(html).not.toContain('tagline');
    expect(html).toMatch(/<\/a><\/div>/);
  });

  it('navigates with icon pills: Markets, About, Support — the nav sits beside the bar, not inside the blurred one', () => {
    expect(html).toMatch(/<\/div><nav class="nav" aria-label="Main">/);
    expect(html).toMatch(/<a href="\/" class="active" aria-current="page"><svg class="icon"[^>]*><path d="M4 20V10[^"]*"><\/path><\/svg><span class="nav-label">Markets<\/span><\/a>/);
    expect(html).toMatch(/<a href="\/about"><svg class="icon"[^>]*>.*?<span class="nav-label">About<\/span><\/a>/);
    expect(html).toMatch(/<a href="\/support" class="nav-support" title="Like Solume\? Buy me a coffee"><svg class="icon heart"[^>]*>.*?<span class="nav-label">Support<\/span><\/a>/);
    expect(html.match(/class="nav-label"/g)).toHaveLength(3);
  });
});

describe('summary tiles: four glass cards from the list response and the market status', () => {
  const now = 1_793_000_000_000;
  const markets: MarketStatusResponse = {
    generatedAt: now,
    markets: [{ id: 'XNYS', city: 'New York', exchange: 'NYSE', timeZone: 'America/New_York', phase: 'open', phaseLabel: 'OPEN', note: null, nextChangeAt: null, source: 'alpaca' }],
    us: { session: 'core', label: 'US · OPEN', date: '2026-10-26', source: 'alpaca' },
  };
  const render = (props: Partial<Parameters<typeof SummaryCards>[0]> = {}) =>
    renderToStaticMarkup(
      createElement(
        TokenMarketProvider,
        { value: tokenMarketView('jupiter') },
        createElement(DexesProvider, { value: ['meteora'] }, createElement(SummaryCards, { stats: { total: 199, totalVolume: 348_000, liveCount: 150 }, timeframe: '5m', narrowed: null, includeAll: false, minFees: 0, markets, now, ...props })),
      ),
    );

  it('asset count, timeframe token volume, live count and the US market session — every value traceable, its meaning in the tooltip', () => {
    const html = render();
    expect(html.match(/class="summary-card/g)).toHaveLength(4);
    expect(html).toContain('<span class="summary-label">Assets</span><span class="summary-value">199</span><span class="summary-sub">all tracked pools</span>');
    expect(html).toContain('<span class="summary-label">5M token volume</span><span class="summary-value">$348k</span><span class="summary-sub">Jupiter · 150 assets</span>');
    expect(html).toContain('<span class="summary-label">Live now</span><span class="summary-value">150</span><span class="summary-sub">of 199 assets refreshed</span>');
    expect(html).toContain('<span class="summary-label">US markets</span><span class="summary-value is-up">OPEN</span>');
    expect(html).toMatch(/<span class="summary-sub"><span class="mkt-dot is-open" aria-hidden="true"><\/span>NYSE \/ NASDAQ · \d\d:\d\d ET<\/span>/);
    expect(html).toContain('title="US stock market session — NYSE / NASDAQ (America/New_York): OPEN · Alpaca trading calendar.');
    expect(html).toContain('title="Assets with at least one eligible pool on Meteora quoted in SOL or USDC."');
    expect(html).toContain('title="Sum of the current Jupiter token-level volume for the selected timeframe over 150 assets');
    expect(html).toContain('Alpaca trading calendar');
    // The session tile's icon is a clock, not a globe.
    expect(html).toContain('<span class="summary-label">US markets</span>');
    expect(html).toMatch(/<path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 7v5\.5l3\.5 2"/);
    expect(html).not.toMatch(/M12 2c3 3\.5 3 16\.5 0 20/);
  });

  it('a window the token-market source has no figure for, and a page not yet loaded, show a dash — never a placeholder number', () => {
    expect(render({ timeframe: '15m' })).toContain('<span class="summary-label">15M token volume</span><span class="summary-value">—</span><span class="summary-sub">not available at this window</span>');
    const loading = render({ stats: null, markets: null });
    expect(loading.match(/class="summary-value[^"]*">—</g)).toHaveLength(4);
    expect(loading).toContain('market status loading');
  });

  it('names the selection and the fee floor in the asset tooltip', () => {
    const html = render({ narrowed: 'Meteora · USDC', includeAll: true, minFees: 10, timeframe: '1h' });
    expect(html).toContain('<span class="summary-sub">Meteora · USDC</span>');
    expect(html).toContain('matching the selection (Meteora · USDC), plus assets without a matching pool, with at least $10 of 1H LP fees.');
  });
});

describe('stylesheet: the glass foundation', () => {
  it('declares the midnight-navy canvas, the glass tokens and Inter as the interface face', () => {
    const root = rule(':root');
    for (const token of ['--bg: #070b1e', '--glass:', '--glass-strong:', '--glass-line:', '--glass-edge:', '--blur: 24px', '--r-lg: 20px', '--r-full: 999px', "--sans: 'Inter'"]) expect(root).toContain(token);
  });

  it('blurs only the floating sheets — on a layer behind them — with an opaque fallback where backdrop-filter is unsupported; cards never blur', () => {
    const layer = rule('.header-bar::before,\n.toolbar::before');
    for (const d of ['position: absolute', 'inset: 0', 'z-index: -1', 'border-radius: inherit', 'var(--glass-bar)', 'backdrop-filter: blur(var(--blur)) saturate(150%)']) expect(layer).toContain(d);
    // The bars themselves never filter: a filtered bar would contain the phone's fixed sheets.
    const bars = rule('.header-bar,\n.toolbar');
    expect(bars).toContain('background: transparent');
    expect(bars).not.toContain('backdrop-filter');
    expect(styles).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{[^}]*background: var\(--glass-panel\)/);
    expect(rule('.card')).not.toContain('backdrop-filter');
    expect(rule('.popover')).not.toContain('backdrop-filter');
    expect(rule('.popover')).toContain('background: var(--glass-panel)');
    expect(rule('.card')).toContain('border-radius: var(--r-lg)');
  });

  it('paints the ambient light once, on a fixed layer under everything', () => {
    const ambient = rule('.app::before');
    expect(ambient).toContain('position: fixed');
    expect(ambient).toContain('z-index: -1');
    expect(ambient).toContain('pointer-events: none');
    expect(ambient).toMatch(/radial-gradient\([^)]*rgba\(34, 211, 238/);
    expect(ambient).toMatch(/radial-gradient\([^)]*rgba\(139, 92, 246/);
  });

  it('centres the pill nav over the bar on wide screens and docks it as a fixed bottom bar with safe-area padding on phones', () => {
    expect(rule('.nav')).toContain('position: absolute');
    const phone = styles.slice(styles.indexOf('Phones: two-row header'));
    expect(phone).toMatch(/\n {2}\.nav \{\n(?:.*\n)*? {4}position: fixed;/);
    expect(phone).toMatch(/\n {2}\.nav \{\n(?:.*\n)*? {4}bottom: calc\(12px \+ env\(safe-area-inset-bottom\)\);/);
    expect(phone).toMatch(/\n {2}main \{\n {4}padding-bottom: calc\(76px \+ env\(safe-area-inset-bottom\)\);/);
    expect(phone).toMatch(/\n {2}\.summary \{\n {4}grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
    // The sheets are fixed to the viewport: the phone toolbar must not blur (a backdrop-filter ancestor would contain them),
    // the header scrolls away, and the sticky scanner bar (the sheets' stacking context) sits above the bottom bar.
    expect(phone).toMatch(/\n {2}\.toolbar \{\n {4}position: static;\n {2}\}/);
    expect(phone).toMatch(/\n {2}\.sort-menu \.popover,\n {2}\.filters-menu \.popover \{\n {4}left: 0;\n {4}right: 0;/);
    expect(phone).toMatch(/\n {2}\.header \{\n {4}position: static;/);
    expect(phone).toMatch(/\n {2}\.scanner-bar \{\n {4}position: sticky;\n {4}top: env\(safe-area-inset-top, 0px\);\n {4}z-index: calc\(var\(--z-nav\) \+ 1\);/);
  });

  it('honours reduced motion', () => {
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\n {2}\*,\n {2}\*::before,\n {2}\*::after \{\n {4}transition: none !important;/);
  });
});

describe('refinements: opaque sticky bars, the refresh pill, high / low lines, the logo ring, no toolbar statistics', () => {
  it('the two sticky bars are one layered glass (the same tint, blur and highlight) on every width; the header band itself stays transparent', () => {
    expect(rule(':root')).toContain('--glass-bar: rgba(9, 13, 36, 0.82)');
    expect(rule('.header-bar::before,\n.toolbar::before')).toMatch(/background:\n {4}linear-gradient\(180deg, rgba\(255, 255, 255, 0\.075\)[^\n]*\n {4}var\(--glass-bar\);/);
    // No full-width band behind the pill, scrolled or not: the glass is the rounded pill alone.
    expect(styles).not.toContain('is-scrolled');
    expect(rule('.header')).not.toMatch(/background|backdrop-filter/);
    const phone = styles.slice(styles.indexOf('Phones: two-row header'));
    expect(phone).toMatch(/\n {2}\.toolbar \{\n {4}position: static;\n {2}\}/);
    expect(phone).toMatch(/\n {2}\.nav \{\n(?:.*\n)*? {4}background: var\(--glass-strong\);/);
  });

  it('the Live pill is a button that refreshes the page\'s requests: live state, accessible name, the refresh glyph', () => {
    const now = Date.now();
    reportLive('glass-test', { oldestAt: now - 5_400, refreshing: false });
    try {
      const html = renderToStaticMarkup(createElement(StatusPill));
      expect(html).toMatch(/^<button type="button" class="status-pill is-live" aria-label="Live · 5s\. Refresh the market data now" title="Press to fetch the current figures now/);
      expect(html).toContain('<span class="pill-label">Live · 5s</span>');
      expect(html).toMatch(/<svg class="icon pill-refresh"/);
    } finally {
      reportLive('glass-test', null);
    }
    expect(renderToStaticMarkup(createElement(StatusPill))).toBe('');
    expect(rule('.status-pill')).toContain('cursor: pointer');
    expect(rule('.status-pill.is-busy .pill-refresh')).toContain('animation: spin');
    expect(styles).toMatch(/prefers-reduced-motion: reduce\) \{[^]*?\.status-pill\.is-busy \.pill-refresh \{\n {4}animation: none;/);
  });

  it('high / low: two compact lines on the ranges row of section B, H cyan and L violet; the old block is gone', () => {
    const hl = rule('.hl');
    for (const d of ['display: flex', 'min-width: 0', 'cursor: help']) expect(hl).toContain(d);
    expect(hl).not.toContain('grid-column');
    expect(rule('.hl .hl-high')).toContain('color: var(--cyan)');
    expect(rule('.hl .hl-low')).toContain('color: var(--violet)');
    expect(rule('.card-figs,\n.card-ranges')).toContain('grid-template-columns: minmax(0, 3fr) minmax(0, 4fr)');
    expect(styles).not.toContain('.card-range ');
    expect(styles).not.toContain('.market-stats');
  });

  it('the card logo sits in a Solana-gradient ring with a dark gap, the artwork untouched', () => {
    const ring = rule('.token-ring');
    for (const d of ['width: 44px', 'padding: 2px', 'border: 2px solid transparent', 'linear-gradient(var(--ring-gap), var(--ring-gap)) padding-box', '#9945ff', '#14f195', 'border-box']) expect(ring).toContain(d);
    expect(rule('.token-icon-lg')).toContain('width: 36px');
  });
});

describe('mobile refinements: seven pool columns, the two-line Live pill, the iPhone safe area, the Quote chip', () => {
  it('the pool table has exactly seven tracks at every width — no track left from the removed Fees/TVL column, room for the four link icons', () => {
    expect(rule('.pool-row')).toContain('grid-template-columns: minmax(250px, 2fr) 84px 76px 84px 132px 66px 124px');
    expect(styles.match(/\n\.pool-row \{/g)).toHaveLength(1); // one base definition, nothing overriding it later
    expect(styles).toMatch(/max-width: 1280px\) \{\n {2}\.pool-row \{\n {4}grid-template-columns: minmax\(200px, 1\.6fr\) 76px 64px 76px 100px 60px 118px;/);
    expect(styles).toMatch(/\.pool-row \{\n {4}grid-template-columns: repeat\(5, minmax\(0, 1fr\)\) 118px;\n {4}grid-template-areas:\n {6}'pair pair pair pair pair links'\n {6}'vol fees tvl score turn turn';/);
  });

  it('the Live pill: a status line plus the measurement window; phones stack them as "5M pools · 13:00–13:05 UTC"', () => {
    const now = Date.now();
    const window = { label: '5M pools', start: 1_792_674_000, end: 1_792_674_300 };
    reportLive('mobile-test', { oldestAt: now - 5_400, refreshing: false, window });
    try {
      const html = renderToStaticMarkup(createElement(StatusPill));
      expect(html).toContain('<span class="pill-main"><span class="dot"></span><span class="pill-label">Live · 5s</span><svg class="icon pill-refresh"');
      expect(html).toContain('<span class="pill-window"><span class="pill-sep"> · </span>5M pools<span class="pill-desk"> measure </span><span class="pill-phone"> · </span>13:00–13:05 UTC</span>');
    } finally {
      reportLive('mobile-test', null);
    }
    expect(windowParts([{ oldestAt: now, refreshing: false, window }])).toEqual({ what: '5M pools', when: '13:00–13:05 UTC' });
    expect(rule('.status-pill .pill-phone')).toContain('display: none');
    const phone = styles.slice(styles.indexOf('Phones: two-row header'));
    expect(phone).toMatch(/\n {2}\.status-pill \{\n {4}display: inline-grid;/);
    expect(phone).toMatch(/\n {2}\.status-pill \.pill-window \{\n {4}display: block;/);
    expect(phone).toMatch(/\n {2}\.status-pill \.pill-sep,\n {2}\.status-pill \.pill-desk \{\n {4}display: none;/);
    expect(phone).toMatch(/\n {2}\.status-pill \.pill-phone \{\n {4}display: inline;/);
  });

  it('iPhone: the sticky scanner bar starts below the safe area, a fixed band covers the status-bar strip, the phone glass blurs less', () => {
    const phone = styles.slice(styles.indexOf('Phones: two-row header'));
    expect(phone).toMatch(/\n {2}\.app::after \{\n(?:.*\n)*? {4}height: env\(safe-area-inset-top, 0px\);\n {4}z-index: calc\(var\(--z-nav\) \+ 3\);/);
    expect(phone).toMatch(/\n {2}\.toolbar::before,\n {2}\.nav \{\n {4}backdrop-filter: blur\(14px\) saturate\(130%\);/);
    expect(phone).toMatch(/\n {2}\.header \{\n {4}position: static;\n {4}padding-top: calc\(8px \+ env\(safe-area-inset-top\)\);/);
  });

  it('phones: the Quote chip opens a small anchored popover (no scrim, not a sheet); sort and filters stay sheets', () => {
    const phone = styles.slice(styles.indexOf('Phones: two-row header'));
    expect(phone).toMatch(/\n {2}\.selection-menu \.popover-scrim \{\n {4}display: none;/);
    expect(phone).toMatch(/\n {2}\.selection-menu \.popover \{\n {4}position: absolute;\n {4}top: calc\(100% \+ 6px\);/);
    expect(phone).toMatch(/\n {2}\.selection-chip \{\n {4}flex: 0 0 auto;/);
    expect(phone).toMatch(/\n {2}\.quote-mark\.is-on \.seg-mark \{\n {4}opacity: 1;/);
  });
});

describe('intermediate widths (unfolded foldables, portrait tablets): one layout per CSS viewport width', () => {
  it('every grid-template-areas template is valid: each row names the same number of columns (an uneven template is ignored and stacks every cell)', () => {
    const templates = [...styles.matchAll(/grid-template-areas:\s*((?:'[^']*'\s*)+);/g)];
    expect(templates.length).toBeGreaterThan(10);
    for (const m of templates) {
      const rows = [...m[1]!.matchAll(/'([^']*)'/g)].map((r) => r[1]!.trim().split(/\s+/).length);
      expect(new Set(rows).size, m[0]).toBe(1);
    }
  });

  it('the compact chrome applies up to 960 px (not only phones): static header, bottom nav, sticky scanner bar, Quote chip, sheets', () => {
    const at = styles.indexOf('Compact chrome up to 960 px');
    expect(at).toBeGreaterThan(0);
    const block = styles.slice(styles.indexOf('@media (max-width: 960px) {', at), styles.indexOf('\n}\n', at));
    for (const s of ['\n  .header {\n    position: static;', '\n  .nav {\n    position: fixed;', '\n  .scanner-bar {\n    position: sticky;', '\n  .inline-only {\n    display: none !important;', '\n  .phone-only {\n    display: inline-flex !important;', '\n  .selection-menu .popover {\n    position: absolute;', '\n  .popover {\n    position: fixed;', '\n  .toolbar {\n    position: static;', '\n  .app::after {']) expect(block, s).toContain(s);
    // Phone-only density stays at 760: the gutter, the hero and the market strip as a scrolling line.
    const phoneAt = styles.indexOf('Phones: denser type');
    const phone = styles.slice(styles.indexOf('@media (max-width: 760px) {', phoneAt), styles.indexOf('\n}\n', phoneAt));
    for (const s of ['\n  :root {\n    --gutter: 12px;', '\n  .hero h1 {', '\n  .market-strip {\n    flex-wrap: nowrap;']) expect(phone, s).toContain(s);
    expect(block).not.toContain('--gutter: 12px');
  });

  it('up to 1100 px: two summary columns with wrapping supporting text, and the two-line Live pill', () => {
    const at = styles.indexOf('@media (max-width: 1100px) {');
    expect(at).toBeGreaterThan(0);
    const block = styles.slice(at, styles.indexOf('\n}\n', at));
    expect(block).toContain('\n  .summary {\n    grid-template-columns: repeat(2, minmax(0, 1fr));');
    expect(block).toContain('\n  .summary-sub {\n    white-space: normal;');
    expect(block).toContain('\n  .status-pill {\n    display: inline-grid;');
  });
});

describe('card figures, the market ticker, the strip spacing and the scrolled ring', () => {
  it('up to 1360 px the six figures form one three-column grid (two below 480 px); the desktop groups are untouched', () => {
    expect(rule('.card-market')).toContain('grid-template-columns: 1fr 1fr 1.4fr');
    expect(rule('.card-under')).toContain('grid-template-columns: 1.33fr 1.5fr 1fr');
    const at = styles.indexOf('@media (max-width: 1360px) {');
    const mid = styles.slice(at, styles.indexOf('\n}\n', at));
    expect(mid).toContain('\n  .card-figs {\n    grid-template-columns: repeat(3, minmax(0, 1fr));');
    expect(mid).toContain('\n  .card-market,\n  .card-under {\n    display: contents;');
    const narrow = styles.indexOf('@media (max-width: 480px) {');
    const phone = styles.slice(narrow, styles.indexOf('\n}\n', narrow));
    expect(phone).toContain('\n  .card-figs {\n    grid-template-columns: repeat(2, minmax(0, 1fr));');
    // 481–760 px: three columns from the phone block; the density block lays the market cell out like the others.
    const phoneAt = styles.indexOf('Phones: denser type');
    const phoneBlock = styles.slice(styles.indexOf('@media (max-width: 760px) {', phoneAt), styles.indexOf('\n}\n', phoneAt));
    expect(phoneBlock).toContain('\n  .card-figs {\n    grid-template-columns: repeat(3, minmax(0, 1fr));');
    expect(phoneBlock).toContain('\n  .card-market,\n  .card-under {\n    display: contents;');
    const denseAt = styles.indexOf('Phones: denser cards');
    const dense = styles.slice(styles.indexOf('@media (max-width: 760px) {', denseAt), styles.indexOf('\n}\n', denseAt));
    expect(dense).toContain('\n  .card-under .under-market {\n    display: flex;\n    flex-direction: column;');
    expect(styles).not.toContain('grid-column: 1 / -1');
  });

  it('the market strip is one list on one line with an aria-hidden copy for the loop; the loop moves by one set, pauses on hover / touch / focus, and stands still under reduced motion', () => {
    const now = 1_793_000_000_000;
    const markets: MarketStatusView[] = [
      { id: 'XNYS', city: 'New York', exchange: 'NYSE', timeZone: 'America/New_York', phase: 'open', phaseLabel: 'OPEN', note: null, nextChangeAt: null, source: 'alpaca' },
      { id: 'XLON', city: 'London', exchange: 'LSE', timeZone: 'Europe/London', phase: 'closed', phaseLabel: 'CLOSED', note: null, nextChangeAt: null, source: 'calendar' },
    ];
    const html = renderToStaticMarkup(createElement(MarketStripView, { markets, now }));
    expect(html).toMatch(/^<div class="market-strip" tabindex="0"><div class="strip-track"><div class="strip-set" role="list" aria-label="Global market status"><span role="listitem" class="mkt is-open" title="/);
    expect(html.match(/role="listitem"/g)).toHaveLength(2); // the copy carries no list semantics…
    expect(html).toMatch(/<div class="strip-set strip-copy" aria-hidden="true"><span class="mkt is-open"><span class="mkt-city">New York<\/span>/); // …and no titles
    expect(rule('.market-strip')).toContain('overflow: hidden');
    expect(rule('.market-strip')).not.toContain('flex-wrap: wrap');
    expect(rule('.strip-track,\n.strip-set')).toContain('white-space: nowrap');
    expect(rule('.strip-copy')).toContain('display: none');
    expect(rule('.market-strip.is-marquee .strip-track')).toContain('animation: strip-scroll var(--strip-dur, 40s) linear infinite');
    expect(rule('.market-strip:hover .strip-track,\n.market-strip:focus-within .strip-track,\n.market-strip.is-held .strip-track')).toContain('animation-play-state: paused');
    expect(styles).toMatch(/@keyframes strip-scroll \{\n {2}from \{\n {4}transform: translateX\(0\);\n {2}\}\n {2}to \{\n {4}transform: translateX\(calc\(-1 \* var\(--strip-shift, 0px\)\)\);/);
    expect(styles).toMatch(/prefers-reduced-motion: reduce\) \{\n {2}\.market-strip\.is-marquee \.strip-track \{\n {4}animation: none;/);
  });

  it('12 px between the toolbar and the strip at every width (the phone full-bleed rule keeps the top margin)', () => {
    expect(rule('.market-strip')).toContain('margin: var(--sp-5) 0 0');
    expect(rule(':root')).toContain('--sp-5: 12px');
    const phoneAt = styles.indexOf('Phones: denser type');
    const phone = styles.slice(styles.indexOf('@media (max-width: 760px) {', phoneAt), styles.indexOf('\n}\n', phoneAt));
    expect(phone).toContain('\n  .market-strip {\n    flex-wrap: nowrap;\n    overflow-x: auto;\n    scrollbar-width: none;\n    margin: var(--sp-5) calc(-1 * var(--gutter)) var(--sp-2);');
  });

  it('scrolled: a masked 1 px gradient ring fades in on the sticky bars (header + scanner bar on desktop, bottom nav in the compact chrome), no layout change', () => {
    const ring = rule('.header-bar::after,\n.scanner-bar::after,\n.nav::after');
    for (const d of ["content: ''", 'position: absolute', 'inset: -1px', 'padding: 1px', 'pointer-events: none', 'mask-composite: exclude', 'opacity: 0', 'transition: opacity var(--dur) var(--ease)', 'linear-gradient(120deg, rgba(20, 241, 149, 0.7), rgba(79, 157, 245, 0.7) 50%, rgba(153, 69, 255, 0.7))']) expect(ring).toContain(d);
    expect(rule('html[data-scrolled] .header-bar::after,\nhtml[data-scrolled] .scanner-bar::after')).toContain('opacity: 1');
    const at = styles.indexOf('Compact chrome up to 960 px');
    const compact = styles.slice(styles.indexOf('@media (max-width: 960px) {', at), styles.indexOf('\n}\n', at));
    expect(compact).toContain('\n  html[data-scrolled] .nav::after {\n    opacity: 1;');
    expect(compact).toContain('\n  html[data-scrolled] .header-bar::after {\n    opacity: 0;');
  });
});

describe('social links: X and Telegram open in a new tab, Discord copies the username (no invented profile link)', () => {
  it('renders two labelled external links and one copy button with an always-present, initially empty status region', () => {
    const html = renderToStaticMarkup(createElement(SocialLinks));
    expect(html).toContain('<a class="social-btn" href="https://x.com/yiannisonchain" target="_blank" rel="noopener noreferrer" aria-label="Solume on X, @yiannisonchain (opens in a new tab)" title="X · @yiannisonchain">');
    expect(html).toContain('<a class="social-btn" href="https://t.me/yiannisonchain" target="_blank" rel="noopener noreferrer" aria-label="Solume on Telegram, @yiannisonchain (opens in a new tab)" title="Telegram · @yiannisonchain">');
    expect(html).toContain('<button type="button" class="social-btn" aria-label="Copy the Discord username .yiannis" title="Discord · .yiannis — click to copy the username">');
    expect(html).toContain('<span class="social-copied" role="status" aria-live="polite"></span>');
    expect(html).not.toMatch(/discord\.(gg|com)/);
    expect(html.match(/<svg class="social-glyph" viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" focusable="false">/g)).toHaveLength(3);
    expect(SOCIAL.discord).toEqual({ label: 'Discord', username: '.yiannis' });
    expect(renderToStaticMarkup(createElement(SocialLinks, { compact: true }))).toMatch(/^<div class="social-links is-compact" aria-label="Find Solume elsewhere">/);
    for (const s of ['width: 34px', 'height: 34px', 'border-radius: 50%']) expect(rule('.social-btn')).toContain(s);
    expect(rule('.social-btn.is-copied')).toContain('color: var(--up)');
  });
});
