/**
 * Underlying Market Intelligence v1: mapping by exact mint, the reference-price
 * hierarchy, session classification (holidays, early closes, DST, weekend,
 * overnight), divergence, corporate-action protection, provider outages, the
 * D1 research snapshots (idempotent, 90-day cleanup) and secret handling.
 */
import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AssetListResponse } from '../src/shared/api-types';
import { CLOSE_RISK_BANDS, DIVERGENCE_MAX_GAP_MS, DIVERGENCE_TOOLTIP, LIVE_RISK_BANDS, RISK_TOOLTIP, divergenceBasis, divergenceKind, divergencePct, divergenceRisk, sessionLabel, type UnderlyingView } from '../src/shared/underlying';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UnderlyingBlock } from '../src/frontend/components/Underlying';
import { createApp } from '../src/worker/api/app';
import { underlyingFallback, type LiveService } from '../src/worker/api/live-view';
import { loadConfig } from '../src/worker/config';
import type { Env } from '../src/worker/env';
import { runJob } from '../src/worker/jobs/runner';
import { createHttpClient } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import type { LiveRequest, LiveResponse } from '../src/worker/live/core';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { AlpacaClient, type CalendarDay } from '../src/worker/underlying/alpaca';
import { buildResearchRows } from '../src/worker/underlying/capture';
import { allMarketStatus, exchangeStatus, EXCHANGES } from '../src/worker/underlying/exchanges';
import { mapUnderlying, mappingCoverage, withinListing } from '../src/worker/underlying/mapping';
import { QUALITY, quoteMidpoint, selectReference, type LastClose } from '../src/worker/underlying/reference';
import { bucketOf, pruneResearch, researchStats, storeResearch, type ResearchRow } from '../src/worker/underlying/research';
import { namesAgree, UNDERLYING_TIMING, UnderlyingService } from '../src/worker/underlying/service';
import { classifyUsSession, zonedParts, zonedTime } from '../src/worker/underlying/session';
import { USDC, WSOL, addr, dexApis, liveCore, meteoraPoolJson, resetDb, rwaAsset, staticSource, testContext } from './helpers';

const NY = 'America/New_York';
const et = (date: string, hhmm: string) => zonedTime(date, hhmm, NY);

// A representative Alpaca calendar: a normal week, Thanksgiving (Thu 26 Nov 2026 closed), the early close on
// Fri 27 Nov (13:00), and the DST transition weekend (Sun 1 Nov 2026).
const CAL: CalendarDay[] = [
  ...['2026-10-26', '2026-10-27', '2026-10-28', '2026-10-29', '2026-10-30', '2026-11-02', '2026-11-03', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-30'].map((date) => ({ date, open: '09:30', close: '16:00', sessionOpen: '04:00', sessionClose: '20:00' })),
  { date: '2026-11-27', open: '09:30', close: '13:00', sessionOpen: '04:00', sessionClose: '17:00' },
].sort((a, b) => a.date.localeCompare(b.date));

const base = (over: Partial<Parameters<typeof mapUnderlying>[0]> = {}) => ({
  mint: addr('TTWO-mint'),
  symbol: 'TTWO',
  name: 'Take-Two Interactive Software, Inc. - Backpack Securities',
  issuer_id: 'backpack',
  asset_type: 'stock' as const,
  underlying_symbol: 'TTWO',
  underlying_name: 'Take-Two Interactive Software, Inc.',
  isin: null,
  metadata_json: JSON.stringify({ backpackSymbol: 'TTWO.US', exchange: 'US' }),
  ...over,
});

describe('mapping by exact mint', () => {
  it('maps US-listed equities and ETFs from issuer records (Backpack exchange, xStocks MIC, Ondo US ISIN) with provenance', () => {
    const bp = mapUnderlying(base());
    expect(bp).toMatchObject({ priced: true, type: 'equity', providerSymbol: 'TTWO', market: 'US', currency: 'USD', provenance: 'backpack:exchange=US', cusip: null });
    const xs = mapUnderlying(base({ mint: addr('NVDAx'), symbol: 'NVDAx', issuer_id: 'xstocks', underlying_symbol: 'NVDA', underlying_name: 'NVIDIA', isin: 'CH1436219195', metadata_json: JSON.stringify({ exchangeMic: 'XNAS', underlyingIsin: 'US67066G1040' }) }));
    expect(xs).toMatchObject({ priced: true, providerSymbol: 'NVDA', market: 'XNAS', provenance: 'xstocks:mic=XNAS', cusip: '67066G104' });
    const spy = mapUnderlying(base({ mint: addr('SPYx'), symbol: 'SPYx', issuer_id: 'xstocks', asset_type: 'stock', underlying_symbol: 'SPY', underlying_name: 'SP500', metadata_json: JSON.stringify({ exchangeMic: 'ARCX', underlyingIsin: 'US78462F1030' }) }));
    expect(spy).toMatchObject({ priced: true, providerSymbol: 'SPY', market: 'ARCX' });
    const ondo = mapUnderlying(base({ mint: addr('AAPLon'), symbol: 'AAPLon', issuer_id: 'ondo', underlying_symbol: 'AAPL', underlying_name: 'Apple', isin: 'US0378331005', metadata_json: JSON.stringify({ typeDetail: 'Common Stock' }) }));
    expect(ondo).toMatchObject({ priced: true, providerSymbol: 'AAPL', market: 'US', provenance: 'ondo:isin=US0378331005', cusip: '037833100' });
    const qqq = mapUnderlying(base({ mint: addr('QQQ-bp'), symbol: 'QQQ', asset_type: 'etf', underlying_symbol: 'QQQ', underlying_name: 'Invesco QQQ' }));
    expect(qqq).toMatchObject({ priced: true, type: 'etf', providerSymbol: 'QQQ' });
    // SpaceX: Backpack's exact mint records a US listing, so it is priced against SPCX (Space Exploration Technologies
    // Corp., Nasdaq). The ticker belonged to another security before SpaceX listed on 12 June 2026, so the mapping
    // carries that date and provider data dated earlier is never attributed to SpaceX.
    const spcx = mapUnderlying(base({ mint: 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb', symbol: 'SPCX', name: 'SpaceX - Backpack Securities', underlying_symbol: 'SPCX', underlying_name: 'SpaceX', metadata_json: JSON.stringify({ backpackSymbol: 'SPCX.US', exchange: 'US' }) }));
    expect(spcx).toMatchObject({ priced: true, type: 'equity', providerSymbol: 'SPCX', market: 'US', provenance: 'backpack:exchange=US', listedFrom: '2026-06-12' });
    expect(bp.listedFrom).toBeNull();
    expect(withinListing('SPCX', '2026-06-11')).toBe(false);
    expect(withinListing('SPCX', '2026-06-12')).toBe(true);
    expect(withinListing('spcx', '2026-10-30')).toBe(true);
    expect(withinListing('TTWO', '2001-01-01')).toBe(true);
    expect(withinListing('SPCX', null)).toBe(true);
  });

  it('never maps by ticker alone: the same ticker without issuer listing evidence is unsupported; private / pre-IPO never gets a reference', () => {
    const bare = mapUnderlying(base({ issuer_id: 'someregistry', metadata_json: null }));
    expect(bare).toMatchObject({ priced: false, reason: 'unsupported', providerSymbol: null });
    expect(bare.provenance).toContain('no-us-listing-evidence');
    const nameOnly = mapUnderlying(base({ issuer_id: null, underlying_symbol: null, metadata_json: null }));
    expect(nameOnly).toMatchObject({ priced: false, reason: 'unsupported', provenance: 'no-underlying-symbol' });
    for (const a of [
      base({ mint: addr('OPENAI'), symbol: 'OPENAI', issuer_id: 'prestocks', asset_type: 'private_equity', underlying_symbol: null, underlying_name: 'OpenAI', metadata_json: JSON.stringify({ impliedValuationUsd: 1 }) }),
      base({ mint: addr('tSpaceX'), symbol: 'tSpaceX', issuer_id: 'tessera', asset_type: 'stock', underlying_symbol: 'SPCX', metadata_json: JSON.stringify({ instrumentType: 'private-company' }) }),
      base({ mint: addr('ANDURIL'), symbol: 'ANDURIL', issuer_id: 'prestocks', asset_type: 'private_equity', underlying_symbol: null, underlying_name: 'Anduril', metadata_json: null }),
    ]) {
      const m = mapUnderlying(a);
      expect(m, a.symbol).toMatchObject({ priced: false, type: 'private', reason: 'private', providerSymbol: null });
    }
  });

  it('non-US listings, treasuries, bonds, funds and unresolved commodities are unsupported; a token that explicitly represents a US-listed commodity fund is priced as that fund', () => {
    expect(mapUnderlying(base({ issuer_id: 'xstocks', underlying_symbol: '1810', metadata_json: JSON.stringify({ exchangeMic: 'XHKG' }) }))).toMatchObject({ priced: false, reason: 'unsupported' });
    expect(mapUnderlying(base({ issuer_id: 'backpack', metadata_json: JSON.stringify({ exchange: 'HK' }) }))).toMatchObject({ priced: false, reason: 'unsupported' });
    expect(mapUnderlying(base({ asset_type: 'treasury', underlying_symbol: 'USDY' }))).toMatchObject({ priced: false, reason: 'unsupported', type: 'none' });
    expect(mapUnderlying(base({ asset_type: 'fund', underlying_symbol: 'OUSG' }))).toMatchObject({ priced: false, reason: 'unsupported', type: 'fund' });
    expect(mapUnderlying(base({ asset_type: 'commodity', underlying_symbol: 'XAU', underlying_name: 'Gold' }))).toMatchObject({ priced: false, reason: 'unsupported', type: 'commodity' });
    const gld = mapUnderlying(base({ mint: addr('GLDx'), issuer_id: 'xstocks', asset_type: 'commodity', underlying_symbol: 'GLD', underlying_name: 'Gold', metadata_json: JSON.stringify({ exchangeMic: 'ARCX', underlyingIsin: 'US78463V1070' }) }));
    expect(gld).toMatchObject({ priced: true, type: 'commodity', providerSymbol: 'GLD', market: 'ARCX' });
    expect(gld.provenance).toContain('US-listed commodity fund GLD');
    const cov = mappingCoverage([gld, mapUnderlying(base({ asset_type: 'treasury' })), mapUnderlying(base({ issuer_id: 'prestocks', asset_type: 'private_equity' }))]);
    expect(cov).toEqual({ total: 3, priced: 1, private: 1, unsupported: 1 });
  });
});

describe('divergence', () => {
  it('premium, discount and exact parity by the documented formula; never defined for a non-positive side', () => {
    expect(divergencePct(214.8, 203.84)!.toFixed(2)).toBe('5.38');
    expect(divergenceKind(5.38)).toBe('premium');
    expect(divergencePct(200, 203.84)!.toFixed(2)).toBe('-1.88');
    expect(divergenceKind(-1.88)).toBe('discount');
    expect(divergencePct(203.84, 203.84)).toBe(0);
    expect(divergenceKind(0)).toBe('parity');
    expect(divergenceKind(0.004)).toBe('parity'); // reads 0.00%
    expect(divergencePct(0, 10)).toBeNull();
    expect(divergencePct(10, 0)).toBeNull();
    expect(divergencePct(Number.NaN, 10)).toBeNull();
  });
});

describe('divergence-risk classification (provisional heuristics, direction-blind)', () => {
  const cases: [number, string | null, string | null][] = [
    // [abs pct, live label, last-close label]
    [0, null, null],
    [0.49, null, null],
    [0.5, 'NOTICEABLE DIVERGENCE', null],
    [0.99, 'NOTICEABLE DIVERGENCE', null],
    [1.0, 'ELEVATED CONVERGENCE RISK', 'NOTICEABLE DIVERGENCE'],
    [1.99, 'ELEVATED CONVERGENCE RISK', 'NOTICEABLE DIVERGENCE'],
    [2.0, 'HIGH CONVERGENCE RISK', 'ELEVATED REPRICING RISK'],
    [3.99, 'HIGH CONVERGENCE RISK', 'ELEVATED REPRICING RISK'],
    [4.0, 'EXTREME DIVERGENCE', 'HIGH REPRICING RISK'],
    [12.5, 'EXTREME DIVERGENCE', 'HIGH REPRICING RISK'],
  ];
  it('every boundary, for a premium and the equal-sized discount, against a live reference and against the last close', () => {
    for (const [pct, live, close] of cases) {
      for (const signed of [pct, -pct]) {
        const l = divergenceRisk(signed, false);
        const c = divergenceRisk(signed, true);
        expect(l.label, `${signed}% live`).toBe(live);
        expect(c.label, `${signed}% close`).toBe(close);
        expect(l.basis).toBe('live');
        expect(c.basis).toBe('close');
        expect(l.magnitude).toBe(pct);
      }
      // +X % and −X % are identical in every respect.
      expect(divergenceRisk(pct, false)).toEqual(divergenceRisk(-pct, false));
      expect(divergenceRisk(pct, true)).toEqual(divergenceRisk(-pct, true));
    }
  });
  it('tones: amber for elevated, orange for high, red only for the extreme live band; never a colour for the direction itself', () => {
    expect(divergenceRisk(1.5, false)).toMatchObject({ level: 'elevated', tone: 'amber' });
    expect(divergenceRisk(2.5, false)).toMatchObject({ level: 'high', tone: 'orange' });
    expect(divergenceRisk(5, false)).toMatchObject({ level: 'extreme', tone: 'red' });
    expect(divergenceRisk(0.7, false)).toMatchObject({ level: 'noticeable', tone: 'muted' });
    expect(divergenceRisk(2.5, true)).toMatchObject({ level: 'elevated', tone: 'amber', label: 'ELEVATED REPRICING RISK' });
    expect(divergenceRisk(5, true)).toMatchObject({ level: 'high', tone: 'orange', label: 'HIGH REPRICING RISK' });
    expect(CLOSE_RISK_BANDS.every((b) => b.label !== 'HIGH CONVERGENCE RISK' && b.tone !== 'red')).toBe(true);
    expect(LIVE_RISK_BANDS.map((b) => b.from)).toEqual([4, 2, 1, 0.5, 0]);
    expect(CLOSE_RISK_BANDS.map((b) => b.from)).toEqual([4, 2, 1, 0]);
    // The worked examples from the brief.
    expect(divergenceRisk(divergencePct(102, 100)!, false).label).toBe('HIGH CONVERGENCE RISK');
    expect(divergenceRisk(divergencePct(98, 100)!, false).label).toBe('HIGH CONVERGENCE RISK');
    expect(divergenceRisk(divergencePct(102, 100)!, true).label).toBe('ELEVATED REPRICING RISK');
    expect(divergenceRisk(divergencePct(99.5, 100)!, true).label).toBeNull();
    // Tooltip wording never promises convergence or profit.
    for (const t of [DIVERGENCE_TOOLTIP.live, DIVERGENCE_TOOLTIP.close, RISK_TOOLTIP.live, RISK_TOOLTIP.close]) {
      expect(t).not.toMatch(/arbitrage profit|guarantee|will converge|buy|sell/i);
      expect(t).toMatch(/does not predict|may move|may adjust/);
    }
    expect(DIVERGENCE_TOOLTIP.close).toContain('last available closing price');
  });
});

describe('US session classification (Alpaca calendar, America/New_York)', () => {
  it('core, pre-market, after-hours and the overnight session on a normal trading day', () => {
    expect(classifyUsSession(et('2026-10-27', '10:13'), CAL)).toMatchObject({ session: 'core', tradingDate: '2026-10-27', lastCloseDate: '2026-10-26' });
    expect(classifyUsSession(et('2026-10-27', '08:12'), CAL)).toMatchObject({ session: 'pre_market', tradingDate: '2026-10-27' });
    expect(classifyUsSession(et('2026-10-27', '17:02'), CAL)).toMatchObject({ session: 'after_hours', tradingDate: '2026-10-27', lastCloseDate: '2026-10-27' });
    expect(classifyUsSession(et('2026-10-27', '22:13'), CAL)).toMatchObject({ session: 'overnight', tradingDate: '2026-10-28', lastCloseDate: '2026-10-27' });
    expect(classifyUsSession(et('2026-10-28', '02:00'), CAL)).toMatchObject({ session: 'overnight', tradingDate: '2026-10-28' });
    const core = classifyUsSession(et('2026-10-27', '10:13'), CAL)!;
    expect(core.nextChangeAt).toBe(et('2026-10-27', '16:00'));
    expect(sessionLabel('core', 'XNAS')).toBe('NASDAQ · CORE');
    expect(sessionLabel('overnight', 'XNAS')).toBe('US OVERNIGHT · ACTIVE');
    expect(sessionLabel('closed', 'XNAS')).toBe('NASDAQ · CLOSED');
  });

  it('weekend: closed with the last close dated Friday; Sunday 20:00 ET starts Monday’s overnight session, Friday 20:00 does not', () => {
    const sat = classifyUsSession(et('2026-10-31', '12:00'), CAL)!;
    expect(sat).toMatchObject({ session: 'closed', lastCloseDate: '2026-10-30' });
    expect(sat.lastCloseAt).toBe(et('2026-10-30', '16:00'));
    expect(classifyUsSession(et('2026-10-30', '21:00'), CAL)).toMatchObject({ session: 'closed' });
    expect(classifyUsSession(et('2026-11-01', '21:00'), CAL)).toMatchObject({ session: 'overnight', tradingDate: '2026-11-02' });
  });

  it('holiday: Thanksgiving is closed all day and the evening before has no overnight session; the early close ends core at 13:00', () => {
    expect(classifyUsSession(et('2026-11-26', '11:00'), CAL)).toMatchObject({ session: 'closed', lastCloseDate: '2026-11-25' });
    expect(classifyUsSession(et('2026-11-25', '21:00'), CAL)).toMatchObject({ session: 'closed' }); // no overnight into a holiday
    expect(classifyUsSession(et('2026-11-26', '21:00'), CAL)).toMatchObject({ session: 'overnight', tradingDate: '2026-11-27' }); // resumes Thursday 20:00
    expect(classifyUsSession(et('2026-11-27', '12:59'), CAL)).toMatchObject({ session: 'core' });
    const after = classifyUsSession(et('2026-11-27', '13:30'), CAL)!;
    expect(after).toMatchObject({ session: 'after_hours', lastCloseDate: '2026-11-27' });
    expect(after.lastCloseAt).toBe(et('2026-11-27', '13:00'));
  });

  it('DST: ET wall-clock times map to the right instants before and after the 1 Nov 2026 transition; the calendar, not the weekday, decides', () => {
    expect(et('2026-10-30', '09:30') - Date.UTC(2026, 9, 30, 13, 30)).toBe(0); // EDT = UTC−4
    expect(et('2026-11-02', '09:30') - Date.UTC(2026, 10, 2, 14, 30)).toBe(0); // EST = UTC−5
    expect(zonedParts(Date.UTC(2026, 10, 2, 14, 30), NY)).toMatchObject({ date: '2026-11-02', hhmm: '09:30', weekday: 1 });
    expect(classifyUsSession(Date.UTC(2026, 10, 2, 14, 31), CAL)).toMatchObject({ session: 'core' });
    expect(classifyUsSession(Date.UTC(2026, 10, 2, 13, 45), CAL)).toMatchObject({ session: 'pre_market' }); // 08:45 EST
    // Outside the calendar's coverage nothing is classified (never a weekday guess).
    expect(classifyUsSession(et('2027-03-01', '10:00'), CAL)).toBeNull();
    expect(classifyUsSession(et('2026-10-27', '10:00'), [])).toBeNull();
  });
});

describe('global market strip', () => {
  it('embedded exchange calendars respect holidays, half days, lunch breaks and local time; New York follows the Alpaca session', () => {
    const lon = (date: string, hhmm: string) => exchangeStatus(EXCHANGES.XLON, zonedTime(date, hhmm, 'Europe/London'));
    expect(lon('2026-10-27', '14:13')).toMatchObject({ phase: 'open', phaseLabel: 'OPEN', source: 'calendar' });
    expect(lon('2026-10-27', '16:31')).toMatchObject({ phase: 'closed' });
    expect(lon('2026-12-25', '10:00')).toMatchObject({ phase: 'closed', note: 'Christmas Day' });
    expect(lon('2026-12-24', '13:00')).toMatchObject({ phase: 'closed', note: 'Early close 12:30' });
    expect(lon('2026-12-24', '12:00')).toMatchObject({ phase: 'open' });
    const tyo = (date: string, hhmm: string) => exchangeStatus(EXCHANGES.XJPX, zonedTime(date, hhmm, 'Asia/Tokyo'));
    expect(tyo('2026-10-27', '12:00')).toMatchObject({ phase: 'lunch', phaseLabel: 'LUNCH' });
    expect(tyo('2026-10-27', '15:00')).toMatchObject({ phase: 'open' });
    expect(tyo('2026-11-03', '10:00')).toMatchObject({ phase: 'closed', note: 'Culture Day' });
    const hk = (date: string, hhmm: string) => exchangeStatus(EXCHANGES.XHKG, zonedTime(date, hhmm, 'Asia/Hong_Kong'));
    expect(hk('2026-12-24', '11:00')).toMatchObject({ phase: 'open', note: 'Half day (Christmas Eve)' });
    expect(hk('2026-12-24', '13:30')).toMatchObject({ phase: 'closed' });
    expect(hk('2026-10-31', '10:00')).toMatchObject({ phase: 'closed' }); // Saturday
    expect(exchangeStatus(EXCHANGES.XETR, zonedTime('2028-01-03', '10:00', 'Europe/Berlin'))).toMatchObject({ phase: 'unknown', source: 'none' });
    const all = allMarketStatus(classifyUsSession(et('2026-10-27', '10:13'), CAL), et('2026-10-27', '10:13'));
    expect(all.map((m) => [m.city, m.phase])).toEqual([
      ['NEW YORK', 'open'],
      ['LONDON', 'open'],
      ['FRANKFURT', 'open'],
      ['TOKYO', 'closed'],
      ['HONG KONG', 'closed'],
    ]);
    expect(all[0]).toMatchObject({ source: 'alpaca', exchange: 'NASDAQ / NYSE' });
    expect(allMarketStatus(null, et('2026-10-27', '10:13'))[0]).toMatchObject({ phase: 'unknown', source: 'none' });
    expect(allMarketStatus(classifyUsSession(et('2026-10-27', '22:13'), CAL), et('2026-10-27', '22:13'))[0]).toMatchObject({ phase: 'overnight', phaseLabel: 'OVERNIGHT' });
  });
});

describe('reference-price hierarchy and data quality', () => {
  const now = et('2026-10-27', '10:13');
  const quote = (over: Partial<{ t: number; bp: number; ap: number }> = {}) => ({ t: now - 8_000, bp: 203.8, ap: 203.88, bs: 100, as: 200, z: 'B', ...over });
  const snap = (q: ReturnType<typeof quote> | null, over: Partial<{ trade: { t: number; p: number; s: number } | null; minuteBar: { t: number; o: number; h: number; l: number; c: number; v: number } | null; prev: number }> = {}) => ({
    latestQuote: q,
    latestTrade: over.trade === undefined ? { t: now - 20_000, p: 203.9, s: 10 } : over.trade,
    minuteBar: over.minuteBar === undefined ? { t: now - 90_000, o: 203, h: 204, l: 203, c: 203.7, v: 100 } : over.minuteBar,
    dailyBar: { t: et('2026-10-27', '00:00'), o: 202, h: 205, l: 201, c: 203.9, v: 1000 },
    prevDailyBar: { t: et('2026-10-26', '00:00'), o: 200, h: 204, l: 199, c: over.prev ?? 203.69, v: 2000 },
  });
  const lastClose: LastClose = { price: 203.69, date: '2026-10-26', closeAt: et('2026-10-26', '16:00'), feed: 'sip_daily' };
  const core = (s: ReturnType<typeof snap> | null, extra: Partial<Parameters<typeof selectReference>[0]> = {}) => selectReference({ now, session: 'core', tradingDate: '2026-10-27', snapshot: s, overnightQuote: null, lastClose, corporateAction: false, ...extra });

  it('quote midpoint only when both sides are present, fresh, not inverted and the spread is sane', () => {
    expect(quoteMidpoint(quote(), now, QUALITY.core.quoteMaxAgeMs, QUALITY.core.maxSpreadPct)).toEqual({ mid: 203.84, reason: null });
    expect(quoteMidpoint(quote({ bp: 0 }), now, 300_000, 2).reason).toBe('one-sided quote');
    expect(quoteMidpoint(quote({ bp: 204, ap: 203 }), now, 300_000, 2).reason).toBe('inverted bid/ask');
    expect(quoteMidpoint(quote({ bp: 190, ap: 210 }), now, 300_000, 2).reason).toMatch(/^spread 10\.00%/);
    expect(quoteMidpoint(quote({ t: now - 6 * 60_000 }), now, 300_000, 2).reason).toMatch(/old/);
    expect(quoteMidpoint(quote({ t: now + 10 * 60_000 }), now, 300_000, 2).reason).toBe('invalid timestamp');
    expect(quoteMidpoint(null, now, 300_000, 2).reason).toBe('no quote');
  });

  it('active session: midpoint → trade → minute bar, labelled "IEX reference"; nothing usable → — (never an old value as live)', () => {
    const mid = core(snap(quote()));
    expect(mid.reference).toMatchObject({ price: 203.84, kind: 'quote_mid', feed: 'iex', sourceLabel: 'IEX reference', isClose: false, sessionDate: '2026-10-27' });
    expect(mid.comparable).toBe(true);
    const trade = core(snap(quote({ bp: 0 })));
    expect(trade.reference).toMatchObject({ price: 203.9, kind: 'trade', at: now - 20_000 });
    expect(trade.trace[0]).toContain('one-sided');
    const bar = core(snap(quote({ bp: 0 }), { trade: { t: now - 20 * 60_000, p: 203.9, s: 1 } }));
    expect(bar.reference).toMatchObject({ price: 203.7, kind: 'minute_bar' });
    const stale = core(snap(quote({ t: now - 10 * 60_000 }), { trade: { t: now - 40 * 60_000, p: 1, s: 1 }, minuteBar: { t: now - 40 * 60_000, o: 1, h: 1, l: 1, c: 1, v: 1 } }));
    expect(stale.reference).toBeNull();
    expect(stale.unavailable).toBe('stale_quote');
    expect(core(snap(quote({ bp: 204, ap: 203 }), { trade: null, minuteBar: null })).unavailable).toBe('invalid_quote');
    // Core with nothing fresh on IEX: the consolidated SIP quote (15 min delayed) carries, labelled as delayed; then —.
    const delayed = core(snap(quote({ t: now - 10 * 60_000 }), { trade: null, minuteBar: null }), { delayedQuote: { t: now - 17 * 60_000, bp: 203.2, ap: 203.3, bs: 1, as: 1, z: 'C' } });
    expect(delayed.reference).toMatchObject({ price: 203.25, kind: 'delayed_sip_quote', feed: 'delayed_sip', sourceLabel: 'SIP · 15 min delayed', isClose: false });
    expect(core(snap(quote({ t: now - 10 * 60_000 }), { trade: null, minuteBar: null }), { delayedQuote: { t: now - 50 * 60_000, bp: 203.2, ap: 203.3, bs: 1, as: 1, z: 'C' } }).unavailable).toBe('stale_quote');
    expect(core(null).unavailable).toBe('no_data');
    expect(core(snap(null, { trade: null, minuteBar: null })).unavailable).toBe('no_data');
  });

  it('extended hours accept an older quote than core (within their own limit); with nothing usable they show the labelled last close, never the 16:00 closing quote as live', () => {
    const pre = selectReference({ now, session: 'pre_market', tradingDate: '2026-10-27', snapshot: snap(quote({ t: now - 12 * 60_000 })), overnightQuote: null, lastClose, corporateAction: false });
    expect(pre.reference?.kind).toBe('quote_mid');
    expect(core(snap(quote({ t: now - 12 * 60_000 }))).reference?.kind).toBe('trade');
    // After-hours as observed on the Basic plan: IEX's last quote is the wide 16:00 closing quote, the last trade 15:59:50.
    const afterNow = et('2026-10-26', '17:56');
    const closing = { latestQuote: { t: et('2026-10-26', '16:00'), bp: 193.32, ap: 211.28, bs: 100, as: 100, z: 'C' }, latestTrade: { t: et('2026-10-26', '15:59') + 50_000, p: 203.32, s: 100 }, minuteBar: { t: et('2026-10-26', '15:59'), o: 203.43, h: 203.46, l: 203.255, c: 203.32, v: 5416 }, dailyBar: null, prevDailyBar: { t: et('2026-10-23', '00:00'), o: 207.565, h: 207.89, l: 203.6, c: 203.71, v: 77870 } };
    const closeToday: LastClose = { price: 203.35, date: '2026-10-26', closeAt: et('2026-10-26', '16:00'), feed: 'sip_daily' };
    const sipQuote = { t: et('2026-10-26', '17:02'), bp: 203.24, ap: 203.58, bs: 100, as: 100, z: 'C' };
    const withSip = selectReference({ now: afterNow, session: 'after_hours', tradingDate: '2026-10-26', snapshot: closing, delayedQuote: { ...sipQuote, t: afterNow - 20 * 60_000 }, overnightQuote: null, lastClose: closeToday, corporateAction: false });
    expect(withSip.reference).toMatchObject({ kind: 'delayed_sip_quote', sourceLabel: 'SIP · 15 min delayed' });
    expect(withSip.reference!.price).toBeCloseTo(203.41, 6);
    const quiet = selectReference({ now: afterNow, session: 'after_hours', tradingDate: '2026-10-26', snapshot: closing, delayedQuote: sipQuote, overnightQuote: null, lastClose: closeToday, corporateAction: false });
    expect(quiet.reference).toMatchObject({ price: 203.35, kind: 'last_close', isClose: true, sessionDate: '2026-10-26' });
    expect(quiet.trace.join(' | ')).toContain('last close (after_hours, no usable quote)');
  });

  it('closed market: the last close is shown with its session and is never discarded for being old; overnight prefers the indicative quote and falls back to the last close', () => {
    const closed = selectReference({ now: et('2026-10-31', '12:00'), session: 'closed', tradingDate: '2026-10-30', snapshot: snap(quote({ t: now - 86_400_000 })), overnightQuote: null, lastClose: { ...lastClose, date: '2026-10-30', closeAt: et('2026-10-30', '16:00') }, corporateAction: false });
    expect(closed.reference).toMatchObject({ price: 203.69, kind: 'last_close', sourceLabel: 'Last close', isClose: true, sessionDate: '2026-10-30', at: et('2026-10-30', '16:00'), feed: 'sip_daily' });
    expect(closed.comparable).toBe(true);
    const on = selectReference({ now, session: 'overnight', tradingDate: '2026-10-28', snapshot: snap(null), overnightQuote: { ...quote(), z: 'N', bp: 205, ap: 205.4 }, lastClose, corporateAction: false });
    expect(on.reference).toMatchObject({ price: 205.2, kind: 'overnight_quote', sourceLabel: 'Overnight indicative', isClose: false });
    const noFeed = selectReference({ now, session: 'overnight', tradingDate: '2026-10-28', snapshot: snap(null), overnightQuote: null, lastClose, corporateAction: false });
    expect(noFeed.reference).toMatchObject({ kind: 'last_close', isClose: true });
    expect(selectReference({ now, session: 'closed', tradingDate: '2026-10-26', snapshot: null, overnightQuote: null, lastClose: null, corporateAction: false }).unavailable).toBe('no_data');
  });

  it('corporate-action protection: a split in effect withholds the reference and divergence; an implausible day move does too', () => {
    const split = core(snap(quote()), { corporateAction: true });
    expect(split).toMatchObject({ reference: null, unavailable: 'corporate_action', comparable: false });
    const jump = core(snap(quote({ bp: 20.3, ap: 20.4 }), { prev: 203.69 }));
    expect(jump).toMatchObject({ reference: null, unavailable: 'price_jump', comparable: false });
    // A last close is not compared with the previous close (it IS the close): no false jump.
    const closed = selectReference({ now, session: 'closed', tradingDate: '2026-10-26', snapshot: snap(null, { prev: 2000 }), overnightQuote: null, lastClose, corporateAction: false });
    expect(closed.reference?.kind).toBe('last_close');
  });
});

// ---- Service with a scripted Alpaca ------------------------------------------------------

interface Script {
  calendar?: CalendarDay[];
  snapshots?: Record<string, unknown>;
  overnight?: Record<string, unknown>;
  /** Latest 15-minute-delayed SIP quotes (absent: the feed answers 403, as on the Basic plan). */
  delayed?: Record<string, unknown>;
  bars?: Record<string, unknown[]>;
  barsSipStatus?: number;
  assets?: Record<string, unknown>;
  splits?: unknown[];
  fail?: boolean;
  statusFor?: (url: string) => number | null;
}

function scriptedAlpaca(script: Script, calls: string[] = [], now = () => Date.now()) {
  const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
    calls.push(url);
    const h = new Headers(init?.headers);
    if (h.get('APCA-API-KEY-ID') !== 'alp-key-SECRET-7' || h.get('APCA-API-SECRET-KEY') !== 'alp-secret-SECRET-8') return new Response('{"message":"forbidden"}', { status: 401 });
    const forced = script.statusFor?.(url);
    if (forced) return new Response('{"message":"forced"}', { status: forced });
    if (script.fail) return new Response('upstream down', { status: 503 });
    const u = new URL(url);
    if (u.pathname === '/v2/clock') return Response.json({ timestamp: new Date(now()).toISOString(), is_open: true, next_open: null, next_close: null });
    if (u.pathname === '/v2/calendar') return Response.json((script.calendar ?? CAL).map((d) => ({ date: d.date, open: d.open, close: d.close, session_open: d.sessionOpen.replace(':', ''), session_close: d.sessionClose.replace(':', '') })));
    if (u.pathname.startsWith('/v2/assets/')) {
      const sym = decodeURIComponent(u.pathname.slice('/v2/assets/'.length));
      // Without a scripted asset master every symbol is an active US equity named after itself.
      const a = script.assets ? script.assets[sym] : { symbol: sym, name: '', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' };
      return a ? Response.json(a) : new Response('{"message":"not found"}', { status: 404 });
    }
    if (u.pathname === '/v2/stocks/snapshots') {
      const syms = (u.searchParams.get('symbols') ?? '').split(',');
      return Response.json(Object.fromEntries(syms.filter((s) => script.snapshots?.[s]).map((s) => [s, script.snapshots![s]])));
    }
    if (u.pathname === '/v2/stocks/quotes/latest') {
      if (u.searchParams.get('feed') === 'overnight') return script.overnight ? Response.json({ quotes: script.overnight }) : new Response('{"message":"forbidden"}', { status: 403 });
      if (u.searchParams.get('feed') === 'delayed_sip') return script.delayed ? Response.json({ quotes: script.delayed }) : new Response('{"message":"forbidden"}', { status: 403 });
      return Response.json({ quotes: {} });
    }
    if (u.pathname === '/v2/stocks/trades/latest') return Response.json({ trades: {} });
    if (u.pathname === '/v2/stocks/bars') {
      if (u.searchParams.get('feed') === 'sip' && script.barsSipStatus) return new Response('{"message":"forbidden"}', { status: script.barsSipStatus });
      return Response.json({ bars: script.bars ?? {}, next_page_token: null });
    }
    if (u.pathname === '/v1/corporate-actions') return Response.json({ corporate_actions: { forward_splits: script.splits ?? [] }, next_page_token: null });
    return new Response('not found', { status: 404 });
  };
  const http = createHttpClient(silentLogger, fetchFn, async () => undefined);
  return new AlpacaClient({ http, log: silentLogger, now, credentials: { keyId: 'alp-key-SECRET-7', secretKey: 'alp-secret-SECRET-8' }, fetchFn });
}

const bar = (date: string, c: number) => ({ t: new Date(et(date, '00:00')).toISOString(), o: c, h: c, l: c, c, v: 1 });
const iso = (t: number) => new Date(t).toISOString();

describe('underlying service', () => {
  const TTWO = mapUnderlying(base());
  const NFLX = mapUnderlying(base({ mint: addr('NFLX-mint'), symbol: 'NFLX', underlying_symbol: 'NFLX', underlying_name: 'Netflix, Inc.' }));

  it('serves "IEX reference" views during core hours with divergence, refreshes in one multi-symbol call and keeps serving the previous state through a provider outage', async () => {
    let t = et('2026-10-27', '10:13');
    const now = () => t;
    const calls: string[] = [];
    const script: Script = {
      snapshots: {
        TTWO: { latestQuote: { t: iso(t - 8_000), bp: 203.8, ap: 203.88, bs: 1, as: 1, z: 'B' }, latestTrade: { t: iso(t - 20_000), p: 203.9, s: 1 }, minuteBar: bar('2026-10-27', 203.7), dailyBar: bar('2026-10-27', 203.9), prevDailyBar: bar('2026-10-26', 203.69) },
        NFLX: { latestQuote: { t: iso(t - 3_000), bp: 1100, ap: 1101, bs: 1, as: 1, z: 'C' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: bar('2026-10-26', 1090) },
      },
      assets: { TTWO: { symbol: 'TTWO', name: 'Take-Two Interactive Software, Inc. Common Stock', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity', cusip: '874054109' }, NFLX: { symbol: 'NFLX', name: 'Netflix, Inc. Common Stock', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' } },
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, calls, now), log: silentLogger, now, skipProbe: true });
    await svc.request([TTWO, NFLX], { wait: true });
    await svc.refreshNow();
    const v = svc.view(TTWO, { price: 204.41, at: t - 5_000 }, t);
    expect(v).toMatchObject({ symbol: 'TTWO', session: 'core', sessionLabel: 'NASDAQ · CORE', market: 'XNAS', marketLabel: 'NASDAQ', reference: { price: 203.84, kind: 'quote_mid', sourceLabel: 'IEX reference', isClose: false }, unavailable: null });
    expect(v.divergence).toMatchObject({ kind: 'premium', comparison: 'TOKEN / UNDERLYING', tokenPrice: 204.41 });
    expect(v.divergence!.pct.toFixed(2)).toBe('0.28');
    expect(svc.view(NFLX, { price: 1095, at: t }, t).divergence).toMatchObject({ kind: 'discount' });
    expect(svc.view(TTWO, null, t)).toMatchObject({ reference: { price: 203.84 }, divergence: null, unavailable: 'no_token_price' });
    // One snapshots call for both symbols (no per-asset upstream calls); keys travelled only in headers.
    const snapCalls = calls.filter((u) => u.includes('/v2/stocks/snapshots'));
    expect(snapCalls).toHaveLength(1);
    expect(snapCalls[0]).toContain('symbols=TTWO%2CNFLX');
    expect(calls.join('\n')).not.toContain('SECRET');
    // Within the cadence nothing is re-fetched; after it, one more batch.
    await svc.tick();
    expect(calls.filter((u) => u.includes('/v2/stocks/snapshots'))).toHaveLength(1);
    t += UNDERLYING_TIMING.activeRefreshMs + 1;
    await svc.tick();
    expect(calls.filter((u) => u.includes('/v2/stocks/snapshots'))).toHaveLength(2);
    // Provider outage: the refresh fails, the previous (still fresh) state keeps serving, nothing blanks.
    script.fail = true;
    t += UNDERLYING_TIMING.activeRefreshMs + 1;
    await svc.tick();
    expect(svc.view(TTWO, { price: 204.41, at: t }, t).reference?.price).toBe(203.84);
    // Once the quote is too old the fresher trade steps in; once everything is too old the value is withheld with the reason, never shown as live.
    t += QUALITY.core.quoteMaxAgeMs + 60_000;
    expect(svc.view(TTWO, { price: 204.41, at: t }, t).reference).toMatchObject({ kind: 'trade', price: 203.9 });
    t += QUALITY.core.tradeMaxAgeMs;
    expect(svc.view(TTWO, { price: 204.41, at: t }, t)).toMatchObject({ reference: null, unavailable: 'stale_quote' });
    expect(svc.diagnostics(['TTWO'], t).symbols[0]).toMatchObject({ symbol: 'TTWO', quote: { bid: 203.8, ask: 203.88 }, asset: { listed: true, verified: true } });
  });

  it('closed market: last close from SIP daily bars (allowed ≥ 15 min after the close), labelled with its session, cached (no repeated fetching) and compared as TOKEN / LAST CLOSE', async () => {
    let t = et('2026-10-31', '12:00'); // Saturday
    const now = () => t;
    const calls: string[] = [];
    const script: Script = {
      snapshots: { TTWO: { latestQuote: { t: iso(et('2026-10-30', '15:59')), bp: 203.5, ap: 203.6, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-30', 203.55), prevDailyBar: bar('2026-10-29', 201) } },
      bars: { TTWO: [bar('2026-10-29', 201), bar('2026-10-30', 203.69)] },
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, calls, now), log: silentLogger, now, skipProbe: true });
    await svc.request([TTWO], { wait: true });
    await svc.refreshNow();
    const v = svc.view(TTWO, { price: 210.09, at: t }, t);
    expect(v).toMatchObject({ session: 'closed', sessionLabel: 'NASDAQ · CLOSED', reference: { price: 203.69, kind: 'last_close', feed: 'sip_daily', sourceLabel: 'Last close', sessionDate: '2026-10-30', isClose: true, at: et('2026-10-30', '16:00') } });
    expect(v.divergence).toMatchObject({ comparison: 'TOKEN / LAST CLOSE', kind: 'premium' });
    expect(v.divergence!.pct.toFixed(2)).toBe('3.14');
    // Daily bars only: the 1-minute bars of the timeframe highs / lows are fetched by the same endpoint (tested in price-ranges.test.ts).
    const barCalls = () => calls.filter((u) => u.includes('/v2/stocks/bars') && u.includes('timeframe=1Day'));
    expect(barCalls()).toHaveLength(1);
    expect(barCalls()[0]).toContain('feed=sip');
    // Ten minutes of ticks on a weekend: no new upstream calls (the close is cached until the session changes).
    const before = calls.length;
    for (let i = 0; i < 120; i++) {
      t += 5_000;
      await svc.tick();
    }
    expect(calls.length).toBe(before);
    // Still a value hours later: a reference, not stale live data.
    t = et('2026-11-01', '09:00');
    expect(svc.view(TTWO, { price: 210.09, at: t }, t).reference?.price).toBe(203.69);
  });

  it('SIP bars not entitled → the IEX daily bar supplies the last close and is labelled as such; overnight without the feed → last close', async () => {
    let t = et('2026-10-27', '22:13'); // overnight session for the 28th
    const now = () => t;
    const script: Script = {
      snapshots: { TTWO: { latestQuote: null, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-27', 203.9), prevDailyBar: bar('2026-10-26', 203.69) } },
      barsSipStatus: 403,
      bars: { TTWO: [bar('2026-10-27', 203.91)] },
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], now), log: silentLogger, now, skipProbe: true });
    await svc.request([TTWO], { wait: true });
    await svc.refreshNow();
    const v = svc.view(TTWO, { price: 205, at: t }, t);
    expect(v).toMatchObject({ session: 'overnight', sessionLabel: 'US OVERNIGHT · ACTIVE', reference: { price: 203.91, kind: 'last_close', feed: 'iex_daily', sessionDate: '2026-10-27', isClose: true } });
    expect(v.divergence?.comparison).toBe('TOKEN / LAST CLOSE');
    expect(svc.capabilities.barsSip).toBe(false);
    expect(svc.capabilities.quotesOvernight).toBe(false);
    t += 1;
  });

  it('overnight with the indicative feed → "Overnight indicative" midpoint, compared as TOKEN / UNDERLYING', async () => {
    const t = et('2026-10-27', '22:13');
    const script: Script = {
      snapshots: { TTWO: { latestQuote: null, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-27', 203.9), prevDailyBar: bar('2026-10-26', 203.69) } },
      overnight: { TTWO: { t: iso(t - 30_000), bp: 204.5, ap: 204.7, bs: 1, as: 1, z: 'N' } },
      bars: { TTWO: [bar('2026-10-27', 203.9)] },
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    await svc.request([TTWO], { wait: true });
    await svc.refreshNow();
    expect(svc.view(TTWO, { price: 205, at: t }, t)).toMatchObject({ reference: { price: 204.6, kind: 'overnight_quote', sourceLabel: 'Overnight indicative', isClose: false }, divergence: { comparison: 'TOKEN / UNDERLYING' } });
  });

  it('reused ticker: provider bars and corporate actions dated before the current instrument listed are never attributed to it', async () => {
    const SPCX = mapUnderlying(base({ mint: 'SPCXxcqXj6e5dJDVNovHN8744zkbhM2bYudU45BimGb', symbol: 'SPCX', name: 'SpaceX - Backpack Securities', underlying_symbol: 'SPCX', underlying_name: 'SpaceX', metadata_json: JSON.stringify({ backpackSymbol: 'SPCX.US', exchange: 'US' }) }));
    const assets = {
      SPCX: { symbol: 'SPCX', name: 'Space Exploration Technologies Corp. Class A Common Stock', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' },
      TTWO: { symbol: 'TTWO', name: 'Take-Two Interactive Software, Inc.', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' },
    };
    // Saturday: the bars endpoint answers for SPCX only with a bar dated before 12 June 2026 (the predecessor's) and the
    // snapshot's own daily bars are pre-listing too. TTWO keeps its ordinary last close from the same call.
    const t = et('2026-10-31', '12:00');
    const old = (c: number) => ({ latestQuote: { t: iso(et('2026-10-30', '15:59')), bp: c, ap: c + 0.2, bs: 1, as: 1, z: 'Q' }, latestTrade: null, minuteBar: null, dailyBar: bar('2026-06-11', 12.4), prevDailyBar: bar('2026-06-10', 12.5) });
    const script: Script = { snapshots: { SPCX: old(300), TTWO: { ...old(203.5), dailyBar: null, prevDailyBar: null } }, bars: { SPCX: [bar('2026-06-10', 12.5)], TTWO: [bar('2026-06-10', 150), bar('2026-10-30', 203.69)] }, assets };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    await svc.request([SPCX, TTWO], { wait: true });
    await svc.refreshNow();
    expect(svc.view(TTWO, { price: 210, at: t }, t).reference).toMatchObject({ kind: 'last_close', price: 203.69 });
    const v = svc.view(SPCX, { price: 310, at: t }, t);
    expect(v.reference).toBeNull();
    expect(v.divergence).toBeNull();
    const d = svc.diagnostics(['SPCX'], t).symbols[0]!;
    expect(d.mapping).toMatchObject({ listedFrom: '2026-06-12' });
    expect(d.dailyBar).toBeNull();
    expect(d.prevDailyBar).toBeNull();
    // SpaceX's first trading day: a reverse split the predecessor took the day before (inside the +/-2-day window) is
    // ignored for SPCX, while the same action on TTWO is still honoured; the pre-listing previous close is not used
    // for the implausible-move check either, so SpaceX's own first quote is a valid reference.
    const t2 = et('2026-06-12', '10:13');
    const juneCal: CalendarDay[] = ['2026-06-10', '2026-06-11', '2026-06-12', '2026-06-15'].map((date) => ({ date, open: '09:30', close: '16:00', sessionOpen: '04:00', sessionClose: '20:00' }));
    const q = (bp: number, prev: number) => ({ latestQuote: { t: iso(t2 - 1_000), bp, ap: bp + 0.1, bs: 1, as: 1, z: 'Q' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: bar('2026-06-11', prev) });
    const script2: Script = {
      calendar: juneCal,
      snapshots: { SPCX: q(250, 12.4), TTWO: q(200, 199) },
      assets,
      splits: [{ symbol: 'SPCX', ex_date: '2026-06-11', process_date: '2026-06-11', old_rate: 10, new_rate: 1 }, { symbol: 'TTWO', ex_date: '2026-06-11', process_date: '2026-06-11', old_rate: 1, new_rate: 2 }],
    };
    const svc2 = new UnderlyingService({ client: scriptedAlpaca(script2, [], () => t2), log: silentLogger, now: () => t2, skipProbe: true });
    await svc2.request([SPCX, TTWO], { wait: true });
    await svc2.refreshNow();
    expect(svc2.view(TTWO, { price: 201, at: t2 }, t2)).toMatchObject({ reference: null, unavailable: 'corporate_action' });
    expect(svc2.view(SPCX, { price: 251, at: t2 }, t2)).toMatchObject({ reference: { price: 250.05, kind: 'quote_mid' }, unavailable: null });
  });

  it('symbol verification: a ticker that is not an active US equity, or whose name contradicts the issuer, is withheld; a split in effect withholds divergence', async () => {
    const t = et('2026-10-27', '10:13');
    const script: Script = {
      snapshots: Object.fromEntries(['TTWO', 'NFLX', 'ZZZ'].map((s) => [s, { latestQuote: { t: iso(t - 1_000), bp: 100, ap: 100.1, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: bar('2026-10-26', 100) }])),
      assets: { TTWO: { symbol: 'TTWO', name: 'Take-Two Interactive Software, Inc.', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' }, NFLX: { symbol: 'NFLX', name: 'Completely Different Holdings', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' } },
      splits: [{ symbol: 'TTWO', ex_date: '2026-10-27', process_date: '2026-10-27', old_rate: 1, new_rate: 10 }],
    };
    const ZZZ = mapUnderlying(base({ mint: addr('ZZZ-mint'), symbol: 'ZZZ', underlying_symbol: 'ZZZ', underlying_name: 'Zzz Corp' }));
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    await svc.request([TTWO, NFLX, ZZZ], { wait: true });
    await svc.refreshNow();
    expect(svc.view(TTWO, { price: 101, at: t }, t)).toMatchObject({ reference: null, divergence: null, unavailable: 'corporate_action' });
    expect(svc.view(NFLX, { price: 101, at: t }, t)).toMatchObject({ reference: null, unavailable: 'symbol_unverified' });
    expect(svc.view(ZZZ, { price: 101, at: t }, t)).toMatchObject({ reference: null, unavailable: 'not_listed' });
    expect(namesAgree('SP500', 'SPDR S&P 500 ETF Trust')).toBe(true);
    expect(namesAgree('Nasdaq', 'Invesco QQQ Trust, Series 1', 'QQQ')).toBe(true);
    expect(namesAgree('Nasdaq', 'Invesco QQQ Trust, Series 1')).toBe(true);
    expect(namesAgree('Gold', 'SPDR Gold Shares', 'GLD')).toBe(true);
    // Three issuers map to one underlying: the symbol is verified when any of their names agrees (xStocks calls it just "AMD").
    const amdNow = et('2026-10-27', '10:13');
    const amdScript: Script = { snapshots: { AMD: { latestQuote: { t: iso(amdNow - 1_000), bp: 160, ap: 160.1, bs: 1, as: 1, z: 'C' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: bar('2026-10-26', 160) } }, assets: { AMD: { symbol: 'AMD', name: 'Advanced Micro Devices, Inc. Common Stock', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' } } };
    const amdSvc = new UnderlyingService({ client: scriptedAlpaca(amdScript, [], () => amdNow), log: silentLogger, now: () => amdNow, skipProbe: true });
    const amdX = mapUnderlying(base({ mint: addr('AMDx'), symbol: 'AMDx', issuer_id: 'xstocks', underlying_symbol: 'AMD', underlying_name: 'AMD', metadata_json: JSON.stringify({ exchangeMic: 'XNAS' }) }));
    const amdBp = mapUnderlying(base({ mint: addr('AMD-bp'), symbol: 'AMD', underlying_symbol: 'AMD', underlying_name: 'Advanced Micro Devices, Inc.' }));
    await amdSvc.request([amdBp, amdX], { wait: true });
    await amdSvc.refreshNow();
    expect(amdSvc.view(amdX, { price: 161, at: amdNow }, amdNow).unavailable).toBeNull();
    expect(amdSvc.view(amdBp, { price: 161, at: amdNow }, amdNow).unavailable).toBeNull();
    expect(namesAgree('SpaceX', 'Space Exploration Technologies Corp.')).toBe(true);
    expect(namesAgree('Vanguard', 'Vanguard Total Stock Market ETF')).toBe(true);
    expect(namesAgree(null, 'Anything')).toBe(true);
    expect(namesAgree('Netflix, Inc.', 'Completely Different Holdings')).toBe(false);
  });

  it('unmapped assets get an honest view without any provider call; a service without credentials reports not_configured', async () => {
    const t = et('2026-10-27', '10:13');
    const calls: string[] = [];
    const svc = new UnderlyingService({ client: scriptedAlpaca({}, calls, () => t), log: silentLogger, now: () => t, skipProbe: true });
    const priv = mapUnderlying(base({ issuer_id: 'prestocks', asset_type: 'private_equity', underlying_symbol: null }));
    await svc.request([priv], { wait: true });
    expect(svc.view(priv, { price: 1, at: t }, t)).toMatchObject({ type: 'private', symbol: null, reference: null, divergence: null, unavailable: 'private', market: null });
    expect(calls).toHaveLength(0);
    const none = new UnderlyingService({ client: null, log: silentLogger, now: () => t, skipProbe: true });
    expect(none.configured).toBe(false);
    expect(none.view(TTWO, { price: 1, at: t }, t)).toMatchObject({ unavailable: 'not_configured', reference: null });
    expect(none.marketStatus(t).us).toBeNull();
    expect(none.marketStatus(t).markets.map((m) => m.city)).toEqual(['NEW YORK', 'LONDON', 'FRANKFURT', 'TOKYO', 'HONG KONG']);
    expect(underlyingFallback(TTWO)).toMatchObject({ unavailable: 'provider_unavailable', symbol: 'TTWO' });
    expect(underlyingFallback(priv)).toMatchObject({ unavailable: 'private' });
  });

  it('a restarted service reuses the stored calendar before any network call, discards one that no longer covers today, and the refresh saves the new one', async () => {
    const t = et('2026-10-27', '10:13');
    const saved: { days: CalendarDay[]; at: number }[] = [];
    const store = (entry: { days: CalendarDay[]; at: number } | null) => ({ load: async () => entry, save: async (e: { days: CalendarDay[]; at: number }) => void saved.push(e) });
    const calls: string[] = [];
    const warm = new UnderlyingService({ client: scriptedAlpaca({}, calls, () => t), log: silentLogger, now: () => t, skipProbe: true, calendarStore: store({ days: CAL, at: t - 3_600_000 }) });
    expect(await warm.restoreCalendar()).toBe(true);
    expect(warm.session(t)?.session).toBe('core'); // classified with zero upstream calls
    expect(warm.marketStatus(t).us?.session).toBe('core');
    expect(calls).toHaveLength(0);
    // A stored calendar that does not cover today is ignored (never a stale guess).
    const stale = new UnderlyingService({ client: scriptedAlpaca({}, [], () => t), log: silentLogger, now: () => t, skipProbe: true, calendarStore: store({ days: CAL.filter((d) => d.date < '2026-10-01'), at: 0 }) });
    expect(await stale.restoreCalendar()).toBe(false);
    expect(stale.session(t)).toBeNull();
    // The cold service's first refresh fetches the calendar and stores it for the next start.
    const cold = new UnderlyingService({ client: scriptedAlpaca({}, [], () => t), log: silentLogger, now: () => t, skipProbe: true, calendarStore: store(null) });
    expect(await cold.restoreCalendar()).toBe(false);
    await cold.refreshNow();
    expect(saved).toHaveLength(1);
    expect(saved[0]!.days.length).toBe(CAL.length);
    expect(cold.session(t)?.session).toBe('core');
  });

  it('the capability probe records status codes per endpoint / feed without credentials and settles the feed choices', async () => {
    const t = et('2026-10-27', '10:13');
    const script: Script = { snapshots: { TTWO: { latestQuote: { t: iso(t), bp: 1, ap: 1.1, bs: 1, as: 1, z: 'B' } } }, assets: { TTWO: { symbol: 'TTWO', name: 'Take-Two', exchange: 'NASDAQ', status: 'active', tradable: true, class: 'us_equity' } }, barsSipStatus: 403 };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t });
    const cap = await svc.probe();
    expect(cap).toMatchObject({ snapshotsIex: true, quotesIex: true, tradesIex: true, quotesDelayedSip: false, quotesOvernight: false, barsSip: false, barsIex: true, corporateActions: true, clock: true, calendar: true, assets: true, tradingHost: 'https://paper-api.alpaca.markets' });
    expect(JSON.stringify(cap)).not.toContain('SECRET');
    expect(cap.results['asset_SPCX']).toMatchObject({ status: 404 });
    expect(cap.results['quotes_delayed_sip']).toMatchObject({ status: 403 });
  });
});

// ---- Research capture: batched Meteora refresh --------------------------------------------------

describe('research capture reuses live state and batches Meteora listings', () => {
  it('an idle capture lists every asset’s pools in a handful of filtered calls (not one per asset); a fresh universe is not re-fetched; rows carry the pool figures', async () => {
    const A = addr('rsrch-a');
    const B = addr('rsrch-b');
    const C = addr('rsrch-c');
    const pa = meteoraPoolJson({ address: addr('pa'), x: A, xSymbol: 'AAA', y: USDC, ySymbol: 'USDC', volume: { '1h': 1_000, '24h': 9_000 }, tvl: 20_000 });
    const pa2 = meteoraPoolJson({ address: addr('pa2'), x: WSOL, xSymbol: 'SOL', y: A, ySymbol: 'AAA', volume: { '1h': 500, '24h': 4_000 }, tvl: 8_000 }); // asset on the Y side
    const pb = meteoraPoolJson({ address: addr('pb'), x: B, xSymbol: 'BBB', y: WSOL, ySymbol: 'SOL', volume: { '1h': 300, '24h': 2_000 }, tvl: 5_000 });
    const pc = meteoraPoolJson({ address: addr('pc'), x: C, xSymbol: 'CCC', y: USDC, ySymbol: 'USDC', volume: { '1h': 50, '24h': 700 }, tvl: 3_000, damm: { dynamic: false } });
    const junk = meteoraPoolJson({ address: addr('junk'), x: A, xSymbol: 'AAA', y: addr('meme'), ySymbol: 'MEME', volume: { '1h': 99_999 }, tvl: 1 }); // not an eligible quote
    const calls: string[] = [];
    let t = et('2026-10-27', '10:13');
    const core = liveCore({ fetchFn: dexApis({ dlmm: { [A]: [pa, pa2, junk], [B]: [pb] }, damm: { [C]: [pc] } }, calls), now: () => t });
    core.setUniverse([
      { mint: A, pools: [{ address: pa.address, dexId: 'meteora', baseMint: A, quoteMint: USDC, poolCreatedAt: null }, { address: pa2.address, dexId: 'meteora', baseMint: WSOL, quoteMint: A, poolCreatedAt: null }] },
      { mint: B, pools: [{ address: pb.address, dexId: 'meteora', baseMint: B, quoteMint: WSOL, poolCreatedAt: null }] },
      { mint: C, pools: [{ address: pc.address, dexId: 'meteora-damm-v2', baseMint: C, quoteMint: USDC, poolCreatedAt: null }] },
    ]);
    // The central pool pass (LiveMarket alarm loop) keeps the universe current; the capture itself fetches nothing.
    await core.refreshPools();
    const before = calls.length;
    const r1 = await core.refreshForResearch();
    expect(calls.length).toBe(before);
    core.rankNow('1h'); // the ranking the live object publishes with every pool refresh
    const listCalls = () => calls.filter((u) => u.includes('filter_by='));
    const perAssetCalls = () => calls.filter((u) => u.includes('query='));
    // DLMM: X side + Y side for {A, B}; DAMM v2: X + Y for {C} → 4 list calls, no per-asset listing.
    expect(listCalls()).toHaveLength(4);
    expect(perAssetCalls()).toHaveLength(0);
    expect(r1).toMatchObject({ assets: 3, refreshedAssets: 3, calls: 0 });
    expect(listCalls().some((u) => decodeURIComponent(u).includes(`token_x=[${A},${B}]`))).toBe(true);
    const snap = core.snapshot({ tf: '1h', tokens: [A, B, C], assets: core.universeAssets(), mode: 'visible' });
    expect(core.pools.get(pa.address)?.volume['1h']).toBe(1_000);
    expect(core.pools.get(pa2.address)?.liquidityUsd).toBe(8_000);
    expect(core.pools.get(pb.address)?.volume['24h']).toBe(2_000);
    expect(core.pools.get(pc.address)?.volume['1h']).toBe(50);
    expect(core.pools.has(junk.address)).toBe(false);
    expect(snap.lpReady).toBe(true);
    // Rows: best SOL / USDC pool figures per asset from the same live state.
    const svc = new UnderlyingService({ client: null, log: silentLogger, now: () => t, skipProbe: true });
    const assets = [
      { mint: A, symbol: 'AAA', name: 'AAA', issuer_id: 'backpack', asset_type: 'stock' as const, underlying_symbol: 'AAA', underlying_name: 'AAA Inc', isin: null, metadata_json: JSON.stringify({ exchange: 'US' }), current_transfer_fee_bps: 0 },
      { mint: C, symbol: 'CCC', name: 'CCC', issuer_id: 'prestocks', asset_type: 'private_equity' as const, underlying_symbol: null, underlying_name: 'CCC', isin: null, metadata_json: null, current_transfer_fee_bps: 100 },
    ];
    const poolsByMint = new Map([[A, [{ address: pa.address, quoteMint: USDC }, { address: pa2.address, quoteMint: WSOL }]], [C, [{ address: pc.address, quoteMint: USDC }]]]);
    const { rows, mappings } = buildResearchRows({ now: t, bucketAt: bucketOf(t), assets, live: snap, poolsByMint, underlying: svc });
    expect(mappings.filter((m) => m.priced)).toHaveLength(1);
    expect(rows).toHaveLength(1); // private assets are not research rows
    expect(rows[0]).toMatchObject({ mint: A, underlyingSymbol: 'AAA', bestUsdcPool: pa.address, bestSolPool: pa2.address, usdcVol1h: 1_000, usdcTvl: 20_000, solTvl: 8_000, unavailable: 'not_configured' });
    // Within the pool cadence the central pass fetches nothing again; a capture never does.
    t += 10_000;
    await core.refreshPools();
    const r2 = await core.refreshForResearch();
    expect(r2).toMatchObject({ calls: 0 });
    expect(core.hasInterest()).toBe(false); // a capture registers no interest
    expect(listCalls()).toHaveLength(4);
    // Past the cadence: another batched central pass.
    t += 60_000;
    await core.refreshPools();
    await core.refreshForResearch();
    expect(listCalls()).toHaveLength(8);
  });
});

// ---- Research snapshots in D1 --------------------------------------------------------

describe('research snapshots (D1)', () => {
  beforeEach(resetDb);
  const row = (mint: string, bucketAt: number, over: Partial<ResearchRow> = {}): ResearchRow => ({
    bestSolDex: null,
    bestUsdcDex: null,
    venues: [],
    sessionOpenAt: null,
    minutesFromOpen: null,
    dexVol1h: { meteora: null, raydium: null, orca: null },
    dexFees1h: { meteora: null, raydium: null, orca: null },
    bucketAt,
    mint,
    capturedAt: bucketAt + 3_000,
    symbol: 'TTWO',
    issuerId: 'backpack',
    underlyingSymbol: 'TTWO',
    refPrice: 203.69,
    refAt: bucketAt - 60_000,
    refKind: 'last_close',
    refFeed: 'sip_daily',
    session: 'closed',
    tokenPrice: 210.09,
    tokenAt: bucketAt,
    divergencePct: 3.14,
    bestSolPool: addr('sol-pool'),
    bestUsdcPool: addr('usdc-pool'),
    solTvl: 72_300,
    usdcTvl: 18_700,
    solVol1h: 24_200,
    usdcVol1h: 101_000,
    solVol24h: 300_000,
    usdcVol24h: 900_000,
    solFees1h: 22,
    usdcFees1h: 10,
    solLp1h: 83,
    usdcLp1h: 92,
    solVolTvl1h: 0.33,
    usdcVolTvl1h: 5.4,
    tokenVol1h: 1_900_000,
    tokenVol24h: 20_000_000,
    transferFeeBps: 0,
    unavailable: null,
    ...over,
  });

  it('writes are idempotent per (mint, 5-minute bucket): a retried capture never duplicates a row; different buckets accumulate', async () => {
    const b = bucketOf(Date.UTC(2026, 9, 27, 14, 13, 45));
    expect(b).toBe(Date.UTC(2026, 9, 27, 14, 10));
    await storeResearch(env.DB, [row(addr('a'), b), row(addr('b'), b)]);
    await storeResearch(env.DB, [row(addr('a'), b, { tokenPrice: 999 }), row(addr('b'), b)]); // retry after a lost reply
    await storeResearch(env.DB, [row(addr('a'), b + 300_000)]);
    const st = await researchStats(env.DB);
    expect(st).toEqual({ rows: 3, oldestBucket: b, newestBucket: b + 300_000, mints: 2 });
    const first = await env.DB.prepare(`SELECT token_price, divergence_pct, session, ref_kind FROM underlying_snapshots WHERE mint = ?1 AND bucket_at = ?2`).bind(addr('a'), b).first<{ token_price: number; divergence_pct: number; session: string; ref_kind: string }>();
    expect(first).toEqual({ token_price: 210.09, divergence_pct: 3.14, session: 'closed', ref_kind: 'last_close' });
    expect(await storeResearch(env.DB, [])).toBe(0);
  });

  it('90-day retention: housekeeping deletes only rows older than the retention (bounded), configurable, and touches nothing else', async () => {
    const now = Date.UTC(2026, 9, 27, 14, 10);
    const day = 86_400_000;
    await storeResearch(env.DB, [row(addr('old'), bucketOf(now - 91 * day)), row(addr('edge'), bucketOf(now - 89 * day)), row(addr('new'), bucketOf(now - day))]);
    await env.DB.prepare(`INSERT INTO discovery_events (occurred_at, event_type) VALUES (?1, 'asset_admitted')`).bind(now - 80 * day).run();
    expect(await pruneResearch(env.DB, now, 90 * day)).toBe(1);
    expect((await researchStats(env.DB)).rows).toBe(2);
    expect(await pruneResearch(env.DB, now, 90 * day)).toBe(0);
    // Shorter retention via configuration.
    const ctx = testContext({ now: () => now, vars: { UNDERLYING_RESEARCH_RETENTION_DAYS: '30' } });
    expect(ctx.config.researchRetentionMs).toBe(30 * day);
    expect(loadConfig({ DB: env.DB } as unknown as Env).researchRetentionMs).toBe(90 * day);
    const result = await runJob(ctx, 'housekeeping');
    expect(result.ok).toBe(true);
    expect(result.stats['deletedResearch']).toBe(1); // the 89-day row
    expect((await researchStats(env.DB)).rows).toBe(1);
    expect((await env.DB.prepare(`SELECT COUNT(*) AS n FROM discovery_events`).first<{ n: number }>())?.n).toBe(1);
    // Bounded delete.
    await storeResearch(env.DB, Array.from({ length: 5 }, (_, i) => row(addr(`m${i}`), bucketOf(now - 100 * day))));
    expect(await pruneResearch(env.DB, now, 90 * day, 2)).toBe(2);
  });
});

// ---- API integration: underlying on the Markets page, market status, secrets -----------------------

describe('API: underlying field, market status and secret handling', () => {
  beforeEach(resetDb);
  const SECRETS = { ALPACA_API_KEY_ID: 'alp-key-SECRET-7', ALPACA_API_SECRET_KEY: 'alp-secret-SECRET-8', ADMIN_TOKEN: 'admin-SECRET-3' };
  const withSecrets = { ...env, ...SECRETS } as unknown as Env;

  it('every asset carries an underlying view: a priced one from the live service, private / unsupported ones with their reason; nothing leaks the keys', async () => {
    const TTWO = addr('TTWO-api');
    const OPENAI = addr('OPENAI-api');
    const ctx = testContext({
      sources: [
        staticSource('rwa:issuer', 'first_party', [
          rwaAsset(TTWO, 'TTWO', { issuerId: 'backpack', issuerName: 'Backpack Securities', underlyingSymbol: 'TTWO', underlyingName: 'Take-Two Interactive Software, Inc.', metadata: { backpackSymbol: 'TTWO.US', exchange: 'US' } }),
          rwaAsset(OPENAI, 'OPENAI', { issuerId: 'prestocks', issuerName: 'PreStocks', assetType: 'private_equity', underlyingSymbol: null, underlyingName: 'OpenAI' }),
        ]),
      ],
    });
    await syncRwaSources(ctx);
    const t = et('2026-10-27', '10:13');
    const svc = new UnderlyingService({ client: scriptedAlpaca({ snapshots: { TTWO: { latestQuote: { t: iso(t - 8_000), bp: 203.8, ap: 203.88, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: null, prevDailyBar: bar('2026-10-26', 203.69) } } }, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    const core = liveCore();
    // A live service shaped like the LiveMarket object: core values plus underlying views from the service.
    const live: LiveService = {
      async request(req: LiveRequest): Promise<LiveResponse> {
        const res = await core.request(req);
        if (req.underlying?.length) {
          await svc.request(req.underlying, { wait: true });
          await svc.refreshNow();
          res.underlying = Object.fromEntries(req.underlying.map((m) => [m.mint, svc.view(m, { price: 204.41, at: t }, t)]));
        }
        return res;
      },
    };
    const app = createApp({ live: () => live, marketStatus: async () => svc.marketStatus(t) });
    const res = await app.request('/api/assets?timeframe=1h&markets=all', {}, withSecrets);
    expect(res.status).toBe(200);
    const text = await res.text();
    for (const s of Object.values(SECRETS)) expect(text).not.toContain(s);
    expect(text).not.toMatch(/ALPACA_API|APCA-API/);
    const body = JSON.parse(text) as AssetListResponse;
    const ttwo = body.items.find((a) => a.mint === TTWO)!;
    expect(ttwo.underlying).toMatchObject({ symbol: 'TTWO', type: 'equity', session: 'core', sessionLabel: 'NASDAQ · CORE', reference: { price: 203.84, sourceLabel: 'IEX reference' }, divergence: { kind: 'premium', comparison: 'TOKEN / UNDERLYING' }, unavailable: null, provenance: 'backpack:exchange=US' });
    const openai = body.items.find((a) => a.mint === OPENAI)!;
    expect(openai.underlying).toMatchObject({ type: 'private', symbol: null, reference: null, divergence: null, unavailable: 'private' });
    // Market status: public, cached briefly, five markets, US from the calendar.
    const ms = await app.request('/api/markets/status', {}, withSecrets);
    expect(ms.status).toBe(200);
    expect(ms.headers.get('cache-control')).toBe('public, max-age=15');
    const status = (await ms.json()) as { markets: { city: string; phase: string }[]; us: { session: string } | null };
    expect(status.markets.map((m) => m.city)).toEqual(['NEW YORK', 'LONDON', 'FRANKFURT', 'TOKYO', 'HONG KONG']);
    expect(status.us?.session).toBe('core');
    expect(status.markets[0]?.phase).toBe('open');
  });

  it('without the Alpaca secrets the Markets page still works and the underlying reads as not configured / unavailable', async () => {
    const TTWO = addr('TTWO-noalp');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(TTWO, 'TTWO', { issuerId: 'backpack', issuerName: 'Backpack Securities', metadata: { exchange: 'US' } })])] });
    await syncRwaSources(ctx);
    expect(loadConfig({ DB: env.DB } as unknown as Env).alpaca).toBeNull();
    expect(loadConfig({ DB: env.DB, ALPACA_API_KEY_ID: 'k', ALPACA_API_SECRET_KEY: '' } as unknown as Env).alpaca).toBeNull();
    // The reversible switch: secrets present but UNDERLYING_MARKET_DATA=off → no client is built (no Alpaca request can be made).
    expect(loadConfig({ DB: env.DB, ALPACA_API_KEY_ID: 'k', ALPACA_API_SECRET_KEY: 's' } as unknown as Env).alpaca).toEqual({ keyId: 'k', secretKey: 's' });
    const off = loadConfig({ DB: env.DB, ALPACA_API_KEY_ID: 'k', ALPACA_API_SECRET_KEY: 's', UNDERLYING_MARKET_DATA: 'off' } as unknown as Env);
    expect(off.alpaca).toBeNull();
    expect(off.underlyingMarketData).toBe(false);
    expect(loadConfig({ DB: env.DB, UNDERLYING_MARKET_DATA: 'ON' } as unknown as Env).underlyingMarketData).toBe(true);
    const app = createApp({ live: () => liveCore() });
    const body = (await (await app.request('/api/assets?timeframe=1h&markets=all', {}, env)).json()) as AssetListResponse;
    expect(body.items[0]?.underlying).toMatchObject({ symbol: 'TTWO', reference: null, divergence: null, unavailable: 'provider_unavailable' });
    const ms = (await (await app.request('/api/markets/status', {}, env)).json()) as { markets: { city: string; source: string }[]; us: null };
    expect(ms.us).toBeNull();
    expect(ms.markets[0]).toMatchObject({ city: 'NEW YORK', source: 'none' });
    expect(ms.markets[1]).toMatchObject({ city: 'LONDON', source: 'calendar' });
  });

  it('the diagnostics endpoint is owner-only (404 without a configured token, 401 without / with a wrong bearer)', async () => {
    const app = createApp({ live: () => liveCore() });
    expect((await app.request('/api/underlying/diagnostics', {}, env)).status).toBe(404);
    expect((await app.request('/api/underlying/diagnostics', {}, withSecrets)).status).toBe(401);
    expect((await app.request('/api/underlying/diagnostics', { headers: { authorization: 'Bearer wrong' } }, withSecrets)).status).toBe(401);
  });

  it('the Alpaca client sends credentials only as request headers and never logs or embeds them', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const logged: string[] = [];
    const log = { ...silentLogger, warn: (e: string, f?: Record<string, unknown>) => logged.push(JSON.stringify({ e, f })), error: (e: string, f?: Record<string, unknown>) => logged.push(JSON.stringify({ e, f })) };
    const fetchFn = async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
      return new Response('{"message":"boom"}', { status: 500 });
    };
    const client = new AlpacaClient({ http: createHttpClient(log, fetchFn, async () => undefined), log, now: Date.now, credentials: { keyId: 'alp-key-SECRET-7', secretKey: 'alp-secret-SECRET-8' }, fetchFn });
    await expect(client.snapshots(['TTWO'], 'iex')).rejects.toThrow();
    expect(seen.length).toBeGreaterThan(0);
    for (const s of seen) {
      expect(s.headers['apca-api-key-id']).toBe('alp-key-SECRET-7');
      expect(s.url).not.toContain('SECRET');
    }
    expect(logged.length).toBeGreaterThan(0);
    expect(logged.join('\n')).not.toContain('SECRET');
  });
});

// ---- Premium / discount describes one moment (24 Nov 2026 audit, item 7) ---------------------------------------------

describe('premium / discount: only from a current token price and a reference of the same moment', () => {
  const TT = mapUnderlying(base());
  const coreSvc = async (t: number, quoteAt: number, extra: Partial<Script> = {}) => {
    const script: Script = {
      snapshots: { TTWO: { latestQuote: { t: iso(quoteAt), bp: 203.8, ap: 203.88, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-27', 203.9), prevDailyBar: bar('2026-10-26', 203.69) } },
      ...extra,
    };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    await svc.request([TT], { wait: true });
    await svc.refreshNow();
    return svc;
  };

  it('a live reference and a current token price: compared as live, with both times', async () => {
    const t = et('2026-10-27', '10:13');
    const svc = await coreSvc(t, t - 8_000);
    const v = svc.view(TT, { price: 204.41, at: t - 5_000, freshUntil: t + 60_000 }, t);
    expect(v.divergence).toMatchObject({ basis: 'live', comparison: 'TOKEN / UNDERLYING', tokenAt: t - 5_000, referenceAt: t - 8_000 });
    expect(v.unavailable).toBeNull();
  });

  it('a stale token price (its scheduled refresh overdue) is never compared: — with the reason, the reference still shown', async () => {
    const t = et('2026-10-27', '10:13');
    const svc = await coreSvc(t, t - 8_000);
    const v = svc.view(TT, { price: 204.41, at: t - 10 * 60_000, freshUntil: t - 1 }, t);
    expect(v).toMatchObject({ divergence: null, unavailable: 'stale_token_price', reference: { price: 203.84 } });
  });

  it('a live reference observed more than 5 minutes from the token price is not compared (different moments)', async () => {
    const t = et('2026-10-27', '22:13'); // overnight: an indicative quote up to 20 minutes old is a valid reference…
    const svc = await coreSvc(t, t, { snapshots: { TTWO: { latestQuote: null, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-27', 203.9), prevDailyBar: bar('2026-10-26', 203.69) } }, overnight: { TTWO: { t: iso(t - 12 * 60_000), bp: 204.5, ap: 204.7, bs: 1, as: 1, z: 'N' } }, bars: { TTWO: [bar('2026-10-27', 203.9)] } });
    const v = svc.view(TT, { price: 205, at: t, freshUntil: t + 60_000 }, t);
    expect(v.reference).toMatchObject({ kind: 'overnight_quote' });
    expect(v).toMatchObject({ divergence: null, unavailable: 'unaligned_times' }); // …but not 12 minutes from the token price
    expect(DIVERGENCE_MAX_GAP_MS).toBe(5 * 60_000);
  });

  it('a 15-minute-delayed SIP reference is compared as DELAYED and never graded with live convergence-risk bands', async () => {
    const t = et('2026-10-27', '10:13');
    // IEX has nothing current (quote 10 minutes old); the delayed SIP quote carries the reference.
    const svc = await coreSvc(t, t - 10 * 60_000, { delayed: { TTWO: { t: iso(t - 17 * 60_000), bp: 194, ap: 194.2, bs: 1, as: 1, z: 'C' } } });
    const v = svc.view(TT, { price: 204.41, at: t, freshUntil: t + 60_000 }, t);
    expect(v.reference).toMatchObject({ kind: 'delayed_sip_quote' });
    expect(v.divergence).toMatchObject({ basis: 'delayed', comparison: 'TOKEN / DELAYED UNDERLYING' });
    expect(Math.abs(v.divergence!.pct)).toBeGreaterThan(4); // a gap that would read EXTREME against a live reference…
    expect(divergenceRisk(v.divergence!.pct, 'delayed')).toMatchObject({ level: 'none', label: null, basis: 'delayed' }); // …is not graded
    const html = renderToStaticMarkup(createElement(UnderlyingBlock, { u: v, tokenLive: true }));
    expect(html).toContain('Token / delayed<');
    expect(html).not.toMatch(/CONVERGENCE RISK|EXTREME DIVERGENCE/);
  });

  it('a closed market (weekend) keeps the useful comparison against the last close, labelled, with the last-close bands — never the live warning', async () => {
    const t = et('2026-10-31', '12:00'); // Saturday
    const script: Script = { snapshots: { TTWO: { latestQuote: { t: iso(et('2026-10-30', '15:59')), bp: 203.5, ap: 203.6, bs: 1, as: 1, z: 'B' }, latestTrade: null, minuteBar: null, dailyBar: bar('2026-10-30', 203.55), prevDailyBar: bar('2026-10-29', 201) } }, bars: { TTWO: [bar('2026-10-29', 201), bar('2026-10-30', 203.69)] } };
    const svc = new UnderlyingService({ client: scriptedAlpaca(script, [], () => t), log: silentLogger, now: () => t, skipProbe: true });
    await svc.request([TT], { wait: true });
    await svc.refreshNow();
    const v = svc.view(TT, { price: 214, at: t, freshUntil: t + 60_000 }, t); // +5.1 %
    expect(v.divergence).toMatchObject({ basis: 'close', comparison: 'TOKEN / LAST CLOSE' });
    expect(divergenceRisk(v.divergence!.pct, divergenceBasis(v.divergence!))).toMatchObject({ basis: 'close', label: 'HIGH REPRICING RISK' });
    const html = renderToStaticMarkup(createElement(UnderlyingBlock, { u: v, tokenLive: true }));
    expect(html).toContain('Token / last close');
    expect(html).not.toMatch(/CONVERGENCE RISK|EXTREME DIVERGENCE/);
  });

  it('the card says why there is no premium: a stale token price, or prices from different moments', () => {
    const u = (unavailable: UnderlyingView['unavailable']): UnderlyingView =>
      ({ symbol: 'TTWO', name: null, type: null, market: 'XNAS', marketLabel: 'NASDAQ', currency: 'USD', session: 'core', sessionLabel: 'NASDAQ · CORE', sessionDate: '2026-10-27', reference: { price: 203.84, at: Date.now() - 8_000, kind: 'quote_mid', feed: 'iex', sourceLabel: 'IEX reference', sessionDate: '2026-10-27', isClose: false }, divergence: null, unavailable, provenance: null }) as unknown as UnderlyingView;
    expect(renderToStaticMarkup(createElement(UnderlyingBlock, { u: u('stale_token_price'), tokenLive: true }))).toContain('The token price is not current');
    expect(renderToStaticMarkup(createElement(UnderlyingBlock, { u: u('unaligned_times'), tokenLive: true }))).toContain('more than 5 minutes apart');
  });

  it('divergenceBasis reads responses of earlier versions (no basis field) from their comparison label', () => {
    expect(divergenceBasis({ comparison: 'TOKEN / LAST CLOSE' })).toBe('close');
    expect(divergenceBasis({ comparison: 'TOKEN / UNDERLYING' })).toBe('live');
    expect(divergenceRisk(3, false).basis).toBe('live'); // the boolean form still works
  });
});
