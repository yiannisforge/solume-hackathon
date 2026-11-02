/**
 * Multi-DEX pool presentation rules shared by the Worker (API) and the browser:
 * which DEX families Solume tracks live, the top pool per venue and quote, and
 * the per-asset DEX volume attribution. Pure functions only.
 *
 * Tracked venues (free, DEX-native sources that work from Workers): Meteora
 * (DLMM / DAMM v2), Raydium (CLMM / CPMM / AMM v4) and Orca (Whirlpool / Splash).
 * Pools on any other DEX are structure only ("unmeasured"), never a figure.
 */
import type { Timeframe } from './domain';
import { dexFamilyName } from './eligibility';
import type { VolumeSplit } from './markets';

export const TRACKED_FAMILIES = ['meteora', 'raydium', 'orca'] as const;

/** A Raydium / Orca pool outside the live observation set: short windows stay —, never extrapolated. */
export const NOT_MONITORED_REASON = "short-window data not currently monitored. This pool is outside Solume's current live observation set. Protocol-level 24H data may still be available.";
export type TrackedFamily = (typeof TRACKED_FAMILIES)[number];
export const isTrackedFamily = (family: string): family is TrackedFamily => (TRACKED_FAMILIES as readonly string[]).includes(family);

/** Pool quote currencies Solume tracks (quote-side of an eligible pool). */
export const QUOTE_KINDS = ['SOL', 'USDC'] as const;
export type QuoteKind = (typeof QUOTE_KINDS)[number];

/**
 * Scanner selection (query string `dex=meteora,raydium` / `quote=sol`): which tracked DEXes and pool quotes the
 * reader is looking at. Both are multi-select; the asset universe is "has an eligible pool on a selected DEX in a
 * selected quote". Absent, empty, unknown values and the legacy `all` / `both` tokens mean everything, so older
 * Solume URLs keep working. Never narrows an LP Score universe: scores stay relative to their own DEX.
 */
export function parseDexParam(value: string | null | undefined, families: readonly TrackedFamily[] = TRACKED_FAMILIES): TrackedFamily[] {
  const tokens = (value ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (tokens.includes('all')) return [...families];
  const picked = families.filter((f) => tokens.includes(f));
  return picked.length > 0 ? picked : [...families];
}

export function parseQuoteParam(value: string | null | undefined): QuoteKind[] {
  const tokens = (value ?? '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  if (tokens.includes('ALL') || tokens.includes('BOTH')) return [...QUOTE_KINDS];
  const picked = QUOTE_KINDS.filter((q) => tokens.includes(q));
  return picked.length > 0 ? picked : [...QUOTE_KINDS];
}

/**
 * Query-string value for a selection: null when everything is selected (the default needs no parameter). `families`:
 * the DEXes switched on (a selection of all of them is "everything").
 */
export function dexParam(dexes: readonly TrackedFamily[], families: readonly TrackedFamily[] = TRACKED_FAMILIES): string | null {
  const sel = families.filter((f) => dexes.includes(f));
  return sel.length === 0 || sel.length === families.length ? null : sel.join(',');
}
export function quoteParam(quotes: readonly QuoteKind[]): string | null {
  const sel = QUOTE_KINDS.filter((q) => quotes.includes(q));
  return sel.length === 0 || sel.length === QUOTE_KINDS.length ? null : sel.map((q) => q.toLowerCase()).join(',');
}

/** Toggle one value in a multi-select that must keep at least one value (the last one stays selected). */
export function toggleSelection<T>(selected: readonly T[], value: T, order: readonly T[]): T[] {
  const has = selected.includes(value);
  if (has && selected.length === 1) return [...selected];
  const next = has ? selected.filter((v) => v !== value) : [...selected, value];
  return order.filter((v) => next.includes(v));
}

/** "Raydium + Orca · USDC": how the universe is narrowed; null when nothing is (every DEX switched on, both quotes). */
export function selectionLabel(dexes: readonly TrackedFamily[], quotes: readonly QuoteKind[], families: readonly TrackedFamily[] = TRACKED_FAMILIES): string | null {
  const parts: string[] = [];
  const sel = families.filter((f) => dexes.includes(f));
  if (sel.length > 0 && sel.length < families.length) parts.push(sel.map(dexFamilyName).join(' + '));
  if (quotes.length > 0 && quotes.length < QUOTE_KINDS.length) parts.push(quotes.join(' + '));
  return parts.length > 0 ? parts.join(' · ') : null;
}

/** "Meteora", "Meteora and Orca", "Meteora, Raydium and Orca" (`or` for a choice): the DEXes named in running text. */
export function familiesText(families: readonly string[], conjunction: 'and' | 'or' = 'and'): string {
  const names = TRACKED_FAMILIES.filter((f) => families.includes(f)).map(dexFamilyName);
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} ${conjunction} ${names[names.length - 1]}`;
}

/** Short venue label for a pool row: "RAYDIUM · CLMM", "ORCA · WHIRLPOOL", "METEORA · DLMM". */
export function venueTag(family: string, poolType: string | null): string {
  const fam = dexFamilyName(family).toUpperCase();
  return poolType ? `${fam} · ${poolType.toUpperCase()}` : fam;
}

export interface VenueCandidate {
  address: string;
  family: string;
  quoteKind: 'USDC' | 'SOL' | null;
  /** Live selected-timeframe volume (null = unavailable). */
  volume: number | null;
  liquidityUsd: number | null;
  /** The pool's venue LP Score for the timeframe (null / absent = not scored). */
  lpScore?: number | null;
}

export interface VenueSelection<P> {
  family: string;
  name: string;
  usdc: P | null;
  sol: P | null;
  /** Remaining pools of this venue, by selected-timeframe volume (desc). */
  others: P[];
  /** Σ live selected-timeframe volume over the venue's pools (null when none is live). */
  volume: number | null;
}

const byVolume = <P extends VenueCandidate>(a: P, b: P) =>
  (b.volume ?? -1) - (a.volume ?? -1) || (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) || a.address.localeCompare(b.address);

const byScore = <P extends VenueCandidate>(a: P, b: P) => (b.lpScore ?? -1) - (a.lpScore ?? -1) || byVolume(a, b);

const FAMILY_ORDER: Record<string, number> = { meteora: 0, raydium: 1, orca: 2 };

/**
 * Per tracked venue: the top USDC and top SOL pool — the pool its LP Score cell names (`cellPool`: the DEX's best of
 * that quote in the served ranking) when it is among the pools, else the highest venue LP Score, else the highest
 * selected-timeframe volume — and the rest as others (by volume). So the best-scoring pool of each venue and quote is
 * always a top row, never hidden under the others. Venues are ordered by their live volume (desc), then Meteora,
 * Raydium, Orca. A pool is never listed twice.
 */
export function selectVenuePools<P extends VenueCandidate>(pools: readonly P[], cellPool?: (family: string, quote: 'USDC' | 'SOL') => string | undefined): VenueSelection<P>[] {
  const byFamily = new Map<string, P[]>();
  for (const p of pools) {
    if (!isTrackedFamily(p.family)) continue;
    byFamily.set(p.family, [...(byFamily.get(p.family) ?? []), p]);
  }
  const out: VenueSelection<P>[] = [];
  for (const [family, list] of byFamily) {
    const sorted = [...list].sort(byVolume);
    const top = (quote: 'USDC' | 'SOL'): P | null => {
      const want = cellPool?.(family, quote);
      const named = want ? sorted.find((p) => p.address === want && p.quoteKind === quote) : undefined;
      return named ?? [...sorted].sort(byScore).find((p) => p.quoteKind === quote) ?? null;
    };
    const usdc = top('USDC');
    const sol = top('SOL');
    const live = sorted.filter((p) => p.volume !== null);
    out.push({ family, name: dexFamilyName(family), usdc, sol, others: sorted.filter((p) => p !== usdc && p !== sol), volume: live.length > 0 ? live.reduce((s, p) => s + (p.volume ?? 0), 0) : null });
  }
  return out.sort((a, b) => (b.volume ?? -1) - (a.volume ?? -1) || (FAMILY_ORDER[a.family] ?? 9) - (FAMILY_ORDER[b.family] ?? 9));
}

// ---- DEX volume attribution ------------------------------------------------------------

export interface AttributionRow {
  family: string;
  name: string;
  volume: number;
  /** Share of the tracked DEX total (0–1). */
  share: number;
}

export interface VolumeAttribution {
  timeframe: Timeframe;
  /** ok = rows are a trustworthy split of tracked pool volume; otherwise why not. */
  status: 'ok' | 'none' | 'unavailable';
  reason: string | null;
  rows: AttributionRow[];
  /** Σ live tracked pool volume for the timeframe. */
  trackedTotal: number | null;
  /** Headline token-level volume (Jupiter), shown separately: different coverage. */
  tokenVolume: number | null;
  /**
   * Volume the token traded beyond the tracked pools, ONLY when the two figures are
   * known to be comparable (same timeframe, compatible rolling windows, no double
   * counting); otherwise null and the UI shows "Tracked DEX volume" instead.
   */
  residual: { volume: number; share: number } | null;
  /** DEXes with eligible pools Solume cannot measure (disclosed, not counted). */
  unmeasured: string[];
}

export interface AttributionInput {
  split: VolumeSplit | null;
  tokenVolume: number | null;
  timeframe: Timeframe;
  /** The headline volume's own timeframe (it must equal `timeframe`). */
  tokenTimeframe: Timeframe;
  /**
   * Every counted pool window is a rolling window ending at the fetch, like the
   * token-level figure (false when any counted window is a fixed bucket, e.g. Meteora 5M).
   */
  poolWindowsRolling: boolean;
  /**
   * The token-level source's measurement is known to cover the tracked pools with the
   * same semantics (venue set, window construction, no double counting). Solume has
   * not established this for Jupiter's token-level figure, so it is false until proven.
   */
  tokenSourceCompatible: boolean;
}

/**
 * Attribution rows from the volume split. The residual ("Other / unattributed") is only
 * computed when it is mathematically justified; in every other case it stays null so no
 * percentage is manufactured.
 */
export function volumeAttribution(input: AttributionInput): VolumeAttribution {
  const { split, timeframe, tokenVolume } = input;
  const base = { timeframe, tokenVolume, residual: null, unmeasured: split?.unmeasured ?? [] };
  if (!split) return { ...base, status: 'unavailable', reason: 'Pool data not requested', rows: [], trackedTotal: null };
  if (split.status === 'unavailable') return { ...base, status: 'unavailable', reason: split.reason, rows: [], trackedTotal: null };
  if (split.status === 'none' || split.total === null || split.total <= 0) return { ...base, status: 'none', reason: split.reason, rows: [], trackedTotal: 0 };
  const rows = split.shares.map((s) => ({ family: s.family, name: s.name, volume: s.volume, share: s.share }));
  const justified =
    input.tokenSourceCompatible && input.poolWindowsRolling && input.tokenTimeframe === timeframe && tokenVolume !== null && Number.isFinite(tokenVolume) && tokenVolume >= split.total;
  const residual = justified ? { volume: tokenVolume! - split.total, share: tokenVolume! > 0 ? (tokenVolume! - split.total) / tokenVolume! : 0 } : null;
  return { ...base, status: 'ok', reason: null, rows, trackedTotal: split.total, residual };
}
