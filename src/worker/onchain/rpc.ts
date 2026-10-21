/**
 * Free Solana RPC access for the on-chain collector (HTTP + WebSocket).
 *
 * Measured from Cloudflare's edge (Oct 2026):
 *   api.mainnet-beta.solana.com   403 "Your IP or provider is blocked" (HTTP and WS)
 *   solana-rpc.publicnode.com     WS opens, logsSubscribe rate-limited (1 of 60 accepted); HTTP 429
 *   rpc.solanatracker.io/public   WS: 60/60 logsSubscribe confirmed and streaming; HTTP OK
 *
 * Endpoints are tried in order. An optional free-key provider can be put first
 * with the SOLANA_RPC_URL / SOLANA_WS_URL secrets — never a paid dependency.
 */
import type { HttpClient } from '../lib/http';
import type { HeliusPool, HeliusPriority } from './helius';
import type { Logger } from '../lib/log';
import { errorMessage } from '../lib/log';

export interface RpcEndpoint {
  name: string;
  http: string;
  ws: string | null;
}

export function rpcEndpoints(env: { SOLANA_RPC_URL?: string; SOLANA_WS_URL?: string }): RpcEndpoint[] {
  const custom = env.SOLANA_RPC_URL?.trim();
  const customWs = env.SOLANA_WS_URL?.trim();
  return [
    ...(custom ? [{ name: 'custom', http: custom, ws: customWs || custom.replace(/^http/, 'ws') }] : []),
    { name: 'solanatracker-public', http: 'https://rpc.solanatracker.io/public', ws: 'wss://rpc.solanatracker.io/public' },
  ];
}

export interface RpcClient {
  /** Free provider (the collector budgets these calls itself). */
  call<T>(method: string, params: unknown[]): Promise<T>;
  health(): { name: string; ok: number; failed: number; lastError: string | null; cooldownUntil: number }[];
  /** Helius lane only (its own budget); throws HeliusUnavailable instead of falling back silently. */
  callLane?<T>(method: string, params: unknown[], priority: HeliusPriority): Promise<T>;
  /** Requests the lane accepts now for this priority (0 = none). */
  laneCapacity?(priority: HeliusPriority): number;
  /** Whether this priority may use the lane at all right now (mode, key health, credit guard). */
  laneAllows?(priority: HeliusPriority): boolean;
}

/** The free client plus the optional Helius lane for high-value work. */
export function withHeliusLane(free: RpcClient, helius: HeliusPool | null): RpcClient {
  if (!helius || !helius.configured || helius.mode !== 'on') return free;
  return {
    call: (method, params) => free.call(method, params),
    health: () => free.health(),
    callLane: (method, params, priority) => helius.call(method, params, priority),
    laneCapacity: (priority) => helius.capacity(priority),
    laneAllows: (priority) => helius.capacity(priority) > 0 || helius.allows(priority),
  };
}

class RpcError extends Error {}

export function createRpcClient(http: HttpClient, endpoints: RpcEndpoint[], log: Logger, now: () => number = Date.now): RpcClient {
  const state = endpoints.map((e) => ({ e, ok: 0, failed: 0, lastError: null as string | null, cooldownUntil: 0 }));
  return {
    async call<T>(method: string, params: unknown[]): Promise<T> {
      let lastErr: unknown = null;
      // Endpoints cooling down (rate limited / failing) are not called: their limits are respected.
      const ready = state.filter((s) => s.cooldownUntil <= now());
      if (ready.length === 0) throw new RpcError(`${method}: all endpoints cooling down`);
      for (const s of ready) {
        try {
          const json = await http.getJson<{ result?: T; error?: { code?: number; message?: string } }>(s.e.http, {
            provider: `rpc:${s.e.name}`,
            jsonBody: { jsonrpc: '2.0', id: 1, method, params },
            timeoutMs: 15_000,
            retries: 1,
            maxRetryWaitMs: 3_000,
          });
          if (!json) throw new RpcError(`${method}: empty response`);
          if (json.error) throw new RpcError(`${method}: ${json.error.message ?? json.error.code}`);
          s.ok++;
          return json.result as T;
        } catch (err) {
          s.failed++;
          s.lastError = errorMessage(err).slice(0, 160);
          // Honour a server-stated wait ("retry after Ns"), else back off 30 s.
          const wait = /retry after (\d+)\s*s/i.exec(s.lastError);
          s.cooldownUntil = now() + Math.min(120, wait ? Number(wait[1]) : 30) * 1000;
          lastErr = err;
          log.warn('rpc.failed', { endpoint: s.e.name, method, error: s.lastError });
        }
      }
      throw lastErr instanceof Error ? lastErr : new RpcError(`${method}: all endpoints failed`);
    },
    health: () => state.map((s) => ({ name: s.e.name, ok: s.ok, failed: s.failed, lastError: s.lastError, cooldownUntil: s.cooldownUntil })),
  };
}

/** getTransaction options for current transaction formats (v0 and v1). */
export const TX_OPTIONS = { encoding: 'json', maxSupportedTransactionVersion: 1, commitment: 'confirmed' } as const;
