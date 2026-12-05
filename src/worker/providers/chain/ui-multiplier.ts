/**
 * Token-2022 "scaled UI amount" multipliers, read directly from each mint account (getMultipleAccounts, jsonParsed).
 *
 * Many tokenised stocks carry the scaledUiAmountConfig extension: a wallet shows `raw amount × multiplier`, and the
 * issuer changes the multiplier for splits and dividends (a new multiplier with the time it takes effect). A price
 * quoted per RAW token unit — as CoinGecko's on-chain API quotes it — is therefore `multiplier` times the price of one
 * displayed token. Measured 5 Dec 2026: 63 of 197 priced mints had an effective multiplier other than 1 (NFLXx 10,
 * SNDKx 8, TQQQx ≈ 2.01, dividend adjusters such as SPYx 1.0057).
 *
 *   UI price = raw-unit price ÷ effective multiplier
 *   effective multiplier = newMultiplier once newMultiplierEffectiveTimestamp has passed, else multiplier
 *
 * A mint without the extension (plain SPL Token, or Token-2022 without it) has multiplier 1. A mint that could not be
 * read is UNKNOWN, never assumed to be 1: the caller must not use a raw-unit price for it.
 *
 * Where the read goes: through the on-chain RPC pool's keyed endpoint (the Helius key, onchain/rpc.ts) when there is
 * one — the pool's pacing, credit budget and cooldowns apply, and each call counts as one credit — and otherwise, or
 * when the key cannot take it, straight to the configured endpoints in order.
 */
import type { HttpClient } from '../../lib/http';
import { errorMessage, type Logger } from '../../lib/log';
import { chunk, isSolanaAddress } from '../../lib/util';
import type { RpcClient } from '../../onchain/rpc';
import { SPL_TOKEN_PROGRAM, TOKEN_2022_PROGRAM, rpc } from './token-fees';

export interface UiMultiplier {
  multiplier: number;
  /** A change the issuer has scheduled: applies from `effectiveAt` (unix seconds). */
  next: { multiplier: number; effectiveAt: number } | null;
}

interface ParsedMintAccount {
  owner?: string;
  data?: unknown;
}

const positive = (v: unknown): number | null => {
  const n = typeof v === 'string' || typeof v === 'number' ? Number(v) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** One mint account (jsonParsed) → its multiplier configuration; null = missing, not a token mint, or unreadable. */
export function parseUiMultiplier(account: ParsedMintAccount | null | undefined): UiMultiplier | null {
  if (!account || (account.owner !== TOKEN_2022_PROGRAM && account.owner !== SPL_TOKEN_PROGRAM)) return null;
  const parsed = (account.data as { parsed?: { type?: string; info?: { extensions?: { extension: string; state?: Record<string, unknown> }[] } } } | undefined)?.parsed;
  // An account the RPC could not parse (raw base64 data) tells nothing about its extensions.
  if (!parsed || parsed.type !== 'mint') return null;
  const state = (parsed.info?.extensions ?? []).find((e) => e.extension === 'scaledUiAmountConfig')?.state;
  if (!state) return { multiplier: 1, next: null };
  const multiplier = positive(state['multiplier']);
  const next = positive(state['newMultiplier']);
  const effectiveAt = Number(state['newMultiplierEffectiveTimestamp']);
  if (multiplier === null || next === null || !Number.isFinite(effectiveAt)) return null;
  return { multiplier, next: { multiplier: next, effectiveAt } };
}

/** The multiplier in effect at `nowMs`. */
export function effectiveMultiplier(m: UiMultiplier, nowMs: number): number {
  return m.next && nowMs / 1000 >= m.next.effectiveAt ? m.next.multiplier : m.multiplier;
}

export const UI_MULTIPLIER_TIMING = {
  /** Re-read a mint this often (issuers adjust dividend multipliers without notice). */
  refreshMs: 30 * 60_000,
  /** A reading older than this is no longer trusted: the multiplier is unknown until it is read again. */
  maxAgeMs: 3 * 3_600_000,
  /** After a failed read, wait this long before trying the same mints again. */
  retryMs: 2 * 60_000,
} as const;

/** Mints per call through a keyed endpoint (getMultipleAccounts takes 100 accounts). */
export const KEYED_BATCH = 100;

export interface UiMultiplierDeps {
  http: HttpClient;
  /** The on-chain RPC pool, given only when it has the keyed endpoint: read through that first (never its keyless ones). */
  pool?: Pick<RpcClient, 'call'> | null;
  /** Without the keyed endpoint, or when it cannot take the read: tried in order; each with the most mints it accepts per call. */
  endpoints: readonly { url: string; batchSize: number }[];
  log: Logger;
  now: () => number;
}

/** The multipliers of the mints whose raw-unit prices Solume uses, kept current in memory (no storage: they are re-read after a restart). */
export class UiMultiplierStore {
  private readonly held = new Map<string, { value: UiMultiplier; readAt: number }>();
  private readonly attemptedAt = new Map<string, number>();
  private running: Promise<number> | null = null;
  private readonly counters = { reads: 0, keyedReads: 0, failures: 0, lastSuccessAt: null as number | null, lastFailure: null as { at: number; error: string } | null };

  constructor(private readonly deps: UiMultiplierDeps) {}

  /** The multiplier in effect now; null = never read, unreadable, or read too long ago. */
  get(mint: string, now = this.deps.now()): number | null {
    const h = this.held.get(mint);
    if (!h || now - h.readAt > UI_MULTIPLIER_TIMING.maxAgeMs) return null;
    return effectiveMultiplier(h.value, now);
  }

  /** Of these mints, the ones to read now: never read, or due for a re-read (not those that just failed). */
  due(mints: readonly string[], now = this.deps.now()): string[] {
    return mints.filter((m) => {
      const h = this.held.get(m);
      if (h && now - h.readAt < UI_MULTIPLIER_TIMING.refreshMs) return false;
      return now - (this.attemptedAt.get(m) ?? 0) >= UI_MULTIPLIER_TIMING.retryMs;
    });
  }

  /** Read these mints (one run at a time; a second call while one runs returns that run). Returns how many were read. */
  refresh(mints: readonly string[]): Promise<number> {
    if (this.running) return this.running;
    const valid = [...new Set(mints.filter(isSolanaAddress))];
    if (valid.length === 0) return Promise.resolve(0);
    const started = this.deps.now();
    for (const m of valid) this.attemptedAt.set(m, started);
    this.running = this.read(valid).finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async read(mints: string[]): Promise<number> {
    const errors: string[] = [];
    const pool = this.deps.pool;
    const params = (batch: string[]) => [batch, { encoding: 'jsonParsed' }];
    const sources: { keyed: boolean; batchSize: number; call: (batch: string[]) => Promise<unknown> }[] = [
      ...(pool ? [{ keyed: true, batchSize: KEYED_BATCH, call: (batch: string[]) => pool.call<unknown>('getMultipleAccounts', params(batch), { keyedOnly: true }) }] : []),
      ...this.deps.endpoints.map((e) => ({ keyed: false, batchSize: e.batchSize, call: (batch: string[]) => rpc(this.deps.http, e.url, 'getMultipleAccounts', params(batch)) })),
    ];
    for (const source of sources) {
      try {
        let n = 0;
        for (const batch of chunk(mints, Math.max(1, Math.min(100, source.batchSize)))) {
          const result = (await source.call(batch)) as { value?: (ParsedMintAccount | null)[] } | null;
          if (!result || !Array.isArray(result.value) || result.value.length !== batch.length) throw new Error('getMultipleAccounts: unexpected response');
          const at = this.deps.now();
          batch.forEach((mint, i) => {
            const value = parseUiMultiplier(result.value![i]);
            // An unreadable account leaves the previous reading to age out; it never becomes "1".
            if (value) {
              this.held.set(mint, { value, readAt: at });
              n++;
            }
          });
        }
        this.counters.reads += n;
        if (source.keyed) this.counters.keyedReads += n;
        this.counters.lastSuccessAt = this.deps.now();
        return n;
      } catch (err) {
        errors.push(`${source.keyed ? 'keyed: ' : ''}${errorMessage(err)}`);
      }
    }
    // What the keyed endpoint said comes first, then the last endpoint tried.
    const error = [...new Set([errors[0], errors.at(-1)])].filter(Boolean).join(' · ').slice(0, 160);
    this.counters.failures++;
    this.counters.lastFailure = { at: this.deps.now(), error };
    this.deps.log.warn('multipliers.read_failed', { mints: mints.length, error });
    return 0;
  }

  diagnostics(now = this.deps.now()) {
    let scaled = 0;
    let scheduled = 0;
    let expired = 0;
    for (const h of this.held.values()) {
      if (now - h.readAt > UI_MULTIPLIER_TIMING.maxAgeMs) expired++;
      if (effectiveMultiplier(h.value, now) !== 1) scaled++;
      if (h.value.next && h.value.next.effectiveAt * 1000 > now) scheduled++;
    }
    return { held: this.held.size, scaled, scheduledChanges: scheduled, expired, ...this.counters };
  }
}
