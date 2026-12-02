/**
 * Text widths. A label wider than its column wraps onto a second line on a badge, so the app measures 12 px text
 * before showing it (lib/fmt.lua textw) and the layout checks measure every label (harness.mjs textWidth). Both use the
 * advance of each glyph in whole pixels — LVGL rounds each glyph's advance, (adv_w + 8) >> 4 — as listed in
 * tests/fixtures/badge-glyph-widths.json, which was also measured on the official emulator (Solana OS 2.5.1).
 *
 * The first test always runs. The second compares the fixture with a firmware checkout's font tables:
 *
 *   SOLANA_OS_DIR=/path/to/solana-os npm run test:badge
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { GLYPHS, launch, textWidth } from './harness.mjs';

const dir = process.env.SOLANA_OS_DIR;
const assets = dir ? join(dir, 'main', 'assets') : '';
const skip = !dir || !existsSync(join(assets, 'sol_mono_12.c')) ? 'set SOLANA_OS_DIR to a solana-os checkout to compare with the firmware fonts' : false;
const CHARS = [...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)), '•'];

/** Advance in whole pixels of each printable ASCII character and the bullet, from an LVGL font source file. */
function advances(file) {
  const source = readFileSync(join(assets, file), 'utf8');
  // Glyph ids index this table (glyph 0 is reserved); the character maps below say which glyph a code point is.
  const adv = [...source.matchAll(/\.adv_w = (\d+)/g)].map((m) => Number(m[1]));
  const lists = new Map([...source.matchAll(/static const uint16_t (unicode_list_\d+)\[\] = \{([^}]*)\}/g)].map((m) => [m[1], m[2].split(',').map((x) => x.trim()).filter(Boolean).map(Number)]));
  const glyph = new Map();
  for (const m of source.matchAll(/\.range_start = (\d+), \.range_length = (\d+), \.glyph_id_start = (\d+),\s*\.unicode_list = (\w+), \.glyph_id_ofs_list = (\w+), \.list_length = \d+, \.type = LV_FONT_FMT_TXT_CMAP_(\w+)/g)) {
    const [start, length, first] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[6] === 'FORMAT0_TINY') for (let i = 0; i < length; i++) glyph.set(start + i, first + i);
    else if (m[6] === 'SPARSE_TINY') lists.get(m[4]).forEach((offset, i) => glyph.set(start + offset, first + i));
    else assert.fail(`${file}: a character map of a kind this test does not read (${m[6]})`);
  }
  // Solana OS 2.2.0 had 0x20..0x7E, the degree sign and the bullet (98 glyphs); 2.5.1 adds Latin-1 and Latin Extended-A.
  const out = {};
  for (const c of CHARS) {
    const id = glyph.get(c.codePointAt(0));
    assert.ok(id !== undefined && adv[id] !== undefined, `${file}: no glyph for "${c}"`);
    out[c] = (adv[id] + 8) >> 4;
  }
  return out;
}

describe('text widths', () => {
  it('the app measures 12 px text exactly as the badge draws it, character by character', async () => {
    const badge = await launch({ boot: false });
    const got = await badge.measure([...CHARS, 'SOLUME', 'Loading Solume markets...', '$12,345.68', 'Bin 20 • 0.20%']);
    CHARS.forEach((c, i) => assert.equal(got[i], GLYPHS[12][c], `"${c}"`));
    assert.deepEqual(got.slice(CHARS.length), ['SOLUME', 'Loading Solume markets...', '$12,345.68', 'Bin 20 • 0.20%'].map((s) => textWidth(s, 12)));
    // A character outside the table counts as the widest (the app shows none: text from the API is made ASCII first,
    // lib/api.lua, and the bullet is the only other character it writes itself).
    assert.deepEqual(await badge.measure(['é', 'Ж']), [9, 9]);
    badge.close();
  });

  it('the widths are the firmware fonts\' own', { skip }, () => {
    for (const [size, file] of [[12, 'sol_mono_12.c'], [14, 'sol_font_14.c'], [20, 'sol_font_20.c'], [32, 'sol_font_32.c']]) {
      assert.deepEqual(GLYPHS[size], advances(file), file);
    }
  });
});
