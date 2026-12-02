/**
 * A Solume badge API for the app's tests: it answers /markets and /assets/:mint from data the test controls, in the
 * wire format of src/shared/badge.ts. Its default data is the two fixtures the Worker's own tests pin
 * (tests/fixtures/badge-*-v1.json), so the app is tested against what the real API answers.
 */
import { fixture } from './harness.mjs';

/** The unix second the fixtures were built at, and the badge's clock at launch (so their ages start as written). */
export const T0 = 1796126412;

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
/** A deterministic 44-character address from a label. */
export function address(label) {
  let h = 7;
  for (const ch of label) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  let out = '';
  for (let i = 0; i < 44; i++) {
    h = (h * 1103515245 + 12345) >>> 0;
    out += B58[h % B58.length];
  }
  return out;
}

/** `n` market rows: symbols A001.., falling volume, live, both LP scores. */
export function marketRows(n) {
  return Array.from({ length: n }, (_, i) => [`A${String(i + 1).padStart(3, '0')}`, address(`asset-${i}`), 100 + i, (i % 7) - 3 + 0.25, 1_000_000 - i * 1000, 90 - (i % 60), 40 + (i % 50), null, 0, 5, 110, 5, 0]);
}

export function solume() {
  const markets = fixture('badge-markets-v1.json');
  const asset = fixture('badge-asset-v1.json');
  const server = {
    markets,
    /** mint -> asset response; any other mint answers `asset` with its head renamed. */
    assets: { [markets.rows[0][1]]: asset },
    asset,
    /** Set to an error word ("offline", "timeout", ...) to make the badge server fail every request. */
    down: null,
    /** Set to an HTTP status to answer every request with an API error. */
    status: null,
    /** Set to a function (url) => answer to override everything. */
    override: null,
    /** Requests seen: { url, path, query, headers, at }. */
    log: [],
    serve(url, headers, at, id) {
      const u = new URL(url);
      const query = Object.fromEntries(u.searchParams);
      // A request left waiting is offered again later: it is one request.
      if (!server.log.some((r) => r.id === id)) server.log.push({ id, url, path: u.pathname, query, headers, at });
      if (server.override) {
        const answer = server.override(url, headers, at, id);
        if (answer !== null) return answer;
      }
      if (server.down) return { error: server.down };
      if (server.status) return { status: server.status, body: { error: { code: server.status === 404 ? 'not_found' : server.status === 429 ? 'rate_limited' : 'maintenance', message: 'x' } } };
      const t = T0 + Math.floor(at / 1000);
      const o = Number(query.o ?? 0);
      if (u.pathname === '/api/badge/v1/markets') {
        const n = Number(query.n ?? 8);
        const m = server.markets;
        return { body: { ...m, t, tf: query.tf ?? m.tf, s: query.s ?? m.s, o, total: m.rows.length, rows: m.rows.slice(o, o + n) } };
      }
      const hit = /^\/api\/badge\/v1\/assets\/([^/]+)$/.exec(u.pathname);
      if (hit) {
        const a = server.assets[hit[1]] ?? { ...server.asset, a: [hit[1].slice(0, 5), 'Some asset', ...server.asset.a.slice(2)] };
        const n = Number(query.n ?? 5);
        const all = query.pool ? a.pools.filter((p) => p[0] === query.pool) : a.pools;
        return { body: { ...a, t, tf: query.tf ?? a.tf, o, total: all.length, pools: all.slice(o, o + n) } };
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } };
    },
    /** The last request, and the last one to a path containing `part`. */
    last(part = '') {
      return server.log.filter((r) => r.url.includes(part)).at(-1);
    },
    count(part = '') {
      return server.log.filter((r) => r.url.includes(part)).length;
    },
  };
  return server;
}
