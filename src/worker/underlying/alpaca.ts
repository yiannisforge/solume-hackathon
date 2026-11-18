/**
 * Alpaca Market Data (Basic plan) and Trading API (clock / calendar / assets)
 * adapter. Credentials come from Worker secrets only, travel in request headers
 * only, and never appear in logs, responses or thrown errors.
 *
 * Multi-symbol endpoints are used throughout (one call for many symbols); every
 * call goes through a spacing gate so the account's 200 req/min limit is never
 * approached. Feed entitlements are NOT assumed: a 403 is reported as
 * "not entitled" and the caller chooses another path.
 */
import { z } from 'zod';
import type { HttpClient } from '../lib/http';
import { ProviderError } from '../lib/http';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';
import type { RequestGate } from '../lib/rate-budget';
import { chunk, num, parseTime } from '../lib/util';

export const DATA_BASE = 'https://data.alpaca.markets';
export const TRADING_BASES = ['https://paper-api.alpaca.markets', 'https://api.alpaca.markets'] as const;
export const PROVIDER_ID = 'market:alpaca';
/** Symbols per multi-symbol request (URL length stays well under limits). */
const SYMBOLS_PER_CALL = 100;

export type AlpacaFeed = 'iex' | 'sip' | 'delayed_sip' | 'overnight' | 'boats';

export interface AlpacaCredentials {
  keyId: string;
  secretKey: string;
}

export interface RawQuote {
  /** Quote time (epoch ms). */
  t: number;
  bp: number;
  ap: number;
  bs: number;
  as: number;
  /** Tape: A/B/C regular, N overnight. */
  z: string | null;
}
export interface RawTrade {
  t: number;
  p: number;
  s: number;
}
export interface RawBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
export interface RawSnapshot {
  latestQuote: RawQuote | null;
  latestTrade: RawTrade | null;
  minuteBar: RawBar | null;
  dailyBar: RawBar | null;
  prevDailyBar: RawBar | null;
}
export interface CalendarDay {
  /** YYYY-MM-DD (America/New_York). */
  date: string;
  /** "09:30" */
  open: string;
  /** "16:00" or an early close such as "13:00". */
  close: string;
  /** "04:00" (extended hours start). */
  sessionOpen: string;
  /** "20:00" (extended hours end). */
  sessionClose: string;
}
export interface AlpacaAsset {
  symbol: string;
  name: string;
  exchange: string;
  status: string;
  tradable: boolean;
  assetClass: string;
  cusip: string | null;
}
export interface SplitAction {
  kind: 'forward_split' | 'reverse_split' | 'unit_split';
  symbol: string;
  exDate: string | null;
  processDate: string | null;
  oldRate: number | null;
  newRate: number | null;
}

const quoteSchema = z.object({ t: z.string(), bp: z.number().nullish(), ap: z.number().nullish(), bs: z.number().nullish(), as: z.number().nullish(), z: z.string().nullish() });
const tradeSchema = z.object({ t: z.string(), p: z.number(), s: z.number().nullish() });
const barSchema = z.object({ t: z.string(), o: z.number(), h: z.number(), l: z.number(), c: z.number(), v: z.number().nullish() });

function toQuote(raw: unknown): RawQuote | null {
  const p = quoteSchema.safeParse(raw);
  if (!p.success) return null;
  const t = parseTime(p.data.t);
  if (t === null) return null;
  return { t, bp: p.data.bp ?? 0, ap: p.data.ap ?? 0, bs: p.data.bs ?? 0, as: p.data.as ?? 0, z: p.data.z ?? null };
}
function toTrade(raw: unknown): RawTrade | null {
  const p = tradeSchema.safeParse(raw);
  if (!p.success) return null;
  const t = parseTime(p.data.t);
  return t === null ? null : { t, p: p.data.p, s: p.data.s ?? 0 };
}
function toBar(raw: unknown): RawBar | null {
  const p = barSchema.safeParse(raw);
  if (!p.success) return null;
  const t = parseTime(p.data.t);
  return t === null ? null : { t, o: p.data.o, h: p.data.h, l: p.data.l, c: p.data.c, v: p.data.v ?? 0 };
}

/** "Not entitled" (HTTP 403) is a normal answer on the Basic plan for some feeds. */
export class NotEntitledError extends Error {
  constructor(readonly what: string) {
    super(`Alpaca: not entitled to ${what}`);
    this.name = 'NotEntitledError';
  }
}

export interface AlpacaDeps {
  http: HttpClient;
  log: Logger;
  now: () => number;
  credentials: AlpacaCredentials;
  /** Spacing between calls (the Basic plan allows 200 / min). */
  gate?: RequestGate;
  /** Raw fetch for the capability probe (status + rate-limit headers); defaults to global fetch. */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}

export class AlpacaClient {
  /** Which trading base answered for these keys (paper or live), once known. */
  private tradingBase: string | null = null;
  calls = 0;

  constructor(private readonly deps: AlpacaDeps) {}

  private get headers(): Record<string, string> {
    return { 'APCA-API-KEY-ID': this.deps.credentials.keyId, 'APCA-API-SECRET-KEY': this.deps.credentials.secretKey };
  }

  private async get<T>(url: string, what: string, opts: { allowNotFound?: boolean; timeoutMs?: number } = {}): Promise<T | null> {
    await this.deps.gate?.acquire();
    this.calls++;
    try {
      return await this.deps.http.getJson<T>(url, { provider: PROVIDER_ID, headers: this.headers, timeoutMs: opts.timeoutMs ?? 10_000, retries: 1, allowNotFound: opts.allowNotFound ?? false });
    } catch (err) {
      if (err instanceof ProviderError && err.status === 403) throw new NotEntitledError(what);
      throw err;
    }
  }

  // ---- Market data ----------------------------------------------------------------

  /** One snapshot per symbol (latest quote / trade, minute, daily and previous daily bar) on one feed. */
  async snapshots(symbols: string[], feed: AlpacaFeed): Promise<Map<string, RawSnapshot>> {
    const out = new Map<string, RawSnapshot>();
    for (const part of chunk(symbols, SYMBOLS_PER_CALL)) {
      const json = await this.get<Record<string, unknown>>(`${DATA_BASE}/v2/stocks/snapshots?symbols=${encodeURIComponent(part.join(','))}&feed=${feed}`, `snapshots (${feed})`);
      if (!json || typeof json !== 'object') continue;
      for (const [symbol, raw] of Object.entries(json)) {
        if (!raw || typeof raw !== 'object') continue;
        const s = raw as Record<string, unknown>;
        out.set(symbol, { latestQuote: toQuote(s['latestQuote']), latestTrade: toTrade(s['latestTrade']), minuteBar: toBar(s['minuteBar']), dailyBar: toBar(s['dailyBar']), prevDailyBar: toBar(s['prevDailyBar']) });
      }
    }
    return out;
  }

  async latestQuotes(symbols: string[], feed: AlpacaFeed): Promise<Map<string, RawQuote>> {
    const out = new Map<string, RawQuote>();
    for (const part of chunk(symbols, SYMBOLS_PER_CALL)) {
      const json = await this.get<{ quotes?: Record<string, unknown> }>(`${DATA_BASE}/v2/stocks/quotes/latest?symbols=${encodeURIComponent(part.join(','))}&feed=${feed}`, `latest quotes (${feed})`);
      for (const [symbol, raw] of Object.entries(json?.quotes ?? {})) {
        const q = toQuote(raw);
        if (q) out.set(symbol, q);
      }
    }
    return out;
  }

  async latestTrades(symbols: string[], feed: AlpacaFeed): Promise<Map<string, RawTrade>> {
    const out = new Map<string, RawTrade>();
    for (const part of chunk(symbols, SYMBOLS_PER_CALL)) {
      const json = await this.get<{ trades?: Record<string, unknown> }>(`${DATA_BASE}/v2/stocks/trades/latest?symbols=${encodeURIComponent(part.join(','))}&feed=${feed}`, `latest trades (${feed})`);
      for (const [symbol, raw] of Object.entries(json?.trades ?? {})) {
        const t = toTrade(raw);
        if (t) out.set(symbol, t);
      }
    }
    return out;
  }

  /**
   * Daily bars per symbol, oldest first. `endMs` must be ≥ 15 minutes in the past for the
   * SIP feed on the Basic plan (documented: historical SIP data older than 15 minutes is included).
   */
  dailyBars(symbols: string[], feed: AlpacaFeed, startMs: number, endMs: number): Promise<Map<string, RawBar[]>> {
    return this.bars(symbols, feed, '1Day', startMs, endMs, 5);
  }

  /**
   * Bars per symbol (oldest first) for a timeframe, paginated. Symbols are sent `perCall` at a time (the minute-bar
   * backfill keeps each call's bar count under the 10,000 page limit). SIP: `endMs` ≥ 15 min in the past (Basic plan).
   */
  async bars(symbols: string[], feed: AlpacaFeed, timeframe: '1Min' | '1Day', startMs: number, endMs: number, maxPages = 5, perCall = SYMBOLS_PER_CALL): Promise<Map<string, RawBar[]>> {
    const out = new Map<string, RawBar[]>();
    const iso = (t: number) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const what = `${timeframe === '1Day' ? 'daily' : 'minute'} bars (${feed})`;
    for (const part of chunk(symbols, perCall)) {
      let pageToken: string | null = null;
      for (let page = 0; page < maxPages; page++) {
        const pageParam: string = pageToken ? `&page_token=${encodeURIComponent(pageToken)}` : '';
        const url: string = `${DATA_BASE}/v2/stocks/bars?symbols=${encodeURIComponent(part.join(','))}&timeframe=${timeframe}&feed=${feed}&adjustment=raw&limit=10000&start=${iso(startMs)}&end=${iso(endMs)}${pageParam}`;
        const json: { bars?: Record<string, unknown[]>; next_page_token?: string | null } | null = await this.get(url, what, { timeoutMs: 20_000 });
        for (const [symbol, raws] of Object.entries(json?.bars ?? {})) {
          const bars = (Array.isArray(raws) ? raws : []).map(toBar).filter((b): b is RawBar => b !== null);
          out.set(symbol, [...(out.get(symbol) ?? []), ...bars]);
        }
        pageToken = json?.next_page_token ?? null;
        if (!pageToken) break;
      }
    }
    for (const bars of out.values()) bars.sort((a, b) => a.t - b.t);
    return out;
  }

  /** Splits (forward / reverse / unit) processed or going ex in [start, end] (YYYY-MM-DD). */
  async splits(symbols: string[], start: string, end: string): Promise<SplitAction[]> {
    const out: SplitAction[] = [];
    for (const part of chunk(symbols, SYMBOLS_PER_CALL)) {
      const url = `${DATA_BASE}/v1/corporate-actions?symbols=${encodeURIComponent(part.join(','))}&types=forward_split,reverse_split,unit_split&start=${start}&end=${end}&limit=1000`;
      const json = await this.get<{ corporate_actions?: Record<string, unknown[]> }>(url, 'corporate actions');
      const ca = json?.corporate_actions ?? {};
      for (const [key, kind] of [
        ['forward_splits', 'forward_split'],
        ['reverse_splits', 'reverse_split'],
        ['unit_splits', 'unit_split'],
      ] as const) {
        for (const raw of ca[key] ?? []) {
          const r = raw as Record<string, unknown>;
          if (typeof r['symbol'] !== 'string') continue;
          out.push({ kind, symbol: r['symbol'], exDate: typeof r['ex_date'] === 'string' ? r['ex_date'] : null, processDate: typeof r['process_date'] === 'string' ? r['process_date'] : null, oldRate: num(r['old_rate']), newRate: num(r['new_rate']) });
        }
      }
    }
    return out;
  }

  // ---- Trading API (clock / calendar / assets) -------------------------------------------

  /** The trading base that accepts these keys (paper first, then live); null when neither does. */
  private async trading<T>(path: string, what: string, allowNotFound = false): Promise<T | null> {
    const bases = this.tradingBase ? [this.tradingBase] : [...TRADING_BASES];
    let last: unknown = null;
    for (const base of bases) {
      try {
        const res = await this.get<T>(`${base}${path}`, what, { allowNotFound });
        this.tradingBase = base;
        return res;
      } catch (err) {
        last = err;
        // Wrong key kind (paper keys on the live host or vice versa) answers 401 / 403: try the other base.
        const status = err instanceof ProviderError ? err.status : err instanceof NotEntitledError ? 403 : null;
        if (status !== 401 && status !== 403) throw err;
      }
    }
    throw last instanceof Error ? last : new Error(`Alpaca trading API: ${errorMessage(last)}`);
  }

  async clock(): Promise<{ timestamp: number; isOpen: boolean; nextOpen: number | null; nextClose: number | null } | null> {
    const json = await this.trading<{ timestamp: string; is_open: boolean; next_open?: string; next_close?: string }>('/v2/clock', 'clock');
    if (!json) return null;
    return { timestamp: parseTime(json.timestamp) ?? this.deps.now(), isOpen: Boolean(json.is_open), nextOpen: parseTime(json.next_open), nextClose: parseTime(json.next_close) };
  }

  /** Trading days in [start, end] (YYYY-MM-DD): holidays are simply absent; early closes carry an earlier `close`. */
  async calendar(start: string, end: string): Promise<CalendarDay[]> {
    const json = await this.trading<unknown[]>(`/v2/calendar?start=${start}&end=${end}`, 'calendar');
    const hhmm = (v: unknown): string | null => {
      if (typeof v !== 'string') return null;
      const m = /^(\d{2}):?(\d{2})$/.exec(v.trim());
      return m ? `${m[1]}:${m[2]}` : null;
    };
    const out: CalendarDay[] = [];
    for (const raw of Array.isArray(json) ? json : []) {
      const r = raw as Record<string, unknown>;
      const date = typeof r['date'] === 'string' ? r['date'] : null;
      const open = hhmm(r['open']);
      const close = hhmm(r['close']);
      if (!date || !open || !close) continue;
      out.push({ date, open, close, sessionOpen: hhmm(r['session_open']) ?? '04:00', sessionClose: hhmm(r['session_close']) ?? '20:00' });
    }
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }

  /** One asset by symbol (null = unknown to Alpaca). */
  async asset(symbol: string): Promise<AlpacaAsset | null> {
    const json = await this.trading<Record<string, unknown>>(`/v2/assets/${encodeURIComponent(symbol)}`, 'assets', true);
    if (!json || typeof json['symbol'] !== 'string') return null;
    return {
      symbol: json['symbol'],
      name: typeof json['name'] === 'string' ? json['name'] : '',
      exchange: typeof json['exchange'] === 'string' ? json['exchange'] : '',
      status: typeof json['status'] === 'string' ? json['status'] : '',
      tradable: json['tradable'] === true,
      assetClass: typeof json['class'] === 'string' ? json['class'] : '',
      cusip: typeof json['cusip'] === 'string' && json['cusip'] !== '' ? json['cusip'] : null,
    };
  }

  // ---- Capability probe --------------------------------------------------------------

  /**
   * One raw call for the capability probe: HTTP status, rate-limit headers and a small
   * sample of the body. Never throws; never includes credentials in its result.
   */
  async probeCall(url: string): Promise<{ status: number; rateLimit: { limit: string | null; remaining: string | null; reset: string | null }; body: unknown; error: string | null }> {
    await this.deps.gate?.acquire();
    this.calls++;
    const fetchFn = this.deps.fetchFn ?? ((u, init) => fetch(u, init));
    try {
      const res = await fetchFn(url, { headers: { accept: 'application/json', ...this.headers }, signal: AbortSignal.timeout(10_000) });
      let body: unknown = null;
      try {
        body = await res.json();
      } catch {
        body = null;
      }
      return { status: res.status, rateLimit: { limit: res.headers.get('x-ratelimit-limit'), remaining: res.headers.get('x-ratelimit-remaining'), reset: res.headers.get('x-ratelimit-reset') }, body, error: null };
    } catch (err) {
      return { status: 0, rateLimit: { limit: null, remaining: null, reset: null }, body: null, error: errorMessage(err) };
    }
  }

  get tradingHost(): string | null {
    return this.tradingBase;
  }
}
