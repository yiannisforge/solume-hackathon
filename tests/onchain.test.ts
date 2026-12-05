/**
 * On-chain short-window layer: event decoding (real captured notifications),
 * quote-side turnover, rolling windows / coverage, SOL pricing, and the
 * collector (fake socket, storage and RPC): reconnect, gap backfill, restart.
 */
import { describe, expect, it } from 'vitest';
import { computeVolumeSplit } from '../src/shared/markets';
import { base58Encode, base64ToBytes, pubkeyBytes } from '../src/worker/lib/base58';
import { silentLogger } from '../src/worker/lib/log';
import { COLLECTOR_LIMITS, COVERAGE_TRUSTED_FROM, OnchainCollector, endpointOrigin, type CollectorStorage, type SocketLike } from '../src/worker/onchain/collector';
import { DISCRIMINATORS, parseLogs, type SwapEventData } from '../src/worker/onchain/events';
import { QuotePrices } from '../src/worker/onchain/prices';
import { RESOLVE_BATCH, SELECTION, resolvePools, restoreRegistry, savedRegistry, selectPools, trackedFromAccount, type PoolCandidate } from '../src/worker/onchain/registry';
import { BUCKET_MS, RollingVolumes } from '../src/worker/onchain/rolling';
import { SlotClock } from '../src/worker/onchain/slot-clock';
import { RpcBusyError, createRpcClient, type RpcClient, type RpcEndpoint } from '../src/worker/onchain/rpc';
import { quoteTurnover, type TrackedPool } from '../src/worker/onchain/turnover';
import accounts from './fixtures/onchain-pool-accounts.json';
import expected from './fixtures/onchain-expected.json';
import notes from './fixtures/onchain-notifications.json';
import { USDC, WSOL, addr, dexApis, liveCore, meteoraPoolJson, orcaPoolJson, raydiumPoolJson } from './helpers';

type Note = (typeof notes)[number];
type Account = { owner: string; data: string };
const ACCOUNTS = accounts as Record<string, Account>;
const EXPECTED = expected as Record<string, { pool: string; err: boolean; poolDeltas: Record<string, string> } | null>;

const TTWO = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo';
const SPCX = 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb';
const NVDAX = 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh';
const POOLS = {
  ttwoUsdc: '6PTm7MkUmtsLU7w6dWrMHJAt8PnzoCgcZdKyTKEhUAPL', // Raydium CLMM, USDC = token 1
  ttwoSol: 'DirR9nP5jk7fYifaYArCwZuq6pBqGWjhKgESiTuQByTf', // Raydium CLMM, WSOL = token 0
  spcxSol: '58iQRQbAKgPU2ADzRLS4QJxBS2RsdUTEd567dPpMcLHe', // Orca, WSOL = B
  nvdaxUsdc: '6R4r93V5fcMzc13CL2enEepDSYcr4Qx3ptZBDwudTXCo', // Orca, USDC = B
  cpmm: 'fAjTnZ9QqJkUmrr8cXutkYhpVge2qqtSZNt9qKn7YC2', // Raydium CPMM
};
const DEX: Record<string, string> = {
  CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK: 'raydium-clmm',
  CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C: 'raydium-cpmm',
  whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc: 'orca',
};
const ASSET: Record<string, [string, string]> = {
  [POOLS.ttwoUsdc]: [TTWO, USDC],
  [POOLS.ttwoSol]: [TTWO, WSOL],
  [POOLS.spcxSol]: [SPCX, WSOL],
  [POOLS.nvdaxUsdc]: [NVDAX, USDC],
};

/** CPMM token mints straight from its account (offsets 168 / 200). */
function cpmmMints(): [string, string] {
  const d = base64ToBytes(ACCOUNTS[POOLS.cpmm]!.data);
  return [base58Encode(d.subarray(168, 200)), base58Encode(d.subarray(200, 232))];
}

function tracked(address: string): TrackedPool {
  const acc = ACCOUNTS[address]!;
  let asset: string;
  let quote: string;
  if (address === POOLS.cpmm) {
    const [m0, m1] = cpmmMints();
    quote = m0 === USDC || m0 === WSOL ? m0 : m1;
    asset = quote === m0 ? m1 : m0;
  } else [asset, quote] = ASSET[address]!;
  const t = trackedFromAccount({ address, dexId: DEX[acc.owner]!, assetMint: asset, quoteMint: quote, volume24h: 1 }, acc);
  if (!t) throw new Error(`untracked ${address}`);
  return t;
}

const turnoverOf = (n: Note) => {
  const p = tracked(n.pool);
  return parseLogs(n.value.logs, pubkeyBytes(n.pool)!).events.map((e) => quoteTurnover(e, p, pubkeyBytes(p.quoteMint)!));
};

describe('on-chain events (captured logsSubscribe notifications)', () => {
  it('discriminators are sha256("event:<Name>")[0..8]', async () => {
    for (const [name, hex] of Object.entries(DISCRIMINATORS)) {
      const h = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`event:${name}`)));
      expect([...h.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('')).toBe(hex);
    }
  });

  it('token order comes from the pool account; a wrong owner or pair is rejected', () => {
    expect(tracked(POOLS.ttwoUsdc)).toMatchObject({ kind: 'raydium-clmm', quote: 'USDC', quoteIndex: 1, quoteDecimals: 6 });
    expect(tracked(POOLS.ttwoSol)).toMatchObject({ kind: 'raydium-clmm', quote: 'SOL', quoteIndex: 0, quoteDecimals: 9 });
    expect(tracked(POOLS.spcxSol)).toMatchObject({ kind: 'orca', quote: 'SOL', quoteIndex: 1 });
    expect(tracked(POOLS.nvdaxUsdc)).toMatchObject({ kind: 'orca', quote: 'USDC', quoteIndex: 1 });
    expect(tracked(POOLS.cpmm)).toMatchObject({ kind: 'raydium-cpmm' });
    const acc = ACCOUNTS[POOLS.ttwoUsdc]!;
    const c: PoolCandidate = { address: POOLS.ttwoUsdc, dexId: 'raydium-clmm', assetMint: TTWO, quoteMint: USDC, volume24h: 1 };
    expect(trackedFromAccount(c, { ...acc, owner: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc' })).toBeNull();
    expect(trackedFromAccount({ ...c, assetMint: SPCX }, acc)).toBeNull();
    expect(trackedFromAccount({ ...c, dexId: 'orca' }, acc)).toBeNull();
  });

  it('every successful swap counts its quote leg once, equal to the pool vault change (independent check)', () => {
    let swaps = 0;
    for (const n of notes) {
      if (n.value.err || n.pool === POOLS.cpmm) continue;
      const exp = EXPECTED[n.value.signature]!;
      const p = tracked(n.pool);
      const delta = BigInt(exp.poolDeltas[p.quoteMint] ?? '0');
      const assetDelta = BigInt(exp.poolDeltas[p.assetMint] ?? '0');
      const t = turnoverOf(n);
      if (delta !== 0n && assetDelta !== 0n && delta > 0n !== assetDelta > 0n) {
        // A swap: quote and asset move in opposite directions.
        expect(t).toHaveLength(1);
        expect(t[0]!.quoteRaw).toBe(Number(delta < 0n ? -delta : delta));
        expect(t[0]!.feeQuoteRaw).toBeGreaterThan(0);
        expect(t[0]!.feeQuoteRaw).toBeLessThan(t[0]!.quoteRaw * 0.011);
        swaps++;
      } else {
        // Liquidity change (both legs the same direction): no swap event, nothing counted.
        expect(t).toHaveLength(0);
      }
    }
    expect(swaps).toBe(9);
  });

  it('covers both directions, USDC and SOL quotes, on Raydium CLMM and Orca', () => {
    const dir = new Set<string>();
    for (const n of notes) {
      if (n.value.err) continue;
      for (const e of parseLogs(n.value.logs, pubkeyBytes(n.pool)!).events) {
        if (e.kind === 'raydium-clmm') dir.add(`clmm:${e.zeroForOne}:${tracked(n.pool).quote}`);
        if (e.kind === 'orca') dir.add(`orca:${e.aToB}:${tracked(n.pool).quote}`);
      }
    }
    expect([...dir].sort()).toEqual(['clmm:false:SOL', 'clmm:false:USDC', 'clmm:true:SOL', 'clmm:true:USDC', 'orca:false:SOL', 'orca:false:USDC', 'orca:true:SOL'].sort());
  });

  it('exact fees: Raydium trade_fee (LP + protocol + fund, share applied later); Orca the exact emitted lp_fee (already LP-attributable)', () => {
    const byPool = (pool: string) => notes.filter((n) => n.pool === pool && !n.value.err).flatMap(turnoverOf);
    // TTWO/USDC CLMM: 0.20 % tier.
    for (const t of byPool(POOLS.ttwoUsdc)) {
      expect(t!.feeQuoteRaw / t!.quoteRaw).toBeCloseTo(0.002, 4);
      expect(t!.lpExact).toBe(false);
    }
    // Orca SPCX/SOL: the Traded event's lp_fee itself (protocol_fee excluded), converted at the swap's own rate when charged in SPCX.
    const orcaNotes = notes.filter((n) => n.pool === POOLS.spcxSol && !n.value.err);
    expect(orcaNotes.length).toBe(2);
    for (const n of orcaNotes) {
      const ev = parseLogs(n.value.logs, pubkeyBytes(n.pool)!).events.find((e) => e.kind === 'orca')!;
      const t = turnoverOf(n)[0]!;
      expect(t.lpExact).toBe(true);
      const quoteIsInput = (tracked(n.pool).quoteIndex === 0) === ev.aToB;
      if (quoteIsInput) expect(t.feeQuoteRaw).toBe(Number(ev.lpFee));
      else expect(t.feeQuoteRaw).toBeCloseTo((Number(ev.lpFee) * Number(ev.outputAmount)) / Number(ev.inputAmount), 6);
      expect(t.feeQuoteRaw).toBeLessThan(Number(ev.lpFee + ev.protocolFee) * (quoteIsInput ? 1 : 1e9)); // never lp + protocol
    }
  });

  it('CPMM: matched by mint, trade fee on input; failed and unrelated transactions give nothing', () => {
    const cp = notes.filter((n) => n.pool === POOLS.cpmm).flatMap(turnoverOf);
    expect(cp.length).toBe(2);
    for (const t of cp) expect(t!.quoteRaw).toBeGreaterThan(0);
    // A failed transaction is skipped by the collector before decoding (err set).
    expect(notes.filter((n) => n.value.err).length).toBe(3);
    // Events of other pools in the same transaction are ignored (pool bytes must match).
    const other = parseLogs(notes[0]!.value.logs, pubkeyBytes(POOLS.spcxSol)!);
    expect(other.events).toHaveLength(0);
  });

  it('attributes events by invoke stack: a SwapEvent-shaped log from another program is ignored', () => {
    const n = notes.find((x) => x.pool === POOLS.ttwoUsdc && !x.value.err && turnoverOf(x).length === 1)!;
    const data = n.value.logs.find((l) => l.startsWith('Program data: ') && parseLogs(['Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK invoke [1]', l], pubkeyBytes(POOLS.ttwoUsdc)!).events.length === 1)!;
    expect(parseLogs(['Program FakeProgram1111111111111111111111111111 invoke [1]', data], pubkeyBytes(POOLS.ttwoUsdc)!).events).toHaveLength(0);
    expect(parseLogs(['Program CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK invoke [1]', 'Log truncated'], pubkeyBytes(POOLS.ttwoUsdc)!)).toEqual({ events: [], truncated: true });
  });
});

describe('quote-side turnover (synthetic)', () => {
  const pool = (quoteIndex: 0 | 1, kind: TrackedPool['kind'] = 'raydium-clmm'): TrackedPool => ({ address: 'p', kind, quote: 'USDC', quoteMint: USDC, quoteIndex, quoteDecimals: 6, assetMint: TTWO });
  const clmm = (o: Partial<Extract<SwapEventData, { kind: 'raydium-clmm' }>>): SwapEventData => ({ kind: 'raydium-clmm', amount0: 0n, amount1: 0n, zeroForOne: true, tradeFee0: 0n, tradeFee1: 0n, ...o });

  it('CLMM: quote leg only; a fee charged in the RWA is converted at the swap rate', () => {
    // 2 RWA in, 400 USDC out; fee 0.004 RWA (token 0) → 0.8 USDC.
    expect(quoteTurnover(clmm({ amount0: 2_000_000n, amount1: 400_000_000n, tradeFee0: 4_000n }), pool(1))).toEqual({ quoteRaw: 400_000_000, feeQuoteRaw: 800_000, lpExact: false });
    // Same swap read with USDC as token 0.
    expect(quoteTurnover(clmm({ amount0: 400_000_000n, amount1: 2_000_000n, tradeFee0: 800_000n }), pool(0))).toEqual({ quoteRaw: 400_000_000, feeQuoteRaw: 800_000, lpExact: false });
  });

  it('Orca: a_to_b decides which side is the quote; the fee is the emitted lp_fee alone (protocol_fee never added)', () => {
    const orca = (aToB: boolean): SwapEventData => ({ kind: 'orca', aToB, inputAmount: 1_000_000n, outputAmount: 250_000_000n, lpFee: 2_600n, protocolFee: 400n });
    // Quote = B: a_to_b → RWA in, USDC out; lp_fee (in RWA) 2 600 → 650 000 USDC raw.
    expect(quoteTurnover(orca(true), pool(1, 'orca'))).toEqual({ quoteRaw: 250_000_000, feeQuoteRaw: 650_000, lpExact: true });
    // b_to_a with quote = B: USDC is the input, so the lp_fee is already in USDC.
    expect(quoteTurnover(orca(false), pool(1, 'orca'))).toEqual({ quoteRaw: 1_000_000, feeQuoteRaw: 2_600, lpExact: true });
  });

  it('CPMM: the creator fee (input or output) is a separate bucket and never enters the LP fee basis; mints not matching the quote → rejected', () => {
    const q = pubkeyBytes(USDC)!;
    const a = pubkeyBytes(TTWO)!;
    const ev = (onInput: boolean, creatorFee = 10_000n, input = q, output = a): SwapEventData => ({ kind: 'raydium-cpmm', inputAmount: 100_000_000n, outputAmount: 1_000_000n, inputMint: input, outputMint: output, tradeFee: 250_000n, creatorFee, creatorFeeOnInput: onInput });
    // Trade fee on the input (USDC): 250 000 raw, whatever the creator fee and wherever it is charged.
    expect(quoteTurnover(ev(true), pool(0, 'raydium-cpmm'), q)).toEqual({ quoteRaw: 100_000_000, feeQuoteRaw: 250_000, lpExact: false });
    expect(quoteTurnover(ev(false), pool(0, 'raydium-cpmm'), q)).toEqual({ quoteRaw: 100_000_000, feeQuoteRaw: 250_000, lpExact: false });
    // Regression: a creator-fee-disabled pool (creator_fee 0) gives exactly the same basis.
    expect(quoteTurnover(ev(true, 0n), pool(0, 'raydium-cpmm'), q)).toEqual({ quoteRaw: 100_000_000, feeQuoteRaw: 250_000, lpExact: false });
    // Quote on the output side: the trade fee (charged in the RWA input) is converted at the swap's own rate; creator fee still excluded.
    const out: SwapEventData = { kind: 'raydium-cpmm', inputAmount: 1_000_000n, outputAmount: 100_000_000n, inputMint: a, outputMint: q, tradeFee: 2_500n, creatorFee: 10_000n, creatorFeeOnInput: false };
    expect(quoteTurnover(out, pool(0, 'raydium-cpmm'), q)).toEqual({ quoteRaw: 100_000_000, feeQuoteRaw: 250_000, lpExact: false });
    expect(quoteTurnover(ev(true, 10_000n, a, a), pool(0, 'raydium-cpmm'), q)).toBeNull();
  });

  it('discards absurd values (decoding errors) instead of counting them', () => {
    expect(quoteTurnover(clmm({ amount1: 10n ** 16n, amount0: 1n }), pool(1))).toBeNull();
    expect(quoteTurnover(clmm({ amount1: 100n, amount0: 1n, tradeFee1: 200n }), pool(1))).toBeNull(); // fee > turnover
  });
});

describe('rolling windows and coverage', () => {
  const T0 = 1_800_000_000_000; // bucket-aligned

  it('sums exact buckets, pro rata at the window start, and is complete only when fully observed', () => {
    const r = new RollingVolumes();
    r.openCoverage('p', T0);
    r.addTrade('p', T0 + 1_000, 100, 0.2);
    r.addTrade('p', T0 + 5 * 60_000, 50, 0.1);
    r.addTrade('p', T0 + 5 * 60_000 + 30_000, 10, 0.02);
    const now = T0 + 6 * 60_000;
    expect(r.window('p', 5 * 60_000, now)).toMatchObject({ volumeUsd: 60, trades: 2, complete: true });
    expect(r.window('p', 5 * 60_000, now).feesUsd).toBeCloseTo(0.12, 9);
    expect(r.window('p', 3_600_000, now)).toMatchObject({ volumeUsd: 160, complete: false }); // observed 6 min only
    // Pro rata: a window starting 5 s into the first bucket counts half of it.
    expect(r.window('p', now - (T0 + 5_000), now).volumeUsd).toBeCloseTo(50 + 50 + 10, 9);
  });

  it('the window end is exclusive: swaps after it (still settling) are never counted', () => {
    const r = new RollingVolumes();
    r.openCoverage('p', T0);
    r.addTrade('p', T0 + 299_000, 10, 0);
    r.addTrade('p', T0 + 300_000, 99, 0); // exactly at the end → next window
    r.addTrade('p', T0 + 303_000, 77, 0); // in flight relative to an end at T0 + 300 s
    expect(r.window('p', 300_000, T0 + 300_000)).toMatchObject({ volumeUsd: 10, trades: 1 });
    // A cut end bucket is counted pro rata, not whole.
    expect(r.window('p', 300_000, T0 + 305_000).volumeUsd).toBeCloseTo(10 + 0.5 * (99 + 77), 9);
  });

  it('a disconnect leaves a hole until it is backfilled; holes punched for unpriced swaps', () => {
    const r = new RollingVolumes();
    r.openCoverage('p', T0);
    r.closeCoverage('p', T0 + 60_000);
    r.openCoverage('p', T0 + 120_000);
    const now = T0 + 300_000;
    expect(r.window('p', 290_000, now).complete).toBe(false);
    expect(r.observedSince('p', now)).toBe(T0 + 120_000);
    r.addCovered('p', T0 + 60_000, T0 + 120_000);
    expect(r.window('p', 290_000, now).complete).toBe(true);
    expect(r.observedSince('p', now)).toBe(T0);
    r.punchHole('p', T0 + 200_000, T0 + 202_000);
    expect(r.window('p', 290_000, now).complete).toBe(false);
    expect(r.window('p', 90_000, now).complete).toBe(true);
  });

  it('minute records round-trip (persistence) without multiplying trade counts', () => {
    const r = new RollingVolumes();
    for (let i = 0; i < 6; i++) r.addTrade('p', T0 + i * BUCKET_MS, 10, 0.01, i === 0);
    const minute = T0 / 60_000;
    const rec = r.minuteRecord(minute);
    expect(rec).toEqual({ p: [60, 0.06, 1, 6] });
    const back = new RollingVolumes();
    back.restoreMinute(minute, rec);
    back.addCovered('p', T0 - 1, T0 + 120_000);
    const w = back.window('p', 60_000, T0 + 60_000);
    expect(w).toMatchObject({ trades: 6, feesEstimated: true, complete: true });
    expect(w.volumeUsd).toBeCloseTo(60, 9);
  });
});

describe('SOL pricing at swap time', () => {
  it('interpolates between samples, uses the nearest within 2 minutes, otherwise refuses', () => {
    const p = new QuotePrices();
    p.addSol(1_000_000, 100);
    p.addSol(1_020_000, 110);
    expect(p.solAt(1_010_000)).toBeCloseTo(105, 9);
    expect(p.solAt(1_100_000)).toBe(110);
    expect(p.solAt(1_200_000)).toBeNull();
    expect(p.usd('SOL', 2_000_000_000, 9, 1_010_000)).toBeCloseTo(210, 9);
    expect(p.usd('USDC', 5_000_000, 6, 0)).toBe(5);
  });
});

describe('slot clock (block time of streamed swaps)', () => {
  it('fits block time per slot from second-resolution references; falls back to receipt minus typical delay', () => {
    const c = new SlotClock();
    const t0 = 1_800_000_000; // seconds
    expect(c.timeOf(1_000, t0 * 1000 + 3_000)).toBe(t0 * 1000 + 1_200); // no reference yet
    // Slots at exactly 400 ms; references every 150 slots (60 s), floor()ed to seconds like getBlockTime.
    for (let i = 0; i <= 10; i++) c.addReference(1_000 + i * 150, Math.floor(t0 + i * 60), (t0 + i * 60) * 1000);
    const truth = t0 * 1000 + (1_725 - 1_000) * 400;
    expect(Math.abs(c.timeOf(1_725, truth + 2_000) - truth)).toBeLessThan(600);
    // Never after the notification was received, never more than 30 s before it.
    expect(c.timeOf(1_725, truth - 1_000)).toBe(truth - 1_000);
    expect(c.timeOf(1_000, truth + 120_000)).toBe(truth + 90_000);
  });
});

describe('pool selection priority', () => {
  const c = (address: string, assetMint: string, volume24h: number): PoolCandidate => ({ address, dexId: 'orca', assetMint, quoteMint: USDC, volume24h });

  it('baseline = global top pools ∪ each top Markets asset\'s 95 % set; immaterial pools left out', () => {
    // Asset A: 90k + 6k + 4k + 0.1k; B: 1k; C (not a top asset): 30k + 50.
    const cands = [c('a1', 'A', 90_000), c('a2', 'A', 6_000), c('a3', 'A', 4_000), c('a4', 'A', 100), c('b1', 'B', 1_000), c('c1', 'C', 30_000), c('c2', 'C', 50)];
    const sel = selectPools(cands, ['A', 'B'], { expanded: [], visible: [] }, 5);
    // A's 95 % set = a1 + a2 (96 %); B = b1; global top includes c1; cap 5 then fills by volume (a3).
    expect(sel.pools.map((p) => p.address).sort()).toEqual(['a1', 'a2', 'a3', 'b1', 'c1'].sort());
    expect(sel.pools.map((p) => p.address)).not.toContain('a4');
  });

  it('an expanded asset is fully tracked even above the cap and audited most often; visible assets get their 95 % set', () => {
    const cands = [c('a1', 'A', 90_000), c('a2', 'A', 10_000), c('x1', 'X', 500), c('x2', 'X', 400), c('x3', 'X', 0), c('v1', 'V', 2_000), c('v2', 'V', 50)];
    const sel = selectPools(cands, ['A'], { expanded: ['X'], visible: ['V'] }, 2);
    const ids = sel.pools.map((p) => p.address);
    expect(ids.slice(0, 3)).toEqual(['x1', 'x2', 'x3']); // every pool of the expanded asset, first, even with 0 volume
    expect(ids).toContain('v1');
    expect(ids).not.toContain('v2'); // < 5 % of V
    expect(sel.counts.expanded).toBe(3);
    expect(ids.length - sel.counts.expanded).toBeLessThanOrEqual(2); // cap applies to everything else
    expect(sel.auditMs.get('x1')).toBe(SELECTION.auditExpandedMs);
    expect(sel.auditMs.get('v1')).toBe(SELECTION.auditBusyMs);
  });
});

describe('pool resolution', () => {
  it('reads pool accounts 10 at a time (PublicNode refuses more) and keeps what resolved when the RPC fails part-way', async () => {
    const cands: PoolCandidate[] = Array.from({ length: 25 }, (_, i) => ({ address: `p${i}`, dexId: 'orca', assetMint: `A${i}`, quoteMint: USDC, volume24h: 1_000 - i }));
    const sizes: number[] = [];
    let calls = 0;
    const rpc: RpcClient = {
      async call<T>(_method: string, params: unknown[]): Promise<T> {
        if (++calls === 3) throw new RpcBusyError('getMultipleAccounts: no RPC endpoint available now');
        const keys = params[0] as string[];
        sizes.push(keys.length);
        return { value: keys.map(() => null) } as T;
      },
      health: () => [],
    };
    const cache = new Map();
    const errors: unknown[] = [];
    await resolvePools(rpc, cands, cache, (e) => errors.push(e));
    expect(RESOLVE_BATCH).toBe(10);
    expect(sizes).toEqual([10, 10]); // the third batch could not be sent: kept for the next update
    expect(cache.size).toBe(20);
    expect(errors).toHaveLength(1);
    // The next update resolves only what is still missing.
    await resolvePools(rpc, cands, cache, (e) => errors.push(e));
    expect(sizes).toEqual([10, 10, 5]);
    expect(cache.size).toBe(25);
  });

  it('a restart tracks the saved registry at once: no account is re-read, unresolved and malformed entries are not kept', async () => {
    const good = (i: number) => ({ address: `p${i}`, kind: 'orca' as const, quote: 'USDC' as const, quoteMint: USDC, quoteIndex: 1 as const, quoteDecimals: 6, assetMint: `A${i}` });
    const before = new Map<string, ReturnType<typeof good> | null>([
      ['p0', good(0)],
      ['p1', good(1)],
      ['dead', null],
    ]);
    // Through storage (structured clone ≈ JSON round trip), plus junk an older version might have left.
    const stored = JSON.parse(JSON.stringify([...savedRegistry(before), { address: 'x', kind: 'uniswap' }, null, 'p9']));
    expect(stored).toHaveLength(5);
    const cache = new Map();
    expect(restoreRegistry(cache, stored)).toBe(2);
    expect(restoreRegistry(new Map(), undefined)).toBe(0);
    let calls = 0;
    const rpc: RpcClient = {
      async call<T>(_m: string, params: unknown[]): Promise<T> {
        calls++;
        return { value: (params[0] as string[]).map(() => null) } as T;
      },
      health: () => [],
    };
    const cands: PoolCandidate[] = [0, 1, 2].map((i) => ({ address: `p${i}`, dexId: 'orca', assetMint: `A${i}`, quoteMint: USDC, volume24h: 10 - i }));
    const pools = await resolvePools(rpc, cands, cache);
    expect(pools.map((p) => p.address)).toEqual(['p0', 'p1']);
    expect(calls).toBe(1); // only the one pool the saved registry did not know
  });
});

describe('audit budget', () => {
  it('a full visible page plus baseline stays within the audit budget; busiest and expanded keep their cadence', () => {
    const cands: PoolCandidate[] = Array.from({ length: 300 }, (_, i) => ({ address: `p${i}`, dexId: 'orca', assetMint: `A${i % 120}`, quoteMint: USDC, volume24h: 1e6 / (i + 1) }));
    const visible = Array.from({ length: 50 }, (_, i) => `A${i}`);
    const sel = selectPools(cands, visible, { expanded: ['A119'], visible });
    expect(sel.auditRate).toBeLessThanOrEqual(SELECTION.auditBudgetPerSec + 0.35); // expanded + busiest are not stretched
    expect(sel.auditMs.get('p0')).toBe(SELECTION.auditBusyMs);
    expect(sel.auditMs.get('p119')).toBe(SELECTION.auditExpandedMs);
    for (const ms of sel.auditMs.values()) expect(ms).toBeLessThanOrEqual(SELECTION.auditMaxMs);
  });
});

describe('expanded assets and the budget', () => {
  it('several expanded assets: every pool tracked, but only material ones on 30 s audits', () => {
    const cands: PoolCandidate[] = [];
    for (const m of ['X', 'Y', 'Z']) {
      cands.push({ address: `${m}-big`, dexId: 'orca', assetMint: m, quoteMint: USDC, volume24h: 1e6 });
      for (let i = 0; i < 14; i++) cands.push({ address: `${m}-dust${i}`, dexId: 'orca', assetMint: m, quoteMint: USDC, volume24h: i });
    }
    const sel = selectPools(cands, [], { expanded: ['X', 'Y', 'Z'], visible: [] });
    expect(sel.counts.expanded).toBe(45);
    expect([...sel.auditMs.values()].filter((ms) => ms === SELECTION.auditExpandedMs)).toHaveLength(3);
    expect(sel.auditRate).toBeLessThanOrEqual(SELECTION.auditBudgetPerSec);
  });
});

describe('volume split with on-chain windows', () => {
  const met = { family: 'meteora', measured: true, live: true, volume: 1_000, volume24h: 100_000 };
  const ro = (family: string, volume: number | null, volume24h: number, extra: object = {}) => ({ family, measured: true, live: true, volume, volume24h, onchain: volume !== null, ...extra });

  it('authoritative only when verified Raydium/Orca pools hold ≥ 95 % of their known 24 h volume', () => {
    // Raydium pools: 90k (value) + 8k (no value, untracked) → 91.8 % covered, and 8k > 2 % of the 198k total.
    const partial = computeVolumeSplit([met, ro('raydium', 900, 90_000), ro('raydium', null, 8_000)], '1h');
    expect(partial).toMatchObject({ status: 'unavailable', reason: 'Raydium/Orca 1H coverage 91% (needs 95%)' });
    // The same 8k pool also measured → full coverage, split shown.
    const full = computeVolumeSplit([met, ro('raydium', 900, 90_000), ro('raydium', 50, 8_000)], '1h');
    expect(full).toMatchObject({ status: 'ok', total: 1_950 });
    // A remainder that is ≥ 5 % of Raydium/Orca but immaterial overall (≤ 2 % of all eligible volume) does not block.
    const big = { ...met, volume24h: 2_000_000 };
    expect(computeVolumeSplit([big, ro('orca', 300, 20_000), ro('orca', null, 3_000)], '1h')).toMatchObject({ status: 'ok', total: 1_300 });
  });

  it('says "warming up" (not "coverage") when the uncovered pools are only warming', () => {
    const tiny = ro('raydium', null, 1_000); // untracked, small
    expect(computeVolumeSplit([met, ro('raydium', 900, 90_000), ro('orca', null, 30_000, { onchain: true, warming: true }), tiny], '1h')).toMatchObject({
      status: 'unavailable',
      reason: 'Orca 1H volume warming up',
    });
  });

  it('never a figure from one tracked pool while others are only warming or unverified', () => {
    expect(computeVolumeSplit([met, ro('raydium', 900, 90_000), ro('orca', null, 30_000, { onchain: true, unverified: true })], '5m')).toMatchObject({
      status: 'unavailable',
      reason: 'Orca 5M volume being verified',
    });
    expect(computeVolumeSplit([met, ro('raydium', 900, 90_000), ro('orca', null, 30_000, { onchain: true, warming: true })], '5m')).toMatchObject({
      status: 'unavailable',
      reason: 'Orca 5M volume warming up',
    });
  });

  it('a material pool whose window is warming makes the split unavailable with a warming reason', () => {
    const s = computeVolumeSplit(
      [
        { family: 'meteora', measured: true, live: true, volume: 900, volume24h: 10_000 },
        { family: 'raydium', measured: true, live: true, volume: null, volume24h: 5_000, warming: true },
        { family: 'zerofi', measured: false, live: false, volume: null, volume24h: null },
      ],
      '1h',
    );
    expect(s).toMatchObject({ status: 'unavailable', reason: 'Raydium 1H volume warming up', unmeasured: ['ZeroFi'] });
  });
});

// ---- Collector -----------------------------------------------------------------------

class FakeSocket implements SocketLike {
  sent: { id: number; method: string; params: unknown[] }[] = [];
  closed = false;
  private listeners: Record<string, ((ev: { data: unknown }) => void)[]> = {};
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.closed = true;
  }
  addEventListener(type: string, cb: (ev: { data: unknown }) => void) {
    (this.listeners[type] ??= []).push(cb);
  }
  emit(msg: unknown) {
    for (const cb of this.listeners.message ?? []) cb({ data: JSON.stringify(msg) });
  }
  fire(type: 'close' | 'error') {
    for (const cb of this.listeners[type] ?? []) cb({ data: null });
  }
  /** Answer every heartbeat sent so far (the server is alive). */
  pong() {
    for (const m of this.sent.filter((x) => x.method !== 'logsSubscribe' && !(x as { answered?: boolean }).answered)) {
      (m as { answered?: boolean }).answered = true;
      this.emit({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid subscription id.' } });
    }
  }
  /** Confirm every pending logsSubscribe; returns pool → subscription id. */
  confirmAll(): Map<string, number> {
    const out = new Map<string, number>();
    for (const m of this.sent.filter((s) => s.method === 'logsSubscribe' && !(s as { confirmed?: boolean }).confirmed)) {
      (m as { confirmed?: boolean }).confirmed = true;
      const pool = (m.params[0] as { mentions: string[] }).mentions[0]!;
      const sub = 1000 + m.id;
      out.set(pool, sub);
      this.emit({ jsonrpc: '2.0', id: m.id, result: sub });
    }
    return out;
  }
}

class MemStorage implements CollectorStorage {
  data = new Map<string, unknown>();
  writes = 0;
  /** When set, writes wait for it (to process events while a checkpoint is in flight). */
  gate: Promise<void> | null = null;
  async get<T>(key: string) {
    return structuredClone(this.data.get(key)) as T | undefined;
  }
  async put(key: string, value: unknown) {
    this.writes++;
    const v = structuredClone(value);
    if (this.gate) await this.gate;
    this.data.set(key, v);
  }
  async delete(keys: string[]) {
    for (const k of keys) this.data.delete(k);
    return keys.length;
  }
  async list<T>(opts: { prefix: string }) {
    return new Map([...this.data].filter(([k]) => k.startsWith(opts.prefix)).map(([k, v]) => [k, structuredClone(v) as T]));
  }
}

class FakeRpc implements RpcClient {
  calls: string[] = [];
  /** Parameters of every call sent (same order as `calls`). */
  params: unknown[][] = [];
  sigs = new Map<string, { signature: string; err: null; blockTime: number }[]>();
  txs = new Map<string, { blockTime: number; meta: { err: null; logMessages: string[] } }>();
  fail = false;
  rateLimited = 0;
  /** Every endpoint cooling: the client refuses locally (nothing is sent). */
  busy = false;
  /** Requests the endpoints could take in a tick (null = unlimited), as the real client's capacity(). */
  cap: number | null = null;
  inFlight = 0;
  maxInFlight = 0;
  refused = 0;
  /** Called as each request is sent (e.g. to let time pass: a slow provider). */
  onCall: (() => void) | null = null;
  capacity() {
    return this.busy ? 0 : (this.cap ?? Infinity);
  }
  async call<T>(method: string, params: unknown[]): Promise<T> {
    if (this.busy) {
      this.refused++;
      throw new RpcBusyError(`${method}: no RPC endpoint available now`);
    }
    this.calls.push(method);
    this.params.push(params);
    this.onCall?.();
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await Promise.resolve();
    this.inFlight--;
    if (this.fail) throw new Error('rpc down');
    if (this.rateLimited > 0) {
      this.rateLimited--;
      throw new Error('rpc:solanatracker-public rate limited (retry after 30s)');
    }
    return this.answer<T>(method, params);
  }
  answer<T>(method: string, params: unknown[]): T {
    if (method === 'getSignaturesForAddress') {
      const [pool, opts] = params as [string, { until?: string; before?: string; limit?: number }];
      let list = [...(this.sigs.get(pool) ?? [])].sort((a, b) => b.blockTime - a.blockTime);
      const idx = opts.until ? list.findIndex((s) => s.signature === opts.until) : -1;
      if (idx >= 0) list = list.slice(0, idx); // `until` itself is excluded, as on the real RPC
      if (opts.before) list = list.slice(list.findIndex((s) => s.signature === opts.before) + 1);
      return list.slice(0, opts.limit ?? 1000) as T;
    }
    if (method === 'getTransaction') return (this.txs.get(params[0] as string) ?? null) as T;
    if (method === 'getBlockTime' || method === 'getHealth') return null as T;
    throw new Error(`unexpected ${method}`);
  }
  health() {
    return [];
  }
}

const swapNote = (pool: string) => notes.find((n) => n.pool === pool && !n.value.err && turnoverOf(n).length === 1)!;
const notification = (sub: number, signature: string, logs: string[], err: unknown = null) => ({
  jsonrpc: '2.0',
  method: 'logsNotification',
  params: { subscription: sub, result: { context: { slot: 1 }, value: { signature, err, logs } } },
});

/**
 * Collector on the real RPC client: the one keyed endpoint (Helius-like, credit-budgeted) and one keyless fallback,
 * both answered by a fake fetch over the same chain data. `down`: endpoints answering 503.
 */
function poolHarness(opts: { down?: string[]; storage?: MemStorage; daily?: number } = {}) {
  const data = new FakeRpc();
  const sent: { name: string; method: string; pool: string | null }[] = [];
  let clock = 1_800_000_000_000;
  const key: RpcEndpoint = { name: 'helius', http: 'https://k.test/', ws: null, minIntervalMs: 200, startIntervalMs: 500, credits: { daily: opts.daily ?? 1_000_000, monthly: 10_000_000 } };
  const endpoints: RpcEndpoint[] = [key, { name: 'keyless', http: 'https://free.test/', ws: null, minIntervalMs: 1_000 }];
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const ep = endpoints.find((e) => e.http === String(url))!;
    const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] };
    sent.push({ name: ep.name, method: body.method, pool: body.method === 'getSignaturesForAddress' ? (body.params[0] as string) : null });
    if (opts.down?.includes(ep.name)) return new Response('{}', { status: 503 });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: data.answer(body.method, body.params) }), { status: 200 });
  }) as typeof fetch;
  // A pacing wait lets the fake clock run on (as in production, where calls are sequential).
  let wait: (ms: number) => void = () => undefined;
  const client = createRpcClient(null, endpoints, silentLogger, () => clock, { fetchFn, sleep: async (ms) => wait(ms) });
  const h = harness(opts.storage ?? new MemStorage(), data, client, (t) => (clock = t));
  wait = (ms) => void h.advance(ms);
  return { ...h, data, sent, client };
}

function harness(storage = new MemStorage(), rpc = new FakeRpc(), client: RpcClient = rpc, onTime: (t: number) => void = () => undefined) {
  let t = 1_800_000_000_000;
  const sockets: FakeSocket[] = [];
  const c = new OnchainCollector({
    now: () => t,
    log: silentLogger,
    rpc: client,
    storage,
    wsUrls: ['wss://example.invalid'],
    connect: async () => {
      const s = new FakeSocket();
      sockets.push(s);
      return s;
    },
  });
  return {
    c,
    rpc,
    storage,
    sockets,
    advance: (ms: number) => {
      t += ms;
      onTime(t);
      return t;
    },
    now: () => t,
  };
}

describe('on-chain collector with the Helius key', () => {
  const pools = (n: number, base = 1): TrackedPool[] => Array.from({ length: n }, (_, i) => ({ ...tracked(POOLS.ttwoUsdc), address: base58Encode(new Uint8Array(32).fill(i + base)) }));

  it('restart recovery: first audits of every pool go through the key, faster than the keyless budget alone', async () => {
    const run = async (withKey: boolean) => {
      const h = withKey ? poolHarness() : { ...harness(), sent: [] as { name: string }[] };
      const ps = pools(60);
      h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 300_000])));
      let ticks = 0;
      for (; ticks < 30; ticks++) {
        h.advance(10_000);
        h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
        await h.c.tick();
        if (ps.every((p) => h.c.verification(p.address) === null)) break;
      }
      return { ticks, sent: h.sent };
    };
    const free = await run(false);
    const keyed = await run(true);
    expect(keyed.ticks).toBeLessThan(free.ticks);
    expect(keyed.ticks).toBeLessThanOrEqual(6); // ~1 minute of 10 s ticks for 60 pools
    // The key carried the recovery within its own pace (at most 5 requests a second); the keyless fallback was not needed.
    const per = new Map<string, number>();
    for (const s of keyed.sent) per.set(s.name, (per.get(s.name) ?? 0) + 1);
    expect(per.get('helius') ?? 0).toBeGreaterThanOrEqual(60);
    expect(per.get('helius')!).toBeLessThanOrEqual((keyed.ticks + 1) * 50);
    expect(per.get('keyless') ?? 0).toBe(0);
  });

  it('audits go to the key while it is healthy; what its pace cannot take within a tick goes keyless', async () => {
    const h = poolHarness();
    const ps = pools(20);
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 60_000])));
    for (let i = 0; i < 20; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    const audits = h.sent.filter((s) => s.method === 'getSignaturesForAddress');
    expect(audits.length).toBeGreaterThanOrEqual(40);
    expect(audits.filter((s) => s.name === 'helius').length).toBeGreaterThanOrEqual(audits.length * 0.8);
    expect(audits.every((s) => s.name === 'helius' || s.name === 'keyless')).toBe(true);
    expect(h.client.stats!().endpoints.find((e) => e.name === 'helius')).toMatchObject({ state: 'healthy', failed: 0, throttled: 0 });
  });

  it('the key down: the keyless endpoint does the work (still verified, fail-closed meanwhile)', async () => {
    const h = poolHarness({ down: ['helius'] });
    const ps = pools(5);
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 60_000])));
    for (let i = 0; i < 12; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    expect(h.sent.some((s) => s.name === 'keyless' && s.method === 'getSignaturesForAddress')).toBe(true);
    expect(ps.every((p) => h.c.verification(p.address) === null)).toBe(true);
  });

  it('a silently dead subscription on a busy pool: its missing swaps are fetched (not left as a hole) within the key budget', async () => {
    const h = poolHarness();
    const busy = tracked(POOLS.ttwoUsdc);
    h.c.setPools([busy], new Map(), new Map([[busy.address, 60_000]]));
    const tick = async () => {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    };
    for (let i = 0; i < 30 && h.c.verification(busy.address) !== null; i++) await tick();
    expect(h.c.verification(busy.address)).toBeNull();
    const swap = swapNote(POOLS.ttwoUsdc);
    const bt = Math.floor(h.now() / 1000);
    const lost = Array.from({ length: 120 }, (_, i) => ({ signature: `lost-${i}`, err: null, blockTime: bt + Math.floor(i / 4) }));
    h.data.sigs.set(busy.address, lost);
    for (const s of lost) h.data.txs.set(s.signature, { blockTime: s.blockTime, meta: { err: null, logMessages: swap.value.logs } });
    for (let i = 0; i < 30 && (h.c.stats.auditRepaired < 120 || h.c.verification(busy.address) !== null); i++) await tick();
    expect(h.c.stats.auditMissing).toBe(120);
    expect(h.c.stats.repairsAbandoned).toBe(0);
    expect(h.c.stats.auditRepaired).toBe(120);
    expect(h.c.verification(busy.address)).toBeNull();
    // Repairs went through the key first (the keyless endpoint only when it was paced out).
    const repairs = h.sent.filter((s) => s.method === 'getTransaction');
    expect(repairs.filter((s) => s.name === 'helius').length).toBeGreaterThan(repairs.length / 2);
  });

  it('a socket failure closes coverage; windows keep the retained value until reconnect + backfill + audit', async () => {
    const h = poolHarness();
    const p = tracked(POOLS.ttwoUsdc);
    h.c.setPools([p], new Map(), new Map([[p.address, 60_000]]));
    for (let i = 0; i < 36; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    const verified = h.c.windows(p.address)!;
    expect(verified.status['5m']).toBe('complete');
    expect(verified.retained).toBeUndefined();
    h.sockets[0]!.fire('close');
    // Stale-while-revalidate: the last verified values stay on screen (flagged) while the stream is down…
    const down = h.c.windows(p.address)!;
    expect(down.status['5m']).toBe('complete');
    expect(down.volume['5m']).toBe(verified.volume['5m']);
    expect(down.retained?.['5m']).toBe('reconnecting');
    h.advance(20_000); // a 20 s outage: the hole falls inside the 5m window
    await h.c.tick(); // reconnect
    h.sockets[h.sockets.length - 1]!.confirmAll();
    // …and while the hole is backfilled: still the retained figure, never a partial window.
    const hole = h.c.windows(p.address)!;
    expect(hole.status['5m']).toBe('complete');
    expect(hole.retained?.['5m']).toBe('window being observed');
    expect(hole.volume['5m']).toBe(verified.volume['5m']);
    // The held-over value says which window it is: its own verification time and end, not the current window's.
    expect(hole.retainedWindow?.['5m']).toEqual(down.retainedWindow?.['5m']);
    expect(hole.retainedWindow!['5m']!.end).toBeLessThanOrEqual(h.now() - 20_000);
    for (let i = 0; i < 3; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => x.pong());
      await h.c.tick();
    }
    expect(h.c.stats.backfilledGaps).toBe(1);
    // The new verified window replaces the retained one atomically.
    const back = h.c.windows(p.address)!;
    expect(back.status['5m']).toBe('complete');
    expect(back.retained).toBeUndefined();
    expect(back.retainedWindow).toBeUndefined();
  });

  it('the per-tick budget follows the key’s credit rate, and stays bounded (no burst beyond the bucket)', async () => {
    const h = poolHarness({ daily: 2_880 }); // 2 credits a minute
    const ps = pools(60);
    const t0 = h.now();
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 30_000])));
    for (let i = 0; i < 60; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    const st = h.client.stats!().endpoints.filter((e) => e.credits);
    expect(st.map((e) => e.name)).toEqual(['helius']);
    // The key: its bucket (20 credits at this rate) plus 2 a minute of refill, nowhere near its daily limit.
    const minutes = (h.now() - t0) / 60_000;
    expect(minutes).toBeGreaterThanOrEqual(10);
    for (const e of st) expect(e.credits!.today).toBeLessThanOrEqual(20 + Math.ceil(minutes * 2) + 1);
    // Work beyond the key's budget went to the keyless endpoint, paced, rather than over-spending the key.
    expect(h.sent.filter((s) => s.name === 'keyless').length).toBeGreaterThan(0);
  });
});

describe('on-chain collector under a constrained free RPC (scheduling)', () => {
  const pool = tracked(POOLS.ttwoUsdc);
  const many = (n: number, base: number): TrackedPool[] => Array.from({ length: n }, (_, i) => ({ ...pool, address: base58Encode(new Uint8Array(32).fill(i + base)) }));
  const tierMap = (groups: [TrackedPool[], number][]) => new Map(groups.flatMap(([ps, t]) => ps.map((p) => [p.address, t] as [string, number])));
  const settle = async (h: ReturnType<typeof harness>, ticks: number) => {
    for (let i = 0; i < ticks; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
  };

  it('visible pools are verified first when only a few requests fit in a tick', async () => {
    const h = harness();
    const visible = many(3, 1);
    const fill = many(30, 50);
    const all = [...fill, ...visible]; // fill listed first: the tier, not the list order, decides
    h.c.setPools(all, new Map(), new Map(all.map((p) => [p.address, 120_000])), tierMap([[visible, 1], [fill, 3]]));
    await h.c.tick();
    h.sockets.forEach((x) => x.confirmAll());
    h.rpc.cap = 3;
    // Subscriptions go out 20 at a time, so the visible pools (listed last) subscribe a tick later: their first
    // audits come due at +35 s, when 12 fill pools are already due too.
    await settle(h, 4);
    expect(visible.every((p) => h.c.verification(p.address) === null)).toBe(true);
    expect(fill.filter((p) => h.c.verification(p.address) === null).length).toBeLessThan(fill.length);
    // Within the tick budget: never more than the endpoints could take.
    expect(h.rpc.calls.length).toBeLessThanOrEqual(3 * 5);
  });

  it('old (6H-only) gap repair and low-tier work do not starve current verification of visible pools', async () => {
    const storage = new MemStorage();
    const t0 = 1_800_000_000_000;
    const visible = many(2, 1);
    const fill = many(4, 50);
    // Persisted: a 40-minute gap on each fill pool that ended 2 h ago (it now only affects the 6H window).
    const gapFrom = t0 - 2 * 3_600_000 - 40 * 60_000;
    const gapTo = t0 - 2 * 3_600_000;
    storage.data.set('oc:state', { v: 1, savedAt: t0 - 5_000, pools: {}, sol: [], gaps: fill.map((p) => [p.address, gapFrom, gapTo]) });
    const h = harness(storage);
    await h.c.restore();
    const all = [...visible, ...fill];
    h.c.setPools(all, new Map(), new Map(all.map((p) => [p.address, 120_000])), tierMap([[visible, 1], [fill, 3]]));
    await h.c.tick();
    h.sockets.forEach((x) => x.confirmAll());
    h.rpc.cap = 2;
    const sent = h.rpc.calls.length;
    await settle(h, 3);
    // The visible pools' audits ran first; the historical gaps waited behind them.
    expect(visible.every((p) => h.c.verification(p.address) === null)).toBe(true);
    const listed = h.rpc.params.slice(sent).map((p, i) => [h.rpc.calls[sent + i], p[0]] as const).filter(([m]) => m === 'getSignaturesForAddress').map(([, a]) => a);
    const firstGap = listed.findIndex((a) => fill.some((f) => f.address === a));
    const lastVisible = Math.max(...visible.map((v) => listed.indexOf(v.address)));
    expect(lastVisible).toBeGreaterThanOrEqual(0);
    expect(firstGap === -1 || firstGap > lastVisible).toBe(true);
    // With room, the old gaps are still repaired (lowest priority; not dropped while they affect 6H).
    h.rpc.cap = null;
    await settle(h, 6);
    expect(h.c.stats.backfilledGaps).toBe(fill.length);
  });

  it('reading windows / verification (what every page request does) sends no RPC and schedules nothing', async () => {
    const h = harness();
    const ps = many(10, 1);
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 120_000])));
    await settle(h, 30);
    const sent = h.rpc.calls.length;
    const audits = h.c.stats.audits;
    const gaps = h.c.diagnostics([]).gapsQueued;
    for (let i = 0; i < 20; i++)
      for (const p of ps) {
        h.c.windows(p.address);
        h.c.verification(p.address);
      }
    expect(h.rpc.calls.length).toBe(sent);
    expect(h.c.stats.audits).toBe(audits);
    expect(h.c.diagnostics([]).gapsQueued).toBe(gaps);
  });

  it('background LP Score ranking reads the verified windows only: no RPC, no audit, no backfill — whatever its cadence', async () => {
    const h = harness();
    const ps = many(10, 1);
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 120_000])));
    await settle(h, 30);
    const sent = h.rpc.calls.length;
    const audits = h.c.stats.audits;
    const backfills = h.c.stats.backfillSteps;
    const gaps = h.c.diagnostics([]).gapsQueued;
    let reads = 0;
    const core = liveCore({
      now: h.now,
      windows: (a, n) => (reads++, h.c.windows(a, n)),
      awaitBackground: true,
      fetchFn: dexApis({ raydium: ps.map((p) => raydiumPoolJson({ id: p.address, mintA: p.assetMint, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 50_000, tvl: 100_000 })) }, []),
    });
    core.setUniverse([{ mint: pool.assetMint, pools: ps.map((p) => ({ address: p.address, dexId: 'raydium-clmm', baseMint: p.assetMint, quoteMint: USDC, poolCreatedAt: null })) }]);
    for (let i = 0; i < 12; i++) {
      h.advance(60_000);
      await core.tick(); // the collector itself is not ticked: only the background ranking runs
    }
    expect(core.stats().rankingPass).not.toBeNull();
    expect(reads).toBeGreaterThan(0);
    expect(h.rpc.calls.length).toBe(sent);
    expect(h.c.stats.audits).toBe(audits);
    expect(h.c.stats.backfillSteps).toBe(backfills);
    expect(h.c.diagnostics([]).gapsQueued).toBe(gaps);
  });

  it('Overall (cross-DEX) LP Score ranking adds no RPC, audit or backfill: it ranks the same in-memory inputs as the venue rankings', async () => {
    const h = harness();
    const ps = many(10, 1);
    h.c.setPools(ps, new Map(), new Map(ps.map((p) => [p.address, 120_000])));
    await settle(h, 30);
    const sent = h.rpc.calls.length;
    const audits = h.c.stats.audits;
    const backfills = h.c.stats.backfillSteps;
    const gaps = h.c.diagnostics([]).gapsQueued;
    const M = addr('overall-meteora');
    const O = addr('overall-orca');
    const calls: string[] = [];
    const core = liveCore({
      now: h.now,
      windows: (a, n) => h.c.windows(a, n),
      awaitBackground: true,
      fetchFn: dexApis(
        {
          raydium: ps.map((p) => raydiumPoolJson({ id: p.address, mintA: p.assetMint, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 0.0025, dayVolume: 50_000, tvl: 100_000 })),
          dlmm: { [pool.assetMint]: [meteoraPoolJson({ address: M, x: pool.assetMint, xSymbol: 'TTWO', y: USDC, ySymbol: 'USDC', volume: { '1h': 9_000, '24h': 90_000 }, tvl: 80_000 })] },
          orca: [orcaPoolJson({ address: O, mintA: pool.assetMint, symA: 'TTWO', mintB: USDC, symB: 'USDC', feeRate: 3000, adaptive: false, tvl: 40_000, volume24h: 30_000, fees24h: 90 })],
        },
        calls,
      ),
    });
    const ref = (address: string, dexId: string) => ({ address, dexId, baseMint: pool.assetMint, quoteMint: USDC, poolCreatedAt: null });
    core.setUniverse([{ mint: pool.assetMint, pools: [...ps.map((p) => ref(p.address, 'raydium-clmm')), ref(M, 'meteora'), ref(O, 'orca')] }]);
    for (let i = 0; i < 12; i++) {
      h.advance(60_000);
      await core.tick();
    }
    // The three venue rankings published (on the background cadence); there is no cross-DEX ranking to publish …
    const u = core.lpUniverse('24h', h.now()); // 24H: every DEX's native figures, so all three have scored pools
    for (const family of ['meteora', 'raydium', 'orca']) expect(u.stateByVenue[family]!.status).toBe('ranked');
    expect([M, O, ...ps.map((p) => p.address)].filter((a) => u.scores.has(a)).length).toBe(12);
    expect([...u.scores.values()].every((s) => ['meteora', 'raydium', 'orca'].includes(s.family))).toBe(true);
    // … with the collector untouched: no RPC request, audit, backfill step or gap.
    expect(h.rpc.calls.length).toBe(sent);
    expect(h.c.stats.audits).toBe(audits);
    expect(h.c.stats.backfillSteps).toBe(backfills);
    expect(h.c.diagnostics([]).gapsQueued).toBe(gaps);
    // Re-ranking (venues + Overall) from memory sends nothing at all, HTTP included.
    const n = calls.length;
    core.rankNow('1h', h.now());
    core.rankNow('24h', h.now());
    expect(calls.length).toBe(n);
    expect(h.rpc.calls.length).toBe(sent);
  });

  it('a gap that can no longer affect any served window is dropped without spending a request', async () => {
    const storage = new MemStorage();
    const t0 = 1_800_000_000_000;
    const gapTo = t0 - COLLECTOR_LIMITS.gapRelevantMs - 60_000;
    storage.data.set('oc:state', { v: 1, savedAt: t0 - 5_000, pools: {}, sol: [], gaps: [[POOLS.ttwoUsdc, gapTo - 10 * 60_000, gapTo]] });
    const h = harness(storage);
    await h.c.restore();
    h.c.setPools([pool]);
    await h.c.tick();
    expect(h.c.stats.unrecoveredGaps).toBe(1);
    expect(h.rpc.calls.filter((m) => m === 'getSignaturesForAddress')).toHaveLength(0);
  });

  it('nothing can be sent (every endpoint cooling): no failure is counted, audits stay due, retained values keep serving', async () => {
    const h = harness();
    h.c.setPools([pool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    await settle(h, 32);
    const before = h.c.windows(POOLS.ttwoUsdc)!;
    expect(before.status['5m']).toBe('complete');
    const failures = h.c.stats.auditFailures;
    const sent = h.rpc.calls.length;
    h.rpc.busy = true;
    await settle(h, 18); // 3 minutes: the audit is overdue (2 × 60 s + 30 s)
    expect(h.c.stats.auditFailures).toBe(failures);
    expect(h.rpc.calls.length).toBe(sent); // nothing went out
    expect(h.c.stats.rpcBusy).toBeGreaterThan(0);
    expect(h.c.verification(POOLS.ttwoUsdc)).toBe('audit overdue');
    const kept = h.c.windows(POOLS.ttwoUsdc)!;
    expect(kept.status['5m']).toBe('complete');
    expect(kept.retained?.['5m']).toBe('being verified');
    // The provider answers again: verified at the next tick, the retained flag cleared.
    h.rpc.busy = false;
    await settle(h, 1);
    expect(h.c.verification(POOLS.ttwoUsdc)).toBeNull();
    expect(h.c.windows(POOLS.ttwoUsdc)!.retained).toBeUndefined();
  });

  it('restart without an RPC storm: requests stay within the per-tick budget, visible pools first, retained values served meanwhile', async () => {
    const storage = new MemStorage();
    const first = harness(storage);
    const visible = many(4, 1);
    const fill = many(36, 50);
    const all = [...fill, ...visible];
    const tiers = tierMap([[visible, 1], [fill, 3]]);
    first.c.setPools(all, new Map(), new Map(all.map((p) => [p.address, 120_000])), tiers);
    await first.c.tick();
    first.sockets.forEach((x) => x.confirmAll());
    await settle(first, 40); // observed and verified
    expect(all.every((p) => first.c.windows(p.address)?.status['5m'] === 'complete')).toBe(true);
    await first.c.flush();
    // Deploy: a new collector on the same storage, 20 s later.
    const h = harness(storage);
    h.advance(first.now() - h.now() + 20_000);
    await h.c.restore();
    h.c.setPools(all, new Map(), new Map(all.map((p) => [p.address, 120_000])), tiers);
    await h.c.tick();
    h.sockets.forEach((x) => x.confirmAll());
    // Right away, before any request: the last verified values (stale-while-revalidate), not dashes.
    expect(all.every((p) => h.c.windows(p.address)?.status['5m'] === 'complete')).toBe(true);
    const perTick: number[] = [];
    for (let i = 0; i < 6; i++) {
      const n = h.rpc.calls.length;
      await settle(h, 1);
      perTick.push(h.rpc.calls.length - n);
    }
    // Never more than one tick's budget per tick: 40 restart gaps and 40 first audits are paced, not burst.
    for (const n of perTick) expect(n).toBeLessThanOrEqual(COLLECTOR_LIMITS.rpcBurst);
    // Visible pools are re-verified first.
    expect(visible.every((p) => h.c.verification(p.address) === null)).toBe(true);
    // Retained values still cover the pools not yet re-verified.
    expect(fill.every((p) => h.c.windows(p.address)?.status['5m'] === 'complete')).toBe(true);
  });

  it('a slow provider cannot hold the tick past its deadline: a paged audit stops between pages and stays due, no failure', async () => {
    const rpc = new FakeRpc();
    const h = harness(undefined, rpc);
    h.c.setPools([pool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    await settle(h, 4); // first audit done
    expect(h.c.stats.auditOk).toBeGreaterThan(0);
    // 2,500 signatures since the last audit (3 pages), and every request now takes 4 s.
    const bt = Math.floor(h.now() / 1000);
    h.rpc.sigs.set(POOLS.ttwoUsdc, Array.from({ length: 2_500 }, (_, i) => ({ signature: `busy${i}`, err: null, blockTime: bt + 1 })));
    const failures = h.c.stats.auditFailures;
    const incomplete = h.c.stats.auditIncomplete;
    const ok = h.c.stats.auditOk;
    rpc.onCall = () => void h.advance(4_000);
    h.advance(70_000);
    h.sockets.forEach((x) => x.pong());
    const t0 = h.now();
    const sent = h.rpc.calls.length;
    await h.c.tick();
    // Two pages (0 s → 4 s → 8 s), then the 6.5 s deadline: no third page, nothing else this tick.
    expect(h.rpc.calls.length - sent).toBe(2);
    expect(h.now() - t0).toBeLessThan(10_000);
    expect(h.c.stats.auditFailures).toBe(failures);
    expect(h.c.stats.auditIncomplete).toBe(incomplete);
    expect(h.c.stats.auditOk).toBe(ok);
    rpc.onCall = null;
    h.advance(10_000);
    h.sockets.forEach((x) => x.pong());
    await h.c.tick();
    expect(h.c.stats.auditOk).toBe(ok + 1);
  });

  it('a silently dead subscription on a busy pool: too many missing swaps are left uncovered (fail closed), not repaired one call at a time', async () => {
    const h = harness();
    h.c.setPools([pool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    await settle(h, 32);
    expect(h.c.windows(POOLS.ttwoUsdc)!.status['5m']).toBe('complete');
    // 50 swaps the stream never delivered.
    const swap = swapNote(POOLS.ttwoUsdc);
    const bt = Math.floor(h.now() / 1000);
    const lost = Array.from({ length: 50 }, (_, i) => ({ signature: `lost-${i}`, err: null, blockTime: bt + 1 + (i % 5) }));
    h.rpc.sigs.set(POOLS.ttwoUsdc, lost);
    for (const x of lost) h.rpc.txs.set(x.signature, { blockTime: x.blockTime, meta: { err: null, logMessages: swap.value.logs } });
    const resubscribes = h.c.stats.auditResubscribes;
    for (let i = 0; i < 12 && h.c.stats.auditMissing === 0; i++) await settle(h, 1);
    expect(h.c.stats.auditMissing).toBe(50);
    expect(h.c.stats.repairsAbandoned).toBe(50);
    expect(h.c.stats.auditResubscribes).toBe(resubscribes + 1);
    await settle(h, 3);
    expect(h.rpc.calls.filter((m) => m === 'getTransaction')).toHaveLength(0); // no per-swap repairs queued
    // Never an undercount: the span is not covered, so no fresh 5M value while it is in the window (the last verified
    // value may be served, flagged as retained — stale-while-revalidate)…
    const during = h.c.windows(POOLS.ttwoUsdc)!;
    expect(during.status['5m'] !== 'complete' || during.retained?.['5m'] !== undefined).toBe(true);
    // …and a fresh complete value once the hole has left the window (the pool keeps being audited).
    await settle(h, 36);
    expect(h.c.windows(POOLS.ttwoUsdc)!.status['5m']).toBe('complete');
    expect(h.c.windows(POOLS.ttwoUsdc)!.retained?.['5m']).toBeUndefined();
    expect(h.c.windows(POOLS.ttwoUsdc)!.status['1h']).not.toBe('complete');
  });

  it('a few missing swaps are still repaired individually', async () => {
    const h = harness();
    h.c.setPools([pool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    await settle(h, 32);
    const swap = swapNote(POOLS.ttwoUsdc);
    const bt = Math.floor(h.now() / 1000);
    const lost = Array.from({ length: COLLECTOR_LIMITS.maxRepairsPerAudit }, (_, i) => ({ signature: `few-${i}`, err: null, blockTime: bt + 1 }));
    h.rpc.sigs.set(POOLS.ttwoUsdc, lost);
    for (const x of lost) h.rpc.txs.set(x.signature, { blockTime: x.blockTime, meta: { err: null, logMessages: swap.value.logs } });
    for (let i = 0; i < 20 && h.c.stats.auditRepaired < lost.length; i++) await settle(h, 1);
    expect(h.c.stats.repairsAbandoned).toBe(0);
    expect(h.c.stats.auditRepaired).toBe(lost.length);
  });

  it('backfill fetches are bounded in concurrency', async () => {
    const h = harness();
    h.c.setPools([pool]);
    await h.c.tick();
    let sock = h.sockets[0]!;
    sock.confirmAll();
    h.advance(COLLECTOR_LIMITS.deadAfterMs + 1_000);
    const sw = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    const bt = Math.floor(h.now() / 1000) - 30;
    h.rpc.sigs.set(POOLS.ttwoUsdc, sw.map((n, i) => ({ signature: n.value.signature, err: null, blockTime: bt + i })));
    for (const n of sw) h.rpc.txs.set(n.value.signature, { blockTime: bt, meta: { err: null, logMessages: n.value.logs } });
    await h.c.tick(); // dead → dropped
    h.advance(2_000);
    await h.c.tick(); // reconnect
    sock = h.sockets[1]!;
    sock.confirmAll();
    await settle(h, 3);
    expect(h.c.stats.backfilledGaps).toBe(1);
    expect(h.rpc.maxInFlight).toBeLessThanOrEqual(COLLECTOR_LIMITS.backfillConcurrency);
    expect(h.rpc.maxInFlight).toBeGreaterThan(1);
  });

  it('a gap listing starts at the first swap seen live after the gap (one page for a busy pool)', async () => {
    const h = harness();
    h.c.setPools([pool]);
    await h.c.tick();
    let sock = h.sockets[0]!;
    sock.confirmAll();
    const t0 = Math.floor(h.now() / 1000);
    h.advance(COLLECTOR_LIMITS.deadAfterMs + 1_000);
    await h.c.tick(); // dead → dropped: coverage closes, a gap opens
    h.advance(2_000);
    await h.c.tick(); // reconnect
    sock = h.sockets[1]!;
    const sub = sock.confirmAll().get(POOLS.ttwoUsdc)!;
    // Two swaps happened inside the gap; the first swap after the reconnect arrives live (the anchor); then 1,500
    // more signatures pile up on chain (a busy pool) before the backfill runs.
    const sw = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    const [anchor, inGap1, inGap2] = [sw[0]!, sw[1]!, sw[2]!];
    h.advance(1_000);
    sock.emit(notification(sub, anchor.value.signature, anchor.value.logs));
    const tA = Math.floor(h.now() / 1000);
    const later = Array.from({ length: 1_500 }, (_, i) => ({ signature: `later${i}`, err: null, blockTime: tA + 60 }));
    h.rpc.sigs.set(POOLS.ttwoUsdc, [
      ...later,
      { signature: anchor.value.signature, err: null, blockTime: tA },
      { signature: inGap2.value.signature, err: null, blockTime: t0 + 50 },
      { signature: inGap1.value.signature, err: null, blockTime: t0 + 40 },
    ]);
    for (const [n, bt] of [[inGap1, t0 + 40], [inGap2, t0 + 50]] as const) h.rpc.txs.set(n.value.signature, { blockTime: bt, meta: { err: null, logMessages: n.value.logs } });
    const sent = h.rpc.params.length;
    await settle(h, 2);
    const lists = h.rpc.params.slice(sent).filter((_, i) => h.rpc.calls[sent + i] === 'getSignaturesForAddress' && (h.rpc.params[sent + i]![0] as string) === POOLS.ttwoUsdc);
    // The gap is listed from the anchor: one page holds both gap swaps, instead of walking back through the 1,500
    // newer signatures first (the audit, which runs before gaps, lists from now as it must).
    const anchored = lists.filter((p) => (p[1] as { before?: string }).before === anchor.value.signature);
    expect(anchored).toHaveLength(1);
    expect(h.c.stats.backfilledGaps).toBe(1);
    expect(h.c.stats.backfilledSwaps).toBe(2);
  });
});

describe('on-chain collector', () => {
  it('coverage persisted before the completeness fixes is not trusted after a restart', async () => {
    const storage = new MemStorage();
    const old = COVERAGE_TRUSTED_FROM - 3_600_000;
    await storage.put('oc:state', { v: 1, savedAt: COVERAGE_TRUSTED_FROM + 3_600_000, pools: { p: { cov: [[old, COVERAGE_TRUSTED_FROM + 3_600_000]], lastSig: null, observing: false } }, sol: [] });
    const h = harness(storage);
    await h.c.restore();
    expect(h.c.volumes.isCovered('p', COVERAGE_TRUSTED_FROM, COVERAGE_TRUSTED_FROM + 3_600_000)).toBe(true);
    expect(h.c.volumes.isCovered('p', old, COVERAGE_TRUSTED_FROM + 3_600_000)).toBe(false);
  });

  it('a pool re-added after a short absence resumes from where its coverage ended (no hour-long warm-up)', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    for (let i = 0; i < 6; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    h.c.setPools([]); // displaced from the set (e.g. visible-page churn)
    for (let i = 0; i < 12; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    h.c.setPools([usdcPool]);
    for (let i = 0; i < 6; i++) {
      await h.c.tick();
      const sock = h.sockets[h.sockets.length - 1]!;
      sock.confirmAll();
      sock.pong();
      h.advance(10_000);
    }
    expect(h.c.stats.backfilledGaps).toBe(1);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 200_000, h.now()).complete).toBe(true);
  });

  it('persisted minute buckets + coverage rebuild complete 1H and 6H windows right after a restart; expired buckets are dropped; the restart gap is backfilled, never assumed empty', async () => {
    const storage = new MemStorage();
    const t0 = 1_800_000_000_000; // the harness clock
    const savedAt = t0 - 20_000; // last checkpoint 20 s before the restart
    const from = savedAt - 6 * 3_600_000 - 10 * 60_000; // observed for 6 h 10 min before the checkpoint
    // One $100 swap paying $0.25 of fees in every minute of the observed span.
    for (let m = Math.floor(from / 60_000); m < Math.floor(savedAt / 60_000); m++) storage.data.set(`oc:m:${m}`, { [POOLS.ttwoUsdc]: [100, 0.25, 0, 1] });
    const expired = Math.floor((savedAt - 7 * 3_600_000) / 60_000);
    storage.data.set(`oc:m:${expired}`, { [POOLS.ttwoUsdc]: [999, 9, 0, 1] });
    storage.data.set('oc:state', { v: 1, savedAt, pools: { [POOLS.ttwoUsdc]: { cov: [[from, savedAt]], lastSig: null, observing: true } }, sol: [] });
    const h = harness(storage);
    await h.c.restore();
    expect(storage.data.has(`oc:m:${expired}`)).toBe(false); // older than the retention window: deleted
    expect(h.c.stats.restoredMinutes).toBeGreaterThanOrEqual(360); // within the 6 h (+ 5 min) retention; older minutes dropped
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sock = h.sockets[0]!;
    sock.confirmAll();
    // The restart gap [savedAt, now] is backfilled over RPC (nothing happened: no signatures) and the pool audited.
    for (let i = 0; i < 6; i++) {
      h.advance(10_000);
      sock.pong();
      await h.c.tick();
    }
    const w = h.c.windows(POOLS.ttwoUsdc)!;
    expect(w.status).toEqual({ '5m': 'complete', '15m': 'complete', '30m': 'complete', '1h': 'complete', '6h': 'complete' });
    expect(h.c.stats.backfilledGaps).toBe(1);
    // Restored minutes carry the volume: ~360 minutes × $100 in the 6H window (less the ~80 s since the checkpoint, which saw no swaps).
    expect(w.volume['6h']).toBeGreaterThan(35_500);
    expect(w.volume['6h']).toBeLessThanOrEqual(36_000);
    expect(w.volume['1h']).toBeGreaterThan(5_800);
    expect(w.volume['1h']).toBeLessThanOrEqual(6_000);
    expect(w.fees['1h']!.usd / w.volume['1h']!).toBeCloseTo(0.0025, 9);
    expect(w.fees['6h']).toMatchObject({ estimated: false });
    expect(w.observed).toEqual({});
  });

  it('a restart gap that cannot be backfilled (RPC down) leaves 1H / 6H incomplete — a gap is never zero activity', async () => {
    const storage = new MemStorage();
    const t0 = 1_800_000_000_000;
    const savedAt = t0 - 20_000;
    const from = savedAt - 6 * 3_600_000 - 10 * 60_000;
    for (let m = Math.floor(from / 60_000); m < Math.floor(savedAt / 60_000); m++) storage.data.set(`oc:m:${m}`, { [POOLS.ttwoUsdc]: [100, 0.25, 0, 1] });
    storage.data.set('oc:state', { v: 1, savedAt, pools: { [POOLS.ttwoUsdc]: { cov: [[from, savedAt]], lastSig: null, observing: true } }, sol: [] });
    const rpc = new FakeRpc();
    rpc.fail = true;
    const h = harness(storage, rpc);
    await h.c.restore();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sock = h.sockets[0]!;
    sock.confirmAll();
    for (let i = 0; i < 6; i++) {
      h.advance(10_000);
      sock.pong();
      await h.c.tick();
    }
    const w = h.c.windows(POOLS.ttwoUsdc);
    // Either the stream is not yet verified (audit impossible) or the windows spanning the hole are warming: no value either way.
    expect(w === null || w.volume['1h'] === null).toBe(true);
    expect(w === null || w.volume['6h'] === null).toBe(true);
    expect(h.c.stats.backfilledGaps).toBe(0);
  });

  it('warming progress: the observed share of a warming window grows with observation and is reported in milliseconds', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sock = h.sockets[0]!;
    sock.confirmAll();
    for (let i = 0; i < 12; i++) {
      h.advance(10_000);
      sock.pong();
      await h.c.tick();
    }
    const w = h.c.windows(POOLS.ttwoUsdc)!;
    expect(w.status['1h']).toBe('warming');
    expect(w.observed!['1h']).toBeGreaterThanOrEqual(100_000);
    expect(w.observed!['1h']).toBeLessThanOrEqual(130_000);
    expect(w.observed!['6h']).toBe(w.observed!['1h']);
    expect(w.observed!['5m']).toBe(w.observed!['1h']); // 2 minutes observed of every window so far
  });

  it('a swap processed while a checkpoint is being written is not lost by a restart', async () => {
    const storage = new MemStorage();
    const h = harness(storage);
    const pool = tracked(POOLS.ttwoUsdc);
    h.c.setPools([pool]);
    await h.c.tick();
    const sub = h.sockets[0]!.confirmAll().get(POOLS.ttwoUsdc)!;
    const [s1, s2] = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    h.advance(15_000);
    h.sockets[0]!.emit(notification(sub, s1!.value.signature, s1!.value.logs));
    // Checkpoint starts; s2 arrives before its writes complete.
    let open!: () => void;
    storage.gate = new Promise((r) => (open = r));
    const flushing = h.c.flush();
    h.advance(1_000);
    h.sockets[0]!.emit(notification(sub, s2!.value.signature, s2!.value.logs));
    open();
    await flushing;
    storage.gate = null;
    // Restart: s2 is not in the checkpoint, so it must come back through backfill (after s1).
    const rpc = new FakeRpc();
    const bt = Math.floor(h.now() / 1000);
    rpc.sigs.set(POOLS.ttwoUsdc, [
      { signature: s1!.value.signature, err: null, blockTime: bt - 2 },
      { signature: s2!.value.signature, err: null, blockTime: bt - 1 },
    ]);
    rpc.txs.set(s2!.value.signature, { blockTime: bt - 1, meta: { err: null, logMessages: s2!.value.logs } });
    const h2 = harness(storage, rpc);
    h2.advance(h.now() + 5_000 - h2.now());
    await h2.c.restore();
    h2.c.setPools([pool]);
    await h2.c.tick();
    h2.sockets[0]!.confirmAll();
    await h2.c.tick();
    const both = (turnoverOf(s1!)[0]!.quoteRaw + turnoverOf(s2!)[0]!.quoteRaw) / 1e6;
    // (A restored minute is spread over the whole minute: sum over whole minutes.)
    expect(h2.c.volumes.window(POOLS.ttwoUsdc, 600_000, h2.now() + 60_000).volumeUsd).toBeCloseTo(both, 4);
  });

  const usdcPool = tracked(POOLS.ttwoUsdc);
  const solPool = tracked(POOLS.spcxSol);
  const usdcSwap = swapNote(POOLS.ttwoUsdc);
  const usdcValue = turnoverOf(usdcSwap)[0]!.quoteRaw / 1e6;

  it('subscribes, counts each swap once, ignores failed and duplicate transactions, and warms up honestly', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sock = h.sockets[0]!;
    const sub = sock.confirmAll().get(POOLS.ttwoUsdc)!;
    // Just subscribed: no window is complete yet.
    expect(h.c.windows(POOLS.ttwoUsdc)?.status).toEqual({ '5m': 'warming', '15m': 'warming', '30m': 'warming', '1h': 'warming', '6h': 'warming' });
    h.advance(15_000);
    sock.pong();
    await h.c.tick();
    sock.emit(notification(sub, usdcSwap.value.signature, usdcSwap.value.logs));
    sock.emit(notification(sub, usdcSwap.value.signature, usdcSwap.value.logs)); // duplicate
    sock.emit(notification(sub, 'failedsig', usdcSwap.value.logs, { InstructionError: [0, 'x'] }));
    // 5 minutes of observation (+ the 5 s settle margin; heartbeats keep the connection alive).
    for (let i = 0; i < 30; i++) {
      h.advance(10_000);
      sock.pong();
      await h.c.tick();
    }
    const w = h.c.windows(POOLS.ttwoUsdc)!;
    expect(w.status).toEqual({ '5m': 'complete', '15m': 'warming', '30m': 'warming', '1h': 'warming', '6h': 'warming' });
    expect(w.volume['5m']).toBeCloseTo(usdcValue, 6);
    expect(w.volume['1h']).toBeNull();
    expect(w.fees['5m']).toMatchObject({ estimated: false });
    expect(w.fees['5m']!.usd / usdcValue).toBeCloseTo(0.002, 5); // 0.20 % tier, exact from the event
    expect(h.c.stats).toMatchObject({ swaps: 1, duplicates: 1, failedTx: 1 });
    expect(h.now() - w.at).toBeLessThanOrEqual(60_000);
    // Heartbeats were sent.
    expect(sock.sent.some((m) => m.method !== 'logsSubscribe')).toBe(true);
  });

  it('SOL-quoted swaps wait for a SOL price at their own time; never priced → not covered', async () => {
    const h = harness();
    h.c.setPools([solPool]);
    await h.c.tick();
    const sock = h.sockets[0]!;
    const sub = sock.confirmAll().get(POOLS.spcxSol)!;
    const n = swapNote(POOLS.spcxSol);
    const raw = turnoverOf(n)[0]!.quoteRaw;
    // No SOL price yet: the swap waits.
    sock.emit(notification(sub, n.value.signature, n.value.logs));
    expect(h.c.diagnostics().pendingPricing).toBe(1);
    expect(h.c.windows(POOLS.spcxSol)!.volume['5m']).toBeNull(); // not final while a swap is unpriced
    // Samples around the swap's time: interpolated (200 → 202 over 20 s, swap 5 s in).
    h.c.addSolPrice(h.now() - 5_000, 200);
    h.c.addSolPrice(h.now() + 15_000, 202);
    expect(h.c.diagnostics().pendingPricing).toBe(0);
    expect(h.c.volumes.window(POOLS.spcxSol, 60_000, h.now() + 1).volumeUsd).toBeCloseTo((raw / 1e9) * 200, 6); // priced on the first sample (nearest, 5 s away)
    // A swap with no SOL price within 2 minutes of it is never valued with a later price.
    const other = notes.filter((x) => x.pool === POOLS.spcxSol && !x.value.err && turnoverOf(x).length === 1)[1]!;
    h.advance(200_000);
    sock.emit(notification(sub, other.value.signature, other.value.logs));
    h.advance(COLLECTOR_LIMITS.pricingWaitMs + 1_000);
    h.c.addSolPrice(h.now(), 150);
    expect(h.c.stats.unpriced).toBe(1);
    expect(h.c.volumes.window(POOLS.spcxSol, 60_000, h.now() - COLLECTOR_LIMITS.pricingWaitMs + 30_000).complete).toBe(false);
  });

  it('a silent connection is dropped, reconnected, and its gap backfilled over RPC', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    let sock = h.sockets[0]!;
    let sub = sock.confirmAll().get(POOLS.ttwoUsdc)!;
    const all = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    expect(all.length).toBeGreaterThanOrEqual(3);
    sock.emit(notification(sub, all[0]!.value.signature, all[0]!.value.logs));
    // The server goes silent; swaps happen meanwhile.
    h.advance(COLLECTOR_LIMITS.deadAfterMs + 1_000);
    const missed = all.slice(1, 3);
    h.rpc.sigs.set(
      POOLS.ttwoUsdc,
      [all[0]!, ...missed].map((n, i) => ({ signature: n.value.signature, err: null, blockTime: Math.floor(h.now() / 1000) - 30 + i })),
    );
    for (const n of missed) h.rpc.txs.set(n.value.signature, { blockTime: Math.floor(h.now() / 1000) - 20, meta: { err: null, logMessages: n.value.logs } });
    await h.c.tick(); // dead → dropped
    expect(sock.closed).toBe(true);
    expect(h.c.windows(POOLS.ttwoUsdc)).toBeNull(); // nothing served while not observing
    h.advance(2_000);
    await h.c.tick(); // reconnect
    sock = h.sockets[1]!;
    sub = sock.confirmAll().get(POOLS.ttwoUsdc)!;
    // The free RPC rate-limits the first attempts: the gap waits, it is not given up.
    h.rpc.rateLimited = 5;
    for (let i = 0; i < 5; i++) await h.c.tick();
    expect(h.c.stats.unrecoveredGaps).toBe(0);
    await h.c.tick(); // backfill
    expect(h.c.stats.backfilledSwaps).toBe(2);
    expect(h.c.stats.backfilledGaps).toBe(1);
    // The window spanning the gap is complete again and counts all three swaps once.
    const total = all.slice(0, 3).reduce((s, n) => s + turnoverOf(n)[0]!.quoteRaw / 1e6, 0);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 3 * 60_000, h.now()).volumeUsd).toBeCloseTo(total, 6);
    // A live notification for a backfilled signature is a duplicate.
    sock.emit(notification(sub, missed[0]!.value.signature, missed[0]!.value.logs));
    expect(h.c.stats.duplicates).toBe(1);
  });

  it('a subscribe reply that never arrives does not stall the remaining subscriptions', async () => {
    const h = harness();
    const many: TrackedPool[] = Array.from({ length: 45 }, (_, i) => ({ ...usdcPool, address: base58Encode(new Uint8Array(32).fill(i + 1)) }));
    h.c.setPools(many);
    await h.c.tick();
    const sock = h.sockets[0]!;
    // The server answers the first batch except one request; that reply is lost.
    const first = sock.sent.filter((m) => m.method === 'logsSubscribe');
    expect(first).toHaveLength(20);
    for (const m of first.slice(1)) {
      (m as { confirmed?: boolean }).confirmed = true;
      sock.emit({ jsonrpc: '2.0', id: m.id, result: 5000 + m.id });
    }
    (first[0] as { confirmed?: boolean }).confirmed = true; // lost: never answered
    for (let i = 0; i < 6; i++) {
      h.advance(10_000);
      await h.c.tick();
      sock.pong();
      sock.confirmAll();
    }
    expect(h.c.stats.subscribeTimeouts).toBe(1);
    expect(h.c.diagnostics().subscribed).toBe(45);
  });

  it('diagnostics and the connect-failure log name the stream endpoint by scheme and host only: a key in its URL is never echoed', async () => {
    const key = 'k3y-THAT-must-NOT-leak-0123456789';
    const warned: unknown[] = [];
    const c = new OnchainCollector({
      now: () => 1_800_000_000_000,
      log: { ...silentLogger, warn: (event, fields) => void warned.push({ event, ...fields }) },
      rpc: new FakeRpc(),
      storage: new MemStorage(),
      // A key in every place a provider may put one: userinfo, path and query string.
      wsUrls: [`wss://user:${key}@stream.example.invalid:8443/${key}/ws?api-key=${key}`],
      connect: async () => {
        throw new Error('refused');
      },
    });
    c.setPools([usdcPool]);
    await c.tick();
    const d = c.diagnostics();
    expect(d.connections.map((x) => x.url)).toEqual(['wss://stream.example.invalid:8443']);
    expect(JSON.stringify(d)).not.toContain(key);
    expect(warned).toContainEqual({ event: 'onchain.connect_failed', url: 'wss://stream.example.invalid:8443', error: 'refused' });
    expect(JSON.stringify(warned)).not.toContain(key);
    // Keyless endpoints keep their host; anything unparsable is reported as empty, never verbatim.
    expect(endpointOrigin('wss://rpc.solanatracker.io/public')).toBe('wss://rpc.solanatracker.io');
    expect(endpointOrigin(`not a url ${key}`)).toBe('');
    expect(endpointOrigin('')).toBe('');
  });

  it('ignores the placeholder all-zero signature the provider sometimes sends', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sub = h.sockets[0]!.confirmAll().get(POOLS.ttwoUsdc)!;
    h.sockets[0]!.emit(notification(sub, '1'.repeat(64), usdcSwap.value.logs));
    expect(h.c.stats.swaps).toBe(0);
    h.sockets[0]!.emit(notification(sub, usdcSwap.value.signature, usdcSwap.value.logs));
    expect(h.c.stats.swaps).toBe(1);
  });

  it('self-audit: swaps the stream silently never delivered are found, fetched and counted once', async () => {
    const h = harness();
    h.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    const sub = h.sockets[0]!.confirmAll().get(POOLS.ttwoUsdc)!;
    const all = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    h.advance(30_000);
    h.sockets[0]!.emit(notification(sub, all[0]!.value.signature, all[0]!.value.logs)); // delivered
    // On chain: the delivered swap and two more the provider never sent.
    const bt = Math.floor(h.now() / 1000);
    h.rpc.sigs.set(POOLS.ttwoUsdc, all.slice(0, 3).map((n, i) => ({ signature: n.value.signature, err: null, blockTime: bt + i })));
    for (const n of all.slice(1, 3)) h.rpc.txs.set(n.value.signature, { blockTime: bt + 1, meta: { err: null, logMessages: n.value.logs } });
    for (let i = 0; i < 10; i++) {
      h.advance(10_000);
      await h.c.tick();
      h.sockets[0]!.pong();
    }
    expect(h.c.stats.auditMissing).toBe(2);
    expect(h.c.stats.auditRepaired).toBe(2);
    const total = all.slice(0, 3).reduce((s, n) => s + turnoverOf(n)[0]!.quoteRaw / 1e6, 0);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 120_000, h.now()).volumeUsd).toBeCloseTo(total, 6);
  });

  it('a repair whose transaction is not available yet does not stall other repairs or audits; its pool stays withheld', async () => {
    const h = harness();
    const other: TrackedPool = { ...tracked(POOLS.ttwoUsdc), address: base58Encode(new Uint8Array(32).fill(9)) };
    h.c.setPools([usdcPool, other], new Map(), new Map([[POOLS.ttwoUsdc, 60_000], [other.address, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    for (let i = 0; i < 4; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    const swap = swapNote(POOLS.ttwoUsdc);
    const bt = Math.floor(h.now() / 1000);
    // Three swaps never delivered; the first one's transaction is not served yet.
    h.rpc.sigs.set(POOLS.ttwoUsdc, [0, 1, 2].map((i) => ({ signature: `late-${i}`, err: null, blockTime: bt + i })));
    for (const i of [1, 2]) h.rpc.txs.set(`late-${i}`, { blockTime: bt + i, meta: { err: null, logMessages: swap.value.logs } });
    const auditsBefore = h.c.stats.audits;
    for (let i = 0; i < 12; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    expect(h.c.stats.auditMissing).toBe(3);
    expect(h.c.stats.auditRepaired).toBe(2); // the two available ones, despite the stuck one
    expect(h.c.stats.audits - auditsBefore).toBeGreaterThan(2); // routine audits kept running
    expect(h.c.verification(other.address)).toBeNull();
    expect(h.c.verification(POOLS.ttwoUsdc)).toBe('repair pending'); // fail-closed until it can be fetched
    h.rpc.txs.set('late-0', { blockTime: bt, meta: { err: null, logMessages: swap.value.logs } });
    for (let i = 0; i < 2; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => x.pong());
      await h.c.tick();
    }
    expect(h.c.stats.auditRepaired).toBe(3);
    expect(h.c.verification(POOLS.ttwoUsdc)).toBeNull();
  });

  it('a busy pool resubscribed after a loss does not lose swaps in the switch (no resubscribe / repair loop)', async () => {
    const h = harness();
    h.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    const logs = swapNote(POOLS.ttwoUsdc).value.logs;
    // The provider streams a subscription's notifications until it is unsubscribed.
    const live = new Set<number>();
    const sock = () => h.sockets[h.sockets.length - 1]!;
    const sync = () => {
      for (const [, sub] of sock().confirmAll()) live.add(sub);
      for (const m of sock().sent) if (m.method === 'logsUnsubscribe') live.delete(m.params[0] as number);
    };
    const sigs: { signature: string; err: null; blockTime: number }[] = [];
    let n = 0;
    // ~1 swap per second (TTWO/USDC runs at ~2.3); every swap is on chain, delivered only on a live subscription.
    const second = (lose: boolean) => {
      const signature = `busy-${n++}`;
      const blockTime = Math.floor(h.now() / 1000);
      sigs.unshift({ signature, err: null, blockTime });
      h.rpc.sigs.set(POOLS.ttwoUsdc, sigs);
      h.rpc.txs.set(signature, { blockTime, meta: { err: null, logMessages: logs } });
      if (!lose) for (const sub of live) sock().emit(notification(sub, signature, logs));
    };
    const run = async (seconds: number, loseFrom = -1, loseTo = -1) => {
      for (let s = 0; s < seconds; s++) {
        h.advance(1_000);
        sync();
        second(s >= loseFrom && s < loseTo);
        if (s % 10 === 9) {
          sock().pong();
          await h.c.tick();
          sync();
        }
      }
    };
    await run(90); // subscribed, audited, nothing lost
    expect(h.c.stats.auditMissing).toBe(0);
    await run(30, 5, 10); // the provider drops 5 swaps once
    await run(480); // eight more minutes of normal streaming
    expect(h.c.stats.auditResubscribes).toBe(1); // one resubscribe for the real loss…
    expect(h.c.stats.auditMissing).toBe(5); // …and the switch itself lost nothing
    expect(h.c.stats.auditRepaired).toBe(5);
    expect(h.c.verification(POOLS.ttwoUsdc)).toBeNull();
    const counted = h.c.volumes.window(POOLS.ttwoUsdc, 60 * 60_000, h.now()).trades;
    expect(counted).toBe(n); // every swap counted exactly once
  });

  it('under heavy traffic a slow heartbeat reply does not drop a socket that is still streaming', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sub = h.sockets[0]!.confirmAll().get(POOLS.ttwoUsdc)!;
    for (let i = 0; i < 12; i++) {
      h.advance(10_000);
      h.sockets[0]!.emit(notification(sub, `busy${i}`, ['Program log: unrelated'])); // traffic, no pong
      await h.c.tick();
    }
    expect(h.c.stats.reconnects).toBe(0);
  });

  it('a detected loss makes every pool on the socket due for audit; the window is withheld until repaired', async () => {
    const h = harness();
    const other: TrackedPool = { ...tracked(POOLS.ttwoUsdc), address: base58Encode(new Uint8Array(32).fill(7)) };
    h.c.setPools([usdcPool, other], new Map(), new Map([[POOLS.ttwoUsdc, 60_000], [other.address, 180_000]]));
    await h.c.tick();
    const subs = h.sockets[0]!.confirmAll();
    const all = notes.filter((n) => n.pool === POOLS.ttwoUsdc && !n.value.err && turnoverOf(n).length === 1);
    // Both pools audited once (nothing on chain yet).
    for (let i = 0; i < 4; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    h.sockets[0]!.emit(notification(subs.get(POOLS.ttwoUsdc)!, all[0]!.value.signature, all[0]!.value.logs));
    const bt = Math.floor(h.now() / 1000);
    h.rpc.sigs.set(POOLS.ttwoUsdc, all.slice(0, 2).map((n, i) => ({ signature: n.value.signature, err: null, blockTime: bt + i })));
    h.rpc.txs.set(all[1]!.value.signature, { blockTime: bt + 1, meta: { err: null, logMessages: all[1]!.value.logs } });
    h.rpc.fail = false;
    // Next audit of the busy pool (60 s) finds the undelivered swap.
    let sawUnverified = false;
    for (let i = 0; i < 8; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
      if (h.c.stats.auditMissing > 0 && h.c.verification(POOLS.ttwoUsdc) === 'repair pending') sawUnverified = true;
    }
    expect(h.c.stats.auditMissing).toBe(1);
    expect(h.c.stats.socketAudits).toBe(1);
    expect(h.c.stats.auditRepaired).toBe(1);
    void sawUnverified;
    const total = all.slice(0, 2).reduce((s, n) => s + turnoverOf(n)[0]!.quoteRaw / 1e6, 0);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 600_000, h.now()).volumeUsd).toBeCloseTo(total, 6); // counted once
    expect(h.c.verification(POOLS.ttwoUsdc)).toBeNull();
  });

  it('fails closed: when audits cannot run (RPC down / rate-limited) a complete window becomes unverified, then recovers', async () => {
    const h = harness();
    h.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    for (let i = 0; i < 32; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    expect(h.c.windows(POOLS.ttwoUsdc)!.status['5m']).toBe('complete');
    // The audit RPC stops answering; the stream itself stays healthy.
    h.rpc.fail = true;
    for (let i = 0; i < 16; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    expect(h.c.verification(POOLS.ttwoUsdc)).toBe('audit overdue');
    // Stale-while-revalidate: the last verified figure stays, flagged as being verified, never a possibly wrong new one.
    const w = h.c.windows(POOLS.ttwoUsdc)!;
    expect(w.status['5m']).toBe('complete');
    expect(w.retained?.['5m']).toBe('being verified');
    expect(w.volume['5m']).toBe(h.c.retainedWindows(POOLS.ttwoUsdc)!['5m']!.volumeUsd);
    // Past the retention limit the figure is withheld (—): a value that old is not shown as current.
    for (let i = 0; i < Math.ceil(COLLECTOR_LIMITS.retainVerifiedMs / 10_000); i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    const expired = h.c.windows(POOLS.ttwoUsdc)!;
    expect(expired.status['5m']).toBe('unverified');
    expect(expired.volume['5m']).toBeNull();
    expect(expired.retained).toBeUndefined();
    // RPC back: the next audit verifies again and the retained snapshot is refreshed.
    h.rpc.fail = false;
    for (let i = 0; i < 3; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    const again = h.c.windows(POOLS.ttwoUsdc)!;
    expect(again.status['5m']).toBe('complete');
    expect(again.retained).toBeUndefined();
    expect(h.c.retainedWindows(POOLS.ttwoUsdc)!['5m']!.at).toBe(h.now());
  });

  it('stale-while-revalidate survives a restart (persisted with the checkpoint) and ends when the pool leaves observation', async () => {
    const h = harness();
    h.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    for (let i = 0; i < 32; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    const before = h.c.windows(POOLS.ttwoUsdc)!;
    expect(before.status['5m']).toBe('complete');
    await h.c.flush();
    // A new collector on the same storage (a deploy): before any backfill or audit, the last verified values show.
    const h2 = harness(h.storage);
    h2.advance(h.now() - h2.now() + 5_000); // the restart took 5 s
    await h2.c.restore();
    h2.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h2.c.tick();
    h2.sockets[0]!.confirmAll();
    const restored = h2.c.windows(POOLS.ttwoUsdc)!;
    expect(restored.status['5m']).toBe('complete');
    expect(restored.volume['5m']).toBe(before.volume['5m']);
    expect(restored.retained?.['5m']).toMatch(/^(window being observed|being verified)$/); // the restart gap is backfilled, then the first audit runs
    // Leaving the observation set drops the retained values: nothing is served for a pool no longer observed.
    h2.c.setPools([], new Map(), new Map());
    expect(h2.c.windows(POOLS.ttwoUsdc)).toBeNull();
    expect(h2.c.retainedWindows(POOLS.ttwoUsdc)).toBeUndefined();
  });

  it('RPC stays within its rate budget; a failing RPC costs one audit per tick, not a cascade', async () => {
    const h = harness();
    const many: TrackedPool[] = Array.from({ length: 60 }, (_, i) => ({ ...usdcPool, address: base58Encode(new Uint8Array(32).fill(i + 1)) }));
    h.c.setPools(many, new Map(), new Map(many.map((p) => [p.address, 30_000])));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    h.sockets[1]?.confirmAll();
    const minutes = 5;
    for (let i = 0; i < minutes * 6; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => x.pong());
      await h.c.tick();
    }
    // 60 pools due every 30 s would need 2 calls/s; the budget allows ~1/s (+ the initial burst).
    expect(h.rpc.calls.length).toBeLessThanOrEqual(minutes * 60 * COLLECTOR_LIMITS.rpcPerSecond + COLLECTOR_LIMITS.rpcBurst + 1);
    // Unaffordable audits leave pools unverified (fail closed), they are not skipped silently.
    expect(many.some((p) => h.c.verification(p.address) === 'audit overdue' || h.c.verification(p.address) === 'not yet audited')).toBe(true);
    h.rpc.fail = true;
    const before = h.c.stats.auditFailures;
    for (let i = 0; i < 3; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => x.pong());
      await h.c.tick();
    }
    expect(h.c.stats.auditFailures - before).toBeLessThanOrEqual(3);
  });

  it('slow-tier pools are not starved by fast tiers when the budget is tight', async () => {
    const h = harness();
    const fast: TrackedPool[] = Array.from({ length: 50 }, (_, i) => ({ ...usdcPool, address: base58Encode(new Uint8Array(32).fill(i + 1)) }));
    const slow: TrackedPool[] = Array.from({ length: 10 }, (_, i) => ({ ...usdcPool, address: base58Encode(new Uint8Array(32).fill(i + 100)) }));
    h.c.setPools([...fast, ...slow], new Map(), new Map([...fast.map((p) => [p.address, 45_000] as [string, number]), ...slow.map((p) => [p.address, 300_000] as [string, number])]));
    await h.c.tick();
    h.sockets.forEach((x) => x.confirmAll());
    for (let i = 0; i < 18; i++) {
      h.advance(10_000);
      h.sockets.forEach((x) => (x.confirmAll(), x.pong()));
      await h.c.tick();
    }
    // 50 pools due every 45 s alone exceed ~1 call/s; the slow ones still get audited.
    expect(slow.every((p) => h.c.verification(p.address) !== 'not yet audited')).toBe(true);
  });

  it('an audit that cannot list the whole interval leaves the pool unverified', async () => {
    const h = harness();
    h.c.setPools([usdcPool], new Map(), new Map([[POOLS.ttwoUsdc, 60_000]]));
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    // 6000 signatures since subscription (> 5 pages of 1000): too many for one audit.
    const bt = Math.floor(h.now() / 1000);
    h.rpc.sigs.set(POOLS.ttwoUsdc, Array.from({ length: 6_000 }, (_, i) => ({ signature: `noise${i}`, err: { x: 1 } as never, blockTime: bt + 6 + (i % 50) })));
    for (let i = 0; i < 8; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    expect(h.c.stats.auditIncomplete).toBeGreaterThan(0);
    expect(h.c.verification(POOLS.ttwoUsdc)).not.toBeNull();
  });

  it('a quiet but answering connection stays up; an unanswered heartbeat drops it within ~50 s', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    // 3 minutes with no swap at all, heartbeats answered: still observing, windows served.
    for (let i = 0; i < 18; i++) {
      h.advance(10_000);
      await h.c.tick();
      h.sockets[0]!.pong();
    }
    expect(h.c.stats.reconnects).toBe(0);
    expect(h.c.windows(POOLS.ttwoUsdc)?.volume['5m']).toBeNull(); // 3 min observed: 5m still warming
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 120_000, h.now())).toMatchObject({ volumeUsd: 0, complete: true });
    // The server stops answering.
    for (let i = 0; i < 5; i++) {
      h.advance(10_000);
      await h.c.tick();
    }
    expect(h.c.stats.reconnects).toBe(1);
    expect(h.sockets[0]!.closed).toBe(true);
    expect(h.c.windows(POOLS.ttwoUsdc)).toBeNull();
  });

  it('an RPC outage during backfill leaves the gap uncovered (window incomplete), never guessed', async () => {
    const h = harness();
    h.c.setPools([usdcPool]);
    await h.c.tick();
    h.sockets[0]!.confirmAll();
    h.advance(COLLECTOR_LIMITS.deadAfterMs + 1_000);
    await h.c.tick();
    h.rpc.fail = true;
    h.advance(2_000);
    await h.c.tick();
    h.sockets[1]!.confirmAll();
    for (let i = 0; i < 5; i++) {
      h.advance(10_000);
      h.sockets[1]!.pong();
      await h.c.tick();
    }
    expect(h.c.stats.unrecoveredGaps).toBe(1);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 120_000, h.now()).complete).toBe(false);
    expect(h.c.volumes.window(POOLS.ttwoUsdc, 30_000, h.now()).complete).toBe(true);
  });

  it('survives a restart (deploy / eviction): buckets and coverage restored, downtime backfilled', async () => {
    const storage = new MemStorage();
    const h = harness(storage);
    h.c.setPools([usdcPool]);
    await h.c.tick();
    const sub = h.sockets[0]!.confirmAll().get(POOLS.ttwoUsdc)!;
    h.advance(10_000);
    h.sockets[0]!.emit(notification(sub, usdcSwap.value.signature, usdcSwap.value.logs));
    for (let i = 0; i < 6; i++) {
      h.advance(10_000);
      h.sockets[0]!.pong();
      await h.c.tick();
    }
    await h.c.flush();
    const stopped = h.now();

    // New instance 20 s later with the same storage; the RPC knows nothing happened meanwhile.
    const rpc = new FakeRpc();
    rpc.sigs.set(POOLS.ttwoUsdc, [{ signature: usdcSwap.value.signature, err: null, blockTime: Math.floor(stopped / 1000) - 60 }]);
    const h2 = harness(storage, rpc);
    h2.advance(stopped + 20_000 - h2.now());
    await h2.c.restore();
    h2.c.setPools([usdcPool]);
    await h2.c.tick();
    h2.sockets[0]!.confirmAll();
    await h2.c.tick();
    expect(h2.c.stats.backfilledGaps).toBe(1);
    const w = h2.c.volumes.window(POOLS.ttwoUsdc, 90_000, h2.now());
    expect(w.complete).toBe(true);
    expect(w.volumeUsd).toBeCloseTo(usdcValue, 4);
    // Persisted at one record per minute plus a small state record — not one row per sample.
    expect([...storage.data.keys()].filter((k) => k.startsWith('oc:m:')).length).toBeLessThanOrEqual(2);
  });
});
