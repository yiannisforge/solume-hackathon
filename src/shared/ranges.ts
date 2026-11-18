/**
 * Timeframe highs and lows: the highest and lowest prices actually observed in the selected rolling window, on-chain
 * (token price) and on the underlying's market. Shared by the Worker and the browser; types and label helpers only.
 *
 * Two different things travel with every figure and are never conflated:
 *   - coverage: how much of the window the observations describe (complete / partial / unavailable);
 *   - freshness: when the newest observation was made (`asOf`), and whether it is behind where it should be (`stale`).
 */
import type { UsSession } from './underlying';

export type RangeStatus = 'complete' | 'partial' | 'unavailable';

export interface PriceRangeView {
  high: number | null;
  low: number | null;
  /** When the high / low was observed (sample time, or the start of the 1-minute bar). */
  highAt: number | null;
  lowAt: number | null;
  status: RangeStatus;
  /** Share (0–1) of the evaluated span the observations cover (on-chain: the whole window; underlying: its trading time). */
  coverage: number;
  /** The rolling window evaluated, epoch ms (UTC). */
  window: { start: number; end: number };
  /** Observations behind the figure (price samples / 1-minute bars). */
  observations: number;
  /** Newest observation time used (freshness; independent of coverage). */
  asOf: number | null;
  /** The newest observation is older than it should be for a live window (a refresh is late or failing). */
  stale: boolean;
  /** Why the figure is withheld or only partial (short code; the UI explains it). */
  reason: RangeReason | null;
}

export type RangeReason =
  /** On-chain: fewer than two price samples fall in the window. */
  | 'too_few_samples'
  /** On-chain: samples cover too little of the window to stand for it. */
  | 'sparse_samples'
  /** On-chain: part of the window is covered only by coarse stored samples (one per 15 minutes beyond 6 h). */
  | 'coarse_samples'
  /** On-chain: a gap in the samples (a late or failing refresh) leaves part of the window unobserved. */
  | 'sample_gap'
  /** Underlying: no US trading session falls inside the window (market closed throughout). */
  | 'closed'
  /** Underlying: the window holds trading time, but no bar of the covered feeds (no trade recorded). */
  | 'no_bars'
  /** Underlying: the window's trading time is not (fully) loaded yet (cold start / provider failure). */
  | 'not_covered'
  /** Underlying: the symbol is not registered with the market service (the asset has no live Meteora pool), so no bars are kept. */
  | 'not_tracked'
  /** Underlying: no market-data source is connected. */
  | 'not_configured'
  /** Underlying: the trading calendar is not known yet. */
  | 'no_calendar'
  /** Underlying: the provider symbol is not an active US listing / could not be verified (as for the reference). */
  | 'not_listed'
  | 'symbol_unverified';

export interface OnchainRangeView extends PriceRangeView {
  source: 'samples';
  /** Nominal interval between the token-market samples, seconds. */
  intervalSec: number;
}

export type BarFeed = 'iex' | 'sip';

export interface RangeSession {
  /** Trading date (YYYY-MM-DD, America/New_York). */
  date: string;
  session: Extract<UsSession, 'pre_market' | 'core' | 'after_hours'>;
  /** The part of that session inside the window, epoch ms. */
  from: number;
  to: number;
}

export interface UnderlyingRangeView extends PriceRangeView {
  source: 'bars';
  /** Feeds the bars in the window came from: sip = consolidated tape (15 min delayed), iex = IEX only (real time). */
  feeds: BarFeed[];
  /** US sessions (pre-market / core / after-hours) that fall inside the window, whether or not they carry bars. */
  sessions: RangeSession[];
  /** "CORE", "PRE · CORE", "Mon AH – Tue CORE"; null when the window holds no session. */
  sessionLabel: string | null;
  /** Minutes of US trading inside the window (0 = closed throughout). */
  tradingMinutes: number;
}

export interface PriceRangesView {
  onchain: OnchainRangeView;
  /** null = the asset has no priced underlying (private / unsupported / not mapped). */
  underlying: UnderlyingRangeView | null;
}

const SESSION_SHORT: Record<RangeSession['session'], string> = { pre_market: 'PRE', core: 'CORE', after_hours: 'AH' };
const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "Mon" for a YYYY-MM-DD trading date. */
export function weekdayOf(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : WEEKDAY[d.getUTCDay()]!;
}

/** "CORE" / "PRE · CORE" on one trading date; "Mon AH – Tue CORE" (first – last) across dates. */
export function sessionRangeLabel(sessions: readonly RangeSession[]): string | null {
  if (sessions.length === 0) return null;
  const dates = [...new Set(sessions.map((s) => s.date))];
  if (dates.length === 1) return sessions.map((s) => SESSION_SHORT[s.session]).join(' · ');
  const first = sessions[0]!;
  const last = sessions[sessions.length - 1]!;
  return `${weekdayOf(first.date)} ${SESSION_SHORT[first.session]} – ${weekdayOf(last.date)} ${SESSION_SHORT[last.session]}`;
}

/** Full session list for a tooltip: "Mon AFTER-HOURS, Tue PRE-MARKET, Tue CORE". */
export function sessionRangeDetail(sessions: readonly RangeSession[]): string {
  const long: Record<RangeSession['session'], string> = { pre_market: 'PRE-MARKET', core: 'CORE', after_hours: 'AFTER-HOURS' };
  return sessions.map((s) => `${weekdayOf(s.date)} ${long[s.session]}`).join(', ');
}
