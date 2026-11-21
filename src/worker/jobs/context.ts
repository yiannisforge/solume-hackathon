import type { AppConfig } from '../config';
import type { HttpClient } from '../lib/http';
import type { Logger } from '../lib/log';
import type { RwaSourceAdapter } from '../providers/rwa/types';
import type { DexEnrichmentProvider } from '../providers/dex/types';
import type { TokenMarketProvider } from '../providers/market/jupiter-tokens';
import type { PoolSource } from '../providers/pools/types';
import type { LiveReader } from '../services/live-persist';

/** Everything a job needs. Built once per invocation; tests inject fakes. */
export interface JobContext {
  db: D1Database;
  config: AppConfig;
  http: HttpClient;
  log: Logger;
  now: () => number;
  rwaSources: RwaSourceAdapter[];
  enrichers: DexEnrichmentProvider[];
  /** Token-level headline market data (Jupiter), with its own rate budget. */
  tokenMarket: (maxCalls: number) => TokenMarketProvider;
  /** Free DEX-native pool sources (Meteora DLMM / DAMM v2, Raydium, Orca). */
  poolSources: PoolSource[];
  /** The LiveMarket object (cached values only); absent in tests and maintenance runs without one. */
  live?: LiveReader;
}

export interface JobResult {
  job: string;
  ok: boolean;
  durationMs: number;
  stats: Record<string, unknown>;
  error?: string;
}
