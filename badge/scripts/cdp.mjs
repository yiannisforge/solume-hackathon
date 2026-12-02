/**
 * A small Chrome DevTools Protocol client for a headless Edge or Chrome, with nothing to install: Node 22+ has
 * WebSocket and fetch. Used by emulator.mjs to drive the official Solana OS emulator page.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';

const BROWSERS = [
  process.env.BADGE_BROWSER,
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/microsoft-edge',
];

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findBrowser() {
  const found = BROWSERS.find((p) => p && existsSync(p));
  if (!found) throw new Error('No Edge or Chrome found: set BADGE_BROWSER to the browser\'s executable');
  return found;
}

/** Start a headless browser with one page. `profile`: a directory for its (throwaway) profile. */
export async function openBrowser({ profile, port = 9333, width = 1280, height = 900 }) {
  mkdirSync(profile, { recursive: true });
  const proc = spawn(findBrowser(), ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, `--window-size=${width},${height}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let targets;
  for (let i = 0; i < 150 && !targets; i++) {
    try {
      targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    } catch {
      await sleep(200);
    }
  }
  if (!targets) {
    proc.kill();
    throw new Error('the browser did not start');
  }
  const ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('cannot reach the browser'));
  });
  let next = 1;
  const waiting = new Map();
  const listeners = [];
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && waiting.has(msg.id)) {
      const { resolve, reject } = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} ${msg.error.data ?? ''}`));
      else resolve(msg.result);
    } else if (msg.method) for (const l of listeners) l(msg);
  };
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  const page = {
    send,
    on: (fn) => listeners.push(fn),
    /** Evaluate an expression in the page (a promise is awaited) and return its value (JSON). */
    async eval(expression) {
      const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(`in the page: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result.value;
    },
    async close() {
      try {
        await send('Browser.close');
      } catch {
        /* already gone */
      }
      proc.kill();
    },
  };
  await send('Page.enable');
  await send('Runtime.enable');
  return page;
}
