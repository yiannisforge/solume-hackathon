/**
 * Where an asset's eligible volume trades, and which Meteora pools lead it.
 * Shared by the Worker (API) and the browser; pure functions only.
 */
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from './domain';
import { dexFamilyName } from './eligibility';

export interface SplitPoolInput {
  family: string;
  /** The pool's DEX has a free live source (Meteora, Raydium, Orca). */
  measured: boolean;
  /** The pool's market values were refreshed within the last 60 s. */
  live: boolean;
  /** Live volume for the selected timeframe (null = the DEX does not report it). */
  volume: number | null;
  /** Live 24 h volume, used to judge whether a pool missing the timeframe matters. */
  volume24h: number | null;
}

export interface DexShare {
  family: string;
  name: string;
  volume: number;
  share: number;
}

export interface VolumeSplit {
  /** ok = trustworthy split; none = no eligible volume in the timeframe; unavailable = coverage insufficient. */
  status: 'ok' | 'none' | 'unavailable';
  reason: string | null;
  /** True when the split is unavailable only because pool data is being refreshed. */
  refreshing: boolean;
  /** Σ live eligible pool volume (freshEligiblePoolVolume) for the timeframe. */
  total: number | null;
  shares: DexShare[];
  meteoraShare: number | null;
  top: DexShare | null;
  /** DEXes with eligible pools that no free source can measure (disclosed, not counted). */
  unmeasured: string[];
}

/**
 * A measured pool without a value for the timeframe is ignored only when its
 * live 24 h volume is at most this share of the asset's live 24 h pool volume.
 */
export const IMMATERIAL_SHARE_24H = 0.02;

/**
 * freshEligiblePoolVolume by DEX family, using only pools refreshed within 60 s.
 * The denominator is eligible pool volume, never Jupiter's headline volume.
 *
 * The split is trustworthy only if every measured pool that matters has a live
 * value for the timeframe:
 *   - a live pool with 0 volume over 24 h has 0 in every shorter window;
 *   - a live pool whose DEX does not report the timeframe is ignored only if it
 *     is immaterial (≤ 2 % of live 24 h pool volume), otherwise → unavailable;
 *   - a pool not refreshed within 60 s → unavailable (refreshing).
 * Pools on DEXes without a free source are disclosed as unmeasured.
 */
export function computeVolumeSplit(pools: readonly SplitPoolInput[], tf: Timeframe): VolumeSplit {
  const unmeasured = [...new Set(pools.filter((p) => !p.measured).map((p) => dexFamilyName(p.family)))].sort();
  const base = { shares: [], meteoraShare: null, top: null, total: null, unmeasured, refreshing: false };
  const measured = pools.filter((p) => p.measured);
  if (measured.length === 0) {
    return { ...base, status: 'unavailable', reason: pools.length === 0 ? 'No eligible pools' : 'No eligible pool on a measurable DEX' };
  }

  const stale = measured.filter((p) => !p.live);
  if (stale.length > 0) return { ...base, status: 'unavailable', reason: 'Pool data refreshing', refreshing: true };

  const total24h = measured.reduce((s, p) => s + (p.volume24h ?? 0), 0);
  const counted: { family: string; volume: number }[] = [];
  const notReported = new Set<string>();
  for (const p of measured) {
    if (p.volume !== null) counted.push({ family: p.family, volume: p.volume });
    else if (p.volume24h === 0) counted.push({ family: p.family, volume: 0 });
    else if (p.volume24h !== null && total24h > 0 && p.volume24h <= IMMATERIAL_SHARE_24H * total24h) continue;
    else notReported.add(dexFamilyName(p.family));
  }
  if (notReported.size > 0) {
    const names = [...notReported].sort().join(', ');
    return { ...base, status: 'unavailable', reason: `${names} ${notReported.size === 1 ? 'does' : 'do'} not publish ${TIMEFRAME_LABEL_SHORT[tf]} pool volume` };
  }

  const total = counted.reduce((s, c) => s + c.volume, 0);
  if (total <= 0) return { ...base, status: 'none', reason: 'No eligible pool volume in this timeframe', total: 0 };
  const byFamily = new Map<string, number>();
  for (const c of counted) byFamily.set(c.family, (byFamily.get(c.family) ?? 0) + c.volume);
  const shares = [...byFamily.entries()]
    .map(([family, volume]) => ({ family, name: dexFamilyName(family), volume, share: volume / total }))
    .filter((s) => s.volume > 0)
    .sort((a, b) => b.volume - a.volume);
  return {
    status: 'ok',
    reason: null,
    refreshing: false,
    total,
    shares,
    meteoraShare: (byFamily.get('meteora') ?? 0) / total,
    top: shares[0] ?? null,
    unmeasured,
  };
}

// ---- Meteora: best pool per quote -----------------------------------------------

export interface MeteoraCandidate {
  address: string;
  quoteKind: 'USDC' | 'SOL' | null;
  /** Live selected-timeframe volume (null = unavailable). */
  volume: number | null;
  liquidityUsd: number | null;
}

export interface MeteoraSelection<P> {
  usdc: P | null;
  sol: P | null;
  /** Remaining eligible Meteora pools, by selected-timeframe volume (desc). */
  others: P[];
}

const byVolume = <P extends MeteoraCandidate>(a: P, b: P) =>
  (b.volume ?? -1) - (a.volume ?? -1) || (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) || a.address.localeCompare(b.address);

/**
 * The top eligible Meteora pool per quote (USDC, SOL) by selected-timeframe
 * volume; everything else goes to "View other Meteora pools", without
 * duplicating the two primaries. Pools without a live volume rank last.
 */
export function selectMeteoraPools<P extends MeteoraCandidate>(pools: readonly P[]): MeteoraSelection<P> {
  const sorted = [...pools].sort(byVolume);
  const usdc = sorted.find((p) => p.quoteKind === 'USDC') ?? null;
  const sol = sorted.find((p) => p.quoteKind === 'SOL') ?? null;
  return { usdc, sol, others: sorted.filter((p) => p !== usdc && p !== sol) };
}
