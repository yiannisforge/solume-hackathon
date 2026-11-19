/**
 * Timeframe highs and lows: the on-chain sample store (window boundaries, gaps, coarse seeds, staleness), the
 * underlying 1-minute bar store (OHLC aggregation, sessions from the calendar, closures, holidays, early closes,
 * coverage, staleness, reused tickers), the service's bar fetching (IEX real time, SIP 15 min delayed, nothing while
 * closed), the API field and the card's two high / low lines.
 */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse, OnchainRangeView, UnderlyingRangeView } from '../src/shared/api-types';
import { sessionRangeLabel } from '../src/shared/ranges';
import type { UnderlyingView } from '../src/shared/underlying';
import { MarketRangeLine, OnchainRangeLine } from '../src/frontend/components/PriceRange';
import { createApp } from '../src/worker/api/app';
import type { LiveService } from '../src/worker/api/live-view';
import { createHttpClient } from '../src/worker/lib/http';
import { probeMeteoraOhlcv, summarizeOhlcv } from '../src/worker/providers/pools/meteora-ohlcv';
import { silentLogger } from '../src/worker/lib/log';
import type { LiveRequest, LiveResponse } from '../src/worker/live/core';
import { PriceSampleStore, SAMPLE_MAX_GAP_MS } from '../src/worker/live/price-samples';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { AlpacaClient, type CalendarDay, type RawBar } from '../src/worker/underlying/alpaca';
import { MinuteBarStore, barsRange, sessionSpans } from '../src/worker/underlying/bars';
import { mapUnderlying } from '../src/worker/underlying/mapping';
import { UNDERLYING_TIMING, UnderlyingService } from '../src/worker/underlying/service';
import { zonedTime } from '../src/worker/underlying/session';
import { FakeTokenProvider, addr, liveCore, resetDb, rwaAsset, staticSource, testContext } from './helpers';
import type { Env } from '../src/worker/env';

const NY = 'America/New_York';
const et = (date: string, hhmm: string) => zonedTime(date, hhmm, NY);
const MIN = 60_000;
const H = 3_600_000;

// Normal week, Thanksgiving (Thu 26 Nov 2026 closed), the early close on Fri 27 Nov (13:00), the DST weekend (1 Nov).
const CAL: CalendarDay[] = [
  ...['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-11-02', '2026-11-03', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-30'].map((date) => ({ date, open: '09:30', close: '16:00', sessionOpen: '04:00', sessionClose: '20:00' })),
  { date: '2026-11-27', open: '09:30', close: '13:00', sessionOpen: '04:00', sessionClose: '17:00' },
].sort((a, b) => a.date.localeCompare(b.date));

const bar = (t: number, h: number, l: number): RawBar => ({ t, o: (h + l) / 2, h, l, c: (h + l) / 2, v: 10 });

// ---- On-chain: sampled token price ---------------------------------------------------------

describe('on-chain sample store: the highest and lowest sampled price in the rolling window', () => {
  const T0 = Date.UTC(2026, 9, 27, 14, 0, 0);

  it('reads the extremes with their times; a window edge is inclusive; samples outside it never count', () => {
    const s = new PriceSampleStore();
    s.nominalIntervalMs = 55_000;
    const prices = [100, 101, 99.5, 103, 102, 98, 100.5];
    prices.forEach((p, i) => s.add('M', T0 + i * 55_000, p));
    // 5-minute window ending at the last sample: samples 2..6 (i*55 s ≥ 330 − 300 = 30 s → i ≥ 1).
    const end = T0 + 6 * 55_000;
    const r = s.range('M', end - 5 * MIN, end, end);
    expect(r).toMatchObject({ status: 'complete', high: 103, highAt: T0 + 3 * 55_000, low: 98, lowAt: T0 + 5 * 55_000, observations: 6, source: 'samples', intervalSec: 55, stale: false, reason: null });
    expect(r.coverage).toBeGreaterThanOrEqual(0.97);
    // A window ending exactly on a sample includes it; one starting exactly on a sample includes it.
    expect(s.range('M', T0 + 3 * 55_000, T0 + 5 * 55_000, end).observations).toBe(3);
    // Later samples never leak into an earlier window.
    expect(s.range('M', T0, T0 + 2 * 55_000, end).high).toBe(101);
    // Out-of-order, invalid and non-positive samples are ignored.
    s.add('M', T0, 999);
    s.add('M', end + 1, Number.NaN);
    s.add('M', end + 2, 0);
    expect(s.samples('M')).toHaveLength(7);
  });

  it('withholds the figure on too few samples, calls a missed refresh a partial window and keeps the value out of a sparse one', () => {
    const s = new PriceSampleStore();
    s.add('M', T0, 100);
    expect(s.range('M', T0 - 5 * MIN, T0 + MIN)).toMatchObject({ status: 'unavailable', reason: 'too_few_samples', high: null, low: null, observations: 1 });
    expect(s.range('X', T0 - 5 * MIN, T0)).toMatchObject({ status: 'unavailable', reason: 'too_few_samples', observations: 0, asOf: null });
    const g = new PriceSampleStore();
    // 1-hour window, samples every minute except an 8-minute hole (minutes 20–27): partial, the hole named, the extremes still real.
    for (let i = 0; i <= 60; i++) if (i < 20 || i > 27) g.add('M', T0 + i * MIN, 100 + (i === 10 ? 5 : i === 50 ? -4 : 0));
    const r = g.range('M', T0, T0 + 60 * MIN);
    expect(r).toMatchObject({ status: 'partial', reason: 'sample_gap', high: 105, low: 96, observations: 53 });
    // The sample before the hole stands for 3 minutes of it (SAMPLE_MAX_GAP_MS); the other 6 are unobserved.
    expect(r.coverage).toBeCloseTo((60 - 9 + SAMPLE_MAX_GAP_MS / MIN) / 60, 2);
    // Two samples an hour apart in a 6-hour window: far too sparse to stand for it → withheld (never "high = max of two").
    const sp = new PriceSampleStore();
    sp.add('M', T0, 100);
    sp.add('M', T0 + H, 120);
    expect(sp.range('M', T0 - H, T0 + 5 * H)).toMatchObject({ status: 'unavailable', reason: 'sparse_samples', high: null });
  });

  it('seeds older stored points only (never newer than what it holds) and reports a coarse-seeded window as partial; the newest sample sets freshness', () => {
    const s = new PriceSampleStore();
    s.nominalIntervalMs = 55_000;
    // Six hours of live samples, one a minute…
    for (let i = 0; i <= 360; i++) s.add('M', T0 + i * MIN, 100);
    // …and the stored series: 15-minute buckets for the 18 h before, plus a point newer than the live samples (ignored).
    const coarse: [number, number][] = [];
    for (let t = T0 - 18 * H; t < T0; t += 15 * MIN) coarse.push([t, 100 + (t === T0 - 6 * H ? 7 : 0)]);
    coarse.push([T0 + 3 * MIN, 500]);
    const end = T0 + 360 * MIN;
    expect(s.seed('M', coarse, end)).toBe(72);
    expect(s.samples('M')).toHaveLength(433);
    // The 24-hour window: the extreme in the coarse part is found, but a 15-minute sample stands for 3 minutes only, so
    // the window reads partial with its coverage (6 h fine + 18 h × 3/15) rather than complete.
    const day = s.range('M', end - 24 * H, end);
    expect(day).toMatchObject({ status: 'partial', reason: 'coarse_samples', high: 107, highAt: T0 - 6 * H, low: 100, observations: 433 });
    expect(day.coverage).toBeCloseTo((360 + 72 * (SAMPLE_MAX_GAP_MS / MIN)) / 1440, 2);
    // Fine, complete recent window: complete, fresh.
    expect(s.range('M', end - 5 * MIN, end, end + 30_000)).toMatchObject({ status: 'complete', stale: false, asOf: end });
    // Nothing new for 4 minutes: stale (freshness), while the window itself still reads complete (coverage).
    expect(s.range('M', end - 5 * MIN, end, end + 4 * MIN)).toMatchObject({ status: 'complete', stale: true });
    // Retention: samples older than 24 h 10 min are dropped as new ones arrive.
    s.add('M', T0 + 25 * H, 100);
    expect(s.oldest('M')).toBeGreaterThanOrEqual(T0 + 25 * H - (24 * H + 10 * MIN));
  });
});

// ---- Underlying: 1-minute bars over the window's US sessions -------------------------------------

describe('session spans from the calendar', () => {
  it('pre-market, core and after-hours of each trading day inside the window, clipped; weekends, holidays and early closes from the calendar', () => {
    // Tue 10:13 ET, 1 h back: the last 17 min of pre-market and 43 min of core.
    const t = et('2026-10-27', '10:13');
    const h1 = sessionSpans(CAL, t - H, t);
    expect(h1.map((s) => [s.session, s.from, s.to])).toEqual([
      ['pre_market', t - H, et('2026-10-27', '09:30')],
      ['core', et('2026-10-27', '09:30'), t],
    ]);
    expect(sessionRangeLabel(h1)).toBe('PRE · CORE');
    // 24 h back: Monday core (from 10:13), Monday after-hours, Tuesday pre-market, Tuesday core (to 10:13); nothing overnight.
    const d1 = sessionSpans(CAL, t - 24 * H, t);
    expect(d1.map((s) => `${s.date} ${s.session}`)).toEqual(['2026-10-26 core', '2026-10-26 after_hours', '2026-10-27 pre_market', '2026-10-27 core']);
    expect(d1[0]).toMatchObject({ from: t - 24 * H, to: et('2026-10-26', '16:00') });
    expect(sessionRangeLabel(d1)).toBe('Mon CORE – Tue CORE');
    // Saturday noon: no session in the last 6 h; the last 24 h hold Friday's core (from 12:00) and after-hours.
    const sat = et('2026-10-31', '12:00');
    expect(sessionSpans(CAL, sat - 6 * H, sat)).toEqual([]);
    expect(sessionSpans(CAL, sat - 24 * H, sat).map((s) => s.session)).toEqual(['core', 'after_hours']);
    // Thanksgiving: closed all day; the Friday after closes at 13:00 (after-hours 13:00–17:00).
    const thu = et('2026-11-26', '12:00');
    expect(sessionSpans(CAL, thu - 6 * H, thu)).toEqual([]);
    const fri = et('2026-11-27', '14:00');
    expect(sessionSpans(CAL, fri - 2 * H, fri).map((s) => [s.session, s.from, s.to])).toEqual([
      ['core', fri - 2 * H, et('2026-11-27', '13:00')],
      ['after_hours', et('2026-11-27', '13:00'), fri],
    ]);
    // DST: the Monday after the 1 Nov transition opens at 14:30 UTC (EST), the Friday before at 13:30 UTC (EDT).
    expect(sessionSpans(CAL, Date.UTC(2026, 10, 2, 14, 0), Date.UTC(2026, 10, 2, 15, 0)).map((s) => [s.session, s.from])).toEqual([
      ['pre_market', Date.UTC(2026, 10, 2, 14, 0)],
      ['core', Date.UTC(2026, 10, 2, 14, 30)],
    ]);
    expect(sessionSpans(CAL, Date.UTC(2026, 9, 30, 13, 0), Date.UTC(2026, 9, 30, 14, 0))[1]).toMatchObject({ session: 'core', from: Date.UTC(2026, 9, 30, 13, 30) });
    // No calendar, or an empty window: nothing (never a weekday guess).
    expect(sessionSpans([], t - H, t)).toEqual([]);
    expect(sessionSpans(CAL, t, t)).toEqual([]);
  });
});

describe('bar store: OHLC aggregation, feeds, coverage and freshness', () => {
  const day = '2026-10-27';
  const t = et(day, '10:13');
  const core = et(day, '09:30');
  /** One bar per minute from `from` for `n` minutes: highs 200 + i/10, lows 199 + i/10, with the spikes given. */
  const series = (from: number, n: number, spikes: Record<number, [number, number]> = {}): RawBar[] =>
    Array.from({ length: n }, (_, i) => {
      const sp = spikes[i];
      return bar(from + i * MIN, sp?.[0] ?? 200 + i / 10, sp?.[1] ?? 199 + i / 10);
    });

  it('the window high is the highest bar HIGH and the low the lowest bar LOW (never closes); only bars inside the window’s sessions count', () => {
    const st = new MinuteBarStore();
    // Pre-market 08:00–09:29 with a spike at 08:40; core 09:30–10:12 with the high at 09:45 and the low at 10:00.
    st.add(series(et(day, '08:00'), 90, { 40: [215, 214] }), 'iex');
    st.add(series(core, 43, { 15: [210, 205], 30: [199, 195] }), 'iex');
    // Bars outside any session (03:59 ET and 20:00 ET of the day before) are ignored even when extreme.
    st.add([bar(et(day, '03:59'), 999, 1), bar(et('2026-10-26', '20:00'), 999, 1)], 'iex');
    st.extendCoverage(t - 24 * H, t - MIN);
    const h1 = barsRange(st, t - H, t, sessionSpans(CAL, t - H, t));
    expect(h1).toMatchObject({ status: 'complete', high: 210, highAt: et(day, '09:45'), low: 195, lowAt: et(day, '10:00'), feeds: ['iex'], sessionLabel: 'PRE · CORE', tradingMinutes: 60, observations: 60, reason: null, stale: false, asOf: t - MIN });
    expect(h1.coverage).toBe(1);
    // Six hours back: the pre-market spike at 08:40 is the high now; the 03:59 bar still never counts.
    const h6 = barsRange(st, t - 6 * H, t, sessionSpans(CAL, t - 6 * H, t));
    expect(h6).toMatchObject({ high: 215, highAt: et(day, '08:40'), low: 195, status: 'complete' });
    expect(h6.sessions.map((s) => s.session)).toEqual(['pre_market', 'core']);
    expect(h6.tradingMinutes).toBe(6 * 60); // 04:13 → 10:13, all of it session time
    // 5-minute window: the last five bars (10:08–10:12).
    const m5 = barsRange(st, t - 5 * MIN, t, sessionSpans(CAL, t - 5 * MIN, t));
    expect(m5).toMatchObject({ observations: 5, high: 200 + 42 / 10, low: 199 + 38 / 10 });
  });

  it('a consolidated (SIP) bar replaces the IEX bar of its minute and is never replaced back; the figure names both feeds', () => {
    const st = new MinuteBarStore();
    st.add(series(core, 43, { 15: [210, 205] }), 'iex');
    expect(st.add(series(core, 27, { 15: [210.5, 204.5], 20: [208, 190] }), 'sip')).toBe(27); // up to 09:56 (≥ 16 min old)
    st.add([bar(core + 20 * MIN, 300, 100)], 'iex'); // an IEX bar for a SIP minute: ignored
    st.extendCoverage(core - 6 * H, t - MIN);
    const r = barsRange(st, t - H, t, sessionSpans(CAL, t - H, t));
    expect(r).toMatchObject({ high: 210.5, highAt: et(day, '09:45'), low: 190, lowAt: et(day, '09:50'), feeds: ['sip', 'iex'], status: 'complete' });
    expect(st.bars.get(core + 20 * MIN)).toMatchObject({ feed: 'sip', h: 208 });
    // Invalid bars (non-positive, inverted) are dropped.
    expect(st.add([bar(core, 0, 0), bar(core + MIN, 1, 2)], 'iex')).toBe(0);
  });

  it('coverage is the fetched range, not the bar count: a quiet symbol with no bars is "no trades", an unloaded window is "loading", a half-loaded one is partial', () => {
    const spans = sessionSpans(CAL, t - H, t);
    expect(barsRange(null, t - H, t, spans)).toMatchObject({ status: 'unavailable', reason: 'not_covered', high: null, sessionLabel: 'PRE · CORE', tradingMinutes: 60 });
    const empty = new MinuteBarStore();
    expect(barsRange(empty, t - H, t, spans)).toMatchObject({ status: 'unavailable', reason: 'not_covered', coverage: 0 });
    empty.extendCoverage(t - 24 * H, t - MIN);
    expect(barsRange(empty, t - H, t, spans)).toMatchObject({ status: 'unavailable', reason: 'no_bars', coverage: 1, observations: 0, asOf: t - MIN });
    // Fetched only from 09:48: the 09:13–09:48 part of the window is unobserved → partial (25 of 60 min), the extremes
    // from what was observed; the 09:45 spike lies outside the covered range and is never counted, bar or not.
    const half = new MinuteBarStore();
    half.add(series(core, 43, { 15: [210, 205], 30: [199, 195] }), 'iex');
    half.extendCoverage(t - 25 * MIN, t - MIN);
    const r = barsRange(half, t - H, t, spans);
    expect(r).toMatchObject({ status: 'partial', reason: 'not_covered', high: 200 + 42 / 10, low: 195, observations: 25 });
    expect(r.coverage).toBeCloseTo(25 / 60, 2);
    expect(r.high).not.toBe(210);
    // Two fetched ranges that do not touch never claim the gap between them.
    half.extendCoverage(t - 5 * H, t - 4 * H);
    expect(half.covered).toEqual({ from: t - 5 * H, to: t - 4 * H });
  });

  it('closures: a window with no US session reads closed (weekend, holiday); a window into the last session keeps its values and is not stale once that session is over', () => {
    const sat = et('2026-10-31', '12:00');
    const st = new MinuteBarStore();
    const friCore = et('2026-10-30', '09:30');
    st.add(series(friCore, 390, { 200: [230, 229], 385: [201, 180] }), 'sip'); // 09:30–15:59, with the day's extremes
    st.add(series(et('2026-10-30', '16:00'), 240, { 100: [240, 239] }), 'iex'); // after-hours, spike at 17:40
    st.extendCoverage(sat - 24 * H - 5 * MIN, sat - MIN);
    expect(barsRange(st, sat - 6 * H, sat, sessionSpans(CAL, sat - 6 * H, sat))).toMatchObject({ status: 'unavailable', reason: 'closed', tradingMinutes: 0, sessionLabel: null, high: null });
    const d1 = barsRange(st, sat - 24 * H, sat, sessionSpans(CAL, sat - 24 * H, sat));
    expect(d1).toMatchObject({ status: 'complete', high: 240, highAt: et('2026-10-30', '17:40'), low: 180, sessionLabel: 'CORE · AH', stale: false });
    expect(d1.sessions.map((s) => s.date)).toEqual(['2026-10-30', '2026-10-30']);
    const thu = et('2026-11-26', '15:00');
    expect(barsRange(st, thu - 6 * H, thu, sessionSpans(CAL, thu - 6 * H, thu))).toMatchObject({ status: 'unavailable', reason: 'closed' });
  });

  it('freshness is separate from coverage: a live window whose bars stop arriving is complete-but-stale, never silently current', () => {
    const st = new MinuteBarStore();
    st.add(series(core, 43), 'iex');
    st.extendCoverage(t - 24 * H, t - 6 * MIN); // the refresh stopped six minutes ago
    const r = barsRange(st, t - H, t, sessionSpans(CAL, t - H, t));
    expect(r).toMatchObject({ stale: true, asOf: t - 6 * MIN });
    expect(r.status).toBe('partial'); // the last six minutes of the session are unobserved too
    // Two minutes behind the live edge is normal (the in-progress minute is not served yet).
    st.extendCoverage(t - 24 * H, t - 2 * MIN);
    expect(barsRange(st, t - H, t, sessionSpans(CAL, t - H, t))).toMatchObject({ stale: false, status: 'complete' });
  });

  it('reused ticker: bars dated before the current instrument listed are never attributed to it', () => {
    const st = new MinuteBarStore();
    const listed = et('2026-06-12', '00:00');
    expect(st.add([bar(et('2026-06-11', '15:00'), 12.4, 12.3), bar(et('2026-06-12', '09:30'), 250, 249)], 'iex', listed)).toBe(1);
    expect([...st.bars.keys()]).toEqual([et('2026-06-12', '09:30')]);
  });
});

// ---- Service: fetching bars from Alpaca ------------------------------------------------------------

interface BarScript {
  /** Bars per feed and symbol (bar start ms → [high, low]); the script serves those inside the requested range. */
  iex: Record<string, RawBar[]>;
  sip: Record<string, RawBar[]>;
  sipStatus?: number;
  /** Make the next `times` 1-minute bar requests fail with this status (optionally a Retry-After header). */
  fail?: { status: number; retryAfter?: string; times: number };
}

function scriptedAlpaca(script: BarScript, calls: string[], now: () => number) {
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    const h = new Headers(init?.headers);
    if (h.get('APCA-API-KEY-ID') !== 'k-SECRET' || h.get('APCA-API-SECRET-KEY') !== 's-SECRET') return new Response('{"message":"forbidden"}', { status: 401 });
    const u = new URL(url);
    if (u.pathname === '/v2/clock') return Response.json({ timestamp: new Date(now()).toISOString(), is_open: true });
    if (u.pathname === '/v2/calendar') return Response.json(CAL.map((d) => ({ date: d.date, open: d.open, close: d.close, session_open: d.sessionOpen.replace(':', ''), session_close: d.sessionClose.replace(':', '') })));
    if (u.pathname.startsWith('/v2/assets/')) {
      const sym = decodeURIComponent(u.pathname.slice('/v2/assets/'.length));
      return Response.json({ symbol: sym, name: sym === 'NFLX' ? 'Completely Different Holdings' : `${sym} Inc`, exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' });
    }
    if (u.pathname === '/v2/stocks/snapshots') {
      const syms = (u.searchParams.get('symbols') ?? '').split(',');
      return Response.json(Object.fromEntries(syms.map((s) => [s, { latestQuote: { t: new Date(now() - 5_000).toISOString(), bp: 200, ap: 200.2, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: null }])));
    }
    if (u.pathname === '/v2/stocks/quotes/latest') return new Response('{"message":"forbidden"}', { status: 403 });
    if (u.pathname === '/v1/corporate-actions') return Response.json({ corporate_actions: {}, next_page_token: null });
    if (u.pathname === '/v2/stocks/bars') {
      const feed = u.searchParams.get('feed') as 'iex' | 'sip';
      const start = Date.parse(u.searchParams.get('start')!);
      const end = Date.parse(u.searchParams.get('end')!);
      // The Basic plan: SIP data newer than 15 minutes is not allowed.
      if (feed === 'sip' && (script.sipStatus || end > now() - 15 * MIN)) return new Response('{"message":"subscription does not permit querying recent SIP data"}', { status: script.sipStatus ?? 403 });
      if (u.searchParams.get('timeframe') === '1Day') return Response.json({ bars: {}, next_page_token: null });
      if (script.fail && script.fail.times > 0) {
        script.fail.times--;
        return new Response('{"message":"upstream trouble"}', { status: script.fail.status, headers: script.fail.retryAfter ? { 'retry-after': script.fail.retryAfter } : {} });
      }
      const syms = (u.searchParams.get('symbols') ?? '').split(',');
      const bars: Record<string, unknown[]> = {};
      for (const s of syms) {
        const mine = (script[feed][s] ?? []).filter((b) => b.t >= start && b.t <= end).map((b) => ({ t: new Date(b.t).toISOString(), o: b.o, h: b.h, l: b.l, c: b.c, v: b.v }));
        if (mine.length > 0) bars[s] = mine;
      }
      return Response.json({ bars, next_page_token: null });
    }
    return new Response('not found', { status: 404 });
  };
  const http = createHttpClient(silentLogger, fetchFn, async () => undefined);
  return new AlpacaClient({ http, log: silentLogger, now, credentials: { keyId: 'k-SECRET', secretKey: 's-SECRET' }, fetchFn });
}

const minuteBars = (from: number, n: number, spikes: Record<number, [number, number]> = {}): RawBar[] =>
  Array.from({ length: n }, (_, i) => {
    const sp = spikes[i];
    return bar(from + i * MIN, sp?.[0] ?? 200 + i / 10, sp?.[1] ?? 199 + i / 10);
  });

const mapping = (symbol: string, name = `${symbol} Inc`) => mapUnderlying({ mint: addr(`${symbol}-mint`), symbol, name, issuer_id: 'backpack', asset_type: 'stock', underlying_symbol: symbol, underlying_name: name, isin: null, metadata_json: JSON.stringify({ exchange: 'US' }) });

describe('underlying service: minute bars from Alpaca', () => {
  it('backfills 24 h on first interest (IEX, plus the consolidated tape up to 16 min ago), extends IEX once a minute and SIP every five during a session, and serves the window high / low with sessions and feeds', async () => {
    let t = et('2026-10-27', '10:13');
    const now = () => t;
    const calls: string[] = [];
    const core = et('2026-10-27', '09:30');
    const script: BarScript = {
      iex: { TTWO: [...minuteBars(et('2026-10-27', '08:00'), 90), ...minuteBars(core, 43, { 15: [210, 205], 30: [199, 195] })] },
      sip: { TTWO: minuteBars(core, 27, { 15: [210.5, 204.5] }) }, // consolidated: the 09:45 high is a little higher on the tape
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, calls, now), log: silentLogger, now, skipProbe: true });
    const TTWO = mapping('TTWO');
    const NFLX = mapping('NFLX', 'Netflix, Inc.');
    // Interest as the LiveMarket object registers it for every mapped asset (long-lived), not a page's 45 s.
    await svc.request([TTWO, NFLX], { wait: true, ttlMs: 3_600_000 });
    await svc.refreshNow();
    const barCalls = () => calls.filter((u) => u.includes('/v2/stocks/bars') && u.includes('timeframe=1Min')).map((u) => new URL(u));
    // One IEX backfill call for both symbols (≤ 8 per call), one SIP call ending ≥ 16 min ago; keys only in headers.
    expect(barCalls().map((u) => u.searchParams.get('feed'))).toEqual(['iex', 'sip']);
    expect(barCalls()[0]!.searchParams.get('symbols')).toBe('TTWO,NFLX');
    expect(Date.parse(barCalls()[1]!.searchParams.get('end')!)).toBe(t - UNDERLYING_TIMING.sipDelayMs);
    expect(Date.parse(barCalls()[0]!.searchParams.get('start')!)).toBe(t - UNDERLYING_TIMING.barsBackfillMs);
    expect(calls.join('\n')).not.toContain('SECRET');
    expect(svc.capabilities.barsSip).toBe(true);
    const ctx = svc.rangeContext('1h', t);
    const r = svc.range(TTWO, ctx)!;
    expect(r).toMatchObject({ status: 'complete', high: 210.5, highAt: et('2026-10-27', '09:45'), low: 195, lowAt: et('2026-10-27', '10:00'), feeds: ['sip', 'iex'], sessionLabel: 'PRE · CORE', tradingMinutes: 60, stale: false, asOf: et('2026-10-27', '10:13') });
    expect(r.window).toEqual({ start: t - H, end: t });
    // 24 h: Monday's sessions are in the window; nothing traded then (no bars), the covered range says so and the figure stands.
    expect(svc.range(TTWO, svc.rangeContext('24h', t))).toMatchObject({ status: 'complete', sessionLabel: 'Mon CORE – Tue CORE', high: 210.5, low: 195 });
    // A symbol whose name contradicts the issuer is withheld, exactly like its reference; a quiet symbol with bars loaded but none in the window is "no trades".
    expect(svc.range(NFLX, ctx)).toMatchObject({ status: 'unavailable', reason: 'symbol_unverified', high: null });
    // Within the minute: no new bar call. After it: one incremental IEX call from 3 min before the covered edge; SIP only after 5 min.
    const n = barCalls().length;
    t += 30_000;
    await svc.tick();
    expect(barCalls()).toHaveLength(n);
    t += 31_000;
    await svc.tick();
    expect(barCalls()).toHaveLength(n + 1);
    const inc = barCalls()[n]!;
    expect(inc.searchParams.get('feed')).toBe('iex');
    expect(Date.parse(inc.searchParams.get('start')!)).toBe(et('2026-10-27', '10:13') - UNDERLYING_TIMING.barsOverlapMs);
    expect(svc.range(TTWO, svc.rangeContext('1h', t))).toMatchObject({ status: 'complete', asOf: et('2026-10-27', '10:14') });
    for (let i = 0; i < 5; i++) {
      t += 60_000;
      await svc.tick();
    }
    expect(barCalls().filter((u) => u.searchParams.get('feed') === 'sip')).toHaveLength(2);
    expect(barCalls().filter((u) => u.searchParams.get('feed') === 'iex').length).toBeGreaterThanOrEqual(6);
    expect(svc.diagnostics(['TTWO'], t).symbols[0]!.bars).toMatchObject({ coveredTo: Math.floor(t / MIN) * MIN });
  });

  it('closed market: one backfill, then no bar request at all; a window without a session reads closed, one into Friday keeps Friday’s extremes; SIP not entitled → IEX only', async () => {
    let t = et('2026-10-31', '12:00'); // Saturday
    const now = () => t;
    const calls: string[] = [];
    const fri = et('2026-10-30', '09:30');
    const script: BarScript = { iex: { TTWO: minuteBars(fri, 390, { 300: [260, 259], 380: [201, 180] }) }, sip: {}, sipStatus: 403 };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, calls, now), log: silentLogger, now, skipProbe: true });
    const TTWO = mapping('TTWO');
    await svc.request([TTWO], { wait: true, ttlMs: 3_600_000 });
    await svc.refreshNow();
    const barCalls = () => calls.filter((u) => u.includes('/v2/stocks/bars') && u.includes('timeframe=1Min'));
    // The IEX backfill and ONE consolidated-tape check (the daily-bar path had already seen a denial; minute bars are
    // checked once per object start, then hourly in sessions, never on every pass).
    expect(barCalls()).toHaveLength(2);
    expect(barCalls()[0]).toContain('feed=iex');
    expect(barCalls()[1]).toContain('feed=sip');
    expect(svc.capabilities.barsSip).toBe(false);
    expect(svc.range(TTWO, svc.rangeContext('6h', t))).toMatchObject({ status: 'unavailable', reason: 'closed', tradingMinutes: 0 });
    expect(svc.range(TTWO, svc.rangeContext('24h', t))).toMatchObject({ status: 'complete', high: 260, highAt: et('2026-10-30', '14:30'), low: 180, feeds: ['iex'], sessionLabel: 'CORE · AH', stale: false });
    for (let i = 0; i < 120; i++) {
      t += 5_000;
      await svc.tick();
    }
    expect(barCalls()).toHaveLength(2);
    // Unmapped / not configured.
    const priv = mapUnderlying({ mint: addr('p'), symbol: 'OPENAI', name: 'OpenAI', issuer_id: 'prestocks', asset_type: 'private_equity', underlying_symbol: null, underlying_name: 'OpenAI', isin: null, metadata_json: null });
    expect(svc.range(priv, svc.rangeContext('1h', t))).toBeNull();
    const none = new UnderlyingService({ client: null, log: silentLogger, now, skipProbe: true });
    expect(none.range(TTWO, none.rangeContext('1h', t))).toMatchObject({ status: 'unavailable', reason: 'not_configured' });
  });
});

// ---- API and card ------------------------------------------------------------------------

describe('API: the ranges field', () => {
  beforeEach(resetDb);

  it('every listed asset carries the timeframe’s on-chain range from the sampled token price; the underlying half comes from the service, null for an unmapped asset', async () => {
    const TTWO = addr('TTWO-rng');
    const OPENAI = addr('OPENAI-rng');
    const ctx = testContext({
      sources: [
        staticSource('rwa:issuer', 'first_party', [
          rwaAsset(TTWO, 'TTWO', { issuerId: 'backpack', issuerName: 'Backpack Securities', underlyingSymbol: 'TTWO', underlyingName: 'Take-Two Interactive Software, Inc.', metadata: { exchange: 'US' } }),
          rwaAsset(OPENAI, 'OPENAI', { issuerId: 'prestocks', issuerName: 'PreStocks', assetType: 'private_equity', underlyingSymbol: null, underlyingName: 'OpenAI' }),
        ]),
      ],
    });
    await syncRwaSources(ctx);
    let t = et('2026-10-27', '10:13');
    const now = () => t;
    const tokens = new FakeTokenProvider();
    const core = liveCore({ now, tokens });
    const script: BarScript = { iex: { TTWO: minuteBars(et('2026-10-27', '09:30'), 43, { 15: [210, 205] }) }, sip: {}, sipStatus: 403 };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], now), log: silentLogger, now, skipProbe: true });
    const live: LiveService = {
      async request(req: LiveRequest): Promise<LiveResponse> {
        const res = await core.request(req);
        if (req.underlying?.length) {
          await svc.request(req.underlying, { wait: true });
          await svc.refreshNow();
          res.underlying = Object.fromEntries(req.underlying.map((m) => [m.mint, svc.view(m, { price: 204.41, at: t }, t)]));
          if (req.ranges && res.ranges) {
            const rc = svc.rangeContext(req.tf, res.now);
            for (const m of req.underlying) res.ranges[m.mint]!.underlying = svc.range(m, rc);
          }
        }
        return res;
      },
    };
    // Three token refreshes a minute apart: three price samples per token (204, 206, 203).
    for (const p of [204, 206, 203]) {
      tokens.set(TTWO, { '1h': 1, '24h': 1 }, p);
      tokens.set(OPENAI, { '1h': 1, '24h': 1 }, p);
      await core.refreshTokens([TTWO, OPENAI]);
      t += 60_000;
    }
    const app = createApp({ live: () => live });
    const res = await app.request('/api/assets?timeframe=5m&markets=all', {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as AssetListResponse;
    const ttwo = body.items.find((a) => a.mint === TTWO)!;
    expect(ttwo.ranges?.onchain).toMatchObject({ source: 'samples', high: 206, low: 203, observations: 3 });
    expect(ttwo.ranges!.onchain.window).toEqual({ start: t - 5 * MIN, end: t });
    expect(['complete', 'partial']).toContain(ttwo.ranges!.onchain.status);
    // 10:11–10:16: the bars at 10:11 and 10:12 (the script ends there); the covered range reaches the live edge.
    expect(ttwo.ranges?.underlying).toMatchObject({ source: 'bars', status: 'complete', sessionLabel: 'CORE', observations: 2, high: 200 + 42 / 10, low: 199 + 41 / 10 });
    const openai = body.items.find((a) => a.mint === OPENAI)!;
    expect(openai.ranges?.onchain).toMatchObject({ high: 206, low: 203 });
    expect(openai.ranges?.underlying).toBeNull();
    // The 1-hour window on the same assets: the market half now holds the 09:45 spike.
    const h1 = (await (await app.request(`/api/assets/${TTWO}?timeframe=1h`, {}, env)).json()) as { asset: AssetListResponse['items'][number] };
    expect(h1.asset.ranges?.underlying).toMatchObject({ status: 'complete', high: 210, low: 199, sessionLabel: 'PRE · CORE' });
    expect(h1.asset.ranges?.onchain).toMatchObject({ observations: 3 });
  });

  it('the ranking pass never computes ranges; a detail response carries them', async () => {
    const core = liveCore();
    const res = await core.request({ tf: '1h', tokens: [addr('x')], assets: [], mode: 'visible' });
    expect(res.ranges).toBeUndefined();
    const withRanges = await core.request({ tf: '1h', tokens: [addr('x')], assets: [], mode: 'visible', ranges: true });
    expect(withRanges.ranges?.[addr('x')]).toMatchObject({ onchain: { status: 'unavailable', reason: 'too_few_samples' }, underlying: null });
  });
});

describe('card lines: the on-chain pair under the token figures, the market pair under the underlying reference', () => {
  const now = et('2026-10-27', '10:13');
  const u: UnderlyingView = { symbol: 'TTWO', name: 'Take-Two', type: 'equity', market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'core', sessionLabel: 'NASDAQ · CORE', sessionDate: '2026-10-27', reference: null, divergence: null, unavailable: null, provenance: 'backpack:exchange=US' };
  const on = (over: Partial<OnchainRangeView> = {}): OnchainRangeView => ({ source: 'samples', intervalSec: 55, window: { start: now - H, end: now }, high: 208.9, low: 207.1, highAt: now - 30 * MIN, lowAt: now - 10 * MIN, status: 'complete', coverage: 1, observations: 65, asOf: now - 20_000, stale: false, reason: null, ...over });
  const under = (over: Partial<UnderlyingRangeView> = {}): UnderlyingRangeView => ({ source: 'bars', feeds: ['sip', 'iex'], sessions: [{ date: '2026-10-27', session: 'core', from: now - H, to: now }], sessionLabel: 'CORE', tradingMinutes: 60, window: { start: now - H, end: now }, high: 208.7, low: 207.3, highAt: now - 25 * MIN, lowAt: now - 5 * MIN, status: 'complete', coverage: 1, observations: 58, asOf: now - MIN, stale: false, reason: null, ...over });
  const render = (ranges: { onchain: OnchainRangeView; underlying: UnderlyingRangeView | null } | null, tf: '5m' | '1h' | '24h' = '1h', uu = u) =>
    renderToStaticMarkup(createElement('dl', null, createElement(OnchainRangeLine, { range: ranges?.onchain, timeframe: tf, providerLabel: 'Jupiter', now }), createElement(MarketRangeLine, { range: ranges?.underlying, timeframe: tf, underlying: uu, now })));
  const pair = (high: string, low: string) => `<span class="hl-k hl-high">H</span><span class="hl-v">${high}</span><span class="hl-k hl-low">L</span><span class="hl-v">${low}</span>`;

  it('shows both pairs as H / L with the timeframe, the market and its session, and explains source and coverage in the tooltips', () => {
    const html = render({ onchain: on(), underlying: under() });
    expect(html).toContain('<div class="hl hl-onchain"><dt title="On-chain high / low over the last 1H');
    expect(html).toContain('>1H on-chain<span class="range-mark"');
    expect(html).toContain('<span class="range-mark" title="Sampled: the highest and lowest Jupiter token prices Solume sampled, about every 55 s');
    expect(html).toMatch(/class="range-mark"[^>]*>SAMPLED</);
    expect(html).toContain('<div class="hl hl-market"><dt title="NASDAQ high / low over the last 1H');
    expect(html).toContain('>1H NASDAQ<span class="range-session">CORE</span>');
    expect(html).toContain(`<dd class="num hl-pair" title="On-chain high / low over the last 1H`);
    expect(html).toContain(pair('$208.90', '$207.10'));
    expect(html).toContain(pair('$208.70', '$207.30'));
    expect(html.match(/class="hl-k hl-high"/g)).toHaveLength(2);
    expect(html).toContain('about every 55 s (65 samples)');
    expect(html).toContain('Sampled, not trade-by-trade candles');
    expect(html).toContain('consolidated tape (SIP, 15 min delayed) and IEX (one exchange, real time)');
    expect(html).toContain('Sessions in the window: Tue CORE (60 min of trading)');
    expect(html).not.toContain('is-stale');
    expect(html).not.toContain('range-tag');
    expect(render({ onchain: on(), underlying: under() }, '24h')).toContain('>24H on-chain<span');
  });

  it('partial windows carry ≈ and their coverage; stale figures are marked; withheld ones read — with the reason', () => {
    const partial = render({ onchain: on({ status: 'partial', coverage: 0.62, reason: 'coarse_samples' }), underlying: under({ status: 'partial', coverage: 0.5, reason: 'not_covered', stale: true }) });
    expect(partial).toContain('<span class="range-approx">≈</span><span class="hl-k hl-high">H</span><span class="hl-v">$208.90</span>');
    expect(partial).toContain('<span class="range-tag">partial 62%</span>');
    expect(partial).toContain('<span class="range-tag">partial 50%</span>');
    expect(partial).toContain('coarse stored series');
    expect(partial).toContain('class="num hl-pair is-stale"');
    expect(partial).toContain('stale: the bar refresh is late or failing');
    const closed = render({ onchain: on({ status: 'unavailable', reason: 'too_few_samples', high: null, low: null, observations: 1 }), underlying: under({ status: 'unavailable', reason: 'closed', high: null, low: null, tradingMinutes: 0, sessions: [], sessionLabel: null, feeds: [] }) });
    expect(closed).toContain('—<span class="range-tag">Too few samples</span>');
    expect(closed).toContain('—<span class="range-tag">Closed</span>');
    expect(closed).toContain('No US trading session falls inside the last 1H');
    expect(closed).not.toContain('range-session');
    expect(closed).not.toContain('$2');
  });

  it('an asset without a priced underlying shows — for the market pair with the mapping’s reason; an older response without ranges shows — for both', () => {
    const priv: UnderlyingView = { ...u, symbol: null, marketLabel: null, type: 'private', unavailable: 'private' };
    const html = render({ onchain: on(), underlying: null }, '1h', priv);
    expect(html).toContain('>1H Underlying</dt>');
    expect(html).toContain('Private / pre-IPO: no listed underlying');
    expect(html).toContain('$208.90');
    const none = render(null);
    expect(none.match(/>—</g)).toHaveLength(2);
  });
});

// ---- Pre-deployment fixes: backoff, SIP re-probe, not tracked, diagnostics, the OHLCV probe -----------------

describe('bar refresh resilience', () => {
  const core = et('2026-10-27', '09:30');
  const script = (): BarScript => ({ iex: { TTWO: minuteBars(core, 43, { 15: [210, 205] }) }, sip: {}, sipStatus: 403 });

  it('a failed bar request (5xx) backs the bar refresh off for 30 s, then 60 s, with no repeated cold-start backfill meanwhile; a 429 waits out Retry-After', async () => {
    let t = et('2026-10-27', '10:13');
    const now = () => t;
    const calls: string[] = [];
    const sc = script();
    sc.fail = { status: 500, times: 2 }; // the client retries a 5xx once: both attempts fail
    const svc = new UnderlyingService({ client: scriptedAlpaca(sc, calls, now), log: silentLogger, now, skipProbe: true });
    const TTWO = mapping('TTWO');
    await svc.request([TTWO], { wait: true, ttlMs: 3_600_000 });
    await svc.refreshNow();
    const barCalls = () => calls.filter((u) => u.includes('/v2/stocks/bars') && u.includes('timeframe=1Min'));
    expect(barCalls()).toHaveLength(2); // one request, one retry
    const d1 = svc.diagnostics([], t);
    expect(d1.barsError?.message).toContain('500');
    expect(d1.bars).toMatchObject({ failures: 1, symbols: 0, bars: 0 });
    expect(d1.bars.backoffUntil).toBe(t + UNDERLYING_TIMING.barsBackoffMs);
    expect(svc.range(TTWO, svc.rangeContext('1h', t))).toMatchObject({ status: 'unavailable', reason: 'not_covered' });
    // The references were refreshed as usual: the bar failure never reached them.
    expect(svc.view(TTWO, { price: 200, at: t }, t).reference).toMatchObject({ kind: 'quote_mid' });
    // Within the backoff, the next refresh (20 s cadence) makes no bar request at all — no repeated backfill.
    t += 20_000;
    await svc.tick();
    expect(barCalls()).toHaveLength(2);
    // The refresh after it (40 s, past the 30 s backoff): the backfill runs and succeeds; the failure count resets.
    t += 20_000;
    await svc.tick();
    expect(barCalls()).toHaveLength(4); // the IEX backfill and the one consolidated-tape check (denied)
    expect(svc.diagnostics([], t).bars).toMatchObject({ failures: 0, symbols: 1 });
    expect(svc.range(TTWO, svc.rangeContext('1h', t))).toMatchObject({ status: 'complete', high: 210 });
    // A 429 with Retry-After: 120 on the next incremental fetch pauses bar requests for those 120 s (not just 30).
    t += 61_000;
    sc.fail = { status: 429, retryAfter: '120', times: 1 };
    await svc.tick();
    expect(barCalls()).toHaveLength(5);
    const d2 = svc.diagnostics([], t);
    expect(d2.bars.backoffUntil).toBe(t + 120_000);
    expect(d2.barsError?.message).toMatch(/rate limited/);
    for (let i = 0; i < 5; i++) {
      t += 20_000;
      await svc.tick();
    }
    expect(barCalls()).toHaveLength(5);
    t += 21_000; // 121 s after the 429
    await svc.tick();
    expect(barCalls()).toHaveLength(6);
    // Consecutive failures double the backoff to 60 s and never beyond; a pass that sends nothing (the one-minute
    // extension is not due yet) neither fails nor resets the count.
    sc.fail = { status: 503, times: 20 };
    t += 61_000;
    await svc.tick();
    const f1 = svc.diagnostics([], t).bars;
    expect(f1.failures).toBe(1);
    expect(f1.backoffUntil).toBe(t + 30_000);
    t += 31_000;
    await svc.tick();
    expect(svc.diagnostics([], t).bars).toMatchObject({ failures: 1, backoffUntil: f1.backoffUntil });
    t += 30_000; // 61 s after the failed extension: retried, fails again
    await svc.tick();
    const f2 = svc.diagnostics([], t).bars;
    expect(f2).toMatchObject({ failures: 2 });
    expect(f2.backoffUntil).toBe(t + 60_000);
    t += 61_000;
    await svc.tick();
    expect(svc.diagnostics([], t).bars).toMatchObject({ failures: 3, backoffUntil: t + 60_000 });
    // Through all of it the loaded bars kept serving (coverage honest about the unobserved tail, never blanked).
    expect(svc.range(TTWO, svc.rangeContext('1h', t))?.high).toBe(210);
  });

  it('a SIP denial switches the consolidated tape off and re-checks it once an hour (one call), not on every pass; a later entitlement is picked up', async () => {
    let t = et('2026-10-27', '10:13');
    const now = () => t;
    const calls: string[] = [];
    const sc = script();
    const svc = new UnderlyingService({ client: scriptedAlpaca(sc, calls, now), log: silentLogger, now, skipProbe: true });
    const TTWO = mapping('TTWO');
    await svc.request([TTWO], { wait: true, ttlMs: 10 * 3_600_000 });
    await svc.refreshNow();
    const sipCalls = () => calls.filter((u) => u.includes('/v2/stocks/bars') && u.includes('timeframe=1Min') && u.includes('feed=sip'));
    expect(sipCalls()).toHaveLength(1); // the backfill's attempt learnt the denial
    expect(svc.capabilities.barsSip).toBe(false);
    expect(svc.diagnostics([], t).bars).toMatchObject({ sipDeniedAt: t, sipCheckedAt: t });
    // 59 minutes of session ticks: IEX keeps being extended, SIP is never asked again.
    for (let i = 0; i < 59; i++) {
      t += 60_000;
      await svc.tick();
    }
    expect(sipCalls()).toHaveLength(1);
    expect(svc.range(TTWO, svc.rangeContext('1h', t))).toMatchObject({ feeds: ['iex'] });
    // The hourly re-check: one call (a denial answers on the first backfill-sized call); still denied → quiet for another hour.
    t += 60_000;
    await svc.tick();
    expect(sipCalls()).toHaveLength(2);
    expect(new URL(sipCalls()[1]!).searchParams.get('symbols')).toBe('TTWO');
    expect(Date.parse(new URL(sipCalls()[1]!).searchParams.get('end')!)).toBe(t - UNDERLYING_TIMING.sipDelayMs);
    expect(svc.capabilities.barsSip).toBe(false);
    for (let i = 0; i < 59; i++) {
      t += 60_000;
      await svc.tick();
    }
    expect(sipCalls()).toHaveLength(2);
    // The account gains the entitlement: the next hourly check restores SIP, which is then fetched every 5 minutes again.
    sc.sipStatus = undefined;
    sc.sip.TTWO = minuteBars(core, 100, { 15: [210.5, 204.5] });
    t += 60_000;
    await svc.tick();
    expect(sipCalls()).toHaveLength(3);
    expect(svc.capabilities.barsSip).toBe(true);
    expect(svc.diagnostics([], t).bars.sipDeniedAt).toBeNull();
    for (let i = 0; i < 10; i++) {
      t += 60_000;
      await svc.tick();
    }
    expect(sipCalls()).toHaveLength(5);
    expect(svc.range(TTWO, svc.rangeContext('6h', t))?.feeds).toContain('sip');
  });

  it('a mapped symbol the service was never asked to track reads "not tracked"; one registered but not loaded yet reads "loading"', async () => {
    const t = et('2026-10-27', '10:13');
    const sc = script();
    const svc = new UnderlyingService({ client: scriptedAlpaca(sc, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    const TTWO = mapping('TTWO');
    const MSFT = mapping('MSFT');
    await svc.request([TTWO], { wait: true });
    await svc.refreshNow();
    expect(svc.range(TTWO, svc.rangeContext('1h', t))?.status).toBe('complete');
    expect(svc.range(MSFT, svc.rangeContext('1h', t))).toMatchObject({ status: 'unavailable', reason: 'not_tracked' });
    // Registered, but its backfill failed: loading, not "not tracked".
    sc.fail = { status: 500, times: 20 };
    await svc.request([MSFT], { wait: true });
    await svc.refreshNow();
    expect(svc.range(MSFT, svc.rangeContext('1h', t))).toMatchObject({ status: 'unavailable', reason: 'not_covered' });
    expect(svc.diagnostics([], t).bars).toMatchObject({ symbols: 1 });
  });
});

describe('diagnostics counts', () => {
  it('the sample store reports tokens and samples held; nothing is written for it', () => {
    const s = new PriceSampleStore();
    expect(s.count()).toBe(0);
    for (let i = 0; i < 5; i++) s.add('A', 1_000 + i * 60_000, 100);
    s.add('B', 1_000, 1);
    expect(s.size()).toBe(2);
    expect(s.count()).toBe(6);
  });
});

describe('Meteora OHLCV diagnostic probe (read-only)', () => {
  const requested = { base: 'https://dlmm.datapi.meteora.ag', address: addr('pool'), timeframe: '5m' as const, start: 1_792_654_500, end: 1_792_676_100 };
  const listed = { baseMint: addr('TTWO'), quoteMint: addr('USDC'), basePriceUsd: 205, quotePriceUsd: 1, listedAt: 1 };
  const candles = (n: number, price: number, from = requested.start) => Array.from({ length: n }, (_, i) => ({ timestamp: from + i * 300, timestamp_str: 'x', open: price, high: price * 1.01, low: price * 0.99, close: price, volume: 10 }));

  it('summarises shape, spacing, whether the time range was honoured and whether prices read as USD or quote units', () => {
    const full = summarizeOhlcv({ start_time: requested.start, end_time: requested.end, timeframe: '5m', data: candles(73, 205) }, requested, listed);
    expect(full).toMatchObject({ status: 'ok', candles: 73, spacingS: 300, rangeHonoured: true, invalid: 0, units: { guess: 'usd' } });
    expect(full.fields).toEqual(['timestamp', 'timestamp_str', 'open', 'high', 'low', 'close', 'volume']);
    expect(full.sample).toHaveLength(4);
    expect(full.units?.closeOverBaseUsd).toBe(1);
    // Only the newest ten candles, whatever the range asked: the range was not honoured.
    const tail = summarizeOhlcv({ data: candles(10, 205, requested.end - 9 * 300) }, requested, listed);
    expect(tail).toMatchObject({ status: 'ok', candles: 10, rangeHonoured: false });
    // A SOL-quoted pool priced in SOL per token: the close matches base / quote, not USD.
    const sol = summarizeOhlcv({ data: candles(5, 205 / 180) }, requested, { ...listed, quotePriceUsd: 180 });
    expect(sol.units).toMatchObject({ guess: 'quote_per_base' });
    expect(sol.units?.closeOverBasePerQuote).toBeCloseTo(1, 6);
    expect(summarizeOhlcv({ data: candles(5, 3) }, requested, listed).units?.guess).toBe('unknown');
    expect(summarizeOhlcv({ data: candles(5, 3) }, requested, null).units).toBeNull();
    // Shapes that cannot be used are reported, never thrown.
    expect(summarizeOhlcv(null, requested, listed).status).toBe('not_found');
    expect(summarizeOhlcv({ data: [] }, requested, listed).status).toBe('empty');
    expect(summarizeOhlcv({ candles: [] }, requested, listed)).toMatchObject({ status: 'unexpected_shape', fields: ['candles'] });
    expect(summarizeOhlcv({ data: [{ t: 1, o: 1 }] }, requested, listed).status).toBe('unexpected_shape');
    const bad = summarizeOhlcv({ data: [...candles(3, 205), { timestamp: requested.start + 900, open: 1, high: 1, low: 2, close: 1 }, { timestamp: requested.start + 1200, open: 0, high: 0, low: 0, close: 0 }] }, requested, listed);
    expect(bad.invalid).toBe(2);
  });

  it('one call, no retries; a transport or HTTP failure is a result, not an exception', async () => {
    const calls: string[] = [];
    const http = createHttpClient(silentLogger, async (url) => {
      calls.push(url);
      return new Response('boom', { status: 503 });
    }, async () => undefined);
    const r = await probeMeteoraOhlcv(http, 'https://dlmm.datapi.meteora.ag', addr('pool'), '5m', requested.start * 1000, requested.end * 1000, null);
    expect(r.status).toBe('error');
    expect(r.error).toContain('503');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBe(`https://dlmm.datapi.meteora.ag/pools/${addr('pool')}/ohlcv?timeframe=5m&start_time=${requested.start}&end_time=${requested.end}`);
  });

  it('the probe route is owner-only and validates its input before touching the live object', async () => {
    const app = createApp({ live: () => liveCore() });
    expect((await app.request('/api/live/meteora-ohlcv?pool=x', {}, env)).status).toBe(404);
    const withToken = { ...env, ADMIN_TOKEN: 'admin-SECRET-3' } as unknown as Env;
    expect((await app.request('/api/live/meteora-ohlcv?pool=x', {}, withToken)).status).toBe(401);
    const auth = { headers: { authorization: 'Bearer admin-SECRET-3' } };
    expect((await app.request('/api/live/meteora-ohlcv?pool=not-an-address', auth, withToken)).status).toBe(400);
    expect((await app.request(`/api/live/meteora-ohlcv?pool=${addr('pool')}&timeframe=7m`, auth, withToken)).status).toBe(400);
  });
});
