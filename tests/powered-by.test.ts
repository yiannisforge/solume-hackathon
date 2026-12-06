/**
 * "Powered by": the provider strip beside the Markets heading. A provider is credited only while its integration is
 * switched on (GET /api/config says which), with its own unmodified logo, linked to its own site; CoinGecko leads with
 * its "CoinGecko API" lockup linked to its API page, as its attribution guide asks. Also the compact header's and the
 * scanner bar's layout tiers, pinned as measured in a real browser (912–1920 px, with and without a classic scrollbar).
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AppConfigResponse } from '../src/shared/api-types';
import type { Env } from '../src/worker/env';
import { integrationsField } from '../src/worker/api/app';
import { loadConfig } from '../src/worker/config';
import { PoweredBy, PoweredByView } from '../src/frontend/components/PoweredBy';
import { DexesProvider, IntegrationsProvider, MarketActivityProvider, NO_INTEGRATIONS, TokenMarketProvider, readIntegrations, tokenMarketView, type IntegrationsView, type TokenMarketView } from '../src/frontend/lib/dexes';
import { activeProviders } from '../src/frontend/lib/providers';
import { COINGECKO_API_URL } from '../src/frontend/lib/token-source';
import type { TrackedFamily } from '../src/shared/venues';

const JUP = tokenMarketView('jupiter');
const GMGN = tokenMarketView('gmgn');
const CG = tokenMarketView('coingecko');
const ALL: IntegrationsView = { underlying: true, helius: true };
const ids = (tokenMarket: TokenMarketView, marketActivity: boolean, integrations: IntegrationsView = NO_INTEGRATIONS, dexes: TrackedFamily[] = ['meteora']) =>
  activeProviders({ tokenMarket, marketActivity, dexes, integrations }).map((p) => p.id);

describe('which providers are credited: only the integrations that are switched on', () => {
  it('lists them in a fixed order: token-market sources, the underlying market, the DEXes, infrastructure', () => {
    expect(ids(CG, true, ALL)).toEqual(['coingecko', 'jupiter', 'alpaca', 'meteora', 'helius', 'solana']);
    expect(ids(CG, true, ALL, ['meteora', 'raydium', 'orca'])).toEqual(['coingecko', 'jupiter', 'alpaca', 'meteora', 'raydium', 'orca', 'helius', 'solana']);
  });

  it('CoinGecko: while it prices tokens or feeds Market Intelligence, and not otherwise', () => {
    expect(ids(JUP, false)).toEqual(['jupiter', 'meteora', 'solana']);
    expect(ids(JUP, true)).toEqual(['coingecko', 'jupiter', 'meteora', 'solana']);
    expect(ids(CG, false)).toEqual(['coingecko', 'jupiter', 'meteora', 'solana']);
    expect(ids(GMGN, false)).toEqual(['gmgn', 'meteora', 'solana']);
    const role = (tm: TokenMarketView, activity: boolean) => activeProviders({ tokenMarket: tm, marketActivity: activity, dexes: ['meteora'], integrations: NO_INTEGRATIONS })[0]!.role;
    expect(role(CG, true)).toBe('on-chain token prices and the pool data behind Market Intelligence');
    expect(role(CG, false)).toBe('on-chain token prices and covered-pool volume');
    expect(role(JUP, true)).toBe('the on-chain pool data behind Market Intelligence');
  });

  it('Jupiter: as the token-market source or as the fallback; Alpaca and Helius: only while configured', () => {
    const jupiter = (tm: TokenMarketView) => activeProviders({ tokenMarket: tm, marketActivity: false, dexes: ['meteora'], integrations: NO_INTEGRATIONS }).find((p) => p.id === 'jupiter');
    expect(jupiter(JUP)?.role).toBe('token prices, volume and price change');
    expect(jupiter(CG)?.role).toBe('token volume, and the price of assets the primary source cannot price');
    expect(jupiter(GMGN)).toBeUndefined();
    expect(ids(JUP, false, { underlying: true, helius: false })).toEqual(['jupiter', 'alpaca', 'meteora', 'solana']);
    expect(ids(JUP, false, { underlying: false, helius: true })).toEqual(['jupiter', 'meteora', 'helius', 'solana']);
    // No DEX enabled: none is credited (Solana, the network, always is).
    expect(ids(JUP, false, NO_INTEGRATIONS, [])).toEqual(['jupiter', 'solana']);
  });

  it('every logo is a self-hosted file (nothing hot-linked), at or above its brand kit’s minimum size', () => {
    const all = activeProviders({ tokenMarket: CG, marketActivity: true, dexes: ['meteora', 'raydium', 'orca'], integrations: ALL });
    const gm = activeProviders({ tokenMarket: GMGN, marketActivity: false, dexes: [], integrations: NO_INTEGRATIONS });
    for (const p of [...all, ...gm]) {
      expect(p.logo).toMatch(/^\/icons\/[a-z-]+\.(svg|png)$/);
      expect(p.href).toMatch(/^https:\/\//);
      expect(p.h).toBeGreaterThanOrEqual(19);
      expect(p.h).toBeLessThanOrEqual(22);
    }
    const cg = all[0]!;
    // CoinGecko's combination mark: at the 120 px its guide gives as the minimum width, linked to its API page, named as its guide words it.
    expect(cg).toMatchObject({ id: 'coingecko', name: 'CoinGecko API', href: COINGECKO_API_URL, logo: '/icons/coingecko-api.svg', lockup: true, attribution: 'Data by CoinGecko API' });
    expect(cg.w).toBe(120);
    expect(cg.w / cg.h).toBeCloseTo(1000 / 182, 1);
    // The marks share the lockup's height, so the row reads as one line of equal weight.
    for (const id of ['jupiter', 'alpaca', 'meteora', 'helius']) expect(all.find((p) => p.id === id)).toMatchObject({ w: 22, h: 22 });
    expect(all.find((p) => p.id === 'solana')).toMatchObject({ w: 22, h: 19 });
    expect(all.find((p) => p.id === 'alpaca')!.logo).toBe('/icons/alpaca.svg');
  });
});

describe('the strip', () => {
  const strip = (tm: TokenMarketView, activity: boolean, integrations: IntegrationsView | null, dexes: TrackedFamily[] = ['meteora']) => {
    const el = createElement(PoweredBy);
    const inner = createElement(MarketActivityProvider, { value: activity }, integrations ? createElement(IntegrationsProvider, { value: integrations }, el) : el);
    return renderToStaticMarkup(createElement(DexesProvider, { value: dexes }, createElement(TokenMarketProvider, { value: tm }, inner)));
  };

  it('reads "Powered by" + the linked CoinGecko API logo first, then the other providers’ marks, then a link to the About page’s sources', () => {
    const html = strip(CG, true, ALL);
    expect(html).toMatch(/<aside class="powered" aria-label="Data providers"><span class="powered-label">Powered by<\/span><ul class="powered-list"><li><a class="powered-item provider-coingecko is-lockup" href="https:\/\/www\.coingecko\.com\/en\/api\/" target="_blank" rel="noopener noreferrer" title="Data by CoinGecko API — [^"]+" aria-label="Data by CoinGecko API: [^"]+"><img class="powered-logo" src="\/icons\/coingecko-api\.svg" alt="" width="120" height="22" decoding="async"\/><\/a><\/li>/);
    expect([...html.matchAll(/provider-([a-z]+)/g)].map((m) => m[1])).toEqual(['coingecko', 'jupiter', 'alpaca', 'meteora', 'helius', 'solana']);
    // A mark is an image with the provider named for assistive technology and on hover; the lockup needs no written name.
    expect(html).toContain('<a class="powered-item provider-alpaca" href="https://alpaca.markets/" target="_blank" rel="noopener noreferrer" title="Alpaca — US stock reference prices, market sessions and the trading calendar" aria-label="Alpaca: US stock reference prices, market sessions and the trading calendar"><img class="powered-logo" src="/icons/alpaca.svg" alt="" width="22" height="22" decoding="async"/><span class="powered-name">Alpaca</span></a>');
    expect(html).not.toContain('<span class="powered-name">CoinGecko');
    expect(html).toMatch(/<\/ul><a class="powered-more" href="\/about#about-sources" title="[^"]+">Data sources<\/a><\/aside>$/);
    // Every outbound link opens safely; no explanation text lives on the scanner any more.
    expect(html.match(/target="_blank" rel="noopener noreferrer"/g)).toHaveLength(6);
    expect(html).not.toMatch(/source-line|Token prices:/);
  });

  it('follows the configuration: no CoinGecko, Alpaca or Helius mark unless each is in use', () => {
    const plain = strip(JUP, false, null);
    expect([...plain.matchAll(/provider-([a-z]+)/g)].map((m) => m[1])).toEqual(['jupiter', 'meteora', 'solana']);
    expect(plain).not.toMatch(/gecko|alpaca|helius/i);
    expect(strip(JUP, false, NO_INTEGRATIONS)).toBe(plain);
    expect(strip(JUP, false, { underlying: true, helius: false })).toMatch(/provider-alpaca/);
    expect(strip(JUP, false, { underlying: true, helius: false })).not.toMatch(/gecko|helius/i);
    expect(strip(JUP, true, NO_INTEGRATIONS)).toMatch(/provider-coingecko is-lockup/);
  });

  it('renders nothing for an empty list', () => {
    expect(renderToStaticMarkup(createElement(PoweredByView, { providers: [] }))).toBe('');
  });
});

describe('GET /api/config: the optional integrations', () => {
  const config = (vars: Record<string, string>) => {
    const e = { DB: env.DB, COINGECKO_API_KEY: '', MARKET_ACTIVITY: 'off', TOKEN_MARKET_PROVIDER: 'jupiter', ALPACA_API_KEY_ID: '', ALPACA_API_SECRET_KEY: '', HELIUS_API_KEY_1: '', HELIUS_LANE: 'off', ONCHAIN_WINDOWS: 'off', ...vars };
    return integrationsField(loadConfig(e as unknown as Env), e);
  };
  const ALPACA = { ALPACA_API_KEY_ID: 'id', ALPACA_API_SECRET_KEY: 'secret' };
  const HELIUS = { HELIUS_API_KEY_1: 'h', HELIUS_LANE: 'on' };
  const CG_ON = { TOKEN_MARKET_PROVIDER: 'coingecko', COINGECKO_API_KEY: 'k' };

  it('says nothing when none is configured (the response of an installation without them is unchanged)', () => {
    expect(config({})).toEqual({});
    // Half a credential pair, or the layer switched off, is not an integration.
    expect(config({ ALPACA_API_KEY_ID: 'id' })).toEqual({});
    expect(config({ ...ALPACA, UNDERLYING_MARKET_DATA: 'off' })).toEqual({});
    // A Helius key that nothing reads through is not one either; nor is one whose lane is switched off.
    expect(config(HELIUS)).toEqual({});
    expect(config({ ...HELIUS, ...CG_ON, HELIUS_LANE: 'off' })).toEqual({});
  });

  it('names the underlying layer while Alpaca is configured, and Helius while its key serves on-chain reads', () => {
    expect(config(ALPACA)).toEqual({ integrations: { underlying: true } });
    expect(config({ ...HELIUS, ...CG_ON })).toEqual({ integrations: { helius: true } });
    const both = config({ ...ALPACA, ...HELIUS, ...CG_ON });
    expect(both).toEqual({ integrations: { underlying: true, helius: true } });
    // Flags only: never a credential.
    expect(JSON.stringify(both)).not.toMatch(/secret|"id"|"h"|"k"/);
  });

  it('is read by the app as two booleans, absent meaning off', () => {
    const response = (integrations?: AppConfigResponse['integrations']): AppConfigResponse => ({ dexes: ['meteora'], tokenMarket: { provider: 'jupiter', label: 'Jupiter', timeframes: ['5m', '1h', '6h', '24h'], changeTimeframes: ['5m', '1h', '6h', '24h'] }, ...(integrations ? { integrations } : {}) });
    expect(readIntegrations(response())).toEqual(NO_INTEGRATIONS);
    expect(readIntegrations(response({ underlying: true }))).toEqual({ underlying: true, helius: false });
    expect(readIntegrations(response({ underlying: true, helius: true }))).toEqual(ALL);
  });
});

describe('compact header and scanner bar: the layout tiers', () => {
  const styles = String(env.TEST_STYLES);
  const rule = (selector: string) => {
    const i = styles.indexOf(`\n${selector} {`);
    return i < 0 ? '' : styles.slice(i, styles.indexOf('\n}', i));
  };
  const block = (query: string) => {
    const i = styles.indexOf(`\n@media ${query} {`);
    expect(i, query).toBeGreaterThan(0);
    return styles.slice(i, styles.indexOf('\n}\n', i));
  };

  it('the heading shares its row with the strip; the heading, the lede and the summary tiles are smaller (tiles about a quarter shorter)', () => {
    for (const d of ['display: flex', 'flex-wrap: wrap', 'align-items: flex-end', 'justify-content: space-between']) expect(rule('.hero')).toContain(d);
    expect(rule('.hero h1')).toContain('font-size: 27px');
    expect(rule('.hero-lede')).toContain('font-size: 15px');
    expect(rule('.summary-card')).toContain('min-height: 66px');
    expect(rule('.summary-card')).toContain('padding: 7px var(--sp-6)');
    expect(rule('.powered-item')).toContain('min-height: 30px');
    expect(rule('.powered-label')).toContain('font-size: 9.5px');
  });

  it('the Market Intelligence button is a 40 px pill in the interaction colour, with CoinGecko’s symbol at 32 px', () => {
    for (const d of ['display: inline-flex', 'height: 40px', 'border: 1px solid var(--accent-line)', 'border-radius: var(--r-full)', 'cursor: pointer']) expect(rule('.activity-toggle')).toContain(d);
    expect(rule('.activity-mark')).toContain('width: 32px;\n  height: 32px');
  });

  it('scanner bar: one row from 1280 px (captions dropped before any control), two full rows below, the currency switch never alone on a row', () => {
    expect(block('(min-width: 1280px) and (max-width: 1519px), (min-width: 961px) and (max-width: 1100px)')).toContain('.filter-tf .ctl-label,\n  .filter-ccy .ctl-label {\n    display: none;');
    const tight = block('(min-width: 1280px) and (max-width: 1340px)');
    expect(tight).toContain('.sort-trigger {\n    width: 216px;');
    expect(tight).toContain('.sort-trigger .ctl-label,\n  .sol-ref-k {\n    display: none;');
    const two = block('(min-width: 961px) and (max-width: 1279px)');
    expect(two).toContain('.filter-ccy {\n    order: 1;');
    expect(two).toContain('.scanner-bar .search {\n    order: 2;\n    flex: 1 1 calc(100% - 380px);');
    // The search field gives up its width first (130–280 px) on desktops; below, it is the icon button it always was.
    expect(block('(min-width: 961px)')).toContain('.scanner-bar .search {\n    flex: 1 1 130px;\n    min-width: 130px;\n    max-width: 280px;');
    expect(rule('.sort-trigger')).toContain('width: 244px');
  });

  it('card headings: the three-column card from 1361 px gives the figures more room; the reference column holds its source line', () => {
    expect(rule('.card-under')).toContain('grid-template-columns: 1.33fr 1.5fr 1fr');
    expect(rule('.card-under dt')).toContain('white-space: nowrap');
    const mid = block('(min-width: 1361px) and (max-width: 1519px)');
    expect(mid).toContain('.card {\n    --card-lp-w: 316px;\n    --card-id-w: 180px;');
    expect(mid).toContain('.card-market {\n    grid-template-columns: 1fr 1fr 1.7fr;');
    expect(mid).toContain('.card-under {\n    grid-template-columns: 1.35fr 1.66fr 1fr;');
    // The widths the wide layout is built on are unchanged.
    expect(styles).toContain('\n.card {\n  --card-lp-w: 344px;\n  --card-id-w: 200px;');
  });
});
