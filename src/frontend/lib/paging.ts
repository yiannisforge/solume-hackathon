/**
 * Progressive loading of the Markets list: the first 20 assets, then 20 more each time the
 * reader approaches the end, every batch its own server-side page (limit / offset) of the same
 * filtered, sorted query. Pure helpers, so the behaviour is testable without a browser.
 */
import type { Timeframe } from '../../shared/domain';

export const BATCH = 20;

export interface BatchSummary {
  /** Server offset of this batch. */
  offset: number;
  /** Full filtered total reported by the server (the same for every batch of one query). */
  total: number;
  /** Mints the batch received, in server order. */
  mints: string[];
  status: 'loading' | 'ok' | 'error';
  error: string | null;
  /** A refresh of an already shown batch is in flight. */
  refreshing: boolean;
  /** Toolbar figures (taken from the first batch). */
  stats: { totalVolume: number | null; volumeCount?: number; liveCount: number; lpReady: boolean; timeframe: Timeframe } | null;
  reload: () => void;
}

export type Summaries = Record<number, BatchSummary | undefined>;

/** Mints already shown by earlier batches: a later batch must not render them again (the universe can shift between requests). */
export function excludedBefore(summaries: Summaries, offset: number): Set<string> {
  const out = new Set<string>();
  for (const s of Object.values(summaries)) {
    if (!s || s.offset >= offset) continue;
    for (const m of s.mints) out.add(m);
  }
  return out;
}

/** Items of one batch that earlier batches have not shown. */
export function dedupe<T extends { mint: string }>(items: readonly T[], exclude: ReadonlySet<string>): T[] {
  const seen = new Set<string>();
  return items.filter((a) => {
    if (exclude.has(a.mint) || seen.has(a.mint)) return false;
    seen.add(a.mint);
    return true;
  });
}

/** The last batch of the loaded sequence (highest offset). */
export function lastBatch(summaries: Summaries, count: number): BatchSummary | undefined {
  return summaries[(count - 1) * BATCH];
}

/** Is there a further batch after the last one loaded? (Only once the last batch has answered with items.) */
export function hasMore(last: BatchSummary | undefined): boolean {
  if (!last || last.status !== 'ok') return false;
  return last.mints.length > 0 && last.offset + last.mints.length < last.total;
}

/** How many assets the loaded batches show (after de-duplication). */
export function loadedCount(summaries: Summaries): number {
  const seen = new Set<string>();
  for (const s of Object.values(summaries)) {
    if (!s || s.status !== 'ok') continue;
    for (const m of s.mints) seen.add(m);
  }
  return seen.size;
}
