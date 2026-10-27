/**
 * Composes API responses from D1 structure + live values (≤ 60 s).
 *
 *   /api/assets              rank with live headline values, then make the
 *                            visible page's pools live (Meteora share, top DEX)
 *   /api/assets/:mint/pools  expanded asset: refresh its pools now, Meteora first
 *
 * Any value without a live (≤ 60 s) refresh is returned as null, never an older
 * figure. Structural data (pool identity, DEX, type, bin/tick, configured fee,
 * creation time) comes from D1 and is never erased by a missing live value.
 */
import type { AssetListItem, AssetListResponse, AssetPoolsResponse, BestLpView, PoolEnrichmentView, PoolView, VolumeSplitView } from '../../shared/api-types';
import type { UnderlyingUnavailable, UnderlyingView } from '../../shared/underlying';
import { mapUnderlying, type UnderlyingMapping } from '../underlying/mapping';
import { LIVE_MAX_AGE_MS, LP_SORT_ALIASES, TIMEFRAMES, type Timeframe } from '../../shared/domain';
import { dexDisplayName, dexFamily, dexFamilyName, displayPair, isEligiblePool } from '../../shared/eligibility';
import { computeVolumeSplit, selectMeteoraPools, type SplitPoolInput } from '../../shared/markets';
import { dexInfoSummary, poolFees, poolLinks, type FeeModel } from '../../shared/pools';
import type { AppConfig } from '../config';
import { tokenLinks } from './links';
import { poolsForMints, presentFeeInfo, sourceEnrichmentStatement, type PoolWithStateRow } from '../db/pools';
import { runBatched } from '../db/events';
import type { JobContext } from '../jobs/context';
import { safeJsonParse } from '../lib/util';
import { liveSourceFor, type LiveAssetRequest, type LivePool, type LiveRequest, type LiveResponse } from '../live/core';
import { isLiveMarket } from '../services/aggregation';
import { isLivePool } from '../services/free-pools';
import { ingestPools } from '../services/pool-ingest';
import { rowToPoolWithState } from '../services/summaries';
import { dexPresence, mapTransferFee, matchingAssets, newPoolAddresses, sparklineFor, type AssetWithRanking } from './read-model';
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

const isLive = (at: number | null | undefined, now: number) => at !== null && at !== undefined && now - at <= LIVE_MAX_AGE_MS;

// ---- Structure ------------------------------------------------------------------

interface StoredFeeInfo {
  feeRatePct?: number | null;
  baseFeePct?: number | null;
  feeModel?: 'fixed' | 'dynamic' | null;
  variableFee?: 'dynamic' | 'adaptive' | null;
  tickSpacing?: number | null;
}

/** Eligible pools per asset (structure from D1). */
async function eligiblePoolsByAsset(db: D1Database, mints: string[]): Promise<Map<string, PoolWithStateRow[]>> {
  const out = new Map<string, PoolWithStateRow[]>(mints.map((m) => [m, []]));
  if (mints.length === 0) return out;
  const rows = await poolsForMints(db, mints);
  for (const r of rows) {
    for (const m of [r.base_mint, r.quote_mint]) {
      if (out.has(m) && isEligiblePool({ baseMint: r.base_mint, quoteMint: r.quote_mint, dexId: r.dex_id }, m)) out.get(m)!.push(r);
    }
  }
  return out;
}

/** Pools in the product's scope: Meteora only, or every DEX (LIVE_DEX_SCOPE=all). */
const inScope = (dexId: string, scope: AppConfig['liveDexScope']) => scope === 'all' || dexFamily(dexId) === 'meteora';

function liveRequestAsset(mint: string, pools: PoolWithStateRow[], scope: AppConfig['liveDexScope']): LiveAssetRequest {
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
function enrichmentFor(r: PoolWithStateRow, live: LivePool | undefined): { view: PoolEnrichmentView | null; model: FeeModel | null } {
  const le = live?.enrichment ?? null;
  const stored = r.enrichment_status === 'ok';
  if (!le && !stored) return { view: null, model: null };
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
  return {
    view: { source: le?.source ?? r.enrichment_source ?? 'unknown', ...info, summary: dexInfoSummary(info) },
    model: fee.feeModel ? { kind: fee.feeModel, ratePct: feeRatePct } : null,
  };
}

/** Does a pool belong on screen? Live data decides for measured DEXes; stored liveness otherwise. */
function isDisplayable(r: PoolWithStateRow, live: LivePool | undefined, tf: Timeframe): boolean {
  if (live?.missing) return false;
  if (live) return (live.liquidityUsd ?? 0) >= 100 || (live.volume['24h'] ?? 0) > 0 || (live.volume[tf] ?? 0) > 0;
  return isLiveMarket(rowToPoolWithState(r));
}

function poolView(r: PoolWithStateRow, mint: string, symbol: string, liveRaw: LivePool | undefined, newPools: Set<string>, now: number, lp: LiveResponse['lp']): PoolView {
  const live = liveRaw && isLive(liveRaw.at, now) && !liveRaw.missing ? liveRaw : undefined;
  const { view: enrichment, model } = enrichmentFor(r, liveRaw);
  const volumes = Object.fromEntries(TIMEFRAMES.map((t) => [t, live ? live.volume[t] : null])) as Record<Timeframe, number | null>;
  const assetIsLiveBase = live ? live.baseMint === mint : false;
  const family = dexFamily(r.dex_id);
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
    volumes,
    fees: live ? poolFees(live.fees, volumes, model) : { '5m': null, '1h': null, '6h': null, '24h': null },
    onchain: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] !== undefined) : [],
    warming: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] === 'warming') : [],
    unverified: live ? TIMEFRAMES.filter((t) => live.windowStatus?.[t] === 'unverified') : [],
    feeModel: model,
    lp: live ? (lp[r.address] ?? null) : null,
    windows: live?.windows ?? null,
    priceUsd: live ? (assetIsLiveBase ? live.basePriceUsd : live.quotePriceUsd) : null,
    liquidityUsd: live?.liquidityUsd ?? null,
    poolCreatedAt: r.pool_created_at,
    isNew: newPools.has(r.address),
    enrichment,
    links: poolLinks(r.dex_id, r.address, mint, enrichment?.poolType ?? null),
  };
}

function splitFor(rows: PoolWithStateRow[], live: Record<string, LivePool>, tf: Timeframe, now: number): VolumeSplitView {
  const inputs: SplitPoolInput[] = [];
  let asOf: number | null = null;
  for (const r of rows) {
    const l = live[r.address];
    if (!isDisplayable(r, l, tf)) continue;
    const measured = liveSourceFor(r.dex_id) !== null;
    const fresh = l !== undefined && isLive(l.at, now) && !l.missingWindows.includes(tf);
    inputs.push({
      family: dexFamily(r.dex_id),
      measured,
      live: fresh,
      volume: fresh ? l.volume[tf] : null,
      volume24h: fresh ? l.volume['24h'] : null,
      warming: fresh && l.windowStatus?.[tf] === 'warming',
      onchain: fresh && l.windowStatus?.[tf] !== undefined,
      unverified: fresh && l.windowStatus?.[tf] === 'unverified',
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

// ---- Persistence of what the live sources taught us (structure only) -------------

/**
 * Newly discovered eligible pools are stored; native enrichment that differs
 * from D1 is written (sourceEnrichmentStatement only writes on change). Market
 * values are never persisted from here.
 */
export async function persistLiveStructure(ctx: JobContext, live: LiveResponse, rowsByAsset: Map<string, PoolWithStateRow[]>): Promise<void> {
  // Same liveness rule as scheduled discovery: abandoned pools (dust liquidity, no volume) are not stored.
  const alive = live.discovered.filter(isLivePool);
  if (alive.length > 0) await ingestPools(ctx, alive, { via: 'reconciliation', backfill: () => true, screenCandidates: false });
  const stmts: D1PreparedStatement[] = [];
  for (const rows of rowsByAsset.values()) {
    for (const r of rows) {
      const e = live.pools[r.address]?.enrichment;
      if (!e) continue;
      // Skip when the merge would change nothing (the statement also guards this).
      const merged = { ...safeJsonParse<Record<string, unknown>>(r.fee_info, {}), ...JSON.parse(presentFeeInfo(e.feeInfo)) };
      const sameFee = r.fee_info !== null && JSON.stringify(merged) === JSON.stringify(safeJsonParse<Record<string, unknown>>(r.fee_info, {}));
      if (r.enrichment_status === 'ok' && sameFee && (e.poolType ?? r.pool_type) === r.pool_type && (e.binStep ?? r.bin_step) === r.bin_step) continue;
      stmts.push(sourceEnrichmentStatement(ctx.db, r.network, r.address, e, live.now));
    }
  }
  if (stmts.length > 0) await runBatched(ctx.db, stmts);
}

// ---- /api/assets ----------------------------------------------------------------

function rankValue(r: AssetWithRanking, live: LiveResponse, q: AssetListQuery): number | string | null {
  const t = live.tokens[r.mint]?.stats;
  const tf = q.timeframe;
  switch (q.sort) {
    case 'volume':
      return t ? t.volume[tf] : (r[`t_vol_${tf}` as const] ?? 0);
    case 'change':
      return t ? t.priceChange[tf] : r[`t_chg_${tf}` as const];
    case 'price':
      return t ? t.priceUsd : r.t_price;
    case 'liquidity':
      // Current TVL (≤ 60 s) summed over the asset's live Meteora pools; the stored summary only while the live universe
      // warms up (or while a Durable Object still on the previous code version answers without the field, right after a deploy).
      return live.lpReady && live.liquidity ? (live.liquidity[r.mint] ?? null) : r.liquidity_usd;
    case 'pools':
      return r.pool_count ?? 0;
    case 'symbol':
      return r.symbol.toLowerCase();
    case 'name':
      return r.name.toLowerCase();
    case 'first_seen':
      return r.first_seen;
    case 'lp_sol':
      return live.lpReady ? (live.bestLp[r.mint]?.SOL?.score.score ?? null) : null;
    case 'lp_usdc':
      return live.lpReady ? (live.bestLp[r.mint]?.USDC?.score.score ?? null) : null;
    case 'vol_tvl':
      return live.lpReady ? (live.volTvl[r.mint] ?? null) : null;
    // Highest per-pool selected-timeframe Vol/TVL among the asset's live eligible Meteora pools of that quote (each pool's
    // own volume / its current TVL; never summed); a valid 0x is a value, null = no such pool.
    case 'sol_vol_tvl':
      return live.volTvlByQuote?.[r.mint]?.SOL ?? null;
    case 'usdc_vol_tvl':
      return live.volTvlByQuote?.[r.mint]?.USDC ?? null;
    // Highest selected-timeframe volume among the asset's live eligible Meteora pools of that quote (never a sum); null = none.
    case 'sol_pool_volume':
      return live.poolVolume?.[r.mint]?.SOL ?? null;
    case 'usdc_pool_volume':
      return live.poolVolume?.[r.mint]?.USDC ?? null;
    default: {
      // lp (and its older aliases lp_1h / lp_24h / best_lp): the better of the two quote scores (saved URLs only).
      if (!LP_SORT_ALIASES.has(q.sort) || !live.lpReady) return null;
      const b = live.bestLp[r.mint];
      const scores = [b?.SOL?.score.score, b?.USDC?.score.score].filter((s): s is number => s !== undefined);
      return scores.length > 0 ? Math.max(...scores) : null;
    }
  }
}

function compareRanked(a: number | string | null, b: number | string | null, dir: 'asc' | 'desc'): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1; // nulls last in both directions
  if (b === null) return -1;
  const c = typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b));
  return dir === 'asc' ? c : -c;
}

/** The asset's best-scoring Meteora pool of one quote for the selected timeframe, labelled "TTWO / USDC · Meteora" from its stored row. */
function bestLpFor(r: AssetWithRanking, live: LiveResponse, rows: PoolWithStateRow[] | undefined, quote: 'SOL' | 'USDC'): BestLpView | null {
  const best = live.lpReady ? live.bestLp[r.mint]?.[quote] : undefined;
  if (!best) return null;
  const row = rows?.find((p) => p.address === best.address);
  return {
    address: best.address,
    dexName: dexFamilyName(dexFamily(best.dexId)),
    pair: row ? displayPair({ baseMint: row.base_mint, quoteMint: row.quote_mint, baseSymbol: row.base_symbol, quoteSymbol: row.quote_symbol }, r.mint, r.symbol) : null,
    info: row ? (enrichmentFor(row, live.pools[row.address]).view?.summary ?? null) : null,
    lp: best.score,
  };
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
): AssetListItem {
  const tok = live.tokens[r.mint];
  const stats = tok && isLive(tok.at, now) ? tok.stats : null;
  const mapping = mapUnderlying(r);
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
    headlineStatus: stats ? 'live' : tok && isLive(tok.at, now) ? 'none' : 'refreshing',
    priceUsd: stats?.priceUsd ?? null,
    priceChange: stats?.priceChange[tf] ?? null,
    volume: stats ? stats.volume[tf] : null,
    poolCount: r.pool_count ?? 0,
    dexes: dexPresence(r),
    split,
    sparkline: sparklineFor(r, tf),
    transferFee: mapTransferFee(r),
    bestLpSol: bestLpFor(r, live, rows, 'SOL'),
    bestLpUsdc: bestLpFor(r, live, rows, 'USDC'),
    volTvl: live.lpReady ? (live.volTvl[r.mint] ?? null) : null,
    solPoolVolume: live.poolVolume?.[r.mint]?.SOL ?? null,
    usdcPoolVolume: live.poolVolume?.[r.mint]?.USDC ?? null,
    solVolTvl: live.volTvlByQuote?.[r.mint]?.SOL ?? null,
    usdcVolTvl: live.volTvlByQuote?.[r.mint]?.USDC ?? null,
    meteora,
    links: tokenLinks(r.mint),
    isNew: r.is_backfill === 0 && now - r.first_seen <= config.newBadgeMs,
    hasNewPool: r.has_new_pool === 1,
    underlying: live.underlying?.[r.mint] ?? underlyingFallback(mapping),
  };
}

export async function listAssetsLive(
  db: D1Database,
  liveService: LiveService,
  q: AssetListQuery,
  config: AppConfig,
  now: number,
  persist: (live: LiveResponse, rows: Map<string, PoolWithStateRow[]>) => void,
): Promise<AssetListResponse> {
  const rows = await matchingAssets(db, q, now, config.liveDexScope);
  const tf = q.timeframe;

  // 1. Headline values for ranking and display: every match when it fits,
  //    otherwise the assets trading on Jupiter (background 24 h volume) first.
  const byBackground = [...rows].sort((a, b) => (b.t_vol_24h ?? 0) - (a.t_vol_24h ?? 0));
  const tokenMints = byBackground.slice(0, MAX_LIVE_TOKENS).map((r) => r.mint);
  const headline = await liveService.request({ tf, tokens: tokenMints, assets: [], mode: 'visible' });

  // 2. Rank with live values (background values only order assets that are not live).
  const ranked = rows
    .map((r) => ({ r, v: rankValue(r, headline, q) }))
    .sort((a, b) => compareRanked(a.v, b.v, q.direction) || a.r.symbol.localeCompare(b.r.symbol) || a.r.mint.localeCompare(b.r.mint))
    .map((x) => x.r);
  const page = ranked.slice(q.offset, q.offset + q.limit);

  // 3. The visible page's pools: Meteora share and top DEX need live pool volumes; the page's mapped
  //    underlyings are requested in the same call (their divergence uses the same token snapshot).
  const withPools = page.filter((r) => (r.pool_count ?? 0) > 0).map((r) => r.mint);
  const rowsByAsset = await eligiblePoolsByAsset(db, withPools);
  const underlying = page.map(mapUnderlying).filter((m) => m.priced);
  const live =
    withPools.length > 0 || underlying.length > 0
      ? await liveService.request({
          tf,
          tokens: page.map((r) => r.mint),
          assets: withPools.map((m) => liveRequestAsset(m, rowsByAsset.get(m)!, config.liveDexScope)),
          mode: 'visible',
          underlying,
        })
      : headline;
  persist(live, rowsByAsset);
  const tokens = { ...headline.tokens, ...live.tokens };
  // The cards' LP Scores come from the same ranking that ordered the page (the headline request), so a
  // universe re-rank landing between the two live requests (e.g. at a 5-minute bucket boundary) cannot
  // make the displayed scores disagree with the sort order.
  const merged: LiveResponse = {
    ...live,
    tokens,
    bestLp: headline.bestLp,
    volTvl: headline.volTvl,
    liquidity: headline.liquidity,
    poolVolume: headline.poolVolume,
    volTvlByQuote: headline.volTvlByQuote,
    lpReady: headline.lpReady,
  };
  const t = merged.now;

  let totalVolume = 0;
  let liveCount = 0;
  for (const r of rows) {
    const tok = tokens[r.mint];
    if (tok?.stats && isLive(tok.at, t)) {
      liveCount++;
      totalVolume += tok.stats.volume[tf] ?? 0;
    }
  }
  return {
    timeframe: tf,
    generatedAt: t,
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
        assetRows ? meteoraTop(assetRows, r.mint, r.symbol, merged, tf, t) : { usdc: null, sol: null, otherCount: 0 },
      );
    }),
    totalVolume,
    liveCount,
    lpReady: merged.lpReady,
  };
}

/** The asset's main Meteora pools for the selected timeframe (highest-volume USDC and SOL pool), and how many others it has. */
function meteoraTop(rows: PoolWithStateRow[], mint: string, symbol: string, live: LiveResponse, tf: Timeframe, now: number): NonNullable<AssetListItem['meteora']> {
  const met = rows.filter((r) => dexFamily(r.dex_id) === 'meteora' && isDisplayable(r, live.pools[r.address], tf));
  const newPools = newPoolAddresses(rows, now);
  const views = met.map((r) => poolView(r, mint, symbol, live.pools[r.address], newPools, now, live.lp));
  const sel = selectMeteoraPools(views.map((p) => ({ ...p, volume: p.volumes[tf] })));
  const byAddress = new Map(views.map((p) => [p.address, p]));
  return { usdc: sel.usdc ? byAddress.get(sel.usdc.address)! : null, sol: sel.sol ? byAddress.get(sel.sol.address)! : null, otherCount: sel.others.length };
}

// ---- /api/assets/:mint and /pools ------------------------------------------------

export async function assetItemLive(db: D1Database, liveService: LiveService, row: AssetWithRanking, tf: Timeframe, config: AppConfig): Promise<AssetListItem> {
  const mapping = mapUnderlying(row);
  const live = await liveService.request({ tf, tokens: [row.mint], assets: [], mode: 'visible', ...(mapping.priced ? { underlying: [mapping] } : {}) });
  const rows = (await eligiblePoolsByAsset(db, [row.mint])).get(row.mint);
  return assetItem(row, tf, live, null, config, live.now, rows);
}

export async function assetPoolsLive(
  db: D1Database,
  liveService: LiveService,
  mint: string,
  symbol: string,
  tf: Timeframe,
  persist: (live: LiveResponse, rows: Map<string, PoolWithStateRow[]>) => void,
  scope: AppConfig['liveDexScope'] = 'all',
): Promise<AssetPoolsResponse> {
  const rowsByAsset = await eligiblePoolsByAsset(db, [mint]);
  // Meteora-focused: other DEXes' pools are neither refreshed nor returned.
  const rows = rowsByAsset.get(mint)!.filter((r) => inScope(r.dex_id, scope));
  rowsByAsset.set(mint, rows);
  // Expanded: the live service refreshes this asset's pools now (Meteora first) before answering.
  const live = await liveService.request({ tf, tokens: [mint], assets: [liveRequestAsset(mint, rows, scope)], mode: 'expanded' });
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
    all.filter((r) => isDisplayable(r, live.pools[r.address], tf)).map((r) => poolView(r, mint, symbol, live.pools[r.address], newPools, now, live.lp)),
    tf,
  );
  const meteora = selectMeteoraPools(pools.filter((p) => p.family === 'meteora').map((p) => ({ ...p, volume: p.volumes[tf] })));
  return {
    mint,
    symbol,
    timeframe: tf,
    generatedAt: now,
    pools,
    meteora: { usdc: meteora.usdc?.address ?? null, sol: meteora.sol?.address ?? null, others: meteora.others.map((p) => p.address) },
    split: splitFor(all, live.pools, tf, now),
    lpReady: live.lpReady,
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
