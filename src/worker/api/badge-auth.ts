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
 * can only fall back to the existing protection, never open anything.
 *
 * What is checked, in this order (the badge server's own recipe): the app id is Solume's; the headers are well formed;
 * the time is within a minute of this clock; the signature verifies against the key the request names, over the
 * method and the exact URL; and the request id has not been seen in that minute (a replay is counted per IP). The
 * replay memory is this isolate's: Cloudflare runs several, so a copy sent to another one passes there once — which
 * gains it a place under the replayed badge's own ceiling, to read public data. Badge and user ids are the limiter key
 * of one request and are never logged or stored.
 *
 * The signing key is the one outbound request this makes: at most once a minute per isolate, only when a request
 * names a key not held, shared by every request that waits for it, given up after two seconds, never followed
 * through a redirect. No header a caller sends can make it happen more often.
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
/** Request ids remembered at once (each for two minutes at most). Past it nothing new is remembered: counted per IP. */
const MAX_SEEN = 50_000;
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

/** How a signed request fared. Never carries an id: it is for a log line that says whether verification works at all. */
export type BadgeOutcome = 'verified' | 'other-app' | 'malformed' | 'time' | 'no-key' | 'signature' | 'replay' | 'error';

/**
 * The verified badge behind a request from `app`, or null (unsigned, malformed, expired, unknown key, bad signature,
 * replayed). `note` hears the outcome, at most once a minute for each kind.
 */
export type BadgeVerifier = (req: Request, app: string, note?: (outcome: BadgeOutcome) => void) => Promise<BadgeCaller | null>;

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

  /** Request id -> when it stops being acceptable (its time plus the window), oldest first. */
  const seen = new Map<string, number>();

  /** True the first time `id` comes; the check and the claim are one step (no await in between). */
  function firstTime(id: string, time: number, at: number): boolean {
    // Ids arrive in roughly the order of their times: those at the front are the ones that have run out.
    for (const [k, until] of seen) {
      if (until > at) break;
      seen.delete(k);
    }
    if (seen.has(id) || seen.size >= MAX_SEEN) return false;
    seen.set(id, time + MAX_CLOCK_SKEW_MS);
    return true;
  }

  async function loadKey(): Promise<void> {
    const res = await fetchKey(BADGE_KEY_URL, { signal: AbortSignal.timeout(KEY_TIMEOUT_MS), redirect: 'manual' });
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

  /** When each outcome was last passed on: one line a minute for each tells whether verification works, and no more. */
  const noted = new Map<BadgeOutcome, number>();

  async function check(req: Request, app: string): Promise<[BadgeOutcome, BadgeCaller | null]> {
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return ['malformed', null];
      const h = (name: string) => req.headers.get(name) ?? '';
      const badge = h('x-badge-id');
      const user = h('x-badge-user');
      const time = h('x-badge-time');
      const request = h('x-badge-request');
      const keyId = h('x-badge-key');
      if (h('x-badge-app') !== app) return ['other-app', null];
      if (!BADGE_ID.test(badge) || !TOKEN.test(user) || !TIME.test(time) || !TOKEN.test(request) || !TOKEN.test(keyId)) return ['malformed', null];
      if (!(Math.abs(now() - Number(time)) < MAX_CLOCK_SKEW_MS)) return ['time', null];
      const signature = fromBase64(h('x-badge-signature'));
      if (!signature || signature.length !== 64) return ['malformed', null];
      const key = await keyFor(keyId);
      if (!key) return ['no-key', null];
      // The nine signed lines: the URL is the one the badge asked for (Solume is served on it directly, never rewritten).
      const signed = ['badge-http-v1', req.method, req.url.split('#')[0], EMPTY_BODY_SHA256, app, badge, user, time, request].join('\n');
      if (!(await crypto.subtle.verify({ name: 'Ed25519' }, key, signature, new TextEncoder().encode(signed)))) return ['signature', null];
      // Verifying took time: the clock is read again, and the claim follows with nothing awaited in between.
      const at = now();
      if (!(Math.abs(at - Number(time)) < MAX_CLOCK_SKEW_MS)) return ['time', null];
      return firstTime(request, Number(time), at) ? ['verified', { badge, user }] : ['replay', null];
    } catch {
      return ['error', null];
    }
  }

  return async (req, app, note) => {
    const [outcome, caller] = await check(req, app);
    if (note) {
      const at = now();
      if (!(at - (noted.get(outcome) ?? Number.NEGATIVE_INFINITY) < KEY_REFETCH_MS)) {
        noted.set(outcome, at);
        try {
          note(outcome);
        } catch {
          /* a log line must not decide how a request is counted */
        }
      }
    }
    return caller;
  };
}
