/**
 * Draws the app's screens without a badge: it runs the real app on the test stand-in (tests/harness.mjs) against the
 * API fixtures, walks through its screens, and writes badge/dist/preview.html with each one as an SVG at 2x.
 *
 * It is a layout preview, not an emulator: positions, sizes, colours and text are exactly what the app asks the badge
 * to draw (the splash pictures are the app's own files), but the fonts are stand-ins for the badge's own and the
 * native list is sketched. For the real thing: `npm run badge:emulator` (the official emulator's own rendering, saved
 * as screenshots), or the emulator itself at solana.com/breakpoint/badge/emulator (badge/README.md).
 *
 *   npm run badge:preview
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { BADGE_DIR, SPLASH_MS, appFiles, launch } from '../tests/harness.mjs';
import { marketRows, solume } from '../tests/server.mjs';

const require = createRequire(import.meta.url);
const qrcode = require('qrcode-generator');

const STATUS_H = 22; // the badge's own status bar above the app area
const hex = (n) => `#${n.toString(16).padStart(6, '0')}`;
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const FONT = { 12: ['12.6px', 'Consolas, "DejaVu Sans Mono", monospace', 10], 14: ['14px', '"Segoe UI", Arial, sans-serif', 11.5], 20: ['20px', '"Segoe UI Semibold", "Segoe UI", Arial, sans-serif', 17], 32: ['32px', 'Arial, sans-serif', 27] };

function qr(o) {
  const code = qrcode(0, 'M');
  code.addData(o.text, 'Byte');
  code.make();
  const n = code.getModuleCount();
  const scale = Math.floor(o.w / (n + 8)); // a four-module quiet zone on each side
  const off = (o.w - n * scale) / 2;
  let cells = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (code.isDark(r, c)) cells += `<rect x="${o.x + off + c * scale}" y="${o.y + off + r * scale}" width="${scale}" height="${scale}"/>`;
  return `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" fill="#fff"/><g fill="#000">${cells}</g>`;
}

/** The badge's list, sketched after the emulator: 36 px rows on whatever is behind, the selected one marked. */
function list(o) {
  let out = '';
  const rows = Math.floor(o.h / 36);
  const first = Math.max(0, Math.min(o.selected - rows + 1, o.items.length - rows));
  o.items.slice(first, first + rows).forEach((it, i) => {
    const y = o.y + i * 36;
    if (first + i + 1 === o.selected) out += `<rect x="${o.x}" y="${y}" width="${o.w - 6}" height="36" fill="#1c1b26"/><rect x="${o.x}" y="${y + 2}" width="3" height="32" fill="#14f195"/>`;
    out += `<text x="${o.x + 10}" y="${y + 16}" font-size="14px" font-family='${FONT[14][1]}' fill="#fff">${esc(it.title ?? '')}</text>`;
    if (it.sub) out += `<text x="${o.x + 10}" y="${y + 31}" font-size="12.6px" font-family='${FONT[12][1]}' fill="#8e8c9e">${esc(it.sub)}</text>`;
    if (it.right) out += `<text x="${o.x + o.w - 16}" y="${y + 20}" text-anchor="end" font-size="12.6px" font-family='${FONT[12][1]}' fill="#8e8c9e">${esc(it.right)}</text>`;
  });
  if (o.items.length > rows) out += `<rect x="${o.x + o.w - 4}" y="${o.y + (first * o.h) / o.items.length}" width="3" height="${(rows * o.h) / o.items.length}" fill="#9945ff"/>`;
  return out;
}

/** The app's own pictures (art/*.png), as data for an <image>. */
const ART = new Map(appFiles().filter((f) => f.path.endsWith('.png')).map((f) => [f.path, `data:image/png;base64,${f.bytes.toString('base64')}`]));

function svg(state, title) {
  let body = `<rect width="320" height="${STATUS_H}" fill="#000"/><text x="6" y="15" font-size="11px" font-family='${FONT[12][1]}' fill="#8e8c9e">Solume</text><text x="314" y="15" text-anchor="end" font-size="11px" font-family='${FONT[12][1]}' fill="#8e8c9e">Wi-Fi  87%</text>`;
  body += `<g transform="translate(0 ${STATUS_H})"><rect width="320" height="218" fill="${hex(state.bg || 0)}"/>`;
  for (const o of state.objs) {
    if (o.hidden) continue;
    if (o.kind === 'rect') body += `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="${o.radius}" fill="${hex(o.color)}"/>`;
    else if (o.kind === 'gradient') body += `<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" fill="url(#sol)"/>`;
    else if (o.kind === 'qr') body += qr(o);
    else if (o.kind === 'list') body += list(o);
    else if (o.kind === 'image') body += `<image href="${ART.get(o.path)}" x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}"/>`;
    else if (o.kind === 'label' && o.text) {
      const [size, family, ascent] = FONT[o.size];
      const x = o.w > 0 ? (o.align === 'right' ? o.x + o.w : o.align === 'center' ? o.x + o.w / 2 : o.x) : o.x;
      const anchor = o.w > 0 ? (o.align === 'right' ? 'end' : o.align === 'center' ? 'middle' : 'start') : 'start';
      body += `<text x="${x}" y="${o.y + ascent}" text-anchor="${anchor}" font-size="${size}" font-family='${family}' fill="${hex(o.color)}">${esc(o.text)}</text>`;
    }
  }
  body += '</g>';
  return `<figure><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 240" width="640" height="480"><defs><linearGradient id="sol"><stop offset="0" stop-color="#9945ff"/><stop offset="1" stop-color="#14f195"/></linearGradient></defs>${body}</svg><figcaption>${esc(title)}</figcaption></figure>`;
}

async function scenes() {
  const out = [];
  const shot = async (badge, title) => out.push(svg(await badge.state(), title));
  const start = async (prepare = () => undefined, options = {}) => {
    const server = solume();
    prepare(server);
    return { server, badge: await launch({ serve: server.serve, ...options }) };
  };

  // A full page with production-like symbols.
  const names = ['SPCX', 'ANT', 'NVDAx', 'AMZNx', 'MU', 'TTWO', 'TSLAx', 'POLYMARKET', 'SPYx', 'DJT', 'HIGGSFIELD', 'ANTHROPIC'];
  const full = (s) => {
    s.markets.rows = marketRows(12).map((r, i) => [names[i], r[1], [135.99, 109.16, 155.67, 260.22, 716.07, 239.96, 421.2, 0.6412, 738.07, 4.693, 12.5, 1234.56][i], [-0.68, -0.87, 0.59, -0.46, 1.98, -0.21, 0.29, 3.4, 0.004, -12.81, 0.5, 2.25][i], [763460, 692109, 399378, 283867, 229216, 161423, 160793, 98000, 145294, 75167, 4200, 1900000][i], [85, 80, 81, 78, 6, 89, 78, 97, 85, 97, null, 44][i], [72, 93, 71, 77, 80, 59, 57, null, 5, 0, 61, 100][i], null, 0, 8, 100, 9, i === 2 ? 8 : 0]);
  };
  let a = await start(full, { splash: true });
  await shot(a.badge, 'Splash: the Solume symbol and wordmark for 1.5 s at launch, while the first Markets request is on its way');
  await a.badge.advance(SPLASH_MS);
  await shot(a.badge, 'Markets: 1H by token volume');
  await a.badge.keys('down', 'down');
  await shot(a.badge, 'Markets: third row selected');
  await a.badge.keys('up', 'up', 'up', 'right');
  await shot(a.badge, 'Markets: toolbar, sort chip focused');
  await a.badge.key('select');
  await shot(a.badge, 'Sort menu (the badge list widget, sketched)');
  await a.badge.key('back');
  await a.badge.keys('right', 'select', 'down');
  await shot(a.badge, 'Markets: SOL display currency');
  a.badge.close();

  a = await start();
  await a.badge.key('select');
  await shot(a.badge, 'Asset: price, change, volume, LP Scores and Meteora pools');
  await a.badge.keys('down', 'down');
  await shot(a.badge, 'Asset: DLMM Pro pool selected');
  await a.badge.key('select');
  await shot(a.badge, 'Pool: DLMM Pro');
  await a.badge.key('select');
  await shot(a.badge, 'QR: the exact pool on Meteora');
  await a.badge.keys('back', 'back', 'up', 'up', 'up', 'select');
  await shot(a.badge, 'QR: the token chart on GMGN');
  await a.badge.keys('back', 'left', 'left', 'select');
  await shot(a.badge, 'Timeframe menu (the badge list widget, sketched)');
  a.badge.close();

  a = await start();
  a.server.down = 'offline';
  await a.badge.advance(130_000);
  await shot(a.badge, 'Markets: refreshes failing, values kept and marked stale');
  a.badge.close();

  a = await start((s) => {
    s.markets.lp = [0, 2, null, 0];
    s.markets.tf = '15m';
    s.markets.tv = 0;
    s.markets.tc = 2;
    s.markets.rows = s.markets.rows.map((r, i) => [...r.slice(0, 2), i === 0 ? null : r[2], i < 3 ? null : r[3], null, null, null, null, i === 0 ? 2 : 0, 5, 100, null, 0]);
  }, { storage: { settings: { tf: '15m', sort: 'vol', cur: 'USD' } } });
  await shot(a.badge, 'Markets at 15M: no token volume window, change and LP Scores warming up');
  a.badge.close();

  a = await start((s) => (s.down = 'offline'), { online: false });
  await shot(a.badge, 'No Wi-Fi at launch');
  a.badge.close();
  return out;
}

const figures = await scenes();
const html = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Solume badge app: screens</title>
<style>body{margin:24px;background:#0d0f1a;color:#c9cfe8;font:14px/1.5 "Segoe UI",Arial,sans-serif}h1{font-size:18px}p{max-width:70ch;color:#8e97bf}
main{display:grid;grid-template-columns:repeat(auto-fill,minmax(660px,1fr));gap:20px}figure{margin:0}svg{display:block;border:10px solid #1b1e2e;border-radius:14px;image-rendering:pixelated}figcaption{margin-top:6px;color:#8e97bf}</style>
<h1>Solume badge app: screens</h1>
<p>Drawn from what the app asks the badge to draw (positions, sizes, colours and text are exact; the splash pictures are the app's own files) on the test stand-in, with the API fixtures. Fonts are stand-ins for the badge's own and the native list is sketched: for the real rendering see the emulator screenshots (npm run badge:emulator) or the badge emulator itself.</p>
<main>${figures.join('\n')}</main></html>`;
const out = join(BADGE_DIR, 'dist', 'preview.html');
mkdirSync(join(BADGE_DIR, 'dist'), { recursive: true });
writeFileSync(out, html);
console.log(`${out}: ${figures.length} screens`);
