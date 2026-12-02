/**
 * Builds the App Store upload: badge/dist/solume-badge-<version>.zip with main.lua, app.json, lib/ and art/ at its root (the
 * layout the store's submit page takes: "drop a folder or .zip on it").
 *
 * The archive is reproducible: files in name order, LF line endings whatever the checkout, a fixed timestamp and no
 * platform metadata, so the same sources always give the same bytes (its SHA-256 is printed).
 *
 *   npm run badge:zip
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const BADGE = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(BADGE, 'app');

/** Files that are text (LF line endings in the archive whatever the checkout); anything else goes in as it is. */
const TEXT = /\.(lua|json|txt)$/;

/** The app's files: path with "/" separators, and their bytes. */
export function appFiles(dir = APP, prefix = '') {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...appFiles(full, `${prefix}${name}/`));
    else out.push({ path: `${prefix}${name}`, bytes: TEXT.test(name) ? Buffer.from(readFileSync(full, 'utf8').replace(/\r\n/g, '\n'), 'utf8') : readFileSync(full) });
  }
  return out;
}

// 2026-01-01 00:00:00 in MS-DOS date / time (a ZIP entry needs one; it is not the build time).
const DOS_TIME = 0;
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;

/** A ZIP archive (deflate, UTF-8 names, no extra fields) of `files`. */
export function zip(files) {
  const local = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, 'utf8');
    const data = deflateRawSync(f.bytes, { level: 9 });
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4); // version needed: 2.0 (deflate)
    header.writeUInt16LE(0x0800, 6); // names are UTF-8
    header.writeUInt16LE(8, 8); // deflate
    header.writeUInt16LE(DOS_TIME, 10);
    header.writeUInt16LE(DOS_DATE, 12);
    header.writeUInt32LE(crc32(f.bytes), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(f.bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    header.writeUInt16LE(0, 28);
    local.push(header, name, data);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4); // made by: 2.0, MS-DOS attributes (none set)
    header.copy(entry, 6, 4, 30); // version needed .. extra length
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += 30 + name.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function build() {
  const files = appFiles();
  const manifest = JSON.parse(files.find((f) => f.path === 'app.json').bytes.toString('utf8'));
  const archive = zip(files);
  const out = join(BADGE, 'dist', `solume-badge-${manifest.version}.zip`);
  return { files, manifest, archive, out, sha256: createHash('sha256').update(archive).digest('hex') };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const b = build();
  mkdirSync(dirname(b.out), { recursive: true });
  writeFileSync(b.out, b.archive);
  for (const f of b.files) console.log(`  ${String(f.bytes.length).padStart(6)}  ${f.path}`);
  console.log(`${b.out}\n  ${b.files.length} files, ${b.files.reduce((n, f) => n + f.bytes.length, 0)} bytes of source, ${b.archive.length} bytes zipped\n  sha256 ${b.sha256}`);
}
