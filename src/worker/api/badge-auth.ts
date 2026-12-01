/**
 * Which badge is calling the badge API — for the rate limiter only.
 *
 * A badge cannot open its own connection while an app runs: the badge server (badge-api.solana.com) makes the request
 * for it. Every badge therefore reaches Solume from the badge server's addresses, and a ceiling counted per client IP
 * would be ONE ceiling for all badges together. The badge server signs each request with the badge it comes from
 * (Ed25519; solana-os docs/LUA_API.md, "What your server receives"); a request whose signature verifies is counted
 * per badge instead (api/app.ts).
 *
 * Nothing else depends on this. The badge API is public and read-only: an unsigned or unverifiable request is served
 * like any other public request and counted per IP, so a failure here (the key cannot be fetched, the format changes)
 * can only fall back to the existing protection, never open anything. Replays are not tracked — a replayed request
 * reads public data under the replayed badge's own ceiling. Badge and user ids are the limiter key of one request and
 * are never logged or stored.
 */

/** The badge server's signing key (its API address, not the store's: the store answers scripts with a browser challenge). */
export const BADGE_KEY_URL = 'https://badge-api.solana.com/api/http/key';
/** A request is accepted this far from Solume's clock. */
const MAX_CLOCK_SKEW_MS = 60_000;
/** The key is fetched at most this often (an unknown key id in a request cannot trigger more). */
const KEY_REFETCH_MS = 60_000;
const KEY_TIMEOUT_MS = 2_000;
/** Keys kept (the badge server may replace its key; old ones age out). */
const MAX_KEYS = 4;
/** SHA-256 of an empty body: every badge API request is a GET. */
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

// Bounds only (the signature is what proves a header): printable ASCII without spaces, short enough for a limiter key.
const TOKEN = /^[\x21-\x7e]{1,128}$/;
const BADGE_ID = /^[A-Za-z0-9_-]{1,32}$/;
const TIME = /^\d{10,16}$/;

export interface BadgeCaller {
  badge: string;
  user: string;
}

/** The verified badge behind a request from `app`, or null (unsigned, malformed, expired, unknown key, bad signature). */
export type BadgeVerifier = (req: Request, app: string) => Promise<BadgeCaller | null>;

export interface BadgeVerifierOptions {
  /** Fetches the signing key (default: the global fetch). Tests inject one. */
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  try {
    return Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

export function createBadgeVerifier(opts: BadgeVerifierOptions = {}): BadgeVerifier {
  const fetchKey = opts.fetch ?? ((url: string, init?: RequestInit) => fetch(url, init));
  const now = opts.now ?? Date.now;
  const keys = new Map<string, CryptoKey>();
  // The key fetch in flight: every request waits for the same one.
  let fetching: Promise<void> | null = null;
  let fetchedAt = Number.NEGATIVE_INFINITY;

  async function loadKey(): Promise<void> {
    const res = await fetchKey(BADGE_KEY_URL, { signal: AbortSignal.timeout(KEY_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`badge key: HTTP ${res.status}`);
    const k = (await res.json()) as { id?: unknown; alg?: unknown; key?: unknown };
    const raw = typeof k.key === 'string' ? fromBase64(k.key) : null;
    if (typeof k.id !== 'string' || !TOKEN.test(k.id) || k.alg !== 'Ed25519' || !raw || raw.length !== 32) throw new Error('badge key: unexpected answer');
    keys.set(k.id, await crypto.subtle.importKey('raw', raw, { name: 'Ed25519' }, false, ['verify']));
    while (keys.size > MAX_KEYS) keys.delete(keys.keys().next().value!);
  }

  async function keyFor(id: string): Promise<CryptoKey | null> {
    if (!keys.has(id) && !fetching && now() - fetchedAt > KEY_REFETCH_MS) {
      fetchedAt = now();
      // A failed fetch is not retried before KEY_REFETCH_MS: meanwhile badges are counted per IP, as before.
      fetching = loadKey()
        .catch(() => undefined)
        .finally(() => {
          fetching = null;
        });
    }
    if (!keys.has(id) && fetching) await fetching;
    return keys.get(id) ?? null;
  }

  return async (req, app) => {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return null;
      const h = (name: string) => req.headers.get(name) ?? '';
      const badge = h('x-badge-id');
      const user = h('x-badge-user');
      const time = h('x-badge-time');
      const request = h('x-badge-request');
      const keyId = h('x-badge-key');
      if (h('x-badge-app') !== app || !BADGE_ID.test(badge) || !TOKEN.test(user) || !TIME.test(time) || !TOKEN.test(request) || !TOKEN.test(keyId)) return null;
      if (!(Math.abs(now() - Number(time)) < MAX_CLOCK_SKEW_MS)) return null;
      const signature = fromBase64(h('x-badge-signature'));
      if (!signature || signature.length !== 64) return null;
      const key = await keyFor(keyId);
      if (!key) return null;
      // The nine signed lines: the URL is the one the badge asked for (Solume is served on it directly, never rewritten).
      const signed = ['badge-http-v1', req.method, req.url.split('#')[0], EMPTY_BODY_SHA256, app, badge, user, time, request].join('\n');
      const ok = await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, new TextEncoder().encode(signed));
      return ok ? { badge, user } : null;
    } catch {
      return null;
    }
  };
}
