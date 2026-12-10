/**
 * Market Activity: where an asset trades across Solana DEXes, from CoinGecko's on-chain pool data.
 *
 * Pure calculations shared by the Worker and the frontend (no runtime dependencies). Every figure here describes the
 * pools CoinGecko indexes for the asset ("CoinGecko-covered pools"), never the whole of Solana, and none of it feeds
 * the LP Score or the pool listings (those stay Meteora's own figures).
 *
 * Rules that keep the numbers honest:
 *   - one snapshot per pool, counted once (deduplicated by address), the same pools in every period compared;
 *   - a window CoinGecko did not report is unknown (null), never zero; a period without trades has no share (null),
 *     never 0 %;
 *   - CoinGecko counts buys and sells of a pool's BASE token: in a pool where the asset is the QUOTE token they are
 *     swapped (buying the base token there is selling the asset);
 *   - liquidity is the reserve of pools that traded in the last 24 hours only: reserves of untraded pools are valued
 *     from stale prices and can be wildly wrong;
 *   - a rising share is never called rising volume: the dollar volume is compared separately.
 */
import { TIMEFRAMES, type Timeframe } from './domain';

/** One pool as CoinGecko's on-chain API reports it, normalised. USD figures; null = not reported. */
export interface ActivityPool {
  address: string;
  /** CoinGecko's DEX id (meteora, meteora-dlmm-pro, meteora-damm-v2, raydium-clmm, orca, …). */
  dexId: string;
  name: string | null;
  baseMint: string;
  quoteMint: string;
  /** Rolling-window USD volume. */
  volume: Record<Timeframe, number | null>;
  /** Transactions buying / selling the pool's BASE token in each window. */
  buys: Record<Timeframe, number | null>;
  sells: Record<Timeframe, number | null>;
  /** USD volume of trades buying / selling the pool's BASE token in each window (buy + sell = volume). */
  buyUsd: Record<Timeframe, number | null>;
  sellUsd: Record<Timeframe, number | null>;
  /** Both sides of the pool, USD. */
  reserveUsd: number | null;
  /** When Solume fetched this snapshot (unix ms). */
  at: number;
}

export const METEORA_DLMM = 'meteora';
export const METEORA_DLMM_PRO = 'meteora-dlmm-pro';
export const METEORA_DAMM_V2 = 'meteora-damm-v2';
/** "Combined DLMM" = DLMM + DLMM Pro (CoinGecko's ids, checked against Meteora's own pool types: 230 of 230 match). */
export const isDlmm = (dexId: string): boolean => dexId === METEORA_DLMM || dexId === METEORA_DLMM_PRO;
export const isMeteora = (dexId: string): boolean => dexId === METEORA_DLMM || dexId.startsWith('meteora-');

const DEX_LABELS: Record<string, string> = {
  meteora: 'Meteora DLMM',
  'meteora-dlmm-pro': 'Meteora DLMM Pro',
  'meteora-damm-v2': 'Meteora DAMM v2',
  'meteora-damm': 'Meteora DAMM v1',
  'meteora-dbc': 'Meteora DBC',
  'raydium-clmm': 'Raydium CLMM',
  raydium: 'Raydium',
  'raydium-launchlab': 'Raydium LaunchLab',
  orca: 'Orca',
  zerofi: 'ZeroFi',
  'pump-fun': 'Pump.fun',
  pumpswap: 'PumpSwap',
  byreal: 'Byreal',
  humidifi: 'HumidiFi',
  manifest: 'Manifest',
  hadron: 'Hadron',
  stonkfun: 'Stonk.fun',
  'jup-lend-amm': 'Jupiter Lend AMM',
  'pancakeswap-v3-solana': 'PancakeSwap v3',
};

/** Display name of a CoinGecko DEX id (a known label, else the id in title case). */
export function dexLabel(dexId: string): string {
  return (
    DEX_LABELS[dexId] ??
    dexId
      .split('-')
      .map((w) => (w.length <= 2 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
      .join(' ')
  );
}

/** Thresholds of the share-movement reading (exported for the UI's wording and for tests). */
export const MOVEMENT = {
  /** Percentage points the DLMM share must move to count as a shift. */
  shiftPp: 5,
  /** Minimum covered volume in the last hour, and per hour over the preceding 23, for a share to mean anything. */
  minHourlyUsd: 1_000,
  /** DLMM dollar volume within ±10 % of its 23-hour hourly average is "in line". */
  volumeBand: 0.1,
  /** A window may exceed the window that contains it by this much (rolling windows are refreshed asynchronously). */
  nestedRatio: 1.001,
  nestedUsd: 1,
} as const;

export interface DexActivity {
  dexId: string;
  label: string;
  meteora: boolean;
  /** Pools of this DEX that traded in the last 24 hours. */
  pools: number;
  /** Selected-timeframe volume (USD) and its share of the covered total; share null when nothing traded. */
  volume: number;
  share: number | null;
  /** Reserve of the pools that traded in the last 24 hours, and its share. */
  liquidityUsd: number;
  liquidityShare: number | null;
  /** Transactions buying / selling the ASSET in the selected timeframe (re-oriented where the asset is the quote token). */
  buys: number;
  sells: number;
  /** USD volume buying / selling the ASSET in the selected timeframe (re-oriented the same way). */
  buyUsd: number;
  sellUsd: number;
  /** The part of `volume` that comes from pool figures fetched longer ago than the timeframe allows (see ActivityFreshness); absent when none. */
  lateVolume?: number;
}

export interface TypeActivity {
  pools: number;
  volume: number;
  share: number | null;
  liquidityUsd: number;
  /** As DexActivity.lateVolume. */
  lateVolume?: number;
}

/**
 * How old a pool figure may be and still describe the selected window: a 5-minute figure fetched more than five
 * minutes ago describes five minutes that are over. The short windows allow their own length; the longer ones the
 * slowest refresh interval plus a missed round (`maxAgeMs`, given by the caller).
 */
export const WINDOW_FRESH_MS: Partial<Record<Timeframe, number>> = { '5m': 5 * 60_000, '15m': 15 * 60_000, '30m': 30 * 60_000 };

export const FRESHNESS = {
  /** Up to this share of the window's volume (and at least this many USD) may come from late figures and the view is still current: the asset list's rule. */
  lateShare: 0.01,
  lateMinUsd: 1,
  /** From this share on the view is stale, not partly late. */
  staleShare: 0.5,
} as const;

export interface ActivityFreshness {
  /**
   * fresh = the selected window's figures are current. partial = a part of its volume (more than 1 %) comes from pool
   * figures fetched longer ago than the window allows: the totals and shares include them, the DEXes concerned carry
   * `lateVolume`. stale = half or more does, or some pool figure is older than any refresh schedule allows.
   * A pool with no figure for the window at all is counted in `missingWindow`, never as zero.
   */
  state: 'fresh' | 'partial' | 'stale';
  /** The oldest a pool figure may be for this window (ms). */
  limitMs: number;
  /** Volume of the window from late figures, its share of the window's covered volume (null when nothing traded), and the pools concerned. */
  lateVolume: number;
  lateShare: number | null;
  latePools: number;
}

export type MovementStatus = 'towards' | 'away' | 'stable' | 'thin' | 'no_trades';

export interface ShareMovement {
  /**
   * towards / away = the combined DLMM share moved by at least MOVEMENT.shiftPp percentage points; stable = it did not;
   * thin = too little covered volume in one of the periods to read a share; no_trades = nothing traded in the last hour.
   */
  status: MovementStatus;
  lastHour: { dlmmUsd: number; totalUsd: number; share: number | null };
  /** The 23 hours before the last hour: each pool's 24h volume minus its 1h volume. */
  prior23h: { dlmmUsd: number; totalUsd: number; share: number | null; dlmmHourlyUsd: number; totalHourlyUsd: number };
  /** Last-hour share minus prior-23-hour share, in percentage points; null when either share is undefined. */
  changePp: number | null;
  /** DLMM dollar volume in the last hour ÷ its hourly average over the preceding 23 hours; null when that average is 0. */
  dlmmVolumeRatio: number | null;
  /** The dollar-volume reading, stated separately from the share: above / below / in line with the 23-hour hourly average. */
  dlmmVolumeTrend: 'above' | 'below' | 'in_line' | null;
  /** Pools the comparison used, and pools left out of BOTH periods (a window missing, or 1h above 24h). */
  pools: number;
  excluded: number;
}

export interface MarketActivity {
  timeframe: Timeframe;
  /** Pools counted (deduplicated), and how many of them traded in the last 24 hours / in the selected timeframe. */
  pools: number;
  tradedPools24h: number;
  tradedPools: number;
  /** Pools without a figure for the selected timeframe (left out of its totals). */
  missingWindow: number;
  totals: { volume: number; liquidityUsd: number; buys: number; sells: number; buyUsd: number; sellUsd: number };
  /** By DEX, largest selected-timeframe volume first (then liquidity). Only DEXes with a pool that traded in 24 hours. */
  dexes: DexActivity[];
  /** Meteora by pool type; `dlmmCombined` = DLMM + DLMM Pro. */
  meteora: { dlmm: TypeActivity; dlmmPro: TypeActivity; dammV2: TypeActivity; dlmmCombined: TypeActivity };
  /** Combined DLMM share, last hour against the preceding 23 hours (independent of the selected timeframe). */
  movement: ShareMovement;
  /** Fetch times (unix ms) of the oldest and newest pool snapshot used; null without pools. */
  asOf: { oldest: number; newest: number } | null;
  /** Whether the selected window's figures are current; present when the caller gave the time (the API always does), null without pools. */
  freshness?: ActivityFreshness | null;
}

const pos = (v: number | null | undefined): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const known = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** One snapshot per pool address: the most recently fetched wins. */
export function dedupePools(pools: readonly ActivityPool[]): ActivityPool[] {
  const byAddress = new Map<string, ActivityPool>();
  for (const p of pools) {
    const cur = byAddress.get(p.address);
    if (!cur || p.at > cur.at) byAddress.set(p.address, p);
  }
  return [...byAddress.values()];
}

/**
 * Buys / sells of the ASSET in a pool (transaction counts and USD volume): as reported when it is the base token,
 * swapped when it is the quote token. A figure the source did not report counts as 0 here and is null in the pool.
 */
export function orientedTrades(pool: ActivityPool, mint: string, tf: Timeframe): { buys: number; sells: number; buyUsd: number; sellUsd: number } | null {
  const asBase = pool.baseMint === mint;
  if (!asBase && pool.quoteMint !== mint) return null;
  const b = pos(pool.buys[tf]);
  const s = pos(pool.sells[tf]);
  const bu = pos(pool.buyUsd[tf]);
  const su = pos(pool.sellUsd[tf]);
  return asBase ? { buys: b, sells: s, buyUsd: bu, sellUsd: su } : { buys: s, sells: b, buyUsd: su, sellUsd: bu };
}

/**
 * Combined DLMM share of covered volume: the last hour against the 23 hours before it, from ONE snapshot per pool.
 * A pool enters both periods or neither: it needs a 1h and a 24h figure that do not contradict each other
 * (1h ≤ 24h); the prior period is its 24h volume minus its 1h volume.
 */
export function shareMovement(input: readonly ActivityPool[]): ShareMovement {
  const pools = dedupePools(input);
  let used = 0;
  let excluded = 0;
  const last = { dlmm: 0, total: 0 };
  const prior = { dlmm: 0, total: 0 };
  for (const p of pools) {
    const h1 = p.volume['1h'];
    const h24 = p.volume['24h'];
    if (!known(h1) || !known(h24) || h1 > h24 * MOVEMENT.nestedRatio + MOVEMENT.nestedUsd) {
      // Left out of both periods. A pool that reports nothing at all is not an inconsistency worth counting.
      if (known(h1) || known(h24)) excluded++;
      continue;
    }
    used++;
    const before = Math.max(0, h24 - h1);
    last.total += h1;
    prior.total += before;
    if (isDlmm(p.dexId)) {
      last.dlmm += h1;
      prior.dlmm += before;
    }
  }
  const lastShare = last.total > 0 ? last.dlmm / last.total : null;
  const priorShare = prior.total > 0 ? prior.dlmm / prior.total : null;
  const changePp = lastShare !== null && priorShare !== null ? (lastShare - priorShare) * 100 : null;
  const dlmmHourly = prior.dlmm / 23;
  const ratio = dlmmHourly > 0 ? last.dlmm / dlmmHourly : null;
  const trend = ratio === null ? null : ratio > 1 + MOVEMENT.volumeBand ? 'above' : ratio < 1 - MOVEMENT.volumeBand ? 'below' : 'in_line';
  let status: MovementStatus;
  if (last.total <= 0) status = 'no_trades';
  else if (last.total < MOVEMENT.minHourlyUsd || prior.total < MOVEMENT.minHourlyUsd * 23 || changePp === null) status = 'thin';
  else if (changePp >= MOVEMENT.shiftPp) status = 'towards';
  else if (changePp <= -MOVEMENT.shiftPp) status = 'away';
  else status = 'stable';
  return {
    status,
    lastHour: { dlmmUsd: last.dlmm, totalUsd: last.total, share: lastShare },
    prior23h: { dlmmUsd: prior.dlmm, totalUsd: prior.total, share: priorShare, dlmmHourlyUsd: dlmmHourly, totalHourlyUsd: prior.total / 23 },
    changePp,
    dlmmVolumeRatio: ratio,
    dlmmVolumeTrend: trend,
    pools: used,
    excluded,
  };
}

/** The asset's activity across its CoinGecko-covered pools for one timeframe. */
export function computeMarketActivity(input: readonly ActivityPool[], mint: string, timeframe: Timeframe, clock?: { now: number; maxAgeMs: number }): MarketActivity {
  // Only pools the asset is actually a side of (a defensive filter: the source is queried by token).
  const pools = dedupePools(input).filter((p) => p.baseMint === mint || p.quoteMint === mint);
  const byDex = new Map<string, DexActivity>();
  const type = (): TypeActivity => ({ pools: 0, volume: 0, share: null, liquidityUsd: 0 });
  const meteora = { dlmm: type(), dlmmPro: type(), dammV2: type(), dlmmCombined: type() };
  const totals = { volume: 0, liquidityUsd: 0, buys: 0, sells: 0, buyUsd: 0, sellUsd: 0 };
  let traded24 = 0;
  let traded = 0;
  let missingWindow = 0;
  let oldest = Number.POSITIVE_INFINITY;
  let newest = 0;
  const limitMs = clock ? Math.min(WINDOW_FRESH_MS[timeframe] ?? clock.maxAgeMs, clock.maxAgeMs) : 0;
  let lateVolume = 0;
  let latePools = 0;
  const addLate = (x: { lateVolume?: number }, v: number) => {
    x.lateVolume = (x.lateVolume ?? 0) + v;
  };

  for (const p of pools) {
    oldest = Math.min(oldest, p.at);
    newest = Math.max(newest, p.at);
    const active24 = pos(p.volume['24h']) > 0;
    const windowKnown = known(p.volume[timeframe]);
    if (!windowKnown) missingWindow++;
    const v = pos(p.volume[timeframe]);
    if (active24) traded24++;
    if (v > 0) traded++;
    // A DEX appears once one of its pools traded in the last 24 hours (or in the selected window).
    if (!active24 && v <= 0) continue;
    const liquidity = active24 ? pos(p.reserveUsd) : 0;
    const trades = orientedTrades(p, mint, timeframe);
    let d = byDex.get(p.dexId);
    if (!d) {
      d = { dexId: p.dexId, label: dexLabel(p.dexId), meteora: isMeteora(p.dexId), pools: 0, volume: 0, share: null, liquidityUsd: 0, liquidityShare: null, buys: 0, sells: 0, buyUsd: 0, sellUsd: 0 };
      byDex.set(p.dexId, d);
    }
    d.pools++;
    d.volume += v;
    d.liquidityUsd += liquidity;
    d.buys += trades?.buys ?? 0;
    d.sells += trades?.sells ?? 0;
    d.buyUsd += trades?.buyUsd ?? 0;
    d.sellUsd += trades?.sellUsd ?? 0;
    totals.volume += v;
    // A figure for the window that was fetched longer ago than the window allows: counted as it is, and said.
    const late = clock !== undefined && v > 0 && clock.now - p.at > limitMs;
    if (late) {
      lateVolume += v;
      latePools++;
      addLate(d, v);
    }
    totals.liquidityUsd += liquidity;
    totals.buys += trades?.buys ?? 0;
    totals.sells += trades?.sells ?? 0;
    totals.buyUsd += trades?.buyUsd ?? 0;
    totals.sellUsd += trades?.sellUsd ?? 0;
    const kinds: TypeActivity[] = [];
    if (p.dexId === METEORA_DLMM) kinds.push(meteora.dlmm, meteora.dlmmCombined);
    else if (p.dexId === METEORA_DLMM_PRO) kinds.push(meteora.dlmmPro, meteora.dlmmCombined);
    else if (p.dexId === METEORA_DAMM_V2) kinds.push(meteora.dammV2);
    for (const k of kinds) {
      k.pools++;
      k.volume += v;
      k.liquidityUsd += liquidity;
      if (late) addLate(k, v);
    }
  }

  const dexes = [...byDex.values()];
  for (const d of dexes) {
    d.share = totals.volume > 0 ? d.volume / totals.volume : null;
    d.liquidityShare = totals.liquidityUsd > 0 ? d.liquidityUsd / totals.liquidityUsd : null;
  }
  for (const k of Object.values(meteora)) k.share = totals.volume > 0 ? k.volume / totals.volume : null;
  dexes.sort((a, b) => b.volume - a.volume || b.liquidityUsd - a.liquidityUsd || a.dexId.localeCompare(b.dexId));

  return {
    timeframe,
    pools: pools.length,
    tradedPools24h: traded24,
    tradedPools: traded,
    missingWindow,
    totals,
    dexes,
    meteora,
    movement: shareMovement(pools),
    asOf: pools.length > 0 ? { oldest, newest } : null,
    ...(clock ? { freshness: pools.length > 0 ? freshnessOf(lateVolume, latePools, totals.volume, limitMs, clock.now - oldest > clock.maxAgeMs) : null } : {}),
  };
}

function freshnessOf(lateVolume: number, latePools: number, volume: number, limitMs: number, overdue: boolean): ActivityFreshness {
  const lateShare = volume > 0 ? lateVolume / volume : null;
  const material = lateVolume > Math.max(FRESHNESS.lateMinUsd, volume * FRESHNESS.lateShare);
  const state = overdue || (material && (lateShare ?? 0) >= FRESHNESS.staleShare) ? 'stale' : material ? 'partial' : 'fresh';
  return { state, limitMs, lateVolume, lateShare, latePools };
}

/** Covered volume per timeframe: the sum over the asset's pools (deduplicated); null when no pool reports the window. */
export function coveredVolumes(input: readonly ActivityPool[], mint: string): Record<Timeframe, number | null> {
  const pools = dedupePools(input).filter((p) => p.baseMint === mint || p.quoteMint === mint);
  const out = {} as Record<Timeframe, number | null>;
  for (const tf of TIMEFRAMES) {
    let sum = 0;
    let any = false;
    for (const p of pools) {
      const v = p.volume[tf];
      if (!known(v)) continue;
      any = true;
      sum += v;
    }
    out[tf] = any ? sum : null;
  }
  return out;
}
