#!/usr/bin/env node
/**
 * One-command local development: applies local D1 migrations, starts the
 * Vite dev server (React + Worker in workerd) and the Cron Trigger emulator.
 *   npm run dev:all
 */
import { spawn, spawnSync } from 'node:child_process';

const win = process.platform === 'win32';
const run = (cmd, args) => spawn(cmd, args, { stdio: 'inherit', shell: win });

const migrate = spawnSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'solume', '--local'], { stdio: 'inherit', shell: win });
if (migrate.status !== 0) process.exit(migrate.status ?? 1);

const vite = run('npx', ['vite', 'dev', '--port', '5173', '--strictPort']);
// Give the dev server a moment before the first scheduled tick.
const cron = setTimeout(() => children.push(run('node', ['scripts/local-cron.mjs'])), 8000);
const children = [vite];

const stop = () => {
  clearTimeout(cron);
  for (const c of children) c.kill();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
vite.on('exit', (code) => {
  for (const c of children) c.kill();
  process.exit(code ?? 0);
});
