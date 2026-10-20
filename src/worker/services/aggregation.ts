/**
 * Market aggregation: from individual pools to one asset summary.
 *
 * Eligible pool volume(asset, tf) = Σ over UNIQUE eligible pools (network +
 * address) of each pool's native rolling `tf` volume. Missing values count as
 * 0 and are never derived from another timeframe. (The Markets headline volume
 * is Jupiter's token-level figure, stored separately in token_market_state.)
 */
import { TIMEFRAMES, type Timeframe } from '../../shared/domain';
import { dexDisplayName, isEligiblePool } from '../../shared/eligibility';

/** Per-DEX background aggregate stored in the summary (structure + background volume; not displayed as current). */
export interface DexVolume {
  dexId: string;
  dexName: string;
  volume: number;
  poolCount: number;
}

export interface PoolMarketSnapshot {
  capturedAt: number;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  volume: Record<Timeframe, number | null>;
  change: Record<Timeframe, number | null>;
  liquidityUsd: number | null;
}

export interface PoolWithState {
  network: string;
  address: string;
  dexId: string;
  dexName: string | null;
  baseMint: string;
  quoteMint: string;
  firstSeen: number;
  isBackfill: boolean;
  poolCreatedAt: number | null;
  state: PoolMarketSnapshot | null;
}

export interface AssetSummary {
  mint: string;
  computedAt: number;
  dataAsOf: number | null;
  priceUsd: number | null;
  pricePool: string | null;
  change: Record<Timeframe, number | null>;
  volume: Record<Timeframe, number>;
  liquidityUsd: number | null;
  poolCount: number;
  pricedPoolCount: number;
  dexIds: string[];
  dexBreakdown: Record<Timeframe, DexVolume[]>;
  newestPoolFirstSeen: number | null;
}

/** Abandoned pools (dust liquidity, no volume) are not shown as markets. */
export const MIN_LIVE_LIQUIDITY_USD = 100;
export function isLiveMarket(pool: Pick<PoolWithState, 'state'>): boolean {
  const s = pool.state;
  if (!s) return true; // not refreshed yet: give it the benefit of the doubt
  return (s.liquidityUsd ?? 0) >= MIN_LIVE_LIQUIDITY_USD || (s.volume['24h'] ?? 0) > 0 || (s.volume['1h'] ?? 0) > 0;
}

/** Below this liquidity a pool's price is only used if nothing deeper exists. */
export const MIN_PRICE_LIQUIDITY_USD = 1_000;

export const poolKey = (p: { network: string; address: string }) => `${p.network}:${p.address}`;

/** Share of 24h volume whose freshness defines an asset's "data as of" time. */
export const MATERIAL_VOLUME_SHARE = 0.9;

/**
 * Oldest capture time among the pools that together carry MATERIAL_VOLUME_SHARE
 * of the asset's 24h volume. A tiny, rarely-refreshed meme pair does not make
 * the asset stale; a stale major pool does.
 */
export function materialDataAsOf(pools: readonly PoolWithState[], captured: readonly PoolMarketSnapshot[]): number | null {
  const active = pools.filter((p) => p.state && poolVolume(p, '24h') > 0).sort((a, b) => poolVolume(b, '24h') - poolVolume(a, '24h'));
  if (active.length === 0) return captured.length > 0 ? Math.max(...captured.map((s) => s.capturedAt)) : null;
  const total = active.reduce((s, p) => s + poolVolume(p, '24h'), 0);
  let covered = 0;
  let oldest = Infinity;
  for (const p of active) {
    oldest = Math.min(oldest, p.state!.capturedAt);
    covered += poolVolume(p, '24h');
    if (covered >= total * MATERIAL_VOLUME_SHARE) break;
  }
  return oldest;
}

/** Collapse duplicates of the same economic market, keeping the freshest state. */
export function dedupePools<T extends PoolWithState>(pools: readonly T[]): T[] {
  const byKey = new Map<string, T>();
  for (const p of pools) {
    const key = poolKey(p);
    const existing = byKey.get(key);
    if (!existing || (p.state?.capturedAt ?? -1) > (existing.state?.capturedAt ?? -1)) byKey.set(key, p);
  }
  return [...byKey.values()];
}

export function poolVolume(pool: PoolWithState, tf: Timeframe): number {
  const v = pool.state?.volume[tf];
  return v !== null && v !== undefined && Number.isFinite(v) && v > 0 ? v : 0;
}

/** Sort pools by native volume for the selected timeframe, then liquidity. */
export function sortPoolsForTimeframe<T extends PoolWithState>(pools: readonly T[], tf: Timeframe): T[] {
  return [...pools].sort(
    (a, b) => poolVolume(b, tf) - poolVolume(a, tf) || (b.state?.liquidityUsd ?? 0) - (a.state?.liquidityUsd ?? 0) || a.address.localeCompare(b.address),
  );
}

function assetPrice(pool: PoolWithState, mint: string): number | null {
  if (!pool.state) return null;
  const price = pool.baseMint === mint ? pool.state.basePriceUsd : pool.quoteMint === mint ? pool.state.quotePriceUsd : null;
  return price !== null && Number.isFinite(price) && price > 0 ? price : null;
}

function pickPricePool(pools: PoolWithState[], mint: string, requireBase: boolean): PoolWithState | null {
  const priced = pools.filter((p) => assetPrice(p, mint) !== null && (!requireBase || p.baseMint === mint));
  if (priced.length === 0) return null;
  const deep = priced.filter((p) => (p.state?.liquidityUsd ?? 0) >= MIN_PRICE_LIQUIDITY_USD);
  const pool = (deep.length > 0 ? deep : priced).sort(
    (a, b) => (b.state?.liquidityUsd ?? 0) - (a.state?.liquidityUsd ?? 0) || poolVolume(b, '24h') - poolVolume(a, '24h'),
  )[0];
  return pool ?? null;
}

/**
 * Summary over the asset's ELIGIBLE pools only (exact mint vs canonical USDC or
 * WSOL, Pump.fun excluded). Ineligible pools never reach any total, count,
 * DEX breakdown or NEW POOL badge, whatever their volume.
 */
export function computeAssetSummary(mint: string, rawPools: readonly PoolWithState[], now: number): AssetSummary {
  const pools = dedupePools(rawPools.filter((p) => isEligiblePool(p, mint) && isLiveMarket(p)));

  const volume = Object.fromEntries(TIMEFRAMES.map((tf) => [tf, pools.reduce((s, p) => s + poolVolume(p, tf), 0)])) as Record<Timeframe, number>;

  const dexBreakdown = Object.fromEntries(
    TIMEFRAMES.map((tf) => {
      const byDex = new Map<string, DexVolume>();
      for (const p of pools) {
        const entry = byDex.get(p.dexId) ?? { dexId: p.dexId, dexName: dexDisplayName(p.dexId, p.dexName), volume: 0, poolCount: 0 };
        entry.volume += poolVolume(p, tf);
        entry.poolCount += 1;
        byDex.set(p.dexId, entry);
      }
      return [tf, [...byDex.values()].sort((a, b) => b.volume - a.volume || b.poolCount - a.poolCount)];
    }),
  ) as Record<Timeframe, DexVolume[]>;

  const pricePool = pickPricePool(pools, mint, false);
  // Provider price change is reported for the pool's base token, so only a
  // pool where the asset is the base side can supply it.
  const changePool = pricePool && pricePool.baseMint === mint ? pricePool : pickPricePool(pools, mint, true);
  const change = Object.fromEntries(TIMEFRAMES.map((tf) => [tf, changePool?.state?.change[tf] ?? null])) as Record<Timeframe, number | null>;

  const captured = pools.map((p) => p.state).filter((s): s is PoolMarketSnapshot => s !== null);
  const dataAsOf = materialDataAsOf(pools, captured);

  const liquidities = captured.map((s) => s.liquidityUsd).filter((l): l is number => l !== null && Number.isFinite(l));
  const newest = pools.filter((p) => !p.isBackfill).map((p) => p.firstSeen);

  return {
    mint,
    computedAt: now,
    dataAsOf,
    priceUsd: pricePool ? assetPrice(pricePool, mint) : null,
    pricePool: pricePool?.address ?? null,
    change,
    volume,
    liquidityUsd: liquidities.length > 0 ? liquidities.reduce((s, l) => s + l, 0) : null,
    poolCount: pools.length,
    pricedPoolCount: pools.filter((p) => assetPrice(p, mint) !== null).length,
    dexIds: [...new Set(pools.map((p) => p.dexId))].sort(),
    dexBreakdown,
    newestPoolFirstSeen: newest.length > 0 ? Math.max(...newest) : null,
  };
}
