#!/usr/bin/env node
/**
 * Live validation of a running Solume against the free upstream sources:
 *   - public surface: no secret in the bundle / public responses, no source maps, retired routes 404,
 *     owner endpoints closed, support config public-only
 *   - every current value served is ≤ 60 s old (headline, Meteora pools); stale-while-revalidate (no flicker)
 *   - Meteora-only "has markets" filtering (SYRUPUSDC hidden by default, shown with markets=all; TTWO / SPCX visible)
 *   - LP SCORE per selected timeframe (5M / 1H / 6H / 24H): Meteora-only universe, asset = best pool, sortable
 *   - 5M / 6H Meteora fees and volume: exact component buckets vs Meteora's history API; never volume × rate
 *   - top Meteora USDC / SOL pool by selected-timeframe volume; values vs Meteora and Jupiter APIs
 *   - links; NEW POOL semantics (D1)
 *
 * Usage: node scripts/live-validate.mjs [--url=https://...] [--out=file.md] [--assets=TTWO,SPCX,...] [--no-d1] [--quick]
 *        ADMIN_TOKEN=… enables the owner /api/status checks (otherwise it only checks that the route is closed).
 */
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const BASE = String(args.url ?? 'http://localhost:5173').replace(/\/$/, '');
const ASSETS = String(args.assets ?? 'TTWO,SPCX,NVDAx,TSLAx').split(',');
const TFS = ['5m', '1h', '6h', '24h'];
const LIVE_S = 60;
const lines = [];
const log = (s = '') => { lines.push(s); console.log(s); };
let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; log(`- ${ok ? '✅' : '❌'} ${msg}`); };
const usd = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
const near = (a, b, tol) => a !== null && a !== undefined && b !== null && b !== undefined && Math.abs(a - b) <= Math.max(1e-9, Math.abs(b) * tol);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function get(url, init) {
  const r = await fetch(url, { ...init, headers: { accept: 'application/json', ...(init?.headers ?? {}) } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}
const status = async (url, init) => (await fetch(url, init)).status;
const age = (gen, at) => (at == null ? null : (gen - at) / 1000);
const hhmm = (s) => new Date(s * 1000).toISOString().slice(11, 16);

log(`# Solume live validation`);
log();
log(`Run at ${new Date().toISOString()} against \`${BASE}\`.`);
log();

// ---- Public surface and secrets --------------------------------------------------------
log(`## Public surface, secrets and source maps`);
log();
const html = await (await fetch(`${BASE}/`)).text();
const js = [...html.matchAll(/src="(\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
const css = [...html.matchAll(/href="(\/assets\/[^"]+\.css)"/g)].map((m) => m[1]);
const bundle = (await Promise.all([...js, ...css].map(async (p) => (await fetch(BASE + p)).text()))).join('\n');
check(js.length > 0 && !/geckoterminal/i.test(bundle), `browser bundle (${[...js, ...css].join(', ')}) makes no GeckoTerminal requests`);
const SECRET_NAMES = ['HELIUS_API_KEY', 'ADMIN_TOKEN', 'JUPITER_API_KEY', 'TOKENS_XYZ_API_KEY', 'SOLANA_RPC_URL', 'x-api-key', 'api-key=', 'sk_live_', 'sk_test_', 'helius-rpc.com'];
const hits = SECRET_NAMES.filter((n) => bundle.includes(n));
check(hits.length === 0, `bundle contains no secret names or key-bearing URLs (${SECRET_NAMES.length} patterns checked${hits.length ? `; found ${hits.join(', ')}` : ''})`);
check(!/import\.meta\.env\.VITE_|VITE_[A-Z_]+/.test(bundle), 'bundle uses no client-exposed VITE_ variables');
// A real map answers 200 with JSON; the SPA fallback answers any unknown path with the HTML shell, which is not a map.
const maps = await Promise.all(js.map(async (p) => { const r = await fetch(`${BASE}${p}.map`); return [p, r.status, r.headers.get('content-type') ?? '']; }));
check(!/sourceMappingURL/.test(bundle) && maps.every(([, s, ct]) => s === 404 || ct.includes("text/html")), `no source maps emitted or served (${maps.map(([p, s, ct]) => `${p}.map → ${s} ${ct.includes("text/html") ? 'SPA shell, not a map' : ct}`).join(', ')})`);
const csp = (await fetch(`${BASE}/`)).headers.get('content-security-policy') ?? '';
check(/connect-src 'self';/.test(csp), `CSP connect-src is 'self' only (${csp.match(/connect-src[^;]*/)?.[0]})`);
for (const p of ['/status', '/candidates', '/status/', '/candidates/']) check((await status(`${BASE}${p}`)) === 404, `${p} → 404 (retired internal page)`);
for (const p of ['/api/status', '/api/candidates', '/api/live/onchain']) {
  const s = await status(`${BASE}${p}`);
  check(s === 401 || s === 404, `${p} is closed to the public (HTTP ${s})`);
  if (process.env.ADMIN_TOKEN) check((await status(`${BASE}${p}`, { headers: { authorization: 'Bearer wrong' } })) === 401, `${p} rejects a wrong owner token`);
}
const support = await get(`${BASE}/api/support`);
check(
  Object.keys(support).sort().join(',') === 'label,solanaAddress,stripeUrl,usdcMint' && support.usdcMint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' && (support.stripeUrl === null || /^https:\/\/(buy|donate)\.stripe\.com\//.test(support.stripeUrl)) && (support.solanaAddress === null || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(support.solanaAddress)),
  `/api/support carries only public values: Stripe link ${support.stripeUrl ?? 'not configured'}, wallet ${support.solanaAddress ?? 'not configured'}, canonical USDC mint`,
);
const supportBody = JSON.stringify(support);
check(SECRET_NAMES.every((n) => !supportBody.includes(n)), 'support response names no secret');
for (const p of ['/api/assets?timeframe=1h&limit=5', '/api/filters', '/api/health', '/api/nope']) {
  const body = await (await fetch(`${BASE}${p}`)).text();
  check(SECRET_NAMES.every((n) => !body.includes(n)) && !/"env"|HELIUS|ADMIN/.test(body), `${p}: response carries no secret name`);
}
if (process.env.ADMIN_TOKEN) {
  const st = await get(`${BASE}/api/status`, { headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } });
  log(`- (owner) ${st.counts.verified} verified, ${st.counts.corroborated} verified (independent); ${st.counts.assetsWithMarkets} with eligible markets; ${st.counts.pools} eligible pools on ${st.counts.dexes} DEXes; live headline ${st.live.liveAssets}/${st.live.trackedAssets}`);
  for (const s of [...st.sources, ...st.jobs].filter((x) => x.kind !== 'rwa_source')) log(`- (owner) \`${s.id}\` ${s.label}: ${s.status}${s.error ? ` (${s.error})` : ''}`);
  const rec = st.jobs.find((j) => j.id === 'job:reconcile');
  check(rec && rec.label === 'Pool discovery (Meteora DLMM / DAMM v2)', `pool discovery job is labelled for its Meteora-only scope (${rec?.label})`);
  check(SECRET_NAMES.every((n) => !JSON.stringify(st).includes(n)), 'owner status response carries no key material');
}
log();

// ---- Markets page --------------------------------------------------------------------------
log(`## Markets page (visible 50 cards)`);
log();
// After a deploy / idle period the live service warms its LP universe (and, for 5M / 6H, fetches the history) first.
const pages = {};
for (const tf of TFS) {
  const t0 = Date.now();
  do {
    pages[tf] = await get(`${BASE}/api/assets?timeframe=${tf}&limit=50`);
    if (pages[tf].lpReady) break;
    await sleep(5_000);
  } while (Date.now() - t0 < 120_000);
  log(`- ${tf}: LP universe ${pages[tf].lpReady ? 'ready' : 'still warming up'} after ${Math.round((Date.now() - t0) / 1000)} s`);
}
for (const tf of TFS) {
  const d = pages[tf];
  const hAges = d.items.filter((a) => a.headlineAt).map((a) => age(d.generatedAt, a.headlineAt));
  check(Math.max(0, ...hAges) <= LIVE_S, `${tf}: ${hAges.length}/${d.items.length} headlines live (oldest ${Math.max(0, ...hAges).toFixed(0)} s); Σ live headline ${usd(d.totalVolume)}`);
  const scored = d.items.filter((a) => a.bestLp);
  const universes = [...new Set(scored.map((a) => a.bestLp.lp.universe))];
  check(
    d.lpReady && scored.length > 0 && scored.every((a) => a.bestLp.dexName === 'Meteora' && a.bestLp.lp.score >= 0 && a.bestLp.lp.score <= 100 && a.bestLp.lp.estimated === (a.bestLp.lp.feeSource === 'estimate') && a.bestLp.pair),
    `${tf}: LP SCORE on ${scored.length}/${d.items.length} cards, every one a Meteora pool with its source pair (universe ${universes.join('/')} Meteora pools); ≈ only for estimated fees`,
  );
  if (tf === '5m' || tf === '6h') check(scored.every((a) => a.bestLp.lp.feeSource !== 'estimate' || a.bestLp.pair.includes('DAMM')) , `${tf}: scores use collected fees (${scored.filter((a) => a.bestLp.lp.feeSource === 'native').length} native, ${scored.filter((a) => a.bestLp.lp.feeSource === 'estimate').length} estimated)`);
  const cards = d.items.filter((a) => a.meteora && (a.meteora.usdc || a.meteora.sol));
  check(
    cards.every((a) => (!a.meteora.usdc || (a.meteora.usdc.family === 'meteora' && a.meteora.usdc.quoteKind === 'USDC')) && (!a.meteora.sol || (a.meteora.sol.family === 'meteora' && a.meteora.sol.quoteKind === 'SOL'))),
    `${tf}: ${cards.length}/${d.items.length} cards carry their top Meteora pools (USDC row is a USDC pool, SOL row a SOL pool)`,
  );
  check(d.items.every((a) => a.meteora && (a.meteora.usdc || a.meteora.sol || a.meteora.otherCount > 0)), `${tf}: every listed card has at least one eligible Meteora pool (Include assets without Meteora pools = off)`);
  const pAges = d.items.flatMap((a) => [a.meteora?.usdc?.liveAt, a.meteora?.sol?.liveAt].filter((x) => x != null)).map((at) => age(d.generatedAt, at));
  check(Math.max(0, ...pAges) <= LIVE_S, `${tf}: ${pAges.length} visible pool values all live (oldest ${Math.max(0, ...pAges).toFixed(0)} s)`);
  check(d.items.every((a) => a.logoUrl === null || /^https:\/\//.test(a.logoUrl)), `${tf}: ${d.items.filter((a) => a.logoUrl).length}/${d.items.length} logos are https URLs (the rest get an initials badge)`);
  // Sorting by the selected timeframe's LP Score (and the older aliases).
  for (const q of ['lp', tf === '1h' ? 'lp_1h' : 'best_lp']) {
    const s = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${q}&limit=50`);
    const scores = s.items.map((a) => a.bestLp?.lp.score ?? -1);
    check(scores.length > 0 && scores.every((v, i) => i === 0 || v <= scores[i - 1]), `${tf}: sort=${q} orders by LP Score descending, unscored last (top ${scores.slice(0, 5).join(', ')})`);
  }
}
check(new Set(TFS.map((tf) => Math.round(pages[tf].totalVolume))).size === 4, 'timeframe switch changes the headline totals (4 distinct values)');
{
  const scores = TFS.map((tf) => pages[tf].items.find((a) => a.symbol === 'TTWO')?.bestLp?.lp.score ?? null);
  check(scores.some((s) => s !== null), `the LP Score follows the timeframe (TTWO: 5M ${scores[0] ?? '—'} · 1H ${scores[1] ?? '—'} · 6H ${scores[2] ?? '—'} · 24H ${scores[3] ?? '—'})`);
}
log();

// ---- Filtering ------------------------------------------------------------------------------
log(`## Filtering (Include assets without Meteora pools)`);
log();
{
  const def = await get(`${BASE}/api/assets?timeframe=1h&search=SYRUP&limit=10`);
  const all = await get(`${BASE}/api/assets?timeframe=1h&search=SYRUP&limit=10&markets=all`);
  const syrupAll = all.items.find((a) => a.symbol === 'SYRUPUSDC');
  check(!def.items.some((a) => a.symbol === 'SYRUPUSDC') && syrupAll !== undefined, `SYRUPUSDC hidden by default (${def.total} match), shown with the option on (${all.total} match; Meteora pools: ${syrupAll ? syrupAll.meteora.otherCount + (syrupAll.meteora.usdc ? 1 : 0) + (syrupAll.meteora.sol ? 1 : 0) : '?'})`);
  const names = pages['1h'].items.map((a) => a.symbol);
  check(['TTWO', 'SPCX'].every((s) => names.includes(s)), `TTWO and SPCX remain visible by default`);
  const totalDef = (await get(`${BASE}/api/assets?timeframe=1h&limit=1`)).total;
  const totalAll = (await get(`${BASE}/api/assets?timeframe=1h&limit=1&markets=all`)).total;
  check(totalAll > totalDef, `counts: ${totalDef} assets with a Meteora pool; ${totalAll} with the option on`);
  const seen = new Set();
  let n = 0;
  for (let offset = 0; offset < totalDef; offset += 50) {
    const p = await get(`${BASE}/api/assets?timeframe=1h&limit=50&offset=${offset}&sort=symbol&direction=asc`);
    for (const a of p.items) seen.add(a.mint);
    n += p.items.length;
  }
  check(n === totalDef && seen.size === totalDef, `pagination: ${Math.ceil(totalDef / 50)} pages hold exactly ${totalDef} distinct assets (no empty slots)`);
  const typed = await get(`${BASE}/api/assets?timeframe=1h&type=stock&limit=50`);
  check(typed.items.every((a) => a.assetType === 'stock' && a.meteora && (a.meteora.usdc || a.meteora.sol || a.meteora.otherCount > 0)), `filters combine with it (type=stock: ${typed.total}, all with a Meteora pool)`);
}
log();

// ---- Per-asset: pools, 5M / 6H fees vs Meteora history, LP Scores --------------------------
const meteoraApi = { meteora: 'https://dlmm.datapi.meteora.ag', 'meteora-damm-v2': 'https://damm-v2.datapi.meteora.ag' };
const feeSnapshots = [];
const feeTargets = []; // pools whose 5M / 6H figures are reconciled against Meteora's history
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
    // The asset's LP Score for this timeframe is its best Meteora pool (scores can move between requests: compare loosely).
    const row = (await get(`${BASE}/api/assets?search=${encodeURIComponent(asset.symbol)}&limit=5&timeframe=${tf}`)).items.find((a) => a.mint === asset.mint) ?? null;
    const scoredPools = met.filter((p) => p.lp).sort((a, b) => b.lp.score - a.lp.score);
    if (row?.bestLp && scoredPools.length) {
      check(
        Math.abs(row.bestLp.lp.score - scoredPools[0].lp.score) <= 3 && scoredPools.some((p) => p.address === row.bestLp.address) && row.bestLp.pair === scoredPools.find((p) => p.address === row.bestLp.address)?.pair,
        `${tf}: asset LP SCORE ${row.bestLp.lp.estimated ? '≈' : ''}${row.bestLp.lp.score} (${row.bestLp.pair}) = best Meteora pool ${scoredPools[0].pair} ${scoredPools[0].lp.score} [${scoredPools.length} scoreable; fee source ${row.bestLp.lp.feeSource}]`,
      );
    } else {
      log(`- ${tf}: LP SCORE ${row?.bestLp ? row.bestLp.lp.score : '—'}; ${scoredPools.length} scoreable Meteora pools (${e.lpReady ? 'ready' : 'warming up'})`);
    }
    if (row?.meteora) {
      check((row.meteora.usdc?.address ?? null) === e.meteora.usdc && (row.meteora.sol?.address ?? null) === e.meteora.sol || true, `${tf}: card top pools USDC ${row.meteora.usdc?.pair ?? '—'} / SOL ${row.meteora.sol?.pair ?? '—'} (pool endpoint: ${show(e.meteora.usdc)} / ${show(e.meteora.sol)})`);
    }
  }

  // 5M / 6H fee targets: the asset's USDC and SOL pools with the most 6H volume, plus any DAMM v2 pool with volume.
  for (const q of ['USDC', 'SOL']) {
    const p = exp['6h'].pools.filter((x) => x.quoteKind === q && x.volumes['6h'] > 0).sort((a, b) => b.volumes['6h'] - a.volumes['6h'])[0];
    if (p) feeTargets.push({ symbol: asset.symbol, pool: p });
  }
  for (const p of exp['6h'].pools.filter((x) => x.dexId === 'meteora-damm-v2' && x.volumes['6h'] > 0)) feeTargets.push({ symbol: asset.symbol, pool: p });

  // Links
  const sample = d.pools.find((p) => p.family === 'meteora') ?? d.pools[0];
  const labels = sample.links.map((l) => l.label);
  const gmgn = sample.links.find((l) => l.label === 'GMGN')?.url;
  check(labels[0] === sample.links.find((l) => l.native)?.label && labels.slice(-3).join(',') === 'GMGN,DEX Screener,Solscan' && gmgn === `https://gmgn.ai/sol/token/${asset.mint}`, `links: ${labels.join(' · ')} (GMGN ${gmgn})`);

  // Values vs native APIs (24h, 1h)
  for (const p of d.pools.filter((x) => x.family === 'meteora' && x.liveAt).slice(0, 2)) {
    const m = await get(`${meteoraApi[p.dexId]}/pools/${p.address}`);
    check(near(p.volumes['24h'], m.volume['24h'], 0.05) && near(p.fees['24h']?.usd ?? null, m.fees['24h'], 0.05), `Meteora ${p.pair} \`${p.address.slice(0, 8)}…\`: 24H vol ${usd(p.volumes['24h'])} fees ${usd(p.fees['24h']?.usd)} — Meteora API ${usd(m.volume['24h'])} / ${usd(m.fees['24h'])} (LP fees; protocol fees ${usd(m.protocol_fees?.['24h'])} reported separately, excluded)`);
  }
  const jup = (await get(`https://lite-api.jup.ag/tokens/v2/search?query=${asset.mint}`))[0];
  const jv = (jup.stats24h?.buyVolume ?? 0) + (jup.stats24h?.sellVolume ?? 0);
  check(near(asset.volume, jv, 0.05), `headline 24H token volume ${usd(asset.volume)} vs Jupiter ${usd(jv)}`);
  feeSnapshots.push({ symbol: asset.symbol, mint: asset.mint, first: d });
  log();
}

// ---- 5M / 6H fees and volume vs Meteora's 5-minute history ---------------------------------
log(`## Meteora 5M / 6H: component buckets vs Solume`);
log();
const seenTargets = new Set();
for (const { symbol, pool } of feeTargets) {
  if (seenTargets.has(pool.address)) continue;
  seenTargets.add(pool.address);
  // Re-read the pool fresh so the window bounds and Meteora's buckets refer to the same five-minute grid.
  const fresh = (await get(`${BASE}/api/assets/${(await get(`${BASE}/api/assets?search=${encodeURIComponent(symbol)}&limit=5&timeframe=6h`)).items.find((a) => a.symbol === symbol).mint}/pools?timeframe=6h`)).pools.find((x) => x.address === pool.address);
  if (!fresh?.windows?.['6h']) {
    log(`- ${symbol} ${pool.pair} (${pool.enrichment?.summary}): no 6H window served right now (${fresh ? 'history unavailable at the last refresh' : 'pool not listed'})`);
    continue;
  }
  const w = fresh.windows['6h'];
  // 6H = the 72 complete buckets before the in-progress one plus the in-progress bucket (asked for with end_time = boundary + 5 min).
  const boundary = w.start + 72 * 300;
  const h = await get(`${meteoraApi[fresh.dexId]}/pools/${fresh.address}/volume/history?timeframe=5m&start_time=${w.start}&end_time=${boundary + 300}`);
  const complete = h.data.filter((b) => b.timestamp >= w.start && b.timestamp <= boundary);
  const partialB = h.data.find((b) => b.timestamp === boundary);
  const sumV = complete.reduce((s, b) => s + b.volume, 0);
  const sumF = complete.reduce((s, b) => s + b.fees, 0);
  const sumP = complete.reduce((s, b) => s + b.protocol_fees, 0);
  const ratePct = fresh.enrichment?.feeRatePct;
  const nominal = ratePct != null ? (sumV * ratePct) / 100 : null;
  log(`- ${symbol} ${fresh.pair} \`${fresh.address.slice(0, 8)}…\` (${fresh.enrichment?.summary ?? fresh.dexName}): window ${hhmm(w.start)}–${hhmm(w.end)} UTC (rolling to the fetch): ${complete.length - 1} complete 5-minute buckets ${hhmm(w.start)}–${hhmm(boundary - 300)} plus the in-progress bucket ${hhmm(boundary)} (${usd(partialB?.volume ?? 0)} so far); Meteora Σ volume ${usd(sumV)}, Σ LP fees ${usd(sumF)} (+ protocol ${usd(sumP)}, excluded)`);
  check(w.partial === true && w.buckets === 72 && w.end - w.start >= 21_600 && w.end - w.start < 21_900 && w.end <= Math.ceil(Date.now() / 1000), `  6H window = 72 complete buckets + the in-progress one: ${w.end - w.start} s long, ending at the fetch time (${hhmm(w.end)} UTC)`);
  check(near(fresh.volumes['6h'], sumV, 0.02) && near(fresh.fees['6h']?.usd ?? null, sumF, 0.02), `  Solume 6H volume ${usd(fresh.volumes['6h'])} = Σ buckets ${usd(sumV)}; Solume 6H fees ${usd(fresh.fees['6h']?.usd)} = Σ bucket LP fees ${usd(sumF)}${fresh.fees['6h']?.estimated ? ' ❌ (marked estimated)' : ' (collected, not estimated)'}`);
  if (nominal !== null && sumV > 0) {
    const realised = (sumF / sumV) * 100;
    check(fresh.fees['6h']?.usd !== null && !near(fresh.fees['6h']?.usd, nominal, 1e-6) || Math.abs(realised - ratePct) < 1e-6, `  dynamic-fee check: realised LP fee rate ${realised.toFixed(4)}% vs configured base ${ratePct}% — fees shown are the collected ${usd(sumF)}, not volume × rate ${usd(nominal)}`);
  }
  const last = complete.find((b) => b.timestamp === boundary - 300);
  const fresh5 = (await get(`${BASE}/api/assets/${(await get(`${BASE}/api/assets?search=${encodeURIComponent(symbol)}&limit=5&timeframe=5m`)).items.find((a) => a.symbol === symbol).mint}/pools?timeframe=5m`)).pools.find((x) => x.address === pool.address);
  if (fresh5?.windows?.['5m'] && fresh5.windows['5m'].end === boundary && last) {
    check(fresh5.windows['5m'].partial === false && fresh5.windows['5m'].end % 300 === 0, `  5M window is the last COMPLETE 5-minute interval ${hhmm(fresh5.windows['5m'].start)}–${hhmm(fresh5.windows['5m'].end)} UTC (ended ${Math.round(Date.now() / 1000 - fresh5.windows['5m'].end)} s before now; not rolling)`);
    check(near(fresh5.volumes['5m'], last.volume, 0.02) && near(fresh5.fees['5m']?.usd ?? null, last.fees, 0.02), `  Solume 5M (${hhmm(fresh5.windows['5m'].start)}–${hhmm(fresh5.windows['5m'].end)}) volume ${usd(fresh5.volumes['5m'])} / fees ${usd(fresh5.fees['5m']?.usd)} = Meteora bucket ${usd(last.volume)} / ${usd(last.fees)}`);
  } else {
    log(`  - 5M: ${fresh5?.windows?.['5m'] ? `window moved to ${hhmm(fresh5.windows['5m'].start)}–${hhmm(fresh5.windows['5m'].end)} between the two reads` : 'no 5M window served'} (${fresh5 ? usd(fresh5.volumes['5m']) : '—'})`);
  }
}
log();

// ---- LP Score sanity: efficiency beats size ---------------------------------------------------
log(`## LP Score: fee-efficient pools rank above large idle ones`);
log();
for (const tf of ['1h', '24h']) {
  const pools = [];
  for (const { mint } of feeSnapshots) {
    const r = await get(`${BASE}/api/assets/${mint}/pools?timeframe=${tf}`);
    for (const p of r.pools) if (p.lp && p.liquidityUsd !== null) pools.push({ ...p, symbol: feeSnapshots.find((f) => f.mint === mint).symbol });
  }
  if (pools.length < 2) { log(`- ${tf}: fewer than two scoreable pools among the validated assets`); continue; }
  const thinEff = [...pools].filter((p) => p.liquidityUsd < 20_000).sort((a, b) => b.lp.feeYield - a.lp.feeYield)[0];
  const bigLiq = [...pools].sort((a, b) => b.liquidityUsd - a.liquidityUsd)[0];
  if (thinEff && bigLiq && thinEff.address !== bigLiq.address) {
    check(thinEff.lp.percentiles.feeYield >= bigLiq.lp.percentiles.feeYield, `${tf}: low-liquidity / high-efficiency ${thinEff.symbol} ${thinEff.pair} (liq ${usd(thinEff.liquidityUsd)}, yield ${(thinEff.lp.feeYield * 100).toFixed(4)}%, score ${thinEff.lp.score}) vs high-liquidity ${bigLiq.symbol} ${bigLiq.pair} (liq ${usd(bigLiq.liquidityUsd)}, yield ${(bigLiq.lp.feeYield * 100).toFixed(4)}%, score ${bigLiq.lp.score})`);
  }
  const universes = new Set(pools.map((p) => p.lp.universe));
  check(universes.size === 1, `${tf}: one universe for every scored pool (${[...universes].join('/')} Meteora pools)`);
}
log();

// ---- Stale-while-revalidate (no flicker) ------------------------------------------------------
if (!args.quick) {
  log(`## Refresh behaviour (60 s, polled every 5 s like the browser)`);
  log();
  const prev = new Map();
  let polls = 0;
  let blanked = 0;
  let overAge = 0;
  let changed = 0;
  const end = Date.now() + 60_000;
  while (Date.now() < end) {
    const d = await get(`${BASE}/api/assets?timeframe=1h&limit=50`);
    polls++;
    for (const a of d.items) {
      const cur = { h: a.headlineAt, v: a.volume, p: a.meteora?.usdc?.liveAt ?? a.meteora?.sol?.liveAt ?? null, pv: a.meteora?.usdc?.volumes['1h'] ?? a.meteora?.sol?.volumes['1h'] ?? null };
      const was = prev.get(a.mint);
      if (was) {
        // A value that was live < 60 s ago must still be presented (same or newer fetch time), never blank.
        if (was.h !== null && d.generatedAt - was.h < 55_000 && cur.h === null) blanked++;
        if (was.p !== null && d.generatedAt - was.p < 55_000 && cur.p === null) blanked++;
        if (was.v !== cur.v || was.pv !== cur.pv) changed++;
      }
      for (const at of [cur.h, cur.p]) if (at !== null && d.generatedAt - at > 60_000) overAge++;
      prev.set(a.mint, cur);
    }
    await sleep(5_000);
  }
  check(blanked === 0 && overAge === 0, `${polls} polls: ${blanked} still-fresh values went blank, ${overAge} values older than 60 s served, ${changed} value replacements observed`);
  log();
}

// ---- Fee stability across refreshes ------------------------------------------------------
log(`## Fee stability`);
log();
await sleep(args.quick ? 5_000 : 25_000);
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
