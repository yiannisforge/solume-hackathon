import { memo, useEffect, useState } from 'react';
import type { AssetDetailResponse, AssetListItem, AssetPoolsResponse, LpVenueView, PoolView } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { QUOTE_KINDS, TRACKED_FAMILIES, dexParam, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import { dexFamilyName } from '../../shared/eligibility';
import { useApi } from '../hooks/useApi';
import { useLiveExpiry } from '../hooks/useNow';
import { changeClass, formatDate, formatPct, timeAgo } from '../lib/format';
import { noteSolReference, useMoney } from '../lib/money';
import { useDexes, useMarketActivity, useTokenMarket } from '../lib/dexes';
import { sampledChangePending, sampledChangeText, staleTokenText, tokenChangeUnavailable, tokenVolumeTip, tokenVolumeUnavailable, tokenWindowText } from '../lib/timeframes';
import { changeStaleText, fallbackTag, isSampled, priceTitle, samplesLabel, tokenSource, volumeIssueText, volumeLabel, volumeShortLabel, volumeSource } from '../lib/token-source';
import { Address, Badge, ErrorBanner, Links, TokenIcon } from './common';
import { Icon } from './Icon';
import { LpMatrix, type VenueState } from './LpMatrix';
import { FreshnessStamp, PoolHead, PoolRow, VenueStateRow, venueState } from './PoolRows';
import { liveOnly, reportLive } from '../lib/live';
import { clockNow } from '../lib/clock';
import { TrendBox } from './Sparkline';
import { TransferFeeText } from './TransferFee';
import { DexVolume, sourceVolumeText } from './DexVolume';
import { MarketActivityPanel } from './MarketActivity';

import { Tip, UnderlyingBlock } from './Underlying';
import { MarketRangeLine, OnchainRangeLine } from './PriceRange';

const STRENGTH_LABEL: Record<string, string> = {
  first_party: 'Issuer source',
  third_party: 'Independent registry',
  heuristic: 'Heuristic',
  manual: 'Manual review',
};

/** Other pools refresh every 10 s while open (the live service refreshes an opened asset every ~15 s). */
const POLL_MS = 10_000;

type PoolSort = 'volume' | 'lp';

/** Selected-timeframe volume (across venues) or the selected-timeframe LP Score, descending; unscored / unavailable last. */
export function sortPoolsBy(pools: PoolView[], by: PoolSort, timeframe: Timeframe): PoolView[] {
  if (by === 'volume') return [...pools].sort((a, b) => (b.volumes[timeframe] ?? -1) - (a.volumes[timeframe] ?? -1) || (b.liquidityUsd ?? -1) - (a.liquidityUsd ?? -1) || a.address.localeCompare(b.address));
  return [...pools].sort((a, b) => (b.lp?.score ?? -1) - (a.lp?.score ?? -1) || (b.volumes[timeframe] ?? -1) - (a.volumes[timeframe] ?? -1));
}

/** Venues of a card or pools response, narrowed to the selected DEXes (in tracked order). */
export function filterVenues<V extends { family: string }>(venues: readonly V[], dexes: readonly string[]): V[] {
  return venues.filter((v) => dexes.includes(v.family));
}

/** A venue's top pools narrowed to the selected quotes (a deselected quote's pool is not shown, its count not included). */
export function narrowQuotes<V extends { usdc: unknown; sol: unknown }>(v: V, quotes: readonly QuoteKind[]): V {
  return { ...v, usdc: quotes.includes('USDC') ? v.usdc : null, sol: quotes.includes('SOL') ? v.sol : null };
}

/** Which venue's SOL or USDC LP Score a pool supplies (a pool has one quote and one venue, so at most one). */
export function bestQuoteOf(venues: readonly LpVenueView[], address: string): QuoteKind | null {
  for (const v of venues) {
    if (v.sol?.address === address) return 'SOL';
    if (v.usdc?.address === address) return 'USDC';
  }
  return null;
}

/** The minimum-LP-fees rule as the rows apply it: the displayed selected-timeframe fee figure (never estimated to meet it). */
export function passesMinFees(p: Pick<PoolView, 'fees'>, timeframe: Timeframe, minFees: number): boolean {
  if (minFees <= 0) return true;
  const fee = p.fees[timeframe];
  return fee !== null && fee !== undefined && fee.usd >= minFees;
}

/**
 * The asset's per-venue LP Scores for the selected DEXes: the response's `lpVenues`, or (older responses) Meteora's
 * headline pair. Every entry is ranked within its own DEX only.
 */
export function venueScores(a: Pick<AssetListItem, 'lpVenues' | 'bestLpSol' | 'bestLpUsdc'>, dexes: readonly TrackedFamily[], lpReady: boolean): LpVenueView[] {
  const all = a.lpVenues?.length ? a.lpVenues : [{ family: 'meteora', name: 'Meteora', ready: lpReady, universe: Number.POSITIVE_INFINITY, sol: a.bestLpSol, usdc: a.bestLpUsdc }];
  return TRACKED_FAMILIES.filter((f) => dexes.includes(f))
    .map((f) => all.find((v) => v.family === f))
    .filter((v): v is LpVenueView => v !== undefined);
}

/**
 * The rest of the asset's pools on the selected DEXes and quotes, loaded on demand (expanded refresh). Opening
 * them also discovers pools newer than the last scheduled discovery, so the loaded count is reported back.
 */
function OtherPools({ a, timeframe, lpReady, onCount, dexes, quotes, minFees }: { a: AssetListItem; timeframe: Timeframe; lpReady: boolean; onCount: (n: number | null) => void; dexes: readonly TrackedFamily[]; quotes: readonly QuoteKind[]; minFees: number }) {
  const families = useDexes();
  const res = useApi<AssetPoolsResponse>(`/api/assets/${a.mint}/pools`, { timeframe, dex: dexParam(dexes, families) ?? '', ...(minFees > 0 ? { minFees: String(minFees) } : {}) }, POLL_MS);
  const [sort, setSort] = useState<PoolSort>('volume');
  const data = res.data && res.data.timeframe === timeframe ? res.data : null;
  const now = useLiveExpiry(data?.pools.map((p) => p.liveAt) ?? []);
  useEffect(() => noteSolReference(data?.solReference), [data]);
  // The rows as displayed (stale after 60 s, values withdrawn after 15 min): the sort and the fee floor use exactly
  // these, so a withdrawn pool never sorts by, or passes the floor with, figures it no longer shows.
  const byAddress = new Map((data?.pools ?? []).map((p) => [p.address, liveOnly(p, now)]));
  // Per selected venue: everything but the venue's top USDC / SOL pool, in the selected quotes, at or above the fee floor.
  const otherPools = data
    ? (data.venues?.length ? filterVenues(data.venues, dexes).flatMap((v) => v.others) : data.meteora.others)
        .map((x) => byAddress.get(x))
        .filter((p): p is PoolView => p !== undefined && (p.quoteKind === null || quotes.includes(p.quoteKind as QuoteKind)) && passesMinFees(p, timeframe, minFees))
    : null;
  const count = otherPools ? otherPools.length : null;
  useEffect(() => {
    onCount(count);
    return () => onCount(null);
  }, [count, onCount]);
  // The expanded pools count in the header indicator like the card's own rows (their age, a failing refresh).
  const liveKey = `others:${a.mint}`;
  const oldest = (otherPools ?? []).reduce<number | null>((m, p) => (p.liveAt === null ? m : m === null ? p.liveAt : Math.min(m, p.liveAt)), null);
  const anyStale = (otherPools ?? []).some((p) => p.stale);
  useEffect(() => {
    if (!data) return reportLive(liveKey, res.error ? { oldestAt: null, refreshing: false, failing: { since: res.failedSince ?? clockNow(), retryAt: res.retryAt } } : { oldestAt: null, refreshing: true });
    reportLive(liveKey, { oldestAt: oldest, refreshing: false, stale: anyStale, empty: oldest === null, failing: res.failing ? { since: res.failedSince ?? clockNow(), retryAt: res.retryAt } : null });
  }, [liveKey, data, oldest, anyStale, res.error, res.failing, res.failedSince, res.retryAt]);
  useEffect(() => () => reportLive(liveKey, null), [liveKey]);
  if (res.error && !data) return <ErrorBanner message={res.error} onRetry={res.reload} />;
  if (!data) return <div className="skeleton block small" />;
  const others = sortPoolsBy(otherPools ?? [], sort, timeframe);
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  return (
    <div className="other-pools">
      <div className="seg other-sort" role="group" aria-label="Sort other pools">
        <span className="seg-label">Sort other pools</span>
        {(
          [
            ['volume', `${tf} Volume`],
            ['lp', `${tf} LP Score`],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={sort === k ? 'active' : ''} aria-pressed={sort === k} onClick={() => setSort(k)}>
            {label}
          </button>
        ))}
        <FreshnessStamp pools={others} />
      </div>
      {others.map((p) => (
        <PoolRow key={p.address} pool={p} timeframe={timeframe} now={now} lpReady={lpReady && data.lpReady} transferFee={a.transferFee} />
      ))}
    </div>
  );
}

/** The existing verification evidence, loaded only when someone opens it. */
function Verification({ mint, timeframe }: { mint: string; timeframe: Timeframe }) {
  const res = useApi<AssetDetailResponse>(`/api/assets/${mint}`, { timeframe });
  if (res.error && !res.data) return <ErrorBanner message={res.error} onRetry={res.reload} />;
  if (!res.data) return <div className="skeleton block small" />;
  const d = res.data.asset;
  return (
    <div className="verification">
      <p className="verification-sum">
        {d.status === 'verified' ? 'Verified by the issuer' : d.status === 'corroborated' ? 'Verified by independent evidence (no issuer source)' : d.status}
        {d.verificationSource ? <span className="muted"> · {d.verificationSource}</span> : null}
        {d.isin ? <span className="muted"> · ISIN {d.isin}</span> : null}
      </p>
      <table className="grid evidence-table">
        <thead>
          <tr>
            <th>Evidence source</th>
            <th>Kind</th>
            <th>Last observed</th>
            <th>Reference</th>
          </tr>
        </thead>
        <tbody>
          {res.data.evidence.map((e) => (
            <tr key={`${e.sourceId}:${e.evidenceType}`}>
              <td>{e.sourceLabel}</td>
              <td>
                <span className={`strength strength-${e.strength}`}>{STRENGTH_LABEL[e.strength] ?? e.strength}</span>
              </td>
              <td className="muted num-text" title={formatDate(e.observedAt)}>
                {timeAgo(e.observedAt)}
              </td>
              <td>{e.reference ? <Links links={[{ label: 'source', url: e.reference }]} /> : <span className="muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

interface CardProps {
  a: AssetListItem;
  timeframe: Timeframe;
  lpReady: boolean;
  /** "View other pools" open (one asset at a time, kept in the URL). */
  othersOpen: boolean;
  onToggleOthers: (mint: string, open: boolean) => void;
  /** The scanner selection: which tracked DEXes and pool quotes the card shows (the server filtered the universe by the same). */
  dexes?: readonly TrackedFamily[];
  quotes?: readonly QuoteKind[];
  /** "Show assets with no matching pool" is on, so a card without a matching pool is expected. */
  includeAll?: boolean;
  /** Minimum selected-timeframe LP-attributable fees (USD) a pool must show to be a match; 0 = any. Unavailable fees never pass. */
  minFees?: number;
}

/**
 * One token in three sections. A — overview: identity, token figures (price, change, token volume), the underlying
 * reference (price, token / underlying, session, source) and the venue × quote LP Score matrix (every score ranked
 * within its own DEX, with the pool's fees and TVL under it). B — ranges and details: the timeframe highs / lows
 * under the figures they describe (sampled on-chain | the market's bars), the price trend under the matrix, then the
 * token's details on one wrapping strip. C — its top pools on the selected DEXes and quotes, and the rest on demand.
 * A venue whose pools have nothing to show for the timeframe gets one state line, never a grid of dashes.
 * Memoised: re-renders only when its data changes or one of its values reaches the 60 s live limit.
 */
export const AssetCard = memo(function AssetCard({ a, timeframe, lpReady, othersOpen, onToggleOthers, dexes = TRACKED_FAMILIES, quotes = QUOTE_KINDS, includeAll = false, minFees = 0 }: CardProps) {
  // The DEXes switched on: with one, there is no DEX share to attribute (its pools are the whole tracked volume).
  const families = useDexes();
  // The display currency (USD, or SOL equivalents at the shared reference): every amount on the card goes through it.
  const money = useMoney();
  const [verOpen, setVerOpen] = useState(false);
  // Market Intelligence (CoinGecko-covered pools; server switch MARKET_ACTIVITY): its button exists only where the server
  // has it switched on; the panel is fetched when opened and starts closed. Switched off, the card is exactly what it was.
  const activityOn = useMarketActivity();
  const [activityOpen, setActivityOpen] = useState(false);
  // Other pools as loaded (null until open); the list's count may trail a pool discovered on opening.
  const [loadedOthers, setLoadedOthers] = useState<number | null>(null);
  // Tracked venues narrowed to the selection; older responses without venues fall back to the Meteora pair.
  const allVenues = a.venues?.length ? a.venues : a.meteora ? [{ family: 'meteora', name: 'Meteora', usdc: a.meteora.usdc, sol: a.meteora.sol, otherCount: a.meteora.otherCount, volume: null }] : [];
  // The server already picked the top QUALIFYING pools; the row-side check only guards an older response.
  const feeOk = (p: PoolView | null) => (p && passesMinFees(p, timeframe, minFees) ? p : null);
  const venues = filterVenues(allVenues, dexes)
    .map((v) => narrowQuotes(v, quotes))
    .map((v) => ({ ...v, usdc: feeOk(v.usdc), sol: feeOk(v.sol) }));
  const topPools = venues.flatMap((v) => [v.usdc, v.sol].filter((p): p is PoolView => p !== null));
  // The asset's own sources, per metric: `src` for its price and price change, `vol` for the selected timeframe's
  // volume. Under Jupiter or GMGN both are the provider. Under CoinGecko the price is CoinGecko's (or Jupiter's where
  // CoinGecko's cannot stand), token volume is Jupiter's, and 15M / 30M volume is the sum over CoinGecko-covered pools.
  // Every label and explanation below names the figure's own source, never the provider at large.
  const tm = useTokenMarket();
  const src = tokenSource(tm, a);
  const vol = volumeSource(tm, timeframe, a);
  const now = useLiveExpiry(
    topPools.map((p) => p.liveAt),
    [a.headlineFreshUntil],
  );
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  // The token-market provider's latest snapshot (from Solume's central schedule): shown live or, while its refresh is
  // late or failing, as the last valid figures marked stale — never another provider's.
  const live = a.headlineAt !== null && (a.headlineStatus === 'live' || a.headlineStatus === 'stale');
  const stale = live && (a.headlineStatus === 'stale' || (a.headlineFreshUntil !== undefined && a.headlineFreshUntil !== null && now > a.headlineFreshUntil));
  const staleText = stale ? staleTokenText(src, a.headlineAt!, now) : null;
  const staleCls = stale ? ' is-stale' : '';
  // A timeframe no source has a volume window for (Jupiter: 15M / 30M): token volume is unavailable (—, with the
  // reason). A change the price source does not report (Jupiter: 15M / 30M; CoinGecko: everything but 24H) is Solume's
  // own, from its samples of the price (the two sample times in the title).
  const tokenWindow = vol.kind !== 'none';
  const changeWindow = src.changeTimeframes.includes(timeframe);
  const sampled = isSampled(src, timeframe);
  const unavailable = tokenWindow ? null : tokenVolumeUnavailable(timeframe, src);
  // Not available at all, or (sampled) not computable yet: a muted dash with the reason, like every missing figure.
  const changeUnavailable = !changeWindow
    ? tokenChangeUnavailable(timeframe, src)
    : sampled && live && a.priceChange === null
      ? sampledChangePending(timeframe, src)
      : live && a.changeIssue === 'source_stale'
        ? changeStaleText(timeframe, src)
        : null;
  const windowText = tokenWindowText(timeframe, src, a.headlineWindow);
  const changeTitle = sampled ? (a.headlineChangeWindow ? sampledChangeText(timeframe, src, a.headlineChangeWindow) : sampledChangePending(timeframe, src)) : `Price change over ${windowText}`;
  // What the third figure is: token volume, or — where only CoinGecko's pools have the window — the volume of its covered pools.
  const volName = volumeLabel(vol);
  const volAbout = sourceVolumeText(families, vol);
  // Priced by the fallback: a quiet tag beside the figures says so, with the reason.
  const viaTag = fallbackTag(src);
  const change = live && changeWindow ? changeClass(a.priceChange) : 'flat';
  const scores = venueScores(a, dexes, lpReady);
  // Each top pool row's state as displayed (live ≤ 60 s, stale, withdrawn after 15 min): the score cell naming that pool
  // follows its row, so a score is never shown beside — or without — figures other than those it was computed from.
  const rowStates = new Map<string, 'live' | 'stale' | 'withdrawn'>();
  for (const p of allVenues.flatMap((v) => [v.usdc, v.sol])) {
    if (!p) continue;
    const l = liveOnly(p, now);
    rowStates.set(p.address, l.liveAt === null ? 'withdrawn' : l.stale ? 'stale' : 'live');
  }
  const poolState = (address: string) => rowStates.get(address);
  // BEST: with two or three DEXes selected, each quote's highest venue score among them (a real pool, shown in the top
  // rows). One DEX: its venue row says it all. Only for exactly this selection (never an earlier selection's response).
  const selected = TRACKED_FAMILIES.filter((f) => dexes.includes(f));
  const sameScope = selected.length > 1 && a.lpBest?.scope?.length === selected.length && selected.every((f) => a.lpBest!.scope.includes(f));
  const best = sameScope ? a.lpBest! : null;
  const bestPools = new Set(best ? QUOTE_KINDS.filter((q) => quotes.includes(q)).flatMap((q) => (q === 'SOL' ? best.sol : best.usdc).best?.address ?? []) : []);
  // One state per venue whose rows have nothing for the timeframe (warming, verifying, not monitored): shown in the
  // matrix in place of its scores and in the pools block in place of its rows.
  const states: Record<string, VenueState | undefined> = {};
  for (const v of venues) {
    const pools = [v.usdc, v.sol].filter((p): p is PoolView => p !== null);
    const st = venueState(pools, timeframe, now);
    if (st) states[v.family] = st;
  }
  // Other pools: per selected venue; a deselected quote's pools are not counted (the quote-narrowed count is only known once loaded).
  const otherCount = venues.reduce((s, v) => s + v.otherCount, 0);
  const dexLabel = TRACKED_FAMILIES.filter((f) => dexes.includes(f)).map(dexFamilyName).join(' / ');
  const quoteLabel = QUOTE_KINDS.filter((q) => quotes.includes(q)).join(' or ');

  return (
    <article className="card" aria-label={`${a.symbol} — ${a.underlyingName ?? a.name}`}>
      {/* Section A — overview. */}
      <div className="card-top">
        <div className="card-id">
          <TokenIcon url={a.logoUrl} symbol={a.symbol} size="lg" />
          <div className="card-id-text">
            <div className="card-title">
              <span className="symbol">{a.symbol}</span>
              {a.status === 'corroborated' ? (
                <span className="corroborated-mark" title="Verified (independent): exact mint confirmed by sufficient trusted independent evidence; no issuer source">
                  <Icon name="diamond" size={10} />
                </span>
              ) : null}
              {a.isNew ? (
                <Badge>NEW ASSET</Badge>
              ) : a.hasNewPool ? (
                <Badge tone="muted" title="First eligible pool for this asset on a DEX, in the last 24 h">
                  NEW POOL
                </Badge>
              ) : null}
            </div>
            <div className="card-name" title={a.name}>
              {a.underlyingName ?? a.name}
            </div>
          </div>
        </div>
        {/* Two groups on fixed shares of the same width: the token's figures, then the underlying reference. */}
        <div className="card-figs">
          <dl className="card-market">
            <div>
              <dt title={priceTitle(src, a)}>Price</dt>
              <dd className={`num${staleCls}`} title={[staleText, money.note].filter(Boolean).join('\n') || undefined}>
                {live ? money.price(a.priceUsd) : '—'}
              </dd>
              {/* Served by the fallback: a source line under the price (as the underlying has one), opening the reason. */}
              {viaTag ? (
                <dd className="src-via">
                  <Tip className="src-tag" label={viaTag.label} ariaLabel={viaTag.label} text={viaTag.text} />
                </dd>
              ) : null}
            </div>
            <div>
              {/* Price changes are USD-based (the provider's USD price): said beside the value while SOL figures are shown. */}
              <dt title={[changeUnavailable ?? changeTitle, money.currency === 'SOL' ? 'USD-based: the change of the USD price, not of the price in SOL.' : null].filter(Boolean).join('\n')}>
                {tf} change
              </dt>
              {changeUnavailable ? (
                <dd className="num na" title={changeUnavailable}>
                  —
                </dd>
              ) : (
                <dd className={`num ${change}${staleCls}`} title={staleText ?? (sampled ? changeTitle : undefined)}>
                  {live ? formatPct(a.priceChange) : '—'}
                  {live && money.currency === 'SOL' ? <span className="ccy-tag">USD</span> : null}
                </dd>
              )}
            </div>
            <div>
              <dt className="has-tip" title={unavailable ?? (src.served === 'single' ? `${tf} token volume${a.headlineWindow ? ` over ${windowText}` : ''}: ${volAbout}` : `${tokenVolumeTip(timeframe, vol, a, false)} ${volAbout}`)}>
                {tf} {volumeShortLabel(vol)}
                {unavailable ? (
                  <Tip className="tip-figure" ariaLabel={`Why there is no ${tf} token volume`} text={unavailable} />
                ) : (
                  <Tip className="tip-figure" ariaLabel={`How the ${tf} ${volName} is measured`} text={`${tokenVolumeTip(timeframe, vol, a)} ${volAbout}`} />
                )}
              </dt>
              {unavailable ? (
                <dd className="num strong na" title={unavailable}>
                  —
                </dd>
              ) : (
                <dd className={`num strong${staleCls}`} title={live && a.volumeIssue ? volumeIssueText(a.volumeIssue, timeframe, vol) : ([staleText, money.note].filter(Boolean).join('\n') || undefined)}>
                  {live ? money.compact(a.volume) : '—'}
                </dd>
              )}
            </div>
          </dl>
          <UnderlyingBlock u={a.underlying} tokenLive={live && !stale} tokenStale={stale} />
        </div>
        <div className="card-lp">
          <LpMatrix venues={scores} best={best} quotes={quotes} timeframe={timeframe} transferFee={a.transferFee} states={states} now={now} minFees={minFees} poolState={poolState} />
        </div>
      </div>
      {/* Section B — the timeframe highs / lows under the figures they describe, the trend under the matrix, the details. */}
      <div className="card-mid">
        <span className="card-cap" aria-hidden="true">
          {tf} high / low
        </span>
        <dl className="card-ranges" aria-label={`${tf} highs and lows`}>
          <OnchainRangeLine range={a.ranges?.onchain} timeframe={timeframe} providerLabel={samplesLabel(src)} now={now} />
          <MarketRangeLine range={a.ranges?.underlying} timeframe={timeframe} underlying={a.underlying} now={now} />
        </dl>
        <div className="card-spark">
          <TrendBox points={a.sparkline} timeframeLabel={tf} sources={src.sources} {...(live && changeWindow && !sampled ? { trend: change } : {})} {...(a.sparklineWindow ? { window: a.sparklineWindow } : {})} />
        </div>
        <div className="card-meta">
          <dl className="card-details">
            <div>
              <dt>Issuer</dt>
              <dd>{a.issuer ?? '—'}</dd>
            </div>
            <div>
              <dt>Type</dt>
              <dd>{ASSET_TYPE_LABELS[a.assetType]}</dd>
            </div>
            <div>
              <dt>Mint</dt>
              <dd>
                <Address value={a.mint} label="mint address" />
              </dd>
            </div>
            <div>
              <dt>Verified</dt>
              <dd className={`verified verified-${a.status}`}>
                <Icon name={a.status === 'verified' ? 'shield' : 'diamond'} size={12} />
                {a.status === 'verified' ? 'Issuer' : a.status === 'corroborated' ? 'Independent' : a.status}
              </dd>
            </div>
            <div>
              <dt>Transfer fee</dt>
              <dd>
                <TransferFeeText fee={a.transferFee} />
              </dd>
            </div>
            <div>
              <dt>Links</dt>
              <dd>
                <Links links={a.links} subject="token" />
              </dd>
            </div>
          </dl>
          <button type="button" className="row-toggle ver-toggle" aria-expanded={verOpen} onClick={() => setVerOpen((v) => !v)}>
            Verification details <Icon name={verOpen ? 'chevron-down' : 'chevron-right'} size={12} className="chevron" />
          </button>
          {activityOn ? (
            <button
              type="button"
              className="activity-toggle"
              aria-expanded={activityOpen}
              title={`${activityOpen ? 'Hide' : 'Show'} where ${a.symbol} trades: volume by DEX, Meteora DLMM market share and its movement, and buying against selling, across the pools CoinGecko indexes. Data by CoinGecko API.`}
              onClick={() => setActivityOpen((v) => !v)}
            >
              <img className="activity-mark" src="/icons/coingecko.svg" alt="" width={32} height={32} decoding="async" />
              <span className="activity-text">
                <span className="activity-label">Market Intelligence</span>
                <span className="activity-by">DEX volume · DLMM market share</span>
              </span>
              <Icon name={activityOpen ? 'chevron-down' : 'chevron-right'} size={12} className="chevron" />
            </button>
          ) : null}
        </div>
      </div>
      {verOpen ? <Verification mint={a.mint} timeframe={timeframe} /> : null}
      {activityOn && activityOpen ? <MarketActivityPanel mint={a.mint} timeframe={timeframe} /> : null}

      {a.meteora || (a.venues?.length ?? 0) > 0 || includeAll ? (
        <div className="card-pools" role="table" aria-label={`${a.symbol} tracked pools`}>
          {families.length > 1 ? <DexVolume split={a.split} tokenVolume={a.volume} timeframe={timeframe} tokenLive={live} source={vol} /> : null}
          {topPools.length > 0 ? (
            <>
              <PoolHead timeframe={timeframe} pools={topPools} />
              {venues.map((v) => {
                const st = states[v.family];
                const pools = [v.usdc, v.sol].filter((p): p is PoolView => p !== null);
                if (pools.length === 0) return null;
                if (st) return <VenueStateRow key={v.family} family={v.family} name={v.name} state={st} count={pools.length} />;
                return pools.map((p) => <PoolRow key={p.address} pool={p} timeframe={timeframe} now={now} lpReady={lpReady} transferFee={a.transferFee} primary best={bestPools.has(p.address)} />);
              })}
            </>
          ) : (
            <p className="muted card-empty">
              {includeAll || minFees > 0
                ? `No pool matches the current filters (${dexLabel} · ${quoteLabel}${minFees > 0 ? ` · ≥ $${minFees} ${tf} LP fees` : ''}).`
                : `No ${dexLabel} ${quoteLabel} pool currently meets Solume's liquidity or trading activity requirements.`}
            </p>
          )}
          {otherCount > 0 ? (
            <div className="card-others">
              <button type="button" className="row-toggle" aria-expanded={othersOpen} onClick={() => onToggleOthers(a.mint, !othersOpen)}>
                <Icon name={othersOpen ? 'chevron-down' : 'chevron-right'} size={12} className="chevron" />
                {othersOpen ? `Hide other pools (${loadedOthers ?? otherCount})` : `View other pools (${otherCount})`}
              </button>
            </div>
          ) : null}
          {othersOpen && otherCount > 0 ? <OtherPools a={a} timeframe={timeframe} lpReady={lpReady} onCount={setLoadedOthers} dexes={dexes} quotes={quotes} minFees={minFees} /> : null}
        </div>
      ) : null}
    </article>
  );
});
