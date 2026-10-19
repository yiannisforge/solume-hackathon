import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { splitLanes } from '../src/worker/config';
import { createHttpClient, parseRetryAfter, ProviderError, RateLimitedError } from '../src/worker/lib/http';
import { silentLogger } from '../src/worker/lib/log';
import { BudgetExhaustedError, createD1RateGate, pacedAllowance } from '../src/worker/lib/rate-budget';
import { loadConfig } from '../src/worker/config';
import { appendPoint, prunePoints, sparklineFor } from '../src/worker/services/price-series';
import { resetDb } from './helpers';

beforeEach(resetDb);

describe('D1 rate budget', () => {
  it('caps calls per lane per minute, across independent gates', async () => {
    let t = Date.UTC(2026, 9, 19, 12, 0, 5);
    const now = () => t;
    const a = createD1RateGate(env.DB, { provider: 'p', lane: 'p:tick', limitPerMinute: 3, now });
    const b = createD1RateGate(env.DB, { provider: 'p', lane: 'p:tick', limitPerMinute: 3, now });
    await a.acquire();
    await a.acquire();
    await b.acquire();
    await expect(b.acquire()).rejects.toBeInstanceOf(BudgetExhaustedError);
    // Another lane is unaffected.
    const r = createD1RateGate(env.DB, { provider: 'p', lane: 'p:reconcile', limitPerMinute: 1, now });
    await r.acquire();
    await expect(r.acquire()).rejects.toBeInstanceOf(BudgetExhaustedError);
    // Next window: budget restored.
    t += 60_000;
    await b.acquire();
    expect(b.granted).toBe(2);
  });

  it('waits for the next window when allowed, and respects provider cooldowns', async () => {
    let t = Date.UTC(2026, 9, 19, 12, 0, 50);
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    };
    const gate = createD1RateGate(env.DB, { provider: 'p', lane: 'p:r', limitPerMinute: 1, now: () => t, sleep, waitUntil: t + 5 * 60_000 });
    await gate.acquire();
    await gate.acquire(); // waits ~10s into the next window
    expect(sleeps.length).toBe(1);
    expect(gate.granted).toBe(2);

    await env.DB.prepare(`INSERT INTO source_sync_state (source_id, kind, status, cooldown_until) VALUES ('p', 'market_provider', 'degraded', ?1)`)
      .bind(t + 10 * 60_000)
      .run();
    await expect(createD1RateGate(env.DB, { provider: 'p', lane: 'p:tick', limitPerMinute: 5, now: () => t }).acquire()).rejects.toBeInstanceOf(BudgetExhaustedError);
  });

  it('paces a daily allowance evenly across the day (Demo-key credits)', async () => {
    const midnight = Date.UTC(2026, 9, 19);
    expect(pacedAllowance(320, midnight)).toBe(3); // small burst only
    expect(pacedAllowance(320, midnight + 12 * 3_600_000)).toBe(163);
    let t = midnight + 60_000;
    const gate = createD1RateGate(env.DB, { provider: 'p', lane: 'p:daily', limitPerMinute: 100, dailyLimit: 320, now: () => t });
    for (let i = 0; i < 3; i++) await gate.acquire();
    await expect(gate.acquire()).rejects.toBeInstanceOf(BudgetExhaustedError);
    t += 6 * 60_000; // ~1.3 calls of allowance accrue
    await gate.acquire();
    expect(gate.granted).toBe(4);
  });

  it('demo tier gets a daily cap; keyless and paid do not; a keyed tier without a key degrades to keyless', () => {
    const base = { DB: env.DB };
    expect(loadConfig({ ...base, MARKET_API_TIER: 'demo', COINGECKO_API_KEY: 'k' }).market.dailyLanes).toEqual({ tick: 240, reconcile: 80 });
    expect(loadConfig({ ...base, MARKET_API_TIER: 'pro', COINGECKO_API_KEY: 'k' }).market.dailyLanes).toBeNull();
    expect(loadConfig({ ...base, MARKET_API_TIER: 'pro' }).market.tier).toBe('public');
  });

  it('splits budgets into lanes that always leave room for reconciliation', () => {
    expect(splitLanes(4)).toEqual({ tick: 3, reconcile: 1 });
    expect(splitLanes(400)).toEqual({ tick: 300, reconcile: 100 });
  });
});

describe('resilient HTTP', () => {
  it('retries 5xx with backoff, then succeeds', async () => {
    let calls = 0;
    const http = createHttpClient(
      silentLogger,
      async () => (++calls < 3 ? new Response('down', { status: 503 }) : new Response('{"ok":1}')),
      async () => undefined,
    );
    expect(await http.getJson('https://x.example/a', { provider: 't', retries: 2 })).toEqual({ ok: 1 });
    expect(calls).toBe(3);
  });

  it('does not retry 4xx and surfaces a ProviderError', async () => {
    let calls = 0;
    const http = createHttpClient(silentLogger, async () => (calls++, new Response('bad', { status: 400 })), async () => undefined);
    await expect(http.getJson('https://x.example/a', { provider: 't' })).rejects.toBeInstanceOf(ProviderError);
    expect(calls).toBe(1);
  });

  it('honours Retry-After, ignores "Retry-After: 0", and raises RateLimitedError when exhausted', async () => {
    const waits: number[] = [];
    const http = createHttpClient(
      silentLogger,
      async () => new Response('', { status: 429, headers: { 'retry-after': '0' } }),
      async (ms) => void waits.push(ms),
    );
    const err = await http.getJson('https://x.example/a', { provider: 't', retries: 1 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as RateLimitedError).retryAfterMs).toBeGreaterThanOrEqual(30_000);
    expect(waits[0]).toBe(5_000); // sub-second hint treated as unknown
    expect(parseRetryAfter('12')).toBe(12_000);
    expect(parseRetryAfter(null)).toBeNull();
  });

  it('returns null on 404 when allowed and times out slow requests', async () => {
    const http = createHttpClient(silentLogger, async () => new Response('', { status: 404 }), async () => undefined);
    expect(await http.getJson('https://x.example/a', { provider: 't', allowNotFound: true })).toBeNull();
    const slow = createHttpClient(
      silentLogger,
      (_u, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('timeout', 'TimeoutError')));
        }),
      async () => undefined,
    );
    await expect(slow.getJson('https://x.example/a', { provider: 't', timeoutMs: 20, retries: 0 })).rejects.toThrow(/timeout|failed/i);
  });
});

describe('sparkline series', () => {
  const now = Date.UTC(2026, 9, 19, 12, 0, 0);
  it('is bounded: fine for 6h, coarse to 25h, dropped after', () => {
    let pts: [number, number][] = [];
    for (let m = 26 * 60; m >= 0; m -= 1) pts = appendPoint(pts, now - m * 60_000, 100 + m, now);
    expect(pts[0]![0]).toBeGreaterThanOrEqual(now - 25 * 3_600_000);
    expect(pts.length).toBeLessThan(6 * 60 + 19 * 4 + 5);
    expect(prunePoints(pts, now).length).toBe(pts.length);
  });

  it('follows the selected timeframe and downsamples', () => {
    const pts: [number, number][] = Array.from({ length: 400 }, (_, i) => [now - (400 - i) * 60_000, 50 + i]);
    const m5 = sparklineFor(pts, '5m', now);
    expect(m5.every((p) => p[0] >= now - 5 * 60_000)).toBe(true);
    expect(sparklineFor(pts, '6h', now).length).toBeLessThanOrEqual(36);
    expect(sparklineFor(pts, '1h', now).at(-1)?.[1]).toBe(449);
  });
});
