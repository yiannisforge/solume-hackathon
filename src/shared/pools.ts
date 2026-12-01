/**
 * Pool presentation rules shared by the Worker (API) and the browser: links,
 * fee values per timeframe and the DEX INFO summary. Pure functions only.
 */
import { TIMEFRAMES, type Timeframe } from './domain';

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface PoolLink {
  label: string;
  url: string;
  /** The pool's page on its own DEX (shown first). */
  native?: boolean;
}

/**
 * Direct link to the pool on its native DEX, only for URL patterns verified to
 * resolve on that DEX's current app. Unknown DEXes get no native link.
 */
export function nativePoolLink(dexId: string, address: string, poolType?: string | null): PoolLink | null {
  if (!BASE58.test(address)) return null;
  switch (dexId) {
    case 'meteora':
      // Solume's "meteora" id is Meteora DLMM.
      return poolType && poolType !== 'DLMM' ? null : { label: 'Meteora', url: `https://app.meteora.ag/dlmm/${address}`, native: true };
    case 'meteora-dlmm-pro':
      return { label: 'Meteora', url: `https://app.meteora.ag/dlmm-pro/${address}`, native: true };
    case 'meteora-damm-v2':
      return { label: 'Meteora', url: `https://app.meteora.ag/dammv2/${address}`, native: true };
    case 'raydium-clmm':
      return { label: 'Raydium', url: `https://raydium.io/clmm/create-position/?pool_id=${address}`, native: true };
    case 'raydium-cpmm':
    case 'raydium':
      return { label: 'Raydium', url: `https://raydium.io/liquidity/increase/?mode=add&pool_id=${address}`, native: true };
    case 'orca':
      return { label: 'Orca', url: `https://www.orca.so/pools/${address}`, native: true };
    default:
      return null;
  }
}

/** GMGN token chart for the exact verified mint. */
export function gmgnTokenLink(mint: string): PoolLink | null {
  return BASE58.test(mint) ? { label: 'GMGN', url: `https://gmgn.ai/sol/token/${mint}` } : null;
}

/** Native DEX (exact pool) · GMGN (token chart) · DEX Screener (exact pool) · Solscan (pool account). */
export function poolLinks(dexId: string, address: string, assetMint: string, poolType?: string | null): PoolLink[] {
  if (!BASE58.test(address)) return [];
  const native = nativePoolLink(dexId, address, poolType);
  const gmgn = gmgnTokenLink(assetMint);
  return [
    ...(native ? [native] : []),
    ...(gmgn ? [gmgn] : []),
    { label: 'DEX Screener', url: `https://dexscreener.com/solana/${address}` },
    { label: 'Solscan', url: `https://solscan.io/account/${address}` },
  ];
}

// ---- Fees -------------------------------------------------------------------------

/** Trading fees for one window: reported by the DEX, or estimated (labelled ≈). */
export interface FeeValue {
  usd: number;
  estimated: boolean;
}

/**
 * Structural fee configuration of a pool, as its DEX reports it:
 *   fixed   — one configured rate; volume × rate is the fee actually charged
 *   dynamic — the rate varies (Meteora DLMM, Orca adaptive, Raydium dynamic,
 *             DAMM v2 dynamic/scheduled), so volume × rate is never used
 */
export interface FeeModel {
  kind: 'fixed' | 'dynamic';
  /** Configured (base) rate in percent, e.g. 0.25. */
  ratePct: number | null;
}

export type FeeWindows = Record<Timeframe, FeeValue | null>;

export const NO_FEES: FeeWindows = { '5m': null, '15m': null, '30m': null, '1h': null, '6h': null, '24h': null };

/**
 * ≈ LP-fee estimate for a fixed-fee pool with a live volume but no reported fee: volume × the configured rate × the
 * pool's LP share (the part of the trade fee LPs keep — Meteora's observed share, Raydium / Orca's configured share).
 * Nothing for a dynamic / adaptive fee, an unknown rate or an unknown share: never overstated. The pool rows
 * (poolFees) and the LP Score (lpInputFor) both use this one function, so a row's ≈ figure is the score's fee input.
 */
export function estimateLpFees(volumeUsd: number | null, model: FeeModel | null, lpFeeShare: number | null): FeeValue | null {
  if (model?.kind !== 'fixed' || model.ratePct === null || !(model.ratePct >= 0)) return null;
  if (volumeUsd === null || !Number.isFinite(volumeUsd) || lpFeeShare === null || !Number.isFinite(lpFeeShare)) return null;
  return { usd: ((volumeUsd * model.ratePct) / 100) * lpFeeShare, estimated: true };
}

/**
 * Fee revenue per timeframe from a live snapshot: the DEX-reported value wins, unchanged; otherwise a fixed-rate pool
 * with a live volume gets the ≈ estimate (estimateLpFees: volume × rate × LP share). Dynamic / adaptive pools, unknown
 * fee models and an unknown LP share stay null (—).
 */
export function poolFees(
  reported: Partial<Record<Timeframe, FeeValue | null>> | null | undefined,
  volumes: Record<Timeframe, number | null>,
  model: FeeModel | null,
  lpFeeShare: number | null,
): FeeWindows {
  const out: FeeWindows = { ...NO_FEES };
  for (const tf of TIMEFRAMES) {
    const r = reported?.[tf];
    if (r && Number.isFinite(r.usd)) {
      out[tf] = { usd: r.usd, estimated: r.estimated };
      continue;
    }
    out[tf] = estimateLpFees(volumes[tf], model, lpFeeShare);
  }
  return out;
}

// ---- DEX INFO ---------------------------------------------------------------------

export interface DexInfo {
  poolType: string | null;
  binStep: number | null;
  tickSpacing: number | null;
  feeRatePct: number | null;
  /** 'dynamic' (DLMM, Raydium dynamic, DAMM v2 dynamic/scheduled), 'adaptive' (Orca), or null for a fixed rate. */
  variableFee: 'dynamic' | 'adaptive' | null;
}

export function formatFeePct(pct: number): string {
  if (pct === 0) return '0%';
  return `${pct < 0.01 ? pct.toFixed(4).replace(/0+$/, '') : pct.toFixed(2)}%`;
}

/** "DLMM · Bin 10 · 0.10%", "CLMM · Tick 60 · 0.25%", "Whirlpool · Tick 96 · 0.65% + adaptive". */
export function dexInfoSummary(info: DexInfo): string | null {
  const parts: string[] = [];
  if (info.poolType) parts.push(info.poolType);
  if (info.binStep !== null) parts.push(`Bin ${info.binStep}`);
  if (info.tickSpacing !== null) parts.push(`Tick ${info.tickSpacing}`);
  if (info.feeRatePct !== null) parts.push(`${formatFeePct(info.feeRatePct)}${info.variableFee && info.poolType !== 'DLMM' ? ` + ${info.variableFee}` : ''}`);
  return parts.length > 0 ? parts.join(' · ') : null;
}
