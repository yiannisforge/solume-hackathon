/**
 * DEX-specific enrichment boundary. Providers add liquidity-model details
 * (pool type, bin step, fees) for the DEXes they understand. Results are stored
 * generically on the pool row, so adding a DEX needs no schema change.
 */
import type { HttpClient } from '../../lib/http';
import type { Logger } from '../../lib/log';

export interface EnrichablePool {
  network: string;
  address: string;
  dexId: string;
  baseMint: string;
  quoteMint: string;
}

export interface PoolEnrichment {
  source: string;
  /** not_applicable = the provider confirmed this pool is not one of its pool types. */
  status: 'ok' | 'not_applicable';
  poolType: string | null;
  /** Only for bin-based liquidity models (e.g. Meteora DLMM). Never inferred. */
  binStep: number | null;
  /**
   * Fee configuration as the DEX reports it. Well-known keys:
   *   feeRatePct    configured (base) trade fee in percent
   *   feeModel      'fixed' | 'dynamic'
   *   variableFee   'dynamic' | 'adaptive' (absent for a fixed rate)
   *   tickSpacing   concentrated-liquidity tick spacing
   */
  feeInfo: Record<string, number | string | boolean | null> | null;
  metadata: Record<string, unknown>;
}

export interface DexEnrichmentContext {
  http: HttpClient;
  log: Logger;
}

export interface DexEnrichmentProvider {
  readonly id: string;
  readonly label: string;
  /** How long a successful enrichment stays fresh. */
  readonly refreshIntervalMs: number;
  /** Max concurrent requests the provider tolerates. */
  readonly concurrency: number;
  /** DEX ids this provider may handle, used to pre-filter pools in SQL; supports() decides. */
  readonly candidateDexIds: readonly string[];
  supports(pool: EnrichablePool): boolean;
  enrich(pool: EnrichablePool, ctx: DexEnrichmentContext): Promise<PoolEnrichment>;
}
