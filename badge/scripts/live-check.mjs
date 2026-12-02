#!/usr/bin/env node
/**
 * The deployed badge API checked against the deployed website API it is a view of (read-only GETs, paced).
 *
 *   - the website's own routes still answer as before (health, list, filters, config, market status, support; owner
 *     routes closed)
 *   - /api/badge/v1/markets for every timeframe x sort: the same assets in the same order as the website's list with
 *     the matching sort, the same figures (exactly when both answers come from the same snapshot, closely otherwise),
 *     every answer under BADGE_MAX_BYTES as a badge receives it
 *   - paging covers every asset once
 *   - /api/badge/v1/assets/:mint: the website's Meteora pools for that asset (DLMM, DLMM Pro, DAMM v2), all timeframes
 *   - the SOL reference (USD / SOL display), freshness and states, errors, headers
 *
 * Usage: node badge/scripts/live-check.mjs [--url=https://solume.fun] [--pace=1000] [--out=badge/dist/live-check.json]
 * Exit code 1 when a check fails. It stops at once if Cloudflare (not the Worker) answers a request.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BADGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const BASE = String(args.url ?? 'https://solume.fun').replace(/\/$/, '');
const PACE_MS = Number(args.pace ?? 1000);
const OUT = String(args.out ?? join(BADGE, 'dist', 'live-check.json'));

const MAX_BYTES = 3000;
const TFS = ['5m', '15m', '30m', '1h', '6h', '24h'];
const SORTS = { vol: 'volume', lps: 'lp:sol:meteora', lpu: 'lp:usdc:meteora', pvs: 'pool_volume:sol:meteora', pvu: 'pool_volume:usdc:meteora', vts: 'vol_tvl:sol:meteora', vtu: 'vol_tvl:usdc:meteora' };
const KINDS = { meteora: 0, 'meteora-dlmm-pro': 1, 'meteora-damm-v2': 2 };
const KIND_NAMES = ['DLMM', 'DLMM Pro', 'DAMM v2'];
const HEADLINE = ['live', 'stale', 'refreshing', 'none'];
const LP_STATE = ['ranked', 'refreshing', 'warming', 'expired'];

const report = { base: BASE, startedAt: new Date().toISOString(), requests: 0, checks: [], failures: [], notes: [], sizes: { markets: { max: 0, at: '' }, asset: { max: 0, at: '' } } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const check = (ok, msg, detail) => {
  report.checks.push({ ok, msg });
  if (!ok) report.failures.push(detail ? `${msg}: ${detail}` : msg);
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}${!ok && detail ? `\n       ${detail}` : ''}`);
  return ok;
};
const note = (msg) => { report.notes.push(msg); console.log(`     ${msg}`); };

let freeAt = 0;
/** Requests are paced: `n` of them take `n` turns. */
async function turn(n = 1) {
  const wait = freeAt - Date.now();
  if (wait > 0) await sleep(wait);
  freeAt = Date.now() + PACE_MS * n;
}

/** One paced GET (or another method). A challenge or a block by Cloudflare itself ends the run: it is a finding. */
async function get(path, init = {}) {
  await turn();
  return request(path, init);
}

/**
 * Two answers built at the same moment, to compare: both at once, and both past the 5 s edge cache (the header the
 * web app's own manual refresh sends), so neither is an older copy than the other.
 */
async function both(a, b) {
  await turn(2);
  const fresh = { headers: { 'x-solume-refresh': '1' } };
  return Promise.all([request(a, fresh), request(b, fresh)]);
}

async function request(path, init = {}) {
  report.requests++;
  const res = await fetch(BASE + path, { redirect: 'manual', ...init, headers: { accept: 'application/json', ...(init.headers ?? {}) } });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  const mitigated = res.headers.get('cf-mitigated');
  if (mitigated || ((res.status === 403 || res.status === 429) && json === null)) {
    check(false, `Cloudflare answered instead of the Worker: ${res.status} on ${path}`, `cf-mitigated=${mitigated} after ${report.requests} requests at one per ${PACE_MS} ms; body starts ${JSON.stringify(text.slice(0, 80))}`);
    finish();
  }
  return { status: res.status, text, json, headers: res.headers, wire: Buffer.byteLength(JSON.stringify(text)) - 2, serverTime: Date.parse(res.headers.get('date') ?? '') };
}

const sig = (v, d = 6) => (v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toPrecision(d)));
const close = (a, b, tol) => a === b || (a !== null && b !== null && Math.abs(a - b) <= Math.max(Math.abs(b) * tol, 1e-9));
/** The time (ms) a badge age stands for, as a range: `t` is whole seconds and the age is rounded. */
const sameTime = (t, ageS, at) => ageS !== null && at !== null && at >= (t - ageS) * 1000 - 600 && at <= (t - ageS) * 1000 + 1600;

function sizeOf(kind, r, path) {
  if (r.wire > report.sizes[kind].max) report.sizes[kind] = { max: r.wire, at: path };
  return r.wire;
}

/** What the website's list item says a badge market row must be. */
function rowFromWeb(a, s) {
  const shown = a.headlineAt !== null && (a.headlineStatus === 'live' || a.headlineStatus === 'stale');
  const change = shown && a.priceChange !== null && Number.isFinite(a.priceChange) ? (Math.abs(a.priceChange) >= 100 ? sig(a.priceChange) : Number(a.priceChange.toFixed(4))) : null;
  const metric = s === 'pvs' ? sig(a.solPoolVolume) : s === 'pvu' ? sig(a.usdcPoolVolume) : s === 'vts' ? sig(a.solVolTvl, 4) : s === 'vtu' ? sig(a.usdcVolTvl, 4) : null;
  return { price: shown ? sig(a.priceUsd, 7) : null, change, volume: shown ? sig(a.volume) : null, lpSol: a.bestLpSol?.lp.score ?? null, lpUsdc: a.bestLpUsdc?.lp.score ?? null, metric, status: HEADLINE.indexOf(a.headlineStatus) };
}

const tally = { combos: 0, exactCombos: 0, rows: 0, exactRows: 0, movedRows: 0, headline: {}, lp: {}, kinds: [0, 0, 0], poolRows: 0, exactPools: 0, movedPools: 0, noScore: {} };

/** A badge markets page against the website's list for the same timeframe and sort. Returns the differences. */
function compareMarkets(b, w, s) {
  const diffs = [];
  let moved = 0;
  if (b.total !== w.total) diffs.push(`total ${b.total} vs ${w.total}`);
  const sameRanking = sameTime(b.t, b.lp[2], w.lpStateByVenue?.meteora?.rankedAt ?? null);
  const webByMint = new Map(w.items.map((a) => [a.mint, a]));
  const order = b.rows.map((r) => r[1]).join() === w.items.map((a) => a.mint).join();
  for (const r of b.rows) {
    const a = webByMint.get(r[1]);
    if (!a) { moved++; continue; } // at the page's edge when the order moved between the two requests
    const e = rowFromWeb(a, s);
    const sameSnapshot = e.price === null ? r[2] === null : sameTime(b.t, r[9], a.headlineAt);
    const got = { price: r[2], change: r[3], volume: r[4], lpSol: r[5], lpUsdc: r[6], metric: r[7], status: r[8] };
    const exact = Object.keys(e).every((k) => e[k] === got[k]);
    if (exact) { tally.exactRows++; continue; }
    // Not the same snapshot or ranking on both sides (a refresh fell between the two requests): the figures must still be close.
    const near = close(got.price, e.price, 0.05) && (got.change === null) === (e.change === null) && (got.volume === null) === (e.volume === null) && close(got.volume, e.volume, 0.25) && (got.metric === null) === (e.metric === null);
    const strict = sameSnapshot && sameRanking && got.metric === e.metric;
    if (strict || !near) diffs.push(`${r[0]} ${JSON.stringify(got)} vs website ${JSON.stringify(e)}${strict ? ' (same snapshot)' : ''}`);
    else moved++;
  }
  if (moved > 3) diffs.push(`${moved} of ${b.rows.length} rows differ between the two requests`);
  return { diffs, moved, order };
}

function envelopeProblems(b, tf, serverTime) {
  const p = [];
  if (b.v !== 1) p.push(`v=${b.v}`);
  if (b.tf !== tf) p.push(`tf=${b.tf}`);
  if (b.r !== 30) p.push(`r=${b.r}`);
  if (!Number.isInteger(b.t) || Math.abs(b.t * 1000 - serverTime) > 15_000) p.push(`t=${b.t} is ${Math.round((serverTime - b.t * 1000) / 1000)} s from the server's clock`);
  const short = tf === '15m' || tf === '30m';
  if (b.tv !== (short ? 0 : 1)) p.push(`tv=${b.tv}`);
  if (b.tc !== (short ? 2 : 1)) p.push(`tc=${b.tc}`);
  if (!Array.isArray(b.lp) || b.lp.length !== 4) p.push('lp');
  if (b.sol !== null && (!Array.isArray(b.sol) || b.sol.length !== 3 || !(b.sol[0] > 0))) p.push('sol');
  return p;
}

function finish() {
  report.finishedAt = new Date().toISOString();
  report.tally = tally;
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, JSON.stringify(report, null, 1));
  console.log(`\n${report.checks.filter((c) => c.ok).length} checks passed, ${report.failures.length} failed, ${report.requests} requests. Largest answers as a badge receives them: markets ${report.sizes.markets.max} B, asset ${report.sizes.asset.max} B (limit ${MAX_BYTES}). ${OUT}`);
  process.exit(report.failures.length ? 1 : 0);
}

// --- the website, as before -----------------------------------------------------------------------------------
console.log(`# ${BASE}\n## The website's routes`);
{
  const health = await get('/api/health');
  check(health.status === 200 && health.json?.ok === true, '/api/health answers 200 {ok:true}', `${health.status}`);
  const config = await get('/api/config');
  check(config.status === 200 && JSON.stringify(config.json?.dexes) === '["meteora"]', '/api/config: the site is Meteora only', JSON.stringify(config.json?.dexes));
  check(config.json?.tokenMarket?.provider === 'jupiter', '/api/config: token market from Jupiter, as before', config.json?.tokenMarket?.provider);
  for (const p of ['/api/filters', '/api/markets/status', '/api/support']) {
    const r = await get(p);
    check(r.status === 200 && r.json !== null, `${p} answers 200`, `${r.status}`);
  }
  for (const p of ['/api/status', '/api/live/diagnostics', '/api/candidates', '/api/underlying/diagnostics']) {
    const r = await get(p);
    check(r.status !== 200, `${p} (owner) stays closed: ${r.status}`);
  }
  const home = await get('/', { headers: { accept: 'text/html' } });
  check(home.status === 200 && /<div id="root"/.test(home.text), 'the web app is served at /', `${home.status}`);
}

// --- markets: every timeframe x sort --------------------------------------------------------------------------
console.log('## Markets: 6 timeframes x 7 sorts against the website list');
let solSeen = null;
for (const tf of TFS) {
  for (const [s, webSort] of Object.entries(SORTS)) {
    const path = `/api/badge/v1/markets?tf=${tf}&s=${s}&n=12`;
    let result = null;
    let b = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      let w;
      [b, w] = await both(path, `/api/assets?timeframe=${tf}&sort=${encodeURIComponent(webSort)}&direction=desc&dex=meteora&limit=12&offset=0`);
      if (b.status !== 200 || w.status !== 200 || !b.json || !w.json) { result = { diffs: [`status ${b.status} / ${w.status}`], moved: 0, order: false }; continue; }
      result = compareMarkets(b.json, w.json, s);
      if (b.json.sol && w.json.solReference && sig(w.json.solReference.priceUsd, 7) !== b.json.sol[0] && sameTime(b.json.t, b.json.sol[1], w.json.solReference.at)) result.diffs.push(`SOL reference ${b.json.sol[0]} vs ${sig(w.json.solReference.priceUsd, 7)}`);
      if (result.diffs.length === 0 && result.order) break;
    }
    const size = sizeOf('markets', b, path);
    const env = b.json ? envelopeProblems(b.json, tf, b.serverTime) : ['no JSON'];
    if (b.json?.s !== s) env.push(`s=${b.json?.s}`);
    tally.combos++;
    if (result.diffs.length === 0 && result.moved === 0 && result.order) tally.exactCombos++;
    tally.rows += b.json?.rows?.length ?? 0;
    tally.movedRows += result.moved;
    check(result.diffs.length === 0 && env.length === 0 && size < MAX_BYTES, `${tf} ${s}: ${b.json?.rows?.length ?? 0} rows of ${b.json?.total}, ${size} B${result.order ? '' : ', order moved between requests'}${result.moved ? `, ${result.moved} rows refreshed between requests` : ''}`, [...env, ...result.diffs].join('; ') || `${size} bytes`);
    if (b.json) {
      solSeen = b.json.sol ?? solSeen;
      tally.lp[`${tf} ${LP_STATE[b.json.lp[1]]}`] = (tally.lp[`${tf} ${LP_STATE[b.json.lp[1]]}`] ?? 0) + 1;
    }
  }
}

// --- paging ------------------------------------------------------------------------------------------------------
console.log('## Paging and states (1H by volume, every asset)');
const allRows = [];
{
  let total = Infinity;
  let t = 0;
  for (let o = 0; o < total && o < 600; o += 12) {
    const path = `/api/badge/v1/markets?tf=1h&s=vol&o=${o}&n=12`;
    const r = await get(path);
    if (r.status !== 200) { check(false, `page at ${o}`, `${r.status}`); break; }
    sizeOf('markets', r, path);
    total = r.json.total;
    t = r.json.t;
    if (r.json.o !== o) check(false, `page at ${o} says o=${r.json.o}`);
    for (const row of r.json.rows) allRows.push({ row, t: r.json.t });
  }
  const mints = new Set(allRows.map((x) => x.row[1]));
  // The order can move while paging: an asset may then appear on two pages or on none.
  check(Math.abs(mints.size - total) <= 2 && allRows.length >= total - 2, `paging: ${allRows.length} rows, ${mints.size} different assets of ${total}`);
  const past = await get(`/api/badge/v1/markets?tf=1h&s=vol&o=${total + 24}&n=12`);
  check(past.status === 200 && past.json.rows.length === 0 && past.json.total === total, 'a page past the end is empty, with the total');
  const dflt = await get('/api/badge/v1/markets');
  check(dflt.status === 200 && dflt.json.tf === '1h' && dflt.json.s === 'vol' && dflt.json.rows.length === Math.min(8, total), `no parameters: 1H by volume, 8 rows (${dflt.json?.rows?.length})`);
  let bad = 0;
  for (const { row } of allRows) {
    const [sym, , price, change, volume, , , , status, age, freshFor] = row;
    tally.headline[HEADLINE[status]] = (tally.headline[HEADLINE[status]] ?? 0) + 1;
    const shown = status === 0 || status === 1;
    const ok = shown ? age !== null && freshFor !== null && (status === 0 ? age <= 180 : true) : price === null && change === null && volume === null && age === null;
    if (!ok) { bad++; note(`row ${sym}: ${JSON.stringify(row)}`); }
    if (shown && price === null) note(`${sym} is ${HEADLINE[status]} without a price (its source has none); volume ${volume}`);
    if (!/^[\x20-\x7e]{1,10}$/.test(sym)) { bad++; note(`symbol ${JSON.stringify(sym)}`); }
  }
  check(bad === 0, `states: ${Object.entries(tally.headline).map(([k, v]) => `${v} ${k}`).join(', ')}; live and stale rows carry their age, the others carry no figure`);
  void t;
}

// --- the SOL reference (USD / SOL display) ------------------------------------------------------------------------
console.log('## SOL reference');
{
  const b = await get('/api/badge/v1/markets?tf=1h&s=vol&n=3');
  const w = await get('/api/assets?timeframe=1h&sort=volume&direction=desc&dex=meteora&limit=3&offset=0');
  const sol = b.json?.sol;
  const ref = w.json?.solReference;
  if (sol === null) note('the API sends no SOL reference right now (the app shows USD with a "USD!" chip)');
  check(sol === null ? ref === null || ref === undefined : Array.isArray(sol) && close(sol[0], sig(ref?.priceUsd, 7), 0.02), `SOL reference ${sol ? `$${sol[0]}, ${sol[1]} s old, current for ${sol[2]} s more` : 'none'}; the website's: ${ref ? `$${sig(ref.priceUsd, 7)}` : 'none'}`);
  if (sol) {
    check(sol[2] > -900 && sol[1] < 1800, `the SOL reference is ${sol[2] > 0 ? 'current' : 'overdue (the app marks SOL figures)'}`);
    for (const r of b.json.rows.filter((x) => x[2] !== null).slice(0, 3)) note(`${r[0]}: $${r[2]} = ${sig(r[2] / sol[0], 6)} SOL; volume $${r[4]} = ${r[4] === null ? 'none' : sig(r[4] / sol[0], 6)} SOL`);
  }
}

// --- assets and pools --------------------------------------------------------------------------------------------
console.log('## Assets and their Meteora pools');
/** The website's pools as the badge shows them: Meteora, SOL or USDC, one of the three kinds. */
const webPools = (w) => w.pools.filter((p) => p.family === 'meteora' && KINDS[p.dexId] !== undefined && (p.quoteKind === 'SOL' || p.quoteKind === 'USDC') && !(p.dexId === 'meteora' && p.enrichment?.poolType && p.enrichment.poolType !== 'DLMM'));

function comparePools(b, w, tf) {
  const diffs = [];
  let moved = 0;
  const expected = webPools(w);
  if (b.total !== expected.length) diffs.push(`total ${b.total} vs ${expected.length} Meteora pools on the website`);
  const byAddr = new Map(expected.map((p) => [p.address, p]));
  for (const r of b.pools) {
    const [address, kind, quote, step, feePct, volume, fees, liquidity, score, age, , noScore] = r;
    const p = byAddr.get(address);
    tally.poolRows++;
    tally.kinds[kind]++;
    tally.noScore[noScore] = (tally.noScore[noScore] ?? 0) + 1;
    if (!p) { diffs.push(`pool ${address.slice(0, 6)} is not among the website's Meteora pools`); continue; }
    const e = p.enrichment;
    const fixed = { kind: KINDS[p.dexId], quote: p.quoteKind === 'SOL' ? 0 : 1, step: e?.binStep ?? e?.tickSpacing ?? null, feePct: sig(e?.feeRatePct, 4) };
    if (fixed.kind !== kind || fixed.quote !== quote || fixed.step !== step || fixed.feePct !== feePct) diffs.push(`pool ${address.slice(0, 6)} [${kind},${quote},${step},${feePct}] vs website ${JSON.stringify(fixed)}`);
    const want = { volume: sig(p.volumes[tf]), fees: sig(p.fees[tf]?.usd), liquidity: sig(p.liquidityUsd), score: p.lp?.score ?? null };
    const got = { volume, fees, liquidity, score };
    if (Object.keys(want).every((k) => want[k] === got[k])) { tally.exactPools++; continue; }
    const same = sameTime(b.t, age, p.liveAt) && sameTime(b.t, b.lp[2], w.lpStateByVenue?.meteora?.rankedAt ?? null);
    const near = close(volume, want.volume, 0.25) && close(liquidity, want.liquidity, 0.25) && (score === null) === (want.score === null);
    if (same || !near) diffs.push(`pool ${address.slice(0, 6)} ${JSON.stringify(got)} vs website ${JSON.stringify(want)}${same ? ' (same snapshot)' : ''}`);
    else { moved++; tally.movedPools++; }
    if ((score === null) !== (noScore !== 0)) diffs.push(`pool ${address.slice(0, 6)}: score ${score} with reason code ${noScore}`);
  }
  return { diffs, moved };
}

async function checkAsset(mint, tf, n = 10) {
  const path = `/api/badge/v1/assets/${mint}?tf=${tf}&n=${n}`;
  let b = null;
  let result = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    let w;
    [b, w] = await both(path, `/api/assets/${mint}/pools?timeframe=${tf}&dex=meteora`);
    const d = await get(`/api/assets/${mint}?timeframe=${tf}`, { headers: { 'x-solume-refresh': '1' } });
    if (b.status !== 200 || w.status !== 200 || d.status !== 200) { result = { diffs: [`status ${b.status} / ${w.status} / ${d.status}`], moved: 0 }; continue; }
    result = comparePools(b.json, w.json, tf);
    const item = d.json.asset;
    const e = rowFromWeb(item, 'vol');
    const a = b.json.a;
    const got = { price: a[2], change: a[3], volume: a[4], lpSol: a[5], lpUsdc: a[6], status: a[7] };
    delete e.metric;
    if (a[0] !== item.symbol.replace(/[^\x20-\x7e]/g, '?').slice(0, 10)) result.diffs.push(`symbol ${a[0]} vs ${item.symbol}`);
    if (!Object.keys(e).every((k) => e[k] === got[k]) && (sameTime(b.json.t, a[8], item.headlineAt) && sameTime(b.json.t, b.json.lp[2], w.json.lpStateByVenue?.meteora?.rankedAt ?? null) || !close(got.price, e.price, 0.05))) result.diffs.push(`head ${JSON.stringify(got)} vs website ${JSON.stringify(e)}`);
    if (result.diffs.length === 0) break;
  }
  const size = sizeOf('asset', b, path);
  const env = b.json ? envelopeProblems(b.json, tf, b.serverTime) : ['no JSON'];
  const kinds = b.json ? [...new Set(b.json.pools.map((p) => KIND_NAMES[p[1]]))].join(', ') : '';
  check(result.diffs.length === 0 && env.length === 0 && size < MAX_BYTES, `${b.json?.a?.[0] ?? mint.slice(0, 6)} ${tf}: ${b.json?.pools?.length ?? 0} pools of ${b.json?.total} (${kinds || 'none'}), ${size} B${result.moved ? `, ${result.moved} refreshed between requests` : ''}`, [...env, ...result.diffs].join('; ') || `${size} bytes`);
  return b.json;
}

{
  const items = [];
  let listed = Infinity;
  for (let o = 0; o < listed && o < 1000; o += 100) {
    const page = await get(`/api/assets?timeframe=1h&sort=volume&direction=desc&dex=meteora&limit=100&offset=${o}`);
    if (page.status !== 200) break;
    listed = page.json.total;
    items.push(...page.json.items);
  }
  check(items.length > 0 && Math.abs(items.length - listed) <= 2, `the website lists ${listed} assets with a Meteora pool`);
  const byPools = [...items].sort((x, y) => (y.poolCount ?? 0) - (x.poolCount ?? 0));
  const chosen = [...new Set([...items.slice(0, 6), ...byPools.slice(0, 4), items.at(-1)].filter(Boolean).map((a) => a.mint))];
  let richest = null;
  for (const mint of chosen) {
    const b = await checkAsset(mint, '1h');
    const kinds = new Set((b?.pools ?? []).map((p) => p[1])).size;
    if (b && (!richest || kinds > richest.kinds || (kinds === richest.kinds && b.total > richest.total))) richest = { mint, kinds, total: b.total, pools: b.pools, symbol: b.a[0] };
  }
  if (richest) {
    for (const tf of TFS.filter((x) => x !== '1h')) await checkAsset(richest.mint, tf);
    // One pool by address (the pool screen), and the pools a page at a time.
    const one = await get(`/api/badge/v1/assets/${richest.mint}?tf=1h&pool=${richest.pools[0][0]}`);
    sizeOf('asset', one, 'pool=');
    check(one.status === 200 && one.json.total === 1 && one.json.pools.length === 1 && one.json.pools[0][0] === richest.pools[0][0], `${richest.symbol}: pool= answers that one pool`);
    const other = await get(`/api/badge/v1/assets/${richest.mint}?tf=1h&pool=${chosen.find((m) => m !== richest.mint)}`);
    check(other.status === 200 && other.json.total === 0 && other.json.pools.length === 0, `${richest.symbol}: an address that is not one of its pools answers none`);
    const seen = [];
    for (let o = 0; o < richest.total && o < 60; o += 2) {
      const r = await get(`/api/badge/v1/assets/${richest.mint}?tf=1h&o=${o}&n=2`);
      for (const p of r.json?.pools ?? []) seen.push(p[0]);
    }
    check(new Set(seen).size === richest.total || Math.abs(seen.length - richest.total) <= 1, `${richest.symbol}: its ${richest.total} pools, two at a time: ${seen.length} rows`);
  }
  check(tally.kinds.every((k) => k > 0), `pool kinds seen: ${tally.kinds.map((k, i) => `${k} ${KIND_NAMES[i]}`).join(', ')}`);
}

// --- errors and headers ------------------------------------------------------------------------------------------
console.log('## Errors, headers, unsigned and forged badge headers');
{
  const unknown = '1'.repeat(43) + '2';
  const cases = [
    ['/api/badge/v1/markets?tf=2h', 400], ['/api/badge/v1/markets?s=price', 400], ['/api/badge/v1/markets?n=13', 400], ['/api/badge/v1/markets?n=0', 400], ['/api/badge/v1/markets?o=-1', 400],
    ['/api/badge/v1/assets/not-a-mint', 400], [`/api/badge/v1/assets/${unknown}`, 404], ['/api/badge/v1/assets', 404], ['/api/badge/v1', 404], ['/api/badge/v2/markets', 404], ['/api/badge/markets', 404],
  ];
  for (const [p, want] of cases) {
    const r = await get(p);
    check(r.status === want && typeof r.json?.error?.code === 'string' && r.wire < 400, `${p} answers ${want} with a short JSON error (${r.status}, ${r.wire} B)`);
  }
  const post = await get('/api/badge/v1/markets', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  check(post.status === 404 || post.status === 405, `POST is not served (${post.status})`);

  const first = await get('/api/badge/v1/markets?tf=24h&s=vtu&n=5');
  const again = await get('/api/badge/v1/markets?tf=24h&s=vtu&n=5');
  const h = again.headers;
  check(/application\/json/.test(h.get('content-type') ?? ''), 'content-type is JSON');
  check(['hit', 'miss'].includes(first.headers.get('x-solume-cache')) && again.headers.get('x-solume-cache') === 'hit', `the 5 s edge cache answers the repeat (${first.headers.get('x-solume-cache')}, then ${again.headers.get('x-solume-cache')})`);
  check(h.get('x-content-type-options') === 'nosniff' && h.get('x-frame-options') === 'DENY' && /max-age/.test(h.get('strict-transport-security') ?? ''), 'the security headers of every API answer are there');

  // The data is public: a request with no signature, or a made-up one, is served and counted by its address.
  const forged = await get('/api/badge/v1/markets?tf=1h&s=vol&n=2', { headers: { 'user-agent': 'SolanaOS-Badge/1', 'x-badge-app': 'solume', 'x-badge-id': 'LIVECHK', 'x-badge-user': 'live-check', 'x-badge-time': String(Date.now()), 'x-badge-request': 'live-check-0001', 'x-badge-key': '0000000000000000', 'x-badge-signature': 'AAAA' } });
  check(forged.status === 200 && forged.json?.rows?.length === 2, `made-up badge headers get the public answer and nothing else (${forged.status})`);
}

finish();
