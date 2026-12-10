#!/usr/bin/env node
/**
 * Monitor a running Solume deployment after a release: one JSON line per round, and a summary at the end.
 * Read-only: public GET routes, plus the owner diagnostics when ADMIN_TOKEN is set. It changes nothing.
 *
 * Each round records
 *   - response time and status of /api/health, /api/assets and each sampled panel
 *   - asset list: price source (CoinGecko / fallback and why), assets without a price
 *   - panels (the --panels busiest assets): status, stale, limited, freshness state, late share, age of the oldest
 *     pool figure
 *
 * Passive by construction: the collector treats a panel as opened (and spends calls refreshing it every 30 s) when
 * the same address asks for the same asset again 10 to 90 s after its first request. Every asset is therefore asked
 * in one burst of at most a few seconds per round (`burst`), rounds are at least 120 s apart, and the catalogue sweep
 * skips what the round already asked. Only --watch opens panels, on purpose.
 *   - with ADMIN_TOKEN: CoinGecko calls today by lane and endpoint, remaining, pace, refused lanes, CoinGecko's own
 *     monthly counters, stored-state restore time, Durable Object uptime (a drop = a restart), upstream requests
 *   - with --jupiter: the sampled assets' prices against Jupiter's at the same moment
 *
 *   - with --fixed=SYM,SYM: the same named assets every round (one request per window, which opens no panel), so a
 *     change in the busiest sample is not read as a change in availability
 *   - with --catalogue=N: every N rounds, one panel request for every listed asset (a single request accelerates
 *     nothing in the collector): how many are ok / warming / pending / no_pools, which are pending and why
 *
 * Opened-panel test (a separate mode): --watch=SYM,SYM [--watch-minutes=5] polls up to two assets every 15 s, as the
 * open panel does, and reports how often the newest pool figure moved. The collector recognises an opened panel by
 * the caller's network address: run this from a machine with one stable address (not through a rotating proxy).
 *
 * Usage: node scripts/preview-monitor.mjs --url=https://<preview host> [--interval=300] [--hours=24] [--panels=3]
 *        [--fixed=SYM,SYM] [--catalogue=3] [--out=monitor.jsonl] [--jupiter] [--once]
 *        node scripts/preview-monitor.mjs --url=https://<preview host> --watch=SYM,SYM [--watch-minutes=5] [--out=watch.jsonl]
 * The owner token is read from the environment only, sent only over https, and never printed or written.
 */
import { appendFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
if (!args.url) { console.error('--url is required (the preview host; there is no default so production is never hit by accident)'); process.exit(2); }
const BASE = String(args.url).replace(/\/$/, '');
if (/(^|\.)solume\.fun$/.test(new URL(BASE).hostname) && !args.production) { console.error('Refusing to monitor production without --production'); process.exit(2); }
const TOKEN = process.env.ADMIN_TOKEN && BASE.startsWith('https://') ? process.env.ADMIN_TOKEN : null;
const INTERVAL = Math.max(120, Number(args.interval ?? 300)) * 1000;
const UNTIL = Date.now() + Number(args.hours ?? 24) * 3_600_000;
const PANELS = Math.max(0, Number(args.panels ?? 3));
const OUT = args.out ? String(args.out) : null;
const FIXED = args.fixed ? String(args.fixed).split(',').map((x) => x.trim()).filter(Boolean) : [];
const CATALOGUE = args.catalogue ? Math.max(1, Number(args.catalogue)) : 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function timed(path, init) {
  const t = performance.now();
  try {
    const r = await fetch(BASE + path, { ...init, headers: { accept: 'application/json', ...(init?.headers ?? {}) } });
    const body = r.headers.get('content-type')?.includes('json') ? await r.json() : null;
    return { status: r.status, ms: Math.round(performance.now() - t), body };
  } catch (e) {
    return { status: 0, ms: Math.round(performance.now() - t), body: null, error: String(e?.message ?? e) };
  }
}

const count = (rows, key) => rows.reduce((m, r) => { const k = key(r); m[k] = (m[k] ?? 0) + 1; return m; }, {});

async function panel(mint, tf) {
  const r = await timed(`/api/assets/${mint}/activity?timeframe=${tf}`);
  const b = r.body ?? {};
  const f = b.activity?.freshness;
  const oldest = b.activity?.asOf?.oldest ?? null;
  const newest = b.activity?.asOf?.newest ?? null;
  return {
    newestSec: newest && b.generatedAt ? Math.round((b.generatedAt - newest) / 1000) : null, newestAt: newest,
    lateVolume: f?.lateVolume ?? null, latePools: f?.latePools ?? null, limitMs: f?.limitMs ?? null,
    volume: b.activity?.totals?.volume ?? null, tradedPools: b.activity?.tradedPools ?? null,
    collection: b.collection ?? null, discoveredAt: b.coverage?.discoveredAt ?? null, share: b.coverage?.share ?? null,
    tf, http: r.status, ms: r.ms, status: b.status ?? null, stale: b.stale ?? null, limited: b.limited ?? false,
    freshness: f?.state ?? null, lateShare: f?.lateShare ?? null,
    oldestSec: oldest && b.generatedAt ? Math.round((b.generatedAt - oldest) / 1000) : null,
    pools: b.activity?.pools ?? null, missingWindow: b.activity?.missingWindow ?? null,
  };
}

/** Every listed asset (the list is paged). */
async function catalogue() {
  const all = [];
  for (let offset = 0; offset < 2000; offset += 100) {
    const r = await timed(`/api/assets?limit=100&offset=${offset}`);
    const items = r.body?.items ?? [];
    all.push(...items);
    if (items.length < 100) break;
  }
  return all;
}

/** One request per listed asset: where the collection of the whole catalogue stands. */
async function sweep() {
  const all = await catalogue();
  const rows = [];
  for (const i of all) {
    let [p] = await burst(i.mint, ['1h']);
    if (p.http === 429) { await sleep(101_000); asked.delete(i.mint); [p] = await burst(i.mint, ['1h']); }
    rows.push({ symbol: i.symbol, volume24h: i.volume ?? null, ...p });
    await sleep(150);
  }
  const pending = rows.filter((x) => x.status === 'pending');
  return {
    assets: rows.length, status: count(rows, (x) => x.status ?? `http ${x.http}`),
    discovered: rows.filter((x) => x.discoveredAt).length,
    pending: pending.map((x) => ({ symbol: x.symbol, state: x.collection?.state ?? null, resumesAt: x.collection?.resumesAt ?? null })),
    stale: rows.filter((x) => x.stale).map((x) => x.symbol), partial: rows.filter((x) => x.freshness === 'partial').map((x) => x.symbol),
    limited: rows.filter((x) => x.limited).map((x) => x.symbol),
    oldestSec: { p50: q(rows.map((x) => x.oldestSec), 0.5), p95: q(rows.map((x) => x.oldestSec), 0.95), max: q(rows.map((x) => x.oldestSec), 1) },
    newestSec: { p50: q(rows.map((x) => x.newestSec), 0.5), p95: q(rows.map((x) => x.newestSec), 0.95), max: q(rows.map((x) => x.newestSec), 1) },
    rows: rows.map((x) => ({ symbol: x.symbol, status: x.status, freshness: x.freshness, oldestSec: x.oldestSec, newestSec: x.newestSec, pools: x.pools, discoveredAt: x.discoveredAt, share: x.share })),
  };
}

let roundNo = 0;
/**
 * One asset's windows in a single burst (all requests sent at once), at most once per round: a second request for an
 * asset inside 100 s is never sent, the first answer is returned instead.
 */
const asked = new Map();
async function burst(mint, tfs) {
  const prev = asked.get(mint);
  if (prev && Date.now() - prev.at < 100_000) return prev.panels.then((ps) => tfs.map((tf) => ps.find((p) => p.tf === tf) ?? { tf, status: 'not_asked' }));
  const panels = Promise.all(tfs.map((tf) => panel(mint, tf)));
  asked.set(mint, { at: Date.now(), panels });
  return panels;
}

async function round() {
  const row = { at: new Date().toISOString() };
  const health = await timed('/api/health');
  row.health = { http: health.status, ms: health.ms };
  const list = await timed('/api/assets?limit=100');
  const items = list.body?.items ?? [];
  row.assets = {
    http: list.status, ms: list.ms, total: list.body?.total ?? null, live: list.body?.liveCount ?? null,
    priceSource: count(items, (i) => i.headlineSource?.id ?? 'none'),
    fallback: count(items.filter((i) => i.headlineSource?.fallback), (i) => String(i.headlineSource.fallback?.reason ?? i.headlineSource.fallback)),
    noPrice: items.filter((i) => i.priceUsd == null).length,
    headlineStatus: count(items, (i) => i.headlineStatus ?? 'none'),
  };
  const sample = items.filter((i) => i.volume != null).sort((a, b) => b.volume - a.volume).slice(0, PANELS);
  if (sample.length) {
    row.panels = [];
    for (const i of sample) for (const p of await burst(i.mint, ['5m', '15m', '1h'])) row.panels.push({ symbol: i.symbol, ...p });
  }
  if (FIXED.length) {
    const by = new Map((await catalogue()).map((i) => [i.symbol, i]));
    // The other provider's view of the same five minutes: the list's 5M volume is Jupiter's token-level figure (every
    // venue and route, with Jupiter's own timestamp); the panel's 5M total is CoinGecko's, over the tracked pools.
    // Different definitions, so no fixed ratio; a panel marked current that shows nothing while Jupiter shows trades
    // (or the reverse) is what to look for.
    const five = new Map(((await timed('/api/assets?limit=100&timeframe=5m')).body?.items ?? []).map((i) => [i.symbol, i]));
    const fiveAt = Date.now();
    row.fixed = [];
    for (const sym of FIXED) {
      const i = by.get(sym);
      if (!i) { row.fixed.push({ symbol: sym, status: 'not_listed' }); continue; }
      const j = five.get(sym);
      const other = j?.volumeSource?.id === 'jupiter' ? { jupiter5m: j.volume ?? null, jupiterAgeSec: j.volumeSource.sourceAt ? Math.round((fiveAt - j.volumeSource.sourceAt) / 1000) : null } : {};
      for (const p of await burst(i.mint, ['5m', '15m', '1h'])) row.fixed.push({ symbol: sym, source: i.headlineSource?.id ?? null, fallback: i.headlineSource?.fallback ?? null, ...p, ...(p.tf === '5m' ? other : {}) });
    }
  }
  if (CATALOGUE && roundNo++ % CATALOGUE === 0) row.catalogue = await sweep();
  if (args.jupiter && sample.length) {
    try {
      const j = await (await fetch(`https://lite-api.jup.ag/tokens/v2/search?query=${sample.map((i) => i.mint).join(',')}`)).json();
      const by = new Map(j.map((t) => [t.id, t.usdPrice]));
      row.jupiter = sample.map((i) => ({ symbol: i.symbol, source: i.headlineSource?.id, solume: i.priceUsd, jupiter: by.get(i.mint) ?? null, diffPct: by.get(i.mint) ? Number((((i.priceUsd - by.get(i.mint)) / by.get(i.mint)) * 100).toFixed(3)) : null }));
    } catch (e) { row.jupiter = { error: String(e?.message ?? e) }; }
  }
  if (TOKEN) {
    const d = await timed('/api/live/diagnostics', { headers: { authorization: `Bearer ${TOKEN}` } });
    const b = d.body ?? {};
    const ma = b.marketActivity;
    row.owner = {
      http: d.status, ms: d.ms, uptimeSec: b.loop?.uptimeSec ?? null,
      budget: ma?.budget ? { day: ma.budget.day, used: ma.budget.used, byLane: ma.budget.byLane, byEndpoint: ma.budget.byEndpoint, cap: ma.budget.effectiveCap, remaining: ma.budget.remainingToday, pace: ma.budget.pace, refused: ma.budget.refused, failed: ma.budget.failedAttempts, lastSuccessAt: ma.budget.lastSuccessAt } : null,
      account: ma?.account ?? null,
      activity: ma ? { assets: ma.assets, pools: ma.pools, coverage: ma.coverage, restoredAt: ma.restoredAt ?? null, limited: ma.limited } : null,
      tokenMarket: b.tokenMarket ?? null,
      upstream: b.upstreamRequests ?? null,
    };
  }
  return row;
}

const q = (xs, f) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))] : null; };

// ---- Opened-panel test ------------------------------------------------------------------------------------------
if (args.watch) {
  const symbols = String(args.watch).split(',').map((x) => x.trim()).filter(Boolean).slice(0, 2); // a visitor has two opened panels
  const by = new Map((await catalogue()).map((i) => [i.symbol, i]));
  const until = Date.now() + Math.max(1, Number(args['watch-minutes'] ?? 5)) * 60_000;
  const seen = new Map(symbols.map((x) => [x, []]));
  const trace = await timed('/cdn-cgi/trace');
  console.log(`watching ${symbols.join(', ')} every 15 s (5M window); trace ${trace.status}`);
  while (Date.now() < until) {
    const started = Date.now();
    for (const sym of symbols) {
      const i = by.get(sym);
      if (!i) { console.log(`${sym}: not listed`); continue; }
      const p = await panel(i.mint, '5m');
      seen.get(sym).push({ t: Date.now(), ...p });
      if (OUT) appendFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), symbol: sym, ...p }) + '\n');
      console.log(`${new Date().toISOString().slice(11, 19)} ${sym.padEnd(10)} ${p.status} ${p.freshness ?? '-'} newest ${p.newestSec ?? '-'}s oldest ${p.oldestSec ?? '-'}s pools ${p.pools ?? '-'} late ${p.latePools ?? '-'}${p.limited ? ' LIMITED' : ''} ${p.ms}ms`);
    }
    await sleep(Math.max(0, 15_000 - (Date.now() - started)));
  }
  console.log('\nSummary (after the first 30 s, when the panel counts as opened)');
  for (const [sym, xs] of seen) {
    const open = xs.filter((x) => x.t - xs[0].t >= 30_000 && x.newestAt);
    const moves = open.filter((x, k) => k > 0 && x.newestAt !== open[k - 1].newestAt);
    const gaps = moves.map((x, k) => (k > 0 ? Math.round((x.newestAt - moves[k - 1].newestAt) / 1000) : null)).filter((x) => x != null);
    console.log(`${sym}: polls ${open.length}; newest figure moved ${moves.length} times; seconds between refreshes p50/p95/max ${q(gaps, 0.5)}/${q(gaps, 0.95)}/${q(gaps, 1)}; newest age at poll p50/p95/max ${q(open.map((x) => x.newestSec), 0.5)}/${q(open.map((x) => x.newestSec), 0.95)}/${q(open.map((x) => x.newestSec), 1)} s; polls with newest <= 45 s ${open.length ? ((100 * open.filter((x) => x.newestSec <= 45).length) / open.length).toFixed(0) : 'n/a'} %; limited ${open.filter((x) => x.limited).length}; stale ${open.filter((x) => x.stale).length}`);
  }
  process.exit(0);
}

const rows = [];
do {
  const started = Date.now();
  const row = await round();
  rows.push(row);
  if (OUT) appendFileSync(OUT, JSON.stringify(row) + '\n');
  const o = row.owner;
  const prev = rows[rows.length - 2]?.owner;
  const restart = o?.uptimeSec != null && prev?.uptimeSec != null && o.uptimeSec < prev.uptimeSec;
  const p = row.panels ?? [];
  console.log([
    row.at.slice(11, 19),
    `assets ${row.assets.http} ${row.assets.ms}ms cg=${row.assets.priceSource.coingecko ?? 0}/${row.assets.total ?? '?'}`,
    p.length ? `panels ok=${p.filter((x) => x.status === 'ok').length}/${p.length} stale=${p.filter((x) => x.stale).length} late=${p.filter((x) => x.freshness === 'partial').length} limited=${p.filter((x) => x.limited).length} oldest5m=${Math.max(...p.filter((x) => x.tf === '5m').map((x) => x.oldestSec ?? 0))}s maxMs=${Math.max(...p.map((x) => x.ms))}` : '',
    o?.budget ? `cg used=${o.budget.used}/${o.budget.cap} left=${o.budget.remaining} refused=${JSON.stringify(o.budget.refused)}` : o ? `owner ${o.http}` : '',
    row.fixed ? `fixed ok=${row.fixed.filter((x) => x.status === 'ok').length}/${row.fixed.length} stale=${row.fixed.filter((x) => x.stale).length} late=${row.fixed.filter((x) => x.freshness === 'partial').length}` : '',
    row.catalogue ? `catalogue ${JSON.stringify(row.catalogue.status)} pending=[${row.catalogue.pending.map((x) => x.symbol).join(',')}]` : '',
    restart ? `RESTART (uptime ${o.uptimeSec}s, restoredAt ${o.activity?.restoredAt})` : '',
  ].filter(Boolean).join(' | '));
  if (args.once) break;
  await sleep(Math.max(0, INTERVAL - (Date.now() - started)));
} while (Date.now() < UNTIL);

// ---- Summary ----------------------------------------------------------------------------------------------------
const panels = rows.flatMap((r) => r.panels ?? []);
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)} %` : 'n/a');
console.log('\nSummary');
console.log(`rounds ${rows.length}; asset list errors ${rows.filter((r) => r.assets.http !== 200).length}; response p50/p95 ${q(rows.map((r) => r.assets.ms), 0.5)}/${q(rows.map((r) => r.assets.ms), 0.95)} ms`);
if (panels.length) {
  for (const tf of ['5m', '15m', '1h']) {
    const x = panels.filter((p) => p.tf === tf);
    console.log(`${tf}: ok ${pct(x.filter((p) => p.status === 'ok').length, x.length)}; current ${pct(x.filter((p) => p.freshness === 'fresh').length, x.length)}; partly late ${pct(x.filter((p) => p.freshness === 'partial').length, x.length)}; stale ${pct(x.filter((p) => p.stale).length, x.length)}; limited ${pct(x.filter((p) => p.limited).length, x.length)}; oldest figure p50/p95 ${q(x.map((p) => p.oldestSec), 0.5)}/${q(x.map((p) => p.oldestSec), 0.95)} s; response p95 ${q(x.map((p) => p.ms), 0.95)} ms`);
  }
}
const owners = rows.map((r) => r.owner).filter((o) => o?.budget);
if (owners.length) {
  const last = owners[owners.length - 1];
  const restarts = owners.filter((o, i) => i > 0 && o.uptimeSec < owners[i - 1].uptimeSec).length;
  console.log(`CoinGecko today (${last.budget.day}): ${last.budget.used} of ${last.budget.cap}; by lane ${JSON.stringify(last.budget.byLane)}; by endpoint ${JSON.stringify(last.budget.byEndpoint)}`);
  console.log(`refused ${JSON.stringify(last.budget.refused)}; failed attempts ${last.budget.failed}; account ${JSON.stringify(last.account)}`);
  console.log(`Durable Object restarts seen: ${restarts}; stored state last restored at ${last.activity?.restoredAt ? new Date(last.activity.restoredAt).toISOString() : 'never'}`);
}
