#!/usr/bin/env node
/**
 * Client-bundle check after `npm run build`: the browser bundle must contain no secret or key name, no source maps
 * must be emitted, and (with --strict, before a public launch) the operator placeholders on the policy pages must
 * have been replaced. Usage: node scripts/bundle-check.mjs [--strict]   (exit 1 on any failure)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIST = 'dist/client';
const SECRET_NAMES = ['ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'APCA-API-KEY-ID', 'APCA-API-SECRET-KEY', 'JUPITER_API_KEY', 'TOKENS_XYZ_API_KEY', 'GMGN_API_KEY', 'HELIUS_API_KEY', 'SOLANA_RPC_URL', 'x-api-key', 'api-key=', 'sk_live_', 'sk_test_', 'helius-rpc.com'];
const PLACEHOLDERS = ['OPERATOR_NAME', 'OPERATOR_ADDRESS', 'CONTACT_EMAIL', 'COMPANY_DETAILS'];
const strict = process.argv.includes('--strict');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

let failures = 0;
const fail = (msg) => {
  failures++;
  console.error(`FAIL ${msg}`);
};
let files;
try {
  files = walk(DIST);
} catch {
  console.error(`FAIL ${DIST} not found: run \`npm run build\` first`);
  process.exit(1);
}
const maps = files.filter((f) => f.endsWith('.map'));
if (maps.length > 0) fail(`source maps emitted: ${maps.join(', ')}`);
const text = files.filter((f) => /\.(js|css|html|json|txt|webmanifest)$/.test(f));
for (const f of text) {
  const body = readFileSync(f, 'utf8');
  for (const name of SECRET_NAMES) if (body.includes(name)) fail(`${f} contains "${name}"`);
  if (strict) for (const ph of PLACEHOLDERS) if (body.includes(ph)) fail(`${f} still carries the placeholder ${ph} (fill src/frontend/lib/operator.ts before launch)`);
}
if (!strict) {
  const left = text.flatMap((f) => PLACEHOLDERS.filter((ph) => readFileSync(f, 'utf8').includes(ph)));
  if (left.length > 0) console.warn(`note: operator placeholders still present (${[...new Set(left)].join(', ')}); run with --strict before the public launch`);
}
console.log(failures === 0 ? `ok   ${text.length} client files checked, no secret names, no source maps${strict ? ', no placeholders' : ''}` : `${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
