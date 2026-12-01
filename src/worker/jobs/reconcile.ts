/**
 * Pool discovery (every 15 minutes) on the free DEX-native sources. Meteora
 * DLMM, DLMM Pro and DAMM v2: a quarter of every verified / corroborated asset per run in
 * batched listings (the whole universe each hour, Jupiter activity not needed),
 * plus the assets active in the last hour. Raydium / Orca (per asset): the assets
 * Jupiter shows trading, active ones every 30 minutes, quieter ones every 6 hours.
 * (The live service also stores new pools of universe assets as soon as its
 * listing shows them.)
 */
import { discoverFreePools } from '../services/free-pools';
import type { JobContext } from './context';

/** Assets scanned one at a time per run (Raydium / Orca: two calls each); the Meteora sweep sizes itself (DISCOVERY_SWEEP). */
const FREE_DISCOVERY_ASSETS_PER_RUN = 80;

export async function runReconcile(ctx: JobContext, opts: { maxDurationMs?: number } = {}): Promise<Record<string, unknown>> {
  const start = ctx.now();
  const free = await discoverFreePools(ctx, { maxAssets: FREE_DISCOVERY_ASSETS_PER_RUN, deadline: start + (opts.maxDurationMs ?? 8 * 60_000) });
  const errors = Object.values(free.errors).reduce((a, b) => a + b, 0);
  // Every discovery request failed: the run is degraded.
  const failed = errors > 0 && free.ok === 0;
  return {
    free: { assets: free.assets, poolsFound: free.poolsFound, newPools: free.newPools, errors: free.errors, ...(free.sweep ? { sweep: free.sweep } : {}) },
    stopped: failed ? 'error' : null,
    assetsTouched: free.touched.size,
  };
}
