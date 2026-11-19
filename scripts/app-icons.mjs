#!/usr/bin/env node
/**
 * Generates every brand image Solume serves from the supplied originals in brand-src/ (never redrawn, only resized):
 *   - brand-src/solume-app-icon.png   the symbol on its midnight-navy background → apple-touch-icon (180) and the PWA
 *                                     icons (192 / 512, "any" and "maskable": the symbol sits inside the safe zone)
 *   - brand-src/solume-symbol.png     the transparent symbol → favicon.ico (16 / 32 / 48 PNG entries) and the header /
 *                                     favicon PNGs at 32 / 64 / 128
 *   - brand-src/solume-lockup.png     symbol + "solume" wordmark (navy on transparent) → the wordmark glyphs alone, in
 *                                     white, for the dark header (40 / 80 px tall)
 *
 * Usage: node scripts/app-icons.mjs   (writes into public/)
 */
import { writeFileSync } from 'node:fs';
import sharp from 'sharp';

const ICON = 'brand-src/solume-app-icon.png';
const SYMBOL = 'brand-src/solume-symbol.png';
const LOCKUP = 'brand-src/solume-lockup.png';

const png = (s) => s.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();

// App icons: the artwork is already square and opaque; resize only.
for (const [file, size] of [
  ['public/apple-touch-icon.png', 180],
  ['public/icons/app-192.png', 192],
  ['public/icons/app-512.png', 512],
  ['public/icons/app-maskable-192.png', 192],
  ['public/icons/app-maskable-512.png', 512],
]) {
  writeFileSync(file, await png(sharp(ICON).resize(size, size, { kernel: 'lanczos3' }).removeAlpha()));
  console.log(`${file}: ${size}×${size}`);
}

// Symbol: trim to its alpha box, pad to a square, resize.
const trimmed = await sharp(SYMBOL).ensureAlpha().trim({ threshold: 8 }).toBuffer({ resolveWithObject: true });
const side = Math.max(trimmed.info.width, trimmed.info.height);
const squareBuf = await sharp(trimmed.data)
  .extend({
    top: Math.floor((side - trimmed.info.height) / 2),
    bottom: Math.ceil((side - trimmed.info.height) / 2),
    left: Math.floor((side - trimmed.info.width) / 2),
    right: Math.ceil((side - trimmed.info.width) / 2),
    background: { r: 0, g: 0, b: 0, alpha: 0 },
  })
  .png()
  .toBuffer();
const symbolAt = (n) => png(sharp(squareBuf).resize(n, n, { kernel: 'lanczos3' }));
for (const n of [32, 64, 128]) {
  writeFileSync(`public/brand/solume-symbol-${n}.png`, await symbolAt(n));
  console.log(`public/brand/solume-symbol-${n}.png`);
}
// favicon.ico: an ICO container holding PNG images (every current browser reads PNG entries).
const entries = [];
for (const n of [16, 32, 48]) entries.push({ n, data: await symbolAt(n) });
const header = Buffer.alloc(6 + entries.length * 16);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);
let offset = header.length;
entries.forEach((e, i) => {
  const d = 6 + i * 16;
  header.writeUInt8(e.n, d);
  header.writeUInt8(e.n, d + 1);
  header.writeUInt8(0, d + 2);
  header.writeUInt8(0, d + 3);
  header.writeUInt16LE(1, d + 4);
  header.writeUInt16LE(32, d + 6);
  header.writeUInt32LE(e.data.length, d + 8);
  header.writeUInt32LE(offset, d + 12);
  offset += e.data.length;
});
writeFileSync('public/favicon.ico', Buffer.concat([header, ...entries.map((e) => e.data)]));
console.log('public/favicon.ico: 16 / 32 / 48');

// Wordmark: the "solume" glyphs of the lockup (right of the symbol; the solid-alpha box measured once on the
// 1672 × 941 original), recoloured white with the original anti-aliased alpha. Halo noise below alpha 24 is dropped.
const TEXT_BOX = { left: 530, top: 329, width: 1056, height: 246 };
const soft = await sharp(LOCKUP).extract(TEXT_BOX).ensureAlpha().extractChannel('alpha').raw().toBuffer();
// White pixels carrying the glyph alpha (built as a raw RGBA buffer, so no channel is ever misread).
const rgba = Buffer.alloc(TEXT_BOX.width * TEXT_BOX.height * 4, 255);
for (let i = 0; i < soft.length; i++) rgba[i * 4 + 3] = soft[i] < 24 ? 0 : soft[i];
for (const h of [40, 80]) {
  const w = Math.round((TEXT_BOX.width * h) / TEXT_BOX.height);
  const white = sharp(rgba, { raw: { width: TEXT_BOX.width, height: TEXT_BOX.height, channels: 4 } }).resize(w, h, { kernel: 'lanczos3' });
  writeFileSync(`public/brand/solume-wordmark-white-${h}.png`, await png(white));
  console.log(`public/brand/solume-wordmark-white-${h}.png: ${w}×${h}`);
}
