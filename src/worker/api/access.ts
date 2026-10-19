/**
 * Access-control boundary.
 *
 * V1 is public and read-only, so every request gets the anonymous "public"
 * entitlement. When Solume adds accounts / subscriptions, authentication and
 * entitlement resolution belong HERE (e.g. verify a session or wallet-signed
 * token, look up the plan) — route handlers then read `c.get('access')` to gate
 * features such as the 5m timeframe or result limits. Collection jobs, the
 * database and provider adapters never depend on this module.
 */
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types';

export type AccessTier = 'public';

export interface AccessContext {
  tier: AccessTier;
  /** Authenticated subject (user id / wallet). Null for anonymous access. */
  subject: string | null;
}

export const accessControl: MiddlewareHandler<AppEnv> = async (c, next) => {
  c.set('access', { tier: 'public', subject: null });
  await next();
};

/** Constant-time comparison for the maintenance bearer token. */
export function tokensEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}
