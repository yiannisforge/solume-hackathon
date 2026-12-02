/**
 * The package the App Store receives: a manifest the store accepts, files inside its limits, Lua the badge's
 * compiler takes (Lua 5.5), requests only to the declared host, and an upload ZIP that is exactly the app folder.
 * The rules are solana-os docs/LUA_API.md, "The package" and "Standard library".
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { inflateRawSync } from 'node:zlib';
import { BADGE_DIR, REPO_DIR, appFiles, manifest } from './harness.mjs';
import { build } from '../scripts/build-zip.mjs';

const ICONS = ['play', 'star', 'heart', 'bell', 'gift', 'home', 'image', 'list', 'wifi', 'shuffle', 'eye', 'edit', 'charge', 'gps', 'settings', 'audio', 'bulb'];
const PERMISSIONS = ['led', 'wifi', 'mesh', 'ble', 'lamps', 'items', 'profile', 'quest', 'http', 'rpc', 'mail', 'background', 'files', 'inventory', 'gossip'];
const lua = appFiles().filter((f) => f.path.endsWith('.lua'));

describe('app.json', () => {
  const m = manifest();

  it('has what the store asks for, in the form it asks for', () => {
    assert.match(m.id, /^[a-z0-9-]{3,24}$/);
    assert.ok(m.name.length >= 1 && m.name.length <= 20);
    assert.match(m.version, /^\d+\.\d+\.\d+$/);
    assert.match(m.author, /^@\w+$/);
    // The badge keeps 80 bytes of a summary, 24 of an author, 16 of a version (lua_pkg.h); app.json itself at most 2048.
    assert.ok(m.summary.length > 10 && Buffer.byteLength(m.summary) <= 80);
    assert.ok(Buffer.byteLength(m.author) <= 24 && Buffer.byteLength(m.version) <= 16);
    assert.ok(appFiles().find((f) => f.path === 'app.json').bytes.length <= 2048);
    assert.ok(ICONS.includes(m.icon));
    assert.match(m.accent, /^[0-9A-Fa-f]{6}$/);
    assert.ok(['games', 'tools', 'social', 'quests', 'demos'].includes(m.category));
    // The fields the store fills in itself are not the author's to set.
    for (const k of ['files', 'filesSize', 'temp', 'expires', 'code']) assert.equal(k in m, false, k);
    assert.deepEqual(Object.keys(m).sort(), ['accent', 'author', 'category', 'hosts', 'icon', 'id', 'name', 'permissions', 'summary', 'version']);
  });

  it('asks for the one permission it uses and names the one host it calls', () => {
    assert.deepEqual(m.permissions, ['http']);
    for (const p of m.permissions) assert.ok(PERMISSIONS.includes(p));
    assert.deepEqual(m.hosts, ['solume.fun']);
    for (const h of m.hosts) assert.match(h, /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/);
    // The id is the one the API knows the app by (the X-Badge-App header of its requests).
    assert.match(readFileSync(join(REPO_DIR, 'src', 'shared', 'badge.ts'), 'utf8'), new RegExp(`BADGE_APP_ID = '${m.id}'`));
  });

  it('the code calls no other host and uses no other module than its permission allows', () => {
    const source = lua.map((f) => f.text.replace(/--[^\n]*/g, '')).join('\n');
    const urls = [...source.matchAll(/https:\/\/([a-z0-9.-]+)/g)].map((u) => u[1]);
    // solume.fun is called; gmgn.ai and app.meteora.ag only appear inside QR codes for a phone to open.
    assert.deepEqual([...new Set(urls)].sort(), ['app.meteora.ag', 'gmgn.ai']);
    assert.match(source, /A\.HOST = "solume\.fun"/);
    assert.match(source, /A\.BASE = "https:\/\/" \.\. A\.HOST \.\. "\/api\/badge\/v1"/);
    for (const module of ['led', 'wifi', 'mesh', 'ble', 'lamps', 'items', 'profile', 'quest', 'rpc', 'ws']) assert.doesNotMatch(source, new RegExp(`\\b${module}\\.[a-z_]+\\(`), `uses ${module} without its permission`);
    assert.doesNotMatch(source, /http\.(post|request)\(/, 'the app only reads');
  });
});

describe('files', () => {
  const files = appFiles();

  it('are inside the package limits', () => {
    const paths = files.map((f) => f.path);
    assert.ok(paths.includes('main.lua') && paths.includes('app.json'));
    const bundled = files.filter((f) => f.path !== 'main.lua' && f.path !== 'app.json');
    assert.ok(bundled.length <= 64);
    assert.ok(files.find((f) => f.path === 'main.lua').bytes.length <= 64 * 1024);
    let total = 0;
    for (const f of bundled) {
      const size = f.bytes.length;
      total += size;
      assert.ok(size <= 256 * 1024, f.path);
      assert.match(f.path, /^[a-z0-9_.\-/]{1,64}$/, f.path);
      assert.ok(f.path.split('/').length <= 4, f.path);
      for (const part of f.path.split('/')) assert.ok(!part.startsWith('.') && !part.endsWith('.'), f.path);
      assert.match(f.path, /\.(lua|png)$/, `${f.path}: Lua and the splash pictures are all the app carries`);
    }
    assert.ok(total <= 1024 * 1024);
    // Light enough that a launch is not felt: under 100 KB of Lua and pictures together.
    assert.ok(total < 100 * 1024, String(total));
  });

  it('the splash pictures are PNGs a badge can decode and place: small, with a palette, not interlaced, centred', () => {
    const splash = lua.find((f) => f.path === 'lib/splash.lua').text;
    const art = files.filter((f) => f.path.startsWith('art/'));
    assert.deepEqual(art.map((f) => f.path), ['art/logo.png', 'art/wordmark.png']);
    const placed = {};
    for (const f of art) {
      const b = f.bytes;
      assert.deepEqual([...b.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], f.path);
      assert.equal(b.subarray(12, 16).toString('latin1'), 'IHDR');
      const [w, h, depth, colour, interlace] = [b.readUInt32BE(16), b.readUInt32BE(20), b[24], b[25], b[28]];
      assert.ok(w <= 320 && h <= 218, `${f.path}: ${w} x ${h} fits the screen`);
      // Colour type 3 is a palette: one byte a pixel to unpack on the badge instead of four, and a few KB on the card.
      assert.deepEqual([depth, colour, interlace], [8, 3, 0], f.path);
      assert.ok(b.includes('tRNS'), `${f.path}: the surround is see-through, so the screen's own navy shows there`);
      assert.ok(b.length <= 8 * 1024, `${f.path}: ${b.length} bytes`);
      // 2 bytes a pixel of the app's heap while it is shown.
      assert.ok(w * h * 2 <= 32 * 1024, f.path);
      const at = new RegExp(`path = "${f.path}", x = (\\d+), y = (\\d+)`).exec(splash);
      assert.ok(at, `${f.path} is placed by lib/splash.lua`);
      assert.equal(Number(at[1]), Math.round((320 - w) / 2), `${f.path} is centred`);
      placed[f.path] = { y: Number(at[2]), h };
    }
    // The symbol above the wordmark, and the pair centred in the 218 px of the app area.
    const [logo, word] = [placed['art/logo.png'], placed['art/wordmark.png']];
    assert.ok(word.y >= logo.y + logo.h + 8);
    assert.ok(Math.abs(logo.y - (218 - (word.y + word.h))) <= 2, 'as much room above as below');
  });

  it('every module that is required exists, and every module is required', () => {
    const required = new Set(lua.flatMap((f) => [...f.text.matchAll(/require\("([^"]+)"\)/g)].map((m) => `${m[1].replaceAll('.', '/')}.lua`)));
    const modules = lua.map((f) => f.path).filter((p) => p !== 'main.lua');
    assert.deepEqual([...required].sort(), modules.sort());
  });

  it('are text the badge can show: ASCII, but for the one bullet its fonts have (written as an escape)', () => {
    for (const f of lua) assert.doesNotMatch(f.text, /[^\t\n\x20-\x7e]/, f.path);
  });
});

describe('Lua the badge compiles (5.5; the tests run 5.4)', () => {
  /**
   * Names that are a for-loop variable somewhere in the file and are assigned to somewhere in it. Coarse on purpose
   * (it does not follow scopes): a file simply never reuses a loop variable's name for something it assigns.
   */
  function loopVariablesAssigned(text) {
    const names = new Set();
    for (const m of text.matchAll(/\bfor\s+([A-Za-z_][\w\s,]*?)\s+(?:=|in)\s/g)) for (const n of m[1].split(',')) names.add(n.trim());
    names.delete('_');
    const body = text.replace(/\bfor\s+[^\n]*?\bdo\b/g, 'for do').replace(/\blocal\s+[^\n]*/g, '');
    // A statement that starts by assigning the name: at the start of a line, or after "then", "do", "else" or ";".
    return [...names].filter((name) => new RegExp(`(^|\\bthen\\s|\\bdo\\s|\\belse\\s|;)\\s*${name}\\s*(,[^=\\n]*)?=[^=]`, 'm').test(body));
  }

  it('never assigns to a for-loop variable (read-only in Lua 5.5)', () => {
    assert.deepEqual(loopVariablesAssigned('for i = 1, 3 do i = i + 1 end'), ['i']);
    assert.deepEqual(loopVariablesAssigned('for k, v in pairs(t) do\n  if v then v = 1 end\nend'), ['v']);
    assert.deepEqual(loopVariablesAssigned('for i = 1, 3 do local j = i; t[i] = j; if i == 2 then n = i end end'), []);
    for (const f of lua) assert.deepEqual(loopVariablesAssigned(f.text), [], f.path);
  });

  it('does not use "global" as a name, nor what the badge removes (io, os, debug, package, load, dofile, collectgarbage)', () => {
    for (const f of lua) {
      const code = f.text.replace(/--[^\n]*/g, '').replace(/"(?:[^"\\\n]|\\.)*"/g, '""');
      assert.doesNotMatch(code, /\bglobal\b/, f.path);
      assert.doesNotMatch(code, /\b(io|os|debug|package)\.[a-z]/, f.path);
      // The globals, not the app's own fields of the same name (app.load reads the settings).
      assert.doesNotMatch(code, /(?<![.:\w])(load|loadfile|dofile|loadstring|collectgarbage|warn)\s*\(/, f.path);
    }
  });

  // Money is a float on the badge, and "%d" refuses a float that is not a whole 32-bit number.
  it('uses "%d" only for the app\'s own whole numbers (offsets and counts)', () => {
    const uses = lua.flatMap((f) => [...f.text.matchAll(/[^\n]*%d[^\n]*/g)].map((m) => `${f.path}: ${m[0].trim()}`)).filter((l) => /format\(/.test(l));
    for (const line of uses) assert.match(line, /o=%d&n=%d|%d-%d\/%d/, line);
  });
});

describe('the upload ZIP', () => {
  it('is the app folder, at the root of the archive, byte for byte, and builds the same every time', () => {
    const a = build();
    const b = build();
    assert.equal(a.sha256, b.sha256);
    assert.match(a.out.replaceAll('\\', '/'), /badge\/dist\/solume-badge-\d+\.\d+\.\d+\.zip$/);
    // Read the archive back with nothing but the format: local headers in order, each entry inflated and compared.
    const z = a.archive;
    const entries = [];
    let at = 0;
    while (z.readUInt32LE(at) === 0x04034b50) {
      const method = z.readUInt16LE(at + 8);
      const size = z.readUInt32LE(at + 18);
      const nameLen = z.readUInt16LE(at + 26);
      const extraLen = z.readUInt16LE(at + 28);
      const name = z.subarray(at + 30, at + 30 + nameLen).toString('utf8');
      const data = z.subarray(at + 30 + nameLen + extraLen, at + 30 + nameLen + extraLen + size);
      assert.equal(method, 8);
      entries.push({ path: name, bytes: inflateRawSync(data) });
      at += 30 + nameLen + extraLen + size;
    }
    assert.equal(z.readUInt32LE(at), 0x02014b50, 'the central directory follows the last file');
    const files = appFiles();
    assert.deepEqual(entries.map((e) => e.path), files.map((f) => f.path));
    for (const [i, e] of entries.entries()) assert.ok(e.bytes.equals(files[i].bytes), `${e.path}: the bytes of the app folder`);
    assert.deepEqual(entries.map((e) => e.path), ['app.json', 'art/logo.png', 'art/wordmark.png', 'lib/api.lua', 'lib/app.lua', 'lib/asset.lua', 'lib/fmt.lua', 'lib/kit.lua', 'lib/markets.lua', 'lib/menu.lua', 'lib/pool.lua', 'lib/qr.lua', 'lib/splash.lua', 'lib/theme.lua', 'main.lua']);
    for (const e of entries) if (/\.(lua|json)$/.test(e.path)) assert.ok(!e.bytes.includes(13), `${e.path}: LF line endings`);
    assert.ok(z.length < 100 * 1024);
  });

  it('an independent unzip reads it too, when one is at hand', (t) => {
    const { archive } = build();
    let listing;
    try {
      listing = execFileSync('python', ['-c', 'import sys,zipfile,io; z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); assert z.testzip() is None; print("\\n".join(sorted(z.namelist())))'], { input: archive, encoding: 'utf8' });
    } catch {
      return t.skip('no python on this machine');
    }
    assert.deepEqual(listing.trim().split(/\r?\n/), appFiles().map((f) => f.path).sort());
  });

  it('carries no test or tooling file', () => {
    // The emulator shim and probe (tests/emulator) live outside the app folder.
    for (const f of build().files) assert.doesNotMatch(f.path, /test|sim|harness|fixture|\.mjs$|\.md$/);
    assert.ok(BADGE_DIR.length > 0);
  });
});
