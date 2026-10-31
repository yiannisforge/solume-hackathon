import { memo, useEffect, useState } from 'react';
import type { AssetDetailResponse, AssetListItem, AssetPoolsResponse, BestLpView, LpVenueView, PoolView } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { QUOTE_KINDS, TRACKED_FAMILIES, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import { LP_MIN_UNIVERSE_POOLS } from '../../shared/lp-score';
import { dexFamilyName } from '../../shared/eligibility';
import { useApi } from '../hooks/useApi';
import { useLiveExpiry } from '../hooks/useNow';
import { changeClass, formatDate, formatPct, formatPrice, formatUsdCompact, timeAgo } from '../lib/format';
import { isLiveAt } from '../lib/live';
import { Address, Badge, ErrorBanner, Links, TokenIcon } from './common';
import { Icon } from './Icon';
import { BestLpCell, ScoreMeter, lpWindowText } from './LpScore';
import { LpVenues, insufficientUniverseText } from './LpVenues';
import { PoolHead, PoolRow } from './PoolRows';
import { TrendBox } from './Sparkline';
import { TransferFeeText } from './TransferFee';
import { DexVolume, TOKEN_VOLUME_TEXT } from './DexVolume';
import { UnderlyingBlock } from './Underlying';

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

const hhmm = (unixS: number) => new Date(unixS * 1000).toISOString().slice(11, 16);

/** Which venue's SOL or USDC LP Score a pool supplies (a pool has one quote and one venue, so at most one). */
export function bestQuoteOf(venues: readonly LpVenueView[], address: string): QuoteKind | null {
  for (const v of venues) {
    if (v.sol?.address === address) return 'SOL';
    if (v.usdc?.address === address) return 'USDC';
  }
  return null;
}

/**
 * "1H SOL LP SCORE · RAYDIUM 97" with the pool it comes from, so the headline score is never ambiguous: the
 * asset's best pool of that quote on that one DEX, ranked against that DEX's pools only. Shown when exactly one
 * DEX is selected. At 5M the box also names the complete 5-minute interval the score measures.
 */
function LpHead({ best, quote, venue, timeframe, ready, universe, transferFee }: { best: BestLpView | null; quote: QuoteKind; venue: string; timeframe: Timeframe; ready: boolean; universe?: number; transferFee: AssetListItem['transferFee'] }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const reason = !best && ready && universe !== undefined && universe < LP_MIN_UNIVERSE_POOLS ? insufficientUniverseText(venue, tf, universe) : null;
  const w = best?.lp.window ?? null;
  const others = TRACKED_FAMILIES.filter((f) => dexFamilyName(f) !== venue).map(dexFamilyName);
  return (
    <div
      className="lp-head"
      title={`${tf} ${quote} LP Score (${venue}): the asset's best ${quote}-quoted ${venue} pool for the selected timeframe, ranked against every scoreable ${venue} pool (independent of the other quote; ${others.join(' and ')} have their own, separately ranked scores). ${best ? lpWindowText(best.lp, timeframe) : ''}`.trim()}
    >
      <span className="lp-head-label">
        {/* Quote identifier only (self-hosted): the Solana mark in a black circle, or the USDC logo. */}
        <img className="lp-head-quote" src={quote === 'SOL' ? '/icons/quote-sol.svg' : '/icons/quote-usdc.svg'} alt={quote} title={quote} width={13} height={13} decoding="async" />
        {tf} {quote} LP Score
        <span className="lp-head-venue">· {venue}</span>
      </span>
      <span className="lp-head-score">
        <BestLpCell best={best} timeframe={timeframe} ready={ready} transferFee={transferFee} reason={reason} />
      </span>
      {best ? <ScoreMeter score={best.lp.score} size="lg" /> : <span className="lp-meter-empty" aria-hidden="true" />}
      <span
        className="lp-head-src"
        title={best ? `${[best.pair, best.dexName, best.info].filter(Boolean).join(' · ')} — pool ${best.address} (an asset can have several pools of the same pair; this is the one the score comes from)` : undefined}
      >
        {best?.pair ?? ''}
      </span>
      {w && !w.partial ? (
        <span className="lp-head-win" title="The score measures this complete 5-minute interval (Meteora reports whole 5-minute buckets), not a rolling 5 minutes ending now">
          {hhmm(w.start)}–{hhmm(w.end)} UTC
        </span>
      ) : null}
    </div>
  );
}

/**
 * The rest of the asset's pools on the selected DEXes and quotes, loaded on demand (expanded refresh). Opening
 * them also discovers pools newer than the last scheduled discovery, so the loaded count is reported back.
 */
function OtherPools({ a, timeframe, lpReady, onCount, dexes, quotes, lpVenues, minFees }: { a: AssetListItem; timeframe: Timeframe; lpReady: boolean; onCount: (n: number | null) => void; dexes: readonly TrackedFamily[]; quotes: readonly QuoteKind[]; lpVenues: readonly LpVenueView[]; minFees: number }) {
  const res = useApi<AssetPoolsResponse>(`/api/assets/${a.mint}/pools`, { timeframe }, POLL_MS);
  const [sort, setSort] = useState<PoolSort>('volume');
  const data = res.data && res.data.timeframe === timeframe ? res.data : null;
  const byAddress = new Map((data?.pools ?? []).map((p) => [p.address, p]));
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
  const now = useLiveExpiry(data?.pools.map((p) => p.liveAt) ?? []);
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
      </div>
      {others.map((p) => (
        <PoolRow key={p.address} pool={p} timeframe={timeframe} now={now} lpReady={lpReady && data.lpReady} transferFee={a.transferFee} bestQuote={bestQuoteOf(lpVenues, p.address)} />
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
  /** "Include assets without matching pools" is on, so a card without a matching pool is expected. */
  includeAll?: boolean;
  /** Minimum selected-timeframe LP-attributable fees (USD) a pool must show to be a match; 0 = any. Unavailable fees never pass. */
  minFees?: number;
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
 * One token: identity, selected-timeframe market figures and price trend, its LP Scores for the selected DEXes
 * (one DEX: that DEX's SOL / USDC tiles; several: one line per DEX, no cross-DEX headline), compact token details,
 * then its top pools on the selected DEXes and quotes. Memoised: re-renders only when its data changes or one of
 * its values reaches the 60 s live limit — a refresh in flight never blanks a still-valid value.
 */
export const AssetCard = memo(function AssetCard({ a, timeframe, lpReady, othersOpen, onToggleOthers, dexes = TRACKED_FAMILIES, quotes = QUOTE_KINDS, includeAll = false, minFees = 0 }: CardProps) {
  const [verOpen, setVerOpen] = useState(false);
  // Other pools as loaded (null until open); the list's count may trail a pool discovered on opening.
  const [loadedOthers, setLoadedOthers] = useState<number | null>(null);
  // Tracked venues narrowed to the selection; older responses without venues fall back to the Meteora pair.
  const allVenues = a.venues?.length ? a.venues : a.meteora ? [{ family: 'meteora', name: 'Meteora', usdc: a.meteora.usdc, sol: a.meteora.sol, otherCount: a.meteora.otherCount, volume: null }] : [];
  // The server already picked the top QUALIFYING pools; the row-side check only guards an older response.
  const feeOk = (p: PoolView | null) => (p && passesMinFees(p, timeframe, minFees) ? p : null);
  const venues = filterVenues(allVenues, dexes)
    .map((v) => narrowQuotes(v, quotes))
    .map((v) => ({ ...v, usdc: feeOk(v.usdc), sol: feeOk(v.sol) }));
  const topRows = venues.flatMap((v) => [v.usdc ? { pool: v.usdc, role: 'Top USDC' } : null, v.sol ? { pool: v.sol, role: 'Top SOL' } : null]);
  const top = topRows.filter((x): x is { pool: PoolView; role: string } => x !== null);
  const now = useLiveExpiry([a.headlineAt, ...top.map((t) => t.pool.liveAt)]);
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const live = isLiveAt(a.headlineAt, now);
  const change = live ? changeClass(a.priceChange) : 'flat';
  const shown = new Set(top.map((t) => t.pool.address));
  const scores = venueScores(a, dexes, lpReady);
  const single = dexes.length === 1 ? scores[0] ?? { family: dexes[0]!, name: dexFamilyName(dexes[0]!), ready: lpReady, universe: Number.POSITIVE_INFINITY, sol: null, usdc: null } : null;
  // Where a headline score comes from when its pool is not one of the visible pools (single-DEX tiles only).
  const hiddenNote = single
    ? QUOTE_KINDS.filter((q) => quotes.includes(q))
        .map((q) => [q, q === 'SOL' ? single.sol : single.usdc] as const)
        .filter(([, b]) => b && !shown.has(b.address))
        .map(([q, b]) => `Best ${tf} ${q} LP Score: ${[b!.pair ?? 'another pool', b!.info].filter(Boolean).join(' · ')}, in other pools`)
        .join(' · ') || null
    : null;
  // Other pools: per selected venue; a deselected quote's pools are not counted (the quote-narrowed count is only known once loaded).
  const otherCount = venues.reduce((s, v) => s + v.otherCount, 0);
  const dexLabel = TRACKED_FAMILIES.filter((f) => dexes.includes(f)).map(dexFamilyName).join(' / ');
  const quoteLabel = QUOTE_KINDS.filter((q) => quotes.includes(q)).join(' or ');

  return (
    <article className="card" aria-label={`${a.symbol} — ${a.underlyingName ?? a.name}`}>
      <div className="card-head">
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
        <dl className="card-market">
          <div>
            <dt>Price</dt>
            <dd className="num">{live ? formatPrice(a.priceUsd) : '—'}</dd>
          </div>
          <div>
            <dt title={`Price change over the last ${tf} (Jupiter)`}>{tf} change</dt>
            <dd className={`num ${change}`}>{live ? formatPct(a.priceChange) : '—'}</dd>
          </div>
          <div>
            <dt title={`${tf} token volume: ${TOKEN_VOLUME_TEXT}`}>
              {tf} token volume
            </dt>
            <dd className="num strong">{live ? formatUsdCompact(a.volume) : '—'}</dd>
          </div>
        </dl>
        <UnderlyingBlock u={a.underlying} tokenLive={live} />
        <div className="card-spark">
          <TrendBox points={a.sparkline} timeframeLabel={tf} {...(live ? { trend: change } : {})} />
        </div>
        <div className={`card-lp ${single ? '' : 'is-venues'}`.trim()}>
          {single ? (
            // One DEX selected: that DEX's SOL / USDC tiles (each ranked within that DEX), for the selected quotes.
            QUOTE_KINDS.filter((q) => quotes.includes(q)).map((q) => (
              <LpHead key={q} best={q === 'SOL' ? single.sol : single.usdc} quote={q} venue={single.name} timeframe={timeframe} ready={single.ready} universe={single.universe} transferFee={a.transferFee} />
            ))
          ) : (
            // Several DEXes: one line per selected DEX; no headline tile, since venue-relative scores are not comparable across DEXes.
            <LpVenues venues={scores} quotes={quotes} timeframe={timeframe} transferFee={a.transferFee} primary />
          )}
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
        </div>
      </div>
      {verOpen ? <Verification mint={a.mint} timeframe={timeframe} /> : null}

      {a.meteora || (a.venues?.length ?? 0) > 0 || includeAll ? (
        <div className="card-pools" role="table" aria-label={`${a.symbol} tracked pools`}>
          <DexVolume split={a.split} tokenVolume={a.volume} timeframe={timeframe} tokenLive={live} />
          {top.length > 0 ? (
            <>
              <PoolHead timeframe={timeframe} />
              {top.map((t) => (
                <PoolRow
                  key={t.pool.address}
                  pool={t.pool}
                  role={t.role}
                  timeframe={timeframe}
                  now={now}
                  lpReady={lpReady}
                  transferFee={a.transferFee}
                  bestQuote={bestQuoteOf(scores, t.pool.address)}
                />
              ))}
            </>
          ) : (
            <p className="muted card-empty">
              {includeAll || minFees > 0
                ? `No pool matches the current filters (${dexLabel} · ${quoteLabel}${minFees > 0 ? ` · ≥ $${minFees} ${tf} LP fees` : ''}).`
                : `No eligible ${dexLabel} ${quoteLabel} pool for this asset.`}
            </p>
          )}
          {otherCount > 0 || hiddenNote ? (
            <div className="card-others">
              {otherCount > 0 ? (
                <button type="button" className="row-toggle" aria-expanded={othersOpen} onClick={() => onToggleOthers(a.mint, !othersOpen)}>
                  <Icon name={othersOpen ? 'chevron-down' : 'chevron-right'} size={12} className="chevron" />
                  {othersOpen ? `Hide other pools (${loadedOthers ?? otherCount})` : `View other pools (${otherCount})`}
                </button>
              ) : null}
              {hiddenNote ? <span className="best-note">{hiddenNote}</span> : null}
            </div>
          ) : null}
          {othersOpen && otherCount > 0 ? <OtherPools a={a} timeframe={timeframe} lpReady={lpReady} onCount={setLoadedOthers} dexes={dexes} quotes={quotes} lpVenues={scores} minFees={minFees} /> : null}
        </div>
      ) : null}
    </article>
  );
});
