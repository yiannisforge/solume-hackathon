/**
 * The badge server's request signature (src/worker/api/badge-auth.ts), which only decides how a badge API request is
 * counted by the rate limiter: per badge when it verifies, per IP otherwise.
 *
 * What must hold: nothing a caller sends can claim a badge's ceiling without the badge server's signature (wrong
 * signature, wrong app, old or future time, a replay, spoofed headers); the signing key is cached and its endpoint is
 * asked at most once a minute whatever arrives (unknown key ids, failures, rotation); a failure of any kind falls back
 * to the per-IP ceiling and never throws; and no route outside /api/badge/v1/* looks at a badge header at all.
 */
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { BADGE_APP_ID } from '../src/shared/badge';
import { BADGE_HEAVY_PATH, BADGE_PATH, HEAVY_PATH, OWNER_PATH, createApp, rateLimitBucket } from '../src/worker/api/app';
import { BADGE_KEY_URL, createBadgeVerifier, type BadgeVerifier } from '../src/worker/api/badge-auth';
import type { Env } from '../src/worker/env';
import { addr } from './helpers';

const ORIGIN = 'https://solume.fun';
const LIST = '/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8';
const T0 = 1_796_126_412_000;
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

type Fields = { app: string; badge: string; user: string; time: string; request: string; key: string; method: string; url: string };

/** A signing key as the badge server has one: its id, its /api/http/key answer, and the headers it signs. */
async function signingKey(id: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer);
  const emptyHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array())));
  return {
    id,
    json: { id, alg: 'Ed25519', key: b64(raw), pem: '-----BEGIN PUBLIC KEY-----' },
    async headers(f: Fields): Promise<Record<string, string>> {
      const signed = ['badge-http-v1', f.method, f.url, emptyHash, f.app, f.badge, f.user, f.time, f.request].join('\n');
      const sig = new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, new TextEncoder().encode(signed)));
      return { 'user-agent': 'SolanaOS-Badge/1', 'x-badge-app': f.app, 'x-badge-id': f.badge, 'x-badge-user': f.user, 'x-badge-time': f.time, 'x-badge-request': f.request, 'x-badge-key': f.key, 'x-badge-signature': b64(sig) };
    },
  };
}

/** The badge server and Solume's verifier, on one clock the test moves. */
async function world() {
  const clock = { now: T0 };
  let key = await signingKey('9d2b7e41c0a8f356');
  let serial = 0;
  const server = {
    /** What the key endpoint does: 'ok', or a way of failing. */
    mode: 'ok' as 'ok' | 'http-503' | 'throws' | 'redirect' | 'not-json' | 'wrong-alg' | 'short-key' | 'no-id' | 'hangs',
    fetches: [] as { url: string; redirect: string | undefined }[],
    key: () => key,
    async rotate(id: string) {
      key = await signingKey(id);
      return key;
    },
  };
  const fetchKey = async (url: string, init?: RequestInit): Promise<Response> => {
    server.fetches.push({ url, redirect: init?.redirect });
    switch (server.mode) {
      case 'http-503':
        return new Response('down', { status: 503 });
      case 'throws':
        throw new TypeError('network error');
      case 'redirect':
        return new Response(null, { status: 302, headers: { location: 'https://elsewhere.example/key' } });
      case 'not-json':
        return new Response('<html>Just a moment...</html>', { status: 200, headers: { 'content-type': 'text/html' } });
      case 'wrong-alg':
        return Response.json({ ...key.json, alg: 'RS256' });
      case 'short-key':
        return Response.json({ ...key.json, key: btoa('too short') });
      case 'no-id':
        return Response.json({ alg: 'Ed25519', key: key.json.key });
      case 'hangs':
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('timed out', 'TimeoutError'))));
      default:
        return Response.json(key.json);
    }
  };
  const verify = createBadgeVerifier({ fetch: fetchKey, now: () => clock.now });
  /** The fields of a request made now by badge 7K2Q9M, each with its own request id. */
  const fields = (over: Partial<Fields> = {}): Fields => ({ app: BADGE_APP_ID, badge: '7K2Q9M', user: '2f1c8a3e-77aa-4c1d-9b1e-0a1b2c3d4e5f', time: String(clock.now), request: (++serial).toString(16).padStart(16, '0'), key: key.id, method: 'GET', url: `${ORIGIN}${LIST}`, ...over });
  const request = (headers: Record<string, string>, url = `${ORIGIN}${LIST}`, method = 'GET') => new Request(url, { method, headers });
  /** Sign with the server's current key and verify. */
  const check = async (over: Partial<Fields> = {}, tamper: Record<string, string> = {}) => {
    const f = fields(over);
    return verify(request({ ...(await key.headers(f)), ...tamper }, f.url, f.method), BADGE_APP_ID);
  };
  return { clock, server, verify, fields, request, check };
}

const CALLER = { badge: '7K2Q9M', user: '2f1c8a3e-77aa-4c1d-9b1e-0a1b2c3d4e5f' };

describe('a signed request', () => {
  it('verifies: the badge and the user the badge server named', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER);
    expect(await w.check({ badge: 'e9X2B1' })).toEqual({ ...CALLER, badge: 'e9X2B1' }); // an emulator's id starts with "e"
    expect(await w.check({ url: `${ORIGIN}/api/badge/v1/assets/${addr('some-asset')}?tf=24h&o=0&n=5` })).toEqual(CALLER);
    expect(await w.check({ method: 'HEAD' })).toEqual(CALLER);
  });

  it('the key is fetched once, from the badge server, without following redirects, and kept', async () => {
    const w = await world();
    for (let i = 0; i < 25; i++) expect(await w.check()).toEqual(CALLER);
    expect(w.server.fetches).toEqual([{ url: BADGE_KEY_URL, redirect: 'manual' }]);
    expect(BADGE_KEY_URL).toBe('https://badge-api.solana.com/api/http/key');
    // Hours later the same key still verifies, with no further fetch.
    w.clock.now += 6 * 3_600_000;
    expect(await w.check()).toEqual(CALLER);
    expect(w.server.fetches).toHaveLength(1);
  });

  it('requests arriving together before the key is known share one fetch', async () => {
    const w = await world();
    const results = await Promise.all(Array.from({ length: 40 }, () => w.check()));
    expect(results.every((r) => r?.badge === '7K2Q9M')).toBe(true);
    expect(w.server.fetches).toHaveLength(1);
  });
});

describe('what the signature covers', () => {
  it('any signed field changed after signing fails: id, user, time, request id, app, URL, method', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER); // the key is in hand: every failure below is the signature's
    expect(await w.check({}, { 'x-badge-id': 'ZZZZZZ' })).toBeNull();
    expect(await w.check({}, { 'x-badge-user': 'someone-else' })).toBeNull();
    expect(await w.check({}, { 'x-badge-time': String(w.clock.now + 1) })).toBeNull();
    expect(await w.check({}, { 'x-badge-request': 'ffffffffffffffff' })).toBeNull();
    // Signed for one URL, sent to another: a different query, path, host or scheme.
    const f = w.fields();
    const headers = await w.server.key().headers(f);
    for (const url of [`${ORIGIN}${LIST}&x=1`, `${ORIGIN}/api/badge/v1/markets`, `${ORIGIN}/api/badge/v1/assets/${addr('a')}`, `https://evil.example${LIST}`, `http://solume.fun${LIST}`]) {
      expect(await w.verify(w.request(headers, url), BADGE_APP_ID), url).toBeNull();
    }
    // Signed as GET, sent as HEAD; and a method the badge API does not have.
    expect(await w.verify(w.request(await w.server.key().headers(w.fields()), `${ORIGIN}${LIST}`, 'HEAD'), BADGE_APP_ID)).toBeNull();
    expect(await w.check({ method: 'POST' })).toBeNull();
    expect(w.server.fetches).toHaveLength(1);
  });

  it('a malformed signature fails without a throw: empty, not base64, too short, too long, random, another key\'s', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER);
    const random = new Uint8Array(64);
    crypto.getRandomValues(random);
    const other = await signingKey(w.server.key().id); // someone's own key under the badge server's key id
    const forged = await other.headers(w.fields());
    for (const signature of ['', ' ', '%%%', 'not base64!', b64(random.subarray(0, 63)), b64(new Uint8Array(65)), b64(new Uint8Array(64)), b64(random), `${b64(random)}=`, forged['x-badge-signature']!]) {
      expect(await w.check({}, { 'x-badge-signature': signature }), JSON.stringify(signature)).toBeNull();
    }
    expect(await w.verify(w.request(forged), BADGE_APP_ID)).toBeNull();
    expect(w.server.fetches).toHaveLength(1);
  });

  it('malformed or missing headers fail before anything is fetched or verified', async () => {
    const w = await world();
    const good = await w.server.key().headers(w.fields());
    const bad: Record<string, string>[] = [
      {}, // no badge header at all
      { ...good, 'x-badge-id': '' },
      { ...good, 'x-badge-id': 'has space' },
      { ...good, 'x-badge-id': 'x'.repeat(33) },
      { ...good, 'x-badge-id': '../../admin' },
      { ...good, 'x-badge-user': '' },
      { ...good, 'x-badge-user': 'u'.repeat(129) },
      { ...good, 'x-badge-request': '' },
      { ...good, 'x-badge-request': 'r'.repeat(129) },
      { ...good, 'x-badge-key': '' },
      { ...good, 'x-badge-key': 'k'.repeat(129) },
      { ...good, 'x-badge-time': '' },
      { ...good, 'x-badge-time': 'now' },
      { ...good, 'x-badge-time': '-1' },
      { ...good, 'x-badge-time': '1e15' },
      { ...good, 'x-badge-time': String(Math.floor(T0 / 1000)) }, // seconds, not milliseconds
      { ...good, 'x-badge-time': '9'.repeat(17) },
    ];
    for (const headers of bad) {
      const withoutEmpty = Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== ''));
      expect(await w.verify(w.request(withoutEmpty), BADGE_APP_ID), JSON.stringify(headers)).toBeNull();
    }
    expect(w.server.fetches).toHaveLength(0);
  });
});

describe('the app id', () => {
  it('a request the badge server signed for another app is not Solume\'s badge app', async () => {
    const w = await world();
    for (const app of ['someone-else', 'solume2', 'Solume', 'xsolume', '']) expect(await w.check({ app }), app).toBeNull();
    expect(w.server.fetches).toHaveLength(0); // refused before the key is even needed
    // HTTP trims a header's value, so "solume " arrives as "solume": the signature, made over the other name, fails.
    expect(await w.check({ app: 'solume ' })).toBeNull();
    // And a request signed for Solume does not pass as another app's.
    const f = w.fields();
    expect(await w.verify(w.request(await w.server.key().headers(f)), 'another-app')).toBeNull();
    expect(BADGE_APP_ID).toBe('solume');
  });
});

describe('the time', () => {
  it('within a minute of Solume\'s clock either way; older or further ahead is refused without a fetch', async () => {
    const w = await world();
    for (const offset of [-61_000, -60_000, -5 * 60_000, -86_400_000, 60_000, 61_000, 3_600_000]) expect(await w.check({ time: String(T0 + offset) }), String(offset)).toBeNull();
    expect(w.server.fetches).toHaveLength(0);
    for (const offset of [-59_999, -30_000, 0, 30_000, 59_999]) expect(await w.check({ time: String(T0 + offset) }), String(offset)).toEqual(CALLER);
  });

  it('a request signed now is refused once it is a minute old', async () => {
    const w = await world();
    const f = w.fields();
    const headers = await w.server.key().headers(f);
    w.clock.now += 61_000;
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
  });
});

describe('replays', () => {
  it('the same signed request passes once; again it is counted per IP', async () => {
    const w = await world();
    const headers = await w.server.key().headers(w.fields());
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toEqual(CALLER);
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
    w.clock.now += 30_000;
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
    // Past the minute the id may be forgotten: the time check refuses the request by then.
    w.clock.now += 31_000;
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
    w.clock.now += 10 * 60_000;
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
    // The badge's next request (its own id) is unaffected.
    expect(await w.check()).toEqual(CALLER);
  });

  it('two copies arriving together: exactly one passes', async () => {
    const w = await world();
    for (const warm of [false, true]) {
      const headers = await w.server.key().headers(w.fields());
      const results = await Promise.all(Array.from({ length: 8 }, () => w.verify(w.request(headers), BADGE_APP_ID)));
      expect(results.filter((r) => r !== null), warm ? 'key cached' : 'key being fetched').toHaveLength(1);
    }
  });

  it('remembers ids only for their minute: a badge polling for hours does not grow the memory', async () => {
    const w = await world();
    for (let minute = 0; minute < 240; minute++) {
      w.clock.now += 60_000;
      expect(await w.check()).toEqual(CALLER);
      expect(await w.check()).toEqual(CALLER);
    }
    // A request id from hours ago is new again as far as the memory goes (and its time refuses it regardless).
    expect(await w.check({ request: '0000000000000001' })).toEqual(CALLER);
  });
});

describe('when the key cannot be had', () => {
  it.each(['http-503', 'throws', 'redirect', 'not-json', 'wrong-alg', 'short-key', 'no-id'] as const)('%s: the request is not verified, nothing throws, and the endpoint is not asked again within the minute', async (mode) => {
    const w = await world();
    w.server.mode = mode;
    for (let i = 0; i < 20; i++) expect(await w.check()).toBeNull();
    w.clock.now += 59_000;
    expect(await w.check()).toBeNull();
    expect(w.server.fetches).toHaveLength(1);
    // After the minute it is asked once more; the badge server being back, badges verify again.
    w.clock.now += 2_000;
    w.server.mode = 'ok';
    expect(await w.check()).toEqual(CALLER);
    expect(w.server.fetches).toHaveLength(2);
  });

  it('an endpoint that never answers is given up on after two seconds; requests waiting for it are served unverified', async () => {
    const w = await world();
    w.server.mode = 'hangs';
    const started = Date.now();
    const results = await Promise.all([w.check(), w.check(), w.check()]);
    expect(results).toEqual([null, null, null]);
    expect(Date.now() - started).toBeLessThan(4_000);
    expect(w.server.fetches).toHaveLength(1);
  });
});

describe('key rotation', () => {
  it('a new key id is fetched (once a minute at most); the previous key keeps verifying requests signed with it', async () => {
    const w = await world();
    const old = w.server.key();
    expect(await w.check()).toEqual(CALLER);
    w.clock.now += 5 * 60_000;
    const next = await w.server.rotate('aaaaaaaaaaaaaaaa');
    expect(await w.check()).toEqual(CALLER); // names the new key: fetched
    expect(w.server.fetches).toHaveLength(2);
    // A request still signed with the previous key (in flight during the change) verifies from the kept key.
    expect(await w.verify(w.request(await old.headers(w.fields({ key: old.id }))), BADGE_APP_ID)).toEqual(CALLER);
    // The new key's requests cannot be passed off under the old key's id, nor the other way round.
    expect(await w.verify(w.request(await next.headers(w.fields({ key: old.id }))), BADGE_APP_ID)).toBeNull();
    expect(await w.verify(w.request(await old.headers(w.fields({ key: next.id }))), BADGE_APP_ID)).toBeNull();
    expect(w.server.fetches).toHaveLength(2);
  });

  it('a rotation within a minute of the last fetch is picked up when the minute is over (per IP meanwhile)', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER);
    w.clock.now += 10_000;
    await w.server.rotate('bbbbbbbbbbbbbbbb');
    expect(await w.check()).toBeNull();
    w.clock.now += 49_000;
    expect(await w.check()).toBeNull();
    expect(w.server.fetches).toHaveLength(1);
    w.clock.now += 2_000;
    expect(await w.check()).toEqual(CALLER);
    expect(w.server.fetches).toHaveLength(2);
  });

  it('keeps the last four keys only', async () => {
    const w = await world();
    const first = w.server.key();
    expect(await w.check()).toEqual(CALLER);
    for (const id of ['k1', 'k2', 'k3', 'k4']) {
      w.clock.now += 61_000;
      await w.server.rotate(id);
      expect(await w.check()).toEqual(CALLER);
    }
    w.clock.now += 61_000;
    // The first key has aged out: its id is unknown again, and asking the server returns the current key, not it.
    expect(await w.verify(w.request(await first.headers(w.fields({ key: first.id }))), BADGE_APP_ID)).toBeNull();
  });
});

describe('spoofed badge headers', () => {
  it('unknown key ids cannot make Solume call the badge server more than once a minute', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER);
    const random = new Uint8Array(64);
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < 200; i++) {
        crypto.getRandomValues(random);
        const f = w.fields({ key: `spoof-${minute}-${i}`, badge: 'VICTIM' });
        const headers = { ...(await w.server.key().headers(f)), 'x-badge-signature': b64(random) };
        expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
      }
      w.clock.now += 61_000;
    }
    // One fetch for the real key, then at most one per elapsed minute of spoofing.
    expect(w.server.fetches.length).toBeLessThanOrEqual(1 + 3);
    expect(w.server.fetches.every((f) => f.url === BADGE_KEY_URL)).toBe(true);
    // And the real badge still verifies.
    expect(await w.check()).toEqual(CALLER);
  });

  it('a made-up badge id with a made-up signature under the real key id is never that badge', async () => {
    const w = await world();
    expect(await w.check()).toEqual(CALLER);
    const headers = { 'x-badge-app': BADGE_APP_ID, 'x-badge-id': 'VICTIM', 'x-badge-user': 'anyone', 'x-badge-time': String(w.clock.now), 'x-badge-request': 'abcdef0123456789', 'x-badge-key': w.server.key().id, 'x-badge-signature': b64(new Uint8Array(64).fill(7)) };
    expect(await w.verify(w.request(headers), BADGE_APP_ID)).toBeNull();
  });
});

describe('what is said about a signed request', () => {
  it('the outcome, once a minute for each kind, and never who it was', async () => {
    const w = await world();
    const heard: string[] = [];
    const note = (o: string) => void heard.push(o);
    const send = async (over: Partial<Fields> = {}, tamper: Record<string, string> = {}) => {
      const f = w.fields(over);
      return w.verify(w.request({ ...(await w.server.key().headers(f)), ...tamper }, f.url, f.method), BADGE_APP_ID, note);
    };
    const replayed = await w.server.key().headers(w.fields());
    expect(await send()).toEqual(CALLER);
    expect(await send()).toEqual(CALLER); // the second of a kind within the minute is not said again
    await send({ app: 'someone-else' });
    await send({}, { 'x-badge-id': 'has space' });
    await send({ time: String(T0 - 5 * 60_000) });
    await send({ key: 'unknown-key-id' });
    await send({}, { 'x-badge-id': 'ZZZZZZ' });
    await w.verify(w.request(replayed), BADGE_APP_ID, note);
    await w.verify(w.request(replayed), BADGE_APP_ID, note);
    expect(heard).toEqual(['verified', 'other-app', 'malformed', 'time', 'no-key', 'signature', 'replay']);
    for (let i = 0; i < 20; i++) await send({}, { 'x-badge-id': `SPOOF${i}` });
    expect(heard).toHaveLength(7);
    w.clock.now += 61_000;
    await send();
    await send({}, { 'x-badge-id': 'ZZZZZZ' });
    expect(heard.slice(7)).toEqual(['verified', 'signature']);
    // A note that throws changes nothing about the answer.
    w.clock.now += 61_000;
    expect(await w.verify(w.request(await w.server.key().headers(w.fields())), BADGE_APP_ID, () => { throw new Error('logger down'); })).toEqual(CALLER);
  });

  it('the Worker logs that outcome and nothing of the request: no badge id, user id, address or signature', async () => {
    const key = await signingKey('9d2b7e41c0a8f356');
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]) => void lines.push(args.map(String).join(' '));
    try {
      const app = createApp({ live: () => ({}) as never, badgeVerifier: createBadgeVerifier({ fetch: async () => Response.json(key.json) }) });
      const refuse = { limit: async () => ({ success: false }) } as unknown as RateLimit;
      const e = { ...env, LOG_LEVEL: 'info', API_RL: refuse, API_RL_HEAVY: refuse, ADMIN_RL: refuse } as unknown as Env;
      const headers = await key.headers({ app: BADGE_APP_ID, badge: 'SECRETBADGE', user: 'secret-user-id', time: String(Date.now()), request: 'secretrequestid1', key: key.id, method: 'GET', url: `http://localhost${LIST}` });
      await app.request(LIST, { headers: { ...headers, 'cf-connecting-ip': '198.51.100.7' } }, e);
      await app.request(LIST, { headers: { ...headers, 'x-badge-id': 'FORGEDBADGE', 'cf-connecting-ip': '198.51.100.7' } }, e);
    } finally {
      console.log = realLog;
    }
    const said = lines.filter((l) => l.includes('badge.signature'));
    expect(said.map((l) => JSON.parse(l) as unknown)).toEqual([
      { level: 'info', event: 'badge.signature', outcome: 'verified' },
      { level: 'info', event: 'badge.signature', outcome: 'signature' },
    ]);
    expect(lines.join('\n')).not.toMatch(/SECRETBADGE|FORGEDBADGE|secret-user-id|secretrequestid1|198\.51\.100\.7/);
  });
});

describe('only /api/badge/v1/* looks at badge headers; every other route is counted exactly as before', () => {
  type Call = { key: string };
  const limiter = (calls: Call[]) => ({ limit: async (o: { key: string }) => (calls.push({ key: o.key }), { success: false }) }) as unknown as RateLimit;
  const MINT = addr('isolation-asset');

  /** An app whose verifier accepts everything (the worst case) and whose limiters refuse everything (no handler runs). */
  function rig() {
    const seen: string[] = [];
    const badgeVerifier: BadgeVerifier = async (req) => (seen.push(new URL(req.url).pathname), { badge: 'SPOOFED', user: 'u' });
    const calls = { api: [] as Call[], heavy: [] as Call[], admin: [] as Call[] };
    const e = { ...env, ADMIN_TOKEN: 'owner-token', API_RL: limiter(calls.api), API_RL_HEAVY: limiter(calls.heavy), ADMIN_RL: limiter(calls.admin) } as unknown as Env;
    const app = createApp({ live: () => ({}) as never, badgeVerifier });
    const headers = { 'cf-connecting-ip': '203.0.113.9', 'x-badge-app': 'solume', 'x-badge-id': 'SPOOFED', 'x-badge-user': 'u', 'x-badge-time': String(Date.now()), 'x-badge-request': '1', 'x-badge-key': 'k', 'x-badge-signature': b64(new Uint8Array(64)) };
    return { app, e, seen, calls, headers };
  }

  it('the website\'s routes: the IP is the key, whatever badge headers arrive', async () => {
    const r = rig();
    const ip = { key: '203.0.113.9' };
    for (const path of ['/api/assets?timeframe=1h', '/api/filters', '/api/support', '/api/markets/status', '/api/config', '/api/nothing-here']) {
      expect((await r.app.request(path, { headers: r.headers }, r.e)).status, path).toBe(429);
    }
    expect(r.calls.api).toEqual([ip, ip, ip, ip, ip, ip]);
    for (const path of [`/api/assets/${MINT}?timeframe=1h`, `/api/assets/${MINT}/pools`]) expect((await r.app.request(path, { headers: r.headers }, r.e)).status, path).toBe(429);
    expect(r.calls.heavy).toEqual([ip, ip]);
    for (const path of ['/api/status', '/api/candidates', '/api/admin/refresh', '/api/live/onchain', '/api/underlying/diagnostics']) expect((await r.app.request(path, { headers: r.headers }, r.e)).status, path).toBe(429);
    expect(r.calls.admin).toEqual([ip, ip, ip, ip, ip]);
    expect(r.seen).toEqual([]);
    // Health stays outside every ceiling.
    expect((await r.app.request('/api/health', { headers: r.headers }, r.e)).status).toBe(200);
  });

  it('look-alike paths are not the badge API: other versions, prefixes, encodings and dot segments', async () => {
    const r = rig();
    const paths = ['/api/badge', '/api/badge/', '/api/badge/v2/markets', '/api/badge/v10/markets', '/api/badgex/v1/markets', '/api/badge/V1/markets', '/api/x/badge/v1/markets', '/api/badge/v1/../../assets', '/api/badge/v1/..%2f..%2fstatus', '/api/badge/v1/%2e%2e/%2e%2e/admin/refresh'];
    for (const path of paths) await r.app.request(path, { headers: r.headers }, r.e);
    expect(r.seen).toEqual([]);
    expect([...r.calls.api, ...r.calls.heavy, ...r.calls.admin].every((c) => c.key === '203.0.113.9')).toBe(true);
    // An owner path reached through the badge prefix is still an owner path: the owner ceiling, then the bearer.
    expect(r.calls.admin).toHaveLength(2);
    const open = { ...r.e, ADMIN_RL: { limit: async () => ({ success: true }) } } as unknown as Env;
    expect((await r.app.request('/api/badge/v1/..%2f..%2fstatus', { headers: r.headers }, open)).status).toBe(401);
  });

  it('the badge routes are the only ones verified, in their own buckets; without a signature header nothing is verified', async () => {
    const r = rig();
    await r.app.request(LIST, { headers: r.headers }, r.e);
    await r.app.request(`/api/badge/v1/assets/${MINT}?tf=1h`, { headers: r.headers }, r.e);
    expect(r.seen).toEqual(['/api/badge/v1/markets', `/api/badge/v1/assets/${MINT}`]);
    expect(r.calls.api).toEqual([{ key: 'badge:SPOOFED' }]);
    expect(r.calls.heavy).toEqual([{ key: 'badge:SPOOFED' }]);
    const { 'x-badge-signature': _signature, ...unsigned } = r.headers;
    await r.app.request(LIST, { headers: unsigned }, r.e);
    expect(r.seen).toHaveLength(2);
    expect(r.calls.api[1]).toEqual({ key: '203.0.113.9' });
    expect(r.calls.admin).toEqual([]);
  });

  it('the one request the Worker itself sends for a badge is the key fetch: none for unsigned requests, one for any number of signed ones', async () => {
    const key = await signingKey('9d2b7e41c0a8f356');
    const sent: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => (sent.push(String(input instanceof Request ? input.url : input)), Response.json(key.json))) as typeof fetch;
    try {
      // The app as production builds it: its own verifier, the global fetch. The limiters refuse, so no handler runs.
      const calls: Call[] = [];
      const e = { ...env, API_RL: limiter(calls), API_RL_HEAVY: limiter(calls), ADMIN_RL: limiter(calls) } as unknown as Env;
      const app = createApp({ live: () => ({}) as never });
      for (const path of [LIST, `/api/badge/v1/assets/${MINT}?tf=1h`, '/api/assets?timeframe=1h']) await app.request(path, { headers: { 'cf-connecting-ip': '203.0.113.9' } }, e);
      expect(sent).toEqual([]);
      for (let i = 0; i < 30; i++) {
        const url = `http://localhost${LIST}`;
        const headers = await key.headers({ app: BADGE_APP_ID, badge: `B${i}`, user: 'u', time: String(Date.now()), request: `r${i}`, key: key.id, method: 'GET', url });
        expect((await app.request(LIST, { headers: { ...headers, 'cf-connecting-ip': '198.51.100.7' } }, e)).status).toBe(429);
      }
      expect(sent).toEqual([BADGE_KEY_URL]);
      expect(calls.slice(-2)).toEqual([{ key: 'badge:B28' }, { key: 'badge:B29' }]);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('the path rules themselves', () => {
    expect(BADGE_PATH.source).toBe('^\\/api\\/badge\\/v1\\/');
    for (const p of ['/api/badge/v1/markets', `/api/badge/v1/assets/${MINT}`]) expect(BADGE_PATH.test(p) && !OWNER_PATH.test(p) && !HEAVY_PATH.test(p), p).toBe(true);
    expect(BADGE_HEAVY_PATH.test(`/api/badge/v1/assets/${MINT}`)).toBe(true);
    expect(BADGE_HEAVY_PATH.test(`/api/badge/v1/assets/${MINT}/pools`)).toBe(false);
    // The buckets of the routes that existed before the badge API are what they were.
    const before: [string, boolean, ReturnType<typeof rateLimitBucket>][] = [
      ['/api/health', false, null],
      ['/api/assets', false, 'api'],
      [`/api/assets/${MINT}`, false, 'heavy'],
      [`/api/assets/${MINT}/pools`, false, 'heavy'],
      ['/api/filters', false, 'api'],
      ['/api/support', false, 'api'],
      ['/api/markets/status', false, 'api'],
      ['/api/status', true, 'admin'],
      ['/api/admin/refresh', true, 'admin'],
    ];
    for (const [path, owner, bucket] of before) expect(rateLimitBucket(path, owner), path).toBe(bucket);
  });
});
