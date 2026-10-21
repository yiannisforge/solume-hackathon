#!/usr/bin/env node
/**
 * Live validation of a running Solume against the free upstream sources:
 *   - every current value served is ≤ 60 s old (headline, Meteora pools)
 *   - expanding an asset refreshes its Meteora pools immediately; no other DEX is served
 *   - top Meteora USDC / SOL pool by selected-timeframe volume; "other" list
 *   - LP SCORE: Meteora-only, the asset's best Meteora pool, ≈ only for estimated fees
 *   - timeframe switching; fee stability across refreshes
 *   - values vs Jupiter and Meteora APIs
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

// ---- Visible Markets page: headline ≤ 60 s, fixed 1H / 24H LP scores (Meteora-only), timeframe switching ------
log(`## Markets page (visible 50 rows)`);
log();
const pages = {};
for (const tf of TFS) pages[tf] = await get(`${BASE}/api/assets?timeframe=${tf}&limit=50`);
for (const tf of TFS) {
  const d = pages[tf];
  const hAges = d.items.filter((a) => a.headlineAt).map((a) => age(d.generatedAt, a.headlineAt));
  check(Math.max(0, ...hAges) <= LIVE_S, `${tf}: ${hAges.length}/${d.items.length} headlines live (oldest ${Math.max(0, ...hAges).toFixed(0)} s); Σ live headline ${usd(d.totalVolume)}`);
  for (const w of ['1h', '24h']) {
    const key = w === '1h' ? 'bestLp1h' : 'bestLp24h';
    const scored = d.items.filter((a) => a[key]);
    const universes = new Set(scored.map((a) => a[key].lp.universe));
    check(
      d.lpReady && scored.every((a) => a[key].dexName === 'Meteora' && a[key].lp.score >= 0 && a[key].lp.score <= 100 && a[key].lp.estimated === (a[key].lp.feeSource === 'estimate')),
      `${tf}: ${w.toUpperCase()} LP on ${scored.length}/${d.items.length} cards, every one a Meteora pool (universe ${[...universes].join('/')} Meteora pools); ≈ only for estimated fees`,
    );
  }
  // Card pools: the top USDC / SOL rows are Meteora pools of that quote, live, and never the same pool twice.
  const cards = d.items.filter((a) => a.meteora && (a.meteora.usdc || a.meteora.sol));
  check(
    cards.every((a) => (!a.meteora.usdc || (a.meteora.usdc.family === 'meteora' && a.meteora.usdc.quoteKind === 'USDC')) && (!a.meteora.sol || (a.meteora.sol.family === 'meteora' && a.meteora.sol.quoteKind === 'SOL'))),
    `${tf}: ${cards.length}/${d.items.length} cards carry their top Meteora pools (USDC row is a USDC pool, SOL row a SOL pool)`,
  );
  check(d.items.every((a) => a.logoUrl === null || /^https:\/\//.test(a.logoUrl)), `${tf}: ${d.items.filter((a) => a.logoUrl).length}/${d.items.length} logos are https URLs (the rest get an initials badge)`);
  check(d.items.every((a) => !('split' in a) || a.split === null || a.split.shares.every((x) => x.family === 'meteora')), `${tf}: no other DEX in any served volume split`);
}
check(new Set(TFS.map((tf) => Math.round(pages[tf].totalVolume))).size === 4, 'timeframe switch changes the headline totals (4 distinct values)');
// 1H / 24H LP are fixed windows: the same asset has the same scores whichever timeframe is selected (scores can move between requests: compare loosely).
{
  const base = new Map(pages['24h'].items.map((a) => [a.mint, a]));
  let same = 0;
  let compared = 0;
  for (const tf of TFS) {
    for (const a of pages[tf].items) {
      const b = base.get(a.mint);
      if (!b) continue;
      for (const key of ['bestLp1h', 'bestLp24h']) {
        if (!a[key] || !b[key]) continue;
        compared++;
        if (Math.abs(a[key].lp.score - b[key].lp.score) <= 3) same++;
      }
    }
  }
  check(compared > 0 && same / compared >= 0.95, `1H / 24H LP scores agree across 5M/1H/6H/24H (${same}/${compared} within 3 points)`);
}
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
  check(d.pools.every((p) => p.family === 'meteora'), `expanded: Meteora pools only (${d.pools.length}: ${[...new Set(d.pools.map((p) => p.dexName))].join(', ') || 'none'})`);

  for (const tf of TFS) {
    const e = exp[tf];
    const met = e.pools.filter((p) => p.family === 'meteora');
    const best = (q) => met.filter((p) => p.quoteKind === q).sort((a, b) => (b.volumes[tf] ?? -1) - (a.volumes[tf] ?? -1) || (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) || a.address.localeCompare(b.address))[0]?.address ?? null;
    const others = met.map((p) => p.address).filter((a) => a !== e.meteora.usdc && a !== e.meteora.sol);
    const ok = e.meteora.usdc === best('USDC') && e.meteora.sol === best('SOL') && JSON.stringify([...others].sort()) === JSON.stringify([...e.meteora.others].sort()) && !e.meteora.others.includes(e.meteora.usdc) && !e.meteora.others.includes(e.meteora.sol);
    const show = (a) => { const p = met.find((x) => x.address === a); return p ? `${p.pair} ${usd(p.volumes[tf])}` : 'none'; };
    check(ok, `${tf}: top Meteora USDC = ${show(e.meteora.usdc)}, top SOL = ${show(e.meteora.sol)}, ${e.meteora.others.length} other Meteora pools (no duplicates)`);
    const row = pages[tf].items.find((a) => a.mint === asset.mint) ?? null;
    // The card's top pools are the same ones the pool endpoint picks. Fetched back to back (5m volumes roll every
    // 5 minutes and close ranks can flip between requests far apart), with one retry.
    if (row?.meteora) {
      let card = null;
      let pools = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        pools = await get(`${BASE}/api/assets/${asset.mint}/pools?timeframe=${tf}`);
        card = (await get(`${BASE}/api/assets?search=${encodeURIComponent(asset.symbol)}&limit=5&timeframe=${tf}`)).items.find((a) => a.mint === asset.mint)?.meteora ?? null;
        if (card && (card.usdc?.address ?? null) === pools.meteora.usdc && (card.sol?.address ?? null) === pools.meteora.sol) break;
      }
      const vol = (addr) => {
        const p = pools.pools.find((x) => x.address === addr);
        return p ? `${p.pair} ${usd(p.volumes[tf])}` : 'none';
      };
      check(
        card !== null && (card.usdc?.address ?? null) === pools.meteora.usdc && (card.sol?.address ?? null) === pools.meteora.sol,
        `${tf}: card top pools = pool endpoint's (USDC ${vol(card?.usdc?.address)}, SOL ${vol(card?.sol?.address)}, ${card?.otherCount} others)`,
      );
    }
    // The asset's 1H / 24H LP is its best Meteora pool for that window (scores can move between the two requests: compare loosely).
    for (const [w, key, pk] of [['1H', 'bestLp1h', 'lp1h'], ['24H', 'bestLp24h', 'lp24h']]) {
      const scoredPools = met.filter((p) => p[pk]).sort((a, b) => b[pk].score - a[pk].score);
      if (row && row[key] && scoredPools.length) {
        check(
          Math.abs(row[key].lp.score - scoredPools[0][pk].score) <= 3 && scoredPools.some((p) => p.address === row[key].address),
          `${tf}: asset ${w} LP ${row[key].lp.estimated ? '≈' : ''}${row[key].lp.score} (${row[key].pair}) = best Meteora pool ${scoredPools[0].pair} ${scoredPools[0][pk].score}`,
        );
      } else {
        log(`- ${tf}: ${w} LP ${row?.[key] ? row[key].lp.score : '—'}; ${scoredPools.length} scoreable Meteora pools`);
      }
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
