/**
 * The call budget's pace when the day's counter is, or suddenly becomes, ahead of what the pace has released.
 *
 * 10 December 2026: the paced code was deployed at 11:47 UTC onto a counter the unpaced code had run up since
 * midnight. The counter was above the pace line, so every lane was held, prices included, and Market Intelligence
 * (which also started without stored state) stayed empty for about three and a half hours. The day benchmark never
 * showed it because every scenario started at 00:00 with a counter of zero.
 *
 * These tests pin how the budget behaves in that situation and in the two others that can put the counter above the
 * line (a surge in demand; the effective cap falling during the day), so that the behaviour is known and any change
 * to it is deliberate. Where the present behaviour is a weakness, the test says so in its name.
 */
import { describe, expect, it } from 'vitest';
import { CallBudget, type CallLane } from '../src/worker/providers/coingecko/budget';
import { marketWeight } from '../src/worker/providers/coingecko/market-pace';

const DAY = Date.UTC(2026, 11, 10); // Thursday 10 December 2026, a trading day
const at = (h: number, m = 0) => DAY + (h * 60 + m) * 60_000;
const hhmm = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(11, 16));
const LANES: CallLane[] = ['price', 'pools_hot', 'watch', 'crosscheck', 'discovery', 'pools_warm'];

function rig(start: number, dailyCap = 18_000) {
  const clock = { now: start };
  const budget = new CallBudget({ dailyCap, now: () => clock.now, sleep: async () => {}, ratePerSec: 1_000, burst: 1_000, paceWeight: marketWeight(() => null) });
  const spend = (lane: CallLane, n = 1) => { for (let i = 0; i < n; i++) budget.succeeded(lane, 'test'); };
  return { clock, budget, spend };
}
const day = () => new Date(DAY).toISOString().slice(0, 10);

describe('a counter inherited above the pace line (the deployment of 10 December 2026)', () => {
  // What the unpaced code had plausibly spent by 11:47 UTC: about 11,000 of 18,000.
  const inherited = { day: day(), used: 11_000, byLane: { price: 2_000, pools_hot: 5_300, pools_warm: 1_600, discovery: 1_500, crosscheck: 200, watch: 400 }, byEndpoint: {} };

  it('WEAKNESS: every lane is held, prices included, for hours; nothing is lost and each lane says when it resumes', () => {
    const r = rig(at(11, 47));
    r.budget.restore(inherited);
    expect(r.budget.stats().pace.spendable).toBeLessThan(inherited.used);
    for (const lane of LANES) expect(r.budget.blocked(lane), lane).toBe('pace');
    const resumes = Object.fromEntries(LANES.map((lane) => [lane, hhmm(r.budget.resumesAt(lane))]));
    // Prices first, then the lanes in the order of their ceilings; all of it today, none of it at midnight.
    expect(resumes).toMatchInlineSnapshot(`
      {
        "crosscheck": "15:32",
        "discovery": "17:32",
        "pools_hot": "15:57",
        "pools_warm": "17:32",
        "price": "15:16",
        "watch": "15:32",
      }
    `);
    // At its stated time a lane does run again (nothing else spending meanwhile).
    r.clock.now = r.budget.resumesAt('price')! + 1_000;
    expect(r.budget.blocked('price')).toBeNull();
    expect(r.budget.blocked('pools_hot')).toBe('pace');
  });

  it('a counter inherited under the line holds nothing', () => {
    const r = rig(at(11, 47));
    r.budget.restore({ ...inherited, used: 6_900 });
    for (const lane of LANES) expect(r.budget.blocked(lane), lane).toBeNull();
  });

  it('the same deployment early in the UTC day is harmless: the lead covers what was spent', () => {
    const r = rig(at(1, 0));
    r.budget.restore({ ...inherited, used: 1_100, byLane: { price: 120, pools_hot: 600, pools_warm: 200, discovery: 180 } });
    for (const lane of LANES) expect(r.budget.blocked(lane), lane).toBeNull();
  });
});

describe('demand above the pace all day (a trading surge)', () => {
  it('the other lanes can never shut the price lane: they stop below the line, prices go on at their own rate', () => {
    const r = rig(at(0));
    let priceHeldMinutes = 0;
    const heldMinutes: Partial<Record<CallLane, number>> = {};
    for (let minute = 0; minute < 1_440; minute++) {
      r.clock.now = at(0, minute);
      // Prices: two calls a minute, as the scheduler makes them.
      if (r.budget.blocked('price') === null) r.spend('price', 2);
      else priceHeldMinutes++;
      // Every other lane wants far more than the day holds: up to 30 calls a minute each.
      for (const lane of LANES.slice(1)) {
        let took = 0;
        while (took < 30 && r.budget.blocked(lane) === null) { r.spend(lane); took++; }
        if (took === 0) heldMinutes[lane] = (heldMinutes[lane] ?? 0) + 1;
      }
    }
    expect(priceHeldMinutes).toBe(0);
    expect(r.budget.stats().used).toBeLessThanOrEqual(18_000);
    // The surge is paid by the lower lanes, in order.
    expect(heldMinutes.pools_warm ?? 0).toBeGreaterThan(heldMinutes.pools_hot ?? 0);
  });
});

describe('the effective cap falling during the day (the plan cap, read from CoinGecko every six hours)', () => {
  /** A day that has run along the line until noon: the lower lanes took all they were allowed. */
  function atTheLineAtNoon() {
    const r = rig(at(0));
    for (let minute = 0; minute <= 720; minute++) {
      r.clock.now = at(0, minute);
      if (r.budget.blocked('price') === null) r.spend('price', 2);
      while (r.budget.blocked('pools_hot') === null) r.spend('pools_hot');
    }
    return r;
  }

  it('a small fall (3 %) pauses the lower lanes only', () => {
    const r = atTheLineAtNoon();
    const used = r.budget.stats().used;
    // remaining + used − reserve, over the 22 days left, is the plan's daily cap: choose it 3 % under the configured one.
    r.budget.notePlanRemaining(Math.round(18_000 * 0.97 * 22) + 5_000 - used);
    expect(r.budget.effectiveCap()).toBeGreaterThan(17_400);
    expect(r.budget.effectiveCap()).toBeLessThan(17_500);
    expect(r.budget.blocked('price')).toBeNull();
    expect(r.budget.blocked('pools_hot')).toBe('pace');
  });

  it('WEAKNESS: a large fall (20 %) holds every lane, prices included, until the lower line catches up', () => {
    const r = atTheLineAtNoon();
    const used = r.budget.stats().used;
    r.budget.notePlanRemaining(Math.round(18_000 * 0.8 * 22) + 5_000 - used);
    expect(r.budget.effectiveCap()).toBe(14_400);
    for (const lane of LANES) expect(r.budget.blocked(lane), lane).toBe('pace');
    expect({ price: hhmm(r.budget.resumesAt('price')), hot: hhmm(r.budget.resumesAt('pools_hot')) }).toMatchInlineSnapshot(`
      {
        "hot": "15:09",
        "price": "14:31",
      }
    `);
  });

  it('the plan cap is not stored: after a restart the configured cap applies until CoinGecko is read again', () => {
    const r = atTheLineAtNoon();
    r.budget.notePlanRemaining(Math.round(18_000 * 0.8 * 22) + 5_000 - r.budget.stats().used);
    const again = rig(at(12, 1));
    again.budget.restore(r.budget.snapshot());
    expect(again.budget.effectiveCap()).toBe(18_000);
    expect(again.budget.stats().used).toBe(r.budget.stats().used);
  });
});
