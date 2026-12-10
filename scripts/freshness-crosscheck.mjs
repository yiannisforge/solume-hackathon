#!/usr/bin/env node
/**
 * Compare what a Market Intelligence panel shows for the 5M window with GeckoTerminal's public pool data read at the
 * same moment (free API, no key, none of the CoinGecko plan's credits). Read-only and passive: one panel request per
 * asset per run, which opens no panel and makes the collector spend nothing.
 *
 * For each asset: the panel's freshness state, 5M volume, trades and traded pools, the age of its oldest and newest
 * pool figure; GeckoTerminal's 5M volume, trades and traded pools over the token's pools (up to 100, by 24h volume);
 * and the ratio of the two. A panel marked "fresh" whose total is far from the independent one is a discrepancy to
 * look at; the two sources are fetched seconds apart and GeckoTerminal caches for about a minute, so small
 * differences are expected.
 *
 * Usage: node scripts/freshness-crosscheck.mjs --url=https://<preview host> --assets=ANT,MU,NET [--out=xcheck.jsonl]
 */
import { appendFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
if (!args.url || !args.assets) { console.error('--url and --assets are required'); process.exit(2); }
const BASE = String(args.url).replace(/\/$/, '');
if (/(^|\.)solume\.fun$/.test(new URL(BASE).hostname) && !args.production) { console.error('Refusing to read production without --production'); process.exit(2); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (url) => { const r = await fetch(url, { headers: { accept: 'application/json' } }); if (!r.ok) throw new Error(`${r.status} ${new URL(url).hostname}`); return r.json(); };

const items = [];
for (let offset = 0; offset < 2000; offset += 100) {
  const page = (await get(`${BASE}/api/assets?limit=100&offset=${offset}`)).items ?? [];
  items.push(...page);
  if (page.length < 100) break;
}
const bySymbol = new Map(items.map((i) => [i.symbol, i]));

for (const symbol of String(args.assets).split(',').map((x) => x.trim()).filter(Boolean)) {
  const asset = bySymbol.get(symbol);
  if (!asset) { console.log(`${symbol}: not listed`); continue; }
  const at = new Date().toISOString();
  const panel = await get(`${BASE}/api/assets/${asset.mint}/activity?timeframe=5m`);
  const pools = [];
  try {
    for (let page = 1; page <= 5; page++) {
      const data = (await get(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${asset.mint}/pools?page=${page}`)).data ?? [];
      pools.push(...data);
      if (data.length < 20) break;
      await sleep(2_200); // the public API allows about 30 requests a minute
    }
  } catch (e) { console.log(`${symbol}: GeckoTerminal ${e.message}`); }
  const m5 = (p) => Number(p.attributes?.volume_usd?.m5 ?? 0);
  const tx = (p) => (p.attributes?.transactions?.m5?.buys ?? 0) + (p.attributes?.transactions?.m5?.sells ?? 0);
  const a = panel.activity;
  const age = (t) => (t && panel.generatedAt ? Math.round((panel.generatedAt - t) / 1000) : null);
  const independent = pools.reduce((s, p) => s + m5(p), 0);
  const row = {
    at, symbol, status: panel.status, state: a?.freshness?.state ?? null, lateVolume: a?.freshness?.lateVolume ?? null,
    panel5m: a ? Math.round(a.totals.volume) : null, panelTrades: a ? a.totals.buys + a.totals.sells : null, panelTradedPools: a?.tradedPools ?? null, panelPools: a?.pools ?? null,
    oldestSec: age(a?.asOf?.oldest), newestSec: age(a?.asOf?.newest),
    independent5m: Math.round(independent), independentTrades: pools.reduce((s, p) => s + tx(p), 0), independentTradedPools: pools.filter((p) => m5(p) > 0).length, independentPools: pools.length,
    ratio: independent > 0 && a ? Number((a.totals.volume / independent).toFixed(2)) : null,
  };
  console.log(JSON.stringify(row));
  if (args.out) appendFileSync(String(args.out), JSON.stringify(row) + '\n');
  await sleep(2_200);
}
