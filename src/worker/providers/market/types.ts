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
  /** Meteora: trading consistency from the history buckets the windows came from (not a scoring input). */
  activity?: { end: number; counts: Record<number, { known: number; active: number }> } | null;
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

/**
 * Normalised token-level market data (token price, token-wide volume, token price change) from the active token-market
 * provider. Under GMGN or Jupiter every figure in one snapshot comes from that one provider (`source`); a timeframe
 * the provider cannot report is null (unavailable), never estimated or taken from another window. Under the CoinGecko
 * provider `source` is the source of the PRICE, and a CoinGecko-priced snapshot names the source of each volume
 * window (`volumeOrigin`, `coverage`): no figure is ever a blend of two sources.
 */
export interface TokenMarketStats {
  mint: string;
  /** When Solume fetched it. */
  capturedAt: number;
  /** The source's own time for the price, when it reports one: Jupiter's update time; under CoinGecko, the time of the trade the price comes from. */
  providerUpdatedAt: number | null;
  priceUsd: number | null;
  liquidityUsd: number | null;
  /** Token-wide USD volume per timeframe. */
  volume: Record<Timeframe, number | null>;
  /** Token price change (percent) per timeframe. */
  priceChange: Record<Timeframe, number | null>;
  /** Provider id (market:gmgn / market:jupiter). */
  source?: string;
  /**
   * Exact interval behind a figure built from the provider's complete candles (GMGN 15M / 30M = the last 3 / 6
   * complete 5-minute candles), unix seconds [start, end). Rolling windows (5M / 1H / 6H / 24H) have none.
   */
  windows?: Partial<Record<Timeframe, WindowBounds>> | null;
  /**
   * The two sample times (unix ms) behind a price change Solume computed from its own samples of the provider's price
   * (Jupiter 15M / 30M: start = the reference sample, end = this snapshot's fetch). Absent for the provider's own windows.
   */
  changeWindows?: Partial<Record<Timeframe, { start: number; end: number }>> | null;
  /** Token icon the provider lists (https only); a logo fallback for assets whose catalogue has none. */
  iconUrl?: string | null;
  /** Windows withheld (volume null) because the provider's nested figures contradict each other (Jupiter). */
  volumeInconsistent?: Timeframe[];
  /** Windows withheld because the provider last updated the token longer ago than the window (Jupiter). */
  volumeStale?: Timeframe[];
  /** Price changes withheld for the same reason: the provider's figure describes an interval that has already ended (Jupiter). */
  changeStale?: Timeframe[];
  /**
   * The timeframes whose price change the schedule computes from Solume's own samples for THIS snapshot (set by a
   * provider that serves tokens from more than one source; absent = the provider-wide rule).
   */
  sampledChanges?: Timeframe[];
  /**
   * Under the CoinGecko provider, a snapshot served by Jupiter instead (`source` = market:jupiter): why CoinGecko's
   * price could not stand for this token. Absent on a CoinGecko-priced snapshot, and under the other providers.
   */
  fallback?: TokenFallbackReason;
  /**
   * CoinGecko-priced snapshots: where the volume windows come from.
   *   token       the token-wide windows (5M / 1H / 6H / 24H) are Jupiter's: when Solume fetched them, Jupiter's own
   *               update time, and whether they are Jupiter's previous answer shown again because it did not answer
   *               this batch (`carried`). null = Jupiter gave no figure for the token (those windows are null).
   *   poolsIssue  why the covered-pool windows (15M / 30M) are withheld; null = they stand (see `coverage`).
   */
  volumeOrigin?: { token: { source: string; fetchedAt: number; updatedAt: number | null; carried: boolean } | null; poolsIssue: PoolVolumeIssue | null };
  /**
   * CoinGecko-priced snapshots: the token's CoinGecko-covered pools Solume tracks, whose sum is the 15M / 30M volume —
   * not token-wide volume. `share` = their 24h volume ÷ CoinGecko's own token-level 24h volume (null when it reports
   * none); `asOf` = the fetch time of the oldest pool figure in the sums.
   */
  coverage?: { pools: number; share: number | null; tokenVolume24h: number | null; asOf: number };
}

/** Why a token's PRICE (and with it the whole snapshot) is served by Jupiter under the CoinGecko provider. */
export type TokenFallbackReason = 'coingecko_unavailable' | 'budget' | 'no_price' | 'multiplier_unknown' | 'stale_price' | 'thin_liquidity' | 'price_disagrees' | 'price_unconfirmed';

/** Why a CoinGecko-priced token's covered-pool volume (15M / 30M) is withheld. */
export type PoolVolumeIssue = 'no_pools' | 'pools_pending' | 'pools_stale' | 'low_coverage';

/** A token-market provider adapter: maps one vendor into TokenMarketStats; nothing vendor-specific leaves it. */
export interface TokenMarketProvider {
  readonly id: string;
  readonly label: string;
  /** Mints per getTokenStats call (Jupiter 100; GMGN 1). */
  readonly batchSize: number;
  getTokenStats(mints: string[]): Promise<TokenMarketStats[]>;
  /** Tokens beyond the listed assets whose pools the Market Activity collector should keep current (CoinGecko provider). */
  tradedTokens?(): string[];
  /**
   * Which due tokens should travel in the same call: lower goes first when a batch is formed (default 0). The CoinGecko
   * provider puts the tokens it can price now first, so one on-chain price call serves them all instead of two half-used ones.
   */
  callGroup?(mint: string): number;
  /** Provider-specific counters for the owner diagnostics (never a secret). */
  diagnostics?(): unknown;
}

/**
 * Part of a batch was answered and part was not (a provider with two sources, one of them failing): `rows` are stored
 * as usual; the `failed` mints keep their last snapshot and are retried, exactly as after a failed call.
 */
export class PartialTokenStatsError extends Error {
  constructor(
    readonly rows: TokenMarketStats[],
    readonly failed: string[],
    override readonly cause: unknown,
  ) {
    super(`token stats answered in part (${failed.length} tokens unanswered)`);
    this.name = 'PartialTokenStatsError';
  }
}

/** 15M / 30M (and their bounds) from a provider's complete 5-minute candles, as of one bucket boundary. */
export interface CandleWindows {
  /** The boundary (unix ms) the windows end at: the start of the in-progress candle when fetched. */
  boundary: number;
  volume: Partial<Record<Timeframe, number>>;
  priceChange: Partial<Record<Timeframe, number | null>>;
  windows: Partial<Record<Timeframe, WindowBounds>>;
}

/** A provider that can also build windows from its own 5-minute candles (GMGN). */
export interface CandleWindowProvider {
  /** Windows over complete 5-minute candles ending at `boundary` (null = the provider has no candles for the token). */
  candleWindows(mint: string, boundary: number): Promise<CandleWindows | null>;
}
