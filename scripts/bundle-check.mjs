#!/usr/bin/env node
/**
 * Client-bundle check after `npm run build`: the browser bundle must contain no secret or key name and no source maps
 * may be emitted. Nothing that is uploaded may carry a local secret either: no .dev.vars/.env file among the static
 * assets (every file there is served publicly), and no value from the local .dev.vars inside the assets or the Worker
 * bundle. (The build's own copy, dist/<worker>/.dev.vars, is for `vite preview` only and is not uploaded: Wrangler
 * uploads the Worker's .js modules and the assets directory.) With --strict (npm run check:release, the public-launch gate) the legal operator's identity must
 * also be published on the policy pages (src/frontend/lib/operator.ts: identityPublished). `npm run check` and CI
 * use the plain check. Usage: node scripts/bundle-check.mjs [--strict]   (exit 1 on failure)
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

const DIST = 'dist/client';
const SECRET_NAMES = ['ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'APCA-API-KEY-ID', 'APCA-API-SECRET-KEY', 'JUPITER_API_KEY', 'TOKENS_XYZ_API_KEY', 'GMGN_API_KEY', 'COINGECKO_API_KEY', 'x-cg-pro-api-key', 'x_cg_pro_api_key', 'HELIUS_API_KEY', 'SOLANA_RPC_URL', 'x-api-key', 'api-key=', 'sk_live_', 'sk_test_', 'helius-rpc.com'];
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
// Local secret files and values (a value is never printed).
const secretFiles = files.filter((f) => /^\.(dev\.vars|env)(\.|$)/.test(basename(f)));
if (secretFiles.length > 0) fail(`secret file among the static assets (it would be served publicly): ${secretFiles.join(', ')}`);
const localSecrets = existsSync('.dev.vars')
  ? readFileSync('.dev.vars', 'utf8')
      .split(/\r?\n/)
      .map((line) => /^\s*([A-Z0-9_]+)\s*=\s*"?([^"#\s]+)"?/.exec(line))
      .filter((m) => m && SECRET_NAMES.includes(m[1]) && m[2].length >= 8)
      .map((m) => ({ name: m[1], value: m[2] }))
  : [];
let uploaded = files;
try {
  const workerModules = readdirSync('dist')
    .filter((d) => d !== 'client' && statSync(join('dist', d)).isDirectory())
    .flatMap((d) => walk(join('dist', d)))
    .filter((f) => /\.(js|mjs)$/.test(f));
  uploaded = [...files, ...workerModules];
} catch {
  // dist holds only the client: nothing more to scan
}
for (const f of localSecrets.length > 0 ? uploaded : []) {
  const body = readFileSync(f, 'latin1');
  for (const { name, value } of localSecrets) if (body.includes(value)) fail(`${f} contains the local value of ${name}`);
}
const identityPublished = /identityPublished:\s*true\b/.test(readFileSync(OPERATOR_FILE, 'utf8'));
if (strict && !identityPublished) fail(`${OPERATOR_FILE}: the legal operator's identity is not published on the policy pages (identityPublished: false) — see README "Open items since the public launch"`);
if (!strict && !identityPublished) console.warn('note: operator identity not published on the policy pages (identityPublished: false); --strict fails until it is');
console.log(failures === 0 ? `ok   ${text.length} client files checked, no secret names, no source maps, no local secret file or value in ${uploaded.length} uploaded files${strict ? ', operator identity published' : ''}` : `${failures} failure(s)`);
process.exit(failures === 0 ? 0 : 1);
