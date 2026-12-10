#!/usr/bin/env node
/**
 * Monitor a running Solume deployment after a release: one JSON line per round, and a summary at the end.
 * Read-only: public GET routes, plus the owner diagnostics when ADMIN_TOKEN is set. It changes nothing.
 *
 * Each round records
 *   - response time and status of /api/health, /api/assets and each sampled panel
 *   - asset list: price source (CoinGecko / fallback and why), assets without a price
 *   - panels (the --panels busiest assets, polled twice 12 s apart as an open panel does): status, stale, limited,
 *     freshness state, late share, age of the oldest pool figure
 *   - with ADMIN_TOKEN: CoinGecko calls today by lane and endpoint, remaining, pace, refused lanes, CoinGecko's own
 *     monthly counters, stored-state restore time, Durable Object uptime (a drop = a restart), upstream requests
 *   - with --jupiter: the sampled assets' prices against Jupiter's at the same moment
 *
 * Usage: node scripts/preview-monitor.mjs --url=https://<preview host> [--interval=300] [--hours=24] [--panels=3]
 *        [--out=monitor.jsonl] [--jupiter] [--once]
 * The owner token is read from the environment only, sent only over https, and never printed or written.
 */
import { appendFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
if (!args.url) { console.error('--url is required (the preview host; there is no default so production is never hit by accident)'); process.exit(2); }
const BASE = String(args.url).replace(/\/$/, '');
if (/(^|\.)solume\.fun$/.test(new URL(BASE).hostname) && !args.production) { console.error('Refusing to monitor production without --production'); process.exit(2); }
const TOKEN = process.env.ADMIN_TOKEN && BASE.startsWith('https://') ? process.env.ADMIN_TOKEN : null;
const INTERVAL = Math.max(60, Number(args.interval ?? 300)) * 1000;
const UNTIL = Date.now() + Number(args.hours ?? 24) * 3_600_000;
const PANELS = Math.max(0, Number(args.panels ?? 3));
const OUT = args.out ? String(args.out) : null;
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
  return {
    tf, http: r.status, ms: r.ms, status: b.status ?? null, stale: b.stale ?? null, limited: b.limited ?? false,
    freshness: f?.state ?? null, lateShare: f?.lateShare ?? null,
    oldestSec: oldest && b.generatedAt ? Math.round((b.generatedAt - oldest) / 1000) : null,
    pools: b.activity?.pools ?? null, missingWindow: b.activity?.missingWindow ?? null,
  };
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
    await Promise.all(sample.map((i) => panel(i.mint, '5m'))); // first poll: a request, not yet an opened panel
    await sleep(12_000);
    row.panels = [];
    for (const i of sample) for (const tf of ['5m', '15m', '1h']) row.panels.push({ symbol: i.symbol, ...(await panel(i.mint, tf)) });
  }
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
    restart ? `RESTART (uptime ${o.uptimeSec}s, restoredAt ${o.activity?.restoredAt})` : '',
  ].filter(Boolean).join(' | '));
  if (args.once) break;
  await sleep(Math.max(0, INTERVAL - (Date.now() - started)));
} while (Date.now() < UNTIL);

// ---- Summary ----------------------------------------------------------------------------------------------------
const panels = rows.flatMap((r) => r.panels ?? []);
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(1)} %` : 'n/a');
const q = (xs, f) => { const s = xs.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))] : null; };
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
