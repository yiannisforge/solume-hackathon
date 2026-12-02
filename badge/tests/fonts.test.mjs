/**
 * The app cuts text to fit by an estimate of its width (lib/fmt.lua textw), and the layout checks use upper bounds for
 * the larger sizes (harness.mjs). Both must never be smaller than the badge's real glyphs, or text would wrap on a
 * badge that fits here. This test compares them with the firmware's own font tables.
 *
 * It needs a checkout of https://github.com/solana-foundation/solana-os and is skipped without one:
 *
 *   SOLANA_OS_DIR=/path/to/solana-os npm run test:badge
 */
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { launch, wideWidth } from './harness.mjs';

const dir = process.env.SOLANA_OS_DIR;
const assets = dir ? join(dir, 'main', 'assets') : '';
const skip = !dir || !existsSync(join(assets, 'sol_mono_12.c')) ? 'set SOLANA_OS_DIR to a solana-os checkout to compare with the firmware fonts' : false;

/** Advance width in pixels of each printable ASCII character and the bullet, from an LVGL font source file. */
function advances(file) {
  const adv = [...readFileSync(join(assets, file), 'utf8').matchAll(/\.adv_w = (\d+)/g)].map((m) => Number(m[1]) / 16);
  // Glyph 0 is reserved; 1..95 are 0x20..0x7E; then the degree sign and the bullet.
  assert.equal(adv.length, 98, `${file}: the glyph table changed`);
  const out = new Map();
  for (let i = 0; i < 95; i++) out.set(String.fromCharCode(32 + i), adv[i + 1]);
  out.set('•', adv[97]);
  return out;
}

describe('text widths against the firmware fonts', { skip }, () => {
  it('the 12 px estimate is never narrower than a glyph, and not wastefully wider', async () => {
    const real = advances('sol_mono_12.c');
    const badge = await launch({ boot: false });
    const chars = [...real.keys()];
    // Ten of a character: the estimate in tenths of a pixel.
    const tenths = await badge.measure(chars.map((c) => c.repeat(10)));
    let slack = 0;
    chars.forEach((c, i) => {
      assert.ok(tenths[i] / 10 >= real.get(c), `"${c}": estimated ${tenths[i] / 10}px, the glyph is ${real.get(c)}px`);
      slack += tenths[i] / 10 - real.get(c);
    });
    assert.ok(slack / chars.length < 1, `average over-estimate ${(slack / chars.length).toFixed(2)}px a character`);
    badge.close();
  });

  it('the bounds the layout checks use for 14 px and 20 px text hold for every glyph', () => {
    for (const [size, file] of [[14, 'sol_font_14.c'], [20, 'sol_font_20.c']]) {
      for (const [c, w] of advances(file)) {
        // Ten of a character, so that rounding up to whole pixels does not hide a bound that is too small.
        assert.ok(wideWidth(c.repeat(10), size) >= w * 10, `size ${size} "${c}": bound ${wideWidth(c.repeat(10), size) / 10}px, the glyph is ${w}px`);
      }
    }
  });
});
