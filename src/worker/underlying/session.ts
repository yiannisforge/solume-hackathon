/**
 * Time-zone aware clock helpers and the US equity session classifier.
 *
 * All conversions go through Intl with an explicit IANA zone, so DST transitions
 * are handled by the runtime, never by a hard-coded offset. The US classifier
 * takes the Alpaca trading calendar (which already excludes holidays and carries
 * early closes) and never falls back to "Monday–Friday + fixed clock".
 */
import type { UsSession } from '../../shared/underlying';
import type { CalendarDay } from './alpaca';

export const NEW_YORK = 'America/New_York';

export interface ZonedParts {
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** Minutes since local midnight. */
  minutes: number;
  /** 0 = Sunday … 6 = Saturday, in the zone. */
  weekday: number;
  /** "HH:MM" local. */
  hhmm: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short' });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

/** Local calendar parts of an instant in a zone. */
export function zonedParts(t: number, timeZone: string): ZonedParts {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  const hour = Number(parts['hour'] === '24' ? '00' : parts['hour']);
  const minute = Number(parts['minute']);
  return {
    date: `${parts['year']}-${parts['month']}-${parts['day']}`,
    minutes: hour * 60 + minute,
    weekday: WEEKDAYS[parts['weekday'] ?? ''] ?? new Date(t).getUTCDay(),
    hhmm: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`,
  };
}

/** Zone offset (ms to add to local wall-clock-as-UTC to get the instant) at `t`. */
function offsetAt(t: number, timeZone: string): number {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  const hour = Number(parts['hour'] === '24' ? '00' : parts['hour']);
  const asUtc = Date.UTC(Number(parts['year']), Number(parts['month']) - 1, Number(parts['day']), hour, Number(parts['minute']), Number(parts['second']));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** Epoch ms of a local wall-clock time ("YYYY-MM-DD", "HH:MM") in a zone, DST-correct. */
export function zonedTime(date: string, hhmm: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, h, mi, 0);
  let t = wall - offsetAt(wall, timeZone);
  // One correction pass for instants near a DST transition.
  const off2 = offsetAt(t, timeZone);
  if (wall - off2 !== t) t = wall - off2;
  return t;
}

/** "YYYY-MM-DD" shifted by n days (calendar arithmetic on the date string). */
export function shiftDate(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export const toMinutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return h * 60 + m;
};

export interface UsSessionState {
  session: UsSession;
  /** Trading date the current session belongs to (overnight: the upcoming trade date); closed: the most recent trading date. */
  tradingDate: string;
  /** The most recent trading date whose close has already happened (the "last close" date). */
  lastCloseDate: string | null;
  /** When that close happened (epoch ms). */
  lastCloseAt: number | null;
  /** The calendar day for tradingDate, when the calendar has it. */
  day: CalendarDay | null;
  /** When the session next changes (epoch ms), for refresh scheduling; null when unknown. */
  nextChangeAt: number | null;
}

/**
 * US session at `now` from the Alpaca calendar (trading days with open / close and the
 * extended-hours window). Overnight (20:00–04:00 ET) runs on the evening before a trading
 * day and in the small hours of a trading day; it never runs into a holiday or weekend
 * (Alpaca: "the overnight trading session immediately preceding that holiday will not run").
 * Returns null when the calendar does not cover `now`.
 */
export function classifyUsSession(now: number, calendar: readonly CalendarDay[]): UsSessionState | null {
  if (calendar.length === 0) return null;
  const et = zonedParts(now, NEW_YORK);
  const byDate = new Map(calendar.map((d) => [d.date, d]));
  const first = calendar[0]!.date;
  const last = calendar[calendar.length - 1]!.date;
  if (et.date < first || et.date > last) return null;

  const today = byDate.get(et.date) ?? null;
  const tomorrow = byDate.get(shiftDate(et.date, 1)) ?? null;
  // Most recent trading date whose close is already past.
  let lastCloseDate: string | null = null;
  let lastCloseAt: number | null = null;
  for (let i = calendar.length - 1; i >= 0; i--) {
    const d = calendar[i]!;
    if (d.date > et.date) continue;
    const closeAt = zonedTime(d.date, d.close, NEW_YORK);
    if (closeAt <= now) {
      lastCloseDate = d.date;
      lastCloseAt = closeAt;
      break;
    }
  }
  const at = (date: string, hhmm: string) => zonedTime(date, hhmm, NEW_YORK);

  if (today) {
    const open = toMinutes(today.open);
    const close = toMinutes(today.close);
    const sOpen = toMinutes(today.sessionOpen);
    const sClose = toMinutes(today.sessionClose);
    if (et.minutes < sOpen) {
      // 00:00–04:00 on a trading day: overnight session for today.
      return { session: 'overnight', tradingDate: et.date, lastCloseDate, lastCloseAt, day: today, nextChangeAt: at(et.date, today.sessionOpen) };
    }
    if (et.minutes < open) return { session: 'pre_market', tradingDate: et.date, lastCloseDate, lastCloseAt, day: today, nextChangeAt: at(et.date, today.open) };
    if (et.minutes < close) return { session: 'core', tradingDate: et.date, lastCloseDate, lastCloseAt, day: today, nextChangeAt: at(et.date, today.close) };
    if (et.minutes < sClose) return { session: 'after_hours', tradingDate: et.date, lastCloseDate, lastCloseAt, day: today, nextChangeAt: at(et.date, today.sessionClose) };
  }
  // Evening (after the extended session, or a non-trading day): overnight runs 20:00–24:00 only before a trading day.
  if (et.minutes >= 20 * 60 && tomorrow) {
    return { session: 'overnight', tradingDate: tomorrow.date, lastCloseDate, lastCloseAt, day: tomorrow, nextChangeAt: at(tomorrow.date, tomorrow.sessionOpen) };
  }
  // Closed: until 20:00 tonight (if tomorrow trades), else until the next trading day's 20:00-eve / session open.
  let nextChangeAt: number | null = null;
  if (tomorrow && et.minutes < 20 * 60) nextChangeAt = at(et.date, '20:00');
  else {
    const next = calendar.find((d) => d.date > et.date);
    if (next) {
      const eve = shiftDate(next.date, -1);
      nextChangeAt = at(eve, '20:00');
      if (nextChangeAt <= now) nextChangeAt = at(next.date, next.sessionOpen);
    }
  }
  return { session: 'closed', tradingDate: lastCloseDate ?? et.date, lastCloseDate, lastCloseAt, day: today, nextChangeAt };
}

/** "Fri 16:00 ET" for a close instant (weekday + local time, New York). */
export function etStamp(t: number): string {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: NEW_YORK, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const parts = Object.fromEntries(f.formatToParts(new Date(t)).map((p) => [p.type, p.value]));
  return `${parts['weekday']} ${parts['hour'] === '24' ? '00' : parts['hour']}:${parts['minute']} ET`;
}
