#!/usr/bin/env node
/**
 * Build, validate and (dry-run) deploy the HACKATHON PREVIEW worker, and nothing else.
 *
 *   node scripts/preview.mjs check                  validate wrangler.preview.jsonc alone (no build)
 *   node scripts/preview.mjs build                  build with the preview configuration, then validate what was generated
 *   node scripts/preview.mjs dry-run                build, validate, `wrangler deploy --dry-run` (uploads nothing)
 *   node scripts/preview.mjs verify-live <file>     compare `wrangler versions view <id> --name solume-preview --json`
 *                                                   (saved to <file>) with wrangler.preview.jsonc; reads only
 *   node scripts/preview.mjs deploy --confirm=solume-preview
 *                                                   build, validate, dry-run, then deploy. Owner's decision only.
 *
 * Fail-closed: every step stops at the first thing that is not exactly the preview's. The expected identity is
 * written here, not read from the configuration file, so editing that file cannot make production pass.
 * It never runs a D1 migration, never reads or writes a secret, and never touches wrangler.jsonc (production).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = resolve(ROOT, 'wrangler.preview.jsonc');
const REDIRECT = resolve(ROOT, '.wrangler/deploy/config.json');

const EXPECT = {
  name: 'solume-preview',
  d1: { binding: 'DB', database_name: 'solume-preview', database_id: '6b9b8852-38e6-40e4-81b3-06236180956e' },
  durable: [{ name: 'LIVE', class_name: 'LiveMarket' }],
  vars: { ENVIRONMENT: 'preview', EDGE_CACHE: 'off', BADGE_API: 'off', TOKEN_MARKET_PROVIDER: 'coingecko', MARKET_ACTIVITY: 'on', COINGECKO_DAILY_CALLS: '18000' },
  /** The secrets the preview holds (names only; values are never read). A deploy keeps them. */
  secrets: ['ADMIN_TOKEN', 'ALPACA_API_KEY_ID', 'ALPACA_API_SECRET_KEY', 'COINGECKO_API_KEY', 'HELIUS_API_KEY_1'],
};
const PRODUCTION = { name: 'solume', d1: 'b36c3401-58b1-4b07-b692-510e6bf3424a', hosts: ['solume.fun'] };
/** Top-level keys that would bind the worker to something this project does not use: any of them is unexpected. */
const FOREIGN = ['env', 'route', 'routes', 'zone_id', 'custom_domain', 'kv_namespaces', 'r2_buckets', 'services', 'queues', 'hyperdrive', 'vectorize', 'analytics_engine_datasets', 'dispatch_namespaces', 'tail_consumers', 'logpush', 'pipelines', 'workflows', 'secrets_store_secrets', 'mtls_certificates', 'send_email', 'browser', 'ai', 'images'];

const problems = [];
const fail = (msg) => problems.push(msg);
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
function sorted(v) {
  if (Array.isArray(v)) return v.map(sorted);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
  return v;
}
const empty = (v) => v === undefined || v === null || v === false || v === '' || (typeof v === 'object' && Object.values(v).every(empty));

/** JSON with comments and trailing commas, as Wrangler reads it. */
function jsonc(text) {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      const start = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      out += text.slice(start, i + 1);
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The checks every configuration (source or generated) must pass to be the preview's and nothing else's. */
function identity(cfg, label, raw) {
  if (cfg.name !== EXPECT.name) fail(`${label}: worker name is ${JSON.stringify(cfg.name)}, not ${EXPECT.name}`);
  const d1 = cfg.d1_databases ?? [];
  if (d1.length !== 1) fail(`${label}: expected exactly one D1 database, found ${d1.length}`);
  for (const d of d1) {
    for (const k of Object.keys(EXPECT.d1)) if (d[k] !== EXPECT.d1[k]) fail(`${label}: D1 ${k} is ${JSON.stringify(d[k])}, not ${EXPECT.d1[k]}`);
    if (d.preview_database_id && d.preview_database_id !== EXPECT.d1.database_id) fail(`${label}: D1 preview_database_id is not the preview database`);
  }
  const bindings = cfg.durable_objects?.bindings ?? [];
  if (!same(bindings.map((b) => ({ name: b.name, class_name: b.class_name })), EXPECT.durable)) fail(`${label}: Durable Object bindings are ${JSON.stringify(bindings)}, expected ${JSON.stringify(EXPECT.durable)}`);
  for (const b of bindings) if (b.script_name && b.script_name !== EXPECT.name) fail(`${label}: Durable Object binding ${b.name} references another worker (${b.script_name})`);
  for (const [k, v] of Object.entries(EXPECT.vars)) if (cfg.vars?.[k] !== v) fail(`${label}: ${k} is ${JSON.stringify(cfg.vars?.[k])}, not ${JSON.stringify(v)}`);
  if (cfg.workers_dev !== true) fail(`${label}: workers_dev is not true (the preview is served on workers.dev only)`);
  for (const k of FOREIGN) if (!empty(cfg[k])) fail(`${label}: unexpected "${k}" (${JSON.stringify(cfg[k]).slice(0, 120)})`);
  if (raw.includes(PRODUCTION.d1)) fail(`${label}: contains the production D1 database id`);
  // Host names only inside values that route traffic; the public support links in "vars" are not routes.
  const routing = JSON.stringify({ ...cfg, vars: undefined });
  for (const h of PRODUCTION.hosts) if (routing.includes(h)) fail(`${label}: mentions the production host ${h} outside "vars"`);
  for (const s of EXPECT.secrets) if (cfg.vars && s in cfg.vars) fail(`${label}: ${s} is a secret and must not be a plain variable`);
}

function checkSource() {
  if (!existsSync(SOURCE)) { fail('wrangler.preview.jsonc is missing'); return null; }
  const raw = readFileSync(SOURCE, 'utf8');
  const cfg = jsonc(raw);
  identity(cfg, 'wrangler.preview.jsonc', JSON.stringify(cfg));
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(pkg.scripts ?? {})) {
    if (name.startsWith('preview:') && /d1\s+(migrations|execute)|db:migrate|npm run deploy\b|wrangler deploy/.test(cmd)) fail(`package.json script "${name}" must only call scripts/preview.mjs (found: ${cmd})`);
  }
  return cfg;
}

/** A D1 entry without the local migrations folder (a path, rewritten by the build; no migration is ever run here). */
const noDir = (rows) => (rows ?? []).map((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'migrations_dir')));

/** What the build generated must be the preview configuration, field for field, and be what Wrangler would deploy. */
function checkGenerated(source) {
  if (!existsSync(REDIRECT)) { fail('.wrangler/deploy/config.json is missing: the build did not run'); return null; }
  const redirect = JSON.parse(readFileSync(REDIRECT, 'utf8'));
  if (!empty(redirect.auxiliaryWorkers)) fail('the build generated auxiliary workers');
  const path = resolve(dirname(REDIRECT), String(redirect.configPath));
  if (!path.startsWith(resolve(ROOT, 'dist') + sep)) { fail(`the build's redirect points outside dist/: ${path}`); return null; }
  if (!existsSync(path)) { fail(`generated configuration not found at ${path}`); return null; }
  const raw = readFileSync(path, 'utf8');
  const cfg = JSON.parse(raw);
  identity(cfg, 'generated configuration', raw);
  const mustMatch = ['name', 'compatibility_date', 'compatibility_flags', 'workers_dev', 'preview_urls', 'vars', 'd1_databases', 'durable_objects', 'migrations', 'ratelimits', 'triggers', 'observability'];
  for (const k of mustMatch) {
    const g = k === 'd1_databases' ? noDir(cfg[k]) : cfg[k];
    const s = k === 'd1_databases' ? noDir(source[k]) : source[k];
    if (!same(g, s)) fail(`generated "${k}" differs from wrangler.preview.jsonc:\n    generated ${JSON.stringify(g)}\n    intended  ${JSON.stringify(s)}`);
  }
  if (cfg.assets?.not_found_handling !== source.assets?.not_found_handling || !same(cfg.assets?.run_worker_first, source.assets?.run_worker_first)) fail('generated "assets" routing differs from wrangler.preview.jsonc');
  return { path, cfg };
}

function verifyLive(file, source) {
  // PowerShell's `>` writes UTF-16 with a byte-order mark; accept that and UTF-8.
  const bytes = readFileSync(resolve(process.cwd(), file));
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
  const live = JSON.parse(text.slice(text.indexOf('{')));
  const bindings = live?.resources?.bindings;
  if (!Array.isArray(bindings)) { fail('the file is not the output of `wrangler versions view <id> --name solume-preview --json` (no resources.bindings)'); return; }
  console.log(`Live version ${live.id ?? '?'} (#${live.number ?? '?'}), created ${live.metadata?.created_on ?? '?'}`);
  const of = (type) => bindings.filter((b) => b.type === type);
  const liveVars = Object.fromEntries(of('plain_text').map((b) => [b.name, b.text]));
  for (const k of new Set([...Object.keys(liveVars), ...Object.keys(source.vars)])) {
    if (liveVars[k] !== source.vars[k]) fail(`variable ${k}: live ${JSON.stringify(liveVars[k])}, wrangler.preview.jsonc ${JSON.stringify(source.vars[k])}`);
  }
  const secrets = of('secret_text').map((b) => b.name).sort();
  console.log(`Secrets held by the live version (names only): ${secrets.join(', ') || 'none'}`);
  if (!same(secrets, EXPECT.secrets)) fail(`secret names differ: live [${secrets.join(', ')}], expected [${EXPECT.secrets.join(', ')}]`);
  const d1 = of('d1');
  if (d1.length !== 1 || d1[0].name !== EXPECT.d1.binding || (d1[0].id ?? d1[0].database_id) !== EXPECT.d1.database_id) fail(`D1: live ${JSON.stringify(d1)}, expected ${EXPECT.d1.binding} -> ${EXPECT.d1.database_id}`);
  const dos = of('durable_object_namespace');
  if (dos.length !== 1 || dos[0].name !== 'LIVE' || dos[0].class_name !== 'LiveMarket' || (dos[0].script_name && dos[0].script_name !== EXPECT.name)) fail(`Durable Object: live ${JSON.stringify(dos)}, expected LIVE -> LiveMarket of ${EXPECT.name}`);
  else console.log(`Durable Object namespace: ${dos[0].namespace_id ?? '(id not reported)'}`);
  const rl = (rows) => rows.map((r) => ({ name: r.name, namespace_id: String(r.namespace_id), limit: r.simple?.limit, period: r.simple?.period }));
  if (!same(rl(of('ratelimit')).sort((a, b) => a.name.localeCompare(b.name)), rl(source.ratelimits ?? []).sort((a, b) => a.name.localeCompare(b.name)))) fail(`rate limiters: live ${JSON.stringify(rl(of('ratelimit')))}, wrangler.preview.jsonc ${JSON.stringify(rl(source.ratelimits ?? []))}`);
  const known = new Set(['plain_text', 'secret_text', 'd1', 'durable_object_namespace', 'ratelimit', 'assets']);
  for (const b of bindings) if (!known.has(b.type)) fail(`the live version has a binding this configuration would drop: ${b.type} ${b.name}`);
  const rt = live.resources?.script_runtime ?? {};
  if (rt.compatibility_date && rt.compatibility_date !== source.compatibility_date) fail(`compatibility_date: live ${rt.compatibility_date}, wrangler.preview.jsonc ${source.compatibility_date}`);
  if (rt.compatibility_flags && !same([...rt.compatibility_flags].sort(), [...(source.compatibility_flags ?? [])].sort())) fail(`compatibility_flags: live ${JSON.stringify(rt.compatibility_flags)}, wrangler.preview.jsonc ${JSON.stringify(source.compatibility_flags)}`);
  const tag = rt.migration_tag ?? live.resources?.script?.migration_tag ?? live.migration_tag;
  const tags = (source.migrations ?? []).map((m) => m.tag);
  if (tag === undefined) console.log('Migration tag: not reported in this output. Check it with the dry run and the dashboard before deploying.');
  else if (tags[tags.length - 1] !== tag) fail(`Durable Object migration tag: live ${JSON.stringify(tag)}, last in wrangler.preview.jsonc ${JSON.stringify(tags[tags.length - 1])} (a deploy would try to apply a migration)`);
  else console.log(`Migration tag: ${tag} (a deploy applies none)`);
}

function run(script, args, env = {}) {
  const r = spawnSync(process.execPath, [resolve(ROOT, script), ...args], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
  if (r.status !== 0) { console.error(`\nSTOPPED: ${script} ${args.join(' ')} exited with ${r.status}`); process.exit(1); }
}
function stopIfProblems(stage) {
  if (problems.length === 0) return;
  console.error(`\nSTOPPED at ${stage}. Nothing was deployed.\n` + problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}

const [mode, ...rest] = process.argv.slice(2);
if (!['check', 'build', 'dry-run', 'verify-live', 'deploy'].includes(mode)) { console.error('usage: node scripts/preview.mjs check | build | dry-run | verify-live <file> | deploy --confirm=solume-preview'); process.exit(2); }
if (mode === 'deploy' && !rest.includes(`--confirm=${EXPECT.name}`)) { console.error(`deploy needs --confirm=${EXPECT.name}`); process.exit(2); }

const source = checkSource();
stopIfProblems('wrangler.preview.jsonc');
console.log('wrangler.preview.jsonc: is the preview configuration (name, database, Durable Object, environment, no route, no production reference).');
if (mode === 'check') process.exit(0);

if (mode === 'verify-live') {
  if (!rest[0]) { console.error('verify-live needs the file holding `wrangler versions view <id> --name solume-preview --json`'); process.exit(2); }
  verifyLive(rest[0], source);
  stopIfProblems('comparison with the live preview version');
  console.log('The live version and wrangler.preview.jsonc agree on variables, secret names, D1, Durable Object, rate limiters and compatibility.');
  console.log('Not visible in that output, check in the dashboard: cron triggers, observability, workers.dev and preview URL switches.');
  process.exit(0);
}

// The Cloudflare Vite plugin reads this variable in place of wrangler.jsonc; nothing else selects the configuration.
run('node_modules/typescript/bin/tsc', ['-b']);
run('node_modules/vite/bin/vite.js', ['build'], { CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH: SOURCE, CLOUDFLARE_ENV: '' });
const generated = checkGenerated(source);
stopIfProblems('the generated configuration');
console.log(`\nGenerated configuration ${generated.path}: worker ${generated.cfg.name}, D1 ${generated.cfg.d1_databases[0].database_id}, ENVIRONMENT ${generated.cfg.vars.ENVIRONMENT}; identical to wrangler.preview.jsonc.`);
if (mode === 'build') process.exit(0);

// The generated file is named explicitly, so no other configuration can be picked up. No D1 migration is ever run.
const deployArgs = ['deploy', '--config', generated.path];
run('node_modules/wrangler/bin/wrangler.js', [...deployArgs, '--dry-run']);
console.log('\nDry run passed. Nothing was uploaded.');
if (mode === 'dry-run') process.exit(0);

run('node_modules/wrangler/bin/wrangler.js', deployArgs);
