/**
 * How CoinGecko demand is spread over a UTC day, for the call budget's pace (budget.ts).
 *
 * Solume's assets are tokenized stocks: their pools trade most while the US market is open, less in the extended
 * sessions, least overnight and on days the market is shut. A linear pace releases the same share every hour and so
 * holds the collection back in exactly the hours that need the most. Here every moment of the day has a weight from
 * the US session it falls in (the trading calendar: holidays and early closes included); the budget releases the
 * day's cap in proportion to the weights.
 *
 * Only part of a day's calls follows the market (the busy pools); prices, cross-checks, quiet pools and discovery are
 * flat. The weights are therefore mild — the open market gets 1.6 times an overnight hour, not several times — and no
 * hour is ever without a release, so trading outside US hours (which tokenized stocks exist for) is served too. What a
 * quiet hour leaves unspent stays spendable in every later hour of the day.
 */
import type { UsSession } from '../../../shared/underlying';
import { NEW_YORK, zonedParts } from '../../underlying/session';

export const SESSION_WEIGHT: Record<UsSession, number> = { closed: 1, overnight: 1, pre_market: 1.2, core: 1.6, after_hours: 1.3 };

/**
 * The session by the New York clock alone (Mon–Fri: 04:00 pre-market, 09:30 open, 16:00 after-hours, 20:00 overnight;
 * Sunday from 20:00 overnight): used only while the trading calendar is not known. It does not know holidays; on one
 * it weights the day like a trading day, which costs nothing but the shape of that day's release.
 */
export function clockSession(ms: number): UsSession {
  const et = zonedParts(ms, NEW_YORK);
  const weekday = et.weekday >= 1 && et.weekday <= 5;
  if (weekday && et.minutes >= 4 * 60 && et.minutes < 9 * 60 + 30) return 'pre_market';
  if (weekday && et.minutes >= 9 * 60 + 30 && et.minutes < 16 * 60) return 'core';
  if (weekday && et.minutes >= 16 * 60 && et.minutes < 20 * 60) return 'after_hours';
  // Overnight runs before a trading day: Sunday to Thursday evenings, and the small hours of Monday to Friday.
  if ((et.minutes >= 20 * 60 && et.weekday >= 0 && et.weekday <= 4) || (et.minutes < 4 * 60 && weekday)) return 'overnight';
  return 'closed';
}

/** The pace weight at a moment: from the calendar's session when it is known, else from the clock. */
export function marketWeight(session: (ms: number) => UsSession | null): (ms: number) => number {
  return (ms) => SESSION_WEIGHT[session(ms) ?? clockSession(ms)];
}
