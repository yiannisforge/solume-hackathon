/**
 * Research capture assembly: which assets to snapshot (mapped assets with eligible
 * Meteora activity, i.e. the live LP universe) and how one 5-minute row is built
 * from the live service's current values plus the underlying reference.
 */
import { USDC_MINT, WSOL_MINT } from '../../shared/eligibility';
import { lpInputFor, type LiveResponse } from '../live/core';
import { NEW_YORK, zonedTime } from './session';
import { mapUnderlying, type MappableAsset, type UnderlyingMapping } from './mapping';
import type { ResearchRow, ResearchVenueRow } from './research';
import { dexFamily } from '../../shared/eligibility';
import type { UnderlyingService } from './service';

export interface ResearchAsset extends MappableAsset {
  current_transfer_fee_bps: number | null;
}

/** Result of one research capture (plain data: it crosses the Durable Object RPC boundary). */
export interface ResearchTickResult {
  ok: boolean;
  skipped?: string;
  bucket?: number;
  assets?: number;
  mapped?: number;
  rows?: number;
  withReference?: number;
  withDivergence?: number;
  lpReady?: boolean;
  session?: string | null;
  refreshed?: { assets: number; tokens: number; refreshedAssets: number; calls: number; ms: number } | 'timeout';
  durationMs?: number;
}

/** Admitted assets with at least one displayable eligible Meteora pool (the same population as the live universe). */
export async function loadResearchAssets(db: D1Database): Promise<ResearchAsset[]> {
  const res = await db
    .prepare(
      `SELECT a.mint, a.symbol, a.name, a.issuer_id, a.asset_type, a.underlying_symbol, a.underlying_name, a.isin, a.metadata_json, a.current_transfer_fee_bps
         FROM assets a
        WHERE a.verification_status IN ('verified', 'corroborated')
          AND EXISTS (SELECT 1 FROM pools p LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
                       WHERE p.rwa_mint = a.mint AND p.network = 'solana' AND p.eligible = 1 AND lower(p.dex_id) LIKE 'meteora%'
                         AND (COALESCE(s.liquidity_usd, 0) >= 100 OR COALESCE(s.volume_24h, 0) > 0))
        ORDER BY a.mint`,
    )
    .all<ResearchAsset>();
  return res.results ?? [];
}

export interface CaptureInput {
  now: number;
  bucketAt: number;
  assets: readonly ResearchAsset[];
  /** Live snapshot for timeframe 1h covering these assets' pools. */
  live: LiveResponse;
  /** Pool refs per asset (address → quote kind, DEX family), from the live universe. */
  poolsByMint: Map<string, { address: string; quoteMint: string; family?: string }[]>;
  underlying: UnderlyingService;
}

interface PoolFigures {
  address: string;
  tvl: number | null;
  vol1h: number | null;
  vol24h: number | null;
  fees1h: number | null;
  lp1h: number | null;
  volTvl1h: number | null;
}

function figures(live: LiveResponse, address: string): PoolFigures | null {
  const p = live.pools[address];
  if (!p || p.missing) return null;
  const vol1h = p.volume['1h'];
  const tvl = p.liquidityUsd;
  // LP-attributable 1H fees: the score's own input when the pool is scored; Meteora reports LP fees directly;
  // a Raydium / Orca pool without a score has no attributable figure here (never the gross total).
  const lp = live.lp[address];
  const fees1h = lp ? lp.lpFeesUsd : dexFamily(p.dexId) === 'meteora' ? (p.fees?.['1h']?.usd ?? null) : null;
  return {
    address,
    tvl,
    vol1h,
    vol24h: p.volume['24h'],
    fees1h,
    lp1h: live.lp[address]?.score ?? null,
    volTvl1h: vol1h !== null && tvl !== null && tvl >= 100 ? vol1h / tvl : null,
  };
}

/** Best scoreable pool per venue and quote (each venue's own ranking), for the venue snapshot table. */
function venueRows(live: LiveResponse, mint: string): ResearchVenueRow[] {
  const out: ResearchVenueRow[] = [];
  const byVenue = live.bestLpByVenue?.[mint] ?? {};
  for (const [dex, quotes] of Object.entries(byVenue)) {
    // A ranking served while it refreshes is not a new measurement for this bucket: research records fresh rankings only.
    if (!live.lpReadyByVenue?.[dex] || (live.lpStateByVenue?.[dex] && live.lpStateByVenue[dex]!.status !== 'ranked')) continue;
    for (const quote of ['SOL', 'USDC'] as const) {
      const b = quotes[quote];
      if (!b) continue;
      const f = figures(live, b.address);
      if (f) out.push({ dex, quote, pool: b.address, lp1h: f.lp1h, tvl: f.tvl, vol1h: f.vol1h, fees1h: f.fees1h });
    }
  }
  return out;
}

/** The asset's best eligible pool of a quote: the Meteora LP Score pool when ranked, else the highest 1H volume pool (Meteora pools only, as before). */
function bestPool(live: LiveResponse, mint: string, quote: 'SOL' | 'USDC', pools: { address: string; quoteMint: string; family?: string }[]): PoolFigures | null {
  const fresh = !live.lpStateByVenue?.meteora || live.lpStateByVenue.meteora.status === 'ranked';
  const ranked = live.lpReady && fresh ? live.bestLp[mint]?.[quote] : undefined;
  if (ranked) {
    const f = figures(live, ranked.address);
    if (f) return f;
  }
  const quoteMint = quote === 'USDC' ? USDC_MINT : WSOL_MINT;
  let best: PoolFigures | null = null;
  for (const p of pools) {
    if (p.quoteMint !== quoteMint || (p.family !== undefined && p.family !== 'meteora')) continue;
    const f = figures(live, p.address);
    if (f && (best === null || (f.vol1h ?? -1) > (best.vol1h ?? -1))) best = f;
  }
  return best;
}

type Venue = 'meteora' | 'raydium' | 'orca';
const VENUES: Venue[] = ['meteora', 'raydium', 'orca'];

/** Share of a venue's 24 h volume that the pools carrying a 1H figure must hold before their sum stands for the venue (the volume split's rule). */
export const VENUE_ACTIVITY_COVERAGE = 0.95;

/**
 * Σ live 1H volume and LP-attributable 1H fees over the asset's eligible pools, per venue. Pools without the 1H
 * figure (unmonitored, warming, unknown LP share) are left out; the sum is kept only when the pools that have
 * it hold ≥ 95 % of the venue's 24 h volume among its active pools — the same coverage rule as the DEX volume
 * split — otherwise null, never a silent undercount. Idle pools (no 24 h volume) contribute nothing.
 */
export function venueActivity(live: LiveResponse, pools: { address: string; family?: string }[], coverage = VENUE_ACTIVITY_COVERAGE): { vol: Record<Venue, number | null>; fees: Record<Venue, number | null> } {
  const vol: Record<Venue, number | null> = { meteora: null, raydium: null, orca: null };
  const fees: Record<Venue, number | null> = { meteora: null, raydium: null, orca: null };
  for (const v of VENUES) {
    const mine = pools.filter((p) => (p.family ?? dexFamily(live.pools[p.address]?.dexId ?? '')) === v).map((p) => live.pools[p.address]).filter((p): p is NonNullable<typeof p> => !!p && !p.missing);
    const active = mine.filter((p) => (p.volume['24h'] ?? 0) > 0);
    if (active.length === 0) continue;
    const total24h = active.reduce((s, p) => s + (p.volume['24h'] ?? 0), 0);
    const inputs = active.map((p) => ({ p, i: lpInputFor(p, '1h') }));
    const withVol = inputs.filter(({ i }) => i !== null && i.volumeUsd !== null);
    const withFee = inputs.filter(({ i }) => i !== null && i.lpFees !== null);
    const covered = (xs: typeof inputs) => xs.reduce((s, { p }) => s + (p.volume['24h'] ?? 0), 0) >= coverage * total24h;
    if (withVol.length > 0 && covered(withVol)) vol[v] = withVol.reduce((s, { i }) => s + i!.volumeUsd!, 0);
    if (withFee.length > 0 && covered(withFee)) fees[v] = withFee.reduce((s, { i }) => s + i!.lpFees!.usd, 0);
  }
  return { vol, fees };
}

/** The trading day's regular-market open for the snapshot's instant (null outside a trading day or without a calendar). */
export function sessionOpenFor(underlying: Pick<UnderlyingService, 'session'>, now: number): number | null {
  const s = underlying.session(now);
  if (!s?.day) return null;
  return zonedTime(s.day.date, s.day.open, NEW_YORK);
}

/** One row per mapped (priced or not) asset with a live token price; no row when nothing live is known for the token. */
export function buildResearchRows(input: CaptureInput): { rows: ResearchRow[]; mappings: UnderlyingMapping[] } {
  const rows: ResearchRow[] = [];
  const mappings: UnderlyingMapping[] = [];
  const sessionOpenAt = sessionOpenFor(input.underlying, input.now);
  const minutesFromOpen = sessionOpenAt === null ? null : Math.round((input.bucketAt - sessionOpenAt) / 60_000);
  for (const a of input.assets) {
    const m = mapUnderlying(a);
    mappings.push(m);
    if (!m.priced || !m.providerSymbol) continue;
    const tok = input.live.tokens[a.mint];
    const tokenPrice = tok?.stats?.priceUsd ?? null;
    const view = input.underlying.view(m, tokenPrice !== null && tok ? { price: tokenPrice, at: tok.at, ...(tok.freshUntil !== undefined ? { freshUntil: tok.freshUntil } : {}) } : null, input.now);
    const pools = input.poolsByMint.get(a.mint) ?? [];
    const sol = bestPool(input.live, a.mint, 'SOL', pools);
    const usdc = bestPool(input.live, a.mint, 'USDC', pools);
    const activity = venueActivity(input.live, pools);
    rows.push({
      bucketAt: input.bucketAt,
      mint: a.mint,
      capturedAt: input.now,
      symbol: a.symbol,
      issuerId: a.issuer_id,
      underlyingSymbol: m.providerSymbol,
      refPrice: view.reference?.price ?? null,
      refAt: view.reference?.at ?? null,
      refKind: view.reference?.kind ?? null,
      refFeed: view.reference?.feed ?? null,
      session: view.session ?? 'unknown',
      tokenPrice,
      tokenAt: tokenPrice !== null && tok ? tok.at : null,
      divergencePct: view.divergence?.pct ?? null,
      bestSolPool: sol?.address ?? null,
      bestUsdcPool: usdc?.address ?? null,
      solTvl: sol?.tvl ?? null,
      usdcTvl: usdc?.tvl ?? null,
      solVol1h: sol?.vol1h ?? null,
      usdcVol1h: usdc?.vol1h ?? null,
      solVol24h: sol?.vol24h ?? null,
      usdcVol24h: usdc?.vol24h ?? null,
      solFees1h: sol?.fees1h ?? null,
      usdcFees1h: usdc?.fees1h ?? null,
      solLp1h: sol?.lp1h ?? null,
      usdcLp1h: usdc?.lp1h ?? null,
      solVolTvl1h: sol?.volTvl1h ?? null,
      usdcVolTvl1h: usdc?.volTvl1h ?? null,
      tokenVol1h: tok?.stats?.volume['1h'] ?? null,
      tokenVol24h: tok?.stats?.volume['24h'] ?? null,
      transferFeeBps: a.current_transfer_fee_bps,
      unavailable: view.unavailable,
      bestSolDex: sol ? 'meteora' : null,
      bestUsdcDex: usdc ? 'meteora' : null,
      venues: venueRows(input.live, a.mint),
      sessionOpenAt,
      minutesFromOpen,
      dexVol1h: activity.vol,
      dexFees1h: activity.fees,
    });
  }
  return { rows, mappings };
}
