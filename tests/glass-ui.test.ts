/**
 * The liquid-glass interface: the floating header with the supplied brand assets and the pill navigation, the summary
 * tiles above the scanner (figures from the list response only), and the stylesheet's glass foundation (tokens, the
 * blur fallback, the phone bottom bar, reduced motion).
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { MarketStatusResponse } from '../src/shared/underlying';
import { SiteHeader } from '../src/frontend/App';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { DexesProvider, TokenMarketProvider, tokenMarketView } from '../src/frontend/lib/dexes';

const styles = String(env.TEST_STYLES);
const rule = (selector: string) => {
  const i = styles.indexOf(`\n${selector} {`);
  return i < 0 ? '' : styles.slice(i, styles.indexOf('\n}', i));
};

describe('header: floating glass bar, supplied brand assets, pill navigation', () => {
  const html = renderToStaticMarkup(createElement(SiteHeader, { path: '/', tagline: 'Tokenised markets on Meteora', status: null }));

  it('shows the supplied symbol and the white wordmark as images (never a redrawn mark), inside the glass bar', () => {
    expect(html).toContain('<header class="header"><div class="header-bar">');
    expect(html).toMatch(/<img class="brand-mark" src="\/brand\/solume-symbol-128\.png" alt="" width="28" height="28"/);
    expect(html).toMatch(/<img class="brand-word" src="\/brand\/solume-wordmark-white-80\.png" alt="Solume"/);
    expect(html).not.toContain('solume-mark.png');
    expect(html).not.toContain('solume-wordmark.svg');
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

  it('asset count, timeframe token volume, live count and the New York session — every value traceable, its meaning in the tooltip', () => {
    const html = render();
    expect(html.match(/class="summary-card/g)).toHaveLength(4);
    expect(html).toContain('<span class="summary-label">Assets</span><span class="summary-value">199</span><span class="summary-sub">all tracked pools</span>');
    expect(html).toContain('<span class="summary-label">5M token volume</span><span class="summary-value">$348k</span><span class="summary-sub">Jupiter · 150 live</span>');
    expect(html).toContain('<span class="summary-label">Live now</span><span class="summary-value">150</span><span class="summary-sub">of 199 assets refreshed</span>');
    expect(html).toContain('<span class="summary-label">New York</span><span class="summary-value is-up">OPEN</span>');
    expect(html).toContain('title="Assets with at least one eligible pool on Meteora quoted in SOL or USDC."');
    expect(html).toContain('title="Sum of the current Jupiter token-level volume for the selected timeframe over 150 assets');
    expect(html).toContain('Alpaca trading calendar');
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
    for (const token of ['--bg: #070b1e', '--glass:', '--glass-strong:', '--glass-line:', '--glass-edge:', '--blur: 20px', '--r-lg: 20px', '--r-full: 999px', "--sans: 'Inter'"]) expect(root).toContain(token);
  });

  it('blurs only the floating sheets, with an opaque fallback where backdrop-filter is unsupported; cards never blur', () => {
    const blurred = styles.slice(styles.indexOf('.header-bar,\n.toolbar {'), styles.indexOf('@supports not'));
    expect(blurred).toContain('backdrop-filter: blur(var(--blur)) saturate(160%)');
    expect(styles).toMatch(/@supports not \(\(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\)\) \{[^}]*background: var\(--glass-strong\)/);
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
    expect(phone).toMatch(/\n {2}\.toolbar \{\n {4}position: static;\n {4}backdrop-filter: none;/);
    expect(phone).toMatch(/\n {2}\.sort-menu \.popover,\n {2}\.filters-menu \.popover,\n {2}\.selection-menu \.popover \{\n {4}left: 0;\n {4}right: 0;/);
    expect(phone).toMatch(/\n {2}\.header \{\n {4}position: static;/);
    expect(phone).toMatch(/\n {2}\.scanner-bar \{\n {4}position: sticky;\n {4}top: 0;\n {4}z-index: calc\(var\(--z-nav\) \+ 1\);/);
  });

  it('honours reduced motion', () => {
    expect(styles).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\n {2}\*,\n {2}\*::before,\n {2}\*::after \{\n {4}transition: none !important;/);
  });
});
