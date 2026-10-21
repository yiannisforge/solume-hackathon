/**
 * Helius Free HTTP lane: one key under one budget, 429 / failure handling,
 * credit guard, and no key material anywhere.
 * The key below is a test placeholder, not a real credential.
 */
import { describe, expect, it } from 'vitest';
import type { Logger } from '../src/worker/lib/log';
import { HELIUS_LIMITS, HeliusUnavailable, createHeliusPool, heliusConfig, type HeliusConfig } from '../src/worker/onchain/helius';

const KEY = 'test-key-alpha-0001';
const cfg = (over: Partial<HeliusConfig> = {}): HeliusConfig => ({ key: KEY, mode: 'on', dailyCredits: 30_000, monthlyCredits: 900_000, ...over });

interface Script {
  /** HTTP status to answer, per call in order (default 200; the last one repeats). */
  status?: number[];
  delayMs?: number;
}
function fakeFetch(script: Script, seen: string[]) {
  let n = 0;
  return (async (input: RequestInfo | URL) => {
    const key = new URL(String(input)).searchParams.get('api-key')!;
    seen.push(key);
    if (script.delayMs) await new Promise((r) => setTimeout(r, script.delayMs));
    const status = script.status?.[Math.min(n++, script.status.length - 1)] ?? 200;
    if (status !== 200) return new Response('{}', { status });
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'ok' }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}
function captureLogger(lines: string[]): Logger {
  const l: Logger = {
    debug: (e, f) => lines.push(e + JSON.stringify(f ?? {})),
    info: (e, f) => lines.push(e + JSON.stringify(f ?? {})),
    warn: (e, f) => lines.push(e + JSON.stringify(f ?? {})),
    error: (e, f) => lines.push(e + JSON.stringify(f ?? {})),
    child: () => l,
  };
  return l;
}
const leaks = (text: string) => text.includes(KEY) || text.includes('helius-rpc.com');

describe('Helius configuration', () => {
  it('reads the one configured secret, trimmed; a missing or blank one means no lane', () => {
    const c = heliusConfig({ HELIUS_API_KEY_1: '  a  ', HELIUS_LANE: 'on' });
    expect(c.key).toBe('a');
    expect(c.mode).toBe('on');
    expect(heliusConfig({ HELIUS_API_KEY_1: '  ', HELIUS_LANE: 'on' }).key).toBeNull();
    expect(heliusConfig({}).key).toBeNull();
    expect(heliusConfig({}).mode).toBe('off');
    expect(heliusConfig({ HELIUS_DAILY_CREDITS: '5000' }).dailyCredits).toBe(5000);
  });
});

describe('Helius pool', () => {
  it('serves concurrent requests on the key, at most maxInFlight at a time', async () => {
    let t = 1_000_000;
    const seen: string[] = [];
    const pool = createHeliusPool(cfg(), captureLogger([]), () => t, fakeFetch({ delayMs: 5 }, seen));
    await Promise.all(Array.from({ length: 5 }, () => pool.call('getSlot', [], 'gap')));
    expect(seen).toEqual(Array.from({ length: 5 }, () => KEY));
    t += 2_000;
    const results = await Promise.allSettled(Array.from({ length: HELIUS_LIMITS.maxInFlight + 2 }, () => pool.call('getSlot', [], 'gap')));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(HELIUS_LIMITS.maxInFlight);
  });

  it('a 429: the key backs off, the rate drops, and the lane takes no work meanwhile (callers use the free provider)', async () => {
    let t = 1_000_000;
    const seen: string[] = [];
    const pool = createHeliusPool(cfg(), captureLogger([]), () => t, fakeFetch({ status: [429, 200] }, seen));
    await expect(pool.call('getSlot', [], 'gap')).rejects.toBeInstanceOf(HeliusUnavailable);
    expect(seen).toHaveLength(1); // one attempt, no immediate retry
    const st = pool.stats() as { healthy: boolean; rateLimited: number; ratePerSec: number };
    expect(st).toMatchObject({ healthy: false, rateLimited: 1 });
    expect(st.ratePerSec).toBe(HELIUS_LIMITS.penaltyRatePerSec);
    // While the key cools down it is not used.
    t += 1_000;
    expect(pool.capacity('gap')).toBe(0);
    await expect(pool.call('getSlot', [], 'gap')).rejects.toBeInstanceOf(HeliusUnavailable);
    expect(seen).toHaveLength(1);
    // After the backoff it serves again.
    t += HELIUS_LIMITS.backoffBaseMs * 2;
    await expect(pool.call('getSlot', [], 'gap')).resolves.toBe('ok');
  });

  it('a failing key (5xx / timeout) → HeliusUnavailable, without key material in the message', async () => {
    const t = 1_000_000;
    const seen: string[] = [];
    const lines: string[] = [];
    const pool = createHeliusPool(cfg(), captureLogger(lines), () => t, fakeFetch({ status: [503] }, seen));
    const err = await pool.call('getSlot', [], 'gap').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HeliusUnavailable);
    expect(leaks(String((err as Error).message))).toBe(false);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.some(leaks)).toBe(false);
    expect(leaks(JSON.stringify(pool.stats()))).toBe(false);
    // The key is cooling down: the lane takes no work (callers use the free provider).
    expect(pool.capacity('gap')).toBe(0);
    expect(pool.allows('gap')).toBe(false);
  });

  it('respects the request rate (burst, then the refill rate)', async () => {
    let t = 1_000_000;
    const seen: string[] = [];
    const pool = createHeliusPool(cfg(), captureLogger([]), () => t, fakeFetch({}, seen));
    let ok = 0;
    for (let i = 0; i < 40; i++) {
      try {
        await pool.call('getSlot', [], 'gap');
        ok++;
      } catch {
        // at capacity
      }
    }
    expect(ok).toBe(HELIUS_LIMITS.burst);
    t += 1_000;
    let more = 0;
    for (let i = 0; i < 40; i++)
      await pool
        .call('getSlot', [], 'gap')
        .then(() => more++)
        .catch(() => undefined);
    expect(more).toBeLessThanOrEqual(HELIUS_LIMITS.ratePerSec);
  });

  it('credit guard: essential work only above 80 % of the daily budget, nothing at 100 %; usage survives a restart', async () => {
    let t = Date.UTC(2026, 9, 21, 12);
    const seen: string[] = [];
    const pool = createHeliusPool(cfg({ dailyCredits: 10 }), captureLogger([]), () => t, fakeFetch({}, seen));
    for (let i = 0; i < 8; i++) {
      t += 200;
      await pool.call('getSlot', [], 'gap');
    }
    expect(pool.allows('recovery')).toBe(false); // 80 %: background recovery audits leave the lane
    expect(pool.allows('expanded')).toBe(true);
    for (let i = 0; i < 2; i++) {
      t += 200;
      await pool.call('getSlot', [], 'repair');
    }
    expect(pool.allows('expanded')).toBe(false); // 100 %
    await expect(pool.call('getSlot', [], 'expanded')).rejects.toBeInstanceOf(HeliusUnavailable);
    // Restart on the same day keeps the count; the next day starts fresh.
    const again = createHeliusPool(cfg({ dailyCredits: 10 }), captureLogger([]), () => t, fakeFetch({}, seen));
    again.restoreUsage(pool.usage());
    expect(again.allows('expanded')).toBe(false);
    t += 24 * 3_600_000;
    const tomorrow = createHeliusPool(cfg({ dailyCredits: 10 }), captureLogger([]), () => t, fakeFetch({}, seen));
    tomorrow.restoreUsage(pool.usage());
    expect(tomorrow.allows('recovery')).toBe(true);
  });

  it('probe mode validates the key without carrying work', async () => {
    const t = 1_000_000;
    const seen: string[] = [];
    const good = createHeliusPool(cfg({ mode: 'probe' }), captureLogger([]), () => t, fakeFetch({}, seen));
    expect(good.capacity('expanded')).toBe(0);
    await good.probe();
    expect((good.stats() as { probe: boolean | null }).probe).toBe(true);
    const bad = createHeliusPool(cfg({ mode: 'probe' }), captureLogger([]), () => t, fakeFetch({ status: [401] }, seen));
    await bad.probe();
    expect((bad.stats() as { probe: boolean | null }).probe).toBe(false);
  });
});

describe('admin restart endpoint', () => {
  it('is not available without ADMIN_TOKEN (no unauthenticated mutation)', async () => {
    const { createApp } = await import('../src/worker/api/app');
    const { env } = await import('cloudflare:workers');
    const res = await createApp().request('/api/admin/live/restart', { method: 'POST' }, env);
    expect(res.status).toBe(404);
  });
});
