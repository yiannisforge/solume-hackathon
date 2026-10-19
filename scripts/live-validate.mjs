#!/usr/bin/env node
/**
 * Live validation of a running Solume (local or deployed) against the free
 * upstream sources directly:
 *   - headline (Jupiter token-level) values vs Jupiter's own API
 *   - timeframe switching changes headline volume / change
 *   - only eligible SOL/USDC pools, no Pump.fun, in pools and DEX filter
 *   - eligible-pool arithmetic (Σ pools = poolVolume) for each timeframe
 *   - Meteora DLMM bin step vs Meteora's Data API
 *   - Token-2022 transfer fee of a fee-bearing PreStocks mint vs the RPC
 *
 * Usage: node scripts/live-validate.mjs [--url=https://...] [--out=file.md]
 */
import { writeFileSync } from 'node:fs';

const args = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, ...v] = a.replace(/^--/, '').split('='); return [k, v.length ? v.join('=') : true]; }));
const BASE = String(args.url ?? 'http://localhost:5173').replace(/\/$/, '');
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const WSOL = 'So11111111111111111111111111111111111111112';
const TTWO = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo';
const OPENAI = 'PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF';
const TFS = ['5m', '1h', '6h', '24h'];
const lines = [];
const log = (s = '') => { lines.push(s); console.log(s); };
let failures = 0;
const check = (ok, msg) => { if (!ok) failures++; log(`- ${ok ? '✅' : '❌'} ${msg}`); };
const usd = (v) => (v === null || v === undefined ? '—' : `$${Number(v).toLocaleString('en-US', { maximumFractionDigits: 0 })}`);
async function get(url, init) {
  const r = await fetch(url, { headers: { accept: 'application/json' }, ...init });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

log(`# Solume live validation`);
log();
log(`Run at ${new Date().toISOString()} against \`${BASE}\`.`);
log();

const status = await get(`${BASE}/api/status`);
const src = (id) => status.sources.find((s) => s.id === id);
log(`## Status`);
log();
log(`- Assets: ${status.counts.verified} verified, ${status.counts.corroborated} corroborated, ${status.counts.candidates} candidates; ${status.counts.assetsWithMarkets} with eligible markets; ${status.counts.pools} eligible pools on ${status.counts.dexes} DEXes`);
for (const id of ['market:jupiter', 'pools:meteora', 'pools:raydium', 'dex:meteora-dlmm', 'rpc:solana', 'market:geckoterminal']) {
  const s = src(id);
  log(`- \`${id}\`: ${s?.status ?? 'n/a'}${s?.lastSuccess ? `, last success ${new Date(s.lastSuccess).toISOString()}` : ''}${s?.error ? ` (${s.error})` : ''}`);
}
const jupAge = Date.now() - (src('market:jupiter')?.lastSuccess ?? 0);
check(jupAge < 3 * 60_000, `Jupiter headline refreshed ${Math.round(jupAge / 1000)} s ago (server cron, no browser needed)`);
log();

// ---- Headline vs Jupiter ---------------------------------------------------------
log(`## Headline (Jupiter token-level) for Backpack TTWO`);
log();
const rows = {};
for (const tf of TFS) rows[tf] = (await get(`${BASE}/api/assets?timeframe=${tf}&search=${TTWO}`)).items[0];
const jup = (await get(`https://lite-api.jup.ag/tokens/v2/search?query=${TTWO}`))[0];
const jv = (k) => (jup[k]?.buyVolume ?? 0) + (jup[k]?.sellVolume ?? 0);
const jk = { '5m': 'stats5m', '1h': 'stats1h', '6h': 'stats6h', '24h': 'stats24h' };
log(`| Timeframe | Solume VOLUME | Jupiter now | Solume change | Jupiter change |`);
log(`|---|---:|---:|---:|---:|`);
for (const tf of TFS) log(`| ${tf} | ${usd(rows[tf].volume)} | ${usd(jv(jk[tf]))} | ${rows[tf].priceChange?.toFixed(3)}% | ${jup[jk[tf]]?.priceChange?.toFixed(3)}% |`);
log();
const rel = Math.abs(rows['24h'].volume - jv('stats24h')) / Math.max(1, jv('stats24h'));
check(rel < 0.05, `24h headline volume within 5% of Jupiter's live value (diff ${(rel * 100).toFixed(2)}%; rolling windows move between fetches)`);
check(new Set(TFS.map((tf) => Math.round(rows[tf].volume))).size === 4, 'timeframe switch changes the headline volume (4 distinct values)');
check(Math.abs((rows['1h'].priceUsd - jup.usdPrice) / jup.usdPrice) < 0.01, `price ${rows['1h'].priceUsd?.toFixed(2)} vs Jupiter ${jup.usdPrice.toFixed(2)}`);
log();

// ---- Eligibility & pool arithmetic -------------------------------------------------
log(`## Eligible pools (SOL/USDC only, no Pump.fun)`);
log();
const top = (await get(`${BASE}/api/assets?timeframe=1h&limit=15`)).items;
let poolsChecked = 0;
let badPools = [];
let mathOk = true;
const dlmm = [];
for (const a of top) {
  for (const tf of TFS) {
    const res = await get(`${BASE}/api/assets/${a.mint}/pools?timeframe=${tf}`);
    const asset = (await get(`${BASE}/api/assets?timeframe=${tf}&search=${a.mint}`)).items[0];
    const sum = res.pools.reduce((s, p) => s + (p.volumes[tf] ?? 0), 0);
    if (Math.abs(sum - (asset?.poolVolume ?? 0)) > Math.max(1, sum * 0.02)) mathOk = false;
    if (tf !== '1h') continue;
    for (const p of res.pools) {
      poolsChecked++;
      const other = p.baseMint === a.mint ? p.quoteMint : p.baseMint;
      if (![USDC, WSOL].includes(other) || /pump/i.test(p.dexId)) badPools.push(`${a.symbol}:${p.pair}@${p.dexId}`);
      if (p.enrichment?.poolType === 'DLMM') dlmm.push({ a, p });
    }
  }
}
check(badPools.length === 0, `${poolsChecked} pools across the top ${top.length} assets are all canonical SOL/USDC and non-Pump.fun${badPools.length ? `: ${badPools.slice(0, 5).join(', ')}` : ''}`);
check(mathOk, 'for every timeframe, Σ eligible pool volume = the asset\'s eligible pool volume');
const filters = await get(`${BASE}/api/filters`);
check(filters.dexes.every((d) => !/pump/i.test(d.id)), `DEX filter: ${filters.dexes.map((d) => d.name).join(', ')}`);
const ttwoPools = await get(`${BASE}/api/assets/${TTWO}/pools?timeframe=1h`);
log();
log(`TTWO eligible pools (1h):`);
log();
log(`| DEX | Pair | Pool | 1H volume | Liquidity | DEX info |`);
log(`|---|---|---|---:|---:|---|`);
for (const p of ttwoPools.pools.slice(0, 10)) log(`| ${p.dexName} | ${p.pair} | \`${p.address}\` | ${usd(p.volumes['1h'])} | ${usd(p.liquidityUsd)} | ${p.enrichment?.summary ?? '—'} |`);
log();

// ---- Meteora -----------------------------------------------------------------------
log(`## Meteora DLMM bin step`);
log();
check(dlmm.length > 0, `${dlmm.length} DLMM pools with enrichment among the top assets`);
for (const { a, p } of dlmm.slice(0, 3)) {
  const m = await get(`https://dlmm.datapi.meteora.ag/pools/${p.address}`);
  check(m.pool_config.bin_step === p.enrichment.binStep, `${a.symbol} \`${p.address}\`: Solume "${p.enrichment.summary}" — Meteora bin_step=${m.pool_config.bin_step}, base_fee_pct=${m.pool_config.base_fee_pct}`);
}
log();

// ---- Transfer fee --------------------------------------------------------------------
log(`## Token-2022 transfer fee (PreStocks OpenAI)`);
log();
const openai = (await get(`${BASE}/api/assets?search=${OPENAI}&markets=all`)).items[0];
const rpcRes = await (await fetch('https://rpc.solanatracker.io/public', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [OPENAI, { encoding: 'jsonParsed' }] }) })).json();
const epoch = (await (await fetch('https://rpc.solanatracker.io/public', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getEpochInfo' }) })).json()).result.epoch;
const cfg = rpcRes.result.value.data.parsed.info.extensions.find((e) => e.extension === 'transferFeeConfig').state;
const onchain = epoch >= cfg.newerTransferFee.epoch ? cfg.newerTransferFee.transferFeeBasisPoints : cfg.olderTransferFee.transferFeeBasisPoints;
log(`- Mint \`${OPENAI}\`: Solume shows ${openai.transferFee?.currentBps / 100}% (${openai.transferFee?.mutable ? 'mutable' : 'fixed'}, max ${openai.transferFee?.maxFee}); RPC at epoch ${epoch}: ${onchain / 100}%`);
check(openai.transferFee?.currentBps === onchain, 'transfer fee matches the on-chain TransferFeeConfig');
const bearing = await get(`${BASE}/api/assets?fee=bearing&markets=all&limit=50`);
log(`- Fee-bearing assets: ${bearing.items.map((a) => `${a.symbol} ${(a.transferFee.currentBps / 100).toFixed(2)}%`).join(', ')}`);
log();

// ---- Browser data path -----------------------------------------------------------------
log(`## Browser data path (GeckoTerminal from the user's connection)`);
log();
const gt = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/tokens/${TTWO}/pools?page=1`, { headers: { Origin: BASE } });
check(gt.headers.get('access-control-allow-origin') === '*', `GeckoTerminal answers with CORS "${gt.headers.get('access-control-allow-origin')}" (HTTP ${gt.status})`);
log();
log(failures === 0 ? `**Result: all checks passed.**` : `**Result: ${failures} check(s) failed.**`);
if (args.out) writeFileSync(String(args.out), lines.join('\n') + '\n');
process.exit(failures === 0 ? 0 : 1);
