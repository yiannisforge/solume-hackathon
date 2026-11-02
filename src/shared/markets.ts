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
  /** The timeframe is measured on-chain for this pool but observation has not yet spanned it. */
  warming?: boolean;
  /** The timeframe is measured on-chain for this pool (it is in the observed set). */
  onchain?: boolean;
  /** Observed in full, but not currently verified against the chain (audit overdue / repair pending). */
  unverified?: boolean;
  /** In the observation set, but its on-chain stream is down (no window can be measured now). */
  down?: boolean;
}

/** Families whose short windows come from the on-chain layer. */
const ONCHAIN_FAMILIES = new Set(['raydium', 'orca']);
/**
 * With on-chain short windows, the split is authoritative only when pools with
 * a verified value represent at least this share of the asset's known
 * Raydium/Orca 24 h volume (unless the remainder is immaterial overall).
 */
export const ONCHAIN_MIN_COVERAGE = 0.95;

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

  // Raydium / Orca short windows measured on-chain: require coverage of their known volume.
  const ro = measured.filter((p) => ONCHAIN_FAMILIES.has(p.family));
  const strict = tf !== '24h' && ro.some((p) => p.onchain);
  if (strict) {
    const known = ro.reduce((s, p) => s + (p.volume24h ?? 0), 0);
    const uncovered = ro.filter((p) => p.volume === null && (p.volume24h ?? 0) > 0);
    const uncoveredVol = uncovered.reduce((s, p) => s + (p.volume24h ?? 0), 0);
    if (known > 0 && uncoveredVol > (1 - ONCHAIN_MIN_COVERAGE) * known && uncoveredVol > IMMATERIAL_SHARE_24H * total24h) {
      const names = (ps: readonly SplitPoolInput[]) => [...new Set(ps.map((p) => dexFamilyName(p.family)))].sort().join(', ');
      const label = TIMEFRAME_LABEL_SHORT[tf];
      // Untracked pools alone below the bar → coverage; otherwise say what is pending.
      const untrackedVol = uncovered.filter((p) => !p.warming && !p.unverified && !p.down).reduce((s2, p) => s2 + (p.volume24h ?? 0), 0);
      const reason =
        untrackedVol > (1 - ONCHAIN_MIN_COVERAGE) * known && untrackedVol > IMMATERIAL_SHARE_24H * total24h
          ? `Raydium/Orca ${label} coverage ${Math.floor((1 - untrackedVol / known) * 100)}% (needs ${ONCHAIN_MIN_COVERAGE * 100}%)`
          : uncovered.some((p) => p.down)
            ? `${names(uncovered.filter((p) => p.down))} ${label} on-chain data unavailable`
            : uncovered.some((p) => p.warming)
              ? `${names(uncovered.filter((p) => p.warming))} ${label} volume warming up`
              : `${names(uncovered.filter((p) => p.unverified))} ${label} volume being verified`;
      return { ...base, status: 'unavailable', reason };
    }
  }

  const counted: { family: string; volume: number }[] = [];
  const notReported = new Set<string>();
  const warming = new Set<string>();
  const down = new Set<string>();
  for (const p of measured) {
    if (p.volume !== null) counted.push({ family: p.family, volume: p.volume });
    else if (strict && ONCHAIN_FAMILIES.has(p.family))
      continue; // within the uncovered ≤ 5 % checked above
    else if (p.volume24h === 0) counted.push({ family: p.family, volume: 0 });
    else if (p.volume24h !== null && total24h > 0 && p.volume24h <= IMMATERIAL_SHARE_24H * total24h) continue;
    else if (p.warming) warming.add(dexFamilyName(p.family));
    else if (p.down) down.add(dexFamilyName(p.family));
    else notReported.add(dexFamilyName(p.family));
  }
  if (down.size > 0) {
    // Observed pools whose on-chain stream is down: unavailable now (not "outside the observation set").
    return { ...base, status: 'unavailable', reason: `${[...down].sort().join(', ')} ${TIMEFRAME_LABEL_SHORT[tf]} on-chain data unavailable` };
  }
  if (warming.size > 0 && notReported.size === 0) {
    // Short window measured on-chain, but not yet observed for its whole length: never extrapolated.
    return { ...base, status: 'unavailable', reason: `${[...warming].sort().join(', ')} ${TIMEFRAME_LABEL_SHORT[tf]} volume warming up` };
  }
  if (notReported.size > 0) {
    const names = [...notReported].sort().join(', ');
    return {
      ...base,
      status: 'unavailable',
      reason: `${names} ${TIMEFRAME_LABEL_SHORT[tf]} short-window data not currently monitored`,
    };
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
