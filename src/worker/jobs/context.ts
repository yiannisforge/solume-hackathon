import type { AppConfig } from '../config';
import type { HttpClient } from '../lib/http';
import type { Logger } from '../lib/log';
import type { MarketDataProvider } from '../providers/market/types';
import type { RwaSourceAdapter } from '../providers/rwa/types';
import type { DexEnrichmentProvider } from '../providers/dex/types';
import type { TokenMarketProvider } from '../providers/market/jupiter-tokens';
import type { PoolSource } from '../providers/pools/types';

/** Everything a job needs. Built once per invocation; tests inject fakes. */
export interface JobContext {
  db: D1Database;
  config: AppConfig;
  http: HttpClient;
  log: Logger;
  now: () => number;
  rwaSources: RwaSourceAdapter[];
  enrichers: DexEnrichmentProvider[];
  /** Factory so each job can get a provider bound to its own rate budget. */
  market: (budget: MarketBudget) => MarketDataProvider;
  /** Token-level headline market data (Jupiter), with its own rate budget. */
  tokenMarket: (maxCalls: number) => TokenMarketProvider;
  /** Free DEX-native pool sources (Meteora, Raydium). */
  poolSources: PoolSource[];
}

export interface MarketBudget {
  /** Budget lane this job draws from (see AppConfig.market.lanes). */
  lane: 'tick' | 'reconcile';
  /** Max calls for the whole run. */
  maxCalls?: number;
  /** Allow waiting for the next minute window until this time. */
  waitUntil?: number;
}

export interface JobResult {
  job: string;
  ok: boolean;
  durationMs: number;
  stats: Record<string, unknown>;
  error?: string;
}
