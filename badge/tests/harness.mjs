/**
 * Runs the Solume badge app (badge/app) on a computer: real Lua (wasmoon, Lua 5.4 in WebAssembly) with a stand-in
 * for the Solana OS host (sim/host.lua) that records what the app draws and requests and enforces the badge's limits.
 *
 * The badge runs Lua 5.5 with 32-bit numbers. The app keeps to what 5.4 and 5.5 share (package.test.mjs checks the two
 * things 5.5 forbids), and the stand-in decodes JSON numbers as the badge does (32-bit integers and floats).
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { LuaFactory } = require('wasmoon');

/** badge/ */
export const BADGE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
export const APP_DIR = join(BADGE_DIR, 'app');
/** The repository root (tests/fixtures holds the API answers the Worker's own tests pin). */
export const REPO_DIR = join(BADGE_DIR, '..');

/** Every file of the app: path relative to badge/app with "/" separators, and its bytes with LF line endings. */
export function appFiles(dir = APP_DIR, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...appFiles(full, `${prefix}${name}/`));
    else out.push({ path: `${prefix}${name}`, text: readFileSync(full, 'utf8').replace(/\r\n/g, '\n') });
  }
  return out;
}

export const manifest = () => JSON.parse(readFileSync(join(APP_DIR, 'app.json'), 'utf8'));
export const fixture = (name) => JSON.parse(readFileSync(join(REPO_DIR, 'tests', 'fixtures', name), 'utf8'));

const SIM = readFileSync(join(BADGE_DIR, 'tests', 'sim', 'host.lua'), 'utf8').replace(/\r\n/g, '\n');

/** Line height of each label size, and an upper bound of a character's width at the sizes the estimator does not cover. */
export const LINE_HEIGHT = { 12: 13, 14: 14, 20: 21, 32: 33 };
const WIDE = { 14: { digit: 8.6, upper: 10.7, wide: 13.5, lower: 8.2, lowerWide: 11.8, narrow: 4.7, other: 10.8 }, 20: { digit: 12.5, upper: 15.4, wide: 19.9, lower: 11.8, lowerWide: 16.8, narrow: 6.6, other: 15.5 } };

export function wideWidth(text, size) {
  const m = WIDE[size];
  let w = 0;
  for (const ch of text) {
    if (/[0-9]/.test(ch)) w += m.digit;
    else if (/[MW]/.test(ch)) w += m.wide;
    else if (/[A-Z]/.test(ch)) w += m.upper;
    else if (/[mw]/.test(ch)) w += m.lowerWide;
    else if (/[a-z]/.test(ch)) w += m.lower;
    else if (/[ .,:;'!|il()]/.test(ch)) w += m.narrow;
    else w += m.other;
  }
  return Math.ceil(w);
}

/**
 * Start the app. `serve(url, headers, at, id)` answers its requests (`at`: the badge's clock in ms when it asked; a
 * request left waiting is offered again, with the same `id`): return
 * `{ status, body }` (body: an object or text), `{ error: 'offline' }`, or undefined to leave a request waiting (it
 * times out after 6 s on the badge's clock).
 */
export async function launch({ serve = () => undefined, storage = {}, online = true, unix = 1796126412, hosts = manifest().hosts, boot = true } = {}) {
  const factory = new LuaFactory();
  for (const f of appFiles()) await factory.mountFile(`/app/${f.path}`, f.text);
  const lua = await factory.createEngine();
  // Values cross as JSON text, through these two functions only: a script's own return value is never used (wasmoon
  // leaves returned values on Lua's main stack, which overflows after a few dozen calls).
  let handover = '';
  let reply = 'null';
  lua.global.set('__host', { take: () => handover, give: (text) => void (reply = text) });
  await lua.doString(SIM);
  const run = (code) => lua.doString(code);
  /** Run `__sim.reply(<expr>)` and parse what it handed back. */
  const ask = async (expr, input) => {
    if (input !== undefined) handover = JSON.stringify(input);
    reply = 'null';
    await lua.doString(`__sim.reply(${expr})`);
    return JSON.parse(reply);
  };
  const give = async (value, code) => {
    handover = JSON.stringify(value);
    await lua.doString(code);
  };
  await give({ hosts, storage: Object.fromEntries(Object.entries(storage).map(([k, v]) => [k, JSON.stringify(v)])), online, unix }, '__sim.configure()');

  const badge = {
    serve,
    /** Every request the app has made: { id, url, headers, at }. */
    async sent() {
      return (await badge.state()).sent.map((r) => ({ ...r, headers: Array.isArray(r.headers) ? {} : r.headers }));
    },
    async state() {
      const s = await ask('__sim.state()');
      s.storage = Object.fromEntries((s.storage || []).map((e) => [e.key, JSON.parse(e.value)]));
      return s;
    },
    /** Answer one waiting request. */
    async respond(id, answer) {
      const body = typeof answer.body === 'string' || answer.body === undefined ? answer.body : JSON.stringify(answer.body);
      const res = answer.error ? { ok: false, res: answer.error } : { ok: true, res: { status: answer.status ?? 200, body: body ?? '', truncated: answer.truncated === true } };
      await give(res, `__sim.respond_taken(${id})`);
    },
    /** Answer everything `serve` has an answer for, until the app asks for nothing more. */
    async pump() {
      for (let round = 0; round < 50; round++) {
        await run('__sim.advance(0)');
        const waiting = (await badge.state()).waiting;
        let answered = 0;
        for (const r of waiting) {
          const headers = (await badge.sent()).find((x) => x.id === r.id)?.headers ?? {};
          const answer = await badge.serve(r.url, headers, r.at, r.id);
          if (answer === undefined) continue;
          await badge.respond(r.id, answer);
          answered++;
        }
        if (answered === 0) return;
      }
      throw new Error('the app keeps asking: 50 rounds of requests without settling');
    },
    async boot() {
      await run('__sim.boot()');
      await badge.pump();
    },
    /** Press a key (rep = an auto-repeat of a held key). Returns whether the app handled it. */
    async key(key, rep = false) {
      const handled = await ask(`__sim.key(${JSON.stringify(key)}, ${rep ? 'true' : 'false'})`);
      await badge.pump();
      return handled;
    },
    async keys(...keys) {
      for (const k of keys) await badge.key(k);
    },
    /** Let time pass in steps (timers fire, requests are answered as they are made). */
    async advance(ms, step = 1000) {
      let left = ms;
      while (left > 0) {
        const d = Math.min(step, left);
        await run(`__sim.advance(${d})`);
        await badge.pump();
        left -= d;
      }
    },
    async set(code) {
      await run(code);
    },
    async measure(texts) {
      return ask('__sim.measure()', texts);
    },
    /** Lua statements run in the app's world with `input` (any JSON value); what they return comes back as JSON. */
    async eval(body, input = null) {
      return ask(`(function() local input = __sim.take(); return json.encode((function() ${body} end)()) end)()`, input);
    },
    close() {
      lua.global.close();
    },
  };
  if (boot) await badge.boot();
  return badge;
}

/** Visible labels, top to bottom, left to right. */
export function labels(state) {
  return state.objs.filter((o) => o.kind === 'label' && !o.hidden && o.text !== '').sort((a, b) => a.y - b.y || a.x - b.x);
}

/** The screen as lines of text: labels grouped by their row, in reading order. */
export function screen(state) {
  const rows = new Map();
  for (const l of labels(state)) {
    // Text of different sizes on one visual row starts within a few pixels of the same y.
    const key = [...rows.keys()].find((y) => Math.abs(y - l.y) <= 4) ?? l.y;
    rows.set(key, [...(rows.get(key) ?? []), l]);
  }
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, ls]) => ls.sort((a, b) => a.x - b.x).map((l) => l.text).join(' | '));
}

export const find = (state, text) => labels(state).find((l) => l.text === text);
export const has = (state, text) => labels(state).some((l) => l.text.includes(text));
export const colourOf = (state, text) => find(state, text)?.color;

/**
 * Layout rules a badge screen must keep: every label inside the 320 x 218 area, text no wider than its column (a wider
 * one wraps onto the next line on the badge), no two labels of a row over each other, and only characters the badge's
 * fonts have. Widths are upper bounds, so what passes here fits on the badge.
 */
export async function layoutProblems(badge, state) {
  const ls = labels(state);
  const w12 = await badge.measure(ls.map((l) => l.text));
  const problems = [];
  const boxes = ls.map((l, i) => {
    const tw = l.size === 12 ? w12[i] : wideWidth(l.text, l.size);
    const left = l.w > 0 ? (l.align === 'right' ? l.x + l.w - tw : l.align === 'center' ? l.x + (l.w - tw) / 2 : l.x) : l.x;
    if (l.w > 0 && tw > l.w) problems.push(`"${l.text}" is ${tw}px in a ${l.w}px column`);
    if (left < 0 || left + tw > 320) problems.push(`"${l.text}" leaves the screen horizontally (${left}..${left + tw})`);
    if (l.y < 0 || l.y + LINE_HEIGHT[l.size] > 218) problems.push(`"${l.text}" leaves the screen vertically (y ${l.y})`);
    if (/[^\x20-\x7e•]/.test(l.text)) problems.push(`"${l.text}" has a character the badge's fonts lack`);
    return { l, left, right: left + tw, top: l.y, bottom: l.y + LINE_HEIGHT[l.size] };
  });
  for (let i = 0; i < boxes.length; i++) {
    for (let j = i + 1; j < boxes.length; j++) {
      const a = boxes[i];
      const b = boxes[j];
      // Rows may sit a pixel into each other's line box (the fonts' line height includes spacing).
      if (Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 3 && a.left < b.right && b.left < a.right) problems.push(`"${a.l.text}" and "${b.l.text}" overlap`);
    }
  }
  const live = state.objs.length;
  if (live > 128) problems.push(`${live} UI objects (the badge allows 128)`);
  if (state.objs.filter((o) => o.kind === 'qr').length > 1) problems.push('more than one QR code');
  return problems;
}
