/**
 * CoinGecko as the primary token-market provider, with Jupiter as a clearly identified second source. Data by CoinGecko API.
 *
 * Selected with TOKEN_MARKET_PROVIDER=coingecko (needs COINGECKO_API_KEY; without the key Solume runs on Jupiter).
 * Switching back is the same variable set to jupiter: Jupiter's adapter is used unchanged and nothing here runs.
 *
 * Each METRIC of a token has one named source; a snapshot's `source` is the source of its PRICE.
 *
 *   CoinGecko-priced token (market:coingecko)
 *     price         CoinGecko's on-chain token price ÷ the mint's Token-2022 UI multiplier read from the chain (CoinGecko
 *                   quotes the price per raw token unit; a mint whose multiplier is unknown is never priced from it)
 *     price change  24H: CoinGecko's token-level figure. Shorter windows: computed by the schedule from Solume's own
 *                   samples of the price it served (as 15M / 30M always were)
 *     volume        5M / 1H / 6H / 24H: JUPITER's token-wide windows, read in the same batch — CoinGecko's pool figures
 *                   cannot be kept as fresh within the call budget, and their sum is not token-wide (measured: a median
 *                   0.94× of Jupiter's 24h figure, 0.26× at worst), so the existing figure and freshness are kept.
 *                   15M / 30M (windows Jupiter does not have): the SUM over the token's CoinGecko-covered pools the
 *                   collector tracks — labelled as such, with how many pools, their share of CoinGecko's own
 *                   token-level 24h volume and the age of the oldest pool figure; withheld (with the reason) while the
 *                   pools are not collected, stale or cover too little.
 *
 *   Jupiter-served token (market:jupiter, with the reason) — when CoinGecko's price cannot stand: no price, multiplier
 *     unknown, thin liquidity, its on-chain price disagrees with CoinGecko's aggregated price or with Jupiter's,
 *     CoinGecko unreachable, or the call budget is spent. Everything then is Jupiter's, exactly as under
 *     TOKEN_MARKET_PROVIDER=jupiter (no 15M / 30M volume).
 *
 * Jupiter is asked once per batch, exactly as often as when it is the provider. When it does not answer, CoinGecko-priced
 * tokens keep their price current and show Jupiter's last volume for a short while (its own staleness rule applied
 * again), then none; tokens that need Jupiter keep their last snapshot and are retried.
 */
import { TIMEFRAMES, TIMEFRAME_MS, TOKEN_MARKET_TIMEFRAMES, type Timeframe } from '../../../shared/domain';
import type { ActivityPool } from '../../../shared/market-activity';
import { RateLimitedError } from '../../lib/http';
import { errorMessage, type Logger } from '../../lib/log';
import { isSolanaAddress } from '../../lib/util';
import type { ActivitySnapshot } from '../../live/market-activity';
import type { UiMultiplierStore } from '../chain/ui-multiplier';
import { CallBudgetError } from '../coingecko/budget';
import { TOKENS_PER_CALL, type CoinGeckoClient, type CoinPrice, type OnchainTokenPrice } from '../coingecko/client';
import { JUPITER_MARKET_ID, staleWindows } from './jupiter-tokens';
import { PartialTokenStatsError, type PoolVolumeIssue, type TokenFallbackReason, type TokenMarketProvider, type TokenMarketStats } from './types';

export const COINGECKO_MARKET_ID = 'market:coingecko';
/** A dormant token takes a spare slot of a price call from this share of its recheck interval on. */
const DORMANT_FILL_FROM = 2 / 3;

export const PRIMARY_RULES = {
  /** Both sides of the token's pools, USD: below this the on-chain price is one small pool's last trade. */
  minReserveUsd: 5_000,
  /** CoinGecko's on-chain price against a second reference (its own aggregated price, Jupiter's price), when that one is recent. */
  maxDisagreement: 0.01,
  coinMaxAgeMs: 15 * 60_000,
  /** The aggregated price is re-read this often per token (a cross-check, not a served value). */
  coinRefreshMs: 5 * 60_000,
  /** Tracked pools must hold this share of CoinGecko's token-level 24h volume for their sum to stand as the 15M / 30M volume. */
  minCoverage: 0.9,
  /** An on-chain price read this recently is used as it is (one call then serves several batches). */
  priceMaxAgeMs: 20_000,
  /** A token CoinGecko had no price for is asked again this often. */
  unknownRecheckMs: 6 * 3_600_000,
  /** The oldest pool figure a covered-pool volume may rest on. */
  poolsMaxAgeMs: 45 * 60_000,
  /** A timeframe's volume is withheld when more than this share of it comes from pool figures older than the timeframe. */
  staleShare: 0.01,
  /** After a quality fallback (thin liquidity, disagreement) a token stays on Jupiter this long: no flapping. */
  dwellMs: 10 * 60_000,
  /**
   * CoinGecko's on-chain price is the price of the last trade in the pool its routing picks. A trade older than this
   * is not a current price (measured: SOL priced from a 13-hour-old trade, 3.7 % off, inside every other check).
   */
  tradeMaxAgeMs: 60 * 60_000,
  /**
   * A token whose last CoinGecko trade is older than `tradeMaxAgeMs` cannot be priced by CoinGecko until it trades
   * again, whatever is asked. It is asked again at once when Jupiter's last answer shows it trading (5-minute volume),
   * otherwise only this often, or earlier in a slot of a call that goes out anyway. (Measured 10 Dec 2026: 349 such
   * tokens against 79 CoinGecko-priced ones; asking them every batch was most of the price lane's calls.)
   */
  dormantRecheckMs: 15 * 60_000,
  /** After an early read (Jupiter showed the token trading) that still found the old trade: the first wait, doubling up to the recheck. */
  signalRetryMs: 2 * 60_000,
  /** Jupiter's last volume answer is shown this long when Jupiter does not answer a batch (each window also by its own length). */
  volumeCarryMs: 10 * 60_000,
} as const;

/** The timeframes whose price change is computed from Solume's samples for each source. */
export const COINGECKO_SAMPLED_CHANGES: readonly Timeframe[] = ['5m', '15m', '30m', '1h', '6h'];
export const JUPITER_SAMPLED_CHANGES: readonly Timeframe[] = ['15m', '30m'];

/** Volume windows of a CoinGecko-priced token: Jupiter's token-wide ones, and those only CoinGecko's pools can fill. */
export const TOKEN_WIDE_VOLUME: readonly Timeframe[] = TOKEN_MARKET_TIMEFRAMES;
export const POOL_VOLUME: readonly Timeframe[] = TIMEFRAMES.filter((tf) => !(TOKEN_MARKET_TIMEFRAMES as readonly Timeframe[]).includes(tf));

const QUALITY_REASONS: ReadonlySet<TokenFallbackReason> = new Set(['thin_liquidity', 'price_disagrees', 'stale_price']);

export interface PoolVolumes {
  volume: Record<Timeframe, number | null>;
  /** Timeframes withheld because too much of the sum rests on pool figures older than the timeframe itself. */
  stale: Timeframe[];
  /** Reserve of the pools that traded in the last 24 hours. */
  liquidityUsd: number;
  tracked24h: number;
  oldestAt: number;
  pools: number;
}

/**
 * The token's volume per timeframe as the sum over its tracked pools, each pool once. A pool figure older than the
 * window it describes no longer describes it: when such figures make up more than `staleShare` of a window's sum, the
 * window is withheld (null) rather than shown as current.
 */
export function poolVolumes(pools: readonly ActivityPool[], mint: string, now: number): PoolVolumes | null {
  const mine = pools.filter((p) => p.baseMint === mint || p.quoteMint === mint);
  if (mine.length === 0) return null;
  const volume = {} as Record<Timeframe, number | null>;
  const stale: Timeframe[] = [];
  for (const tf of TIMEFRAMES) {
    let sum = 0;
    let old = 0;
    let any = false;
    for (const p of mine) {
      const v = p.volume[tf];
      if (v === null || !Number.isFinite(v) || v < 0) continue;
      any = true;
      sum += v;
      if (now - p.at > TIMEFRAME_MS[tf]) old += v;
    }
    if (any && old > Math.max(1, sum * PRIMARY_RULES.staleShare)) {
      volume[tf] = null;
      stale.push(tf);
    } else volume[tf] = any ? sum : null;
  }
  let liquidityUsd = 0;
  let tracked24h = 0;
  for (const p of mine) {
    const v24 = p.volume['24h'] ?? 0;
    tracked24h += v24;
    if (v24 > 0) liquidityUsd += p.reserveUsd ?? 0;
  }
  return { volume, stale, liquidityUsd, tracked24h, oldestAt: Math.min(...mine.map((p) => p.at)), pools: mine.length };
}

export interface CoinGeckoMarketDeps {
  client: CoinGeckoClient;
  /** The existing Jupiter adapter, unchanged: token-wide volume for every token, and everything for those CoinGecko cannot price. */
  jupiter: TokenMarketProvider;
  /** The Market Activity collector's view of a token's pools, and its intake for the token-level volume read here. */
  activity: { snapshot(mint: string): ActivitySnapshot; noteTokenVolume(mint: string, usd: number | null, at: number): void; noteTrading?(mint: string, at: number): void };
  multipliers: Pick<UiMultiplierStore, 'get' | 'due' | 'refresh'>;
  log: Logger;
  now: () => number;
  /** Work that must not hold a batch (multiplier reads): the owner keeps it alive. */
  background?: (work: Promise<unknown>) => void;
}

export interface CoinGeckoMarketProvider extends TokenMarketProvider {
  /** Tokens CoinGecko reports 24h volume for: the collector keeps their pools current (the listed assets come first). */
  tradedTokens(): string[];
  diagnostics(): {
    known: number;
    priced: number;
    /** Tokens by the source of their PRICE at the last batch. */
    bySource: { coingecko: number; jupiter: number };
    fallbackReasons: Partial<Record<TokenFallbackReason, number>>;
    /** CoinGecko-priced tokens by what their volume rested on at the last batch. */
    volume: { tokenWide: number; carried: number; unavailable: number; poolWindows: number; poolIssues: Partial<Record<PoolVolumeIssue, number>> };
    priceCalls: number;
    crossCheckCalls: number;
    jupiterCalls: number;
    coingeckoFailures: number;
    jupiterFailures: number;
    lastCoinGeckoFailure: { at: number; error: string } | null;
  };
}

interface ServedState {
  source: 'coingecko' | 'jupiter';
  reason: TokenFallbackReason | null;
  dwell: { until: number; reason: TokenFallbackReason } | null;
  volume: 'token' | 'carried' | 'none' | null;
  poolsIssue: PoolVolumeIssue | null | undefined;
}

export function createCoinGeckoMarketProvider(deps: CoinGeckoMarketDeps): CoinGeckoMarketProvider {
  /** What CoinGecko last said about a token's on-chain price (null = it has none), and when it was asked. */
  const onchain = new Map<string, { price: OnchainTokenPrice | null; at: number }>();
  const coin = new Map<string, { price: CoinPrice | null; at: number }>();
  /** Jupiter's last answer per token: its volume is shown a little longer when Jupiter misses a batch. */
  const lastJupiter = new Map<string, TokenMarketStats>();
  /** The source each token's price was last served from, its reason when Jupiter, and a quality fallback's dwell. */
  const served = new Map<string, ServedState>();
  const counters = { priceCalls: 0, crossCheckCalls: 0, jupiterCalls: 0, coingeckoFailures: 0, jupiterFailures: 0, lastCoinGeckoFailure: null as { at: number; error: string } | null };

  const hasPrice = (mint: string): boolean => (onchain.get(mint)?.price?.priceUsd ?? null) !== null;

  /** Is CoinGecko worth asking about this token now: never asked, priced, or its "no price" answer is old. */
  const askable = (mint: string, now: number): boolean => {
    const o = onchain.get(mint);
    return !o || o.price?.priceUsd != null || now - o.at >= PRIMARY_RULES.unknownRecheckMs;
  };

  /** CoinGecko has a price for the token, from a trade too old to stand (or of unstated age): `stale_price` until it trades. */
  const dormant = (o: { price: OnchainTokenPrice | null; at: number } | undefined, now: number): boolean =>
    o !== undefined && o.price?.priceUsd != null && (o.price.lastTradeAt === null || now - o.price.lastTradeAt > PRIMARY_RULES.tradeMaxAgeMs);

  /** A dormant token whose answer cannot have become usable: read recently enough, and Jupiter has not shown it trading since. */
  const dormantHeld = (mint: string, now: number): boolean => {
    const o = onchain.get(mint);
    if (!dormant(o, now) || now - o!.at >= PRIMARY_RULES.dormantRecheckMs) return false;
    const j = lastJupiter.get(mint);
    if (!(j && j.capturedAt > o!.at && (j.volume['5m'] ?? 0) > 0)) return true;
    // Jupiter shows it trading: that earns an early read, and further ones at growing intervals (signalGap) while
    // CoinGecko's answer is still the old trade.
    const tried = signalRead.get(mint);
    return tried !== undefined && now - tried.at < signalGap(tried.tries);
  };
  /** A dormant token's early reads on Jupiter's word (see dormantHeld): the last one, and how many in a row found the old trade. */
  const signalRead = new Map<string, { at: number; tries: number }>();
  /**
   * The wait after an early read that still found the old trade: 2, 4, 8 minutes, then the ordinary recheck.
   * CoinGecko indexes a trade a little after Jupiter reports it, so the first early read may come too soon: the next
   * ones follow quickly. A token Jupiter shows trading while CoinGecko's pool of reference stays idle settles at the
   * ordinary recheck: never a read every batch.
   */
  const signalGap = (tries: number): number => Math.min(PRIMARY_RULES.dormantRecheckMs, PRIMARY_RULES.signalRetryMs * 2 ** Math.max(0, tries - 1));

  /**
   * Spare slots of a price call, in order: dormant tokens whose recheck is near (so one call carries a hundred rechecks,
   * where each coming due alone would cost a call of its own), then the tokens CoinGecko prices now, then the rest.
   */
  const fillClass = (o: { price: OnchainTokenPrice | null; at: number }, now: number): number =>
    !dormant(o, now) ? 1 : now - o.at >= PRIMARY_RULES.dormantRecheckMs * DORMANT_FILL_FROM ? 0 : 2;

  /**
   * Read on-chain prices for the batch's tokens that need one. Spare slots take the other tokens CoinGecko can price
   * now (stalest first: the next batches then find theirs read), then the dormant ones.
   */
  async function readPrices(mints: readonly string[]): Promise<TokenFallbackReason | null> {
    const now = deps.now();
    const need = mints.filter((m) => askable(m, now) && now - (onchain.get(m)?.at ?? 0) > PRIMARY_RULES.priceMaxAgeMs && !dormantHeld(m, now));
    if (need.length === 0) return null;
    for (const m of need) {
      const o = onchain.get(m);
      if (!dormant(o, now)) continue;
      // Every read of a dormant token counts in a run of early reads (the ordinary recheck too: the next early read
      // waits from it). A run that ended long ago starts over; an ordinary recheck alone starts none.
      const tried = signalRead.get(m);
      const running = tried !== undefined && now - tried.at < 2 * PRIMARY_RULES.dormantRecheckMs;
      if (running) signalRead.set(m, { at: now, tries: tried.tries + 1 });
      else if (now - o!.at < PRIMARY_RULES.dormantRecheckMs) signalRead.set(m, { at: now, tries: 1 });
      else signalRead.delete(m);
    }
    const inBatch = new Set(need);
    const fill = [...onchain.entries()]
      .filter(([m, o]) => !inBatch.has(m) && o.price?.priceUsd != null && now - o.at > PRIMARY_RULES.priceMaxAgeMs)
      .sort((a, b) => fillClass(a[1], now) - fillClass(b[1], now) || a[1].at - b[1].at)
      .slice(0, Math.max(0, TOKENS_PER_CALL - need.length))
      .map(([m]) => m);
    const asked = [...need, ...fill].slice(0, TOKENS_PER_CALL);
    try {
      counters.priceCalls++;
      const prices = await deps.client.onchainPrices(asked, 'price');
      const at = deps.now();
      for (const m of asked) {
        const p = prices.get(m) ?? null;
        onchain.set(m, { price: p, at });
        if (signalRead.has(m) && !dormant(onchain.get(m), at)) signalRead.delete(m);
        deps.activity.noteTokenVolume(m, p?.volume24hUsd ?? null, at);
      }
      return null;
    } catch (err) {
      // Solume's own budget refusing is not a CoinGecko fault; either way the tokens are served by Jupiter this round.
      if (err instanceof CallBudgetError) return 'budget';
      counters.coingeckoFailures++;
      counters.lastCoinGeckoFailure = { at: deps.now(), error: errorMessage(err).slice(0, 160) };
      deps.log.warn('coingecko.prices_failed', { tokens: asked.length, error: errorMessage(err).slice(0, 160) });
      return 'coingecko_unavailable';
    }
  }

  /**
   * The aggregated price of the batch's priced tokens, when theirs is due: a cross-check only, so a failure is not
   * fatal. The call is filled with the other priced tokens whose check is due (longest first), so the batches that
   * follow find theirs done: one call serves a hundred tokens instead of one small call per batch.
   */
  async function readCrossCheck(mints: readonly string[]): Promise<void> {
    const now = deps.now();
    // The aggregated price is consulted only for a token whose on-chain price passed the age check (priceFromCoinGecko):
    // for a dormant token it is never read, so it is not fetched. A token that trades again is in its batch's `need`
    // here, after its price was read: its reference is fetched before it is first used.
    const isDue = (m: string): boolean => hasPrice(m) && !dormant(onchain.get(m), now) && now - (coin.get(m)?.at ?? 0) >= PRIMARY_RULES.coinRefreshMs;
    const need = mints.filter(isDue).slice(0, TOKENS_PER_CALL);
    if (need.length === 0) return;
    const inBatch = new Set(need);
    const fill = [...onchain.keys()]
      .filter((m) => !inBatch.has(m) && isDue(m))
      .sort((a, b) => (coin.get(a)?.at ?? 0) - (coin.get(b)?.at ?? 0))
      .slice(0, TOKENS_PER_CALL - need.length);
    const due = [...need, ...fill];
    try {
      counters.crossCheckCalls++;
      const prices = await deps.client.coinPrices(due, 'crosscheck');
      const at = deps.now();
      for (const m of due) coin.set(m, { price: prices.get(m) ?? null, at });
    } catch (err) {
      if (!(err instanceof CallBudgetError)) deps.log.warn('coingecko.crosscheck_failed', { tokens: due.length, error: errorMessage(err).slice(0, 160) });
    }
  }

  const disagrees = (a: number, b: number): boolean => Math.abs(a / b - 1) > PRIMARY_RULES.maxDisagreement;

  /** CoinGecko's price of a token, or the reason it cannot stand. `jupiter`: this batch's Jupiter answer, a second reference. */
  function priceFromCoinGecko(mint: string, now: number, failure: TokenFallbackReason | null, jupiter: TokenMarketStats | null): { priceUsd: number; token: OnchainTokenPrice } | TokenFallbackReason {
    const o = onchain.get(mint);
    // A price is current when it was read for this batch (or moments before, for another one).
    const current = o !== undefined && now - o.at <= PRIMARY_RULES.priceMaxAgeMs * 2;
    // A dormant token left out of this batch's call: its last trade is at least as old now as when it was read.
    if (!current && dormantHeld(mint, now)) return 'stale_price';
    // Not read for this batch although it was due (the call failed), or due only since this batch's Jupiter answer:
    // what is known of a dormant token is still that its last trade is too old.
    if (!current) return failure ?? (dormant(o, now) ? 'stale_price' : 'no_price');
    const raw = o.price?.priceUsd ?? null;
    if (o.price === null || raw === null) return 'no_price';
    // The price of a trade made long ago (or at a time CoinGecko does not state) is not the token's price now.
    const tradedAt = o.price.lastTradeAt;
    if (tradedAt === null || now - tradedAt > PRIMARY_RULES.tradeMaxAgeMs) return 'stale_price';
    const multiplier = deps.multipliers.get(mint, now);
    if (multiplier === null) return 'multiplier_unknown';
    const priceUsd = raw / multiplier;
    if ((o.price.reserveUsd ?? 0) < PRIMARY_RULES.minReserveUsd) return 'thin_liquidity';
    // The second references, each only when recent: CoinGecko's own aggregated price, and Jupiter's price of the same
    // moment (when Jupiter itself updated the token recently) — a multiplier that has just changed on-chain, or one
    // pool's outlier trade, shows there before the aggregated price does.
    const c = coin.get(mint)?.price ?? null;
    const coinRef = c && c.priceUsd !== null && c.priceUsd > 0 && c.updatedAt !== null && now - c.updatedAt <= PRIMARY_RULES.coinMaxAgeMs ? c.priceUsd : null;
    if (coinRef !== null && disagrees(priceUsd, coinRef)) return 'price_disagrees';
    const jupiterRef = jupiter && jupiter.priceUsd !== null && jupiter.priceUsd > 0 && jupiter.providerUpdatedAt !== null && now - jupiter.providerUpdatedAt <= PRIMARY_RULES.coinMaxAgeMs ? jupiter.priceUsd : null;
    if (jupiterRef !== null && disagrees(priceUsd, jupiterRef)) return 'price_disagrees';
    // A multiplier other than 1 makes the unit of CoinGecko's price matter, and that unit is not the same in every pool:
    // measured 5 Dec 2026, a token with multiplier 8 had its largest pool priced per displayed token and its other pools
    // per raw unit, so the token-level price ÷ multiplier was right or eight times too low depending on which pool
    // traded last. Such a price stands only when a second price has just confirmed it; with neither reference it is
    // not used (a multiplier within the tolerance of 1 cannot move the price by more than the check allows).
    if (Math.abs(multiplier - 1) > PRIMARY_RULES.maxDisagreement && coinRef === null && jupiterRef === null) return 'price_unconfirmed';
    return { priceUsd, token: o.price };
  }

  /** The covered-pool figures for the windows Jupiter does not have, or why they are withheld. */
  function poolWindows(mint: string, now: number, tokenVolume24h: number | null): { pools: PoolVolumes | null; coverage: number | null; issue: PoolVolumeIssue | null } {
    const held = deps.activity.snapshot(mint);
    if (held.status === 'no_pools') return { pools: null, coverage: null, issue: 'no_pools' };
    if (held.status !== 'ready') return { pools: null, coverage: null, issue: 'pools_pending' };
    const pools = poolVolumes(held.pools, mint, now);
    if (!pools) return { pools: null, coverage: null, issue: 'no_pools' };
    const coverage = tokenVolume24h !== null && tokenVolume24h > 0 ? pools.tracked24h / tokenVolume24h : null;
    if (now - pools.oldestAt > PRIMARY_RULES.poolsMaxAgeMs) return { pools, coverage, issue: 'pools_stale' };
    if (coverage !== null && coverage < PRIMARY_RULES.minCoverage) return { pools, coverage, issue: 'low_coverage' };
    return { pools, coverage, issue: null };
  }

  /** Jupiter's token-wide volume for a CoinGecko-priced token: this batch's answer, or its last one for a short while. */
  function tokenWideVolume(mint: string, now: number, row: TokenMarketStats | null, jupiterAnswered: boolean): { row: TokenMarketStats; stale: Timeframe[]; carried: boolean } | null {
    if (row) return { row, stale: row.volumeStale ?? [], carried: false };
    // Jupiter answered and has nothing for the token: there is no token-wide figure (never the pools' sum in its place).
    if (jupiterAnswered) return null;
    const last = lastJupiter.get(mint);
    if (!last || now - last.capturedAt > PRIMARY_RULES.volumeCarryMs) return null;
    // Jupiter's own rule, applied at this moment: a window its last update no longer reaches is withheld.
    const stale = [...new Set([...(last.volumeStale ?? []), ...staleWindows(last.volume, last.providerUpdatedAt ?? last.capturedAt, now)])];
    return { row: last, stale, carried: true };
  }

  function coinGeckoSnapshot(mint: string, now: number, priced: { priceUsd: number; token: OnchainTokenPrice }, jupiter: TokenMarketStats | null, jupiterAnswered: boolean): { stats: TokenMarketStats; volume: ServedState['volume']; poolsIssue: PoolVolumeIssue | null } {
    const wide = tokenWideVolume(mint, now, jupiter, jupiterAnswered);
    const fromPools = poolWindows(mint, now, priced.token.volume24hUsd);
    const volume = Object.fromEntries(TIMEFRAMES.map((tf) => [tf, null])) as Record<Timeframe, number | null>;
    const stale: Timeframe[] = [];
    for (const tf of TOKEN_WIDE_VOLUME) {
      if (!wide) continue;
      if (wide.stale.includes(tf)) stale.push(tf);
      else volume[tf] = wide.row.volume[tf];
    }
    for (const tf of POOL_VOLUME) {
      if (fromPools.issue !== null || !fromPools.pools) continue;
      volume[tf] = fromPools.pools.volume[tf];
      if (fromPools.pools.stale.includes(tf)) stale.push(tf);
    }
    const inconsistent = (wide?.row.volumeInconsistent ?? []).filter((tf) => TOKEN_WIDE_VOLUME.includes(tf));
    const priceChange = Object.fromEntries(TIMEFRAMES.map((tf) => [tf, null])) as Record<Timeframe, number | null>;
    priceChange['24h'] = priced.token.change24hPct;
    const stats: TokenMarketStats = {
      mint,
      capturedAt: now,
      // CoinGecko's on-chain price carries no update time of its own; the volume's times are in volumeOrigin / coverage.
      // The price's own time: the trade it comes from.
      providerUpdatedAt: priced.token.lastTradeAt,
      priceUsd: priced.priceUsd,
      liquidityUsd: priced.token.reserveUsd,
      volume,
      priceChange,
      source: COINGECKO_MARKET_ID,
      sampledChanges: [...COINGECKO_SAMPLED_CHANGES],
      volumeOrigin: {
        token: wide ? { source: JUPITER_MARKET_ID, fetchedAt: wide.row.capturedAt, updatedAt: wide.row.providerUpdatedAt, carried: wide.carried } : null,
        poolsIssue: fromPools.issue,
      },
      ...(fromPools.pools ? { coverage: { pools: fromPools.pools.pools, share: fromPools.coverage, tokenVolume24h: priced.token.volume24hUsd, asOf: fromPools.pools.oldestAt } } : {}),
      ...(wide?.row.iconUrl ? { iconUrl: wide.row.iconUrl } : {}),
      ...(stale.length > 0 ? { volumeStale: TIMEFRAMES.filter((tf) => stale.includes(tf)) } : {}),
      ...(inconsistent.length > 0 ? { volumeInconsistent: inconsistent } : {}),
    };
    return { stats, volume: wide ? (wide.carried ? 'carried' : 'token') : 'none', poolsIssue: fromPools.issue };
  }

  return {
    id: COINGECKO_MARKET_ID,
    label: 'CoinGecko API (price) with Jupiter (token-wide volume, fallback)',
    batchSize: Math.min(TOKENS_PER_CALL, deps.jupiter.batchSize),

    async getTokenStats(mints) {
      const valid = [...new Set(mints.filter(isSolanaAddress))];
      if (valid.length === 0) return [];
      const failure = await readPrices(valid);
      if (failure === null) await readCrossCheck(valid);
      // Jupiter once per batch, as when it is the provider: token-wide volume for every token, a second price
      // reference, and the whole snapshot of the tokens CoinGecko cannot price.
      let jupiterError: unknown = null;
      const jupiter = new Map<string, TokenMarketStats>();
      try {
        counters.jupiterCalls++;
        for (const r of await deps.jupiter.getTokenStats(valid)) {
          jupiter.set(r.mint, r);
          lastJupiter.set(r.mint, r);
          // Jupiter sees the token trading in the last five minutes: a quiet asset's pool figures are due a fresh read.
          if ((r.volume['5m'] ?? 0) > 0) deps.activity.noteTrading?.(r.mint, r.capturedAt);
        }
      } catch (err) {
        counters.jupiterFailures++;
        jupiterError = err ?? new Error('jupiter failed');
      }
      const now = deps.now();
      // Multipliers are read beside the batch, never inside it: a token waits on Jupiter until its multiplier is known.
      const unread = deps.multipliers.due(valid.filter(hasPrice), now);
      if (unread.length > 0) {
        const work = deps.multipliers.refresh(unread).catch((err: unknown) => deps.log.warn('multipliers.refresh_failed', { error: errorMessage(err) }));
        if (deps.background) deps.background(work);
      }

      const out: TokenMarketStats[] = [];
      const unanswered: string[] = [];
      /** Tokens whose converted price nothing confirms and Jupiter has no price for: they keep their last snapshot. */
      const unconfirmed: string[] = [];
      for (const mint of valid) {
        const prev = served.get(mint);
        const dwell = prev?.dwell && prev.dwell.until > now ? prev.dwell : null;
        const row = jupiter.get(mint) ?? null;
        const priced = priceFromCoinGecko(mint, now, failure, row);
        // A token waiting out a quality fallback returns to CoinGecko at once when Jupiter cannot serve it.
        if (typeof priced !== 'string' && (!dwell || jupiterError !== null)) {
          const snap = coinGeckoSnapshot(mint, now, priced, row, jupiterError === null);
          out.push(snap.stats);
          served.set(mint, { source: 'coingecko', reason: null, dwell, volume: snap.volume, poolsIssue: snap.poolsIssue });
          continue;
        }
        const reason = typeof priced === 'string' ? priced : dwell!.reason;
        // A token leaving CoinGecko over its data quality stays away for a while, so a figure near a threshold does not flap.
        const next = typeof priced === 'string' && QUALITY_REASONS.has(priced) && prev?.source !== 'jupiter' ? { until: now + PRIMARY_RULES.dwellMs, reason: priced } : dwell;
        served.set(mint, { source: 'jupiter', reason, dwell: next, volume: null, poolsIssue: undefined });
        if (jupiterError !== null) unanswered.push(mint);
        // An unconfirmed price gives way to Jupiter's price, not to a Jupiter row without one.
        else if (reason === 'price_unconfirmed' && !(row && row.priceUsd !== null && row.priceUsd > 0)) unconfirmed.push(mint);
        else if (row) out.push({ ...row, source: JUPITER_MARKET_ID, fallback: reason, sampledChanges: [...JUPITER_SAMPLED_CHANGES] });
      }
      if (jupiterError !== null) {
        if (out.length === 0) throw jupiterError;
        // Jupiter failing must not cost the tokens CoinGecko priced: they are stored, the others keep their last snapshot
        // and are retried. A 429 is passed on even when no token waits on Jupiter, so the schedule honours its pause.
        if (unanswered.length > 0 || jupiterError instanceof RateLimitedError) throw new PartialTokenStatsError(out, unanswered, jupiterError);
        deps.log.warn('coingecko.jupiter_volume_failed', { tokens: valid.length, error: errorMessage(jupiterError).slice(0, 160) });
      }
      // Neither a confirmed CoinGecko price nor a Jupiter price: the last snapshot stays (shown with its age) and the
      // token is asked again, exactly as when a source fails.
      if (unconfirmed.length > 0) throw new PartialTokenStatsError(out, unconfirmed, new Error('no second price confirms the converted CoinGecko price, and Jupiter has no price'));
      return out;
    },

    // The tokens CoinGecko can price now are the only ones every batch must read: kept in one batch, one price call
    // (100 tokens) serves them, where two batches each holding some of them cost two calls a cycle.
    callGroup(mint: string) {
      const o = onchain.get(mint);
      return o !== undefined && o.price?.priceUsd != null && !dormant(o, deps.now()) ? 0 : 1;
    },

    tradedTokens() {
      return [...onchain.entries()]
        .filter(([, o]) => (o.price?.volume24hUsd ?? 0) > 0 && o.price?.priceUsd != null)
        .sort((a, b) => (b[1].price!.volume24hUsd ?? 0) - (a[1].price!.volume24hUsd ?? 0))
        .map(([m]) => m);
    },

    diagnostics() {
      const fallbackReasons: Partial<Record<TokenFallbackReason, number>> = {};
      const bySource = { coingecko: 0, jupiter: 0 };
      const volume = { tokenWide: 0, carried: 0, unavailable: 0, poolWindows: 0, poolIssues: {} as Partial<Record<PoolVolumeIssue, number>> };
      for (const s of served.values()) {
        bySource[s.source]++;
        if (s.reason) fallbackReasons[s.reason] = (fallbackReasons[s.reason] ?? 0) + 1;
        if (s.source !== 'coingecko') continue;
        if (s.volume === 'token') volume.tokenWide++;
        else if (s.volume === 'carried') volume.carried++;
        else volume.unavailable++;
        if (s.poolsIssue === null) volume.poolWindows++;
        else if (s.poolsIssue) volume.poolIssues[s.poolsIssue] = (volume.poolIssues[s.poolsIssue] ?? 0) + 1;
      }
      return { known: onchain.size, priced: [...onchain.values()].filter((o) => o.price?.priceUsd != null).length, bySource, fallbackReasons, volume, ...counters };
    },
  };
}
