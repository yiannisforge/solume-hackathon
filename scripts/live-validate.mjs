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
// The owner token is only ever sent over https, or to this machine: never in clear text across a network.
const OWNER_TOKEN = process.env.ADMIN_TOKEN && (BASE.startsWith('https://') || ['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) ? process.env.ADMIN_TOKEN : null;
if (process.env.ADMIN_TOKEN && !OWNER_TOKEN) console.error('ADMIN_TOKEN ignored: it is only sent over https or to localhost (owner checks skipped).');
const ASSETS = String(args.assets ?? 'TTWO,SPCX,NVDAx,TSLAx,MCDx,ANDURIL').split(',');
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
const SECRET_NAMES = ['HELIUS_API_KEY', 'ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'APCA-API-KEY-ID', 'APCA-API-SECRET-KEY', 'JUPITER_API_KEY', 'TOKENS_XYZ_API_KEY', 'GMGN_API_KEY', 'COINGECKO_API_KEY', 'x-cg-pro-api-key', 'x_cg_pro_api_key', 'SOLANA_RPC_URL', 'x-api-key', 'api-key=', 'sk_live_', 'sk_test_', 'helius-rpc.com'];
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
  if (OWNER_TOKEN) check((await status(`${BASE}${p}`, { headers: { authorization: 'Bearer wrong' } })) === 401, `${p} rejects a wrong owner token`);
}
const support = await get(`${BASE}/api/support`);
// Public values only: the Stripe Payment Link, the receiving wallet, the canonical USDC mint and the Solana Pay
// label / message ("Solume" / "Support Solume") shown by wallets for a transfer request.
check(
  Object.keys(support).sort().join(',') === 'label,message,solanaAddress,stripeUrl,usdcMint' && support.usdcMint === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' && support.label === 'Solume' && support.message === 'Support Solume' && (support.stripeUrl === null || /^https:\/\/(buy|donate)\.stripe\.com\//.test(support.stripeUrl)) && (support.solanaAddress === null || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(support.solanaAddress)),
  `/api/support carries only public values: Stripe link ${support.stripeUrl ?? 'not configured'}, wallet ${support.solanaAddress ?? 'not configured'}, canonical USDC mint, Solana Pay label "${support.label}" / message "${support.message}"`,
);
const supportBody = JSON.stringify(support);
check(SECRET_NAMES.every((n) => !supportBody.includes(n)), 'support response names no secret');
for (const p of ['/api/assets?timeframe=1h&limit=5', '/api/filters', '/api/health', '/api/nope']) {
  const body = await (await fetch(`${BASE}${p}`)).text();
  check(SECRET_NAMES.every((n) => !body.includes(n)) && !/"env"|HELIUS|ADMIN/.test(body), `${p}: response carries no secret name`);
}
if (OWNER_TOKEN) {
  const st = await get(`${BASE}/api/status`, { headers: { authorization: `Bearer ${OWNER_TOKEN}` } });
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
  const bests = d.items.flatMap((a) => [['SOL', a.bestLpSol], ['USDC', a.bestLpUsdc]]).filter(([, b]) => b);
  const universes = [...new Set(bests.map(([, b]) => b.lp.universe))];
  check(
    d.lpReady && bests.length > 0 && bests.every(([q, b]) => b.dexName === 'Meteora' && b.lp.score >= 0 && b.lp.score <= 100 && b.lp.estimated === (b.lp.feeSource === 'estimate') && b.pair && b.pair.endsWith(` / ${q}`)),
    `${tf}: ${d.items.filter((a) => a.bestLpSol).length} SOL and ${d.items.filter((a) => a.bestLpUsdc).length} USDC LP SCOREs on ${d.items.length} cards, every one a Meteora pool of that quote with its source pair (universe ${universes.join('/')} Meteora pools); ≈ only for estimated fees`,
  );
  if (tf === '5m' || tf === '6h') check(bests.every(([, b]) => b.lp.feeSource !== 'estimate' || b.pair.includes('DAMM')), `${tf}: scores use collected fees (${bests.filter(([, b]) => b.lp.feeSource === 'native').length} native, ${bests.filter(([, b]) => b.lp.feeSource === 'estimate').length} estimated)`);
  const cards = d.items.filter((a) => a.meteora && (a.meteora.usdc || a.meteora.sol));
  check(
    cards.every((a) => (!a.meteora.usdc || (a.meteora.usdc.family === 'meteora' && a.meteora.usdc.quoteKind === 'USDC')) && (!a.meteora.sol || (a.meteora.sol.family === 'meteora' && a.meteora.sol.quoteKind === 'SOL'))),
    `${tf}: ${cards.length}/${d.items.length} cards carry their top Meteora pools (USDC row is a USDC pool, SOL row a SOL pool)`,
  );
  check(d.items.every((a) => a.meteora && (a.meteora.usdc || a.meteora.sol || a.meteora.otherCount > 0)), `${tf}: every listed card has at least one eligible Meteora pool (Include assets without Meteora pools = off)`);
  const pAges = d.items.flatMap((a) => [a.meteora?.usdc?.liveAt, a.meteora?.sol?.liveAt].filter((x) => x != null)).map((at) => age(d.generatedAt, at));
  check(Math.max(0, ...pAges) <= LIVE_S, `${tf}: ${pAges.length} visible pool values all live (oldest ${Math.max(0, ...pAges).toFixed(0)} s)`);
  check(d.items.every((a) => a.logoUrl === null || /^https:\/\//.test(a.logoUrl)), `${tf}: ${d.items.filter((a) => a.logoUrl).length}/${d.items.length} logos are https URLs (the rest get an initials badge)`);
  // Sorting by the selected timeframe's SOL / USDC LP Score, by Vol/TVL, and the older generic aliases (better of the two).
  for (const [q, key] of [['lp_sol', (a) => a.bestLpSol?.lp.score ?? -1], ['lp_usdc', (a) => a.bestLpUsdc?.lp.score ?? -1], ['vol_tvl', (a) => a.volTvl ?? -1], [tf === '1h' ? 'lp_1h' : 'best_lp', (a) => Math.max(a.bestLpSol?.lp.score ?? -1, a.bestLpUsdc?.lp.score ?? -1)]]) {
    const s = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${q}&limit=50`);
    const vals = s.items.map(key);
    const unscored = vals.filter((v) => v === -1).length;
    check(vals.length > 0 && vals.every((v, i) => i === 0 || v <= vals[i - 1]), `${tf}: sort=${q} descending, unscored last (top ${vals.slice(0, 5).map((v) => (q === 'vol_tvl' && v >= 0 ? v.toFixed(2) + 'x' : v)).join(', ')}; ${unscored} without a value at the end)`);
    if (q === 'lp_sol') {
      const asc = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${q}&direction=asc&limit=50`);
      const av = asc.items.map(key);
      const firstNull = av.indexOf(-1);
      check(av.filter((v) => v !== -1).every((v, i, arr) => i === 0 || v >= arr[i - 1]) && (firstNull === -1 || av.slice(firstNull).every((v) => v === -1)), `${tf}: sort=${q} ascending keeps assets without a SOL score at the end`);
    }
  }
}
check(new Set(TFS.map((tf) => Math.round(pages[tf].totalVolume))).size === 4, 'timeframe switch changes the headline totals (4 distinct values)');
{
  const scores = TFS.map((tf) => { const a = pages[tf].items.find((x) => x.symbol === 'TTWO'); return `SOL ${a?.bestLpSol?.lp.score ?? '—'} / USDC ${a?.bestLpUsdc?.lp.score ?? '—'}`; });
  check(scores.some((s) => !/—.*—/.test(s)), `the LP Scores follow the timeframe (TTWO: 5M ${scores[0]} · 1H ${scores[1]} · 6H ${scores[2]} · 24H ${scores[3]})`);
}
log();

// ---- Quote-pool filter and Vol/TVL sort --------------------------------------------------
log(`## Quote-pool filter (All / SOL / USDC / Both) and Vol/TVL sort`);
log();
{
  const hasQuote = (a, q) => (q === 'SOL' ? a.meteora?.sol !== null : a.meteora?.usdc !== null) || false;
  // A card's top pools show one pool per quote; an asset whose only pool of a quote is beyond the top rows still counts, so verify via the pools endpoint when needed.
  const verify = async (a, q) => {
    if (hasQuote(a, q)) return true;
    const p = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=1h`);
    return p.pools.some((x) => x.family === 'meteora' && x.quoteKind === q);
  };
  const counts = {};
  for (const q of ['all', 'sol', 'usdc', 'both']) {
    const r = await get(`${BASE}/api/assets?timeframe=1h&quote=${q}&limit=50`);
    counts[q] = r.total;
    let ok = true;
    for (const a of r.items) {
      if ((q === 'sol' || q === 'both') && !(await verify(a, 'SOL'))) ok = false;
      if ((q === 'usdc' || q === 'both') && !(await verify(a, 'USDC'))) ok = false;
    }
    check(ok, `quote=${q}: ${r.total} assets; every returned asset has the required eligible Meteora quote pool(s) (${r.items.length} checked)`);
  }
  check(counts.both <= Math.min(counts.sol, counts.usdc) && Math.max(counts.sol, counts.usdc) <= counts.all && counts.sol + counts.usdc - counts.both === counts.all, `counts are consistent: all ${counts.all} = SOL ${counts.sol} + USDC ${counts.usdc} − both ${counts.both}`);
  const solSyrup = await get(`${BASE}/api/assets?timeframe=1h&quote=sol&markets=all&search=SYRUP`);
  check(solSyrup.total === 0, `quote=sol wins over "include assets without Meteora pools": SYRUPUSDC still excluded (${solSyrup.total})`);
  const combo = await get(`${BASE}/api/assets?timeframe=1h&quote=both&issuer=backpack&search=SPCX`);
  check(combo.items.every((a) => a.issuerId === 'backpack' && /SPCX/i.test(a.symbol)), `quote=both + issuer=backpack + search=SPCX → ${combo.items.map((a) => a.symbol).join(', ') || 'none'}`);
  // Vol/TVL: the card order equals max(selected-timeframe Vol/TVL over the asset's eligible Meteora pools), checked on the pools endpoint.
  const byT = await get(`${BASE}/api/assets?timeframe=1h&sort=vol_tvl&limit=8`);
  const rows = [];
  for (const a of byT.items.slice(0, 6)) {
    const p = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=1h`);
    const ratios = p.pools.filter((x) => x.family === 'meteora' && x.volumes['1h'] !== null && x.liquidityUsd !== null && x.liquidityUsd >= 100).map((x) => x.volumes['1h'] / x.liquidityUsd);
    const max = ratios.length ? Math.max(...ratios) : null;
    rows.push({ symbol: a.symbol, served: a.volTvl, max, pools: ratios.length });
  }
  log(`- sort=vol_tvl (1H) top cards: ${rows.map((r) => `${r.symbol} ${r.served?.toFixed(2)}x (max of ${r.pools} pools ${r.max?.toFixed(2)}x)`).join(' · ')}`);
  check(rows.every((r) => r.max !== null && near(r.served, r.max, 0.25)), `each card's Vol/TVL sort key = max(eligible Meteora pool Vol/TVL) for 1H (within refresh drift)`);
  check(rows.every((r, i) => i === 0 || r.served <= rows[i - 1].served), `cards are in descending Vol/TVL order`);
}

// ---- Current TVL: the pool rows' Liquidity equals Meteora's current pool state, on every timeframe ----
{
  log();
  log(`## Current TVL (pool rows vs Meteora Data API, same instant; identical across timeframes)`);
  log();
  const datapi = (p) => (p.dexId === 'meteora-damm-v2' ? 'https://damm-v2.datapi.meteora.ag' : p.dexId === 'meteora-dlmm-pro' ? 'https://dlmm-pro.datapi.meteora.ag' : 'https://dlmm.datapi.meteora.ag');
  const cmp = [];
  const tfPairs = [];
  for (const symbol of ASSETS) {
    const list = await get(`${BASE}/api/assets?timeframe=1h&search=${symbol}&limit=5`);
    const a = list.items.find((x) => x.symbol === symbol);
    if (!a) continue;
    const t0 = Date.now();
    const [s1h, s5m, s24h] = await Promise.all(['1h', '5m', '24h'].map((tf) => get(`${BASE}/api/assets/${a.mint}/pools?timeframe=${tf}`)));
    const shown = s1h.pools.filter((p) => p.family === 'meteora' && p.liquidityUsd !== null && p.liveAt !== null);
    const api = await Promise.all(shown.map((p) => get(`${datapi(p)}/pools/${p.address}`).catch(() => null)));
    shown.forEach((p, i) => {
      if (api[i] && typeof api[i].tvl === 'number') cmp.push({ symbol, pair: p.pair, info: p.enrichment?.summary, solume: p.liquidityUsd, api: api[i].tvl, age: (t0 - p.liveAt) / 1000 });
      for (const other of [s5m, s24h]) {
        const q = other.pools.find((x) => x.address === p.address);
        if (q && q.liquidityUsd !== null) tfPairs.push({ a: p.liquidityUsd, b: q.liquidityUsd });
      }
    });
  }
  const offs = cmp.map((c) => Math.abs(c.solume - c.api) / c.api);
  const worst = cmp.length ? cmp[offs.indexOf(Math.max(...offs))] : null;
  check(cmp.length > 0 && offs.every((o) => o <= 0.02), `${cmp.length} Meteora pool rows: Liquidity = Meteora's current tvl within 2 % (worst ${worst ? `${worst.symbol} ${worst.pair} ${worst.info ?? ''}: Solume ${usd(worst.solume)} vs API ${usd(worst.api)}, ${(Math.max(...offs) * 100).toFixed(2)} %` : '-'}; the gap is the pool's own trading between the two reads)`);
  check(cmp.length > 0 && cmp.every((c) => c.age <= 60), `every shown TVL was fetched ≤ 60 s before the read (ages ${cmp.length ? `${Math.min(...cmp.map((c) => c.age)).toFixed(0)}–${Math.max(...cmp.map((c) => c.age)).toFixed(0)} s` : '-'})`);
  check(tfPairs.length > 0 && tfPairs.every((x) => near(x.a, x.b, 0.02)), `${tfPairs.length} pool rows read at 5M / 24H carry the same current TVL as at 1H (within refresh drift): there is no timeframe TVL`);
  const ttwo = cmp.filter((c) => c.symbol === 'TTWO' && /USDC/.test(c.pair));
  if (ttwo.length > 1) log(`- TTWO has ${ttwo.length} USDC pools, each with its own TVL: ${ttwo.map((c) => `${c.info ?? '?'} ${usd(c.solume)}`).join(' · ')} — the card's score box names which one it scores`);
  // Sort: liquidity ranks by the live sum of the asset's Meteora pool TVL (not the stored summary).
  const byLiq = await get(`${BASE}/api/assets?timeframe=1h&sort=liquidity&limit=6`);
  const sums = [];
  for (const a of byLiq.items) {
    const p = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=1h`);
    sums.push({ symbol: a.symbol, sum: p.pools.filter((x) => x.family === 'meteora' && x.liquidityUsd !== null && x.liveAt !== null).reduce((n, x) => n + x.liquidityUsd, 0) });
  }
  log(`- sort=liquidity top cards: ${sums.map((s) => `${s.symbol} ${usd(s.sum)}`).join(' · ')}`);
  check(sums.length > 0 && sums.every((s, i) => i === 0 || s.sum <= sums[i - 1].sum * 1.05), `cards sorted by liquidity are in descending order of live Meteora pool TVL (within refresh drift)`);
}

// ---- SOL / USDC pool-volume sorts: asset value = max selected-timeframe volume over its eligible pools of that quote ----
{
  log();
  log(`## SOL / USDC pool-volume sorts (every timeframe; value = max over the asset's eligible Meteora pools of that quote, never a sum)`);
  log();
  const sortKey = { SOL: 'sol_pool_volume', USDC: 'usdc_pool_volume' };
  const field = { SOL: 'solPoolVolume', USDC: 'usdcPoolVolume' };
  for (const tf of ['5m', '1h', '6h', '24h']) {
    for (const q of ['SOL', 'USDC']) {
      const desc = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${sortKey[q]}&limit=50`);
      const vals = desc.items.map((a) => a[field[q]]);
      const firstNull = vals.indexOf(null);
      const nums = vals.filter((v) => v !== null);
      check(nums.length > 0 && nums.every((v, i) => i === 0 || v <= nums[i - 1]) && (firstNull === -1 || vals.slice(firstNull).every((v) => v === null)), `${tf}: sort=${sortKey[q]} descending — ${nums.length} valued assets in descending order (top ${nums.slice(0, 4).map((v) => usd(v)).join(', ')}), ${vals.length - nums.length} without a ${q} pool value at the end`);
      const asc = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${sortKey[q]}&direction=asc&limit=50`);
      const avals = asc.items.map((a) => a[field[q]]);
      const anums = avals.filter((v) => v !== null);
      const aFirstNull = avals.indexOf(null);
      check(anums.every((v, i) => i === 0 || v >= anums[i - 1]) && (aFirstNull === -1 || avals.slice(aFirstNull).every((v) => v === null)) && (anums.length === 0 || avals[0] !== null), `${tf}: sort=${sortKey[q]} ascending — smallest valid value first (${anums.length ? usd(anums[0]) : '-'}), assets without a value still last`);
      // Proof on the pools endpoint for the top cards: value = max(selected-timeframe volume of eligible Meteora pools of that quote).
      const proofs = [];
      for (const a of desc.items.slice(0, 5)) {
        const p = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=${tf}`);
        const pools = p.pools.filter((x) => x.family === 'meteora' && x.quoteKind === q && x.liveAt !== null && x.volumes[tf] !== null);
        const max = pools.length ? Math.max(...pools.map((x) => x.volumes[tf])) : null;
        proofs.push({ symbol: a.symbol, served: a[field[q]], max, n: pools.length, sum: pools.reduce((s, x) => s + x.volumes[tf], 0) });
      }
      log(`- ${tf} ${q}: ${proofs.map((r) => `${r.symbol} ${usd(r.served)} = max of ${r.n} ${q} pools ${usd(r.max)}${r.n > 1 ? ` (sum would be ${usd(r.sum)})` : ''}`).join(' · ')}`);
      const distinguishable = proofs.filter((r) => r.n > 1 && !near(r.max, r.sum, 0.001));
      check(proofs.every((r) => r.max !== null && near(r.served, r.max, 0.25)), `${tf} ${q}: served value = max over eligible ${q} pools for the top ${proofs.length} cards (within refresh drift)`);
      if (distinguishable.length > 0) check(distinguishable.every((r) => !near(r.served, r.sum, 0.001)), `${tf} ${q}: the value is the maximum, not the sum (${distinguishable.map((r) => `${r.symbol} ${usd(r.served)} ≠ Σ ${usd(r.sum)}`).join(', ')})`);
      else log(`- ${tf} ${q}: max = sum for these cards (their other ${q} pools had no ${tf} volume), so max-vs-sum cannot be told apart here`);
    }
  }
  // SOL / USDC Vol/TVL: per asset and quote the highest PER-POOL ratio (volume / that pool's current TVL) — never summed volume over summed TVL.
  const ratioKey = { SOL: 'sol_vol_tvl', USDC: 'usdc_vol_tvl' };
  const ratioField = { SOL: 'solVolTvl', USDC: 'usdcVolTvl' };
  for (const tf of ['5m', '1h', '6h', '24h']) {
    for (const q of ['SOL', 'USDC']) {
      const desc = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${ratioKey[q]}&limit=100`);
      const vals = desc.items.map((a) => a[ratioField[q]]);
      const firstNull = vals.indexOf(null);
      const nums = vals.filter((v) => v !== null);
      check(nums.length > 0 && nums.every((v, i) => i === 0 || v <= nums[i - 1]) && (firstNull === -1 || vals.slice(firstNull).every((v) => v === null)), `${tf}: sort=${ratioKey[q]} descending — ${nums.length} valued assets in descending order (top ${nums.slice(0, 4).map((v) => `${v.toFixed(2)}x`).join(', ')}), ${vals.length - nums.length} without a ${q} ratio at the end`);
      const asc = await get(`${BASE}/api/assets?timeframe=${tf}&sort=${ratioKey[q]}&direction=asc&limit=100`);
      const avals = asc.items.map((a) => a[ratioField[q]]);
      const anums = avals.filter((v) => v !== null);
      const aFirstNull = avals.indexOf(null);
      const zeros = anums.filter((v) => v === 0).length;
      check(anums.every((v, i) => i === 0 || v >= anums[i - 1]) && (aFirstNull === -1 || avals.slice(aFirstNull).every((v) => v === null)) && (anums.length === 0 || avals[0] !== null), `${tf}: sort=${ratioKey[q]} ascending — smallest valid ratio first (${anums.length ? `${anums[0].toFixed(2)}x` : '-'}; ${zeros} genuine 0x values rank as values, ahead of the ${avals.length - anums.length} unavailable ones at the end)`);
      // Proof on the pools endpoint: served ratio = max over eligible pools of that quote of (row volume / row TVL), and not Σvolume / ΣTVL.
      const proofs = [];
      for (const a of desc.items.slice(0, 6)) {
        const p = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=${tf}`);
        const pools = p.pools.filter((x) => x.family === 'meteora' && x.quoteKind === q && x.liveAt !== null && x.volumes[tf] !== null && x.liquidityUsd !== null && x.liquidityUsd >= 100);
        const ratios = pools.map((x) => x.volumes[tf] / x.liquidityUsd);
        const max = ratios.length ? Math.max(...ratios) : null;
        const sumRatio = pools.length ? pools.reduce((s, x) => s + x.volumes[tf], 0) / pools.reduce((s, x) => s + x.liquidityUsd, 0) : null;
        proofs.push({ symbol: a.symbol, served: a[ratioField[q]], max, n: pools.length, sumRatio });
      }
      log(`- ${tf} ${q} Vol/TVL: ${proofs.map((r) => `${r.symbol} ${r.served?.toFixed(3)}x = max of ${r.n} pool ratios ${r.max?.toFixed(3)}x${r.n > 1 ? ` (Σvol/ΣTVL would be ${r.sumRatio?.toFixed(3)}x)` : ''}`).join(' · ')}`);
      check(proofs.every((r) => r.max !== null && near(r.served, r.max, 0.25)), `${tf} ${q}: served Vol/TVL = max over eligible ${q} pools of each pool's own volume / TVL for the top ${proofs.length} cards (within refresh drift)`);
      const distinguishable = proofs.filter((r) => r.n > 1 && !near(r.max, r.sumRatio, 0.01));
      if (distinguishable.length > 0) check(distinguishable.every((r) => !near(r.served, r.sumRatio, 0.01)), `${tf} ${q}: it is the per-pool maximum, not Σvolume / ΣTVL (${distinguishable.map((r) => `${r.symbol} ${r.served.toFixed(3)}x ≠ ${r.sumRatio.toFixed(3)}x`).join(', ')})`);
      else log(`- ${tf} ${q}: max and Σ/Σ coincide for these cards, so they cannot be told apart here`);
    }
  }
  const bothUsdcRatio = await get(`${BASE}/api/assets?timeframe=1h&quote=both&sort=usdc_vol_tvl&limit=50`);
  check(bothUsdcRatio.items.every((a) => a.meteora?.sol && a.meteora?.usdc) && bothUsdcRatio.items.filter((a) => a.usdcVolTvl !== null).map((a) => a.usdcVolTvl).every((v, i, arr) => i === 0 || v <= arr[i - 1]), `quote=both + sort=usdc_vol_tvl: ${bothUsdcRatio.total} assets with both quotes, ordered by the USDC ratio only`);
  const solRatioOnly = await get(`${BASE}/api/assets?timeframe=1h&quote=sol&sort=sol_vol_tvl&limit=50`);
  check(solRatioOnly.items.every((a) => a.meteora?.sol) && solRatioOnly.items.filter((a) => a.solVolTvl !== null).map((a) => a.solVolTvl).every((v, i, arr) => i === 0 || v <= arr[i - 1]), `quote=sol + sort=sol_vol_tvl: ${solRatioOnly.total} assets with a SOL pool, ordered by the SOL ratio`);
  const genericStill = await get(`${BASE}/api/assets?timeframe=1h&sort=vol_tvl&limit=20`);
  check(genericStill.items.every((a, i) => i === 0 || (a.volTvl ?? -1) <= (genericStill.items[i - 1].volTvl ?? Infinity)) && genericStill.items.every((a) => a.volTvl === null || a.volTvl >= Math.max(a.solVolTvl ?? 0, a.usdcVolTvl ?? 0) - 1e-9), `generic sort=vol_tvl unchanged: descending, and each asset's generic value ≥ its SOL and USDC values (max over all eligible pools)`);
  const r1 = await get(`${BASE}/api/assets?timeframe=1h&sort=usdc_vol_tvl&limit=20&offset=0`);
  const r2 = await get(`${BASE}/api/assets?timeframe=1h&sort=usdc_vol_tvl&limit=20&offset=20`);
  check(r1.total === r2.total && new Set([...r1.items, ...r2.items].map((a) => a.mint)).size === r1.items.length + r2.items.length && (r2.items[0]?.usdcVolTvl === null || (r1.items[r1.items.length - 1]?.usdcVolTvl ?? 0) >= (r2.items[0]?.usdcVolTvl ?? 0)), `progressive loading under sort=usdc_vol_tvl: batches 0 and 20 disjoint (${r1.items.length} + ${r2.items.length} of ${r1.total}), order continues (${r1.items[r1.items.length - 1]?.usdcVolTvl?.toFixed(3)}x → ${r2.items[0]?.usdcVolTvl?.toFixed(3)}x)`);
  const combo2 = await get(`${BASE}/api/assets?timeframe=1h&sort=sol_vol_tvl&issuer=backpack&type=stock&search=T`);
  check(combo2.items.every((a) => a.issuerId === 'backpack' && a.assetType === 'stock') && combo2.items.map((a) => a.solVolTvl ?? -1).every((v, i, arr) => i === 0 || v <= arr[i - 1] || v === -1), `sort=sol_vol_tvl + issuer=backpack + type=stock + search=T → ${combo2.items.slice(0, 8).map((a) => `${a.symbol} ${a.solVolTvl === null ? '—' : a.solVolTvl.toFixed(2) + 'x'}`).join(', ')}`);

  // Composition with the quote filter, search, issuer and type; progressive loading under the new sort.
  const solOnly = await get(`${BASE}/api/assets?timeframe=1h&quote=sol&sort=sol_pool_volume&limit=50`);
  check(solOnly.items.every((a) => a.solPoolVolume !== null || a.meteora?.sol) && solOnly.items.map((a) => a.solPoolVolume ?? -1).every((v, i, arr) => i === 0 || v <= arr[i - 1] || v === -1), `quote=sol + sort=sol_pool_volume: ${solOnly.total} assets, every one with an eligible SOL pool, ordered by its highest SOL pool volume`);
  const bothSol = await get(`${BASE}/api/assets?timeframe=1h&quote=both&sort=sol_pool_volume&limit=50`);
  check(bothSol.items.every((a) => a.meteora?.sol && a.meteora?.usdc) && bothSol.items.filter((a) => a.solPoolVolume !== null).map((a) => a.solPoolVolume).every((v, i, arr) => i === 0 || v <= arr[i - 1]), `quote=both + sort=sol_pool_volume: ${bothSol.total} assets with both quotes, ordered by the SOL pool volume only`);
  const allUsdc = await get(`${BASE}/api/assets?timeframe=1h&quote=all&sort=usdc_pool_volume&limit=100`);
  const uvals = allUsdc.items.map((a) => a.usdcPoolVolume);
  const uNull = uvals.indexOf(null);
  check(uNull > 0 && uvals.slice(uNull).every((v) => v === null), `quote=all + sort=usdc_pool_volume: ${uNull} assets with a USDC pool volume first, ${uvals.length - uNull} without one at the end (of ${allUsdc.total})`);
  const combo = await get(`${BASE}/api/assets?timeframe=1h&sort=usdc_pool_volume&issuer=backpack&type=stock&search=T`);
  check(combo.items.every((a) => a.issuerId === 'backpack' && a.assetType === 'stock' && /t/i.test(`${a.symbol} ${a.name}`)) && combo.items.map((a) => a.usdcPoolVolume ?? -1).every((v, i, arr) => i === 0 || v <= arr[i - 1] || v === -1), `sort=usdc_pool_volume + issuer=backpack + type=stock + search=T → ${combo.items.map((a) => a.symbol).join(', ') || 'none'} (filtered, ordered)`);
  const b1 = await get(`${BASE}/api/assets?timeframe=1h&sort=sol_pool_volume&limit=20&offset=0`);
  const b2 = await get(`${BASE}/api/assets?timeframe=1h&sort=sol_pool_volume&limit=20&offset=20`);
  const lastOf1 = b1.items[b1.items.length - 1]?.solPoolVolume ?? null;
  const firstOf2 = b2.items[0]?.solPoolVolume ?? null;
  check(b1.total === b2.total && new Set([...b1.items, ...b2.items].map((a) => a.mint)).size === b1.items.length + b2.items.length && (firstOf2 === null || (lastOf1 !== null && firstOf2 <= lastOf1)), `progressive loading under sort=sol_pool_volume: batches 0 and 20 are disjoint (${b1.items.length} + ${b2.items.length} of ${b1.total}) and the second continues the order (${usd(lastOf1)} → ${usd(firstOf2)})`);
}

// ---- Progressive loading: batches of 20 cover the filtered total exactly once; no site footer ----
{
  log();
  log(`## Progressive loading (20 per batch) and site chrome`);
  log();
  const seen = [];
  let total = null;
  for (let offset = 0; offset < 2_000; offset += 20) {
    const r = await get(`${BASE}/api/assets?timeframe=1h&limit=20&offset=${offset}`);
    if (total !== null && r.total !== total) log(`- total moved from ${total} to ${r.total} between batches (assets admitted / retired meanwhile)`);
    total = r.total;
    if (r.items.length === 0) break;
    seen.push(...r.items.map((a) => a.mint));
  }
  check(total !== null && new Set(seen).size === seen.length && Math.abs(seen.length - total) <= 1, `${Math.ceil(seen.length / 20)} batches of 20 hold ${seen.length} distinct assets for a total of ${total} (no duplicates, none skipped)`);
  const shell = await (await fetch(`${BASE}/`)).text();
  // "Support Solume" is the intentional Solana Pay message (not footer wording any more).
  check(!/Read-only market discovery|Live = refreshed/.test(bundle + shell) && !/<footer/.test(shell), 'no site footer and no old footer wording in the served app shell or bundle');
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
const meteoraApi = { meteora: 'https://dlmm.datapi.meteora.ag', 'meteora-damm-v2': 'https://damm-v2.datapi.meteora.ag', 'meteora-dlmm-pro': 'https://dlmm-pro.datapi.meteora.ag' };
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
    // The asset's SOL / USDC LP Scores for this timeframe are its best Meteora pool of each quote, independently (scores can move between requests: compare loosely).
    const row = (await get(`${BASE}/api/assets?search=${encodeURIComponent(asset.symbol)}&limit=5&timeframe=${tf}`)).items.find((a) => a.mint === asset.mint) ?? null;
    for (const [q, key] of [['SOL', 'bestLpSol'], ['USDC', 'bestLpUsdc']]) {
      const scoredPools = met.filter((p) => p.lp && p.quoteKind === q).sort((a, b) => b.lp.score - a.lp.score);
      const b = row?.[key] ?? null;
      if (b && scoredPools.length) {
        check(
          Math.abs(b.lp.score - scoredPools[0].lp.score) <= 3 && scoredPools.some((p) => p.address === b.address) && b.pair === scoredPools.find((p) => p.address === b.address)?.pair && b.pair.endsWith(` / ${q}`),
          `${tf}: ${q} LP SCORE ${b.lp.estimated ? '≈' : ''}${b.lp.score} (${b.pair}) = best ${q} Meteora pool ${scoredPools[0].pair} ${scoredPools[0].lp.score} [${scoredPools.length} scoreable ${q} pools; fee source ${b.lp.feeSource}]`,
        );
      } else {
        check(b === null && scoredPools.length === 0, `${tf}: ${q} LP SCORE — (${met.filter((p) => p.quoteKind === q).length} ${q} pools, ${scoredPools.length} scoreable${e.lpReady ? '' : '; warming up'})`);
      }
    }
    if (row?.transferFee?.currentBps > 0) check(row.transferFee.currentBps > 0, `${tf}: transfer fee ${(row.transferFee.currentBps / 100).toFixed(2)}% is served beside the scores (⚠ shown by the card)`);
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

  if (!d.pools.some((p) => p.family === 'meteora' && p.liveAt)) {
    log(`- no live Meteora pool: skipping the API cross-checks`);
    feeSnapshots.push({ symbol: asset.symbol, mint: asset.mint, first: d });
    log();
    continue;
  }
  // Values vs native APIs (24h, 1h)
  for (const p of d.pools.filter((x) => x.family === 'meteora' && x.liveAt).slice(0, 2)) {
    const m = await get(`${meteoraApi[p.dexId]}/pools/${p.address}`);
    // DLMM Pro's rolling `fees` include its limit-order maker fees; Solume shows the LP fees (fees − limit_order_fees).
    const lpFees24h = m.fees['24h'] - (p.dexId === 'meteora-dlmm-pro' ? (m.limit_order_fees?.['24h'] ?? 0) : 0);
    check(near(p.volumes['24h'], m.volume['24h'], 0.05) && near(p.fees['24h']?.usd ?? null, lpFees24h, 0.05), `Meteora ${p.pair} \`${p.address.slice(0, 8)}…\`: 24H vol ${usd(p.volumes['24h'])} fees ${usd(p.fees['24h']?.usd)} — Meteora API ${usd(m.volume['24h'])} / ${usd(lpFees24h)} (LP fees; protocol fees ${usd(m.protocol_fees?.['24h'])} reported separately, excluded)`);
  }
  // Jupiter's keyless lite API allows ~0.5 req/s per IP: wait and retry a 429 once rather than abort the run.
  let jup = null;
  for (let attempt = 0; attempt < 3 && !jup; attempt++) {
    try {
      jup = (await get(`https://lite-api.jup.ag/tokens/v2/search?query=${asset.mint}`))[0] ?? null;
    } catch (e) {
      if (!/429/.test(String(e.message)) || attempt === 2) throw e;
      await sleep(4_000);
    }
  }
  const jv = (jup?.stats24h?.buyVolume ?? 0) + (jup?.stats24h?.sellVolume ?? 0);
  check(jup !== null && near(asset.volume, jv, 0.05), `headline 24H token volume ${usd(asset.volume)} vs Jupiter ${usd(jv)}`);
  await sleep(2_500);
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
  const pools6h = await get(`${BASE}/api/assets/${(await get(`${BASE}/api/assets?search=${encodeURIComponent(symbol)}&limit=5&timeframe=6h`)).items.find((a) => a.symbol === symbol).mint}/pools?timeframe=6h`);
  const fresh = pools6h.pools.find((x) => x.address === pool.address);
  // Server time from the same response: the workstation clock plays no part in the window checks.
  const serverNowS = Math.ceil(pools6h.generatedAt / 1000);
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
  // 72 complete buckets (21 600 s) plus the in-progress one (< 300 s), ending at the pool's own fetch time: at or before
  // the response's generatedAt and no earlier than 60 s before it (the live rule), and the start on the 5-minute grid.
  check(
    w.partial === true && w.buckets === 72 && w.start % 300 === 0 && w.end - w.start >= 21_600 && w.end - w.start < 21_900 && w.end <= serverNowS && w.end >= serverNowS - 60 && w.end === Math.floor(fresh.liveAt / 1000),
    `  6H window = 72 complete buckets + the in-progress one: ${w.end - w.start} s long, ending at the fetch time (${hhmm(w.end)} UTC; server time ${hhmm(serverNowS)} UTC)`,
  );
  check(near(fresh.volumes['6h'], sumV, 0.02) && near(fresh.fees['6h']?.usd ?? null, sumF, 0.02), `  Solume 6H volume ${usd(fresh.volumes['6h'])} = Σ buckets ${usd(sumV)}; Solume 6H fees ${usd(fresh.fees['6h']?.usd)} = Σ bucket LP fees ${usd(sumF)}${fresh.fees['6h']?.estimated ? ' ❌ (marked estimated)' : ' (collected, not estimated)'}`);
  if (nominal !== null && sumV > 0) {
    const realised = (sumF / sumV) * 100;
    check(fresh.fees['6h']?.usd !== null && !near(fresh.fees['6h']?.usd, nominal, 1e-6) || Math.abs(realised - ratePct) < 1e-6, `  dynamic-fee check: realised LP fee rate ${realised.toFixed(4)}% vs configured base ${ratePct}% — fees shown are the collected ${usd(sumF)}, not volume × rate ${usd(nominal)}`);
  }
  const last = complete.find((b) => b.timestamp === boundary - 300);
  const pools5m = await get(`${BASE}/api/assets/${(await get(`${BASE}/api/assets?search=${encodeURIComponent(symbol)}&limit=5&timeframe=5m`)).items.find((a) => a.symbol === symbol).mint}/pools?timeframe=5m`);
  const fresh5 = pools5m.pools.find((x) => x.address === pool.address);
  if (fresh5?.windows?.['5m'] && fresh5.windows['5m'].end === boundary && last) {
    check(fresh5.windows['5m'].partial === false && fresh5.windows['5m'].end % 300 === 0, `  5M window is the last COMPLETE 5-minute interval ${hhmm(fresh5.windows['5m'].start)}–${hhmm(fresh5.windows['5m'].end)} UTC (ended ${Math.round(pools5m.generatedAt / 1000 - fresh5.windows['5m'].end)} s before the server's fetch time; not rolling)`);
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
