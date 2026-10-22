/**
 * Market-data provider boundary. Adapters translate vendor responses into these
 * normalized shapes; nothing vendor-specific crosses this boundary.
 */
import type { Timeframe } from '../../../shared/domain';
import type { FeeValue } from '../../../shared/pools';
import type { PoolEnrichment } from '../dex/types';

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
  /**
   * Trading fees the DEX reports per window (estimated = derived by the source
   * from the DEX's own reported figures, never volume × a dynamic rate).
   */
  fees?: Partial<Record<Timeframe, FeeValue>> | null;
  /**
   * Exact interval (unix seconds, [start, end)) behind a window that was built from the
   * DEX's historical buckets rather than reported as a rolling figure (Meteora 5m / 6h).
   */
  windows?: Partial<Record<Timeframe, WindowBounds>> | null;
}

export interface WindowBounds {
  start: number;
  /** For a rolling window: the fetch time (the in-progress bucket counts through it); otherwise the last bucket boundary. */
  end: number;
  /** Complete buckets in the interval (72 for 6 h of 5-minute buckets). */
  buckets: number;
  /** The in-progress bucket is included (rolling, current to the fetch); false = complete buckets only (ended at `end`). */
  partial: boolean;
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
  /** Pool type / fee configuration, when the DEX-native source reports it. */
  enrichment?: PoolEnrichment | null;
}
