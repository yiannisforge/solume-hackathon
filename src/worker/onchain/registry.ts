/**
 * Which Raydium / Orca pools the on-chain collector observes, how often each is
 * audited, and their token order (read from the pool accounts, never assumed).
 *
 * Measured coverage (D1 native 24 h, 2026-10-21): global top 75 pools ∪, for
 * each of the top-50 Markets assets, its pools until ≥ 95 % of that asset's
 * Raydium/Orca volume = 114 pools, 95.3 % of all eligible Raydium/Orca volume,
 * and every top-50 asset at ≥ 95 % of its own (global top-100 alone: 95.7 %
 * of volume but only 29 of 49 such assets at ≥ 95 %).
 *
 * Priority (dynamic interest overrides the baseline):
 *   1. every eligible pool of an expanded asset (always, even above the cap; its
 *      material pools audited every 30 s);
 *   2. the 95 % set of each asset visible on the Markets page;
 *   3. baseline: global top 75 ∪ 95 % sets of the top-50 Markets assets;
 *   4. recently active pools (by 24 h volume) up to the cap.
 * Audit cadence by volume tier: expanded 30 s, the 20 busiest pools 60 s, the
 * next busiest (top 60) 120 s, everything else 300 s — stretched if the total
 * would exceed the audit budget (0.7 audits/s within the ~1 RPC call/s budget).
 */
import { USDC_MINT, WSOL_MINT, isEligiblePool } from '../../shared/eligibility';
import { base64ToBytes, base58Encode } from '../lib/base58';
import { chunk } from '../lib/util';
import { PROGRAM_IDS } from './events';
import type { RpcClient } from './rpc';
import type { OnchainKind, TrackedPool } from './turnover';

export const SELECTION = {
  globalTop: 75,
  marketsAssets: 50,
  /** Pools per asset until this share of its Raydium/Orca 24 h volume. */
  assetCoverage: 0.95,
  /** Cap for everything except expanded assets. */
  cap: 140,
  /** Pools of one expanded asset (all of its eligible pools, normally far fewer). */
  perExpandedAsset: 40,
  busiest: 20,
  active: 60,
  auditExpandedMs: 30_000,
  auditBusyMs: 60_000,
  auditActiveMs: 120_000,
  auditBaseMs: 300_000,
  /**
   * Total audit demand (audits/s) the selection may create: the collector's RPC
   * budget is ~1 call/s and repairs / backfill need the rest. Above it, the
   * slower tiers (≥ 120 s) are stretched (≤ 10 min); expanded and busiest keep theirs.
   */
  auditBudgetPerSec: 0.7,
  auditMaxMs: 600_000,
} as const;

export const ONCHAIN_DEX_KINDS: Record<string, OnchainKind> = {
  'raydium-clmm': 'raydium-clmm',
  'raydium-cpmm': 'raydium-cpmm',
  orca: 'orca',
};

/** Mint offsets in each pool account (token 0 / A, token 1 / B) and the owning program. */
const LAYOUT: Record<OnchainKind, { program: string; mint0: number; mint1: number; minLength: number }> = {
  'raydium-clmm': { program: PROGRAM_IDS.raydiumClmm, mint0: 73, mint1: 105, minLength: 1544 },
  'raydium-cpmm': { program: PROGRAM_IDS.raydiumCpmm, mint0: 168, mint1: 200, minLength: 232 },
  orca: { program: PROGRAM_IDS.orcaWhirlpool, mint0: 101, mint1: 181, minLength: 245 },
};

export interface PoolCandidate {
  address: string;
  dexId: string;
  assetMint: string;
  quoteMint: string;
  volume24h: number;
}

interface Row {
  address: string;
  dex_id: string;
  base_mint: string;
  quote_mint: string;
  rwa_mint: string | null;
  volume_24h: number | null;
}

/**
 * Raydium/Orca candidates with their stored 24 h volume, and the top Markets
 * assets (Jupiter 24 h headline volume, among assets with an eligible pool).
 * One read every ~10 minutes.
 */
export async function loadCandidates(db: D1Database): Promise<{ onchain: PoolCandidate[]; marketsRank: string[] }> {
  const res = await db
    .prepare(
      `SELECT p.address, p.dex_id, p.base_mint, p.quote_mint, p.rwa_mint, s.volume_24h
         FROM pools p JOIN assets a ON a.mint = p.rwa_mint
         LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
        WHERE p.network = 'solana' AND a.verification_status IN ('verified', 'corroborated')`,
    )
    .all<Row>();
  const onchain: PoolCandidate[] = [];
  const withPools = new Set<string>();
  for (const r of res.results ?? []) {
    const asset = r.rwa_mint;
    if (!asset || !isEligiblePool({ baseMint: r.base_mint, quoteMint: r.quote_mint, dexId: r.dex_id }, asset)) continue;
    withPools.add(asset);
    if (!ONCHAIN_DEX_KINDS[r.dex_id]) continue;
    onchain.push({
      address: r.address,
      dexId: r.dex_id,
      assetMint: asset,
      quoteMint: r.base_mint === asset ? r.quote_mint : r.base_mint,
      volume24h: r.volume_24h ?? 0,
    });
  }
  const ranked = await db
    .prepare(
      `SELECT t.mint FROM token_market_state t JOIN assets a ON a.mint = t.mint AND a.verification_status IN ('verified', 'corroborated')
        WHERE t.volume_24h IS NOT NULL ORDER BY t.volume_24h DESC LIMIT 300`,
    )
    .all<{ mint: string }>();
  const marketsRank = (ranked.results ?? []).map((r) => r.mint).filter((m) => withPools.has(m));
  return { onchain, marketsRank };
}

export interface Selection {
  /** In priority order. */
  pools: PoolCandidate[];
  /** Pool → audit interval. */
  auditMs: Map<string, number>;
  counts: { expanded: number; visible: number; baseline: number; fill: number };
  /** Pool → scheduling tier for a constrained RPC: 0 expanded, 1 visible, 2 baseline, 3 fill (lowest wins). */
  tiers: Map<string, number>;
  /** Expected audits per second after budgeting. */
  auditRate: number;
}

/** An asset's pools (by volume) until they hold ≥ 95 % of its Raydium/Orca 24 h volume. */
export function coverageSet(byAsset: Map<string, PoolCandidate[]>, mint: string, share: number = SELECTION.assetCoverage): PoolCandidate[] {
  const ps = (byAsset.get(mint) ?? []).filter((p) => p.volume24h > 0);
  const total = ps.reduce((a, p) => a + p.volume24h, 0);
  const out: PoolCandidate[] = [];
  let acc = 0;
  for (const p of ps) {
    if (acc >= share * total) break;
    out.push(p);
    acc += p.volume24h;
  }
  return out;
}

/** Priority order, cap and audit cadence (see header). */
export function selectPools(
  candidates: PoolCandidate[],
  marketsRank: string[],
  interest: { expanded: string[]; visible: string[] },
  cap: number = SELECTION.cap,
): Selection {
  const byVolume = [...candidates].sort((a, b) => b.volume24h - a.volume24h || a.address.localeCompare(b.address));
  const byAsset = new Map<string, PoolCandidate[]>();
  for (const c of byVolume) byAsset.set(c.assetMint, [...(byAsset.get(c.assetMint) ?? []), c]);
  const busiest = new Set(byVolume.slice(0, SELECTION.busiest).map((c) => c.address));
  const active = new Set(byVolume.slice(0, SELECTION.active).map((c) => c.address));
  const cadence = (c: PoolCandidate, floor: number) =>
    Math.min(floor, busiest.has(c.address) ? SELECTION.auditBusyMs : active.has(c.address) ? SELECTION.auditActiveMs : SELECTION.auditBaseMs);
  const out: PoolCandidate[] = [];
  const auditMs = new Map<string, number>();
  const counts = { expanded: 0, visible: 0, baseline: 0, fill: 0 };
  const tiers = new Map<string, number>();
  const TIER: Record<keyof typeof counts, number> = { expanded: 0, visible: 1, baseline: 2, fill: 3 };
  const add = (c: PoolCandidate, ms: number, kind: keyof typeof counts, capped: boolean) => {
    if (auditMs.has(c.address)) {
      auditMs.set(c.address, Math.min(auditMs.get(c.address)!, ms));
      tiers.set(c.address, Math.min(tiers.get(c.address) ?? 3, TIER[kind]));
      return true;
    }
    if (capped && out.length - counts.expanded >= cap) return false;
    out.push(c);
    auditMs.set(c.address, ms);
    tiers.set(c.address, TIER[kind]);
    counts[kind]++;
    return true;
  };
  // 1. Expanded: every eligible pool, above the cap if need be.
  // Material pools (95 % set) of an expanded asset are audited every 30 s; its other pools follow their tier.
  for (const m of interest.expanded) {
    const material = new Set(coverageSet(byAsset, m).map((c) => c.address));
    for (const c of (byAsset.get(m) ?? []).slice(0, SELECTION.perExpandedAsset))
      add(c, material.has(c.address) ? SELECTION.auditExpandedMs : cadence(c, SELECTION.auditBaseMs), 'expanded', false);
  }
  // 2. Visible page: each asset's 95 % set.
  for (const m of interest.visible) for (const c of coverageSet(byAsset, m)) add(c, cadence(c, SELECTION.auditBaseMs), 'visible', true);
  // 3. Baseline.
  const baseline = new Set(byVolume.slice(0, SELECTION.globalTop).map((c) => c.address));
  for (const m of marketsRank.slice(0, SELECTION.marketsAssets)) for (const c of coverageSet(byAsset, m)) baseline.add(c.address);
  for (const c of byVolume) if (baseline.has(c.address)) add(c, cadence(c, SELECTION.auditBaseMs), 'baseline', true);
  // 4. Recently active pools up to the cap.
  for (const c of byVolume) {
    if (c.volume24h <= 0 || out.length - counts.expanded >= cap) break;
    add(c, cadence(c, SELECTION.auditBaseMs), 'fill', true);
  }
  // Keep total audit demand within budget: stretch only the slower tiers.
  const rate = (pred: (ms: number) => boolean) => [...auditMs.values()].filter(pred).reduce((a, ms) => a + 1000 / ms, 0);
  const fixed = rate((ms) => ms < SELECTION.auditActiveMs);
  const flex = rate((ms) => ms >= SELECTION.auditActiveMs);
  if (fixed + flex > SELECTION.auditBudgetPerSec && flex > 0) {
    const factor = flex / Math.max(0.05, SELECTION.auditBudgetPerSec - fixed);
    for (const [a, ms] of auditMs) if (ms >= SELECTION.auditActiveMs) auditMs.set(a, Math.min(SELECTION.auditMaxMs, Math.round(ms * factor)));
  }
  return { pools: out, auditMs, counts, tiers, auditRate: Math.round(rate(() => true) * 100) / 100 };
}

const QUOTE_OF: Record<string, { quote: 'USDC' | 'SOL'; decimals: number }> = {
  [USDC_MINT]: { quote: 'USDC', decimals: 6 },
  [WSOL_MINT]: { quote: 'SOL', decimals: 9 },
};

/** Accounts per getMultipleAccounts call: PublicNode's keyless HTTP allows at most 10 (-32602 above that). */
export const RESOLVE_BATCH = 10;

/**
 * Token order from the pool accounts (getMultipleAccounts, RESOLVE_BATCH per call). A pool
 * whose owner program or mints do not match its D1 identity is not tracked.
 * Results are cached by address (pool token order never changes). If the RPC fails part-way, the pools resolved so
 * far are returned (in priority order, so the most important come first) and the rest are tried on the next update,
 * instead of tracking nothing at all.
 */
export async function resolvePools(rpc: RpcClient, candidates: PoolCandidate[], cache: Map<string, TrackedPool | null>, onError?: (err: unknown) => void): Promise<TrackedPool[]> {
  const todo = candidates.filter((c) => !cache.has(c.address));
  for (const batch of chunk(todo, RESOLVE_BATCH)) {
    try {
      const res = await rpc.call<{ value: ({ owner: string; data: [string, string] | string } | null)[] }>('getMultipleAccounts', [
        batch.map((c) => c.address),
        { encoding: 'base64', commitment: 'confirmed' },
      ]);
      batch.forEach((c, i) => cache.set(c.address, trackedFromAccount(c, res.value?.[i] ?? null)));
    } catch (err) {
      if (!onError) throw err;
      onError(err);
      break;
    }
  }
  return candidates.map((c) => cache.get(c.address)).filter((p): p is TrackedPool => !!p);
}

/**
 * The resolved registry survives restarts (Durable Object storage): a pool account's program, mints and quote index
 * never change, so after a deploy the selection is tracked at once instead of being re-resolved 10 accounts at a
 * time through the keyless quota (measured 31 Oct 2026: 2 minutes, tracked 10 → 140). Pools that did not resolve
 * (null) are not kept: they are retried after a restart.
 */
export const REGISTRY_CACHE_MAX = 2_000;
const KINDS = new Set(Object.values(ONCHAIN_DEX_KINDS));

export function savedRegistry(cache: Map<string, TrackedPool | null>): TrackedPool[] {
  return [...cache.values()].filter((p): p is TrackedPool => !!p).slice(-REGISTRY_CACHE_MAX);
}

/** Load a saved registry into the cache (entries already in it win; malformed entries are ignored). Returns how many were loaded. */
export function restoreRegistry(cache: Map<string, TrackedPool | null>, saved: unknown): number {
  if (!Array.isArray(saved)) return 0;
  let n = 0;
  for (const x of saved as Partial<TrackedPool>[]) {
    if (
      !x ||
      typeof x.address !== 'string' ||
      !KINDS.has(x.kind as OnchainKind) ||
      (x.quote !== 'USDC' && x.quote !== 'SOL') ||
      typeof x.quoteMint !== 'string' ||
      (x.quoteIndex !== 0 && x.quoteIndex !== 1) ||
      typeof x.quoteDecimals !== 'number' ||
      typeof x.assetMint !== 'string' ||
      cache.has(x.address)
    )
      continue;
    cache.set(x.address, {
      address: x.address,
      kind: x.kind as OnchainKind,
      quote: x.quote,
      quoteMint: x.quoteMint,
      quoteIndex: x.quoteIndex,
      quoteDecimals: x.quoteDecimals,
      assetMint: x.assetMint,
    });
    n++;
  }
  return n;
}

export function trackedFromAccount(c: PoolCandidate, account: { owner: string; data: [string, string] | string } | null): TrackedPool | null {
  const kind = ONCHAIN_DEX_KINDS[c.dexId];
  const q = QUOTE_OF[c.quoteMint];
  if (!kind || !q || !account) return null;
  const layout = LAYOUT[kind];
  if (account.owner !== layout.program) return null;
  const data = base64ToBytes(typeof account.data === 'string' ? account.data : account.data[0]);
  if (data.length < layout.minLength) return null;
  const m0 = base58Encode(data.subarray(layout.mint0, layout.mint0 + 32));
  const m1 = base58Encode(data.subarray(layout.mint1, layout.mint1 + 32));
  let quoteIndex: 0 | 1;
  if (m0 === c.quoteMint && m1 === c.assetMint) quoteIndex = 0;
  else if (m1 === c.quoteMint && m0 === c.assetMint) quoteIndex = 1;
  else return null;
  return { address: c.address, kind, quote: q.quote, quoteMint: c.quoteMint, quoteIndex, quoteDecimals: q.decimals, assetMint: c.assetMint };
}
