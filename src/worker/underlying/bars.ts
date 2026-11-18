/**
 * Underlying 1-minute bars (Alpaca) and the window high / low built from them.
 *
 * One rolling 24-hour store per provider symbol, in memory. The IEX feed (real time on the Basic plan) covers the
 * live edge; the consolidated SIP tape (allowed once 15 minutes old) replaces IEX bars minute by minute where the
 * account is entitled, so most of any window is consolidated and only the last quarter hour is IEX only. Every bar
 * remembers its feed. A window's high is the highest bar high and its low the lowest bar low over the bars that start
 * inside the window's US trading sessions (pre-market, core, after-hours from the trading calendar; nothing outside
 * them is counted, nothing is interpolated).
 *
 * Coverage is judged from the time the store has actually been fetched for (contiguous [from, to]), never from the
 * number of bars: a minute without a trade has no bar and is still covered.
 */
import type { RangeReason, RangeSession, UnderlyingRangeView } from '../../shared/ranges';
import { sessionRangeLabel } from '../../shared/ranges';
import type { CalendarDay, RawBar } from './alpaca';
import { NEW_YORK, shiftDate, zonedParts, zonedTime } from './session';

export const BAR_MS = 60_000;
/** Bars older than this are dropped (the longest timeframe plus slack). */
export const BAR_RETENTION_MS = 24 * 3_600_000 + 15 * 60_000;
/** A live window whose newest covered minute is further behind than this is stale (the bar refresh is late / failing). */
export const BARS_STALE_AFTER_MS = 3 * 60_000;
/** Slack at the live edge: the in-progress minute and the one before it may not be served yet. */
const LIVE_EDGE_SLACK_MS = 2 * BAR_MS;

export interface MinuteBar {
  /** Bar start, epoch ms (UTC). */
  t: number;
  h: number;
  l: number;
  feed: 'iex' | 'sip';
}

export class MinuteBarStore {
  readonly bars = new Map<number, MinuteBar>();
  /** Contiguous time the store has been fetched for on the real-time feed: [from, to]. */
  covered: { from: number; to: number } | null = null;
  /** Minutes up to this time have been asked for on the consolidated tape (null = never / not entitled). */
  sipTo: number | null = null;

  /**
   * Add bars of one feed. A consolidated (SIP) bar is never replaced by an IEX bar for the same minute. Bars dated
   * before `listedFrom` (a reused ticker's predecessor) are ignored.
   */
  add(bars: readonly RawBar[], feed: 'iex' | 'sip', listedFrom: number | null = null): number {
    let n = 0;
    for (const b of bars) {
      if (!Number.isFinite(b.t) || !(b.h > 0) || !(b.l > 0) || b.l > b.h) continue;
      if (listedFrom !== null && b.t < listedFrom) continue;
      const t = Math.floor(b.t / BAR_MS) * BAR_MS;
      const cur = this.bars.get(t);
      if (cur && cur.feed === 'sip' && feed === 'iex') continue;
      this.bars.set(t, { t, h: b.h, l: b.l, feed });
      n++;
    }
    return n;
  }

  /** Record that [from, to] has been fetched; a range not touching the current one replaces it (never a false gap-free claim). */
  extendCoverage(from: number, to: number): void {
    if (to < from) return;
    const c = this.covered;
    if (!c || from > c.to + BAR_MS || to < c.from - BAR_MS) this.covered = { from, to };
    else this.covered = { from: Math.min(c.from, from), to: Math.max(c.to, to) };
  }

  prune(now: number): void {
    const cutoff = now - BAR_RETENTION_MS;
    for (const t of this.bars.keys()) if (t < cutoff) this.bars.delete(t);
    if (this.covered && this.covered.from < cutoff) this.covered = this.covered.to < cutoff ? null : { from: cutoff, to: this.covered.to };
  }
}

/**
 * The US trading sessions (pre-market, core, after-hours) that intersect [start, end], clipped to it, in time order.
 * Holidays are simply absent from the calendar; early closes carry their own close; overnight is not a bar session.
 */
export function sessionSpans(calendar: readonly CalendarDay[], start: number, end: number): RangeSession[] {
  if (calendar.length === 0 || end <= start) return [];
  const byDate = new Map(calendar.map((d) => [d.date, d]));
  const firstDate = shiftDate(zonedParts(start, NEW_YORK).date, -1);
  const lastDate = zonedParts(end, NEW_YORK).date;
  const out: RangeSession[] = [];
  for (let date = firstDate; date <= lastDate; date = shiftDate(date, 1)) {
    const day = byDate.get(date);
    if (!day) continue;
    const at = (hhmm: string) => zonedTime(date, hhmm, NEW_YORK);
    const sessions: [RangeSession['session'], number, number][] = [
      ['pre_market', at(day.sessionOpen), at(day.open)],
      ['core', at(day.open), at(day.close)],
      ['after_hours', at(day.close), at(day.sessionClose)],
    ];
    for (const [session, from, to] of sessions) {
      const f = Math.max(from, start);
      const t = Math.min(to, end);
      if (t > f) out.push({ date, session, from: f, to: t });
    }
  }
  return out;
}

/** Σ |span ∩ [from, to]| over spans. */
function overlap(spans: readonly RangeSession[], from: number, to: number): number {
  let sum = 0;
  for (const s of spans) sum += Math.max(0, Math.min(s.to, to) - Math.max(s.from, from));
  return sum;
}

/**
 * High / low over the bars starting inside the window's trading sessions, with coverage (how much of that trading
 * time the store has been fetched for) and freshness (how far the fetched edge is behind the window's live edge).
 */
/** A withheld figure for the window (no value, the reason), with the window's sessions still described. */
export function withheldRange(start: number, end: number, spans: readonly RangeSession[], reason: RangeReason, extra: Partial<Pick<UnderlyingRangeView, 'coverage' | 'asOf' | 'stale' | 'observations'>> = {}): UnderlyingRangeView {
  const tradingMs = spans.reduce((s, x) => s + (x.to - x.from), 0);
  return {
    source: 'bars',
    window: { start, end },
    sessions: [...spans],
    sessionLabel: sessionRangeLabel(spans),
    tradingMinutes: Math.round(tradingMs / BAR_MS),
    feeds: [],
    high: null,
    low: null,
    highAt: null,
    lowAt: null,
    status: 'unavailable',
    coverage: extra.coverage ?? 0,
    observations: extra.observations ?? 0,
    asOf: extra.asOf ?? null,
    stale: extra.stale ?? false,
    reason,
  };
}

export function barsRange(store: MinuteBarStore | null, start: number, end: number, spans: readonly RangeSession[]): UnderlyingRangeView {
  const tradingMs = spans.reduce((s, x) => s + (x.to - x.from), 0);
  const withheld = (reason: RangeReason, coverage = 0, asOf: number | null = null, stale = false, observations = 0): UnderlyingRangeView => withheldRange(start, end, spans, reason, { coverage, asOf, stale, observations });
  if (tradingMs <= 0) return withheld('closed');
  if (!store?.covered) return withheld('not_covered');
  const c = store.covered;
  const asOf = Math.min(c.to, end);
  // The live edge: the last session minute in the window that could already be served.
  const liveEdge = Math.min(end, spans[spans.length - 1]!.to) - LIVE_EDGE_SLACK_MS;
  const stale = liveEdge > c.to + BARS_STALE_AFTER_MS;
  const have = overlap(spans, c.from, c.to + LIVE_EDGE_SLACK_MS);
  const coverage = Math.min(1, have / tradingMs);
  let high: MinuteBar | null = null;
  let low: MinuteBar | null = null;
  let observations = 0;
  const feeds = new Set<MinuteBar['feed']>();
  for (const bar of store.bars.values()) {
    if (bar.t < start || bar.t > end) continue;
    if (!spans.some((s) => bar.t >= s.from && bar.t < s.to)) continue;
    if (bar.t < c.from || bar.t > c.to + LIVE_EDGE_SLACK_MS) continue;
    observations++;
    feeds.add(bar.feed);
    if (!high || bar.h > high.h) high = bar;
    if (!low || bar.l < low.l) low = bar;
  }
  if (have <= 0) return withheld('not_covered', 0, asOf, stale);
  if (!high || !low) return withheld('no_bars', coverage, asOf, stale, 0);
  const complete = tradingMs - have <= LIVE_EDGE_SLACK_MS;
  return {
    ...withheld('no_bars'),
    feeds: ['sip', 'iex'].filter((f): f is MinuteBar['feed'] => feeds.has(f as MinuteBar['feed'])),
    high: high.h,
    low: low.l,
    highAt: high.t,
    lowAt: low.t,
    status: complete ? 'complete' : 'partial',
    coverage,
    observations,
    asOf,
    stale,
    reason: complete ? null : 'not_covered',
  };
}
