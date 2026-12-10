/**
 * Market Activity: the panel's wording and display arithmetic. Pure (no React); amounts are formatted by the caller's
 * money formatter, so the USD / SOL display currency applies here as everywhere else.
 *
 * The rules the wording keeps:
 *   - every figure describes CoinGecko-covered pools, never every pool on Solana;
 *   - the share reading (`movement.status`) and the dollar reading (`movement.dlmmVolumeTrend`) are stated separately:
 *     a share that rose is never called volume that rose;
 *   - an undefined share (nothing traded) is a dash or "no trades", never a zero percentage.
 */
import type { MarketActivityResponse } from '../../shared/api-types';
import { MOVEMENT, dexLabel, type DexActivity, type MarketActivity, type ShareMovement } from '../../shared/market-activity';
import { ageLabel, formatPct } from './format';

/** The scope every figure of the panel has. */
export const SCOPE_LABEL = 'CoinGecko-covered pools';
/** The attribution CoinGecko requires wherever its figures are shown (linked to the URL the API response carries). */
export const ATTRIBUTION_TEXT = 'Data by CoinGecko API';
/** DEX rows shown before the rest is folded into one "Other" row. */
export const TOP_DEXES = 6;

/** "23:40 UTC" — or "00:00 UTC tomorrow" when that moment is on a later UTC day than `now`. */
export function utcClock(at: number, now: number): string {
  const hhmm = new Date(at).toISOString().slice(11, 16);
  return `${hhmm} UTC${Math.floor(at / 86_400_000) > Math.floor(now / 86_400_000) ? ' tomorrow' : ''}`;
}

/**
 * Why a panel has no figures yet, as the collector reports it. Each sentence says what is true now and what happens
 * next; none promises figures "shortly" unless the fetch really is under way.
 */
export function pendingText(collection: MarketActivityResponse['collection'], now: number): string {
  const at = collection?.resumesAt ?? null;
  const when = at !== null && at > now ? utcClock(at, now) : null;
  switch (collection?.state) {
    case 'allowance':
      return `Not collected yet. Solume’s CoinGecko request allowance has nothing left for collecting new pools right now, and this token’s pools had not been collected before that. Collection resumes ${when ? `at about ${when}` : 'as the allowance is released'}; nothing needs to be done.`;
    case 'paused':
      return `Not collected yet. CoinGecko is rate-limiting Solume or not answering, so requests are paused${when ? ` until ${when}` : ''}. This token’s pools are fetched once it answers again.`;
    case 'retrying':
      return `Not collected yet. The last request for this token’s pools failed${when ? `; the next attempt is at ${when}` : '; it will be tried again'}.`;
    case 'unavailable':
      return 'No figures for this token right now. The collector has just restarted or does not collect this token; if it does, the figures appear here within a few minutes.';
    default:
      return 'Fetching this token’s pools from CoinGecko now. The figures usually appear here within a minute.';
  }
}
export const WARMING_TEXT = 'Still collecting from CoinGecko: the pools are known, but buy / sell volume is still filling in pool by pool, so those figures are incomplete for now.';
export const NO_POOLS_TEXT = 'CoinGecko lists no pool of this token that traded in the last 24 hours.';
export const STALE_TEXT = 'Stale: these figures are older than the selected timeframe or their refresh schedule allows (CoinGecko could not be reached, or the request allowance is used up). They are the last figures received, not the current window.';
/** One sentence for a view whose window is partly built from late pool figures; null when it is current (or stale: that has its own text). */
export function partialText(f: MarketActivity['freshness'], tf: string, money: (usd: number) => string): string | null {
  if (!f || f.state !== 'partial') return null;
  const minutes = Math.round(f.limitMs / 60_000);
  return `Partly late: ${shareText(f.lateShare)} of this ${tf} volume (${money(f.lateVolume)}, ${f.latePools === 1 ? '1 pool' : `${f.latePools} pools`}) comes from pool figures fetched more than ${minutes} minutes ago. The DEXes concerned are marked “late”; everything else is current.`;
}
/** The footer's freshness line: what state the selected window is in, and how old the oldest figure is. */
export function freshnessText(f: MarketActivity['freshness'], oldest: number, now: number, tf: string, stale: boolean): string {
  const age = `oldest figure fetched ${ageLabel(oldest, now)}`;
  if (stale || f?.state === 'stale') return `Stale · ${age}`;
  if (f?.state === 'partial') return `${tf} partly late · ${age}`;
  return f ? `${tf} current · ${age}` : `Oldest figure fetched ${ageLabel(oldest, now)}`;
}
export const LATE_TAG_TEXT = 'Part of this figure comes from pool figures fetched longer ago than the selected timeframe: they describe an earlier window.';

export const LIMITED_TEXT = 'Refreshing less often than usual right now: Solume’s CoinGecko request allowance for this part of the day is used, so pool figures are arriving later than their normal schedule. Each figure below shows its own age.';
export const LIQUIDITY_TEXT = 'Liquidity is the liquidity of pools that traded in the last 24 hours. Pools that did not trade are left out on purpose: their reserves are valued from old prices.';

type Formatter = (usd: number) => string;

/** A share as a percentage: "40.8%", "<0.1%" for a genuine non-zero, "0%" for a defined zero, "—" when undefined. */
export function shareText(share: number | null | undefined, digits = 1): string {
  if (share === null || share === undefined || !Number.isFinite(share)) return '—';
  const p = share * 100;
  if (p === 0) return '0%';
  const least = 10 ** -digits;
  if (p > 0 && p < least) return `<${least.toFixed(digits)}%`;
  return `${p.toFixed(digits)}%`;
}

/** A change in percentage points: "+17.99 pp", "-10.29 pp", "0.00 pp" (never "-0.00"), "—" when undefined. */
export function ppText(pp: number | null | undefined): string {
  if (pp === null || pp === undefined || !Number.isFinite(pp)) return '—';
  return formatPct(pp).replace('%', ' pp');
}

/** A ratio against an average: "0.82×", "12.4×"; "—" when the average is zero. */
export function ratioText(ratio: number | null | undefined): string {
  if (ratio === null || ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${ratio >= 100 ? ratio.toFixed(0) : ratio >= 10 ? ratio.toFixed(1) : ratio.toFixed(2)}×`;
}

/**
 * The covered venues other than DLMM over the same two periods: what they traded in the last hour, their hourly
 * average over the 23 hours before it, and the ratio (null when they did not trade in those 23 hours).
 */
export function otherVenues(m: ShareMovement): { lastUsd: number; hourlyUsd: number; ratio: number | null } {
  const lastUsd = Math.max(0, m.lastHour.totalUsd - m.lastHour.dlmmUsd);
  const hourlyUsd = Math.max(0, m.prior23h.totalHourlyUsd - m.prior23h.dlmmHourlyUsd);
  return { lastUsd, hourlyUsd, ratio: hourlyUsd > 0 ? lastUsd / hourlyUsd : null };
}

/** The dollar reading beside its ratio: "below its average". */
export function trendText(trend: ShareMovement['dlmmVolumeTrend']): string | null {
  return trend === 'above' ? 'above its average' : trend === 'below' ? 'below its average' : trend === 'in_line' ? 'in line with its average' : null;
}

export interface MovementReading {
  /** A two- or three-word label for the chip. */
  tag: string;
  /** shift = the share moved; steady = it did not; unread = nothing can be read (no trades, too little volume, no DLMM). */
  tone: 'shift' | 'steady' | 'unread';
  /** The one-line reading: the share first, the dollar volume stated separately. */
  text: string;
}

const AVERAGE = 'its 23-hour hourly average';
const TREND_PHRASE = { above: 'above', below: 'below', in_line: 'in line with' } as const;

/**
 * The reading of the combined DLMM share (last hour against the 23 hours before it). The share and the dollar volume
 * are two statements: where they point in different directions the sentence says so, and says why (the other venues
 * moved further).
 */
export function movementReading(m: ShareMovement, money: Formatter): MovementReading {
  if (m.status === 'no_trades') {
    return { tag: 'No trades', tone: 'unread', text: 'Nothing traded in the covered pools in the last hour, so there is no last-hour share to compare.' };
  }
  if (m.status === 'thin') {
    const least = money(MOVEMENT.minHourlyUsd);
    return {
      tag: 'Thin volume',
      tone: 'unread',
      text: `Too little covered volume to read a shift: a share is read only from at least ${least} of covered volume in the last hour and ${least} an hour over the 23 hours before it.`,
    };
  }
  if (m.lastHour.dlmmUsd <= 0 && m.prior23h.dlmmUsd <= 0) {
    return { tag: 'No DLMM volume', tone: 'unread', text: 'No DLMM pool among the covered pools traded in the last 24 hours, so there is no DLMM share to follow.' };
  }
  const trend = m.dlmmVolumeTrend;
  if (m.status === 'stable') {
    const dollars = trend === null ? '' : ` Its dollar volume is ${TREND_PHRASE[trend]} ${AVERAGE}.`;
    return { tag: 'Steady', tone: 'steady', text: `DLMM’s share is steady: the last hour is within ${MOVEMENT.shiftPp} percentage points of the 23 hours before it.${dollars}` };
  }
  const up = m.status === 'towards';
  const tag = up ? 'Towards DLMM' : 'Away from DLMM';
  const head = `DLMM’s share ${up ? 'rose' : 'fell'} in the last hour`;
  if (trend === null) {
    return { tag, tone: 'shift', text: `${head}. DLMM pools had no volume in the 23 hours before it, so its dollar volume has no hourly average to compare with.` };
  }
  // The dollar trend that points the other way from the share: the share moved because the other venues moved further.
  if (trend === (up ? 'below' : 'above')) {
    return { tag, tone: 'shift', text: `${head} although its dollar volume is ${trend} ${AVERAGE}: other venues ${up ? 'slowed' : 'grew'} more.` };
  }
  if (trend === 'in_line') {
    const others = otherVenues(m);
    const moved = up ? others.ratio !== null && others.ratio < 1 : others.ratio === null ? others.lastUsd > 0 : others.ratio > 1;
    return { tag, tone: 'shift', text: `${head} while its dollar volume is in line with ${AVERAGE}${moved ? `: other venues ${up ? 'slowed' : 'grew'}` : ''}.` };
  }
  return { tag, tone: 'shift', text: `${head}, and its dollar volume is ${trend} ${AVERAGE}.` };
}

/** One row of the By DEX table: a DEX, or the DEXes beyond the limit folded into one. */
export interface DexRow {
  key: string;
  label: string;
  meteora: boolean;
  /** DEXes folded into this row (0 = a single DEX). */
  folded: number;
  pools: number;
  volume: number;
  share: number | null;
  liquidityUsd: number;
  liquidityShare: number | null;
  buys: number;
  sells: number;
  buyUsd: number;
  sellUsd: number;
  lateVolume?: number;
}

/**
 * The first `top` DEXes (the response orders them by selected-timeframe volume) and the rest folded into one
 * "Other (n DEXes)" row whose figures are the sums, so the shares shown still add up to the whole. A single DEX beyond
 * the limit is shown as itself: folding it would hide a name without saving a row.
 */
export function foldDexes(dexes: readonly DexActivity[], top = TOP_DEXES): DexRow[] {
  const row = (d: DexActivity): DexRow => ({ key: d.dexId, label: d.label || dexLabel(d.dexId), meteora: d.meteora, folded: 0, pools: d.pools, volume: d.volume, share: d.share, liquidityUsd: d.liquidityUsd, liquidityShare: d.liquidityShare, buys: d.buys, sells: d.sells, buyUsd: d.buyUsd, sellUsd: d.sellUsd, ...(d.lateVolume ? { lateVolume: d.lateVolume } : {}) });
  if (dexes.length <= top + 1) return dexes.map(row);
  const rest = dexes.slice(top);
  const sum = (f: (d: DexActivity) => number) => rest.reduce((s, d) => s + f(d), 0);
  // A share is undefined for every DEX at once (nothing traded): the folded share is then undefined too.
  const shareSum = (f: (d: DexActivity) => number | null) => (rest.every((d) => f(d) === null) ? null : rest.reduce((s, d) => s + (f(d) ?? 0), 0));
  return [
    ...dexes.slice(0, top).map(row),
    {
      key: 'other',
      label: `Other (${rest.length} DEXes)`,
      meteora: false,
      folded: rest.length,
      pools: sum((d) => d.pools),
      volume: sum((d) => d.volume),
      share: shareSum((d) => d.share),
      liquidityUsd: sum((d) => d.liquidityUsd),
      liquidityShare: shareSum((d) => d.liquidityShare),
      buys: sum((d) => d.buys),
      sells: sum((d) => d.sells),
      buyUsd: sum((d) => d.buyUsd),
      sellUsd: sum((d) => d.sellUsd),
      ...(sum((d) => d.lateVolume ?? 0) > 0 ? { lateVolume: sum((d) => d.lateVolume ?? 0) } : {}),
    },
  ];
}

/**
 * When the pool set was last searched. The coverage percentage is a 24-hour measure, so it cannot show a pool that
 * began trading after the search: such a pool is missing from the short windows until the next search (measured on a
 * token with several new pools an hour: about half of one 5-minute window). Said beside the coverage, with the time.
 */
export function searchedText(discoveredAt: number | null, now: number): string | null {
  if (discoveredAt === null || discoveredAt <= 0) return null;
  return `Pools last searched ${ageLabel(discoveredAt, now)} · a pool that began trading since is not counted yet`;
}

export const poolsText = (n: number): string => `${n.toLocaleString('en-US')} ${n === 1 ? 'pool' : 'pools'}`;

/**
 * How complete the pool set is: "61 pools tracked · covers 99% of CoinGecko's 24h volume for this token". The
 * percentage is rounded down below 100 (never overstated); the two figures are fetched at different moments, so it can
 * read slightly above 100, which is said.
 */
export function coverageText(c: NonNullable<MarketActivityResponse['coverage']>): string {
  const tracked = `${poolsText(c.trackedPools)} tracked`;
  const more = c.truncated ? ' · more pools exist than were read (the smallest by 24h volume are left out)' : '';
  if (c.share === null || !Number.isFinite(c.share)) return `${tracked} · CoinGecko reports no 24h volume for this token to compare them with${more}`;
  const pct = c.share >= 1 ? Math.round(c.share * 100) : Math.floor(c.share * 100);
  return `${tracked} · covers ${pct}% of CoinGecko’s 24h volume for this token${pct > 100 ? ' (the two figures are fetched at different moments)' : ''}${more}`;
}
