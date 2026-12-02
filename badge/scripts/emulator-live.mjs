#!/usr/bin/env node
/**
 * The app on the official Solana OS emulator, showing the DEPLOYED Solume API's live data.
 *
 * emulator.mjs answers the app's requests from fixtures. This run carries each request to the deployed API instead
 * (tests/emulator/live.lua prints the URL, this script fetches it and hands the answer back through the emulated
 * card), so the firmware's Lua, json.decode, fonts and drawing meet real payloads: real symbols and names, real
 * magnitudes, real nulls, real sizes.
 *
 * What it is not: the badge server's own path (its relay, its signature, its address, Cloudflare's view of it). Only
 * a signed-in Try in emulator or Run on badge exercises that (badge/DEPLOY.md, step 6).
 *
 * Usage: node badge/scripts/emulator-live.mjs [--url=https://solume.fun]
 * Writes badge/dist/emulator-live/ (index.html, report.json, PNG screens).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appFiles } from '../tests/harness.mjs';
import { sleep } from './cdp.mjs';
import { openEmulator, text } from './emulator.mjs';

const BADGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(BADGE, 'dist', 'emulator-live');
const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const BASE = String(args.url ?? 'https://solume.fun').replace(/\/$/, '');
const APP = JSON.parse(readFileSync(join(BADGE, 'app', 'app.json'), 'utf8'));
const ID = APP.id;
const FILES = `/sdcard/hh/apps/${ID}/files`;
const W = 320;
const H = 240;

const report = { base: BASE, when: new Date().toISOString(), failures: [], screens: [], requests: [] };

/** Carries the app's requests to the deployed API while the walk-through runs. */
function carrier(emu) {
  let cursor = 0;
  let open = 0;
  let lastDone = Date.now();
  let stopped = false;
  const deliver = async (n, status, body) => {
    const b64 = Buffer.from(`${status}\n${body}`, 'utf8').toString('base64');
    await emu.page.eval(`(() => { window.__emu.FS.writeFile(${JSON.stringify(`${FILES}/emu/r${n}.txt`)}, Uint8Array.from(atob(${JSON.stringify(b64)}), (c) => c.charCodeAt(0))); })()`);
  };
  const carry = async (n, url, manual) => {
    open++;
    const started = Date.now();
    const entry = { n, url: url.replace('https://solume.fun', ''), manual };
    report.requests.push(entry);
    try {
      // The app calls solume.fun; --url points the same paths at another deployment.
      const res = await fetch(url.replace('https://solume.fun', BASE), { headers: { accept: 'application/json', 'user-agent': 'SolanaOS-Badge/1 (solume emulator-live)', ...(manual ? { 'x-solume-refresh': '1' } : {}) }, signal: AbortSignal.timeout(6000), redirect: 'manual' });
      const body = await res.text();
      Object.assign(entry, { status: res.status, bytes: Buffer.byteLength(body), wire: Buffer.byteLength(JSON.stringify(body)) - 2, ms: Date.now() - started, cache: res.headers.get('x-solume-cache') });
      // The badge server hands on about 3.5 KB of an answer.
      await deliver(n, res.status, body.slice(0, 3500));
    } catch (err) {
      Object.assign(entry, { status: 0, error: String(err.message ?? err), ms: Date.now() - started });
      await deliver(n, 0, 'unreachable');
    }
    open--;
    lastDone = Date.now();
  };
  const loop = (async () => {
    while (!stopped) {
      const lines = await emu.page.eval(`window.__emuLog.slice(${cursor})`).catch(() => []);
      cursor += lines.length;
      for (const line of lines) {
        const hit = /^\[[^\]]+\] HTTP (\d+) (\S+)( manual)?$/.exec(line);
        if (hit) void carry(Number(hit[1]), hit[2], Boolean(hit[3]));
      }
      await sleep(40);
    }
  })();
  return {
    /** Wait until every request has been answered and the app has had time to draw. */
    async settle(quiet = 450, max = 9000) {
      const until = Date.now() + max;
      await sleep(150);
      while (Date.now() < until && (open > 0 || Date.now() - lastDone < quiet)) await sleep(50);
    },
    async stop() {
      stopped = true;
      await loop;
    },
  };
}

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const emu = await openEmulator();
  try {
    await emu.console('info', 300);
    report.os = (await emu.lines()).find((l) => l.startsWith('Solana OS')) ?? 'Solana OS (version not reported)';

    const files = appFiles();
    const main = files.find((f) => f.path === 'main.lua').bytes.toString('utf8');
    const shim = readFileSync(join(BADGE, 'tests', 'emulator', 'live.lua'), 'utf8').replace(/\r\n/g, '\n');
    await emu.put(ID, [...files.filter((f) => f.path !== 'main.lua'), text('main.lua', `${shim}\n${main}`), text('emu/keep.txt', 'answers are written beside this file\n')]);
    const refused = (await emu.lines()).filter((l) => /error|can't|cannot|usage|bad /i.test(l));
    if (refused.length) report.failures.push(`copying the app: ${refused.join(' / ')}`);
    const dir = await emu.page.eval(`(() => { try { return window.__emu.FS.readdir(${JSON.stringify(`${FILES}/emu`)}); } catch (e) { return String(e); } })()`);
    if (!Array.isArray(dir) || !dir.includes('keep.txt')) throw new Error(`the app's folder is not at ${FILES} on the emulated card: ${JSON.stringify(dir)}`);

    const net = carrier(emu);
    const shot = async (name, note) => {
      const file = `${String(report.screens.length + 1).padStart(2, '0')}-${name}.png`;
      writeFileSync(join(OUT, file), await emu.screen());
      report.screens.push({ file, name, note });
    };
    const log = [];
    const running = async (what) => {
      log.push(...(await emu.lines()));
      const app = await emu.running();
      if (app !== ID) report.failures.push(`${what}: the app is no longer running (running: ${app ?? 'no Lua app'})`);
    };

    const launched = Date.now();
    await emu.console(`lua run ${ID}`, 600);
    await shot('splash', 'On launch: the splash. The first request is already on its way to the deployed API.');
    await net.settle(300);
    report.firstDataMs = report.requests[0]?.ms ?? null;
    await sleep(Math.max(0, 1900 - (Date.now() - launched)));
    await shot('markets', 'Markets from the deployed API: 1H, by token volume, USD.');
    await emu.key('down', 'down');
    await shot('markets-row-3', 'The third row selected.');
    await emu.key('right');
    await net.settle();
    await shot('markets-page-2', 'RIGHT: the next page.');
    await emu.key('left');
    await net.settle();

    // Every timeframe: the menu opens on the current one (1H), and wraps.
    await emu.key('up', 'up', 'up');
    for (const tf of ['6h', '24h', '5m', '15m', '30m', '1h']) {
      await emu.key('select');
      await sleep(350);
      if (tf === '6h') await shot('menu-timeframe', 'The timeframe menu.');
      await emu.key('down', 'select');
      await net.settle();
      await shot(`markets-${tf}`, `Timeframe ${tf.toUpperCase()}.`);
    }
    // Every sort.
    await emu.key('right');
    const SORTS = ['LP Score SOL', 'LP Score USDC', 'pool volume SOL', 'pool volume USDC', 'Vol/TVL SOL', 'Vol/TVL USDC', 'token volume'];
    for (const [i, sort] of SORTS.entries()) {
      await emu.key('select');
      await sleep(350);
      if (i === 0) await shot('menu-sort', 'The sort menu.');
      await emu.key('down', 'select');
      await net.settle();
      await shot(`sort-${i + 1}`, `1H, sorted by ${sort}.`);
    }
    await running('after every timeframe and sort');

    // USD / SOL.
    await emu.key('right', 'select');
    await sleep(3200);
    await shot('markets-sol', 'USD / SOL: the same list in SOL, by the API\'s SOL reference.');
    await emu.key('down', 'select');
    await net.settle();
    await shot('asset-sol', 'The first asset and its Meteora pools, in SOL.');
    await emu.key('back');
    await net.settle(300);
    await emu.key('up', 'select');
    await sleep(3200);
    await emu.key('right', 'select');
    await net.settle();
    await shot('markets-refreshed', 'Back in USD, after REFRESH (a manual refresh passes the 5 s cache).');

    // An asset, its pools, a pool, the QR codes.
    await emu.key('down', 'select');
    await net.settle();
    await shot('asset', 'SELECT on the first row: the asset and its Meteora pools.');
    await emu.key('down');
    await shot('asset-pool-2', 'The second pool selected.');
    await emu.key('up', 'select');
    await net.settle();
    await shot('pool', 'SELECT on a pool: the pool screen.');
    await emu.key('select');
    await sleep(700);
    await shot('qr-pool', 'POOL QR: the Meteora link.');
    await emu.key('back');
    await sleep(500);
    await emu.key('back');
    await net.settle(300);
    await emu.key('up', 'select');
    await sleep(700);
    await shot('qr-gmgn', 'On the asset: GMGN QR.');
    await emu.key('back');
    await sleep(400);
    await running('after the asset, pool and QR screens');

    // Left alone for a refresh interval: the automatic refresh.
    const before = report.requests.length;
    await emu.key('back');
    await net.settle();
    await sleep(33_000);
    await net.settle();
    await shot('markets-auto-refresh', `Left alone for 33 s: ${report.requests.length - before} request(s) by themselves.`);
    report.autoRefreshRequests = report.requests.length - before;
    if (report.autoRefreshRequests < 1) report.failures.push('no automatic refresh within 33 s');
    await running('after the automatic refresh');

    await emu.console('lua mem', 300);
    report.mem = (await emu.lines()).filter((l) => !l.startsWith('['));
    await emu.key('back');
    await sleep(900);
    if ((await emu.running()) === ID) report.failures.push('CANCEL on Markets did not close the app');
    await net.stop();
    log.push(...(await emu.lines()));

    const errors = log.filter((l) => l.startsWith('[lua:'));
    if (errors.length) report.failures.push(`the firmware reported: ${errors.join(' / ')}`);
    const bad = report.requests.filter((r) => r.status !== 200);
    if (bad.length) report.failures.push(`${bad.length} request(s) not answered 200: ${bad.slice(0, 5).map((r) => `${r.status} ${r.url}`).join(', ')}`);
    const big = report.requests.filter((r) => (r.wire ?? 0) >= 3000);
    if (big.length) report.failures.push(`${big.length} answer(s) of 3,000 bytes or more`);
  } finally {
    await emu.close();
  }

  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const sizes = report.requests.map((r) => r.wire ?? 0);
  const times = report.requests.map((r) => r.ms ?? 0).sort((a, b) => a - b);
  report.summary = { requests: report.requests.length, largest: Math.max(0, ...sizes), medianMs: times[Math.floor(times.length / 2)] ?? null, slowestMs: times.at(-1) ?? null };
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  writeFileSync(join(OUT, 'index.html'), `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Solume live on the emulator</title>
<style>
:root{--bg:#f4f5fa;--fg:#14172b;--dim:#5b6180;--card:#fff;--line:#d9dcea}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){--bg:#070b1e;--fg:#f4f6ff;--dim:#8e97bf;--card:#0b1130;--line:#1e2756}}
:root[data-theme="dark"]{--bg:#070b1e;--fg:#f4f6ff;--dim:#8e97bf;--card:#0b1130;--line:#1e2756}
body{background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;margin:0;padding:24px 16px}
main{max-width:1360px;margin:auto}h1{font-size:22px}h2{font-size:17px;margin-top:32px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,640px),1fr));gap:20px}
figure{margin:0;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px}
img{display:block;max-width:100%;height:auto;image-rendering:pixelated;background:#000}
figcaption{color:var(--dim);font-size:13px;margin-top:8px}figcaption b{color:var(--fg);font-weight:600}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;font-size:12px}
</style><main>
<h1>Solume on the Solana OS emulator, with the deployed API's live data</h1>
<p>${esc(report.os)} &middot; ${esc(report.base)} &middot; ${esc(report.when)} &middot; ${report.failures.length ? `<b>${report.failures.length} failure(s)</b>` : 'no failures'}</p>
${report.failures.length ? `<pre>${esc(report.failures.join('\n'))}</pre>` : ''}
<p>The badge's firmware in the browser, running the app's files. Each request the app made was fetched from the deployed API by the test script and handed to the app: the data is production's, the badge server in between is left out. ${report.summary.requests} requests; the largest answer was ${report.summary.largest} bytes as a badge receives it; median ${report.summary.medianMs} ms from this computer.</p>
<div class="grid">${report.screens.map((s) => `<figure><img src="${s.file}" width="${W * 2}" height="${H * 2}" alt="${esc(s.name)}"><figcaption><b>${esc(s.file)}</b> ${esc(s.note)}</figcaption></figure>`).join('\n')}</div>
<h2>Requests</h2>
<pre>${esc(report.requests.map((r) => `${String(r.status).padStart(3)} ${String(r.wire ?? '').padStart(5)} B ${String(r.ms ?? '').padStart(5)} ms ${String(r.cache ?? '').padEnd(6)} ${r.url}${r.manual ? '  (manual refresh)' : ''}`).join('\n'))}</pre>
<h2>Memory and instructions (the console's "lua mem")</h2>
<pre>${esc((report.mem ?? []).join('\n'))}</pre>
</main></html>`);

  console.log(report.os);
  console.log(`requests: ${report.summary.requests}, largest ${report.summary.largest} B, median ${report.summary.medianMs} ms, slowest ${report.summary.slowestMs} ms`);
  console.log(`screens: ${report.screens.length} in ${OUT}`);
  for (const line of report.mem ?? []) console.log(`  ${line}`);
  if (report.failures.length) {
    console.error(`FAILED:\n  ${report.failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log('ok');
}

await main();
