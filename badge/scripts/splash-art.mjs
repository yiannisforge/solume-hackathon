#!/usr/bin/env node
/**
 * The splash screen's two pictures, from the brand images the website serves (public/brand, themselves resized from
 * the supplied originals in brand-src/ by scripts/app-icons.mjs) — resized only, never redrawn:
 *
 *   badge/app/art/logo.png       the Solume symbol, 96 x 96
 *   badge/app/art/wordmark.png   the "solume" wordmark in white, 30 px tall
 *
 * A badge draws a PNG pixel either solid or see-through (alpha below half is see-through; nothing is blended), so a
 * soft edge would come out jagged. Each pixel is therefore blended here, over the app's midnight navy, into a solid
 * colour, and only the pixels with (almost) nothing in them stay see-through — the screen's own background shows
 * there, whatever the palette does to the navy. Saved with a palette, not interlaced: small on the card, and a
 * badge needs one byte a pixel to unpack it instead of four.
 *
 * Usage: node badge/scripts/splash-art.mjs   (npm run badge:art)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'badge', 'app', 'art');
/** lib/theme.lua BG. */
const NAVY = [0x07, 0x0b, 0x1e];
/** Alpha (0..255) below which a pixel stays see-through. */
const CLEAR_BELOW = 16;

export const ART = [
  { file: 'logo.png', from: 'public/brand/solume-symbol-128.png', height: 96 },
  { file: 'wordmark.png', from: 'public/brand/solume-wordmark-white-80.png', height: 30 },
];

async function make({ file, from, height }) {
  const { data, info } = await sharp(join(ROOT, from)).ensureAlpha().resize({ height, kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true });
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < CLEAR_BELOW) {
      data.fill(0, i, i + 4);
      continue;
    }
    for (let c = 0; c < 3; c++) data[i + c] = Math.round((data[i + c] * a + NAVY[c] * (255 - a)) / 255);
    data[i + 3] = 255;
  }
  const png = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png({ palette: true, colours: 256, dither: 0, compressionLevel: 9, effort: 10, progressive: false })
    .toBuffer();
  writeFileSync(join(OUT, file), png);
  console.log(`badge/app/art/${file}: ${info.width} x ${info.height}, ${png.length} bytes`);
}

mkdirSync(OUT, { recursive: true });
for (const art of ART) await make(art);
