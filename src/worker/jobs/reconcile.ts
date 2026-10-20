/**
 * Pool discovery (every 15 minutes) on the free DEX-native sources — Meteora
 * DLMM and DAMM v2, Raydium, Orca — for the assets Jupiter shows trading.
 * Active assets are rescanned every 30 minutes, quieter ones every 6 hours.
 * (Assets on screen are also scanned by the live service: an expanded asset's
 * Meteora pools are discovered immediately.)
 */
import { discoverFreePools } from '../services/free-pools';
import type { JobContext } from './context';

/** Assets scanned per run (each costs one call per Meteora flavor, two each for Raydium and Orca). */
const FREE_DISCOVERY_ASSETS_PER_RUN = 80;

export async function runReconcile(ctx: JobContext, opts: { maxDurationMs?: number } = {}): Promise<Record<string, unknown>> {
  const start = ctx.now();
  const free = await discoverFreePools(ctx, { maxAssets: FREE_DISCOVERY_ASSETS_PER_RUN, deadline: start + (opts.maxDurationMs ?? 8 * 60_000) });
  const errors = Object.values(free.errors).reduce((a, b) => a + b, 0);
  const failed = free.assets > 0 && errors >= free.assets * ctx.poolSources.length;
  return { free: { assets: free.assets, poolsFound: free.poolsFound, newPools: free.newPools, errors: free.errors }, stopped: failed ? 'error' : null, assetsTouched: free.touched.size };
}
