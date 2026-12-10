/**
 * The call budget's pace when the day's counter is, or suddenly becomes, ahead of what the pace has released.
 *
 * 10 December 2026: the paced code was deployed at 11:47 UTC onto a counter the unpaced code had run up since
 * midnight. The counter was above the pace line, so every lane was held, prices included, and Market Intelligence
 * (which also started without stored state) stayed empty for hours. The day benchmark never showed it because every
 * scenario started at 00:00 with a counter of zero.
 *
 * The budget now re-bases: a counter found well above the line is taken as the new starting point and what is LEFT
 * of the cap is spread over what is left of the day. These tests cover the deployment, a rollback and return, a
 * restart, a falling cap, a surge, and that none of it lets the day or the cap be overspent.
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

  /** Unlimited demand in every lane from `from` to midnight, minute by minute; returns what happened. */
  function runOut(r: ReturnType<typeof rig>, from: number) {
    let priceHeld = 0;
    let lastHot = 0;
    for (let t = from; t < DAY + 86_400_000; t += 60_000) {
      r.clock.now = t;
      if (r.budget.blocked('price') === null) r.spend('price', 2);
      else priceHeld++;
      for (const lane of LANES.slice(1)) {
        let took = 0;
        while (took < 30 && r.budget.blocked(lane) === null) { r.spend(lane); took++; }
        if (lane === 'pools_hot' && took > 0) lastHot = t;
      }
    }
    return { priceHeld, lastHot: hhmm(lastHot), used: r.budget.stats().used };
  }

  it('collection goes on at once with what is left, spread over the rest of the day', () => {
    const r = rig(at(11, 47));
    r.budget.restore(inherited);
    // Prices and busy pools run immediately; the lead of the remaining 7,000 is what is spendable now.
    expect(r.budget.blocked('price')).toBeNull();
    expect(r.budget.blocked('pools_hot')).toBeNull();
    expect(r.budget.blocked('discovery')).toBeNull();
    const s = r.budget.stats();
    expect(s.base).toMatchObject({ at: at(11, 47), used: 11_000, times: 1 });
    expect(s.pace.spendable).toBe(11_000 + 700);
    // Unlimited demand for the rest of the day: prices are never held, busy pools are still being read in the last
    // hour, and the cap holds.
    const out = runOut(r, at(11, 47));
    expect(out.priceHeld).toBe(0);
    expect(out.lastHot).toMatchInlineSnapshot(`"22:45"`);
    expect(out.used).toBeLessThanOrEqual(18_000);
    expect(out.used).toBeGreaterThan(17_000);
  });

  it('half of what was left is still unspent half-way through the remaining weight of the day', () => {
    const r = rig(at(11, 47));
    r.budget.restore(inherited);
    for (let t = at(11, 47); t <= at(17, 30); t += 60_000) {
      r.clock.now = t;
      for (const lane of LANES) while (r.budget.blocked(lane) === null) r.spend(lane);
    }
    // 17:30 UTC is about half of the weight between 11:47 and midnight: about half of the 7,000 is gone, not all of it.
    const spent = r.budget.stats().used - 11_000;
    expect(spent).toBeGreaterThan(2_800);
    expect(spent).toBeLessThan(4_600);
  });

  it('a restart continues the same line: the lead is not granted a second time', () => {
    const r = rig(at(11, 47));
    r.budget.restore(inherited);
    while (r.budget.blocked('pools_hot') === null) r.spend('pools_hot');
    const held = r.budget.stats().used;
    const again = rig(at(11, 47));
    again.budget.restore(r.budget.snapshot());
    expect(again.budget.stats().base).toMatchObject({ at: at(11, 47), used: 11_000, times: 1 });
    expect(again.budget.blocked('pools_hot')).toBe('pace');
    expect(again.budget.stats().used).toBe(held);
  });

  it('a rollback to the unpaced code and a return is one more re-base, and no more than three a day', () => {
    const r = rig(at(11, 47));
    r.budget.restore(inherited);
    // The old code runs for two hours and spends 2,000 without pacing; its stored counter carries no re-base.
    let state = { ...inherited, used: 13_000, byLane: { ...inherited.byLane, pools_hot: 7_300 } };
    for (let n = 2; n <= 4; n++) {
      const back = rig(at(11 + n, 47));
      back.budget.restore({ ...state, base: { at: at(11, 47), used: 11_000, byLane: inherited.byLane, released: 0.4, times: n - 1 } });
      const allowed = back.budget.blocked('price') === null;
      expect(allowed, `return ${n - 1}`).toBe(n <= 3);
      expect(back.budget.stats().base!.times).toBe(Math.min(3, n));
      state = { ...state, used: state.used + 1_500, byLane: { ...state.byLane, pools_hot: state.byLane.pools_hot + 1_500 } };
    }
  });

  it('a counter creeping up to the line call by call is not re-based: the pace keeps waiting', () => {
    const r = rig(at(0), 600); // a cap so small that prices alone outrun the line
    let held = 0;
    for (let minute = 0; minute < 600; minute++) {
      r.clock.now = at(0, minute);
      if (r.budget.blocked('price') === null) r.spend('price', 2);
      else held++;
    }
    expect(r.budget.stats().base).toBeUndefined();
    expect(held).toBeGreaterThan(100);
    expect(r.budget.stats().used).toBeLessThan(600 * 0.6);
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
    // A surge is the pace at work, not a jump: nothing is re-based.
    expect(r.budget.stats().base).toBeUndefined();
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

  it('a large fall (20 %) re-bases: prices and busy pools go on within the lower cap', () => {
    const r = atTheLineAtNoon();
    const used = r.budget.stats().used;
    r.budget.notePlanRemaining(Math.round(18_000 * 0.8 * 22) + 5_000 - used);
    expect(r.budget.effectiveCap()).toBe(14_400);
    expect(r.budget.blocked('price')).toBeNull();
    expect(r.budget.blocked('pools_hot')).toBeNull();
    expect(r.budget.stats().base).toMatchObject({ used, times: 1 });
    // To the end of the day with unlimited demand: never more than the lower cap, prices never held.
    let priceHeld = 0;
    for (let t = at(12, 1); t < DAY + 86_400_000; t += 60_000) {
      r.clock.now = t;
      if (r.budget.blocked('price') === null) r.spend('price', 2);
      else priceHeld++;
      while (r.budget.blocked('pools_hot') === null) r.spend('pools_hot');
    }
    expect(priceHeld).toBe(0);
    expect(r.budget.stats().used).toBeLessThanOrEqual(14_400);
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
