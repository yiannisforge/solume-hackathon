// Capped live validation of the on-chain layer (≤ 30 min): restart recovery, expanded-asset recovery,
// page-1 split availability, RPC usage (keyless endpoints vs the Helius key), audit-found missing swaps.
// usage: ADMIN_TOKEN=... node scripts/onchain-validate.mjs --url=https://<host> [--minutes=20] [--restart] [--expand=<mint>]
// --url is required (there is no default host). ADMIN_TOKEN is sent only with --restart, and only over https
// (plain http is accepted for localhost alone).
// Never prints a key: it only reads the aggregate /api/live/onchain diagnostics.
const USAGE = 'usage: ADMIN_TOKEN=... node scripts/onchain-validate.mjs --url=https://<host> [--minutes=20] [--restart] [--expand=<mint>]';
const fail = (msg) => {
  console.error(`error: ${msg}\n${USAGE}`);
  process.exit(1);
};
const arg = (name, d) => process.argv.find((a) => a.startsWith(`--${name}=`))?.split('=')[1] ?? (process.argv.includes(`--${name}`) ? true : d);
const RESTART = arg('restart', false) === true;
const urlArg = arg('url', null);
if (typeof urlArg !== 'string' || urlArg === '') fail('--url=<base URL of the Solume to validate> is required');
let base = null;
try {
  base = new URL(urlArg);
} catch {
  fail('--url is not a valid URL');
}
if (base.protocol !== 'https:' && base.protocol !== 'http:') fail('--url must be an http(s) URL');
const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname);
if (RESTART && !process.env.ADMIN_TOKEN) fail('ADMIN_TOKEN env var required for --restart');
if (RESTART && base.protocol !== 'https:' && !LOCAL) fail('refusing to send ADMIN_TOKEN over plain http to a host other than localhost: use https');
const HOST = base.origin;
const MINUTES = Math.min(30, Number(arg('minutes', 20)));
const EXPAND = arg('expand', 'MRNAzXzhNcaEXJPibHEn8cd4vyekCDiivTyEwswLUCT');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = async (p) => {
  for (let i = 0; ; i++) {
    try {
      return await (await fetch(HOST + p)).json();
    } catch (e) {
      if (i >= 5) throw e;
      await sleep(3000);
    }
  }
};
const page1 = async (tf) => {
  const r = await get(`/api/assets?timeframe=${tf}&limit=50`);
  const items = r.items.filter((i) => i.split);
  const ok = items.filter((i) => i.split.status === 'ok' || i.split.status === 'none').length;
  return { ok, of: items.length };
};
const snap = async () => {
  const d = await get('/api/live/onchain');
  return { d, s5: await page1('5m'), s1: await page1('1h'), s6: await page1('6h') };
};
const fmt = (s) => `5m ${s.s5.ok}/${s.s5.of} · 1h ${s.s1.ok}/${s.s1.of} · 6h ${s.s6.ok}/${s.s6.of}`;
// RPC endpoints as the diagnostics list them, by name only: the keyed one ("helius", absent when it is off) and the keyless ones.
const endpoints = (d) => (Array.isArray(d.rpcEndpoints) ? d.rpcEndpoints : (d.rpcEndpoints?.endpoints ?? []));
const keyed = (d) => endpoints(d).find((e) => e.name === 'helius') ?? null;
const keyless = (d) => endpoints(d).filter((e) => e.name !== 'helius').reduce((t, e) => ({ ok: t.ok + (e.ok ?? 0), failed: t.failed + (e.failed ?? 0) }), { ok: 0, failed: 0 });
const t0 = Date.now();
const before = await snap();
console.log(`start ${new Date().toISOString()} | uptime ${before.d.object?.uptimeSec}s | tracked ${before.d.tracked} | sockets ${before.d.connections.length} (${before.d.connections.map((c) => c.subs).join('/')} subs) | helius ${keyed(before.d)?.state ?? 'off'}`);
console.log(`page-1 authoritative splits before: ${fmt(before)}`);
let restartAt = null;
let recovered5 = null;
let recovered1 = null;
if (RESTART) {
  if (!process.env.ADMIN_TOKEN) throw new Error('ADMIN_TOKEN env var required for --restart');
  const r = await fetch(`${HOST}/api/admin/live/restart`, { method: 'POST', headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN}` } });
  restartAt = Date.now();
  console.log(`restart requested: HTTP ${r.status}`);
}
let expandAt = null;
let expandOk = null;
let expandPools = [];
let last = before;
while (Date.now() - t0 < MINUTES * 60_000) {
  await sleep(15_000);
  const m = (Date.now() - t0) / 60_000;
  if (!expandAt && m >= (RESTART ? 4 : 1)) {
    const r = await get(`/api/assets/${EXPAND}/pools?timeframe=5m`);
    expandPools = r.pools.filter((p) => (p.family === 'raydium' || p.family === 'orca') && (p.volumes['24h'] ?? 0) > 0).map((p) => p.address);
    expandAt = Date.now();
    console.log(`[expand] ${EXPAND.slice(0, 6)}…: ${expandPools.length} active Raydium/Orca pools`);
  }
  if (expandAt && !expandOk) {
    await get(`/api/assets/${EXPAND}/pools?timeframe=5m`); // keep it expanded, like the open row
    const d = await get(`/api/live/onchain?pools=${expandPools.slice(0, 25).join(',')}`);
    const ready = d.pools.filter((p) => p.served?.['5m'] === 'complete').length;
    if (expandPools.length > 0 && ready === expandPools.length) {
      expandOk = Math.round((Date.now() - expandAt) / 1000);
      console.log(`[expand] all ${ready} pools authoritative (5m) after ${expandOk}s`);
    }
  }
  last = await snap();
  const h = keyed(last.d);
  const fp = keyless(last.d);
  console.log(
    `t+${m.toFixed(1)}m up ${last.d.object?.uptimeSec}s | ${fmt(last)} | gaps ${last.d.gapsQueued} | audits ${last.d.stats.audits} missing ${last.d.stats.auditMissing} repaired ${last.d.stats.auditRepaired} | keyless ok ${fp.ok} failed ${fp.failed} | helius ${h ? `${h.state}, ${h.requests} req, 429 ${h.throttled}, fail ${h.failed}, credits today ${h.credits?.today}/${h.credits?.dailyLimit}` : 'off'}`,
  );
  if (restartAt) {
    const sec = Math.round((Date.now() - restartAt) / 1000);
    if (recovered5 === null && last.s5.ok >= 0.9 * before.s5.ok) recovered5 = sec;
    if (recovered1 === null && last.s1.ok >= 0.9 * before.s1.ok) recovered1 = sec;
  }
}
const mins = (Date.now() - t0) / 60_000;
console.log(`\nSUMMARY (${mins.toFixed(1)} min)`);
console.log(`tracked pools ${last.d.tracked}; sockets ${last.d.connections.length}; subscriptions per socket ${last.d.connections.map((c) => c.subs).join('/')}`);
console.log(`page-1 authoritative splits: before ${fmt(before)} → end ${fmt(last)}`);
if (RESTART) console.log(`restart recovery (≥ 90 % of the pre-restart count): 5m ${recovered5 ?? 'not reached'}s, 1h ${recovered1 ?? 'not reached'}s`);
console.log(`expanded-asset recovery (all active pools authoritative at 5m): ${expandOk ?? 'not reached'}s`);
console.log(`audit-found missing swaps since start of the object: ${last.d.stats.auditMissing}; unrecovered gaps ${last.d.stats.unrecoveredGaps}`);
console.log(`helius: ${JSON.stringify(keyed(last.d) ? (({ state, requests, throttled, failed, timeouts, credits }) => ({ state, requests, throttled, failed, timeouts, credits }))(keyed(last.d)) : null)}`);
