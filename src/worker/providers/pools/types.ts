/**
 * Free, DEX-native pool sources that work from Cloudflare Workers (unlike the
 * keyless aggregator APIs, which throttle Cloudflare's shared egress IPs).
 * They discover a verified asset's eligible USDC/SOL pools on their own DEX and
 * refresh those pools' market state. Windows a source cannot provide are null.
 */
import type { HttpClient } from '../../lib/http';
import type { Logger } from '../../lib/log';
import type { NormalizedPool } from '../market/types';

export interface PoolSourceContext {
  http: HttpClient;
  log: Logger;
  now: () => number;
}

export interface KnownPool {
  address: string;
  dexId: string;
  baseMint: string;
  quoteMint: string;
  poolCreatedAt: number | null;
}

export interface PoolSource {
  readonly id: string;
  readonly label: string;
  /** DEX family served ("meteora", "raydium", "orca"): LIVE_DEX_SCOPE=meteora keeps only Meteora sources scheduled. */
  readonly family: string;
  /** Pools refreshed per market tick (batch endpoints make this cheap; per-pool endpoints keep it low). */
  readonly refreshPerTick: number;
  /** Pools of this DEX pairing `assetMint` with canonical USDC or WSOL. */
  discoverEligiblePools(assetMint: string, ctx: PoolSourceContext): Promise<NormalizedPool[]>;
  /**
   * Batched discovery (Meteora's filtered listing): the pools pairing any of `mints` (at most `discoveryBatchSize`)
   * with canonical USDC or WSOL, in a few calls. Sources with it are swept over the whole verified universe
   * (free-pools.ts); the others are scanned one asset at a time.
   */
  discoverForMints?(mints: string[], ctx: PoolSourceContext, onCall?: () => void | Promise<void>): Promise<NormalizedPool[]>;
  readonly discoveryBatchSize?: number;
  /** Whether this source refreshes market data for a stored pool. */
  refreshes(pool: Pick<KnownPool, 'dexId'>): boolean;
  /** Fresh market data for known pools of this source (omits pools it no longer knows). */
  refreshPools(pools: KnownPool[], ctx: PoolSourceContext): Promise<NormalizedPool[]>;
}
