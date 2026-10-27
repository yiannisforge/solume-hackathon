/**
 * Reference-price hierarchy and data-quality gates (pure functions).
 *
 *   core session
 *     1. IEX quote midpoint (bid + ask) / 2 — both sides present, fresh, bid ≤ ask, sane spread
 *     2. latest IEX trade (fresh)                      ─┐ labelled "IEX reference"
 *     3. latest IEX minute bar close (fresh)           ─┘ (one exchange, not the SIP)
 *     4. consolidated SIP quote midpoint, 15 minutes delayed (where the account has it), labelled as delayed
 *     otherwise — (never an old value shown as live)
 *   pre-market / after-hours
 *     the same four tiers (IEX rarely quotes outside core hours; the delayed SIP quote usually carries the
 *     session), then the last close labelled LAST CLOSE — a labelled close, never an old value shown as live
 *   overnight session
 *     1. overnight indicative quote midpoint (where the account has the feed)
 *     2. the last close, labelled LAST CLOSE with its session
 *   closed / weekend
 *     the most recent valid close (SIP daily bar when entitled, else the IEX daily bar),
 *     labelled LAST CLOSE · <session> — intentionally old, never discarded for its age.
 */
import type { ReferenceFeed, UnderlyingReferenceView, UnderlyingUnavailable, UsSession } from '../../shared/underlying';
import { REFERENCE_SOURCE_LABEL } from '../../shared/underlying';
import type { RawQuote, RawSnapshot } from './alpaca';

/** Freshness and sanity limits per session (ms / percent). Tuned from the Basic-plan probe; see the report. */
export const QUALITY = {
  core: { quoteMaxAgeMs: 5 * 60_000, tradeMaxAgeMs: 15 * 60_000, barMaxAgeMs: 15 * 60_000, maxSpreadPct: 2 },
  extended: { quoteMaxAgeMs: 20 * 60_000, tradeMaxAgeMs: 30 * 60_000, barMaxAgeMs: 30 * 60_000, maxSpreadPct: 5 },
  /** The delayed SIP quote is ≥ 15 min old by construction: allow 15 min of delay plus 30 min of quiet. */
  delayedSip: { quoteMaxAgeMs: 45 * 60_000, maxSpreadPct: 5 },
  overnight: { quoteMaxAgeMs: 20 * 60_000, maxSpreadPct: 5 },
  /** A timestamp this far in the future is invalid (clock skew allowance). */
  futureSkewMs: 2 * 60_000,
  /** An active-session reference this far from the previous close is treated as a corporate-action / data problem. */
  maxDayMovePct: 35,
} as const;

export interface LastClose {
  price: number;
  /** Trading date (YYYY-MM-DD, New York). */
  date: string;
  /** The session close instant (epoch ms). */
  closeAt: number;
  feed: Extract<ReferenceFeed, 'sip_daily' | 'iex_daily'>;
}

export interface ReferenceInput {
  now: number;
  session: UsSession;
  /** The current trading date (for live sessions) or the last trading date (closed). */
  tradingDate: string | null;
  snapshot: RawSnapshot | null;
  /** Consolidated SIP quote delayed 15 minutes, when the account has that feed. */
  delayedQuote?: RawQuote | null;
  /** Indicative overnight quote, when the account has the overnight feed. */
  overnightQuote: RawQuote | null;
  lastClose: LastClose | null;
  /** A split is in effect around now (corporate-action protection). */
  corporateAction: boolean;
}

export interface ReferenceResult {
  reference: UnderlyingReferenceView | null;
  unavailable: UnderlyingUnavailable | null;
  /** Divergence may be computed against this reference (false: reference shown, divergence withheld). */
  comparable: boolean;
  /** Which candidates were considered and why they were skipped (diagnostics). */
  trace: string[];
}

export interface QuoteCheck {
  mid: number | null;
  reason: string | null;
}

/** Midpoint of a quote when both sides are present, not inverted, fresh and not absurdly wide. */
export function quoteMidpoint(q: RawQuote | null, now: number, maxAgeMs: number, maxSpreadPct: number): QuoteCheck {
  if (!q) return { mid: null, reason: 'no quote' };
  if (!Number.isFinite(q.t) || q.t > now + QUALITY.futureSkewMs) return { mid: null, reason: 'invalid timestamp' };
  if (now - q.t > maxAgeMs) return { mid: null, reason: `quote ${Math.round((now - q.t) / 1000)}s old (> ${maxAgeMs / 1000}s)` };
  if (!(q.bp > 0) || !(q.ap > 0)) return { mid: null, reason: 'one-sided quote' };
  if (q.bp > q.ap) return { mid: null, reason: 'inverted bid/ask' };
  const mid = (q.bp + q.ap) / 2;
  const spreadPct = ((q.ap - q.bp) / mid) * 100;
  if (spreadPct > maxSpreadPct) return { mid: null, reason: `spread ${spreadPct.toFixed(2)}% (> ${maxSpreadPct}%)` };
  return { mid, reason: null };
}

const validPrice = (p: number | null | undefined): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0;
const fresh = (t: number, now: number, maxAgeMs: number) => Number.isFinite(t) && t <= now + QUALITY.futureSkewMs && now - t <= maxAgeMs;

function closeView(c: LastClose): UnderlyingReferenceView {
  return { price: c.price, at: c.closeAt, kind: 'last_close', feed: c.feed, sourceLabel: REFERENCE_SOURCE_LABEL.last_close, sessionDate: c.date, isClose: true };
}

/** Select the reference for one symbol. */
export function selectReference(input: ReferenceInput): ReferenceResult {
  const { now, session, snapshot, lastClose } = input;
  const trace: string[] = [];
  const guard = (view: UnderlyingReferenceView, live: boolean): ReferenceResult => {
    if (input.corporateAction) {
      trace.push('corporate action in effect: divergence withheld');
      return { reference: null, unavailable: 'corporate_action', comparable: false, trace };
    }
    // Implausible move against the previous close: a split or bad print, not a comparison to show.
    const prev = snapshot?.prevDailyBar?.c ?? null;
    if (live && validPrice(prev) && Math.abs(view.price / prev - 1) * 100 > QUALITY.maxDayMovePct) {
      trace.push(`reference ${view.price} vs previous close ${prev}: move > ${QUALITY.maxDayMovePct}%`);
      return { reference: null, unavailable: 'price_jump', comparable: false, trace };
    }
    return { reference: view, unavailable: null, comparable: true, trace };
  };

  if (session === 'core' || session === 'pre_market' || session === 'after_hours') {
    const q = session === 'core' ? QUALITY.core : QUALITY.extended;
    const mid = quoteMidpoint(snapshot?.latestQuote ?? null, now, q.quoteMaxAgeMs, q.maxSpreadPct);
    if (mid.mid !== null) {
      trace.push('IEX quote midpoint');
      return guard({ price: mid.mid, at: snapshot!.latestQuote!.t, kind: 'quote_mid', feed: 'iex', sourceLabel: REFERENCE_SOURCE_LABEL.quote_mid, sessionDate: input.tradingDate, isClose: false }, true);
    }
    trace.push(`quote: ${mid.reason}`);
    const t = snapshot?.latestTrade ?? null;
    if (t && validPrice(t.p) && fresh(t.t, now, q.tradeMaxAgeMs)) {
      trace.push('IEX latest trade');
      return guard({ price: t.p, at: t.t, kind: 'trade', feed: 'iex', sourceLabel: REFERENCE_SOURCE_LABEL.trade, sessionDate: input.tradingDate, isClose: false }, true);
    }
    trace.push(t ? `trade: ${Math.round((now - t.t) / 1000)}s old or invalid` : 'trade: none');
    const b = snapshot?.minuteBar ?? null;
    if (b && validPrice(b.c) && fresh(b.t + 60_000, now, q.barMaxAgeMs)) {
      trace.push('IEX minute bar');
      return guard({ price: b.c, at: b.t + 60_000, kind: 'minute_bar', feed: 'iex', sourceLabel: REFERENCE_SOURCE_LABEL.minute_bar, sessionDate: input.tradingDate, isClose: false }, true);
    }
    trace.push(b ? `minute bar: ${Math.round((now - b.t) / 1000)}s old or invalid` : 'minute bar: none');
    const delayed = quoteMidpoint(input.delayedQuote ?? null, now, QUALITY.delayedSip.quoteMaxAgeMs, QUALITY.delayedSip.maxSpreadPct);
    if (delayed.mid !== null) {
      trace.push('SIP quote midpoint (15 min delayed)');
      return guard({ price: delayed.mid, at: input.delayedQuote!.t, kind: 'delayed_sip_quote', feed: 'delayed_sip', sourceLabel: REFERENCE_SOURCE_LABEL.delayed_sip_quote, sessionDate: input.tradingDate, isClose: false }, true);
    }
    trace.push(`delayed SIP quote: ${delayed.reason}`);
    if (session !== 'core' && lastClose && validPrice(lastClose.price)) {
      // Extended hours without any usable quote: the labelled close, not an old quote dressed up as live.
      trace.push(`last close (${session}, no usable quote)`);
      return guard(closeView(lastClose), false);
    }
    const hadAny = snapshot && (snapshot.latestQuote || snapshot.latestTrade || snapshot.minuteBar);
    const invalid = mid.reason === 'inverted bid/ask' || mid.reason === 'invalid timestamp' || (mid.reason ?? '').startsWith('spread');
    return { reference: null, unavailable: !snapshot ? 'no_data' : invalid ? 'invalid_quote' : hadAny ? 'stale_quote' : 'no_data', comparable: false, trace };
  }

  if (session === 'overnight') {
    const mid = quoteMidpoint(input.overnightQuote, now, QUALITY.overnight.quoteMaxAgeMs, QUALITY.overnight.maxSpreadPct);
    if (mid.mid !== null) {
      trace.push('overnight indicative quote midpoint');
      return guard({ price: mid.mid, at: input.overnightQuote!.t, kind: 'overnight_quote', feed: 'overnight', sourceLabel: REFERENCE_SOURCE_LABEL.overnight_quote, sessionDate: input.tradingDate, isClose: false }, true);
    }
    trace.push(`overnight quote: ${mid.reason}`);
    if (lastClose && validPrice(lastClose.price)) {
      trace.push('last close (overnight, no indicative quote)');
      return guard(closeView(lastClose), false);
    }
    return { reference: null, unavailable: lastClose ? 'invalid_quote' : 'no_data', comparable: false, trace };
  }

  // Closed / weekend / holiday: the most recent valid close.
  if (lastClose && validPrice(lastClose.price)) {
    trace.push(`last close ${lastClose.date} (${lastClose.feed})`);
    return guard(closeView(lastClose), false);
  }
  trace.push('last close: none');
  return { reference: null, unavailable: 'no_data', comparable: false, trace };
}
