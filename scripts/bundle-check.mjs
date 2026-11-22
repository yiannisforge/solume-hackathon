#!/usr/bin/env node
/**
 * Client-bundle check after `npm run build`: the browser bundle must contain no secret or key name and no source maps
 * may be emitted. With --strict (npm run check:release, the public-launch gate) the legal operator's identity must
 * also be published on the policy pages (src/frontend/lib/operator.ts: identityPublished). The private deployment
 * behind Cloudflare Access uses the plain check. Usage: node scripts/bundle-check.mjs [--strict]   (exit 1 on failure)
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIST = 'dist/client';
const SECRET_NAMES = ['ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'APCA-API-KEY-ID', 'APCA-API-SECRET-KEY', 'JUPITER_API_KEY', 'TOKENS_XYZ_API_KEY', 'GMGN_API_KEY', 'HELIUS_API_KEY', 'SOLANA_RPC_URL', 'x-api-key', 'api-key=', 'sk_live_', 'sk_test_', 'helius-rpc.com'];
const OPERATOR_FILE = 'src/frontend/lib/operator.ts';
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
}
const identityPublished = /identityPublished:\s*true\b/.test(readFileSync(OPERATOR_FILE, 'utf8'));
if (strict && !identityPublished) fail(`${OPERATOR_FILE}: the legal operator's identity is not published on the policy pages (identityPublished: false) — required before a public launch, see README "Before a public launch"`);
if (!strict && !identityPublished) console.warn('note: operator identity not published on the policy pages (private deployment only); run with --strict before the public launch');
console.log(failures === 0 ? `ok   ${text.length} client files checked, no secret names, no source maps${strict ? ', operator identity published' : ''}` : `${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
