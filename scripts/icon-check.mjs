#!/usr/bin/env node
/**
 * Brand-asset QA: exact dimensions, fully opaque app icons on their dark navy background (no white border), the symbol
 * centred and occupying a sensible share of each icon; the header assets present; the manifest and index.html references.
 * Usage: node scripts/icon-check.mjs   (exit 1 on any failure)
 */
import { readFileSync } from 'node:fs';
import sharp from 'sharp';

const NAVY = '#070b1e';
const EXPECT = {
  'public/apple-touch-icon.png': { size: 180, share: [0.5, 0.8] },
  'public/icons/app-192.png': { size: 192, share: [0.5, 0.8] },
  'public/icons/app-512.png': { size: 512, share: [0.5, 0.8] },
  // Maskable: the symbol must stay inside the central 80 % safe zone (≤ 0.7 of the height, centred).
  'public/icons/app-maskable-192.png': { size: 192, share: [0.5, 0.7] },
  'public/icons/app-maskable-512.png': { size: 512, share: [0.5, 0.7] },
};
const HEADER = ['public/brand/solume-symbol-32.png', 'public/brand/solume-symbol-64.png', 'public/brand/solume-symbol-128.png', 'public/brand/solume-wordmark-white-40.png', 'public/brand/solume-wordmark-white-80.png'];
let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`);
  if (!ok) failures++;
};

for (const [file, exp] of Object.entries(EXPECT)) {
  const meta = await sharp(file).metadata();
  check(meta.width === exp.size && meta.height === exp.size && meta.format === 'png', `${file}: ${meta.width}×${meta.height} ${meta.format} (expected ${exp.size}×${exp.size} png)`);
  check(!meta.hasAlpha || meta.channels === 3, `${file}: opaque (alpha channel: ${meta.hasAlpha ? 'present' : 'none'})`);
  const { data, info } = await sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const px = (x, y) => Array.from(data.subarray((y * info.width + x) * 4, (y * info.width + x) * 4 + 4));
  const edges = [px(0, 0), px(info.width - 1, 0), px(0, info.height - 1), px(info.width - 1, info.height - 1), px(Math.floor(info.width / 2), 0), px(0, Math.floor(info.height / 2))];
  // The artwork's background is navy with soft blue / violet glows: dark (never light / white), always opaque.
  check(edges.every((p) => p[3] === 255 && p[0] + p[1] + p[2] < 320 && Math.max(p[0], p[1], p[2]) < 200), `${file}: dark opaque edges (corners ${edges.slice(0, 4).map((p) => `rgb(${p.slice(0, 3)})`).join(' ')})`);
  // The symbol: bright and saturated pixels (the ribbons and bars); the glow behind it is dim.
  let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const [r, g, b] = px(x, y);
      const max = Math.max(r, g, b);
      if (max > 200 && max - Math.min(r, g, b) > 90) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const w = maxX - minX + 1;
  const h = maxY - minY + 1;
  const cx = (minX + maxX + 1) / 2 / info.width;
  const cy = (minY + maxY + 1) / 2 / info.height;
  const share = h / info.height;
  check(Math.abs(cx - 0.5) < 0.04 && Math.abs(cy - 0.5) < 0.04, `${file}: symbol centred (centre ${(cx * 100).toFixed(1)}%, ${(cy * 100).toFixed(1)}%)`);
  check(share >= exp.share[0] && share <= exp.share[1], `${file}: symbol ${w}×${h} = ${(share * 100).toFixed(0)}% of height (expected ${exp.share[0] * 100}–${exp.share[1] * 100}%)`);
}
for (const file of HEADER) {
  const meta = await sharp(file).metadata();
  check(meta.format === 'png' && meta.hasAlpha, `${file}: ${meta.width}×${meta.height} transparent png`);
}
const ico = readFileSync('public/favicon.ico');
check(ico.readUInt16LE(2) === 1 && ico.readUInt16LE(4) === 3, `favicon.ico: ${ico.readUInt16LE(4)} entries`);

const manifest = JSON.parse(readFileSync('public/site.webmanifest', 'utf8'));
check(manifest.name === 'Solume' && manifest.short_name === 'Solume' && manifest.display === 'standalone' && manifest.start_url === '/', 'manifest: name / short_name / display / start_url');
check(manifest.background_color === NAVY && manifest.theme_color === NAVY, `manifest: midnight-navy background_color / theme_color (${NAVY})`);
const sizes = manifest.icons.map((i) => `${i.sizes}:${i.purpose}`).sort();
check(JSON.stringify(sizes) === JSON.stringify(['192x192:any', '192x192:maskable', '512x512:any', '512x512:maskable']), `manifest: icons ${sizes.join(', ')}`);
check(manifest.icons.every((i) => Object.keys(EXPECT).includes(`public${i.src}`)), 'manifest: every icon src exists');

const html = readFileSync('index.html', 'utf8');
check(/<link rel="apple-touch-icon" sizes="180x180" href="\/apple-touch-icon\.png[^"]*" \/>/.test(html), 'index.html: apple-touch-icon link');
check(/<link rel="manifest" href="\/site\.webmanifest[^"]*" \/>/.test(html), 'index.html: manifest link');
check(/apple-mobile-web-app-capable" content="yes"/.test(html) && /apple-mobile-web-app-title" content="Solume"/.test(html) && /apple-mobile-web-app-status-bar-style"/.test(html), 'index.html: standalone metadata');
check(/<link rel="icon" href="\/favicon\.ico"/.test(html), 'index.html: favicon link');
check(new RegExp(`<meta name="theme-color" content="${NAVY}" />`).test(html), `index.html: theme-color ${NAVY}`);

if (failures > 0) {
  console.error(`${failures} check(s) failed`);
  process.exit(1);
}
console.log('all brand checks passed');
