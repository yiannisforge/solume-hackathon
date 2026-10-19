#!/usr/bin/env node
/**
 * Operator maintenance for manual verification overrides. Runs SQL through
 * `wrangler d1 execute` (your own Cloudflare credentials) — there is no public
 * mutation endpoint. Defaults to the LOCAL database; pass --remote for production.
 *
 *   node scripts/maintenance.mjs review-candidate <mint> [--note="..."]
 *   node scripts/maintenance.mjs reject-candidate <mint> [--note="..."]
 *   node scripts/maintenance.mjs add-evidence <mint> --source=<id> --reference=<https-url> [--type=third_party] [--note="..."]
 *   node scripts/maintenance.mjs verify <mint> --reference=<https-url> --issuer="Issuer Name" [--type=stock] [--note="..."]
 *   node scripts/maintenance.mjs reject-asset <mint> --note="why"
 *   node scripts/maintenance.mjs show <mint>
 *
 * `verify` records a manual_verification evidence row (required by the policy)
 * and admits the mint; automatic sources remain the primary mechanism.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const [command, mint, ...rest] = process.argv.slice(2);
const opts = Object.fromEntries(
  rest.map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : true];
  }),
);

const MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ASSET_TYPES = ['stock', 'etf', 'private_equity', 'commodity', 'treasury', 'government_bond', 'corporate_bond', 'fund', 'private_credit', 'other'];

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}
if (!command) fail('missing command (see header of scripts/maintenance.mjs)');
if (!mint || !MINT.test(mint)) fail('a valid base58 mint address is required');

/** SQL string literal with quotes escaped and length capped. */
const lit = (v, max = 300) => (v === undefined || v === null || v === true ? 'NULL' : `'${String(v).slice(0, max).replace(/'/g, "''")}'`);
const httpsRef = (v) => {
  if (v === undefined) return undefined;
  if (!/^https:\/\/\S+$/.test(String(v))) fail('--reference must be an https URL');
  return String(v);
};
const now = Date.now();
const note = opts.note;

let sql;
switch (command) {
  case 'show':
    sql = `SELECT mint, symbol, name, issuer, verification_status, status_override FROM assets WHERE mint = '${mint}';
SELECT mint, symbol, name, status, reason FROM candidate_assets WHERE mint = '${mint}';
SELECT source_id, strength, evidence_type, source_reference, observed_at FROM verification_evidence WHERE asset_mint = '${mint}';`;
    break;
  case 'review-candidate':
  case 'reject-candidate': {
    const status = command === 'review-candidate' ? 'review' : 'rejected';
    sql = `UPDATE candidate_assets SET status = '${status}', status_note = ${lit(note)}, status_changed_at = ${now} WHERE mint = '${mint}';`;
    break;
  }
  case 'add-evidence': {
    const strength = opts.type === 'first_party' ? 'first_party' : 'third_party';
    const sourceType = strength === 'first_party' ? 'issuer_dataset' : 'independent_registry';
    if (!opts.source || !/^[a-z0-9:._-]{2,64}$/i.test(String(opts.source))) fail('--source=<id> is required (letters, digits, :._-)');
    sql = `INSERT INTO verification_evidence (asset_mint, source_id, source_type, strength, evidence_type, source_reference, first_observed_at, observed_at, metadata_json)
VALUES ('${mint}', ${lit(`manual:${opts.source}`, 64)}, '${sourceType}', '${strength}', 'exact_mint_listing', ${lit(httpsRef(opts.reference))}, ${now}, ${now}, ${lit(JSON.stringify({ note: note ?? null, addedBy: 'maintenance-script' }))})
ON CONFLICT (asset_mint, source_id, evidence_type) DO UPDATE SET observed_at = excluded.observed_at, source_reference = excluded.source_reference;`;
    console.log('Evidence recorded; it is applied when the mint is next evaluated (source sync), or use `verify` to admit now.');
    break;
  }
  case 'verify': {
    const ref = httpsRef(opts.reference);
    if (!ref) fail('--reference=<https-url> pointing at the evidence is required');
    if (!opts.issuer) fail('--issuer="Issuer Name" is required');
    const type = opts.type ?? 'other';
    if (!ASSET_TYPES.includes(type)) fail(`--type must be one of ${ASSET_TYPES.join(', ')}`);
    const issuerId = String(opts.issuer).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    sql = `INSERT INTO verification_evidence (asset_mint, source_id, source_type, strength, evidence_type, source_reference, issuer_id, first_observed_at, observed_at, metadata_json)
VALUES ('${mint}', 'manual:operator', 'manual', 'manual', 'manual_verification', ${lit(ref)}, ${lit(issuerId, 48)}, ${now}, ${now}, ${lit(JSON.stringify({ note: note ?? null }))})
ON CONFLICT (asset_mint, source_id, evidence_type) DO UPDATE SET observed_at = excluded.observed_at, source_reference = excluded.source_reference;
INSERT INTO assets (mint, symbol, name, issuer, issuer_id, asset_type, verification_status, verification_source, verification_evidence, first_seen, last_seen, verified_at)
SELECT '${mint}', COALESCE(c.symbol, '?'), COALESCE(c.name, '${mint}'), ${lit(opts.issuer, 80)}, ${lit(issuerId, 48)}, '${type}', 'verified', 'manual:operator',
       ${lit(JSON.stringify({ reason: 'manually verified with recorded evidence', reference: ref }))}, ${now}, ${now}, ${now}
FROM (SELECT 1) LEFT JOIN candidate_assets c ON c.mint = '${mint}'
WHERE 1 ON CONFLICT (mint) DO UPDATE SET verification_status = 'verified', verification_source = 'manual:operator', status_override = NULL, verified_at = ${now};
UPDATE candidate_assets SET status = 'promoted', status_note = 'manually verified', status_changed_at = ${now} WHERE mint = '${mint}';`;
    break;
  }
  case 'reject-asset':
    if (!note) fail('--note="reason" is required');
    sql = `INSERT INTO verification_evidence (asset_mint, source_id, source_type, strength, evidence_type, first_observed_at, observed_at, metadata_json)
VALUES ('${mint}', 'manual:operator', 'manual', 'manual', 'manual_rejection', ${now}, ${now}, ${lit(JSON.stringify({ note }))})
ON CONFLICT (asset_mint, source_id, evidence_type) DO UPDATE SET observed_at = excluded.observed_at;
UPDATE assets SET verification_status = 'rejected', status_override = 'rejected', status_override_reason = ${lit(note)} WHERE mint = '${mint}';
UPDATE candidate_assets SET status = 'rejected', status_note = ${lit(note)}, status_changed_at = ${now} WHERE mint = '${mint}';`;
    break;
  default:
    fail(`unknown command "${command}"`);
}

const target = opts.remote ? '--remote' : '--local';
console.log(`Running against ${target === '--remote' ? 'REMOTE (production)' : 'local'} D1 "solume"...`);
// SQL goes through a temp file so no shell ever interprets it.
const dir = mkdtempSync(join(tmpdir(), 'solume-maint-'));
const file = join(dir, 'maintenance.sql');
writeFileSync(file, sql);
const res = spawnSync('npx', ['wrangler', 'd1', 'execute', 'solume', target, `--file=${file}`, '--yes'], { stdio: 'inherit', shell: process.platform === 'win32' });
rmSync(dir, { recursive: true, force: true });
process.exit(res.status ?? 1);
