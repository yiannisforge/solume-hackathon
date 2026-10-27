#!/usr/bin/env node
/**
 * Generates the installed-app icons (Apple touch icon, PWA icons) from the approved Solume artwork
 * ("Gradient S-Ribbon Candlestick Logo.png": the all-candlestick mark on its own near-black background).
 *
 * The mark is centred on a square crop of the original so the background stays the artwork's own uniform
 * colour (no seams, no transparency — iOS fills transparent areas with white). "any" icons keep the mark at
 * ~72 % of the icon height; "maskable" icons at ~58 % so Android's circular / squircle masks never clip it.
 * No rounded corners are pre-rendered: iOS and Android apply their own masks.
 *
 * Usage: node scripts/app-icons.mjs   (writes into public/)
 */
import { readFileSync, writeFileSync } from 'node:fs';
import sharp from 'sharp';

const SOURCE = 'Gradient S-Ribbon Candlestick Logo.png';
const OUT = {
  'public/apple-touch-icon.png': { size: 180, share: 0.72 },
  'public/icons/app-192.png': { size: 192, share: 0.72 },
  'public/icons/app-512.png': { size: 512, share: 0.72 },
  'public/icons/app-maskable-192.png': { size: 192, share: 0.58 },
  'public/icons/app-maskable-512.png': { size: 512, share: 0.58 },
};

async function contentBox(buffer) {
  const { data, info } = await sharp(buffer).raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => data.subarray((y * info.width + x) * info.channels, (y * info.width + x) * info.channels + 3);
  const bg = px(0, 0);
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const p = px(x, y);
      if (Math.abs(p[0] - bg[0]) + Math.abs(p[1] - bg[1]) + Math.abs(p[2] - bg[2]) > 40) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  return { minX, minY, maxX, maxY, width: info.width, height: info.height, bg: Array.from(bg) };
}

const source = readFileSync(SOURCE);
const box = await contentBox(source);
const markW = box.maxX - box.minX + 1;
const markH = box.maxY - box.minY + 1;
const cx = (box.minX + box.maxX) / 2;
const cy = (box.minY + box.maxY) / 2;
console.log(`source ${box.width}×${box.height}, background rgb(${box.bg.join(',')}), mark ${markW}×${markH} centred at ${cx},${cy}`);

for (const [file, { size, share }] of Object.entries(OUT)) {
  // Square crop whose side makes the mark `share` of the icon height, clamped to the artwork.
  const side = Math.min(box.width, box.height, Math.round(Math.max(markH, markW) / share));
  const left = Math.max(0, Math.min(box.width - side, Math.round(cx - side / 2)));
  const top = Math.max(0, Math.min(box.height - side, Math.round(cy - side / 2)));
  const png = await sharp(source)
    .extract({ left, top, width: side, height: side })
    .resize(size, size, { kernel: 'lanczos3' })
    .flatten({ background: { r: box.bg[0], g: box.bg[1], b: box.bg[2] } })
    .removeAlpha()
    .png({ compressionLevel: 9 })
    .toBuffer();
  writeFileSync(file, png);
  console.log(`${file}: ${size}×${size} (crop ${side}px at ${left},${top}; mark ≈ ${Math.round((markH / side) * 100)} % of height)`);
}
