/**
 * Composes API responses from D1 structure + the live service's cache (kept current by Solume's central jobs).
 *
 *   /api/assets              rank with the cached headline values, then the visible page's cached pools
 *   /api/assets/:mint/pools  one asset's cached pools
 *
 * A request never causes an upstream call: it reads what the central jobs cached. Values carry their fetch time; a
 * value whose refresh is late or failing is the last valid snapshot, marked stale (pools: unavailable after 15
 * minutes). Token-market figures come only from the active provider (TOKEN_MARKET_PROVIDER), never blended. Structural
 * data (pool identity, DEX, type, bin/tick, configured fee, creation time) comes from D1 and is never erased by a
 * missing live value.
 */
import { ShortCache } from './short-cache';
import type { AssetListItem, AssetListResponse, AssetPoolsResponse, SolReferenceView, BestLpView, LpBestQuoteView, LpBestView, LpVenueView, PoolMetricView, PoolEnrichmentView, PoolView, SparkPoint, VenueView, VolumeSplitView } from '../../shared/api-types';
import { LP_MIN_UNIVERSE_POOLS, LP_VENUES, MIN_SCORE_LIQUIDITY_USD, bestAmongVenues, type BestPool, type LpRankingState } from '../../shared/lp-score';
import { NOT_MONITORED_REASON } from '../../shared/venues';
import type { UnderlyingUnavailable, UnderlyingView } from '../../shared/underlying';
import { mapUnderlying, type UnderlyingMapping } from '../underlying/mapping';
import { LIVE_MAX_AGE_MS, LP_SORT_ALIASES, POOL_STALE_MAX_MS, TIMEFRAMES, TIMEFRAME_MS, TIMEFRAME_LABEL_SHORT, TOKEN_MARKET_FALLBACK, TOKEN_MARKET_INFO, hasTokenChange, hasTokenMarket, isPoolVolumeTimeframe, isSampledChange, tokenMarketSources, type Timeframe, type TokenMarketProviderId, parsePoolSort, parseVenueSort, type AssetSortField } from '../../shared/domain';
import { WSOL_MINT, dexDisplayName, dexFamily, dexFamilyName, displayPair, isEligiblePool } from '../../shared/eligibility';
import { computeVolumeSplit, selectMeteoraPools, type SplitPoolInput } from '../../shared/markets';
import { TRACKED_FAMILIES, isTrackedFamily, selectVenuePools, parseDexParam, parseQuoteParam } from '../../shared/venues';
import { NO_FEES, dexInfoSummary, poolFees, poolLinks, type FeeModel } from '../../shared/pools';
import type { AppConfig, DexScope } from '../config';
import { tokenLinks } from './links';
import type { PoolWithStateRow } from '../db/pools';
import { eligiblePoolsByAsset } from '../services/live-persist';
import { safeJsonParse } from '../lib/util';
import { liveSourceFor, meteoraLpShare, type LiveAssetRequest, type LivePool, type LiveRequest, type LiveResponse, type LiveToken, type PoolWinner } from '../live/core';
import { tokenFresh } from '../live/token-scheduler';
import { isLiveMarket } from '../services/aggregation';
export { persistLiveStructure } from '../services/live-persist';
import { rowToPoolWithState } from '../services/summaries';
import { dexPresence, mapTransferFee, matchingAssets, newPoolAddresses, sparklinesFor, type AssetWithRanking } from './read-model';
import type { AssetListQuery } from './schemas';

export interface LiveService {
  request(req: LiveRequest): Promise<LiveResponse>;
}

/** The view for an asset the live service returned no underlying state for (unmapped, or a service without the provider). */
export function underlyingFallback(m: UnderlyingMapping, reason: UnderlyingUnavailable = 'provider_unavailable'): UnderlyingView {
  return {
    symbol: m.symbol,
    name: m.name,
    type: m.type,
    market: m.priced ? m.market : null,
    marketLabel: null,
    currency: m.priced ? 'USD' : null,
    session: null,
    sessionLabel: null,
    sessionDate: null,
    reference: null,
    divergence: null,
    unavailable: m.priced ? reason : (m.reason ?? 'unsupported'),
    provenance: m.provenance,
  };
}

/** Headline tokens kept live per list request (all assets with markets fit; "include all" is capped). */
const MAX_LIVE_TOKENS = 400;

/**
 * How long the asset list reuses what it read from D1 about structure: which assets match a filter, and an asset's
 * pool rows. Both change only when a background job writes (discovery every 15 minutes, stored state every minute),
 * and neither is shown as a current value: every price, volume, score and pool figure of the response comes from the
 * live service on each request. Without this every poll repeats three to five database round trips.
 */
export const STRUCTURE_TTL_MS = 15_000;
/**
 * Bounds, in rows held (a matched asset or a pool row is roughly 1-2 kB in memory): the default list is about 125
 * assets and 1,900 pool rows; `markets=all` matches every verified asset (thousands). 20,000 asset rows and 20,000
 * pool rows are a few tens of megabytes at most, whatever filters and searches are asked for.
 */
const matchedCache = new ShortCache<AssetWithRanking[]>(STRUCTURE_TTL_MS, 200, { weigh: (rows) => rows.length, maxWeight: 20_000 });
/** `null`: the asset has no eligible pool rows (remembered too, or every request would ask again). */
const poolRowsCache = new ShortCache<PoolWithStateRow[] | null>(STRUCTURE_TTL_MS, 4_000, { weigh: (rows) => 1 + (rows?.length ?? 0), maxWeight: 20_000 });
/**
 * The assets the last answer to the same request showed. The list needs two live reads (the headline over every match
 * ranks them, the page read carries the visible assets' pools): with this the page read is sent together with the
 * headline for the assets expected on the page, instead of after it. It is used only if the ranking then names exactly
 * these assets and both reads come from one snapshot (the check the sequential reads pass too); otherwise the page is
 * read again as before. A guess never changes what is answered, only how long it takes.
 */
const lastPage = new ShortCache<string[]>(60_000, 400);
/** For tests: forget everything held. */
export const structureCacheStats = () => ({ matched: matchedCache.stats(), poolRows: poolRowsCache.stats(), lastPage: lastPage.stats() });
export function clearStructureCache(): void {
  matchedCache.clear();
  poolRowsCache.clear();
  lastPage.clear();
}

/** Pool rows per asset: held rows reused, the rest read in parallel chunks (one round trip's wait, not one per chunk). */
async function poolRowsByAsset(db: D1Database, mints: readonly string[], now: number, cache: boolean): Promise<Map<string, PoolWithStateRow[]>> {
  if (!cache) return eligiblePoolsByAsset(db, [...mints]);
  const out = new Map<string, PoolWithStateRow[]>();
  const missing: string[] = [];
  for (const m of new Set(mints)) {
    const held = poolRowsCache.peek(m, now);
    if (held) {
      const rows = await held;
      if (rows) out.set(m, rows);
    } else missing.push(m);
  }
  const parts: string[][] = [];
  for (let i = 0; i < missing.length; i += 45) parts.push(missing.slice(i, i + 45));
  // Each chunk is read once and held per asset while it is in flight, so a request arriving meanwhile shares it.
  const waiting: Promise<void>[] = [];
  for (const part of parts) {
    const chunk = eligiblePoolsByAsset(db, part);
    for (const m of part) {
      waiting.push(
        poolRowsCache
          .get(m, now, () => chunk.then((loaded) => loaded.get(m) ?? null))
          .then((rows) => {
            if (rows) out.set(m, rows);
          }),
      );
    }
  }
  await Promise.all(waiting);
  return out;
}

/** Milliseconds spent in each step of one asset-list request (the Server-Timing header). */
export type ListTimings = Record<string, number>;
/** The longest a stored token volume still orders an asset outside the live response: the window's own length. */
const STORED_VOLUME_MAX_AGE_MS: Record<Timeframe, number> = { '5m': 5 * 60_000, '15m': 15 * 60_000, '30m': 30 * 60_000, '1h': 3_600_000, '6h': 6 * 3_600_000, '24h': 24 * 3_600_000 };

/** A pool snapshot still served: refreshed within 15 minutes (stale after 60 s). */
const isServed = (at: number | null | undefined, now: number) => at !== null && at !== undefined && now - at <= POOL_STALE_MAX_MS;

/** The active provider's cached snapshot for a token (a snapshot of another provider is never used: no blending). */
function activeToken(live: LiveResponse, mint: string, provider: TokenMarketProviderId): LiveToken | undefined {
  const t = live.tokens[mint];
  return t && (t.source === undefined || t.source === TOKEN_MARKET_INFO[provider].source) ? t : undefined;
}

/** Is a token snapshot within its scheduled freshness (else it is served as stale)? */

// ---- Structure ------------------------------------------------------------------

interface StoredFeeInfo {
  feeRatePct?: number | null;
  baseFeePct?: number | null;
  feeModel?: 'fixed' | 'dynamic' | null;
  variableFee?: 'dynamic' | 'adaptive' | null;
  tickSpacing?: number | null;
  /** Share of the trade fee kept by LPs (Raydium: 1 − (protocol + fund) / 1e6; Orca: 1 − protocolFeeRate / 10 000). */
  lpFeeShare?: number | null;
}

/**
 * Pools in the product's scope: a tracked DEX only while it is switched on (DEX_* flags; LIVE_DEX_SCOPE=meteora keeps
 * Meteora alone); pools on other DEXes only under LIVE_DEX_SCOPE=all.
 */
const inScope = (dexId: string, scope: DexScope) => {
  const family = dexFamily(dexId);
  return isTrackedFamily(family) ? scope.dexes.includes(family) : scope.liveDexScope === 'all';
};

/** Every DEX (callers that pass no scope: tests, tools). */
const ALL_DEXES: DexScope = { liveDexScope: 'all', dexes: [...TRACKED_FAMILIES] };

/** A pool of a tracked DEX that is switched off: never requested, shown, counted or attributed. */
const asleep = (dexId: string, scope: DexScope) => {
  const family = dexFamily(dexId);
  return isTrackedFamily(family) && !scope.dexes.includes(family);
};

function liveRequestAsset(mint: string, pools: PoolWithStateRow[], scope: DexScope): LiveAssetRequest {
  return {
    mint,
    pools: pools
      .filter((p) => liveSourceFor(p.dex_id) !== null && inScope(p.dex_id, scope))
      .map((p) => ({ address: p.address, dexId: p.dex_id, baseMint: p.base_mint, quoteMint: p.quote_mint, poolCreatedAt: p.pool_created_at })),
  };
}

/**
 * Structural enrichment: what D1 holds, overlaid field by field with the live
 * native source's report. A field the live answer omits (null) keeps the
 * stored value, so a missing value never erases valid structure.
 */
function enrichmentFor(r: PoolWithStateRow, live: LivePool | undefined): { view: PoolEnrichmentView | null; model: FeeModel | null; lpFeeShare: number | null } {
  const le = live?.enrichment ?? null;
  const stored = r.enrichment_status === 'ok';
  if (!le && !stored) return { view: null, model: null, lpFeeShare: null };
  const present = (o: Record<string, unknown> | null | undefined) =>
    Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== null && v !== undefined));
  const poolType = le?.poolType ?? (stored ? r.pool_type : null);
  const binStep = le?.binStep ?? (stored ? r.bin_step : null);
  const fee: StoredFeeInfo = { ...(stored ? safeJsonParse<StoredFeeInfo>(r.fee_info, {}) : {}), ...present(le?.feeInfo) };
  const feeRatePct = fee.feeRatePct ?? fee.baseFeePct ?? null;
  const info = {
    poolType,
    binStep,
    tickSpacing: fee.tickSpacing ?? null,
    feeRatePct,
    variableFee: fee.variableFee ?? (poolType === 'DLMM' ? 'dynamic' : null),
  };
  const share = typeof fee.lpFeeShare === 'number' && fee.lpFeeShare > 0 && fee.lpFeeShare <= 1 ? fee.lpFeeShare : null;
  return {
    view: { source: le?.source ?? r.enrichment_source ?? 'unknown', ...info, summary: dexInfoSummary(info) },
    model: fee.feeModel ? { kind: fee.feeModel, ratePct: feeRatePct } : null,
    lpFeeShare: share,
  };
}

/** Does a pool belong on screen? Live data decides for measured DEXes; stored liveness otherwise. */
function isDisplayable(r: PoolWithStateRow, live: LivePool | undefined, tf: Timeframe): boolean {
  if (live?.missing) return false;
  if (live) return (live.liquidityUsd ?? 0) >= 100 || (live.volume['24h'] ?? 0) > 0 || (live.volume[tf] ?? 0) > 0;
  return isLiveMarket(rowToPoolWithState(r));
}

/**
 * Why a pool has no LP Score right now, in the order a reader can act on: not live, its venue's universe warming,
 * dust liquidity, then the timeframe's inputs (short on-chain windows: not monitored / warming / audit pending;
 * fees: LP share unknown, dynamic fee partly estimated, no figure).
 */
function lpUnscoreableReason(live: LivePool | undefined, tf: Timeframe, family: string, lpFeeShare: number | null, model: FeeModel | null, ready: boolean, familyName: string, universe = Number.POSITIVE_INFINITY, state?: LpRankingState): string {
  const label = TIMEFRAME_LABEL_SHORT[tf];
  if (!live) return 'Not refreshed within 15 minutes';
  if (live.windowDown && tf !== '24h') return `No LP Score right now: ${streamDownReason(familyName, label)}`;
  if (!ready && state?.shortWindows === 'unavailable') return `No ${familyName} ${label} LP Score right now: ${streamDownReason(familyName, label)}`;
  if (!ready && state?.status === 'expired') return `${familyName} ${label} LP Scores expired: the last complete ranking is too old and no replacement has been ranked yet`;
  if (!ready) return `${familyName} LP Scores are warming up: every eligible ${familyName} pool is being refreshed so scores rank against all of them`;
  if ((live.liquidityUsd ?? 0) < MIN_SCORE_LIQUIDITY_USD) return `No LP Score: under $${MIN_SCORE_LIQUIDITY_USD} of liquidity (dust, or withdrawn) — fee yield and turnover against it would not be meaningful`;
  const onchain = family === 'raydium' || family === 'orca';
  if (onchain && tf !== '24h') {
    const st = live.windowStatus?.[tf];
    if (st === undefined) return `No LP Score: ${NOT_MONITORED_REASON}`;
    if (st === 'warming') return `No LP Score yet: the ${label} on-chain window is still warming up (scored once the whole window has been observed)`;
    if (st === 'unverified') return `No LP Score right now: the ${label} on-chain window is observed but not verified against the chain (audit pending)`;
    if (lpFeeShare === null && live.windowLpAttributed !== true) return `No LP Score: this pool's LP share of the swap fee is unknown, so LP fees cannot be attributed`;
    const fee = live.fees?.[tf];
    if (fee?.estimated && model?.kind !== 'fixed') return `No LP Score: part of the ${label} swap fees could only be estimated and this pool's fee is dynamic, so the LP fee is not trustworthy`;
    if (!fee) return `No LP Score: no ${label} LP fee figure for this pool`;
    if (live.volume[tf] === null) return `No LP Score: no ${label} volume for this pool`;
  } else if (onchain) {
    if (lpFeeShare === null) return `No LP Score: this pool's LP share of the swap fee is unknown, so LP fees cannot be attributed`;
    if (!live.fees?.['24h']) return `No LP Score: the ${familyName} API reported no 24H fee figure for this pool`;
    if (live.volume['24h'] === null) return `No LP Score: no 24H volume for this pool`;
  } else {
    if (live.volume[tf] === null) return `No LP Score: no live ${label} volume for this pool`;
    // A fixed-fee pool with a known LP share has the ≈ estimate as its fee input (the same figure its row shows).
    if (!live.fees?.[tf] && !(model?.kind === 'fixed' && lpFeeShare !== null)) {
      return model?.kind === 'fixed'
        ? `No LP Score: no ${label} LP fee figure, and Meteora has not reported this pool's LP share of its fixed fee yet, so the fee is not estimated`
        : `No LP Score: no ${label} LP fee figure (dynamic / adaptive fees are never estimated)`;
    }
  }
  // Every input is present: the DEX's windows are not rankable yet (its population is not counted then), or the
  // percentile population is too small to rank within.
  if (state?.shortWindows) return `No LP Score yet: ${familyName} ${label} LP Scores are ranked once ${state.shortWindows === 'unavailable' ? "the DEX's on-chain stream is back" : "the DEX's on-chain windows are observed and verified"}`;
  if (universe < LP_MIN_UNIVERSE_POOLS) return insufficientUniverseReason(familyName, label, universe);
  return `No LP Score: needs live ${label} volume, ${label} LP fees and current liquidity`;
}

/** A tracked Raydium / Orca pool whose on-chain stream is down (not "outside the observation set"). */
export function streamDownReason(familyName: string, label: string): string {
  return `${label} on-chain data unavailable — this ${familyName} pool is in Solume's live observation set, but its on-chain swap stream is not connected, so no ${label} volume or fees can be measured until it returns`;
}

/** No published score for a whole DEX / timeframe: the percentile population is too small to rank within. */
export function insufficientUniverseReason(familyName: string, label: string, universe: number): string {
  return `Insufficient active pool universe: only ${universe} ${familyName} ${universe === 1 ? 'pool' : 'pools'} traded in the last ${label} (${LP_MIN_UNIVERSE_POOLS} needed), so no ${familyName} ${label} LP Score is published rather than ranking within so small a population`;
}

function poolView(r: PoolWithStateRow, mint: string, symbol: string, liveRaw: LivePool | undefined, newPools: Set<string>, now: number, lp: LiveResponse['lp'], tf: Timeframe, readyByVenue: Record<string, boolean> = {}, universeByVenue: Record<string, number> = {}, stateByVenue: Record<string, LpRankingState> = {}): PoolView {
  const live = liveRaw && isServed(liveRaw.at, now) && !liveRaw.missing ? liveRaw : undefined;
  const { view: enrichment, model, lpFeeShare } = enrichmentFor(r, liveRaw);
  const volumes = Object.fromEntries(TIMEFRAMES.map((t) => [t, live ? live.volume[t] : null])) as Record<Timeframe, number | null>;
  const assetIsLiveBase = live ? live.baseMint === mint : false;
  const family = dexFamily(r.dex_id);
  // Fees shown are always LP-attributable. Reported Meteora fees are LP fees already (protocol share separate) and are
  // shown unchanged; reported Raydium / Orca figures (API 24 h, on-chain swap events) are TOTAL swap fees, scaled by
  // the pool's LP share — withheld (—) when that share is unknown (e.g. LaunchLab creator fees) rather than overstated —
  // except Orca on-chain windows, which carry the exact lp_fee per swap. A ≈ estimate (fixed fee, no reported figure)
  // is volume × rate × LP share for every DEX (estimateLpFees, inside poolFees): the LP Score's own fee input, so the
  // row and the score never differ. Meteora's share is the one it reports for the pool (lpInputFor reads the same).
  const share = family === 'meteora' ? (live ? meteoraLpShare(live) : null) : lpFeeShare;
  const rawFees = live ? poolFees(live.fees, volumes, model, share) : NO_FEES;
  const exactLp = (t: Timeframe) => live?.windowLpAttributed === true && live.windowStatus?.[t] !== undefined;
  const reported = (t: Timeframe) => {
    const r = live?.fees?.[t];
    return r !== undefined && r !== null && Number.isFinite(r.usd);
  };
  const fees =
    family === 'meteora'
      ? rawFees
      : (Object.fromEntries(
          TIMEFRAMES.map((t) => {
            const f = rawFees[t];
            if (!f || !reported(t) || exactLp(t)) return [t, f];
            return [t, lpFeeShare !== null ? { usd: f.usd * lpFeeShare, estimated: f.estimated } : null];
          }),
        ) as PoolView['fees']);
  const windowSource = Object.fromEntries(
    TIMEFRAMES.map((t) => [t, !live || volumes[t] === null ? null : family === 'meteora' ? 'meteora' : live.windowStatus?.[t] !== undefined ? 'onchain' : t === '24h' ? 'api' : null]),
  ) as PoolView['windowSource'];
  return {
    network: r.network,
    address: r.address,
    dexId: r.dex_id,
    dexName: dexDisplayName(r.dex_id, r.dex_name),
    family,
    familyName: dexFamilyName(family),
    baseMint: r.base_mint,
    quoteMint: r.quote_mint,
    pair: displayPair({ baseMint: r.base_mint, quoteMint: r.quote_mint, baseSymbol: r.base_symbol, quoteSymbol: r.quote_symbol }, mint, symbol),
    quoteKind: (r.quote_kind as PoolView['quoteKind']) ?? null,
    measured: liveSourceFor(r.dex_id) !== null,
    liveAt: live?.at ?? null,
    stale: live !== undefined && now - live.at > LIVE_MAX_AGE_MS,
    volumes,
    fees,
    lpFeeShare: share,
    lpFeeExact: live ? TIMEFRAMES.filter((t) => exactLp(t)) : [],
    windowSource,
    onchain: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] !== undefined) : [],
    warming: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] === 'warming') : [],
    windowsDown: live?.windowDown === true,
    unverified: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] === 'unverified') : [],
    feeModel: model,
    lp: live ? (lp[r.address] ?? null) : null,
    lpReason: live && lp[r.address] ? null : lpUnscoreableReason(live, tf, family, lpFeeShare, model, readyByVenue[family] ?? false, dexFamilyName(family), universeByVenue[family] ?? Number.POSITIVE_INFINITY, stateByVenue[family]),
    warmingObservedMs: live?.windowObserved ?? {},
    retained: live?.windowRetained ?? {},
    ...(live?.windowRetainedAt ? { retainedAt: live.windowRetainedAt } : {}),
    windows: live?.windows ?? null,
    priceUsd: live ? (assetIsLiveBase ? live.basePriceUsd : live.quotePriceUsd) : null,
    liquidityUsd: live?.liquidityUsd ?? null,
    poolCreatedAt: r.pool_created_at,
    isNew: newPools.has(r.address),
    enrichment,
    links: poolLinks(r.dex_id, r.address, mint, enrichment?.poolType ?? null),
  };
}

/** The selected timeframe for the current response (poolView's callers set it; the reason text names it). */

function splitFor(rows: PoolWithStateRow[], live: Record<string, LivePool>, tf: Timeframe, now: number): VolumeSplitView {
  const inputs: SplitPoolInput[] = [];
  let asOf: number | null = null;
  for (const r of rows) {
    const l = live[r.address];
    if (!isDisplayable(r, l, tf)) continue;
    const measured = liveSourceFor(r.dex_id) !== null;
    const fresh = l !== undefined && isServed(l.at, now) && !l.missingWindows.includes(tf);
    inputs.push({
      family: dexFamily(r.dex_id),
      measured,
      live: fresh,
      volume: fresh ? l.volume[tf] : null,
      volume24h: fresh ? l.volume['24h'] : null,
      warming: fresh && l.windowStatus?.[tf] === 'warming',
      onchain: fresh && l.windowStatus?.[tf] !== undefined,
      unverified: fresh && l.windowStatus?.[tf] === 'unverified',
      down: fresh && tf !== '24h' && l.windowDown === true,
    });
    if (measured && fresh) asOf = asOf === null ? l.at : Math.min(asOf, l.at);
  }
  return { ...computeVolumeSplit(inputs, tf), asOf };
}

const sortPools = (pools: PoolView[], tf: Timeframe) =>
  [...pools].sort(
    (a, b) =>
      Number(b.family === 'meteora') - Number(a.family === 'meteora') ||
      (b.volumes[tf] ?? -1) - (a.volumes[tf] ?? -1) ||
      (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) ||
      a.address.localeCompare(b.address),
  );

// ---- /api/assets ----------------------------------------------------------------

function rankValue(r: AssetWithRanking, live: LiveResponse, q: AssetListQuery, dexes: readonly string[], provider: TokenMarketProviderId): number | string | null {
  const t = activeToken(live, r.mint, provider)?.stats;
  // Outside the live response (beyond its token cap), the stored row orders the asset — only the active provider's.
  const stored = r.t_source !== null && tokenMarketSources(provider).includes(r.t_source);
  const tf = q.timeframe;
  switch (q.sort) {
    case 'volume':
      // Token volume exists only for the provider's windows (Jupiter: none at 15M / 30M — no ranking from another window).
      // The stored figure orders the asset only while it still describes its window (a 5M volume fetched 20 minutes ago
      // describes nothing now); otherwise it sorts with the unavailable, last.
      if (!hasTokenMarket(tf, provider)) return null;
      return t ? t.volume[tf] : stored && r.t_at !== null && live.now - r.t_at <= STORED_VOLUME_MAX_AGE_MS[tf] ? r[`t_vol_${tf}` as const] : null;
    case 'change':
      // The provider's own window, or (Jupiter 15M / 30M) the change Solume computed from its price samples. A stored
      // change orders the asset only while it still describes its window (as the stored volume above).
      if (!hasTokenChange(tf, provider)) return null;
      return t ? t.priceChange[tf] : stored && r.t_at !== null && live.now - r.t_at <= STORED_VOLUME_MAX_AGE_MS[tf] ? r[`t_chg_${tf}` as const] : null;
    case 'price':
      return t ? t.priceUsd : stored ? r.t_price : null;
    case 'liquidity':
      // Current TVL (≤ 60 s) summed over the asset's live Meteora pools; the stored summary only while the live universe
      // warms up (or while a Durable Object still on the previous code version answers without the field, right after a deploy).
      return (live.poolDataReady ?? live.lpReady) && live.liquidity ? (live.liquidity[r.mint] ?? null) : r.liquidity_usd;
    case 'pools':
      return r.pool_count ?? 0;
    case 'symbol':
      return r.symbol.toLowerCase();
    case 'name':
      return r.name.toLowerCase();
    case 'first_seen':
      return r.first_seen;
    case 'vol_tvl':
      return (live.poolDataReady ?? live.lpReady) ? (live.volTvl[r.mint] ?? null) : null;
    default: {
      // Venue sorts (`lp:usdc:raydium`, `pool_volume:sol:meteora`, `lp_fees:…`, `vol_tvl:…` and the legacy Meteora
      // names): one DEX's own figure for one quote, never compared across DEXes; null until that DEX's universe is ranked
      // (scores) or when the asset has no such pool. The Meteora slices equal the previous Meteora-only sort keys.
      // Pool metrics over the selected DEXes (`lp:usdc`, `lp_fees:sol`, …; the DEX filter is the universe): LP Score = the
      // BEST pool's own venue score — the highest existing venue LP Score among the selected DEXes' pools of the quote
      // (bestAmongVenues; one DEX = its venue score; a DEX not ranked right now has no candidate; null when none), the
      // exact score the card's BEST row shows. The others = the highest single pool's figure among the selected DEXes.
      // LP fees, like the venue sort, only while every selected DEX's ranking is served (so no DEX's pools are silently missing).
      const ps = parsePoolSort(q.sort);
      if (ps) {
        const { kind, quote } = ps;
        if (kind === 'lp') return bestAmongVenues(venueCandidates(live, r.mint, dexes, quote))?.lp.score ?? null;
        const m = live.selectedMetrics?.[r.mint]?.[quote];
        if (kind === 'pool_volume') return m?.poolVolume?.value ?? null;
        if (kind === 'vol_tvl') return m?.volTvl?.value ?? null;
        return dexes.every((f) => live.lpReadyByVenue?.[f]) ? (m?.lpFees?.value ?? null) : null;
      }
      const vs = parseVenueSort(q.sort);
      if (vs) {
        const { kind, quote, family } = vs;
        if (kind === 'lp') return live.lpReadyByVenue?.[family] ? (live.bestLpByVenue?.[r.mint]?.[family]?.[quote]?.score.score ?? null) : null;
        if (kind === 'pool_volume') return family === 'meteora' && !live.poolVolumeByVenue ? (live.poolVolume?.[r.mint]?.[quote] ?? null) : (live.poolVolumeByVenue?.[r.mint]?.[family]?.[quote] ?? null);
        if (kind === 'vol_tvl') return family === 'meteora' && !live.volTvlByVenue ? (live.volTvlByQuote?.[r.mint]?.[quote] ?? null) : (live.volTvlByVenue?.[r.mint]?.[family]?.[quote] ?? null);
        return live.lpReadyByVenue?.[family] ? (live.lpFeesByVenue?.[r.mint]?.[family]?.[quote] ?? null) : null;
      }
      // lp (and its older aliases lp_1h / lp_24h / best_lp): the better of the two quote scores (saved URLs only).
      if (!LP_SORT_ALIASES.has(q.sort as AssetSortField) || !live.lpReady) return null;
      const b = live.bestLp[r.mint];
      const scores = [b?.SOL?.score.score, b?.USDC?.score.score].filter((s): s is number => s !== undefined);
      return scores.length > 0 ? Math.max(...scores) : null;
    }
  }
}

/**
 * Freshness tier of a token-market sort key: 0 = from a current snapshot, 1 = from a stale one (its scheduled refresh is
 * overdue) or a stored row, 2 = no value. Fresh values sort first, stale ones after them, missing ones last — a stale
 * figure never outranks a current one, and the card marks it stale. Every other sort key is a live figure: tier 0.
 */
function rankTier(r: AssetWithRanking, v: number | string | null, live: LiveResponse, q: AssetListQuery, provider: TokenMarketProviderId): 0 | 1 | 2 {
  if (v === null) return 2;
  if (q.sort !== 'volume' && q.sort !== 'change' && q.sort !== 'price') return 0;
  const tok = activeToken(live, r.mint, provider);
  return tok?.stats && tokenFresh(tok, live.now) ? 0 : 1;
}

function compareRanked(a: number | string | null, b: number | string | null, dir: 'asc' | 'desc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1; // nulls last in both directions
  if (b === null) return -1;
  const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return dir === 'asc' ? c : -c;
}

/** The selected DEXes' best pools of one quote, each with its own venue score (a DEX whose ranking is not served has none). */
function venueCandidates(live: LiveResponse, mint: string, dexes: readonly string[], quote: 'SOL' | 'USDC'): { family: string; lp: BestPool['score']; pool: BestPool }[] {
  return dexes.flatMap((family) => {
    const pool = live.lpReadyByVenue?.[family] ? live.bestLpByVenue?.[mint]?.[family]?.[quote] : undefined;
    return pool ? [{ family, lp: pool.score, pool }] : [];
  });
}

/**
 * The pool each DEX's LP Score cell names (its best of the quote in the served ranking): the card shows exactly that
 * pool as the DEX's top row of the quote, so a cell's (and BEST's) score is always a visible pool.
 */
function cellPool(live: LiveResponse, mint: string): (family: string, quote: 'SOL' | 'USDC') => string | undefined {
  return (family, quote) => (live.lpReadyByVenue?.[family] ? live.bestLpByVenue?.[mint]?.[family]?.[quote]?.address : undefined);
}

/** A best-pool view labelled "TTWO / USDC · Meteora" from its stored row. */
function bestLpView(r: AssetWithRanking, live: LiveResponse, rows: PoolWithStateRow[] | undefined, best: BestPool): BestLpView {
  const row = rows?.find((p) => p.address === best.address);
  return {
    address: best.address,
    family: dexFamily(best.dexId),
    dexName: dexFamilyName(dexFamily(best.dexId)),
    pair: row ? displayPair({ baseMint: row.base_mint, quoteMint: row.quote_mint, baseSymbol: row.base_symbol, quoteSymbol: row.quote_symbol }, r.mint, r.symbol) : null,
    info: row ? (enrichmentFor(row, live.pools[row.address]).view?.summary ?? null) : null,
    lp: best.score,
  };
}

/** The asset's best-scoring Meteora pool of one quote for the selected timeframe (the headline score; unchanged semantics). */
function bestLpFor(r: AssetWithRanking, live: LiveResponse, rows: PoolWithStateRow[] | undefined, quote: 'SOL' | 'USDC'): BestLpView | null {
  const best = live.lpReady ? live.bestLp[r.mint]?.[quote] : undefined;
  return best ? bestLpView(r, live, rows, best) : null;
}

/** Best SOL / USDC score per tracked venue in scope, each ranked within its own DEX; Meteora's entry equals the headline scores. */
function lpVenuesFor(r: AssetWithRanking, live: LiveResponse, rows: PoolWithStateRow[] | undefined, scope: DexScope): LpVenueView[] {
  const families = LP_VENUES.filter((f) => scope.dexes.includes(f));
  return families.map((family) => {
    const ready = live.lpReadyByVenue?.[family] ?? false;
    const b = ready ? live.bestLpByVenue?.[r.mint]?.[family] : undefined;
    const state = live.lpStateByVenue?.[family];
    return {
      family,
      name: dexFamilyName(family),
      ready,
      ...(state ? { status: state.status, rankedAt: state.rankedAt } : {}),
      universe: live.lpUniverseByVenue?.[family] ?? 0,
      ...(state?.shortWindows ? { shortWindows: state.shortWindows } : {}),
      sol: b?.SOL ? bestLpView(r, live, rows, b.SOL) : null,
      usdc: b?.USDC ? bestLpView(r, live, rows, b.USDC) : null,
    };
  });
}

function metricView(r: AssetWithRanking, rows: PoolWithStateRow[] | undefined, w: PoolWinner | undefined): PoolMetricView | null {
  if (!w) return null;
  const row = rows?.find((p) => p.address === w.address);
  const family = dexFamily(w.dexId);
  return { value: w.value, address: w.address, family, dexName: dexFamilyName(family), pair: row ? displayPair({ baseMint: row.base_mint, quoteMint: row.quote_mint, baseSymbol: row.base_symbol, quoteSymbol: row.quote_symbol }, r.mint, r.symbol) : null };
}

/**
 * BEST per quote among the selected DEXes (two or three): of the venue cells (each DEX's best pool of the quote, scored
 * within that DEX), the one with the highest venue score — the same pool and score as its DEX's cell, never a separate
 * ranking; with the highest single-pool metrics among the selected DEXes. null for one DEX or outside the tracked scope.
 */
function lpBestFor(r: AssetWithRanking, live: LiveResponse, rows: PoolWithStateRow[] | undefined, scope: DexScope, dexes: readonly string[], venues: readonly LpVenueView[]): LpBestView | null {
  if (scope.dexes.length < 2 || dexes.length < 2) return null;
  const selected = venues.filter((v) => dexes.includes(v.family));
  const one = (quote: 'SOL' | 'USDC'): LpBestQuoteView => {
    const m = live.selectedMetrics?.[r.mint]?.[quote];
    return {
      best: bestAmongVenues(selected.map((v) => (quote === 'SOL' ? v.sol : v.usdc))),
      unranked: selected.filter((v) => !v.ready).map((v) => v.family),
      lpFees: metricView(r, rows, m?.lpFees),
      poolVolume: metricView(r, rows, m?.poolVolume),
      volTvl: metricView(r, rows, m?.volTvl),
    };
  };
  return { scope: [...dexes], sol: one('SOL'), usdc: one('USDC') };
}

function assetItem(
  r: AssetWithRanking,
  tf: Timeframe,
  live: LiveResponse,
  split: VolumeSplitView | null,
  config: AppConfig,
  now: number,
  rows?: PoolWithStateRow[],
  meteora: AssetListItem['meteora'] = null,
  venues: VenueView[] = [],
  dexes: readonly string[] = LP_VENUES,
  sparkline: SparkPoint[] = [],
): AssetListItem {
  // The active provider's latest snapshot, live or stale (its fetch time and freshness travel with it).
  const provider = config.tokenMarketProvider;
  const tok = activeToken(live, r.mint, provider);
  const stats = tok?.stats ?? null;
  const tokenWindow = hasTokenMarket(tf, provider);
  const changeWindow = hasTokenChange(tf, provider);
  // A provider with a fallback (CoinGecko → Jupiter): the snapshot's source is its PRICE's. A CoinGecko-priced asset
  // takes token-wide volume from Jupiter and, at the windows Jupiter has none for, the sum over its covered pools.
  const fallbackProvider = TOKEN_MARKET_FALLBACK[provider];
  const fallbackServed = fallbackProvider !== null && stats !== null && stats.source === TOKEN_MARKET_INFO[fallbackProvider].source;
  const poolWindow = isPoolVolumeTimeframe(tf, provider);
  const origin = stats && !fallbackServed ? (stats.volumeOrigin ?? null) : null;
  const mapping = mapUnderlying(r);
  const lpVenues = lpVenuesFor(r, live, rows, config);
  return {
    mint: r.mint,
    symbol: r.symbol,
    name: r.name,
    issuer: r.issuer,
    issuerId: r.issuer_id,
    assetType: r.asset_type,
    underlyingSymbol: r.underlying_symbol,
    underlyingName: r.underlying_name,
    status: r.verification_status,
    // The catalogue's logo, else the icon Jupiter lists for the mint (structural, not a market value).
    logoUrl: r.logo_url ?? tok?.stats?.iconUrl ?? null,
    headlineAt: stats ? tok!.at : null,
    headlineStatus: stats ? (tokenFresh(tok!, now) ? 'live' : 'stale') : tok ? 'none' : 'refreshing',
    headlineFreshUntil: stats ? (tok!.freshUntil ?? tok!.at + LIVE_MAX_AGE_MS) : null,
    headlineWindow: stats && tokenWindow ? (stats.windows?.[tf] ?? null) : null,
    headlineSourceAt: stats ? stats.providerUpdatedAt : null,
    headlineChangeWindow: stats && (stats.sampledChanges ? stats.sampledChanges.includes(tf) : isSampledChange(tf, provider)) ? (stats.changeWindows?.[tf] ?? null) : null,
    priceUsd: stats?.priceUsd ?? null,
    priceChange: stats && changeWindow ? (stats.priceChange[tf] ?? null) : null,
    volume: stats && tokenWindow ? stats.volume[tf] : null,
    volumeIssue: stats?.volumeStale?.includes(tf)
      ? 'source_stale'
      : stats?.volumeInconsistent?.includes(tf)
        ? 'source_inconsistent'
        : fallbackServed && poolWindow
          ? 'no_window'
          : origin && poolWindow
            ? origin.poolsIssue
            : origin && origin.token === null
              ? 'source_unavailable'
              : null,
    ...(fallbackProvider && stats
      ? {
          headlineSource: fallbackServed
            ? { id: 'jupiter' as const, label: TOKEN_MARKET_INFO[fallbackProvider].label, fallback: stats.fallback ?? null }
            : { id: 'coingecko' as const, label: TOKEN_MARKET_INFO[provider].label, fallback: null },
          volumeSource: poolWindow
            ? fallbackServed
              ? null
              : { id: 'coingecko' as const, label: TOKEN_MARKET_INFO[provider].label, kind: 'pools' as const, at: stats.coverage?.asOf ?? null, sourceAt: null }
            : fallbackServed
              ? { id: 'jupiter' as const, label: TOKEN_MARKET_INFO[fallbackProvider].label, kind: 'token' as const, at: tok!.at, sourceAt: stats.providerUpdatedAt }
              : { id: 'jupiter' as const, label: TOKEN_MARKET_INFO[fallbackProvider].label, kind: 'token' as const, at: origin?.token?.fetchedAt ?? null, sourceAt: origin?.token?.updatedAt ?? null, ...(origin?.token?.carried ? { carried: true } : {}) },
          volumeCoverage: !fallbackServed && poolWindow && stats.coverage ? { pools: stats.coverage.pools, share: stats.coverage.share, asOf: stats.coverage.asOf } : null,
        }
      : {}),
    changeIssue: stats?.changeStale?.includes(tf) ? 'source_stale' : null,
    poolCount: r.pool_count ?? 0,
    // Structural presence of the DEXes switched on only (a sleeping DEX's pools are not described).
    dexes: dexPresence(r).filter((d) => !asleep(d.dexId, config)),
    split,
    sparkline,
    sparklineWindow: { start: now - TIMEFRAME_MS[tf], end: now },
    transferFee: mapTransferFee(r),
    bestLpSol: bestLpFor(r, live, rows, 'SOL'),
    bestLpUsdc: bestLpFor(r, live, rows, 'USDC'),
    lpVenues,
    lpBest: lpBestFor(r, live, rows, config, dexes, lpVenues),
    volTvl: (live.poolDataReady ?? live.lpReady) ? (live.volTvl[r.mint] ?? null) : null,
    solPoolVolume: live.poolVolume?.[r.mint]?.SOL ?? null,
    usdcPoolVolume: live.poolVolume?.[r.mint]?.USDC ?? null,
    solVolTvl: live.volTvlByQuote?.[r.mint]?.SOL ?? null,
    usdcVolTvl: live.volTvlByQuote?.[r.mint]?.USDC ?? null,
    meteora,
    venues,
    links: tokenLinks(r.mint),
    isNew: r.is_backfill === 0 && now - r.first_seen <= config.newBadgeMs,
    hasNewPool: r.has_new_pool === 1,
    underlying: live.underlying?.[r.mint] ?? underlyingFallback(mapping),
    ranges: live.ranges?.[r.mint] ?? null,
  };
}

/**
 * Did the headline read (sort keys, rankings) and the page read (rows, tokens) see the same published state? Same
 * pool-state generation, and every page token the headline also read with the same snapshot time.
 */
export function sameSnapshot(headline: LiveResponse, page: LiveResponse, mints: readonly string[]): boolean {
  if (headline === page) return true;
  if (headline.generation !== page.generation) return false;
  for (const m of mints) {
    const a = headline.tokens[m];
    const b = page.tokens[m];
    if (a && b && a.at !== b.at) return false;
  }
  return true;
}

/** Price trends per mint: the live samples when the response carries them, the stored series for the rest. */
async function trendsFor(db: D1Database, live: LiveResponse, mints: readonly string[], tf: Timeframe, now: number): Promise<Map<string, SparkPoint[]>> {
  const out = new Map<string, SparkPoint[]>();
  const missing: string[] = [];
  for (const m of mints) {
    const s = live.trends?.[m];
    if (s && s.length > 0) out.set(m, s);
    else missing.push(m);
  }
  if (missing.length > 0) for (const [m, s] of await sparklinesFor(db, missing, tf, now)) out.set(m, s);
  return out;
}

/**
 * The SOL/USD reference of a live read (SOL is pinned in the token-market schedule): its price, fetch time, the source's
 * own time for the price and its freshness. null when SOL has not been fetched (yet) or carries no price. The source is
 * the snapshot's own: under the CoinGecko provider SOL is priced by Jupiter whenever CoinGecko's price cannot stand.
 */
export function solReferenceOf(live: LiveResponse): SolReferenceView | null {
  const t = live.tokens[WSOL_MINT];
  const price = t?.stats?.priceUsd ?? null;
  if (!t || price === null || !Number.isFinite(price) || price <= 0) return null;
  return { priceUsd: price, at: t.at, sourceAt: t.stats?.providerUpdatedAt ?? null, freshUntil: t.freshUntil ?? t.at + LIVE_MAX_AGE_MS, source: t.stats?.source ?? t.source ?? 'market:jupiter' };
}

export async function listAssetsLive(
  db: D1Database,
  liveService: LiveService,
  q: AssetListQuery,
  config: AppConfig,
  now: number,
  persist: (live: LiveResponse, rows: Map<string, PoolWithStateRow[]>) => void,
  timings: ListTimings = {},
): Promise<AssetListResponse> {
  const timed = async <T>(name: string, work: Promise<T>): Promise<T> => {
    const t0 = Date.now();
    try {
      return await work;
    } finally {
      timings[name] = (timings[name] ?? 0) + (Date.now() - t0);
    }
  };
  // Tests change the database between requests and expect to see it at once.
  const cache = config.environment !== 'test';
  const { timeframe: _tf, sort: _sort, direction: _direction, limit: _limit, offset: _offset, minFees: _minFees, ...filters } = q;
  const matched = await timed('db_match', cache ? matchedCache.get(JSON.stringify([filters, config.dexes, config.liveDexScope]), now, () => matchingAssets(db, q, now, config)) : matchingAssets(db, q, now, config));
  const tf = q.timeframe;
  // The reader's DEX selection among the DEXes switched on (a sleeping DEX in the URL selects nothing).
  const dexes = parseDexParam(q.dex.join(','), config.dexes);
  const quotes = parseQuoteParam(q.quote.join(','));

  // 1. Headline values for ranking and display: every match when it fits,
  //    otherwise the assets trading on Jupiter (background 24 h volume) first.
  const byBackground = [...matched].sort((a, b) => (b.t_vol_24h ?? 0) - (a.t_vol_24h ?? 0));
  const tokenMints = byBackground.slice(0, MAX_LIVE_TOKENS).map((r) => r.mint);
  // The pool-metric universe: the selected DEXes (in scope); the live service answers with that selection's rankings.
  const scopeDexes: readonly string[] = dexes;
  // MIN LP FEES is pool-level: every winner the response names (each DEX's LP Score pool, the metric winners) is chosen
  // among the pools that reach the floor, so the scores shown, the promoted rows and the sort keys describe eligible pools.
  const minFees = q.minFees > 0 ? { minFees: q.minFees } : {};
  const feeFloor = q.minFees > 0 ? q.minFees : null;
  // The matched universe's pools (MIN LP FEES needs them all) and each page asset's pools: read from D1 once per
  // request, reused if the live reads below have to be repeated.
  const universeRows: Map<string, PoolWithStateRow[]> | null = feeFloor !== null ? await timed('db_pools', poolRowsByAsset(db, matched.filter((r) => (r.pool_count ?? 0) > 0).map((r) => r.mint), now, cache)) : null;
  const pageRowsCache = new Map<string, PoolWithStateRow[]>();

  // Two live reads per page: the headline (sort keys, rankings, filters over every match) and the page (its pools,
  // tokens, ranges, underlyings). Both must come from ONE published snapshot — the same pool-state generation (rows
  // and LP rankings publish together) and the same token snapshots — or the page could be ordered by values it does
  // not show. A publish landing between them (rare: they are milliseconds apart) repeats both, at most twice more.
  let headline!: LiveResponse;
  let live!: LiveResponse;
  let rows: AssetWithRanking[] = matched;
  let page: AssetWithRanking[] = [];
  let rowsByAsset = new Map<string, PoolWithStateRow[]>();
  let poolQualifies: (p: Pick<PoolWithStateRow, 'address' | 'dex_id' | 'quote_kind'>) => boolean = () => true;
  // The page read for one set of page assets (rows already loaded for those with pools).
  const pageRead = (pageRows: AssetWithRanking[], poolRows: Map<string, PoolWithStateRow[]>) =>
    liveService.request({
      tf,
      tokens: pageRows.map((r) => r.mint),
      assets: pageRows.filter((r) => (r.pool_count ?? 0) > 0).map((r) => liveRequestAsset(r.mint, poolRows.get(r.mint)!, config)),
      mode: 'visible',
      underlying: pageRows.map(mapUnderlying).filter((m) => m.priced),
      dexes: [...scopeDexes],
      ranges: true,
      ...minFees,
    });
  const sleeping = (loaded: Map<string, PoolWithStateRow[]>) => new Map([...loaded].map(([m, rs]) => [m, rs.filter((p) => !asleep(p.dex_id, config))]));
  // The page read sent ahead (see lastPage): only when every pool row it needs is already held, so it costs no database read.
  const guessKey = JSON.stringify([q, config.dexes, config.liveDexScope]);
  let ahead: { mints: string[]; rows: Map<string, PoolWithStateRow[]>; read: Promise<LiveResponse> } | null = null;
  const guessed = cache ? await lastPage.peek(guessKey, now) : undefined;
  if (guessed && guessed.length > 0) {
    const byMint = new Map(matched.map((r) => [r.mint, r]));
    const guessRows = guessed.map((m) => byMint.get(m));
    const held = await Promise.all(guessed.map((m) => universeRows?.get(m) ?? poolRowsCache.peek(m, now)));
    if (guessRows.every((r) => r !== undefined) && guessRows.every((r, i) => (r!.pool_count ?? 0) === 0 || held[i])) {
      const rowsAhead = sleeping(new Map(guessed.flatMap((m, i) => ((guessRows[i]!.pool_count ?? 0) > 0 ? [[m, held[i] ?? []] as [string, PoolWithStateRow[]]] : []))));
      const read = timed('live_page', pageRead(guessRows as AssetWithRanking[], rowsAhead));
      read.catch(() => undefined); // judged where it is awaited; an unused failure is not an error of this request
      ahead = { mints: guessed, rows: rowsAhead, read };
    }
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    // SOL rides along in the same read: the display-currency reference comes from the snapshot the page is built from.
    headline = await timed('live_headline', liveService.request({ tf, tokens: [...tokenMints, WSOL_MINT], assets: [], mode: 'visible', dexes: [...scopeDexes], ...minFees }));

    // 1b. Minimum LP fees (selected timeframe, LP-attributable, live): an asset stays only with a matching pool (selected
    //     DEX and quote) whose fees reach the floor. Pools without a fee figure never qualify; nothing is estimated here.
    //     The whole matched universe is checked, so the total and every page describe the filtered set.
    const feesByPool = headline.feesByPool;
    poolQualifies = (p) => {
      if (feeFloor === null || !feesByPool) return true;
      const fee = feesByPool[p.address];
      return fee !== undefined && fee >= feeFloor && (dexes as readonly string[]).includes(dexFamily(p.dex_id)) && (p.quote_kind === 'USDC' || p.quote_kind === 'SOL') && quotes.includes(p.quote_kind);
    };
    rows = universeRows && feesByPool ? matched.filter((r) => (universeRows.get(r.mint) ?? []).some((p) => inScope(p.dex_id, config) && poolQualifies(p))) : matched;

    // 2. Rank with live values (background values only order assets that are not live).
    const ranked = rows
      .map((r) => {
        const v = rankValue(r, headline, q, scopeDexes, config.tokenMarketProvider);
        return { r, v, tier: rankTier(r, v, headline, q, config.tokenMarketProvider) };
      })
      .sort((a, b) => a.tier - b.tier || compareRanked(a.v, b.v, q.direction) || a.r.symbol.localeCompare(b.r.symbol) || a.r.mint.localeCompare(b.r.mint))
      .map((x) => x.r);
    page = ranked.slice(q.offset, q.offset + q.limit);

    // 3. The visible page's pools: Meteora share and top DEX need live pool volumes; the page's mapped
    //    underlyings are requested in the same call (their divergence uses the same token snapshot).
    const withPools = page.filter((r) => (r.pool_count ?? 0) > 0).map((r) => r.mint);
    const missing = withPools.filter((m) => !pageRowsCache.has(m) && !universeRows?.has(m));
    if (missing.length > 0) for (const [m, rs] of await timed('db_pools', poolRowsByAsset(db, missing, now, cache))) pageRowsCache.set(m, rs);
    const loadedRows = new Map(withPools.map((m) => [m, universeRows?.get(m) ?? pageRowsCache.get(m) ?? []]));
    // A sleeping DEX's pools are not part of the card (rows, DEX volume split, totals); other DEXes' structure stays.
    rowsByAsset = sleeping(loadedRows);
    // The read sent ahead answers this page when it was for exactly these assets (and passes the snapshot check below).
    const pageMints = page.map((r) => r.mint);
    const usable = ahead !== null && attempt === 0 && ahead.mints.length === pageMints.length && new Set(ahead.mints).size === pageMints.length && pageMints.every((m) => ahead!.mints.includes(m));
    const early = usable ? await ahead!.read.catch(() => null) : null;
    timings.ahead = early ? 1 : 0;
    // The page's own request also carries the timeframe highs / lows of its assets (on-chain and underlying).
    live = early ?? (page.length > 0 ? await timed('live_page', pageRead(page, rowsByAsset)) : headline);
    if (early) rowsByAsset = ahead!.rows;
    if (sameSnapshot(headline, live, pageMints)) break;
  }
  if (cache && page.length > 0) lastPage.set(guessKey, now, page.map((r) => r.mint));
  persist(live, rowsByAsset);
  // The page's token snapshots are the headline's (sameSnapshot), plus those of page assets beyond the headline set.
  const tokens = { ...headline.tokens, ...live.tokens };
  // The cards' LP Scores, sort keys and rows come from that one snapshot, so a re-rank landing between the two live
  // reads (e.g. at a 5-minute bucket boundary) cannot make the displayed scores disagree with the sort order.
  const merged: LiveResponse = {
    ...live,
    tokens,
    bestLp: headline.bestLp,
    bestLpByVenue: headline.bestLpByVenue,
    lpReadyByVenue: headline.lpReadyByVenue,
    lpStateByVenue: headline.lpStateByVenue,
    lpUniverseByVenue: headline.lpUniverseByVenue,
    selectedMetrics: headline.selectedMetrics,
    volTvl: headline.volTvl,
    liquidity: headline.liquidity,
    poolVolume: headline.poolVolume,
    volTvlByQuote: headline.volTvlByQuote,
    poolVolumeByVenue: headline.poolVolumeByVenue,
    volTvlByVenue: headline.volTvlByVenue,
    lpFeesByVenue: headline.lpFeesByVenue,
    lpReady: headline.lpReady,
    poolDataReady: headline.poolDataReady,
  };
  const t = merged.now;

  // Σ token volume over assets whose snapshot is live (within its scheduled refresh), from the active provider only.
  // Only figures that exist are summed: a withheld (stale / inconsistent source window) or unavailable volume is left
  // out and counted separately, never added as $0; assets without a current snapshot are not part of the sum either.
  let totalVolume: number | null = hasTokenMarket(tf, config.tokenMarketProvider) ? 0 : null;
  let liveCount = 0;
  let volumeCount = 0;
  for (const r of rows) {
    const tok = activeToken(merged, r.mint, config.tokenMarketProvider);
    if (tok?.stats && tokenFresh(tok, t)) {
      liveCount++;
      const v = tok.stats.volume[tf];
      if (totalVolume !== null && v !== null && Number.isFinite(v)) {
        totalVolume += v;
        volumeCount++;
      }
    }
  }
  // The page's price trends, windowed to the live service's clock like every other value of the response.
  // The page's price trends: the live service's own samples (the same ones behind the headline price and the on-chain
  // highs / lows); stored series only for tokens it holds none for (e.g. right after a restart, before seeding).
  const sparklines = await timed('db_trends', trendsFor(db, live, page.map((r) => r.mint), tf, t));
  return {
    timeframe: tf,
    generatedAt: t,
    solReference: solReferenceOf(headline),
    total: rows.length,
    limit: q.limit,
    offset: q.offset,
    items: page.map((r) => {
      const assetRows = rowsByAsset.get(r.mint);
      return assetItem(
        r,
        tf,
        merged,
        assetRows ? splitFor(assetRows, merged.pools, tf, t) : null,
        config,
        t,
        assetRows,
        assetRows ? meteoraTop(assetRows, r.mint, r.symbol, merged, tf, t, poolQualifies) : { usdc: null, sol: null, otherCount: 0 },
        assetRows ? venueTop(assetRows, r.mint, r.symbol, merged, tf, t, config, poolQualifies) : [],
        scopeDexes,
        sparklines.get(r.mint) ?? [],
      );
    }),
    // No asset with a current figure: unknown (—), never a "$0" total.
    totalVolume: volumeCount > 0 ? totalVolume : null,
    volumeCount,
    liveCount,
    lpReady: merged.lpReady,
    lpReadyByVenue: merged.lpReadyByVenue ?? {},
    lpUniverseByVenue: merged.lpUniverseByVenue ?? {},
    lpStateByVenue: merged.lpStateByVenue ?? {},
  };
}

/**
 * Per tracked venue in scope: the asset's top USDC and top SOL pool — the pool that DEX's LP Score cell names (its
 * highest venue score of the quote), else by selected-timeframe volume — and how many others it has there.
 */
function venueTop(rows: PoolWithStateRow[], mint: string, symbol: string, live: LiveResponse, tf: Timeframe, now: number, scope: DexScope, qualifies: (r: PoolWithStateRow) => boolean = () => true): VenueView[] {
  // `qualifies`: the minimum-LP-fees rule, so a card's top rows are the top QUALIFYING pools, never a row that fails the floor.
  const shown = rows.filter((r) => inScope(r.dex_id, scope) && isTrackedFamily(dexFamily(r.dex_id)) && isDisplayable(r, live.pools[r.address], tf) && qualifies(r));
  const newPools = newPoolAddresses(rows, now);
  const views = shown.map((r) => poolView(r, mint, symbol, live.pools[r.address], newPools, now, live.lp, tf, live.lpReadyByVenue, live.lpUniverseByVenue ?? {}, live.lpStateByVenue ?? {}));
  const byAddress = new Map(views.map((p) => [p.address, p]));
  return selectVenuePools(views.map((p) => ({ ...p, volume: p.volumes[tf], lpScore: p.lp?.score ?? null })), cellPool(live, mint)).map((v) => ({
    family: v.family,
    name: v.name,
    usdc: v.usdc ? byAddress.get(v.usdc.address)! : null,
    sol: v.sol ? byAddress.get(v.sol.address)! : null,
    otherCount: v.others.length,
    volume: v.volume,
  }));
}

/** The asset's main Meteora pools for the selected timeframe (highest-volume USDC and SOL pool), and how many others it has. */
function meteoraTop(rows: PoolWithStateRow[], mint: string, symbol: string, live: LiveResponse, tf: Timeframe, now: number, qualifies: (r: PoolWithStateRow) => boolean = () => true): NonNullable<AssetListItem['meteora']> {
  const met = rows.filter((r) => dexFamily(r.dex_id) === 'meteora' && isDisplayable(r, live.pools[r.address], tf) && qualifies(r));
  const newPools = newPoolAddresses(rows, now);
  const views = met.map((r) => poolView(r, mint, symbol, live.pools[r.address], newPools, now, live.lp, tf, live.lpReadyByVenue, live.lpUniverseByVenue ?? {}, live.lpStateByVenue ?? {}));
  const sel = selectMeteoraPools(views.map((p) => ({ ...p, volume: p.volumes[tf] })));
  const byAddress = new Map(views.map((p) => [p.address, p]));
  return { usdc: sel.usdc ? byAddress.get(sel.usdc.address)! : null, sol: sel.sol ? byAddress.get(sel.sol.address)! : null, otherCount: sel.others.length };
}

// ---- /api/assets/:mint and /pools ------------------------------------------------

export async function assetItemLive(db: D1Database, liveService: LiveService, row: AssetWithRanking, tf: Timeframe, config: AppConfig): Promise<AssetListItem> {
  const mapping = mapUnderlying(row);
  const live = await liveService.request({ tf, tokens: [row.mint], assets: [], mode: 'visible', ranges: true, ...(mapping.priced ? { underlying: [mapping] } : {}) });
  const rows = (await eligiblePoolsByAsset(db, [row.mint])).get(row.mint)?.filter((p) => !asleep(p.dex_id, config));
  const sparklines = await trendsFor(db, live, [row.mint], tf, live.now);
  return assetItem(row, tf, live, null, config, live.now, rows, null, [], config.dexes, sparklines.get(row.mint) ?? []);
}

export async function assetPoolsLive(
  db: D1Database,
  liveService: LiveService,
  mint: string,
  symbol: string,
  tf: Timeframe,
  persist: (live: LiveResponse, rows: Map<string, PoolWithStateRow[]>) => void,
  scope: DexScope = ALL_DEXES,
  dexes: readonly string[] = LP_VENUES,
  minFees = 0,
): Promise<AssetPoolsResponse> {
  const rowsByAsset = await eligiblePoolsByAsset(db, [mint]);
  // Meteora-focused: other DEXes' pools are neither refreshed nor returned.
  const rows = rowsByAsset.get(mint)!.filter((r) => inScope(r.dex_id, scope));
  rowsByAsset.set(mint, rows);
  // Expanded: the live service refreshes this asset's pools now (Meteora first) before answering.
  const scopeDexes: readonly string[] = dexes.filter((f) => (scope.dexes as readonly string[]).includes(f));
  const live = await liveService.request({ tf, tokens: [mint, WSOL_MINT], assets: [liveRequestAsset(mint, rows, scope)], mode: 'expanded', dexes: [...scopeDexes], ...(minFees > 0 ? { minFees } : {}) });
  persist(live, rowsByAsset);
  const now = live.now;

  // Pools a live source just discovered are not in D1 yet: show them from the snapshot.
  const known = new Set(rows.map((r) => r.address));
  const discoveredRows: PoolWithStateRow[] = live.discovered
    .filter((p) => !known.has(p.address) && inScope(p.dexId, scope) && isEligiblePool({ baseMint: p.base.mint, quoteMint: p.quote.mint, dexId: p.dexId }, mint))
    .map((p) => discoveredRow(p, mint, now));
  const all = [...rows, ...discoveredRows];
  const newPools = newPoolAddresses(all, now);
  const pools = sortPools(
    all.filter((r) => isDisplayable(r, live.pools[r.address], tf)).map((r) => poolView(r, mint, symbol, live.pools[r.address], newPools, now, live.lp, tf, live.lpReadyByVenue, live.lpUniverseByVenue ?? {}, live.lpStateByVenue ?? {})),
    tf,
  );
  const meteora = selectMeteoraPools(pools.filter((p) => p.family === 'meteora').map((p) => ({ ...p, volume: p.volumes[tf] })));
  // With MIN LP FEES, the top rows and the others are the pools that reach it (as on the card), so no pool shows twice.
  const qualifies = (p: PoolView) => minFees <= 0 || (live.feesByPool?.[p.address] ?? -1) >= minFees;
  const venues = selectVenuePools(pools.filter(qualifies).map((p) => ({ ...p, volume: p.volumes[tf], lpScore: p.lp?.score ?? null })), cellPool(live, mint)).map((v) => ({ family: v.family, name: v.name, usdc: v.usdc?.address ?? null, sol: v.sol?.address ?? null, others: v.others.map((p) => p.address), volume: v.volume }));
  return {
    mint,
    symbol,
    timeframe: tf,
    generatedAt: now,
    solReference: solReferenceOf(live),
    pools,
    meteora: { usdc: meteora.usdc?.address ?? null, sol: meteora.sol?.address ?? null, others: meteora.others.map((p) => p.address) },
    venues,
    split: splitFor(all, live.pools, tf, now),
    lpReady: live.lpReady,
    lpReadyByVenue: live.lpReadyByVenue ?? {},
    lpUniverseByVenue: live.lpUniverseByVenue ?? {},
    lpStateByVenue: live.lpStateByVenue ?? {},
  };
}

/** A just-discovered pool shaped like a D1 row (first seen now; not NEW unless it qualifies). */
function discoveredRow(p: LiveResponse['discovered'][number], mint: string, now: number): PoolWithStateRow {
  const quote = p.base.mint === mint ? p.quote.mint : p.base.mint;
  return {
    network: p.network,
    address: p.address,
    dex_id: p.dexId,
    dex_name: p.dexName,
    name: p.name,
    rwa_mint: mint,
    base_mint: p.base.mint,
    quote_mint: p.quote.mint,
    base_symbol: p.base.symbol,
    quote_symbol: p.quote.symbol,
    pool_type: null,
    bin_step: null,
    fee_info: null,
    pool_created_at: p.poolCreatedAt,
    first_seen: now,
    last_seen: now,
    discovered_via: 'reconciliation',
    // Not new unless created within the window (mirrors ingest's backfill rule).
    is_backfill: p.poolCreatedAt !== null && now - p.poolCreatedAt <= 24 * 3_600_000 ? 0 : 1,
    enrichment_source: null,
    enrichment_status: null,
    enriched_at: null,
    enrichment_json: null,
    next_market_refresh_at: 0,
    market_last_attempt_at: null,
    market_last_error: null,
    eligible: 1,
    quote_kind: quote === 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' ? 'USDC' : 'SOL',
    state: null,
  };
}
