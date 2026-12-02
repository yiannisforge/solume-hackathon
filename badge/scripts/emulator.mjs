#!/usr/bin/env node
/**
 * Runs the app on the official Solana OS emulator (https://solana.com/breakpoint/badge/emulator): the badge's own
 * firmware built for the browser — its Lua 5.5 with 32-bit numbers, its `ui`, fonts, lists, QR and PNG code, its
 * limits. Two runs, in a headless Edge or Chrome:
 *
 *   1. Runtime checks (tests/emulator/probe.lua): lib/fmt.lua against the site's formatting vectors and lib/api.lua
 *      against the API fixtures, on that Lua, with that json.decode. What differs from the expected text is listed.
 *   2. The app itself, key by key through every screen, a screenshot of each (the emulator's 320 x 240 frame buffer).
 *      Its `http` is answered from the fixtures (tests/emulator/shim.lua): the emulated badge is not registered with
 *      the badge server, and the API need not be deployed. A last launch without the shim shows the real failure path.
 *
 * It fails (exit 1) when the firmware reports a Lua error, the app closes unexpectedly, or a runtime check that is
 * expected to hold does not. The screenshots are for a person to look at: badge/dist/emulator/index.html.
 *
 * Needs the network and a Chromium browser; it is not part of `npm run check`.
 *
 *   npm run badge:emulator
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync } from 'node:zlib';
import { openBrowser, sleep } from './cdp.mjs';
import { appFiles } from './build-zip.mjs';

const BADGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROOT = join(BADGE, '..');
const OUT = join(BADGE, 'dist', 'emulator');
const EMULATOR_URL = process.env.BADGE_EMULATOR_URL ?? 'https://solana.com/breakpoint/badge/emulator';
/** The Solana OS release the app is validated against. */
const TARGET_OS = '2.5.1';
const W = 320;
const H = 240;

const fixture = (name) => JSON.parse(readFileSync(join(ROOT, 'tests', 'fixtures', name), 'utf8'));
const testFile = (name) => readFileSync(join(BADGE, 'tests', 'emulator', name), 'utf8').replace(/\r\n/g, '\n');

// ---------------------------------------------------------------------------------------------------------------
// The emulator page

/** Runs before the page's own scripts: keeps the firmware module the page creates, and every line it prints. */
const hook = (theme) => `(() => {
  let real;
  window.__emuLog = [];
  // The badge's theme setting (Settings > Theme), where the emulator keeps its settings: 0 dark, 1 light.
  try {
    const key = 'solana-os-emu:nvs';
    const nvs = JSON.parse(localStorage.getItem(key) || '{}') || {};
    nvs.settings = { ...(nvs.settings || {}), theme: { t: 7, h: '${theme === 'light' ? '01' : '00'}000000' } };
    localStorage.setItem(key, JSON.stringify(nvs));
  } catch (e) {}
  Object.defineProperty(window, 'SolanaOS', {
    configurable: true,
    set(v) { real = v; },
    get() {
      return real && (async (arg = {}) => {
        for (const name of ['print', 'printErr']) {
          const original = arg[name];
          arg[name] = (line) => { window.__emuLog.push(String(line)); if (original) original(line); };
        }
        const m = await real(arg);
        window.__emu = m;
        return m;
      });
    },
  });
})()`;

export async function openEmulator({ theme = 'dark' } = {}) {
  const page = await openBrowser({ profile: join(tmpdir(), 'solume-badge-emulator') });
  await page.send('Page.addScriptToEvaluateOnNewDocument', { source: hook(theme) });
  await page.send('Page.navigate', { url: EMULATOR_URL });
  let ready = false;
  for (let i = 0; i < 150 && !ready; i++) {
    await sleep(200);
    ready = await page.eval('!!(window.__emu && window.__emu._emu_frame && window.__emu._emu_frame() > 2)').catch(() => false);
  }
  if (!ready) {
    await page.close();
    throw new Error(`the emulator did not start at ${EMULATOR_URL}`);
  }
  await sleep(1500);
  let mark = 0;
  const emu = {
    page,
    /** Lines the firmware printed since the last call. */
    async lines() {
      const all = await page.eval(`window.__emuLog.slice(${mark})`);
      mark += all.length;
      return all;
    },
    /** Type console commands (the emulator page's own console), then let the firmware run. */
    async console(commands, wait = 200) {
      const list = Array.isArray(commands) ? commands : [commands];
      await page.eval(`(() => { for (const line of ${JSON.stringify(list)}) window.__emu.ccall('emu_console', null, ['string'], [line]); })()`);
      await sleep(wait);
    },
    /** Copy files into the emulated badge's app folder, the way the console's "lua put" takes them. */
    async put(id, files) {
      for (const f of files) {
        const b64 = Buffer.from(f.bytes).toString('base64');
        const commands = [`lua put ${id} ${f.path} begin`];
        for (let i = 0; i < b64.length; i += 128) commands.push(`lua put ${id} ${f.path} ${b64.slice(i, i + 128)}`);
        commands.push(`lua put ${id} ${f.path} end`);
        await emu.console(commands, 30);
      }
    },
    async key(...keys) {
      for (const k of keys) await emu.console(`key ${k}`, 220);
    },
    /** The id of the Lua app that is running, or null (the console's "lua mem" names it). */
    async running() {
      await emu.lines();
      await emu.console('lua mem', 250);
      const line = (await emu.lines()).find((l) => l.startsWith('running '));
      return line ? line.slice(8).split(':')[0] : null;
    },
    /** The badge's screen: its 320 x 240 frame buffer, four bytes (R, G, B, A) a pixel. */
    async frame() {
      const b64 = await page.eval(`(() => {
        const m = window.__emu, p = m._emu_framebuffer(), u = m.HEAPU8.subarray(p, p + ${W * H * 4});
        let s = '';
        for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
        return btoa(s);
      })()`);
      return Buffer.from(b64, 'base64');
    },
    /** The screen as a PNG. */
    async screen() {
      return png(await emu.frame(), W, H);
    },
    close: () => page.close(),
  };
  return emu;
}

function png(rgba, w, h) {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) {
    rgba.copy(raw, y * (w * 4 + 1) + 1, y * w * 4, (y + 1) * w * 4);
    for (let x = 0; x < w; x++) raw[y * (w * 4 + 1) + 1 + x * 4 + 3] = 255;
  }
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body) >>> 0, 8 + data.length);
    return out;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------------------------------------------------------------------------------------------------------------
// Test data, as Lua

/** A Lua long string (JSON has no "]==]"). */
const long = (text) => `[==[${text}]==]`;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function address(label) {
  let h = 7;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  let out = '';
  for (let i = 0; i < 44; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    out += B58[h % B58.length];
  }
  return out;
}

/** emu/data.lua: the fixtures' rows (the wire format of src/shared/badge.ts) plus enough made-up ones for three pages. */
function dataLua() {
  const markets = fixture('badge-markets-v1.json');
  const asset = fixture('badge-asset-v1.json');
  const extra = Array.from({ length: 15 }, (_, i) => [`${['NVDA', 'TSLA', 'AAPL', 'SPY', 'QQQ', 'GOOGL', 'MSTR', 'COIN', 'GLD', 'TLT', 'AMZN', 'META', 'HOOD', 'CRCL', 'MSFT'][i]}x`, address(`asset-${i}`), [142.07, 388.5, 231.44, 612.3, 528.91, 201.15, 1789.4, 302.2, 311.75, 88.02, 224.6, 705.1, 96.33, 0.4821, 468.9][i], (i % 7) - 3 + 0.25, 1_000_000 - i * 61_000, 90 - ((i * 13) % 60), 40 + ((i * 7) % 50), null, 0, 5, 110, 5, 0]);
  const rows = [...markets.rows, ...extra];
  const heads = rows.map((r) => [r[1], r[1] === markets.rows[0][1] ? asset.a : [r[0], `${r[0].replace(/x$/, '')} tokenized stock`, r[2], r[3], r[4], r[5], r[6], r[8], r[9], r[10], r[12], 'Stock']]);
  return `return {
  t0 = ${markets.t},
  delay = 150,
  sol = ${long(JSON.stringify(markets.sol))},
  lp = ${long(JSON.stringify(markets.lp))},
  rows = {\n${rows.map((r) => `    ${long(JSON.stringify(r))},`).join('\n')}\n  },
  pools = {\n${asset.pools.map((p) => `    ${long(JSON.stringify(p))},`).join('\n')}\n  },
  head = ${long(JSON.stringify(asset.a))},
  heads = {\n${heads.map(([mint, head]) => `    ["${mint}"] = ${long(JSON.stringify(head))},`).join('\n')}\n  },
  markets_body = ${long(JSON.stringify(markets))},
  asset_body = ${long(JSON.stringify(asset))},
}\n`;
}

const FORMATTERS = ['usd_compact', 'usd_price', 'sol_compact', 'sol_price', 'pct', 'turnover', 'fee_pct'];

function vectorsLua(vectors) {
  return `return {\n${FORMATTERS.map((name) => `  { name = "${name}", inputs = { ${vectors[name].map((v) => String(v[0])).join(', ')} } },`).join('\n')}\n}\n`;
}

export const text = (path, body) => ({ path, bytes: Buffer.from(body, 'utf8') });
export const manifestFor = (id, name) => text('app.json', JSON.stringify({ id, name, version: '0.0.1', author: '@solume', summary: 'Solume test run.', icon: 'list', accent: '9945FF', category: 'tools', permissions: [], hosts: [] }));

// ---------------------------------------------------------------------------------------------------------------
// Run 1: runtime checks

async function runtimeChecks(emu, report) {
  const vectors = fixture('badge-format-vectors.json');
  const id = 'solume-check';
  const lib = appFiles().filter((f) => /^lib\/(fmt|api)\.lua$/.test(f.path));
  await emu.put(id, [manifestFor(id, 'Solume checks'), ...lib, text('emu/data.lua', dataLua()), text('emu/vectors.lua', vectorsLua(vectors)), text('main.lua', testFile('probe.lua'))]);
  await emu.lines();
  await emu.console(`lua run ${id}`, 500);
  const lines = [];
  for (let i = 0; i < 100 && !lines.some((l) => l.includes('\tDONE') || l.endsWith('DONE')); i++) {
    await sleep(200);
    lines.push(...(await emu.lines()));
  }
  const own = lines.filter((l) => l.startsWith(`[${id}] `)).map((l) => l.slice(id.length + 3));
  const errors = lines.filter((l) => l.startsWith('[lua:'));
  report.checkLog = lines;
  if (errors.length || !own.includes('DONE')) report.failures.push(`runtime checks did not finish: ${errors.join(' / ') || 'no DONE line'}`);

  // Formatting: the text the badge's Lua writes against the text the site writes.
  const got = new Map(own.filter((l) => l.startsWith('V\t')).map((l) => l.split('\t')).map(([, name, i, textOut, reads]) => [`${name}:${i}`, { text: textOut, reads }]));
  // A value on a rounding boundary may fall to the other side in 32-bit arithmetic ("ties" in the vectors: what the
  // site writes a hair to either side). Anything else that differs is a failure.
  report.vectors = { total: 0, same: 0, differ: [] };
  for (const name of FORMATTERS) {
    const ties = new Map(vectors.ties[name] ?? []);
    vectors[name].forEach(([input, expected, reads], i) => {
      report.vectors.total++;
      const g = got.get(`${name}:${i + 1}`);
      if (g && g.text === expected && (reads === undefined || g.reads === reads)) report.vectors.same++;
      else {
        const boundary = !!g && (ties.get(i + 1) ?? []).includes(g.text);
        report.vectors.differ.push({ name, input, site: expected, badge: g ? g.text : '(no output)', boundary });
        if (!boundary) report.failures.push(`${name}(${input}): the site writes ${expected}, the badge ${g ? g.text : 'nothing'}`);
      }
    });
  }
  report.probes = own.filter((l) => l.startsWith('P\t')).map((l) => l.split('\t').slice(1));
  const probe = (name) => report.probes.find((p) => p[0] === name)?.[1] ?? '(missing)';

  // What the app relies on, on this Lua and this host.
  const expect = (name, pattern) => {
    if (!pattern.test(probe(name))) report.failures.push(`runtime check "${name}": ${probe(name)}`);
  };
  expect('version', /^Lua 5\.5$/);
  expect('integers', /^2147483647 \| -2147483648 \| integer \| float$/);
  expect('json int', /^integer \| 1796126412$/);
  expect('json big', /^float \| /);
  expect('json float', /^float \| float \| float$/);
  expect('json null in array', /^a \| nil \| 3 \| 6 \| nil$/);
  expect('json bad', /^nil \| /);
  expect('host', /^320 \| 218 \| function \| function \| function \| /);
  expect('clock', /^integer \| /);
  expect('storage', /^1h \| integer \| true$/);
  expect('markets', /^5 \| 5 \| integer \| ALPHAx \| 421\.2 \| -0\.677 \| 50000 \| 79 \| 41 \| nil \| true$/);
  expect('asset', /^ALPHAx \| Alpha Industries xStock \| 5 \| 5 \| 0 \| 0 \| 20 \| 0\.2 \| 5000 \| 79$/);
  // A whole number too large for the badge's integers is dropped (0), never kept as a float that "%d" would refuse.
  expect('oversized whole numbers', /^integer \| 0 \| integer \| 0$/);
  expect('links', /^https:\/\/gmgn\.ai\/sol\/token\/5FbXHZ\S+ \| https:\/\/app\.meteora\.ag\/dlmm-pro\/u1juPK\S+$/);
  await emu.console('open home', 600);
}

// ---------------------------------------------------------------------------------------------------------------
// Run 2: the app

const APP_ID = JSON.parse(readFileSync(join(BADGE, 'app', 'app.json'), 'utf8')).id;

/** Copy the app onto the emulated badge with its `http` answered from the fixtures. */
async function putShimmed(emu, report) {
  const files = appFiles();
  const main = files.find((f) => f.path === 'main.lua').bytes.toString('utf8');
  await emu.put(APP_ID, [...files.filter((f) => f.path !== 'main.lua'), text('main.lua', `${testFile('shim.lua')}\n${main}`), text('emu/data.lua', dataLua())]);
  const refused = (await emu.lines()).filter((l) => /error|can't|cannot|usage|bad /i.test(l));
  if (refused.length) report.failures.push(`copying the app: ${refused.join(' / ')}`);
  return files;
}

const shooter = (emu, report) => async (name, note) => {
  const file = `${String(report.screens.length + 1).padStart(2, '0')}-${name}.png`;
  writeFileSync(join(OUT, file), await emu.screen());
  report.screens.push({ file, name, note });
};

async function walkThrough(emu, report) {
  const id = APP_ID;
  const files = await putShimmed(emu, report);
  /** What the firmware and the app printed during the walk-through. */
  const log = [];
  const shot = shooter(emu, report);
  const still = async (what) => {
    log.push(...(await emu.lines()));
    const app = await emu.running();
    if (app !== id) report.failures.push(`${what}: the app is no longer running (running: ${app ?? 'no Lua app'})`);
  };

  await emu.console(`lua run ${id}`, 700);
  await shot('splash', 'On launch: the Solume symbol and wordmark, for 1.5 s. The first request is already out.');
  await sleep(1500);
  await shot('markets', 'Markets, 1H, by token volume, USD.');
  await emu.key('down', 'down');
  await shot('markets-row-3', 'DOWN twice: the selection bar on the third row.');
  await emu.key('right');
  await sleep(900);
  await shot('markets-page-2', 'RIGHT: the next page.');
  await emu.key('left');
  await sleep(900);
  await emu.key('up', 'up', 'up');
  await shot('toolbar', 'UP from the first row: the toolbar, the timeframe chip focused.');
  await emu.key('select');
  await sleep(400);
  await shot('menu-timeframe', 'SELECT: the timeframe menu (the badge\'s own list).');
  await emu.key('down', 'select');
  await sleep(1100);
  await shot('markets-6h', 'DOWN, SELECT: 6H. The menu closes and the list is fetched again.');
  await emu.key('right', 'select');
  await sleep(400);
  await shot('menu-sort', 'The sort menu.');
  await emu.key('down', 'select');
  await sleep(1100);
  await shot('markets-by-lp-sol', 'Sorted by LP Score of the SOL pools.');
  await emu.key('right', 'select');
  await sleep(300);
  await shot('markets-sol-toast', 'USD / SOL: figures in SOL, and the badge\'s toast.');
  await sleep(3200);
  await shot('markets-sol', 'In SOL, the toast gone.');
  await emu.key('select');
  await sleep(300);
  await emu.key('right', 'select');
  await sleep(120);
  await shot('markets-refreshing', 'REFRESH: a manual refresh on its way.');
  await sleep(900);
  await emu.key('down', 'select');
  await sleep(900);
  await shot('asset', 'SELECT on the first row: the asset and its Meteora pools.');
  await emu.key('down', 'down');
  await shot('asset-pool-3', 'DOWN twice: the third pool selected.');
  await emu.key('up', 'up', 'select');
  await sleep(900);
  await shot('pool', 'SELECT on a pool: the pool screen.');
  await emu.key('select');
  await sleep(600);
  await shot('qr-pool', 'SELECT on POOL QR: the Meteora link as a QR code.');
  await emu.key('back');
  await sleep(500);
  await emu.key('left', 'left', 'select');
  await sleep(400);
  await shot('menu-timeframe-from-pool', 'The timeframe menu opened from the pool screen.');
  await emu.key('back', 'back');
  await sleep(600);
  await emu.key('up', 'select');
  await sleep(600);
  await shot('qr-gmgn', 'On the asset: UP to the toolbar, SELECT on GMGN QR.');
  await still('after every screen');
  await emu.key('back', 'back');
  await sleep(700);
  await shot('markets-again', 'CANCEL twice: back on Markets (no splash again).');
  await still('back on the list');
  log.push(...(await emu.lines()));
  const during = log;
  await emu.console('lua mem', 300);
  report.memRunning = (await emu.lines()).filter((l) => !l.startsWith('['));
  await emu.key('back');
  await sleep(900);
  if ((await emu.running()) === id) report.failures.push('CANCEL on Markets did not close the app');
  await shot('closed', 'CANCEL on Markets: the app closes (the launcher).');
  await emu.console('lua mem', 300);
  report.memClosed = (await emu.lines()).filter((l) => !l.startsWith('['));
  report.appLog = during;
  const errors = during.filter((l) => l.startsWith('[lua:'));
  if (errors.length) report.failures.push(`the firmware reported: ${errors.join(' / ')}`);
  report.requests = during.filter((l) => l.startsWith(`[${id}] GET `)).map((l) => l.slice(id.length + 7));

  // Launched again: the settings chosen above were kept on the badge (storage), and the splash shows once more.
  await emu.console(`lua run ${id}`, 2600);
  await shot('relaunch', 'Launched again: 6H and LP Score SOL were kept on the badge.');
  await emu.console('open home', 700);
  await emu.lines();

  // The app as it ships (no shim): the emulated badge has no Wi-Fi, so the real `http` says so.
  await emu.put(id, [files.find((f) => f.path === 'main.lua')]);
  await emu.console(`lua run ${id}`, 2600);
  await shot('offline', 'The app as shipped, on an emulated badge without Wi-Fi: its own error state.');
  const offline = await emu.lines();
  if ((await emu.running()) !== id) report.failures.push('without a network: the app is no longer running');
  const offlineErrors = offline.filter((l) => l.startsWith('[lua:'));
  if (offlineErrors.length) report.failures.push(`without the shim the firmware reported: ${offlineErrors.join(' / ')}`);
  await emu.console('open home', 500);
}

// ---------------------------------------------------------------------------------------------------------------
// Run 3: the badge's Light theme. The app keeps its own colours; only the badge's list (the menus) follows the theme.

async function lightTheme(emu, report) {
  const id = APP_ID;
  await putShimmed(emu, report);
  const shot = shooter(emu, report);
  await emu.console(`lua run ${id}`, 700);
  await shot('light-splash', 'Badge set to its Light theme: the splash is the same.');
  await sleep(1500);
  await shot('light-markets', 'Light theme: Markets keeps the navy (only the status bar above it is the badge\'s).');
  await emu.key('up', 'select');
  await sleep(400);
  await shot('light-menu-timeframe', 'Light theme: the timeframe menu, the badge\'s list on the theme\'s own background.');
  await emu.key('back');
  await sleep(300);
  await emu.key('right', 'select');
  await sleep(400);
  await shot('light-menu-sort', 'Light theme: the sort menu.');
  await emu.key('back');
  await sleep(300);
  await emu.key('down', 'select');
  await sleep(900);
  await shot('light-asset', 'Light theme: an asset.');
  await emu.key('select');
  await sleep(900);
  await emu.key('select');
  await sleep(600);
  await shot('light-qr', 'Light theme: a QR code.');
  const lines = await emu.lines();
  const errors = lines.filter((l) => l.startsWith('[lua:'));
  if (errors.length) report.failures.push(`in the Light theme the firmware reported: ${errors.join(' / ')}`);
  if ((await emu.running()) !== id) report.failures.push('in the Light theme: the app is no longer running');
  await emu.console('open home', 500);
}

// ---------------------------------------------------------------------------------------------------------------

function html(report) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const shots = report.screens.map((s) => `<figure><img src="${s.file}" width="${W * 2}" height="${H * 2}" alt="${esc(s.name)}"><figcaption><b>${esc(s.file)}</b> ${esc(s.note)}</figcaption></figure>`).join('\n');
  const differ = report.vectors.differ.map((d) => `<tr><td>${esc(d.name)}</td><td>${esc(d.input)}</td><td>${esc(d.site)}</td><td>${esc(d.badge)}</td><td>${d.boundary ? 'on a rounding boundary' : 'UNEXPECTED'}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Solume on the Solana OS emulator</title>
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
table{border-collapse:collapse;font-size:13px}td,th{border:1px solid var(--line);padding:3px 8px;text-align:left}
pre{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:10px;overflow:auto;font-size:12px}
</style><main>
<h1>Solume on the Solana OS emulator</h1>
<p>${esc(report.os)} &middot; ${esc(report.when)} &middot; ${report.failures.length ? `<b>${report.failures.length} failure(s)</b>` : 'no failures'}</p>
${report.failures.length ? `<pre>${esc(report.failures.join('\n'))}</pre>` : ''}
<p>The badge's own firmware, built for the browser by its authors, running the app's files. Requests are answered from the API fixtures (the last screen is the app as shipped, without a network). Screens are the emulator's 320 &times; 240 frame buffer, shown at twice the size.</p>
<div class="grid">${shots}</div>
<h2>Formatting on the badge's Lua (32-bit floats)</h2>
<p>${report.vectors.same} of ${report.vectors.total} figures are written exactly as the site writes them.${report.vectors.differ.length ? ' The others sit on a rounding boundary, where 32-bit arithmetic can fall to the other side (one in the last digit shown):' : ''}</p>
${report.vectors.differ.length ? `<table><tr><th>formatter</th><th>value</th><th>site</th><th>badge</th><th></th></tr>${differ}</table>` : ''}
<h2>Runtime checks</h2>
<table>${report.probes.map((p) => `<tr><td>${esc(p[0])}</td><td>${esc(p[1] ?? '')}</td></tr>`).join('')}</table>
<h2>Memory and instructions (the console's "lua mem")</h2>
<pre>${esc([...report.memRunning, ...report.memClosed].join('\n'))}</pre>
<h2>Requests the app made</h2>
<pre>${esc(report.requests.join('\n'))}</pre>
</main></html>`;
}

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const report = { failures: [], screens: [], when: new Date().toISOString() };
  let emu = await openEmulator();
  try {
    await emu.console('info', 300);
    const info = await emu.lines();
    report.os = info.find((l) => l.startsWith('Solana OS')) ?? 'Solana OS (version not reported)';
    if (!report.os.includes(TARGET_OS)) report.failures.push(`the emulator runs "${report.os}", not Solana OS ${TARGET_OS}: check the app against the new release`);
    await runtimeChecks(emu, report);
    await walkThrough(emu, report);
    await emu.close();
    await sleep(1500);
    emu = await openEmulator({ theme: 'light' });
    await lightTheme(emu, report);
  } finally {
    await emu.close();
  }
  writeFileSync(join(OUT, 'index.html'), html(report));
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(report.os);
  console.log(`formatting: ${report.vectors.same} of ${report.vectors.total} as the site writes them`);
  for (const d of report.vectors.differ) console.log(`  ${d.name}(${d.input}): site ${d.site}, badge ${d.badge}${d.boundary ? ' (a rounding boundary)' : ' UNEXPECTED'}`);
  console.log(`screens: ${report.screens.length} in ${OUT}`);
  for (const line of [...report.memRunning, ...report.memClosed]) console.log(`  ${line}`);
  if (report.failures.length) {
    console.error(`FAILED:\n  ${report.failures.join('\n  ')}`);
    process.exit(1);
  }
  console.log('ok');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
