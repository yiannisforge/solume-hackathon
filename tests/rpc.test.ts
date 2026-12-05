/**
 * The RPC client: per-endpoint health, cooldown and pacing, failover, and refusing (sending nothing) when no
 * endpoint can take a request. Deterministic: a fake clock, a sleep that advances it, and a scripted fetch.
 */
import { describe, expect, it } from 'vitest';
import { RPC_LIMITS, RpcBusyError, createRpcClient, isRpcBusy, rpcEndpoints, type RpcEndpoint } from '../src/worker/onchain/rpc';
import { silentLogger } from '../src/worker/lib/log';

type Reply = { status?: number; body?: unknown; retryAfter?: string } | 'network';

/** `clockSleeps`: a wait advances the fake clock (sequential calls); false = waits return at once (concurrent callers at one instant). */
function harness(endpoints: RpcEndpoint[], script: (name: string, method: string, n: number) => Reply, clockSleeps = true) {
  let t = 1_800_000_000_000;
  const sent: { name: string; method: string; at: number }[] = [];
  const perEndpoint = new Map<string, number>();
  const fetchFn = (async (url: RequestInfo | URL, init?: RequestInit) => {
    const ep = endpoints.find((e) => e.http === String(url))!;
    const body = JSON.parse(String(init?.body)) as { method: string };
    const n = (perEndpoint.get(ep.name) ?? 0) + 1;
    perEndpoint.set(ep.name, n);
    sent.push({ name: ep.name, method: body.method, at: t });
    const r = script(ep.name, body.method, n);
    if (r === 'network') throw new TypeError('fetch failed');
    return new Response(JSON.stringify(r.body ?? { jsonrpc: '2.0', id: 1, result: `${ep.name}:${body.method}` }), {
      status: r.status ?? 200,
      headers: r.retryAfter ? { 'retry-after': r.retryAfter } : {},
    });
  }) as typeof fetch;
  const client = createRpcClient(null, endpoints, silentLogger, () => t, {
    fetchFn,
    sleep: async (ms) => {
      if (clockSleeps) t += ms;
    },
  });
  return { client, sent, advance: (ms: number) => (t += ms), now: () => t };
}

const A: RpcEndpoint = { name: 'a', http: 'https://a.test', ws: null, minIntervalMs: 1_000 };
const B: RpcEndpoint = { name: 'b', http: 'https://b.test', ws: null, minIntervalMs: 1_000 };
const ok = (): Reply => ({});
const throttled = (retryAfter?: string): Reply => ({ status: 429, retryAfter, body: { jsonrpc: '2.0', error: { code: 429, message: 'Too many requests' } } });
const keyRequired = (): Reply => ({ status: 401, body: { jsonrpc: '2.0', id: null, error: { code: -32401, message: 'The free public RPC now requires an API key.' } } });
/** Solana Tracker's keyless tier when its window quota is used up: the same message, but HTTP 429 with Retry-After. */
const quotaUsed = (retryAfter: string): Reply => ({ status: 429, retryAfter, body: { jsonrpc: '2.0', id: null, error: { code: -32401, message: 'The free public RPC now requires an API key.' } } });

describe('RPC client: endpoints', () => {
  it('keyless HTTP comes from PublicNode first; Solana Tracker stays the stream and an HTTP last resort; a free-key custom endpoint leads', () => {
    expect(rpcEndpoints({}).map((e) => [e.name, e.http !== null, e.ws !== null])).toEqual([
      ['publicnode', true, false],
      ['solanatracker-public', true, true],
    ]);
    expect(rpcEndpoints({ SOLANA_RPC_URL: 'https://free.example/rpc' })[0]).toMatchObject({ name: 'custom', ws: 'wss://free.example/rpc' });
  });
});

describe('RPC client: cooldown, failover and recovery', () => {
  it('a throttled endpoint cools for the server Retry-After; the healthy one keeps serving meanwhile', async () => {
    const h = harness([A, B], (name, _m, n) => (name === 'a' && n === 1 ? throttled('40') : ok()));
    // The first call fails over within the same call: a → 429, then b answers.
    await expect(h.client.call('getSlot', [])).resolves.toBe('b:getSlot');
    expect(h.sent.map((x) => x.name)).toEqual(['a', 'b']);
    // For the next 40 s nothing goes to a.
    for (let i = 0; i < 10; i++) {
      await h.client.call('getSlot', []);
      h.advance(3_000);
    }
    expect(h.sent.filter((x) => x.name === 'a')).toHaveLength(1);
    const a = h.client.stats!().endpoints.find((e) => e.name === 'a')!;
    expect(a.throttled).toBe(1);
    expect(['cooling', 'probing']).toContain(a.state); // not trusted again until a probe succeeds
  });

  it('every endpoint cooling: the call is refused locally (RpcBusyError) and nothing is sent', async () => {
    const h = harness([A, B], () => throttled('60'));
    await expect(h.client.call('getSignaturesForAddress', [])).rejects.toThrow(/rate limited/);
    expect(h.sent).toHaveLength(2);
    const err = await h.client.call('getSignaturesForAddress', []).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcBusyError);
    expect(isRpcBusy(err)).toBe(true);
    expect(h.sent).toHaveLength(2); // nothing more went out
    expect(h.client.stats!().busy).toBe(1);
    expect(h.client.capacity!(8_000)).toBe(0);
  });

  it('after a cooldown one probe is let through: success closes it, failure cools it again for longer (exponential)', async () => {
    let fail = true;
    const h = harness([A], () => (fail ? throttled() : ok()));
    await h.client.call('getSlot', []).catch(() => undefined);
    const first = h.client.stats!().endpoints[0]!.cooldownSec;
    expect(first).toBe(RPC_LIMITS.backoffBaseMs / 1000);
    h.advance(first * 1000);
    await h.client.call('getSlot', []).catch(() => undefined); // the probe fails
    expect(h.client.stats!().endpoints[0]!.cooldownSec).toBe((2 * RPC_LIMITS.backoffBaseMs) / 1000);
    h.advance(2 * RPC_LIMITS.backoffBaseMs);
    fail = false;
    await expect(h.client.call('getSlot', [])).resolves.toBe('a:getSlot');
    expect(h.client.stats!().endpoints[0]).toMatchObject({ state: 'healthy', cooldownSec: 0 });
    // Back to the base backoff after a success.
    fail = true;
    h.advance(10_000);
    await h.client.call('getSlot', []).catch(() => undefined);
    expect(h.client.stats!().endpoints[0]!.cooldownSec).toBe(RPC_LIMITS.backoffBaseMs / 1000);
  });

  it('a keyless quota refusal ("requires an API key" as HTTP 429 + Retry-After) is a throttle that honours the header', async () => {
    const h = harness([A, B], (name, _m, n) => (name === 'a' && n === 1 ? quotaUsed('21') : ok()));
    await expect(h.client.call('getSlot', [])).resolves.toBe('b:getSlot');
    const a = () => h.client.stats!().endpoints.find((e) => e.name === 'a')!;
    expect(a()).toMatchObject({ throttled: 1, authRequired: 0, cooldownSec: Math.max(21, RPC_LIMITS.backoffBaseMs / 1000) });
    h.advance(25_000);
    await h.client.call('getSlot', []);
    await h.client.call('getSlot', []);
    expect(h.sent.filter((x) => x.name === 'a').length).toBeGreaterThanOrEqual(2); // back in use within seconds, not 30 minutes
  });

  it('"requires an API key" without a retry hint is still the keyless quota: backoff from 15 s, capped at 10 min', async () => {
    const h = harness([A, B], (name) => (name === 'a' ? keyRequired() : ok()));
    await expect(h.client.call('getTransaction', [])).resolves.toBe('b:getTransaction');
    const a = () => h.client.stats!().endpoints.find((e) => e.name === 'a')!;
    expect(a()).toMatchObject({ throttled: 1, authRequired: 0, cooldownSec: RPC_LIMITS.backoffBaseMs / 1000 });
    // An hour of refusals: probed with exponential backoff (never idled for 30 min), at most every 10 min at the end.
    let maxCooldown = 0;
    for (let i = 0; i < 360; i++) {
      await h.client.call('getTransaction', []);
      maxCooldown = Math.max(maxCooldown, a().cooldownSec);
      h.advance(10_000);
    }
    const probes = h.sent.filter((x) => x.name === 'a').length;
    expect(probes).toBeGreaterThanOrEqual(6);
    expect(probes).toBeLessThanOrEqual(12);
    expect(maxCooldown).toBeLessThanOrEqual(RPC_LIMITS.backoffMaxMs / 1000);
    expect(a().authRequired).toBe(0);
  });

  it('HTTP 401 / 403 without a JSON-RPC body is a refused credential: 30 min cooldown, doubling', async () => {
    const h = harness([A, B], (name) => (name === 'a' ? { status: 403 } : ok()));
    await expect(h.client.call('getTransaction', [])).resolves.toBe('b:getTransaction');
    const a = () => h.client.stats!().endpoints.find((e) => e.name === 'a')!;
    expect(a()).toMatchObject({ authRequired: 1, throttled: 0, cooldownSec: RPC_LIMITS.authBaseMs / 1000 });
    // An hour of calls: a is probed once (after 30 min), refuses again, then cools for an hour.
    for (let i = 0; i < 60; i++) {
      await h.client.call('getTransaction', []);
      h.advance(60_000);
    }
    expect(h.sent.filter((x) => x.name === 'a')).toHaveLength(2);
    expect(a().authRequired).toBe(2);
  });

  it('a network failure or 5xx fails over and cools only that endpoint, briefly', async () => {
    const h = harness([A, B], (name, _m, n) => (name === 'a' && n === 1 ? 'network' : name === 'a' && n === 2 ? { status: 503 } : ok()));
    await expect(h.client.call('getSlot', [])).resolves.toBe('b:getSlot');
    expect(h.client.stats!().endpoints[0]).toMatchObject({ failed: 1 });
    expect(h.client.stats!().endpoints[0]!.cooldownSec).toBeLessThanOrEqual(RPC_LIMITS.backoffBaseMs / 1000);
  });

  it('a genuine RPC answer (invalid params) is thrown as is: no cooldown, no failover', async () => {
    const h = harness([A, B], () => ({ body: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'Invalid param: WrongSize' } } }));
    await expect(h.client.call('getTransaction', ['x'])).rejects.toThrow(/Invalid param/);
    expect(h.sent).toHaveLength(1);
    expect(h.client.stats!().endpoints[0]).toMatchObject({ state: 'healthy', methodErrors: 1 });
  });

  it('a method an endpoint does not serve is routed elsewhere for 30 minutes; other methods still use it', async () => {
    const h = harness([A, B], (name, method) => (name === 'a' && method === 'getSignaturesForAddress' ? { body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } } } : ok()));
    await expect(h.client.call('getSignaturesForAddress', [])).resolves.toBe('b:getSignaturesForAddress');
    h.advance(5_000);
    await expect(h.client.call('getSignaturesForAddress', [])).resolves.toBe('b:getSignaturesForAddress');
    await expect(h.client.call('getTransaction', [])).resolves.toBe('a:getTransaction');
    expect(h.sent.filter((x) => x.name === 'a' && x.method === 'getSignaturesForAddress')).toHaveLength(1);
  });
});

describe('RPC client: pacing (shared request budget per endpoint)', () => {
  it('requests to one endpoint are spaced by its interval; beyond the short wait they are refused, not queued', async () => {
    const h = harness([A], ok);
    const start = h.now();
    for (let i = 0; i < 5; i++) await h.client.call('getSlot', []);
    const ats = h.sent.map((x) => x.at - start);
    expect(ats).toEqual([0, 1_000, 2_000, 3_000, 4_000]);
    // Capacity over the next 8 s at 1/s from the next free slot (+1 s from now).
    expect(h.client.capacity!(8_000)).toBe(8);
    // Concurrent callers at one instant reserve successive slots; those past the 1.5 s wait are refused, not queued.
    const c = harness([A], ok, false);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => c.client.call('getSlot', [])));
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(2); // slots at +0 s and +1 s
    expect(results.filter((r) => r.status === 'rejected' && isRpcBusy(r.reason)).length).toBe(2);
    expect(c.sent).toHaveLength(2);
  });

  it('a throttle doubles the endpoint interval; successes bring it back toward the base gradually', async () => {
    let n = 0;
    const h = harness([A], () => (++n === 1 ? throttled('1') : ok()));
    await h.client.call('getSlot', []).catch(() => undefined);
    expect(h.client.stats!().endpoints[0]!.intervalMs).toBe(2_000);
    h.advance(RPC_LIMITS.backoffBaseMs);
    for (let i = 0; i < 30; i++) {
      await h.client.call('getSlot', []);
      h.advance(3_000);
    }
    const iv = h.client.stats!().endpoints[0]!.intervalMs;
    expect(iv).toBeLessThan(2_000);
    expect(iv).toBeGreaterThanOrEqual(1_000);
  });

  it('two healthy endpoints double the capacity; a cooling one contributes nothing', async () => {
    const h = harness([A, B], (name) => (name === 'b' ? throttled('120') : ok()));
    expect(h.client.capacity!(8_000)).toBe(18);
    await h.client.call('getSlot', []);
    await h.client.call('getSlot', []); // b throttles, a answers
    expect(h.client.capacity!(8_000)).toBeLessThanOrEqual(9);
  });
});

describe('RPC client: the keyed endpoint (one Helius key)', () => {
  const SECRET = 'test-placeholder-key';
  const key = (credits = { daily: 100_000, monthly: 1_000_000 }): RpcEndpoint => ({
    name: 'helius',
    http: `https://k.test/?api-key=${SECRET}`,
    ws: null,
    minIntervalMs: 200,
    startIntervalMs: 500,
    credits,
  });
  const FREE: RpcEndpoint = { name: 'free', http: 'https://free.test', ws: null, minIntervalMs: 1_000 };
  const helius = (h: ReturnType<typeof harness>) => h.client.stats!().endpoints.find((e) => e.name === 'helius')!;

  it('one keyed endpoint at most: a second one is refused when the client is built', () => {
    const second: RpcEndpoint = { ...key(), name: 'second-keyed', http: 'https://k2.test/?api-key=another' };
    expect(() => createRpcClient(null, [key(), second, FREE], silentLogger)).toThrow('at most one keyed endpoint');
    expect(() => createRpcClient(null, [key(), FREE], silentLogger)).not.toThrow();
    expect(() => createRpcClient(null, [A, B, FREE], silentLogger)).not.toThrow();
  });

  it('the keyed endpoint always comes before the keyless ones', async () => {
    const h = harness([FREE, key()], () => ok());
    for (let i = 0; i < 20; i++) {
      h.advance(600);
      await h.client.call('getSlot', []);
    }
    expect(h.sent.every((s) => s.name === 'helius')).toBe(true);
  });

  it('paced out within the short wait, the key hands the request to a keyless endpoint (it is never queued, never sped up)', async () => {
    // Callers at one instant: the key takes what its pace allows inside the wait (0, 0.5, 1, 1.5 s), the rest go keyless.
    const h = harness([key(), FREE], () => ok(), false);
    for (let i = 0; i < 6; i++) await h.client.call('getSlot', []);
    expect(h.sent.slice(0, 4).map((s) => s.name)).toEqual(['helius', 'helius', 'helius', 'helius']);
    expect(h.sent.slice(4).map((s) => s.name)).toEqual(['free', 'free']);
  });

  it('a keyed-only call is never sent to a keyless endpoint, whatever the key answers', async () => {
    const h = harness([key(), FREE], (name) => (name === 'free' ? ok() : throttled('600')));
    // The key refuses: the call fails; the keyless endpoint, which would answer, is not asked.
    await expect(h.client.call('getMultipleAccounts', [[]], { keyedOnly: true })).rejects.toThrow(/rate limited/);
    expect(h.sent.map((s) => s.name)).toEqual(['helius']);
    // The same call without the restriction is served by the keyless endpoint while the key cools.
    await expect(h.client.call('getMultipleAccounts', [[]])).resolves.toBe('free:getMultipleAccounts');
    // The key cooling: a keyed-only call is refused locally, nothing sent.
    const before = h.sent.length;
    const err = await h.client.call('getMultipleAccounts', [[]], { keyedOnly: true }).catch((e: unknown) => e);
    expect(isRpcBusy(err)).toBe(true);
    expect(h.sent.length).toBe(before);
    expect(h.sent.filter((s) => s.name === 'free').length).toBe(1);
  });

  it('a throttled key cools for the server Retry-After: the keyless endpoint serves meanwhile, then one probe reopens it', async () => {
    const h = harness([key(), FREE], (name, _m, n) => (name === 'helius' && n === 1 ? throttled('30') : ok()));
    await expect(h.client.call('getSlot', [])).resolves.toBe('free:getSlot');
    expect(h.sent.map((s) => s.name)).toEqual(['helius', 'free']);
    expect(helius(h)).toMatchObject({ state: 'cooling', throttled: 1, consecutiveFailures: 1 });
    // While it cools nothing is sent to it.
    h.advance(5_000);
    await h.client.call('getSlot', []);
    expect(h.sent.at(-1)!.name).toBe('free');
    h.advance(30_000);
    await expect(h.client.call('getSlot', [])).resolves.toBe('helius:getSlot');
    expect(helius(h)).toMatchObject({ state: 'healthy', consecutiveFailures: 0 });
  });

  it('a refused key (-32401 / 401 / 403 on the keyed endpoint) cools for 30 minutes; the call is served keyless', async () => {
    const h = harness([key(), FREE], (name) => (name === 'helius' ? keyRequired() : ok()));
    await expect(h.client.call('getSlot', [])).resolves.toBe('free:getSlot');
    expect(helius(h)).toMatchObject({ state: 'cooling', authRequired: 1 });
    expect(helius(h).cooldownSec).toBe(30 * 60);
  });

  it('a dead key cannot hold the tick: one attempt, then the keyless fallback', async () => {
    const h = harness([key(), FREE], (name) => (name === 'helius' ? 'network' : ok()));
    await expect(h.client.call('getSlot', [])).resolves.toBe('free:getSlot');
    expect(h.sent.map((s) => s.name)).toEqual(['helius', 'free']);
  });

  it('pace: starts at 2/s and ramps on successes toward 5/s', async () => {
    const h = harness([key()], () => ok());
    expect(h.client.stats!().endpoints[0]!.intervalMs).toBe(500);
    for (let i = 0; i < 60; i++) await h.client.call('getSlot', []);
    expect(h.client.stats!().endpoints[0]!.intervalMs).toBe(200);
  });

  it('credits: the key spends at most its bucket plus its refill (daily limit spread over the day); the rest goes keyless', async () => {
    const tight = { daily: 1_440, monthly: 1_000_000 }; // 1 credit a minute; bucket 20
    const h = harness([key(tight), FREE], () => ok());
    for (let n = 0; n < 60; n++) {
      h.advance(1_100);
      await h.client.call('getSlot', []);
    }
    const k = helius(h);
    // ~66 s: 20 + ~1 credit, the rest keyless.
    expect(k.credits!.today).toBeGreaterThanOrEqual(20);
    expect(k.credits!.today).toBeLessThanOrEqual(22);
    expect(h.client.stats!().endpoints.find((e) => e.name === 'free')!.requests).toBe(60 - k.credits!.today);
    expect(k.credits).toMatchObject({ dailyLimit: 1_440, monthlyLimit: 1_000_000, perMin: 1 });
  });

  it('monthly guard: at its monthly limit the key takes nothing more; with no keyless endpoint the call is refused locally', async () => {
    const limited = { daily: 100_000, monthly: 100 };
    const saved = { helius: { day: '2027-01-15', dayUsed: 0, month: '2027-01', monthUsed: 95, tokens: 20, at: 1_800_000_000_000 } };
    const h = harness([key(limited), FREE], () => ok());
    h.client.restoreUsage!(saved);
    for (let i = 0; i < 9; i++) {
      h.advance(1_000);
      await h.client.call('getSlot', []);
    }
    // The five credits left, then nothing: the keyless endpoint carries on.
    expect(h.sent.map((s) => s.name)).toEqual(['helius', 'helius', 'helius', 'helius', 'helius', 'free', 'free', 'free', 'free']);
    expect(helius(h).credits!.month).toBe(100);
    expect(helius(h).state).toBe('exhausted');
    const alone = harness([key(limited)], () => ok());
    alone.client.restoreUsage!({ helius: { ...saved.helius, monthUsed: 100 } });
    alone.advance(1_000);
    await expect(alone.client.call('getSlot', [])).rejects.toBeInstanceOf(RpcBusyError);
    expect(alone.sent).toEqual([]);
  });

  it('usage survives a restart: the day / month counters and the bucket carry over (no fresh burst)', async () => {
    const tight = { daily: 1_440, monthly: 1_000_000 };
    const a = harness([key(tight)], () => ok());
    for (let i = 0; i < 20; i++) await a.client.call('getSlot', []);
    const saved = a.client.usage!();
    expect(Object.keys(saved)).toEqual(['helius']);
    expect(saved.helius).toMatchObject({ dayUsed: 20, monthUsed: 20 });
    const b = harness([key(tight)], () => ok());
    b.advance(a.now() - b.now() + 5_000); // the new instance starts 5 s later
    b.client.restoreUsage!(saved);
    await expect(b.client.call('getSlot', [])).rejects.toBeInstanceOf(RpcBusyError); // the bucket is still empty
    expect(b.client.stats!().endpoints[0]!.credits).toMatchObject({ today: 20, month: 20 });
    // A client without a keyed endpoint has no usage to store or restore.
    const free = harness([FREE], () => ok());
    expect(free.client.usage!()).toEqual({});
    free.client.restoreUsage!(saved);
    expect(free.client.stats!().endpoints[0]!.credits).toBeUndefined();
  });

  it('budgetPerSec: the keyless share plus the key’s credit rate', () => {
    const h = harness([key({ daily: 86_400, monthly: 10_000_000 }), FREE], () => ok());
    expect(h.client.budgetPerSec!()).toBeCloseTo(RPC_LIMITS.keylessPerSec + 1, 5);
    expect(harness([FREE], () => ok()).client.budgetPerSec!()).toBe(RPC_LIMITS.keylessPerSec);
  });

  it('the key never appears in errors, log lines or stats', async () => {
    const lines: string[] = [];
    const log = { debug: () => undefined, info: () => undefined, warn: (e: string, f?: object) => void lines.push(e + JSON.stringify(f ?? {})), error: () => undefined, child: () => log } as never;
    let t = 1_800_000_000_000;
    let n = 0;
    const fetchFn = (async (url: RequestInfo | URL) => {
      if (++n === 1) throw new TypeError(`fetch failed for ${String(url)}`);
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32401, message: 'invalid api key provided' } }), { status: 401 });
    }) as typeof fetch;
    const client = createRpcClient(null, [key()], log, () => t, { fetchFn, sleep: async (ms) => void (t += ms) });
    const first = await client.call('getSlot', []).catch((e: unknown) => e);
    t += 60_000;
    const second = await client.call('getSlot', []).catch((e: unknown) => e);
    const text = [String(first), String(second), JSON.stringify(client.stats!()), JSON.stringify(client.health()), ...lines].join('\n');
    expect(n).toBe(2);
    expect(text).not.toContain(SECRET);
    expect(lines.length).toBe(2);
  });
});
