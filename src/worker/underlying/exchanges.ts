/**
 * Global market-status strip: NEW YORK (NASDAQ / NYSE), LONDON (LSE), FRANKFURT
 * (XETR), TOKYO (JPX), HONG KONG (HKEX).
 *
 * The US phase comes from the Alpaca trading calendar (holidays, early closes).
 * Alpaca publishes no calendar for the other exchanges, so Solume carries an
 * embedded exchange calendar (regular sessions, lunch breaks, public holidays and
 * half days) through CALENDAR_COVERAGE_END. Beyond that date a market reports
 * "unknown" rather than guessing from the weekday, and the table must be extended.
 * Local time always comes from Intl with the exchange's IANA zone (DST-correct).
 */
import type { MarketPhase, MarketStatusView, TrackedMarketId } from '../../shared/underlying';
import type { UsSessionState } from './session';
import { shiftDate, toMinutes, zonedParts, zonedTime } from './session';

export const CALENDAR_COVERAGE_END = '2027-12-31';

interface Segment {
  open: string;
  close: string;
}
interface ExchangeSpec {
  id: TrackedMarketId;
  city: string;
  exchange: string;
  timeZone: string;
  /** Regular session segments in local time (two segments = lunch break between them). */
  segments: Segment[];
  /** Public holidays (local dates) with a short note. */
  holidays: Record<string, string>;
  /** Half days: the session ends at this local time (only the first segment trades). */
  halfDays: Record<string, { close: string; note: string }>;
}

export const EXCHANGES: Record<Exclude<TrackedMarketId, 'XNYS'>, ExchangeSpec> = {
  XLON: {
    id: 'XLON',
    city: 'LONDON',
    exchange: 'LSE',
    timeZone: 'Europe/London',
    segments: [{ open: '08:00', close: '16:30' }],
    holidays: {
      '2026-01-01': 'New Year’s Day',
      '2026-04-03': 'Good Friday',
      '2026-04-06': 'Easter Monday',
      '2026-05-04': 'Early May bank holiday',
      '2026-05-25': 'Spring bank holiday',
      '2026-08-31': 'Summer bank holiday',
      '2026-12-25': 'Christmas Day',
      '2026-12-28': 'Boxing Day (substitute)',
      '2027-01-01': 'New Year’s Day',
      '2027-03-26': 'Good Friday',
      '2027-03-29': 'Easter Monday',
      '2027-05-03': 'Early May bank holiday',
      '2027-05-31': 'Spring bank holiday',
      '2027-08-30': 'Summer bank holiday',
      '2027-12-27': 'Christmas Day (substitute)',
      '2027-12-28': 'Boxing Day (substitute)',
    },
    halfDays: {
      '2026-12-24': { close: '12:30', note: 'Early close 12:30' },
      '2026-12-31': { close: '12:30', note: 'Early close 12:30' },
      '2027-12-24': { close: '12:30', note: 'Early close 12:30' },
      '2027-12-31': { close: '12:30', note: 'Early close 12:30' },
    },
  },
  XETR: {
    id: 'XETR',
    city: 'FRANKFURT',
    exchange: 'XETR',
    timeZone: 'Europe/Berlin',
    segments: [{ open: '09:00', close: '17:30' }],
    holidays: {
      '2026-01-01': 'New Year’s Day',
      '2026-04-03': 'Good Friday',
      '2026-04-06': 'Easter Monday',
      '2026-05-01': 'Labour Day',
      '2026-05-25': 'Whit Monday',
      '2026-12-24': 'Christmas Eve',
      '2026-12-25': 'Christmas Day',
      '2026-12-31': 'New Year’s Eve',
      '2027-01-01': 'New Year’s Day',
      '2027-03-26': 'Good Friday',
      '2027-03-29': 'Easter Monday',
      '2027-05-17': 'Whit Monday',
      '2027-12-24': 'Christmas Eve',
      '2027-12-31': 'New Year’s Eve',
    },
    halfDays: {},
  },
  XJPX: {
    id: 'XJPX',
    city: 'TOKYO',
    exchange: 'JPX',
    timeZone: 'Asia/Tokyo',
    segments: [
      { open: '09:00', close: '11:30' },
      { open: '12:30', close: '15:30' },
    ],
    holidays: {
      '2026-01-01': 'New Year’s Day',
      '2026-01-02': 'Market holiday',
      '2026-01-12': 'Coming of Age Day',
      '2026-02-11': 'National Foundation Day',
      '2026-02-23': 'Emperor’s Birthday',
      '2026-03-20': 'Vernal Equinox Day',
      '2026-04-29': 'Showa Day',
      '2026-05-04': 'Greenery Day',
      '2026-05-05': 'Children’s Day',
      '2026-05-06': 'Substitute holiday',
      '2026-07-20': 'Marine Day',
      '2026-08-11': 'Mountain Day',
      '2026-09-21': 'Respect for the Aged Day',
      '2026-09-22': 'Citizens’ holiday',
      '2026-09-23': 'Autumnal Equinox Day',
      '2026-10-12': 'Sports Day',
      '2026-11-03': 'Culture Day',
      '2026-11-23': 'Labour Thanksgiving Day',
      '2026-12-31': 'Market holiday',
      '2027-01-01': 'New Year’s Day',
      '2027-01-11': 'Coming of Age Day',
      '2027-02-11': 'National Foundation Day',
      '2027-02-23': 'Emperor’s Birthday',
      '2027-03-22': 'Vernal Equinox Day (substitute)',
      '2027-04-29': 'Showa Day',
      '2027-05-03': 'Constitution Memorial Day',
      '2027-05-04': 'Greenery Day',
      '2027-05-05': 'Children’s Day',
      '2027-07-19': 'Marine Day',
      '2027-08-11': 'Mountain Day',
      '2027-09-20': 'Respect for the Aged Day',
      '2027-09-23': 'Autumnal Equinox Day',
      '2027-10-11': 'Sports Day',
      '2027-11-03': 'Culture Day',
      '2027-11-23': 'Labour Thanksgiving Day',
      '2027-12-31': 'Market holiday',
    },
    halfDays: {},
  },
  XHKG: {
    id: 'XHKG',
    city: 'HONG KONG',
    exchange: 'HKEX',
    timeZone: 'Asia/Hong_Kong',
    segments: [
      { open: '09:30', close: '12:00' },
      { open: '13:00', close: '16:00' },
    ],
    holidays: {
      '2026-01-01': 'New Year’s Day',
      '2026-02-17': 'Lunar New Year',
      '2026-02-18': 'Lunar New Year',
      '2026-02-19': 'Lunar New Year',
      '2026-04-03': 'Good Friday',
      '2026-04-06': 'Easter Monday / Ching Ming',
      '2026-04-07': 'Day after Easter Monday',
      '2026-05-01': 'Labour Day',
      '2026-05-25': 'Buddha’s Birthday (substitute)',
      '2026-06-19': 'Tuen Ng Festival',
      '2026-07-01': 'HKSAR Establishment Day',
      '2026-10-01': 'National Day',
      '2026-10-19': 'Chung Yeung Festival (substitute)',
      '2026-12-25': 'Christmas Day',
      '2027-01-01': 'New Year’s Day',
      '2027-02-08': 'Lunar New Year',
      '2027-02-09': 'Lunar New Year',
      '2027-03-26': 'Good Friday',
      '2027-03-29': 'Easter Monday',
      '2027-04-05': 'Ching Ming Festival',
      '2027-05-13': 'Buddha’s Birthday',
      '2027-06-09': 'Tuen Ng Festival',
      '2027-07-01': 'HKSAR Establishment Day',
      '2027-09-16': 'Day after Mid-Autumn Festival',
      '2027-10-01': 'National Day',
      '2027-10-08': 'Chung Yeung Festival',
      '2027-12-27': 'Christmas (substitute)',
    },
    halfDays: {
      '2026-02-16': { close: '12:00', note: 'Half day (Lunar New Year’s Eve)' },
      '2026-12-24': { close: '12:00', note: 'Half day (Christmas Eve)' },
      '2026-12-31': { close: '12:00', note: 'Half day (New Year’s Eve)' },
      '2027-02-05': { close: '12:00', note: 'Half day (Lunar New Year’s Eve)' },
      '2027-12-24': { close: '12:00', note: 'Half day (Christmas Eve)' },
      '2027-12-31': { close: '12:00', note: 'Half day (New Year’s Eve)' },
    },
  },
};

const PHASE_LABEL: Record<MarketPhase, string> = {
  open: 'OPEN',
  closed: 'CLOSED',
  pre_market: 'PRE-MARKET',
  after_hours: 'AFTER-HOURS',
  overnight: 'OVERNIGHT',
  lunch: 'LUNCH',
  unknown: '—',
};

interface DaySchedule {
  trading: boolean;
  segments: Segment[];
  note: string | null;
}

function schedule(spec: ExchangeSpec, date: string, weekday: number): DaySchedule {
  const holiday = spec.holidays[date];
  if (holiday) return { trading: false, segments: [], note: holiday };
  if (weekday === 0 || weekday === 6) return { trading: false, segments: [], note: null };
  const half = spec.halfDays[date];
  if (half) return { trading: true, segments: [{ open: spec.segments[0]!.open, close: half.close }], note: half.note };
  return { trading: true, segments: spec.segments, note: null };
}

/** Phase of one embedded-calendar exchange at `now`. */
export function exchangeStatus(spec: ExchangeSpec, now: number): MarketStatusView {
  const local = zonedParts(now, spec.timeZone);
  const base: MarketStatusView = { id: spec.id, city: spec.city, exchange: spec.exchange, timeZone: spec.timeZone, phase: 'unknown', phaseLabel: PHASE_LABEL.unknown, note: null, nextChangeAt: null, source: 'calendar' };
  if (local.date > CALENDAR_COVERAGE_END) return { ...base, note: `Exchange calendar not loaded beyond ${CALENDAR_COVERAGE_END}`, source: 'none' };
  const today = schedule(spec, local.date, local.weekday);
  const at = (date: string, hhmm: string) => zonedTime(date, hhmm, spec.timeZone);
  let phase: MarketPhase = 'closed';
  let nextChangeAt: number | null = null;
  if (today.trading) {
    for (let i = 0; i < today.segments.length; i++) {
      const s = today.segments[i]!;
      if (local.minutes < toMinutes(s.open)) {
        phase = i === 0 ? 'closed' : 'lunch';
        nextChangeAt = at(local.date, s.open);
        break;
      }
      if (local.minutes < toMinutes(s.close)) {
        phase = 'open';
        nextChangeAt = at(local.date, s.close);
        break;
      }
    }
  }
  if (nextChangeAt === null) {
    // Closed for the rest of today: the next trading day's first open (bounded search).
    for (let i = 1; i <= 14; i++) {
      const date = shiftDate(local.date, i);
      if (date > CALENDAR_COVERAGE_END) break;
      const d = schedule(spec, date, (local.weekday + i) % 7);
      if (d.trading) {
        nextChangeAt = at(date, d.segments[0]!.open);
        break;
      }
    }
  }
  return { ...base, phase, phaseLabel: PHASE_LABEL[phase], note: today.note, nextChangeAt };
}

/** New York from the Alpaca-derived US session state (null when the calendar is unavailable). */
export function newYorkStatus(us: UsSessionState | null): MarketStatusView {
  const base: MarketStatusView = { id: 'XNYS', city: 'NEW YORK', exchange: 'NASDAQ / NYSE', timeZone: 'America/New_York', phase: 'unknown', phaseLabel: PHASE_LABEL.unknown, note: null, nextChangeAt: null, source: 'none' };
  if (!us) return { ...base, note: 'US trading calendar unavailable' };
  const phase: MarketPhase = us.session === 'core' ? 'open' : us.session === 'pre_market' ? 'pre_market' : us.session === 'after_hours' ? 'after_hours' : us.session === 'overnight' ? 'overnight' : 'closed';
  const early = us.day && us.session !== 'closed' && us.day.close !== '16:00' ? `Early close ${us.day.close} ET` : null;
  return { ...base, phase, phaseLabel: PHASE_LABEL[phase], note: early, nextChangeAt: us.nextChangeAt, source: 'alpaca' };
}

export function allMarketStatus(us: UsSessionState | null, now: number): MarketStatusView[] {
  return [newYorkStatus(us), exchangeStatus(EXCHANGES.XLON, now), exchangeStatus(EXCHANGES.XETR, now), exchangeStatus(EXCHANGES.XJPX, now), exchangeStatus(EXCHANGES.XHKG, now)];
}
