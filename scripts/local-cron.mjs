#!/usr/bin/env node
/**
 * Local Cron Trigger emulator for development.
 *
 * `vite dev` (and `wrangler dev`) do not fire Cron Triggers on their own. This
 * script reads the cron expressions from wrangler.jsonc and, at the top of
 * every UTC minute, invokes the matching ones on the local dev server through
 * the scheduled-handler route — exactly as Cloudflare would in production.
 *
 *   npm run dev            # terminal 1 (or: npm run dev:all for both at once)
 *   npm run cron:local     # terminal 2
 *
 * Options: --url=http://localhost:5173  --once  --cron="* * * * *"
 */
import { readFileSync } from 'node:fs';

const args = Object.fromEntries(
  process.argv.slice(2).map((a) => {
    const [k, ...v] = a.replace(/^--/, '').split('=');
    return [k, v.length ? v.join('=') : true];
  }),
);
const base = String(args.url ?? process.env.SOLUME_DEV_URL ?? 'http://localhost:5173');

/** Remove // and /* *\/ comments outside strings, then trailing commas. */
function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') out += text[++i] ?? '';
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (c === '/' && text[i + 1] === '*') {
      i = text.indexOf('*/', i + 2) + 1;
    } else out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

function readCrons() {
  return parseJsonc(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')).triggers.crons;
}

function fieldMatches(field, value) {
  return field.split(',').some((part) => {
    const [range, stepRaw] = part.split('/');
    const step = stepRaw ? Number(stepRaw) : 1;
    let lo;
    let hi;
    if (range === '*') [lo, hi] = [0, 59];
    else if (range.includes('-')) [lo, hi] = range.split('-').map(Number);
    else [lo, hi] = [Number(range), stepRaw ? 59 : Number(range)];
    return value >= lo && value <= hi && (value - lo) % step === 0;
  });
}

function matches(cron, d) {
  const [min, hour, dom, mon, dow] = cron.split(/\s+/);
  return (
    fieldMatches(min, d.getUTCMinutes()) &&
    fieldMatches(hour, d.getUTCHours()) &&
    fieldMatches(dom, d.getUTCDate()) &&
    fieldMatches(mon, d.getUTCMonth() + 1) &&
    fieldMatches(dow, d.getUTCDay())
  );
}

async function fire(cron) {
  const started = Date.now();
  try {
    const res = await fetch(`${base}/cdn-cgi/local/scheduled?cron=${encodeURIComponent(cron)}&format=json`);
    const body = await res.text();
    console.log(`${new Date().toISOString()}  ${cron.padEnd(20)}  ${res.status}  ${Date.now() - started}ms  ${body.slice(0, 80)}`);
  } catch (err) {
    // Long-running jobs can outlive the HTTP request; the job itself keeps running in the dev server.
    console.error(`${new Date().toISOString()}  ${cron}  request ended: ${err.message} after ${Date.now() - started}ms (is the dev server running at ${base}?)`);
  }
}

/** Fire every matching cron without waiting: long jobs (reconcile) must not delay the next minute. */
function tick() {
  const now = new Date();
  for (const cron of readCrons().filter((c) => matches(c, now))) void fire(cron);
}

if (args.cron) {
  await fire(String(args.cron));
} else if (args.once) {
  tick();
} else {
  console.log(`Emulating Cron Triggers against ${base} (UTC). Ctrl+C to stop.`);
  const loop = () => {
    tick();
    setTimeout(loop, 60_000 - (Date.now() % 60_000) + 200);
  };
  setTimeout(loop, 60_000 - (Date.now() % 60_000) + 200);
}
