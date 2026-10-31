/**
 * Session-transition research: calendar-correct market opens (holidays, weekends, early
 * closes, DST), window metrics without look-ahead, transparent regime rules, asset-specific
 * open risk with sample-size tiers — and no effect on the LP Score.
 */
import { describe, expect, it } from 'vitest';
import { LP_WEIGHTS, scoreUniverse as scoreUniverseStrict, type LpInput } from '../src/shared/lp-score';

const scoreUniverse = (inputs: readonly LpInput[]) => scoreUniverseStrict(inputs, 'meteora', 1);
import {
  OPEN_RISK_RULES,
  REGIME_RULES,
  SAMPLE_TIERS,
  mannWhitneyP,
  openDays,
  openRisk,
  regimeAt,
  sessionDays,
  transitionInstants,
  transitionStats,
  windowMetrics,
  zonedInstant,
  type Sample,
} from '../src/shared/session-research';

const NY = 'America/New_York';
const day = (date: string, close = '16:00') => ({ date, open: '09:30', close, sessionOpen: '04:00', sessionClose: '20:00' });
// A real slice of the Alpaca calendar around the 2026 DST change (Sun 1 Nov) and Thanksgiving (Thu 26 Nov closed, Fri 27 Nov 13:00 close).
const CAL = [day('2026-10-29'), day('2026-10-30'), day('2026-11-02'), day('2026-11-03'), day('2026-11-24'), day('2026-11-25'), day('2026-11-27', '13:00'), day('2026-11-30')];

/** Five-minute samples from a price path: prices[i] at start + i × 5 min. */
const series = (start: number, prices: (number | null)[], extra: Partial<Sample> = {}): Sample[] =>
  prices.map((price, i) => ({ t: start + i * 5 * 60_000, price, refPrice: null, divergencePct: null, tokenVol1h: null, ...extra }));

describe('trading-day opens from the exchange calendar', () => {
  it('uses the actual open instant per day: EDT before and EST after the DST change, never a fixed offset', () => {
    const days = sessionDays(CAL, NY);
    const by = Object.fromEntries(days.map((d) => [d.date, d]));
    expect(new Date(by['2026-10-30']!.openAt).toISOString()).toBe('2026-10-30T13:30:00.000Z'); // 09:30 EDT
    expect(new Date(by['2026-11-02']!.openAt).toISOString()).toBe('2026-11-02T14:30:00.000Z'); // 09:30 EST
    expect(new Date(by['2026-11-02']!.sessionOpenAt).toISOString()).toBe('2026-11-02T09:00:00.000Z');
    expect(zonedInstant('2026-11-01', '01:30', NY)).toBe(Date.UTC(2026, 10, 1, 5, 30)); // the first 01:30 (still EDT)
  });

  it('weekends and holidays are absent (no window is ever computed for them); early closes carry their own close', () => {
    const days = sessionDays(CAL, NY);
    expect(days.map((d) => d.date)).not.toContain('2026-10-31'); // Saturday
    expect(days.map((d) => d.date)).not.toContain('2026-11-01'); // Sunday
    expect(days.map((d) => d.date)).not.toContain('2026-11-26'); // Thanksgiving
    const half = days.find((d) => d.date === '2026-11-27')!;
    expect(half.earlyClose).toBe(true);
    expect(new Date(half.closeAt).toISOString()).toBe('2026-11-27T18:00:00.000Z'); // 13:00 EST
    expect(days.find((d) => d.date === '2026-11-30')!.earlyClose).toBe(false);
    // A sample on the weekend produces no open day.
    const sat = Date.UTC(2026, 9, 31, 13, 30);
    expect(openDays(series(sat - 3_600_000, Array.from({ length: 25 }, (_, i) => 100 + i * 0.1)), days)).toEqual([]);
  });

  it('transition instants: overnight starts at 20:00 ET the evening before, pre-market 04:00, open, close, after-hours end', () => {
    const d = sessionDays([day('2026-11-02')], NY)[0]!;
    const t = transitionInstants(d, NY);
    expect(new Date(t.overnight_start).toISOString()).toBe('2026-11-02T01:00:00.000Z'); // Sun 1 Nov 20:00 EST
    expect(new Date(t.pre_market_start).toISOString()).toBe('2026-11-02T09:00:00.000Z');
    expect(new Date(t.regular_open).toISOString()).toBe('2026-11-02T14:30:00.000Z');
    expect(new Date(t.regular_close).toISOString()).toBe('2026-11-02T21:00:00.000Z');
    expect(new Date(t.after_hours_end).toISOString()).toBe('2026-11-03T01:00:00.000Z');
  });
});

describe('pre-open and post-open windows', () => {
  const open = Date.UTC(2026, 9, 30, 13, 30);
  const d = sessionDays([day('2026-10-30')], NY);

  it('windows are anchored on the real open: −60/−30/−15 before, +15/+30/+60 after, each with its own samples and returns', () => {
    // 100 → 101 over the pre-open hour, then 101 → 99 in the first 15 minutes and flat after.
    const prices = [...Array.from({ length: 13 }, (_, i) => 100 + i / 12), ...Array.from({ length: 12 }, (_, i) => (i < 3 ? 101 - (2 * (i + 1)) / 3 : 99))];
    const od = openDays(series(open - 60 * 60_000, prices), d);
    expect(od).toHaveLength(1);
    const o = od[0]!;
    expect(o.pre[60]!.ret).toBeCloseTo(0.01, 9);
    expect(o.pre[30]!.samples).toBe(7);
    expect(o.pre[15]!.samples).toBe(4);
    expect(o.post[15]!.ret).toBeCloseTo(99 / 101 - 1, 9);
    expect(o.post[30]!.ret).toBeCloseTo(99 / 101 - 1, 9);
    expect(o.post[60]!.ret).toBeCloseTo(99 / 101 - 1, 9);
    expect(o.post[15]!.efficiency).toBe(1); // straight line down
    expect(o.post[15]!.persistence).toBe(1);
    expect(o.post[60]!.rangePct).toBeCloseTo(2 / 100, 9);
  });

  it('no look-ahead: a window never uses samples after its end, and a missing edge sample invalidates the window instead of shortening it', () => {
    const prices = Array.from({ length: 25 }, (_, i) => 100 + i);
    const s = series(open - 60 * 60_000, prices);
    const w = windowMetrics(s, open, open + 30 * 60_000)!;
    expect(w.samples).toBe(7);
    expect(w.ret).toBeCloseTo(118 / 112 - 1, 9); // samples at open … open+30 only
    // Drop the samples around the open: the pre-open window has no edge sample within 5 minutes → null.
    const gap = s.filter((x) => x.t < open - 10 * 60_000 || x.t > open + 5 * 60_000);
    expect(windowMetrics(gap, open - 60 * 60_000, open)).toBeNull();
    expect(windowMetrics(gap, open, open + 60 * 60_000)).toBeNull();
    // The regime read at the open sees nothing after it.
    const chop = (i: number) => 100 + [0, 0.1, -0.05, 0.05, -0.1, 0.1, 0, -0.05, 0.1, 0, -0.1, 0.05, 0][i % 13]!;
    const rising = series(open - 2 * 3_600_000, [...Array.from({ length: 25 }, (_, i) => chop(i)), ...Array.from({ length: 12 }, (_, i) => 100 + 5 * (i + 1))]);
    expect(regimeAt(rising, open).regime).toBe('CONSOLIDATING');
    expect(regimeAt(rising, open).window!.end).toBe(open);
  });

  it('rolling 1H activity is exact for the 60-minute windows: the pre-open figure is read at the open, the post-open figure at open + 60', () => {
    const s = series(open - 60 * 60_000, Array.from({ length: 25 }, () => 100)).map((x) => ({ ...x, tokenVol1h: x.t === open ? 1_000 : x.t === open + 60 * 60_000 ? 3_500 : 10, dexVol1h: { meteora: x.t === open ? 100 : 400, raydium: 50 }, dexFees1h: { meteora: 1, raydium: null } }));
    const o = openDays(s, d)[0]!;
    expect(o.pre[60]!.tokenVol1h).toBe(1_000);
    expect(o.post[60]!.tokenVol1h).toBe(3_500);
    expect(o.pre[60]!.trackedDexVol1h).toBe(150);
    expect(o.post[60]!.trackedDexVol1h).toBe(450);
    expect(o.post[60]!.trackedDexFees1h).toBeNull(); // a venue without a figure makes the total unknown, never an undercount
  });
});

describe('regime classification (transparent rules)', () => {
  const at = Date.UTC(2026, 9, 30, 13, 30);
  const hour = (prices: number[], prev: number[] = Array.from({ length: 13 }, () => 100)) => series(at - 120 * 60_000, [...prev.slice(0, 12), ...prices]);

  it('consolidating: narrow range, net move a small share of the path, price still moving', () => {
    const chop = [100, 100.1, 99.95, 100.05, 99.9, 100.1, 100, 99.95, 100.1, 100, 99.9, 100.05, 100];
    const r = regimeAt(hour(chop), at);
    expect(r.regime).toBe('CONSOLIDATING');
    expect(r.window!.rangePct).toBeLessThanOrEqual(REGIME_RULES.consolidating.maxRangePct);
    expect(r.window!.efficiency).toBeLessThanOrEqual(REGIME_RULES.consolidating.maxEfficiency);
    expect(r.because).toContain('Hour range');
    // The same chop with volume is still consolidation: the rule never reads volume.
    expect(regimeAt(hour(chop).map((s) => ({ ...s, tokenVol1h: 5_000_000 })), at).regime).toBe('CONSOLIDATING');
    // A flat line that never moves is not "consolidating" evidence (no activity).
    expect(regimeAt(hour(Array.from({ length: 13 }, () => 100)), at).regime).toBe('MIXED');
  });

  it('directional: sustained one-way move that breaks out of the previous hour\'s range, not one big candle', () => {
    const trend = Array.from({ length: 13 }, (_, i) => 100 - i * 0.15); // −1.8 % in a straight line
    const r = regimeAt(hour(trend), at);
    expect(r.regime).toBe('DIRECTIONAL');
    expect(r.window!.efficiency).toBeGreaterThanOrEqual(REGIME_RULES.directional.minEfficiency);
    expect(r.window!.persistence).toBeGreaterThanOrEqual(REGIME_RULES.directional.minPersistence);
    expect(r.because).toContain('broke out of the previous hour');
    // One large candle then chop: not directional.
    const spike = [100, 100, 100, 100, 100, 100, 98, 98.1, 97.9, 98.05, 97.95, 98.1, 98];
    expect(regimeAt(hour(spike), at).regime).not.toBe('DIRECTIONAL');
    // A trend inside a previous hour that was already wide (no breakout) is not a new regime.
    const wide = Array.from({ length: 13 }, (_, i) => (i % 2 ? 103 : 97));
    expect(regimeAt(hour(trend, wide), at).regime).not.toBe('DIRECTIONAL');
  });

  it('high volatility: wide range without sustained direction; insufficient data below the minimum samples', () => {
    const whip = [100, 101.5, 99, 101.2, 98.8, 101, 99.2, 100.8, 99, 101.3, 99.1, 100.9, 99.5];
    const r = regimeAt(hour(whip), at);
    expect(r.regime).toBe('HIGH VOLATILITY');
    expect(r.window!.rangePct).toBeGreaterThanOrEqual(REGIME_RULES.highVolatility.minRangePct);
    const few = series(at - 20 * 60_000, [100, 100.1, 100, 100.2, 100.1]);
    expect(regimeAt(few, at)).toMatchObject({ regime: 'INSUFFICIENT DATA', window: null });
    expect(regimeAt(few, at).because).toContain(`${REGIME_RULES.minSamples} priced`);
  });
});

describe('asset-specific open risk', () => {
  const dates = ['2026-11-02', '2026-11-03', '2026-11-04', '2026-11-05', '2026-11-06', '2026-11-09', '2026-11-10', '2026-11-11', '2026-11-12', '2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19', '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30'];
  const days = sessionDays(dates.map((x) => day(x)), NY);
  /** A whole trading day of samples (04:00–20:00 ET) with quiet 5-minute noise, plus a move of `openMove` in the first 30 minutes after the open. */
  const tradingDay = (d: (typeof days)[number], openMove: number, noise = 0.0005, volumeFactor = 1): Sample[] => {
    const out: Sample[] = [];
    let p = 100;
    for (let t = d.sessionOpenAt; t <= d.sessionCloseAt; t += 5 * 60_000) {
      const k = ((t / 60_000) % 7) - 3; // deterministic ±noise
      p = p * (1 + (k * noise) / 3);
      if (t > d.openAt && t <= d.openAt + 30 * 60_000) p = p * (1 + openMove / 6);
      const inPost = t > d.openAt && t <= d.openAt + 60 * 60_000;
      out.push({ t, price: p, refPrice: null, divergencePct: null, tokenVol1h: inPost ? 1_000 * volumeFactor : 1_000 });
    }
    return out;
  };

  it('a label needs the minimum sample; the level is the asset\'s own post-open move versus its own baseline', () => {
    expect(SAMPLE_TIERS).toEqual({ emerging: 10, observed: 20 });
    const jumpy = days.flatMap((d) => tradingDay(d, -0.03, 0.0005, 3));
    const calm = days.flatMap((d) => tradingDay(d, 0, 0.0005, 3));
    const few = days.slice(0, 4).flatMap((d) => tradingDay(d, -0.03));
    const r1 = openRisk(few, days.slice(0, 4));
    expect(r1).toMatchObject({ tier: 'INSUFFICIENT', sampleDays: 4, level: null });
    expect(r1.because).toContain('10 needed');
    const r2 = openRisk(jumpy, days);
    expect(r2).toMatchObject({ tier: 'OBSERVED', sampleDays: 20, level: 'HIGH' });
    expect(r2.ratio).toBeGreaterThan(OPEN_RISK_RULES.highRatio);
    expect(r2.activityExpands).toBe(true); // volume triples at the open…
    const r3 = openRisk(calm, days);
    expect(r3).toMatchObject({ tier: 'OBSERVED', sampleDays: 20, level: 'LOW' }); // …yet the calm asset's open is LOW risk: activity expansion is not price risk
    expect(r3.activityExpands).toBe(true);
    // Emerging tier between the two thresholds.
    const ten = days.slice(0, 10).flatMap((d) => tradingDay(d, -0.03));
    expect(openRisk(ten, days.slice(0, 10))).toMatchObject({ tier: 'EMERGING', sampleDays: 10, level: 'HIGH' });
    expect(openRisk(ten, days.slice(0, 10)).because).toContain('emerging pattern');
  });

  it('risk is per asset, not global: two assets over the same days get different labels; positive and negative opens count alike', () => {
    const up = days.flatMap((d) => tradingDay(d, +0.03));
    const down = days.flatMap((d) => tradingDay(d, -0.03));
    const flat = days.flatMap((d) => tradingDay(d, 0));
    expect(openRisk(up, days).level).toBe('HIGH');
    expect(openRisk(down, days).level).toBe('HIGH');
    expect(openRisk(flat, days).level).toBe('LOW');
    expect(openRisk(up, days).medianAbsPostOpen30).toBeCloseTo(openRisk(down, days).medianAbsPostOpen30!, 2);
    // Significance is measured, never implied: the test reports a p-value only with ≥ 8 observations a side.
    expect(openRisk(up, days).pValue).not.toBeNull();
    expect(openRisk(up, days).pValue!).toBeLessThan(0.01);
    expect(mannWhitneyP([1, 2, 3], [4, 5, 6])).toBeNull();
    expect(mannWhitneyP([1, 1, 1, 1, 1, 1, 1, 1], [1, 1, 1, 1, 1, 1, 1, 1])).toBeCloseTo(1, 6);
  });

  it('transition statistics cover every session change and report the sample per transition', () => {
    const s = days.flatMap((d) => tradingDay(d, -0.02));
    const ts = transitionStats(s, days, NY);
    expect(ts.map((t) => t.transition)).toEqual(['overnight_start', 'pre_market_start', 'regular_open', 'regular_close', 'after_hours_end']);
    const open = ts.find((t) => t.transition === 'regular_open')!;
    expect(open.days).toBe(20);
    expect(open.medianAbsAfter!).toBeGreaterThan(open.medianAbsBefore! * 5);
    expect(ts.find((t) => t.transition === 'overnight_start')!.days).toBe(0); // the fixture has no overnight samples (session ends 20:00)
  });
});

describe('LP Score is untouched by the research module', () => {
  it('the scorer neither imports nor receives session data; weights and outputs are unchanged', () => {
    expect(LP_WEIGHTS).toEqual({ feeYield: 0.45, turnover: 0.2, fees: 0.25, volume: 0.1 });
    const inputs = [
      { address: 'a', assetMint: 'A', dexId: 'meteora', volumeUsd: 1_000, lpFees: { usd: 30, source: 'native' as const, estimated: false }, liquidityUsd: 10_000 },
      { address: 'b', assetMint: 'A', dexId: 'meteora', volumeUsd: 2_000, lpFees: { usd: 20, source: 'native' as const, estimated: false }, liquidityUsd: 10_000 },
    ];
    const before = scoreUniverse(inputs);
    // Running the research over any price path changes nothing in the scorer.
    regimeAt(series(Date.UTC(2026, 9, 30, 12, 30), Array.from({ length: 13 }, (_, i) => 100 - i)), Date.UTC(2026, 9, 30, 13, 30));
    expect(scoreUniverse(inputs)).toEqual(before);
    expect(before.get('a')!.score).toBe(Math.round(0.45 * 100 + 0.2 * 0 + 0.25 * 100 + 0.1 * 0));
  });
});
