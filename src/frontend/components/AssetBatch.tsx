import { useEffect, useState } from 'react';
import type { AssetListResponse } from '../../shared/api-types';
import type { Timeframe } from '../../shared/domain';
import type { QuoteKind, TrackedFamily } from '../../shared/venues';
import { useApi } from '../hooks/useApi';
import type { QueryParams } from '../lib/api';
import { POOL_STALE_MAX_MS } from '../../shared/domain';
import { clockNow } from '../lib/clock';
import { reportLive } from '../lib/live';
import { noteSolReference } from '../lib/money';
import { BATCH, dedupe, type BatchSummary } from '../lib/paging';
import { TIMEFRAME_SHORT } from './TimeframeSelect';
import { AssetCard } from './AssetCard';
import { SkeletonCards } from './common';

/** Poll often enough that values shown are always well inside the 60 s window. */
const POLL_MS = 10_000;
/** A batch this close to the viewport (above or below) keeps its values live. */
const NEAR_MARGIN = '700px 0px';

/** Is the element within the margin of the viewport? True where IntersectionObserver is unavailable. */
function useNearViewport(el: Element | null): boolean {
  const [near, setNear] = useState(true);
  useEffect(() => {
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(([entry]) => setNear(entry?.isIntersecting ?? true), { rootMargin: NEAR_MARGIN });
    obs.observe(el);
    return () => obs.disconnect();
  }, [el]);
  return near;
}

interface Props {
  /** The filter / sort state these batches belong to (a change unmounts them all). */
  filterKey: string;
  offset: number;
  /** Query without limit / offset. */
  params: QueryParams;
  timeframe: Timeframe;
  openMint: string | null;
  onToggleOthers: (mint: string, open: boolean) => void;
  /** Mints already rendered by earlier batches. */
  exclude: ReadonlySet<string>;
  onSummary: (key: string, offset: number, summary: BatchSummary | null) => void;
  /** The scanner selection the server filtered the universe by; the cards show the same venues and quotes. */
  dexes: readonly TrackedFamily[];
  quotes: readonly QuoteKind[];
  /** "Include assets without matching pools" is on: a card may legitimately have no pool to show. */
  includeAll: boolean;
  /** Minimum selected-timeframe LP fees a pool row must show to count as a match (0 = any). */
  minFees: number;
}

/**
 * One server page of 20 assets. It fetches once when it appears and then polls (≤ 60 s rule)
 * only while it is near the viewport or holds the opened asset, so appending more batches never
 * turns every card above into a high-priority live target: the live service keeps focusing on
 * what is on screen. Scrolled back into view, a batch refetches at once if its values are ageing.
 */
export function AssetBatch({ filterKey, offset, params, timeframe, openMint, onToggleOthers, exclude, onSummary, dexes, quotes, includeAll, minFees }: Props) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const near = useNearViewport(el);
  const [holdsOpen, setHoldsOpen] = useState(false);
  const active = near || holdsOpen;
  // useApi keeps the last good response through refreshes and failures (stale-while-revalidate).
  const res = useApi<AssetListResponse>('/api/assets', { ...params, limit: BATCH, offset }, active ? POLL_MS : undefined);
  const shown = res.data;
  const shownTf: Timeframe = shown?.timeframe ?? timeframe;
  const { reload, refreshing, error, failing, failedSince, retryAt } = res;
  const items = shown ? dedupe(shown.items, exclude) : [];
  // The SOL/USD reference this answer was built with joins the page's one shared reference (kept if newer).
  useEffect(() => noteSolReference(shown?.solReference), [shown]);
  // Whether this batch holds the opened asset is only known from its own response: adjust the state during render
  // (the documented pattern for state derived from props and data), so the next render polls accordingly.
  const holds = openMint !== null && (shown?.items.some((a) => a.mint === openMint) ?? false);
  if (holds !== holdsOpen) setHoldsOpen(holds);


  useEffect(() => {
    if (active && shown && clockNow() - shown.generatedAt > 8_000) reload();
    // Only when `active` flips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // Report what this batch received to the page (count, mints, status) — for the sentinel, the dedupe and the totals.
  useEffect(() => {
    onSummary(filterKey, offset, {
      offset,
      total: shown?.total ?? 0,
      mints: shown?.items.map((a) => a.mint) ?? [],
      status: shown ? 'ok' : error ? 'error' : 'loading',
      error,
      failing,
      refreshing,
      stats: shown ? { totalVolume: shown.totalVolume, ...(shown.volumeCount !== undefined ? { volumeCount: shown.volumeCount } : {}), liveCount: shown.liveCount, lpReady: shown.lpReady, timeframe: shown.timeframe } : null,
      reload,
    });
  }, [filterKey, offset, shown, error, failing, refreshing, reload, onSummary]);
  useEffect(() => () => onSummary(filterKey, offset, null), [filterKey, offset, onSummary]);

  // The header indicator: only batches near the viewport (or holding the open asset) contribute, and only with what
  // their cards SHOW — the cards this batch renders (not duplicates of earlier batches) and, on them, the pools of the
  // selected DEXes and quotes (a deselected DEX's pool never ages or stalls the indicator). A failing refresh says so.
  useEffect(() => {
    const key = `markets:${offset}`;
    if (!active) return reportLive(key, null);
    const failingPart = error !== null ? { since: failedSince ?? clockNow(), retryAt } : null;
    if (!shown) return reportLive(key, { oldestAt: null, refreshing: error === null, failing: failingPart });
    let oldest: number | null = null;
    let waiting = false;
    let stale = false;
    let pools = 0;
    let window: { label: string; start: number; end: number } | null = null;
    const take = (at: number | null) => {
      if (at !== null) oldest = oldest === null ? at : Math.min(oldest, at);
    };
    const families = new Set<string>(dexes);
    const shownQuotes = new Set<string>(quotes);
    for (const a of items) {
      // Token figures follow the token-market schedule (their own freshness); the age shown is the pools'.
      if (a.headlineStatus === 'refreshing') waiting = true;
      if (a.headlineStatus === 'stale') stale = true;
      const candidates = [...(families.has('meteora') ? [a.meteora?.usdc, a.meteora?.sol] : []), ...(a.venues ?? []).filter((v) => families.has(v.family)).flatMap((v) => [v.usdc, v.sol])];
      for (const p of candidates) {
        if (!p || (p.quoteKind !== null && !shownQuotes.has(p.quoteKind))) continue;
        // A pool withdrawn after 15 minutes without a refresh shows no values: it has no age on screen.
        if (p.liveAt !== null && clockNow() - p.liveAt > POOL_STALE_MAX_MS) continue;
        pools++;
        if (p.liveAt === null) waiting = true;
        if (p.stale) stale = true;
        take(p.liveAt);
        const w = p.windows?.[shown.timeframe];
        if (!window && w && !w.partial && p.liveAt !== null) window = { label: `${TIMEFRAME_SHORT[shown.timeframe]} pools`, start: w.start, end: w.end };
      }
    }
    reportLive(key, { oldestAt: oldest, refreshing: waiting, stale, window, failing: failing ? failingPart : null, empty: pools === 0 && !waiting });
    // `items` is derived from `shown` and `exclude`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, shown, offset, exclude, dexes, quotes, error, failing, failedSince, retryAt]);
  useEffect(() => () => reportLive(`markets:${offset}`, null), [offset]);

  return (
    <div className="card-batch" ref={setEl} data-offset={offset}>
      {!shown && !error ? <SkeletonCards count={offset === 0 ? 6 : 3} /> : null}
      {items.map((a) => (
        <AssetCard key={a.mint} a={a} timeframe={shownTf} lpReady={shown?.lpReady ?? true} othersOpen={openMint === a.mint} onToggleOthers={onToggleOthers} dexes={dexes} quotes={quotes} includeAll={includeAll} minFees={minFees} />
      ))}
    </div>
  );
}
