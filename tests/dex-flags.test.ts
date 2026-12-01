/**
 * DEX feature flags (DEX_METEORA / DEX_RAYDIUM / DEX_ORCA): a DEX switched off sleeps — no scheduled work, no live
 * requests, no on-chain stream, nothing in the UI — while its code and data stay. Production runs Meteora only.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PoolHead } from '../src/frontend/components/PoolRows';
import { DexesProvider } from '../src/frontend/lib/dexes';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { SummaryCards } from '../src/frontend/components/SummaryCards';
import { dexParam, familiesText, parseDexParam, selectionLabel } from '../src/shared/venues';
import { enabledDexes, loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { scheduledPoolSources } from '../src/worker/jobs/runner';
import { freePoolSources } from '../src/worker/providers/pools/registry';

const config = (vars: Record<string, string>) => loadConfig({ DB: env.DB, ...vars } as unknown as Env);
const PRODUCTION_LIKE = { LIVE_DEX_SCOPE: 'tracked', ONCHAIN_WINDOWS: 'on', HELIUS_LANE: 'on', DEX_METEORA: 'on', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' };

describe('DEX feature flags: configuration', () => {
  it('production (wrangler.jsonc) runs Meteora only: Meteora on, Raydium off, Orca off', () => {
    const vars = (name: string) => env.TEST_WRANGLER.match(new RegExp(`"${name}":\\s*"([^"]*)"`))?.[1];
    expect([vars('DEX_METEORA'), vars('DEX_RAYDIUM'), vars('DEX_ORCA')]).toEqual(['on', 'off', 'off']);
    // workers.dev and preview URLs stay off (Access cannot be bypassed).
    expect(env.TEST_WRANGLER).toMatch(/"workers_dev":\s*false/);
    expect(env.TEST_WRANGLER).toMatch(/"preview_urls":\s*false/);
  });

  it('flags parse into the enabled DEX list; with Raydium and Orca both off the on-chain layer is off whatever ONCHAIN_WINDOWS says', () => {
    const prod = config(PRODUCTION_LIKE);
    expect(prod.dexes).toEqual(['meteora']);
    expect(prod.onchainWindows).toBe('off');
    // Unset flags: every DEX on, the on-chain layer as configured (pre-flag behaviour).
    const unset = config({ LIVE_DEX_SCOPE: 'tracked', ONCHAIN_WINDOWS: 'on' });
    expect(unset.dexes).toEqual(['meteora', 'raydium', 'orca']);
    expect(unset.onchainWindows).toBe('on');
    // One on-chain DEX awake keeps the layer (its pools only; see the collector candidate filter).
    const orcaOnly = config({ ...PRODUCTION_LIKE, DEX_ORCA: 'on' });
    expect(orcaOnly.dexes).toEqual(['meteora', 'orca']);
    expect(orcaOnly.onchainWindows).toBe('on');
    // LIVE_DEX_SCOPE=meteora still narrows to Meteora; every flag off never serves nothing.
    expect(config({ LIVE_DEX_SCOPE: 'meteora', ONCHAIN_WINDOWS: 'on' }).dexes).toEqual(['meteora']);
    expect(enabledDexes({ DEX_METEORA: 'off', DEX_RAYDIUM: 'off', DEX_ORCA: 'off' }, 'tracked')).toEqual(['meteora']);
    expect(enabledDexes({ DEX_RAYDIUM: 'OFF ' }, 'tracked')).toEqual(['meteora', 'orca']);
  });

  it('a sleeping DEX gets no scheduled discovery / refresh / enrichment, but its sources stay registered', () => {
    expect(scheduledPoolSources(config(PRODUCTION_LIKE)).map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora']);
    expect(freePoolSources.map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora', 'raydium', 'orca']);
    expect(scheduledPoolSources(config({ ...PRODUCTION_LIKE, DEX_RAYDIUM: 'on', DEX_ORCA: 'on' })).map((s) => s.family)).toEqual(['meteora', 'meteora', 'meteora', 'raydium', 'orca']);
  });
});

describe('DEX feature flags: the UI shows only the DEXes switched on', () => {
  const inMeteoraOnly = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(createElement(DexesProvider, { value: ['meteora'] }, el));

  it('selection helpers treat the enabled DEXes as "everything"; a sleeping DEX in a URL selects nothing', () => {
    expect(parseDexParam('raydium,orca', ['meteora'])).toEqual(['meteora']);
    expect(dexParam(['meteora'], ['meteora'])).toBeNull();
    expect(selectionLabel(['meteora'], ['SOL', 'USDC'], ['meteora'])).toBeNull();
    expect(selectionLabel(['meteora'], ['USDC'], ['meteora'])).toBe('USDC');
    expect(familiesText(['meteora'])).toBe('Meteora');
    expect(familiesText(['meteora', 'raydium', 'orca'])).toBe('Meteora, Raydium and Orca');
    expect(familiesText(['meteora', 'orca'], 'or')).toBe('Meteora or Orca');
    // Every DEX on: unchanged behaviour.
    expect(dexParam(['meteora'])).toBe('meteora');
    expect(selectionLabel(['meteora'], ['SOL', 'USDC'])).toBe('Meteora');
  });

  it('About reads as a Meteora product: Raydium / Orca named only as not tracked, no BEST row explanation', () => {
    const html = inMeteoraOnly(createElement(AboutPage));
    expect(html).toContain('Raydium and Orca are not currently tracked');
    expect(html).toContain('Raydium and Orca pools are not currently tracked');
    expect(html).not.toContain('<strong>Raydium</strong>');
    expect(html).not.toContain('<dt>BEST</dt>');
    expect(html).not.toContain('on another');
    expect(html).toContain('Meteora</strong> (DLMM, DLMM Pro and DAMM v2)');
    expect(html).toContain('Why does Solume only show Meteora pools?');
    // Every DEX on: the multi-DEX page names each DEX as tracked and explains BEST.
    const all = renderToStaticMarkup(createElement(AboutPage));
    for (const s of ['<strong>Raydium</strong>', '<strong>Orca</strong>', '<dt>BEST</dt>', 'each DEX is its own percentile universe']) expect(all).toContain(s);
    expect(all).not.toContain('not currently tracked');
  });

  it('the scanner summary and pool headers name Meteora alone', () => {
    const stats = inMeteoraOnly(createElement(SummaryCards, { stats: { total: 3, totalVolume: 1_000, liveCount: 3 }, timeframe: '1h', narrowed: null, includeAll: false, minFees: 0, markets: null, now: 0 }));
    expect(stats).toContain('eligible pool on Meteora quoted in SOL or USDC');
    expect(stats).not.toMatch(/raydium|orca|tracked DEX/i);
    for (const tf of ['5m', '1h', '24h'] as const) {
      const head = inMeteoraOnly(createElement(PoolHead, { timeframe: tf }));
      expect(head).not.toMatch(/raydium|orca|across DEXes/i);
      expect(head).toContain('every scoreable Meteora pool');
    }
    // Every DEX on: the Raydium / Orca methodology is still explained.
    expect(renderToStaticMarkup(createElement(PoolHead, { timeframe: '1h' }))).toContain('Raydium / Orca: a true rolling 1H');
  });
});
