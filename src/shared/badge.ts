/**
 * Wire format of the badge API (GET /api/badge/v1/*): the compact, read-only view of Solume's Markets that the Solana
 * Breakpoint badge app (badge/app) reads. Shared by the Worker (which writes it) and the tests (which check the Lua app
 * against it). Pure data and functions only.
 *
 * Why it is its own format: a badge receives at most about 3.5 KB of an answer, and its Lua has 32-bit integers and
 * 32-bit floats. So a response is positional arrays instead of objects, stays under BADGE_MAX_BYTES, carries figures
 * with at most seven significant digits, and never a millisecond timestamp: the one clock value is unix SECONDS, and
 * every other time is an age in seconds relative to it. Nothing is computed for the badge that Solume does not already
 * serve: the rows are projections of the same AssetListItem / PoolView the web app renders.
 *
 * Changing the meaning or position of a field needs a new version (v2 beside v1): published badge apps keep calling v1.
 */
import type { Timeframe } from './domain';

export const BADGE_API_VERSION = 1;
/** The app's id in the badge App Store (the `X-Badge-App` header of its requests). */
export const BADGE_APP_ID = 'solume';
/** Largest response body. The badge server cuts an answer at about 3.5 KB; this leaves a margin. */
export const BADGE_MAX_BYTES = 3_000;
/** How often the app refreshes what it shows (sent in every response, so the cadence can change without an app update). */
export const BADGE_REFRESH_SECONDS = 30;

/**
 * Sort codes → Solume's existing sort keys. The badge shows Meteora pools (DLMM, DLMM Pro, DAMM v2), so the pool sorts
 * are Meteora's own venue sorts: one quote, never compared across DEXes.
 */
export const BADGE_SORTS = {
  vol: 'volume',
  lps: 'lp:sol:meteora',
  lpu: 'lp:usdc:meteora',
  pvs: 'pool_volume:sol:meteora',
  pvu: 'pool_volume:usdc:meteora',
  vts: 'vol_tvl:sol:meteora',
  vtu: 'vol_tvl:usdc:meteora',
} as const;
export type BadgeSort = keyof typeof BADGE_SORTS;
export const BADGE_SORT_CODES = Object.keys(BADGE_SORTS) as [BadgeSort, ...BadgeSort[]];

/** Rows per page: one badge screen by default. */
export const BADGE_PAGE = { markets: { default: 8, max: 12 }, pools: { default: 5, max: 10 } } as const;

/** Pool kinds by Solume DEX id (the three Meteora programs the badge shows). */
export const BADGE_POOL_KINDS: Readonly<Record<string, BadgePoolKind>> = { meteora: 0, 'meteora-dlmm-pro': 1, 'meteora-damm-v2': 2 };
/** 0 = DLMM, 1 = DLMM Pro, 2 = DAMM v2. */
export type BadgePoolKind = 0 | 1 | 2;

/** Token headline: 0 live, 1 stale (last valid snapshot, refresh late), 2 refreshing (not fetched yet), 3 none (no data for this token). */
export const BADGE_HEADLINE = { live: 0, stale: 1, refreshing: 2, none: 3 } as const;
export type BadgeHeadline = (typeof BADGE_HEADLINE)[keyof typeof BADGE_HEADLINE];

/** LP ranking: 0 ranked, 1 refreshing (previous ranking served), 2 warming (never ranked), 3 expired. */
export const BADGE_LP_STATE = { ranked: 0, refreshing: 1, warming: 2, expired: 3 } as const;
export type BadgeLpState = (typeof BADGE_LP_STATE)[keyof typeof BADGE_LP_STATE];

/** Bits of a market row's / asset head's `flags`. */
export const BADGE_ASSET_FLAG = {
  /** Token volume withheld: the provider's figure describes an interval that has ended. */
  volumeStale: 1,
  /** Token volume withheld: the provider's nested windows contradicted each other. */
  volumeInconsistent: 2,
  /** Price change withheld (as volumeStale). */
  changeStale: 4,
  /** The SOL / USDC LP Score's fee input is an estimate (shown with "~"). */
  lpSolEstimated: 8,
  lpUsdcEstimated: 16,
} as const;

/** Bits of a pool row's `flags`. */
export const BADGE_POOL_FLAG = {
  /** LP fees are an estimate (fixed fee × volume × LP share), shown with "~". */
  feesEstimated: 1,
  /** The LP Score's fee input is that estimate. */
  lpEstimated: 2,
  /** The fee rate is a base rate with a variable part on top ("+ dynamic"); a DLMM's is always dynamic and not flagged. */
  variableFee: 4,
  /** First pool for this asset on Meteora, within 24 h. */
  isNew: 8,
  /** Scored, but with little liquidity (below THIN_LIQUIDITY_USD). */
  thin: 16,
} as const;

/** Why a pool has no LP Score (0 = it has one). */
export const BADGE_NO_SCORE = { scored: 0, notRefreshed: 1, expired: 2, warming: 3, dust: 4, noVolume: 5, noFees: 6, smallUniverse: 7, other: 8 } as const;
export type BadgeNoScore = (typeof BADGE_NO_SCORE)[keyof typeof BADGE_NO_SCORE];

/** [SOL price in USD, age in seconds, seconds it stays current (negative = already stale)]. */
export type BadgeSolReference = [priceUsd: number, ageS: number, freshForS: number];

/** [1 = a ranking is served, its state, its age in seconds (null = never ranked), pools in the percentile population]. */
export type BadgeLpRanking = [ready: 0 | 1, state: BadgeLpState, ageS: number | null, universe: number];

/** What every response starts with. */
export interface BadgeEnvelope {
  v: typeof BADGE_API_VERSION;
  /** When the response was built: unix SECONDS (every age below is relative to it). */
  t: number;
  tf: Timeframe;
  /** Seconds between the app's automatic refreshes. */
  r: number;
  /** SOL/USD reference for the SOL display currency; null = not fetched yet. */
  sol: BadgeSolReference | null;
  lp: BadgeLpRanking;
  /** 1 = the token-market source reports token volume for this timeframe; 0 = it has no such window (never estimated). */
  tv: 0 | 1;
  /** Token price change at this timeframe: 0 none, 1 the provider's own window, 2 computed from Solume's price samples (null = not enough history yet). */
  tc: 0 | 1 | 2;
}

/**
 * One asset of the Markets list. `metric` is the sort's own pool figure: the top Meteora pool volume of the quote (pvs /
 * pvu), its highest Vol/TVL (vts / vtu), else null. `poolAgeS`: the oldest snapshot among the pools the LP scores and
 * the metric come from (null = none served).
 */
export type BadgeMarketRow = [
  symbol: string,
  mint: string,
  priceUsd: number | null,
  changePct: number | null,
  volumeUsd: number | null,
  lpSol: number | null,
  lpUsdc: number | null,
  metric: number | null,
  headline: BadgeHeadline,
  ageS: number | null,
  freshForS: number | null,
  poolAgeS: number | null,
  flags: number,
];

/** The asset of a detail response: the list row's headline fields, with its name and type. */
export type BadgeAssetHead = [
  symbol: string,
  name: string,
  priceUsd: number | null,
  changePct: number | null,
  volumeUsd: number | null,
  lpSol: number | null,
  lpUsdc: number | null,
  headline: BadgeHeadline,
  ageS: number | null,
  freshForS: number | null,
  flags: number,
  typeLabel: string,
];

/**
 * One Meteora pool. `step`: a DLMM's bin step or a DLMM Pro's tick spacing (null for DAMM v2). `ageS`: seconds since
 * its snapshot was fetched (live to 60 s, stale to 15 min); null = no snapshot is served and every figure is null.
 */
export type BadgePoolRow = [
  address: string,
  kind: BadgePoolKind,
  /** 0 = SOL, 1 = USDC. */
  quote: 0 | 1,
  step: number | null,
  feePct: number | null,
  volumeUsd: number | null,
  lpFeesUsd: number | null,
  liquidityUsd: number | null,
  lpScore: number | null,
  ageS: number | null,
  flags: number,
  noScore: BadgeNoScore,
];

/** GET /api/badge/v1/markets?tf=&s=&o=&n= */
export interface BadgeMarketsResponse extends BadgeEnvelope {
  s: BadgeSort;
  /** Offset of the first row, and how many matching assets there are; the next page starts at o + rows.length. */
  o: number;
  total: number;
  rows: BadgeMarketRow[];
}

/** GET /api/badge/v1/assets/:mint?tf=&o=&n=&pool= */
export interface BadgeAssetResponse extends BadgeEnvelope {
  a: BadgeAssetHead;
  /** Offset into the asset's Meteora pools (by selected-timeframe volume), and how many there are. */
  o: number;
  total: number;
  pools: BadgePoolRow[];
}

/** A figure at `digits` significant digits (a badge's float holds about seven); null for a missing or non-finite one. */
export function badgeNumber(v: number | null | undefined, digits = 6): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  return Number(v.toPrecision(digits));
}

/**
 * Text the badge can draw: its fonts hold printable ASCII, so anything else becomes "?", runs of spaces collapse and
 * the result is cut at `max` characters.
 */
export function badgeText(s: string | null | undefined, max: number): string {
  return (s ?? '')
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

/** Seconds from `at` (ms) to `t` (ms), never negative; null without a time. */
export function badgeAge(at: number | null | undefined, t: number): number | null {
  if (at === null || at === undefined || !Number.isFinite(at)) return null;
  return Math.max(0, Math.round((t - at) / 1000));
}

const utf8 = new TextEncoder();
/**
 * Bytes of a response body as a badge receives it. The badge server hands the body on inside its own JSON answer, as
 * a string, so every quote and backslash in it costs a byte more than on the way out of Solume; this is that larger
 * count (the body as sent is never bigger). The firmware keeps 4,095 bytes of the badge server's answer in all.
 */
export function badgeBytes(body: unknown): number {
  return utf8.encode(JSON.stringify(JSON.stringify(body))).length - 2;
}
