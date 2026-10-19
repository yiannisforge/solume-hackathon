/**
 * Browser-side GeckoTerminal client (public, keyless, CORS "*").
 *
 * Why in the browser: GeckoTerminal's keyless quota is per IP, and Cloudflare
 * Workers share egress IPs, so server-side calls are throttled. From the
 * user's own connection the public API (~30 calls/min) works. Solume uses it
 * only on demand — top-ranked, visible, expanded or searched assets — with a
 * 60 s cache, request de-duplication, a paced queue and 429 backoff.
 *
 * Only ELIGIBLE pools are kept (shared rule: exact mint vs canonical USDC/WSOL,
 * no Pump.fun). Nothing here is written back to the server.
 */
import type { PoolView } from '../../shared/api-types';
import { dexDisplayName, displayPair, displaySymbol, eligibleQuote } from '../../shared/eligibility';
import type { Timeframe } from '../../shared/domain';

const BASE = 'https://api.geckoterminal.com/api/v2/networks/solana';
const CACHE_TTL_MS = 60_000;
/** ≤ 20 calls/min: comfortably under the public ~30/min. */
const MIN_SPACING_MS = 3_000;
const BACKOFF_MS = 30_000;

interface CacheEntry<T> {
  at: number;
  value: T;
}
const cache = new Map<string, CacheEntry<unknown>>();
const inflight = new Map<string, Promise<unknown>>();
let nextSlot = 0;
let blockedUntil = 0;
const queue: { url: string; resolve: (v: unknown) => void; reject: (e: unknown) => void; priority: number; attempts: number }[] = [];
const MAX_ATTEMPTS = 3;
let pumping = false;

export const geckoStats = { calls: 0, cacheHits: 0, rateLimited: 0 };

async function pump() {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0) {
      queue.sort((a, b) => b.priority - a.priority);
      const job = queue.shift()!;
      const wait = Math.max(nextSlot, blockedUntil) - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      nextSlot = Date.now() + MIN_SPACING_MS;
      job.attempts++;
      let res: Response;
      try {
        geckoStats.calls++;
        res = await fetch(job.url, { headers: { accept: 'application/json' } });
      } catch (err) {
        // GeckoTerminal's 429 responses carry no CORS header, so the browser
        // reports a rate limit as a network/CORS failure: back off as for a 429.
        backOff(job, err);
        continue;
      }
      if (res.status === 429) {
        backOff(job, new Error('GeckoTerminal rate limited'));
        continue;
      }
      try {
        if (!res.ok) throw new Error(`GeckoTerminal HTTP ${res.status}`);
        job.resolve(await res.json());
      } catch (err) {
        job.reject(err);
      }
    }
  } finally {
    pumping = false;
  }
}

function backOff(job: (typeof queue)[number], err: unknown) {
  geckoStats.rateLimited++;
  blockedUntil = Date.now() + BACKOFF_MS;
  if (job.attempts < MAX_ATTEMPTS) queue.unshift(job); // retry after the backoff
  else job.reject(err);
}

/** Cached, de-duplicated, rate-limited GET. Higher priority runs first. */
export function geckoGet<T>(path: string, priority = 0): Promise<T> {
  const url = `${BASE}${path}`;
  const hit = cache.get(url);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    geckoStats.cacheHits++;
    return Promise.resolve(hit.value as T);
  }
  const existing = inflight.get(url);
  if (existing) return existing as Promise<T>;
  const p = new Promise<unknown>((resolve, reject) => {
    queue.push({ url, resolve, reject, priority, attempts: 0 });
    void pump();
  })
    .then((value) => {
      cache.set(url, { at: Date.now(), value });
      return value;
    })
    .finally(() => inflight.delete(url));
  inflight.set(url, p);
  return p as Promise<T>;
}

// ---- JSON:API normalisation -------------------------------------------------

interface GtResource {
  id: string;
  type: string;
  attributes: Record<string, unknown>;
  relationships?: Record<string, { data?: { id: string } | null }>;
}
interface GtResponse {
  data: GtResource[];
  included?: GtResource[];
}

const n = (v: unknown): number | null => {
  const x = typeof v === 'number' ? v : typeof v === 'string' && v !== '' ? Number(v) : NaN;
  return Number.isFinite(x) ? x : null;
};
const strip = (id: string | undefined) => (id ? id.slice(id.indexOf('_') + 1) : '');
const TF: Record<Timeframe, string> = { '5m': 'm5', '1h': 'h1', '6h': 'h6', '24h': 'h24' };

export interface BrowserPool extends PoolView {
  source: 'browser:geckoterminal';
}

function toPool(r: GtResource, included: Map<string, GtResource>, assetMint: string, now: number): BrowserPool | null {
  const a = r.attributes;
  const baseId = r.relationships?.['base_token']?.data?.id;
  const quoteId = r.relationships?.['quote_token']?.data?.id;
  const dexId = r.relationships?.['dex']?.data?.id ?? 'unknown';
  const baseMint = strip(baseId);
  const quoteMint = strip(quoteId);
  const quote = eligibleQuote({ baseMint, quoteMint, dexId }, assetMint);
  if (!quote) return null;
  const sym = (id: string | undefined) => (id ? (included.get(`token:${id}`)?.attributes['symbol'] as string | undefined) ?? null : null);
  const baseSymbol = sym(baseId);
  const quoteSymbol = sym(quoteId);
  const vol = (a['volume_usd'] ?? {}) as Record<string, unknown>;
  const address = String(a['address'] ?? '');
  const assetIsQuote = quoteMint === assetMint;
  const created = typeof a['pool_created_at'] === 'string' ? Date.parse(a['pool_created_at']) : NaN;
  return {
    source: 'browser:geckoterminal',
    network: 'solana',
    address,
    dexId,
    dexName: dexDisplayName(dexId, included.get(`dex:${dexId}`)?.attributes['name'] as string | undefined),
    name: (a['name'] as string | undefined) ?? null,
    baseMint,
    quoteMint,
    baseSymbol: displaySymbol(baseMint, baseSymbol),
    quoteSymbol: displaySymbol(quoteMint, quoteSymbol),
    assetIsQuote,
    pair: displayPair({ baseMint, quoteMint, baseSymbol, quoteSymbol }, assetMint),
    quoteKind: quote,
    volumes: { '5m': n(vol[TF['5m']]), '1h': n(vol[TF['1h']]), '6h': n(vol[TF['6h']]), '24h': n(vol[TF['24h']]) },
    priceUsd: n(assetIsQuote ? a['quote_token_price_usd'] : a['base_token_price_usd']),
    liquidityUsd: n(a['reserve_in_usd']),
    poolCreatedAt: Number.isFinite(created) ? created : null,
    firstSeen: now,
    isNew: false,
    capturedAt: now,
    stale: false,
    enrichment: null,
    links: [
      { label: 'GeckoTerminal', url: `https://www.geckoterminal.com/solana/pools/${address}` },
      { label: 'Solscan', url: `https://solscan.io/account/${address}` },
    ],
  };
}

function indexIncluded(res: GtResponse) {
  return new Map((res.included ?? []).map((x) => [`${x.type}:${x.id}`, x]));
}

/** Eligible pools GeckoTerminal knows for `mint` (top page, sorted by volume/liquidity). */
export async function fetchEligiblePools(mint: string, priority = 0): Promise<BrowserPool[]> {
  const res = await geckoGet<GtResponse>(`/tokens/${mint}/pools?page=1&include=base_token,quote_token,dex`, priority);
  const included = indexIncluded(res);
  const now = Date.now();
  return res.data.map((r) => toPool(r, included, mint, now)).filter((p): p is BrowserPool => p !== null && p.address !== '');
}

/** Newest Solana pools; returns eligible ones for any mint in `universe`. */
export async function fetchNewEligiblePools(universe: ReadonlyMap<string, string>): Promise<{ assetMint: string; pool: BrowserPool }[]> {
  const res = await geckoGet<GtResponse>(`/new_pools?page=1&include=base_token,quote_token,dex`, -1);
  const included = indexIncluded(res);
  const now = Date.now();
  const out: { assetMint: string; pool: BrowserPool }[] = [];
  for (const r of res.data) {
    for (const side of ['base_token', 'quote_token']) {
      const mint = strip(r.relationships?.[side]?.data?.id);
      if (!universe.has(mint)) continue;
      const pool = toPool(r, included, mint, now);
      if (pool) out.push({ assetMint: mint, pool: { ...pool, isNew: true } });
    }
  }
  return out;
}
