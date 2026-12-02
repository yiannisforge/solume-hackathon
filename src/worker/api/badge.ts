/**
 * Badge API composition (GET /api/badge/v1/*): Solume's Markets projected onto the compact wire format of
 * shared/badge.ts for the Solana Breakpoint badge app.
 *
 *   /api/badge/v1/markets        one page of the Markets list   = listAssetsLive, projected
 *   /api/badge/v1/assets/:mint   an asset and its Meteora pools = assetItemLive + assetPoolsLive, projected
 *
 * It reads exactly what the web routes read — D1 structure and the live service's cache — through the same functions,
 * so ranking, freshness and LP Scores are Solume's own and cannot drift from the site. A badge request therefore never
 * causes an upstream call and never writes to D1. Only the fields below leave the Worker: the underlying-market layer
 * (reference price, premium / discount, market highs / lows) that the web card carries is never part of an answer.
 */
import type { AssetListItem, PoolView, SolReferenceView } from '../../shared/api-types';
import {
  BADGE_API_VERSION,
  BADGE_ASSET_FLAG,
  BADGE_HEADLINE,
  BADGE_LP_STATE,
  BADGE_MAX_BYTES,
  BADGE_NO_SCORE,
  BADGE_POOL_FLAG,
  BADGE_POOL_KINDS,
  BADGE_REFRESH_SECONDS,
  BADGE_SORTS,
  badgeAge,
  badgeBytes,
  badgeNumber,
  badgeText,
  type BadgeAssetHead,
  type BadgeAssetResponse,
  type BadgeEnvelope,
  type BadgeLpRanking,
  type BadgeMarketRow,
  type BadgeMarketsResponse,
  type BadgeNoScore,
  type BadgePoolRow,
  type BadgeSort,
} from '../../shared/badge';
import { ASSET_TYPE_LABELS, hasTokenChange, hasTokenMarket, isSampledChange, type Timeframe } from '../../shared/domain';
import { LP_MIN_UNIVERSE_POOLS, MIN_SCORE_LIQUIDITY_USD, type LpRankingState } from '../../shared/lp-score';
import type { AppConfig } from '../config';
import { assetItemLive, assetPoolsLive, listAssetsLive, type LiveService } from './live-view';
import { getAsset } from './read-model';
import { assetListQuery, type BadgeAssetQuery, type BadgeMarketsQuery } from './schemas';

/** The badge shows Meteora pools (DLMM, DLMM Pro, DAMM v2), whatever other DEXes are switched on. */
const BADGE_DEXES = ['meteora'] as const;

/** Public requests write nothing to D1 (as the web routes). */
const noPersist = () => undefined;

/** Seconds, bounded so a far-off time stays a small integer on the badge. */
const seconds = (ms: number) => Math.max(-86_400, Math.min(86_400, Math.round(ms / 1000)));

interface RankingFields {
  lpReady: boolean;
  lpReadyByVenue: Record<string, boolean>;
  lpUniverseByVenue: Record<string, number>;
  lpStateByVenue?: Record<string, LpRankingState>;
}

/** Meteora's LP Score ranking for the timeframe: served or not, its state and age, and its percentile population. */
function lpRanking(r: RankingFields, t: number): BadgeLpRanking {
  const ready = r.lpReadyByVenue['meteora'] ?? r.lpReady;
  const state = r.lpStateByVenue?.['meteora'];
  const status = state?.status ?? (ready ? 'ranked' : 'warming');
  return [ready ? 1 : 0, BADGE_LP_STATE[status], badgeAge(state?.rankedAt, t), r.lpUniverseByVenue['meteora'] ?? 0];
}

function envelope(tf: Timeframe, t: number, sol: SolReferenceView | null | undefined, lp: BadgeLpRanking, config: AppConfig): BadgeEnvelope {
  const provider = config.tokenMarketProvider;
  const price = sol ? badgeNumber(sol.priceUsd, 7) : null;
  return {
    v: BADGE_API_VERSION,
    t: Math.floor(t / 1000),
    tf,
    r: BADGE_REFRESH_SECONDS,
    sol: sol && price !== null && price > 0 ? [price, badgeAge(sol.at, t) ?? 0, seconds(sol.freshUntil - t)] : null,
    lp,
    tv: hasTokenMarket(tf, provider) ? 1 : 0,
    tc: !hasTokenChange(tf, provider) ? 0 : isSampledChange(tf, provider) ? 2 : 1,
  };
}

/**
 * The token headline as the web card shows it: figures only from a snapshot that exists (live, or the last valid one
 * marked stale), with its age and how long it stays current.
 */
function headline(a: AssetListItem, t: number) {
  const shown = a.headlineAt !== null && (a.headlineStatus === 'live' || a.headlineStatus === 'stale');
  const change = shown && a.priceChange !== null && Number.isFinite(a.priceChange) ? (Math.abs(a.priceChange) >= 100 ? badgeNumber(a.priceChange) : Number(a.priceChange.toFixed(4))) : null;
  let flags = 0;
  if (shown && a.volumeIssue === 'source_stale') flags |= BADGE_ASSET_FLAG.volumeStale;
  if (shown && a.volumeIssue === 'source_inconsistent') flags |= BADGE_ASSET_FLAG.volumeInconsistent;
  if (shown && a.changeIssue === 'source_stale') flags |= BADGE_ASSET_FLAG.changeStale;
  if (a.bestLpSol?.lp.estimated) flags |= BADGE_ASSET_FLAG.lpSolEstimated;
  if (a.bestLpUsdc?.lp.estimated) flags |= BADGE_ASSET_FLAG.lpUsdcEstimated;
  return {
    price: shown ? badgeNumber(a.priceUsd, 7) : null,
    change,
    volume: shown ? badgeNumber(a.volume) : null,
    lpSol: a.bestLpSol?.lp.score ?? null,
    lpUsdc: a.bestLpUsdc?.lp.score ?? null,
    status: BADGE_HEADLINE[a.headlineStatus],
    age: shown ? badgeAge(a.headlineAt, t) : null,
    freshFor: shown && a.headlineFreshUntil !== null && a.headlineFreshUntil !== undefined ? seconds(a.headlineFreshUntil - t) : null,
    flags,
  };
}

/** The sort's own pool figure for the row's fourth column (the token volume column otherwise). */
function metricFor(a: AssetListItem, s: BadgeSort): number | null {
  switch (s) {
    case 'pvs':
      return badgeNumber(a.solPoolVolume);
    case 'pvu':
      return badgeNumber(a.usdcPoolVolume);
    case 'vts':
      return badgeNumber(a.solVolTvl, 4);
    case 'vtu':
      return badgeNumber(a.usdcVolTvl, 4);
    default:
      return null;
  }
}

/**
 * The oldest snapshot among the Meteora pools a row's pool figures come from (the pools its LP Scores name and its
 * top pools by volume); the asset's oldest pool value when none of them is on the card.
 */
function poolAge(a: AssetListItem, t: number): number | null {
  const met = a.venues.find((v) => v.family === 'meteora');
  const ats = [met?.sol, met?.usdc, a.meteora?.sol, a.meteora?.usdc].flatMap((p) => (p && p.liveAt !== null ? [p.liveAt] : []));
  return badgeAge(ats.length > 0 ? Math.min(...ats) : (a.split?.asOf ?? null), t);
}

function marketRow(a: AssetListItem, s: BadgeSort, t: number): BadgeMarketRow {
  const h = headline(a, t);
  return [badgeText(a.symbol, 10), a.mint, h.price, h.change, h.volume, h.lpSol, h.lpUsdc, metricFor(a, s), h.status, h.age, h.freshFor, poolAge(a, t), h.flags];
}

/**
 * Drop rows from the end until the body fits a badge answer. A backstop: the largest page of the longest rows the API
 * can write is about 2.4 KB (tests/badge-api.test.ts), so today nothing is ever dropped.
 */
export function fit<B, R>(body: B, rows: R[]): B {
  while (rows.length > 1 && badgeBytes(body) > BADGE_MAX_BYTES) rows.pop();
  return body;
}

export async function badgeMarkets(db: D1Database, live: LiveService, q: BadgeMarketsQuery, config: AppConfig, now: number): Promise<BadgeMarketsResponse> {
  // The web list's own query, with the badge's fixed scope: verified assets with a Meteora pool, best first.
  const query = assetListQuery.parse({ timeframe: q.tf, sort: BADGE_SORTS[q.s], direction: 'desc', dex: BADGE_DEXES.join(','), limit: q.n, offset: q.o });
  const list = await listAssetsLive(db, live, query, config, now, noPersist);
  const t = list.generatedAt;
  const rows = list.items.map((a) => marketRow(a, q.s, t));
  return fit({ ...envelope(q.tf, t, list.solReference, lpRanking(list, t), config), s: q.s, o: list.offset, total: list.total, rows }, rows);
}

/** Why a Meteora pool has no LP Score, in the order the web's own reason is decided (live-view.ts lpUnscoreableReason). */
function noScore(p: PoolView, tf: Timeframe, [ready, state, , universe]: BadgeLpRanking): BadgeNoScore {
  if (p.lp) return BADGE_NO_SCORE.scored;
  if (p.liveAt === null) return BADGE_NO_SCORE.notRefreshed;
  if (!ready) return state === BADGE_LP_STATE.expired ? BADGE_NO_SCORE.expired : BADGE_NO_SCORE.warming;
  if ((p.liquidityUsd ?? 0) < MIN_SCORE_LIQUIDITY_USD) return BADGE_NO_SCORE.dust;
  if (p.volumes[tf] === null) return BADGE_NO_SCORE.noVolume;
  if (p.fees[tf] === null) return BADGE_NO_SCORE.noFees;
  if (universe < LP_MIN_UNIVERSE_POOLS) return BADGE_NO_SCORE.smallUniverse;
  return BADGE_NO_SCORE.other;
}

/** One Meteora pool row; null for a pool that is not one of the badge's three kinds or has no canonical quote. */
function poolRow(p: PoolView, tf: Timeframe, t: number, lp: BadgeLpRanking): BadgePoolRow | null {
  const kind = BADGE_POOL_KINDS[p.dexId];
  const e = p.enrichment;
  if (kind === undefined || (p.quoteKind !== 'SOL' && p.quoteKind !== 'USDC')) return null;
  // Solume's "meteora" id is Meteora DLMM (shared/pools.ts): a row stored under it with another pool type is not a DLMM.
  if (kind === 0 && e?.poolType && e.poolType !== 'DLMM') return null;
  const fee = p.fees[tf];
  const step = e?.binStep ?? e?.tickSpacing ?? null;
  let flags = 0;
  if (fee?.estimated) flags |= BADGE_POOL_FLAG.feesEstimated;
  if (p.lp?.estimated) flags |= BADGE_POOL_FLAG.lpEstimated;
  if (e?.variableFee && e.poolType !== 'DLMM') flags |= BADGE_POOL_FLAG.variableFee;
  if (p.isNew) flags |= BADGE_POOL_FLAG.isNew;
  if (p.lp?.thin) flags |= BADGE_POOL_FLAG.thin;
  return [
    p.address,
    kind,
    p.quoteKind === 'SOL' ? 0 : 1,
    step !== null && Number.isFinite(step) ? step : null,
    badgeNumber(e?.feeRatePct, 4),
    badgeNumber(p.volumes[tf]),
    badgeNumber(fee?.usd),
    badgeNumber(p.liquidityUsd),
    p.lp?.score ?? null,
    badgeAge(p.liveAt, t),
    flags,
    noScore(p, tf, lp),
  ];
}

/** null = no such admitted asset (the route answers 404). */
export async function badgeAsset(db: D1Database, live: LiveService, mint: string, q: BadgeAssetQuery, config: AppConfig, now: number): Promise<BadgeAssetResponse | null> {
  const row = await getAsset(db, mint, now);
  if (!row || (row.verification_status !== 'verified' && row.verification_status !== 'corroborated')) return null;
  const item = await assetItemLive(db, live, row, q.tf, config);
  const pools = await assetPoolsLive(db, live, mint, row.symbol, q.tf, noPersist, config, BADGE_DEXES, 0);
  const t = pools.generatedAt;
  const lp = lpRanking(pools, t);
  // Meteora pools in the web's own order (selected-timeframe volume, then liquidity); `pool` narrows to one of them.
  const all = pools.pools.flatMap((p) => (p.family === 'meteora' && (q.pool === undefined || p.address === q.pool) ? [poolRow(p, q.tf, t, lp)] : [])).filter((r): r is BadgePoolRow => r !== null);
  const page = all.slice(q.o, q.o + q.n);
  const h = headline(item, t);
  const a: BadgeAssetHead = [badgeText(row.symbol, 10), badgeText(row.name, 40), h.price, h.change, h.volume, h.lpSol, h.lpUsdc, h.status, h.age, h.freshFor, h.flags, ASSET_TYPE_LABELS[row.asset_type] ?? ''];
  return fit({ ...envelope(q.tf, t, pools.solReference, lp, config), a, o: q.o, total: all.length, pools: page }, page);
}
