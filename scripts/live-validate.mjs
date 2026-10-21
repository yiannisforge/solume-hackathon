#!/usr/bin/env node
/**
 * Live validation of a running Solume against the free upstream sources:
 *   - every current value served is ≤ 60 s old (headline, pools, splits)
 *   - expanding an asset refreshes its pools immediately (Meteora first)
 *   - top Meteora USDC / SOL pool by selected-timeframe volume; "other" list
 *   - Meteora share and top DEX recomputed from the pools served
 *   - timeframe switching; fee stability across refreshes
 *   - values vs Jupiter, Meteora, Raydium and Orca APIs
 *   - GMGN / native / DEX Screener / Solscan links; no GeckoTerminal anywhere
 *   - NEW POOL semantics (first pool for asset + DEX, ≤ 24 h) via D1
 *
 * Usage: node scripts/live-validate.mjs [--url=https://...] [--out=file.md] [--assets=TTWO,SPCX,...] [--no-d1]
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const BASE = String(args.url ?? 'http://localhost:5173').replace(/\/$/, '');
const ASSETS = String(args.assets ?? 'TTWO,SPCX,NVDAx').split(',');
const TFS = ['5m', '1h', '6h', '24h'];
const LIVE_S = 60;
const lines = [];
const log = (s = '') => { lines.push(s); console.log(s); };
let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; log(`- ${ok ? '✅' : '❌'} ${msg}`); };
const usd = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
const pct = (x) => (x == null ? '—' : `${(x * 100).toFixed(1)}%`);
const near = (a, b, tol) => a !== null && b !== null && Math.abs(a - b) <= Math.max(1, Math.abs(b) * tol);
async function get(url) {
  const r = await fetch(url, { headers: { accept: 'application/json' } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}
const age = (gen, at) => (at == null ? null : (gen - at) / 1000);

log(`# Solume live validation`);
log();
log(`Run at ${new Date().toISOString()} against \`${BASE}\`.`);
log();

// ---- Status / no GeckoTerminal ------------------------------------------------------
const status = await get(`${BASE}/api/status`);
log(`## Status`);
log();
log(`- ${status.counts.verified} verified, ${status.counts.corroborated} verified (independent); ${status.counts.assetsWithMarkets} with eligible markets; ${status.counts.pools} eligible pools on ${status.counts.dexes} DEXes`);
log(`- Live headline: ${status.live.liveAssets}/${status.live.trackedAssets} assets, oldest ${age(status.generatedAt, status.live.headlineAsOf)?.toFixed(0)} s (max ${status.live.maxAgeSeconds} s)`);
for (const s of status.sources.filter((x) => x.kind !== 'rwa_source')) log(`- \`${s.id}\`: ${s.status}${s.error ? ` (${s.error})` : ''}`);
check(!status.sources.some((s) => /gecko/i.test(s.id)), 'no GeckoTerminal source in /api/status');
const html = await (await fetch(`${BASE}/`)).text();
const js = [...html.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
const bundle = (await Promise.all(js.map(async (p) => (await fetch(BASE + p)).text()))).join('\n');
check(js.length > 0 && !/geckoterminal/i.test(bundle), `browser bundle (${js.join(', ')}) makes no GeckoTerminal requests and has no GeckoTerminal links`);
const csp = (await fetch(`${BASE}/`)).headers.get('content-security-policy') ?? '';
check(/connect-src 'self';/.test(csp), `CSP connect-src is 'self' only (${csp.match(/connect-src[^;]*/)?.[0]})`);
log();

// ---- Visible Markets page: headline + split ≤ 60 s, timeframe switching ----------------
log(`## Markets page (visible 50 rows)`);
log();
const pages = {};
for (const tf of TFS) pages[tf] = await get(`${BASE}/api/assets?timeframe=${tf}&limit=50`);
for (const tf of TFS) {
  const d = pages[tf];
  const hAges = d.items.filter((a) => a.headlineAt).map((a) => age(d.generatedAt, a.headlineAt));
  const sAges = d.items.filter((a) => a.split?.status === 'ok').map((a) => age(d.generatedAt, a.split.asOf));
  const okSplits = d.items.filter((a) => a.split?.status === 'ok').length;
  check(Math.max(0, ...hAges, ...sAges) <= LIVE_S, `${tf}: ${hAges.length}/${d.items.length} headlines live (oldest ${Math.max(0, ...hAges).toFixed(0)} s); ${okSplits} Meteora-share splits available (oldest ${Math.max(0, ...sAges).toFixed(0)} s); Σ live headline ${usd(d.totalVolume)}`);
}
check(new Set(TFS.map((tf) => Math.round(pages[tf].totalVolume))).size === 4, 'timeframe switch changes the headline totals (4 distinct values)');
const reasons = {};
for (const a of pages['1h'].items) if (a.split && a.split.status !== 'ok') reasons[a.split.reason] = (reasons[a.split.reason] ?? 0) + 1;
log(`- 1H split unavailable reasons: ${Object.entries(reasons).map(([r, n]) => `${n}× "${r}"`).join('; ') || 'none'}`);
log();

// ---- Per-asset expanded checks ------------------------------------------------------
const meteoraApi = { meteora: 'https://dlmm.datapi.meteora.ag', 'meteora-damm-v2': 'https://damm-v2.datapi.meteora.ag' };
const feeSnapshots = [];
for (const symbol of ASSETS) {
  const found = (await get(`${BASE}/api/assets?search=${encodeURIComponent(symbol)}&limit=5&timeframe=24h`)).items;
  const asset = found.find((a) => a.symbol === symbol) ?? found[0];
  if (!asset) {
    check(false, `${symbol}: not found`);
    continue;
  }
  log(`## ${asset.symbol} (\`${asset.mint}\`)`);
  log();
  const t0 = Date.now();
  const exp = {};
  for (const tf of TFS) exp[tf] = await get(`${BASE}/api/assets/${asset.mint}/pools?timeframe=${tf}`);
  const d = exp['24h'];
  const measured = d.pools.filter((p) => p.measured);
  const ages = measured.map((p) => age(d.generatedAt, p.liveAt));
  check(measured.length > 0 && ages.every((a) => a !== null && a <= LIVE_S), `expanded: ${measured.length} measured pools all live (oldest ${Math.max(...ages.map((a) => a ?? 999)).toFixed(0)} s; 4 timeframes answered in ${Date.now() - t0} ms)`);
  const families = [...new Set(d.pools.map((p) => p.familyName))];
  log(`- DEXes: ${families.join(', ')}${d.split.unmeasured.length ? ` (not measured: ${d.split.unmeasured.join(', ')})` : ''}`);
  check(d.pools.length === 0 || d.pools[0].family === 'meteora' || !d.pools.some((p) => p.family === 'meteora'), 'Meteora pools come first');

  for (const tf of TFS) {
    const e = exp[tf];
    const met = e.pools.filter((p) => p.family === 'meteora');
    const best = (q) => met.filter((p) => p.quoteKind === q).sort((a, b) => (b.volumes[tf] ?? -1) - (a.volumes[tf] ?? -1) || (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) || a.address.localeCompare(b.address))[0]?.address ?? null;
    const others = met.map((p) => p.address).filter((a) => a !== e.meteora.usdc && a !== e.meteora.sol);
    const ok = e.meteora.usdc === best('USDC') && e.meteora.sol === best('SOL') && JSON.stringify([...others].sort()) === JSON.stringify([...e.meteora.others].sort()) && !e.meteora.others.includes(e.meteora.usdc) && !e.meteora.others.includes(e.meteora.sol);
    const show = (a) => { const p = met.find((x) => x.address === a); return p ? `${p.pair} ${usd(p.volumes[tf])}` : 'none'; };
    check(ok, `${tf}: top Meteora USDC = ${show(e.meteora.usdc)}, top SOL = ${show(e.meteora.sol)}, ${e.meteora.others.length} other Meteora pools (no duplicates)`);
    // Meteora share / top DEX recomputed from the served pools.
    if (e.split.status === 'ok') {
      const live = e.pools.filter((p) => p.measured && p.liveAt !== null && p.volumes[tf] !== null);
      const by = {};
      for (const p of live) by[p.familyName] = (by[p.familyName] ?? 0) + p.volumes[tf];
      const total = Object.values(by).reduce((a, b) => a + b, 0);
      const top = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
      check(
        near(e.split.total, total, 0.02) && Math.abs((e.split.meteoraShare ?? 0) - (by.Meteora ?? 0) / total) < 0.02 && e.split.top?.name === top?.[0],
        `${tf}: Meteora share ${pct(e.split.meteoraShare)} of ${usd(e.split.total)} live eligible pool volume; top DEX ${e.split.top?.name} — recomputed ${pct((by.Meteora ?? 0) / total)}, top ${top?.[0]}`,
      );
    } else {
      log(`- ${tf}: volume split unavailable — ${e.split.reason}`);
    }
  }

  // Links
  const sample = d.pools.find((p) => p.family === 'meteora') ?? d.pools[0];
  const labels = sample.links.map((l) => l.label);
  const gmgn = sample.links.find((l) => l.label === 'GMGN')?.url;
  check(labels[0] === sample.links.find((l) => l.native)?.label && labels.slice(-3).join(',') === 'GMGN,DEX Screener,Solscan' && gmgn === `https://gmgn.ai/sol/token/${asset.mint}`, `links: ${labels.join(' · ')} (GMGN ${gmgn})`);

  // Values vs native APIs (24h)
  for (const p of d.pools.filter((x) => x.family === 'meteora' && x.liveAt).slice(0, 2)) {
    const m = await get(`${meteoraApi[p.dexId]}/pools/${p.address}`);
    check(near(p.volumes['24h'], m.volume['24h'], 0.05) && near(p.fees['24h']?.usd ?? null, m.fees['24h'], 0.05), `Meteora ${p.pair} \`${p.address.slice(0, 8)}…\`: 24H vol ${usd(p.volumes['24h'])} fees ${usd(p.fees['24h']?.usd)} — Meteora API ${usd(m.volume['24h'])} / ${usd(m.fees['24h'])}`);
  }
  // Raydium / Orca 1h comes from the on-chain layer: a value with exact (event) fees, or explicitly warming — never an estimate.
  const onchain1h = (p) => {
    const h = exp['1h'].pools.find((x) => x.address === p.address);
    if (!h) return { ok: false, text: 'missing at 1H' };
    if (!h.onchain?.includes('1h')) return { ok: h.volumes['1h'] === null, text: '1H not on-chain (—)' };
    if (h.warming.includes('1h')) return { ok: h.volumes['1h'] === null && h.fees['1h'] === null, text: '1H on-chain, warming up' };
    return { ok: h.volumes['1h'] !== null && (h.fees['1h'] === null || h.volumes['1h'] === 0 || h.fees['1h'].usd > 0), text: `1H on-chain ${usd(h.volumes['1h'])} fees ${h.fees['1h'] ? (h.fees['1h'].estimated ? '≈' : '') + usd(h.fees['1h'].usd) : '—'}` };
  };
  const ray = d.pools.filter((p) => p.family === 'raydium' && p.liveAt).slice(0, 2);
  if (ray.length) {
    const rj = await get(`https://api-v3.raydium.io/pools/info/ids?ids=${ray.map((p) => p.address).join(',')}`);
    for (const p of ray) {
      const r = rj.data.find((x) => x?.id === p.address);
      const h1 = onchain1h(p);
      check(near(p.volumes['24h'], r.day.volume, 0.05) && near(p.fees['24h']?.usd ?? null, r.day.volumeFee, 0.05) && h1.ok,
        `Raydium ${p.pair} "${p.enrichment?.summary}": 24H vol ${usd(p.volumes['24h'])} fees ${usd(p.fees['24h']?.usd)} — Raydium API ${usd(r.day.volume)} / ${usd(r.day.volumeFee)}; ${h1.text}`);
    }
  }
  const orc = d.pools.filter((p) => p.family === 'orca' && p.liveAt).slice(0, 2);
  if (orc.length) {
    const oj = await get(`https://api.orca.so/v2/solana/pools?addresses=${orc.map((p) => p.address).join(',')}`);
    for (const p of orc) {
      const o = oj.data.find((x) => x.address === p.address);
      const v = o.stats['24h'].volume === null ? 0 : Number(o.stats['24h'].volume);
      const h1 = onchain1h(p);
      check(near(p.volumes['24h'], v, 0.05) && h1.ok, `Orca ${p.pair} "${p.enrichment?.summary}": 24H vol ${usd(p.volumes['24h'])} — Orca API ${usd(v)}; ${h1.text}`);
    }
  }
  const jup = (await get(`https://lite-api.jup.ag/tokens/v2/search?query=${asset.mint}`))[0];
  const jv = (jup.stats24h?.buyVolume ?? 0) + (jup.stats24h?.sellVolume ?? 0);
  check(near(asset.volume, jv, 0.05), `headline 24H ${usd(asset.volume)} vs Jupiter ${usd(jv)}`);
  feeSnapshots.push({ symbol: asset.symbol, mint: asset.mint, first: d });
  log();
}

// ---- Fee stability across refreshes ------------------------------------------------------
log(`## Fee stability`);
log();
await new Promise((r) => setTimeout(r, 25_000));
for (const { symbol, mint, first } of feeSnapshots) {
  const again = await get(`${BASE}/api/assets/${mint}/pools?timeframe=24h`);
  const flips = first.pools.filter((p) => {
    const q = again.pools.find((x) => x.address === p.address);
    return q && p.liveAt && q.liveAt && (p.fees['24h'] === null) !== (q.fees['24h'] === null);
  });
  const structChanged = first.pools.filter((p) => {
    const q = again.pools.find((x) => x.address === p.address);
    return q && (p.enrichment?.summary ?? null) !== (q.enrichment?.summary ?? null);
  });
  check(flips.length === 0 && structChanged.length === 0, `${symbol}: ${Math.round((again.generatedAt - first.generatedAt) / 1000)} s later no fee flips between a figure and — (${flips.length}); DEX info unchanged (${structChanged.length} changed)`);
}
log();

// ---- NEW POOL semantics (D1) -----------------------------------------------------------
if (!args['no-d1']) {
  log(`## NEW POOL semantics (D1)`);
  log();
  const fam = (c) => `CASE WHEN ${c} = 'meteora' OR ${c} LIKE 'meteora-%' THEN 'meteora' WHEN ${c} = 'raydium' OR ${c} LIKE 'raydium-%' THEN 'raydium' WHEN ${c} = 'orca' OR ${c} LIKE 'orca-%' THEN 'orca' ELSE ${c} END`;
  const since = Date.now() - 24 * 3_600_000;
  const sql = `SELECT a.symbol, n.dex_id, n.address, (strftime('%s','now')*1000 - n.first_seen)/3600000.0 AS h_seen,
      (SELECT COUNT(*) FROM pools o WHERE o.rwa_mint = n.rwa_mint AND o.eligible = 1 AND o.address <> n.address AND ${fam('o.dex_id')} = ${fam('n.dex_id')}
        AND (o.first_seen < n.first_seen OR (o.first_seen = n.first_seen AND o.address < n.address))) AS earlier_same_dex
    FROM pools n JOIN assets a ON a.mint = n.rwa_mint
    WHERE n.eligible = 1 AND n.is_backfill = 0 AND n.first_seen >= ${since} AND (n.pool_created_at IS NULL OR n.pool_created_at >= ${since})`;
  try {
    const out = execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'solume', '--remote', '--json', '--command', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 << 20 });
    const rows = JSON.parse(out.slice(out.indexOf('[')))[0].results;
    const isNew = rows.filter((r) => r.earlier_same_dex === 0);
    const notNew = rows.filter((r) => r.earlier_same_dex > 0);
    log(`- Pools first seen and created in the last 24 h: ${rows.length}; first for their asset + DEX (NEW POOL): ${isNew.length}${isNew.length ? ` — ${isNew.map((r) => `${r.symbol} ${r.dex_id} (${r.h_seen.toFixed(1)} h)`).join(', ')}` : ''}; not first (no badge): ${notNew.length}${notNew.length ? ` — ${notNew.map((r) => `${r.symbol} ${r.dex_id}`).join(', ')}` : ''}`);
    const list = await get(`${BASE}/api/assets?new=1&markets=all&limit=100`);
    const badgeAssets = new Set(list.items.filter((a) => a.hasNewPool).map((a) => a.symbol));
    const expected = new Set(isNew.map((r) => r.symbol));
    check([...badgeAssets].every((s) => expected.has(s)) && [...expected].every((s) => badgeAssets.has(s)), `NEW POOL badges on exactly the assets with a first-for-DEX pool ≤ 24 h: [${[...badgeAssets].join(', ') || 'none'}]`);
  } catch (err) {
    log(`- (D1 check skipped: ${String(err).slice(0, 120)})`);
  }
  log();
}

log(failures === 0 ? `**Result: all checks passed.**` : `**Result: ${failures} check(s) failed.**`);
if (args.out) writeFileSync(String(args.out), lines.join('\n') + '\n');
process.exit(failures === 0 ? 0 : 1);
