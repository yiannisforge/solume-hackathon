/**
 * Session-transition research: how a tokenised asset behaves around the traditional
 * market's session changes (US regular-market open first). Pure functions over Solume's
 * five-minute research snapshots and the Alpaca trading calendar. Nothing here feeds the
 * LP Score; everything is observational and explainable from the price path itself.
 *
 * Conventions
 * - A window is [start, end] in epoch ms; a sample belongs to it when start ≤ t ≤ end.
 * - Returns are end / start − 1 on the first and last priced sample inside the window;
 *   both must lie within one bucket (5 min) of the window edges or the window is unusable.
 * - Rolling 1H figures (token volume, pool volume, LP fees) are exact for 60-minute windows
 *   that end on the sample's bucket (the figure covers exactly the preceding hour); for
 *   shorter windows they are activity context, never a window-exact volume.
 * - No look-ahead: a window's metrics use only samples with t ≤ end, and a regime read at
 *   time T uses only samples with t ≤ T.
 */

// ---- Inputs ---------------------------------------------------------------------------

export interface SessionDay {
  /** YYYY-MM-DD in the exchange's zone. */
  date: string;
  /** Regular-market open and close, epoch ms (DST-correct, from the exchange calendar). */
  openAt: number;
  closeAt: number;
  /** Extended-hours start / end, epoch ms. */
  sessionOpenAt: number;
  sessionCloseAt: number;
  /** The close is earlier than the normal close (half day). */
  earlyClose: boolean;
}

export interface CalendarLike {
  date: string;
  open: string;
  close: string;
  sessionOpen: string;
  sessionClose: string;
}

/** Epoch ms for a local wall-clock time in a zone, DST-correct (Intl-based, no fixed offsets). */
export function zonedInstant(date: string, hhmm: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const [h, mi] = hhmm.split(':').map(Number) as [number, number];
  const wall = Date.UTC(y, m - 1, d, h, mi, 0);
  const offset = (t: number) => {
    const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    const hour = Number(p['hour'] === '24' ? '00' : p['hour']);
    return Date.UTC(Number(p['year']), Number(p['month']) - 1, Number(p['day']), hour, Number(p['minute']), Number(p['second'])) - Math.floor(t / 1000) * 1000;
  };
  let t = wall - offset(wall);
  const off2 = offset(t);
  if (wall - off2 !== t) t = wall - off2;
  return t;
}

/**
 * Trading days with their real open / close instants. Weekends and holidays are simply not in
 * the exchange calendar, early closes carry their own close time, and DST is resolved per day.
 */
export function sessionDays(calendar: readonly CalendarLike[], timeZone: string, normalClose = '16:00'): SessionDay[] {
  return [...calendar]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({
      date: d.date,
      openAt: zonedInstant(d.date, d.open, timeZone),
      closeAt: zonedInstant(d.date, d.close, timeZone),
      sessionOpenAt: zonedInstant(d.date, d.sessionOpen, timeZone),
      sessionCloseAt: zonedInstant(d.date, d.sessionClose, timeZone),
      earlyClose: d.close !== normalClose,
    }));
}

/** One five-minute research observation of an asset. */
export interface Sample {
  t: number;
  price: number | null;
  refPrice: number | null;
  divergencePct: number | null;
  /** Rolling 1H token-level volume at t (covers [t − 60m, t]). */
  tokenVol1h: number | null;
  /** Rolling 1H tracked pool volume by venue at t (null = not available / incomplete). */
  dexVol1h?: Partial<Record<string, number | null>>;
  /** Rolling 1H LP-attributable fees by venue at t. */
  dexFees1h?: Partial<Record<string, number | null>>;
  /** 1H LP Score by venue and quote at t (context only). */
  lp?: Partial<Record<string, Partial<Record<'SOL' | 'USDC', number | null>>>>;
}

// ---- Window metrics ----------------------------------------------------------------------

export const BUCKET_MS = 5 * 60_000;

export interface WindowMetrics {
  start: number;
  end: number;
  samples: number;
  /** end / start − 1, fraction. */
  ret: number;
  absRet: number;
  /** (high − low) / midpoint, fraction. */
  rangePct: number;
  /** Standard deviation of the 5-minute log returns inside the window, fraction (not annualised). */
  realisedVol: number;
  /** |net move| / Σ |5-minute moves| (0 = pure chop, 1 = straight line). */
  efficiency: number;
  /** Share of non-zero 5-minute moves in the direction of the net move (0–1). */
  persistence: number;
  /** Rolling 1H activity read at the window's end sample (exact for 60-minute windows). */
  tokenVol1h: number | null;
  dexVol1h: Partial<Record<string, number | null>>;
  dexFees1h: Partial<Record<string, number | null>>;
  trackedDexVol1h: number | null;
  trackedDexFees1h: number | null;
  /** Underlying reference return over the same window, when both edges have a reference. */
  refRet: number | null;
  /** Token / underlying divergence at the start and end, and its change (percentage points). */
  divergenceStart: number | null;
  divergenceEnd: number | null;
  divergenceChange: number | null;
  lp: Sample['lp'];
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs: number[]) => (xs.length === 0 ? null : sum(xs) / xs.length);
export const median = (xs: number[]): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const stdev = (xs: number[]) => {
  if (xs.length < 2) return 0;
  const m = mean(xs)!;
  return Math.sqrt(sum(xs.map((x) => (x - m) ** 2)) / (xs.length - 1));
};

/** Sum over tracked venues; null when any venue present is null (never an undercount). */
function trackedTotal(by: Partial<Record<string, number | null>> | undefined): number | null {
  if (!by) return null;
  const vals = Object.values(by);
  if (vals.length === 0 || vals.some((v) => v === null || v === undefined)) return null;
  return sum(vals as number[]);
}

/**
 * Metrics of one window. Null when the window has fewer than `minSamples` priced samples or
 * either edge sample is more than one bucket away from the window's start / end (a gap at
 * the edge would silently shorten the window).
 */
export function windowMetrics(samples: readonly Sample[], start: number, end: number, minSamples = 3): WindowMetrics | null {
  const inside = samples.filter((s) => s.t >= start && s.t <= end && s.price !== null && s.price > 0);
  if (inside.length < minSamples) return null;
  const first = inside[0]!;
  const last = inside[inside.length - 1]!;
  if (first.t - start > BUCKET_MS || end - last.t > BUCKET_MS) return null;
  const prices = inside.map((s) => s.price!);
  const high = Math.max(...prices);
  const low = Math.min(...prices);
  const mid = (high + low) / 2;
  const moves: number[] = [];
  const logs: number[] = [];
  for (let i = 1; i < prices.length; i++) {
    moves.push(prices[i]! - prices[i - 1]!);
    logs.push(Math.log(prices[i]! / prices[i - 1]!));
  }
  const net = last.price! - first.price!;
  const path = sum(moves.map(Math.abs));
  const nonZero = moves.filter((m) => m !== 0);
  const withSign = nonZero.filter((m) => Math.sign(m) === Math.sign(net)).length;
  const refRet = first.refPrice && last.refPrice ? last.refPrice / first.refPrice - 1 : null;
  return {
    start,
    end,
    samples: inside.length,
    ret: last.price! / first.price! - 1,
    absRet: Math.abs(last.price! / first.price! - 1),
    rangePct: mid > 0 ? (high - low) / mid : 0,
    realisedVol: stdev(logs),
    efficiency: path > 0 ? Math.abs(net) / path : 0,
    persistence: net === 0 || nonZero.length === 0 ? 0 : withSign / nonZero.length,
    tokenVol1h: last.tokenVol1h,
    dexVol1h: last.dexVol1h ?? {},
    dexFees1h: last.dexFees1h ?? {},
    trackedDexVol1h: trackedTotal(last.dexVol1h),
    trackedDexFees1h: trackedTotal(last.dexFees1h),
    refRet,
    divergenceStart: first.divergencePct,
    divergenceEnd: last.divergencePct,
    divergenceChange: first.divergencePct !== null && last.divergencePct !== null ? last.divergencePct - first.divergencePct : null,
    lp: last.lp,
  };
}

// ---- Market-open windows ------------------------------------------------------------------

export const PRE_OPEN_MINUTES = [60, 30, 15] as const;
export const POST_OPEN_MINUTES = [15, 30, 60] as const;

export interface OpenDay {
  date: string;
  openAt: number;
  earlyClose: boolean;
  pre: Partial<Record<(typeof PRE_OPEN_MINUTES)[number], WindowMetrics | null>>;
  post: Partial<Record<(typeof POST_OPEN_MINUTES)[number], WindowMetrics | null>>;
  /** Regime of the hour before the open, read at the open (no look-ahead). */
  preOpenRegime: RegimeRead;
}

/** Per trading day in the calendar: the pre-open and post-open windows around the real open. */
export function openDays(samples: readonly Sample[], days: readonly SessionDay[]): OpenDay[] {
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const out: OpenDay[] = [];
  for (const d of days) {
    const pre: OpenDay['pre'] = {};
    const post: OpenDay['post'] = {};
    for (const m of PRE_OPEN_MINUTES) pre[m] = windowMetrics(sorted, d.openAt - m * 60_000, d.openAt);
    for (const m of POST_OPEN_MINUTES) post[m] = windowMetrics(sorted, d.openAt, d.openAt + m * 60_000);
    // Skip days with no observation at all around the open (asset not yet tracked, outage).
    if (Object.values(pre).every((w) => w === null) && Object.values(post).every((w) => w === null)) continue;
    out.push({ date: d.date, openAt: d.openAt, earlyClose: d.earlyClose, pre, post, preOpenRegime: regimeAt(sorted, d.openAt) });
  }
  return out;
}

// ---- Regime classification -------------------------------------------------------------

export type Regime = 'CONSOLIDATING' | 'DIRECTIONAL' | 'HIGH VOLATILITY' | 'MIXED' | 'INSUFFICIENT DATA';

/**
 * Transparent thresholds, all stated in the tooltip. Read over the last `lookbackMinutes`
 * (60 = 12 five-minute observations) at the time of the read.
 */
export const REGIME_RULES = {
  lookbackMinutes: 60,
  minSamples: 9,
  /** Consolidating: narrow range, little net displacement relative to the path, price still moving. */
  consolidating: { maxRangePct: 0.006, maxEfficiency: 0.35, minMovingShare: 0.5 },
  /** Directional: most of the path is net displacement, most moves point the same way, and the hour's range exceeds the previous hour's. */
  directional: { minEfficiency: 0.6, minPersistence: 0.6, minRangeVsPrevious: 1.5, minNetVsPreviousRange: 1.0 },
  /** High volatility: a wide range with no sustained direction. */
  highVolatility: { minRangePct: 0.012, maxEfficiency: 0.6 },
} as const;

export interface RegimeRead {
  regime: Regime;
  at: number;
  window: WindowMetrics | null;
  previous: WindowMetrics | null;
  /** Share of 5-minute observations whose price changed (activity, independent of volume). */
  movingShare: number | null;
  /** One sentence of evidence, for a tooltip. */
  because: string;
}

const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

/** Regime of the hour ending at `at`, using only samples at or before `at`. */
export function regimeAt(samples: readonly Sample[], at: number, rules = REGIME_RULES): RegimeRead {
  const past = samples.filter((s) => s.t <= at);
  const lookback = rules.lookbackMinutes * 60_000;
  const w = windowMetrics(past, at - lookback, at, rules.minSamples);
  const prev = windowMetrics(past, at - 2 * lookback, at - lookback, rules.minSamples);
  if (!w) return { regime: 'INSUFFICIENT DATA', at, window: w, previous: prev, movingShare: null, because: `Fewer than ${rules.minSamples} priced five-minute observations in the last ${rules.lookbackMinutes} minutes` };
  const inside = past.filter((s) => s.t >= at - lookback && s.t <= at && s.price !== null);
  let moving = 0;
  for (let i = 1; i < inside.length; i++) if (inside[i]!.price !== inside[i - 1]!.price) moving++;
  const movingShare = inside.length > 1 ? moving / (inside.length - 1) : 0;
  const c = rules.consolidating;
  const d = rules.directional;
  const h = rules.highVolatility;
  const breakout = prev !== null && w.rangePct >= d.minRangeVsPrevious * Math.max(prev.rangePct, 1e-6) && w.absRet >= d.minNetVsPreviousRange * prev.rangePct;
  if (w.efficiency >= d.minEfficiency && w.persistence >= d.minPersistence && breakout) {
    return { regime: 'DIRECTIONAL', at, window: w, previous: prev, movingShare, because: `Net move ${pct(w.ret)} is ${pct(w.efficiency)} of the hour's path, ${Math.round(w.persistence * 100)}% of moves point the same way, and the hour's range (${pct(w.rangePct)}) broke out of the previous hour's (${pct(prev!.rangePct)})` };
  }
  if (w.rangePct <= c.maxRangePct && w.efficiency <= c.maxEfficiency && movingShare >= c.minMovingShare) {
    return { regime: 'CONSOLIDATING', at, window: w, previous: prev, movingShare, because: `Hour range ${pct(w.rangePct)} (≤ ${pct(c.maxRangePct)}), net move only ${pct(w.efficiency)} of the path travelled (≤ ${pct(c.maxEfficiency)}), price changed in ${Math.round(movingShare * 100)}% of observations` };
  }
  if (w.rangePct >= h.minRangePct && w.efficiency < h.maxEfficiency) {
    return { regime: 'HIGH VOLATILITY', at, window: w, previous: prev, movingShare, because: `Hour range ${pct(w.rangePct)} (≥ ${pct(h.minRangePct)}) with no sustained direction (net move ${pct(w.efficiency)} of the path)` };
  }
  return { regime: 'MIXED', at, window: w, previous: prev, movingShare, because: `Hour range ${pct(w.rangePct)}, net move ${pct(w.ret)} (${pct(w.efficiency)} of the path): neither range-bound nor a sustained move` };
}

// ---- Open-risk aggregation -------------------------------------------------------------

export type Tier = 'INSUFFICIENT' | 'EMERGING' | 'OBSERVED';
export type RiskLevel = 'LOW' | 'ELEVATED' | 'HIGH';

/** Minimum sample before any label is shown, and before it counts as observed rather than emerging. */
export const SAMPLE_TIERS = { emerging: 10, observed: 20 } as const;

export const OPEN_RISK_RULES = {
  /** Directional price risk: median |open → +30m return| versus the asset's own baseline |30-minute return| outside the open hour. */
  elevatedRatio: 1.25,
  highRatio: 2.0,
  /** Activity expansion: median post-open 60-minute volume / pre-open 60-minute volume. */
  expansionRatio: 1.5,
} as const;

export interface OpenRisk {
  tier: Tier;
  sampleDays: number;
  /** null until the tier is at least EMERGING. */
  level: RiskLevel | null;
  /** Median |return| open → +30m, and the asset's baseline median |30-minute return| away from the open. */
  medianAbsPostOpen30: number | null;
  baselineAbs30: number | null;
  ratio: number | null;
  /** Median post / pre 60-minute activity ratios (token volume, tracked DEX volume, LP fees). */
  volumeExpansion: number | null;
  dexVolumeExpansion: number | null;
  feeExpansion: number | null;
  activityExpands: boolean | null;
  /** Mann–Whitney U two-sided p-value for post-open |30m return| vs the baseline (null when either side < 8). */
  pValue: number | null;
  because: string;
}

/** Normal-approximation Mann–Whitney U test (two-sided). Null below 8 observations a side. */
export function mannWhitneyP(a: readonly number[], b: readonly number[]): number | null {
  if (a.length < 8 || b.length < 8) return null;
  const all = [...a.map((v) => [v, 0] as const), ...b.map((v) => [v, 1] as const)].sort((x, y) => x[0] - y[0]);
  const ranks = new Array<number>(all.length);
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1]![0] === all[i]![0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[k] = r;
    i = j + 1;
  }
  const ra = all.reduce((s, x, i) => s + (x[1] === 0 ? ranks[i]! : 0), 0);
  const n1 = a.length;
  const n2 = b.length;
  const u = ra - (n1 * (n1 + 1)) / 2;
  const mu = (n1 * n2) / 2;
  const sigma = Math.sqrt((n1 * n2 * (n1 + n2 + 1)) / 12);
  if (sigma === 0) return 1;
  const z = Math.abs((u - mu) / sigma);
  // Two-sided p from the normal tail (erfc approximation).
  const t = 1 / (1 + 0.3275911 * (z / Math.SQRT2));
  const erf = 1 - (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t) * Math.exp(-(z * z) / 2);
  return Math.max(0, Math.min(1, 1 - erf));
}

/**
 * The asset's own open risk from its observed open days. Baseline |30-minute return|s are
 * taken from every 30-minute window that does not overlap [open − 60m, open + 60m] of any
 * trading day, so the comparison is "this asset at its open" versus "this asset otherwise".
 */
export function openRisk(samples: readonly Sample[], days: readonly SessionDay[], tiers = SAMPLE_TIERS, rules = OPEN_RISK_RULES): OpenRisk {
  const od = openDays(samples, days);
  const post30 = od.map((d) => d.post[30]).filter((w): w is WindowMetrics => !!w);
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const exclude = days.map((d) => [d.openAt - 60 * 60_000, d.openAt + 60 * 60_000] as const);
  const baseline: number[] = [];
  for (let i = 0; i + 6 < sorted.length; i += 6) {
    const start = sorted[i]!.t;
    const end = start + 30 * 60_000;
    if (exclude.some(([a, b]) => start < b && end > a)) continue;
    const w = windowMetrics(sorted, start, end, 4);
    if (w) baseline.push(w.absRet);
  }
  const n = post30.length;
  const tier: Tier = n >= tiers.observed ? 'OBSERVED' : n >= tiers.emerging ? 'EMERGING' : 'INSUFFICIENT';
  const medPost = median(post30.map((w) => w.absRet));
  const medBase = median(baseline);
  const ratio = medPost !== null && medBase !== null && medBase > 0 ? medPost / medBase : null;
  const expansion = (pick: (w: WindowMetrics) => number | null) => {
    const ratios: number[] = [];
    for (const d of od) {
      const pre = d.pre[60] ? pick(d.pre[60]) : null;
      const post = d.post[60] ? pick(d.post[60]) : null;
      if (pre !== null && post !== null && pre > 0) ratios.push(post / pre);
    }
    return median(ratios);
  };
  const volumeExpansion = expansion((w) => w.tokenVol1h);
  const dexVolumeExpansion = expansion((w) => w.trackedDexVol1h);
  const feeExpansion = expansion((w) => w.trackedDexFees1h);
  const activityExpands = volumeExpansion === null ? null : volumeExpansion >= rules.expansionRatio;
  const level: RiskLevel | null = tier === 'INSUFFICIENT' || ratio === null ? null : ratio >= rules.highRatio ? 'HIGH' : ratio >= rules.elevatedRatio ? 'ELEVATED' : 'LOW';
  const pValue = mannWhitneyP(post30.map((w) => w.absRet), baseline);
  const because =
    tier === 'INSUFFICIENT'
      ? `${n} observed open${n === 1 ? '' : 's'} (${tiers.emerging} needed before a label is shown)`
      : `Median move in the first 30 minutes after the open ${medPost === null ? '—' : pct(medPost)} vs ${medBase === null ? '—' : pct(medBase)} in other 30-minute periods (×${ratio === null ? '—' : ratio.toFixed(2)}) over ${n} opens${activityExpands ? `; volume expands ×${volumeExpansion!.toFixed(1)}` : ''}${tier === 'EMERGING' ? ' — emerging pattern' : ''}`;
  return { tier, sampleDays: n, level, medianAbsPostOpen30: medPost, baselineAbs30: medBase, ratio, volumeExpansion, dexVolumeExpansion, feeExpansion, activityExpands, pValue, because };
}

// ---- Generic session transitions -------------------------------------------------------

export type Transition = 'overnight_start' | 'pre_market_start' | 'regular_open' | 'regular_close' | 'after_hours_end';

/** Instants of each session transition per trading day (overnight starts at 20:00 the evening before). */
export function transitionInstants(day: SessionDay, timeZone: string): Record<Transition, number> {
  const eve = new Date(zonedInstant(day.date, '00:00', timeZone) - 12 * 3_600_000);
  const eveDate = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(eve);
  return {
    overnight_start: zonedInstant(eveDate, '20:00', timeZone),
    pre_market_start: day.sessionOpenAt,
    regular_open: day.openAt,
    regular_close: day.closeAt,
    after_hours_end: day.sessionCloseAt,
  };
}

export interface TransitionStats {
  transition: Transition;
  days: number;
  /** Median |30-minute return| before and after the instant. */
  medianAbsBefore: number | null;
  medianAbsAfter: number | null;
  medianRangeBefore: number | null;
  medianRangeAfter: number | null;
  /** Median 60-minute token volume after / before. */
  volumeExpansion: number | null;
}

/** ±30-minute behaviour around every transition, for deciding which transitions deserve an indicator. */
export function transitionStats(samples: readonly Sample[], days: readonly SessionDay[], timeZone: string): TransitionStats[] {
  const sorted = [...samples].sort((a, b) => a.t - b.t);
  const out: TransitionStats[] = [];
  for (const tr of ['overnight_start', 'pre_market_start', 'regular_open', 'regular_close', 'after_hours_end'] as const) {
    const before: WindowMetrics[] = [];
    const after: WindowMetrics[] = [];
    const vol: number[] = [];
    for (const d of days) {
      const at = transitionInstants(d, timeZone)[tr];
      const b = windowMetrics(sorted, at - 30 * 60_000, at, 4);
      const a = windowMetrics(sorted, at, at + 30 * 60_000, 4);
      if (b) before.push(b);
      if (a) after.push(a);
      const vb = windowMetrics(sorted, at - 60 * 60_000, at, 4)?.tokenVol1h ?? null;
      const va = windowMetrics(sorted, at, at + 60 * 60_000, 4)?.tokenVol1h ?? null;
      if (vb !== null && va !== null && vb > 0) vol.push(va / vb);
    }
    out.push({
      transition: tr,
      days: Math.min(before.length, after.length),
      medianAbsBefore: median(before.map((w) => w.absRet)),
      medianAbsAfter: median(after.map((w) => w.absRet)),
      medianRangeBefore: median(before.map((w) => w.rangePct)),
      medianRangeAfter: median(after.map((w) => w.rangePct)),
      volumeExpansion: median(vol),
    });
  }
  return out;
}
