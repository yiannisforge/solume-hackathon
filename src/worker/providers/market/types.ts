/**
 * Market-data provider boundary. Adapters translate vendor responses into these
 * normalized shapes; nothing vendor-specific crosses this boundary.
 */
import type { Timeframe } from '../../../shared/domain';

export interface TokenRef {
  mint: string;
  symbol: string | null;
  name: string | null;
}

export interface TxCounts {
  buys: number;
  sells: number;
}

export interface PoolMarketData {
  capturedAt: number;
  basePriceUsd: number | null;
  quotePriceUsd: number | null;
  /** Native rolling-window USD volume reported by the provider. */
  volume: Record<Timeframe, number | null>;
  /** Base-token price change % over each window, as reported by the provider. */
  priceChange: Record<Timeframe, number | null>;
  liquidityUsd: number | null;
  fdvUsd: number | null;
  transactions: Partial<Record<Timeframe, TxCounts>> | null;
}

export interface NormalizedPool {
  network: 'solana';
  address: string;
  /** Free-form DEX identifier from the provider (no fixed enum). */
  dexId: string;
  dexName: string | null;
  name: string | null;
  base: TokenRef;
  quote: TokenRef;
  poolCreatedAt: number | null;
  market: PoolMarketData | null;
  source: string;
}

export interface TokenPresence {
  mint: string;
  symbol: string | null;
  name: string | null;
  hasPools: boolean;
  topPools: NormalizedPool[];
}

export interface PoolPage {
  pools: NormalizedPool[];
  hasMore: boolean;
}

export interface MarketDataProvider {
  readonly id: string;
  readonly label: string;
  /** Max addresses accepted by batch methods. */
  readonly maxBatchSize: number;
  /** Most recently created pools on the network (one page per call). */
  getNewPools(page: number): Promise<NormalizedPool[]>;
  /** All pools trading a mint, one page per call. */
  getPoolsForToken(mint: string, page: number): Promise<PoolPage>;
  /** Current market data for up to `maxBatchSize` pools. Unknown pools are omitted. */
  getPoolMarketData(addresses: string[]): Promise<NormalizedPool[]>;
  /** Cheap batch check of which mints have any pool (with their top pool). */
  getTokenPresence(mints: string[]): Promise<TokenPresence[]>;
}
