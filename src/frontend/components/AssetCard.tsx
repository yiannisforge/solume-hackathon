import { memo, useEffect, useState } from 'react';
import type { AssetDetailResponse, AssetListItem, AssetPoolsResponse, BestLpView, PoolView } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { type DexFilter } from '../../shared/venues';
import { dexFamilyName } from '../../shared/eligibility';
import { useApi } from '../hooks/useApi';
import { useLiveExpiry } from '../hooks/useNow';
import { changeClass, formatDate, formatPct, formatPrice, formatUsdCompact, timeAgo } from '../lib/format';
import { isLiveAt } from '../lib/live';
import { Address, Badge, ErrorBanner, Links, TokenIcon } from './common';
import { Icon } from './Icon';
import { BestLpCell, ScoreMeter, lpWindowText } from './LpScore';
import { LpVenues } from './LpVenues';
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

/** Venues of a card or pools response, narrowed by the DEX filter (filters displayed pools, never assets). */
export function filterVenues<V extends { family: string }>(venues: readonly V[], dex: DexFilter): V[] {
  return dex === 'all' ? [...venues] : venues.filter((v) => v.family === dex);
}

const hhmm = (unixS: number) => new Date(unixS * 1000).toISOString().slice(11, 16);

type Quote = 'SOL' | 'USDC';

/** Which of the asset's two quote scores a pool supplies (a pool has one quote, so at most one). */
function bestQuoteOf(a: Pick<AssetListItem, 'bestLpSol' | 'bestLpUsdc'>, address: string): Quote | null {
  if (a.bestLpSol?.address === address) return 'SOL';
  if (a.bestLpUsdc?.address === address) return 'USDC';
  return null;
}

/**
 * "1H SOL LP SCORE 97" with the pool it comes from, so the headline score is never ambiguous: the asset's
 * best pool of that quote (SOL or USDC), independently of the other quote. At 5M the box also names the
 * complete 5-minute interval the score measures, since that is not a rolling window.
 */
function LpHead({ best, quote, timeframe, ready, transferFee }: { best: BestLpView | null; quote: Quote; timeframe: Timeframe; ready: boolean; transferFee: AssetListItem['transferFee'] }) {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const w = best?.lp.window ?? null;
  return (
    <div
      className="lp-head"
      title={`${tf} ${quote} LP Score (Meteora): the asset's best ${quote}-quoted Meteora pool for the selected timeframe, ranked against every scoreable Meteora pool (independent of the other quote; Raydium and Orca have their own scores below). ${best ? lpWindowText(best.lp, timeframe) : ''}`.trim()}
    >
      <span className="lp-head-label">
        {/* Quote identifier only (self-hosted): the Solana mark in a black circle, or the USDC logo. */}
        <img className="lp-head-quote" src={quote === 'SOL' ? '/icons/quote-sol.svg' : '/icons/quote-usdc.svg'} alt={quote} title={quote} width={13} height={13} decoding="async" />
        {tf} {quote} LP Score
      </span>
      <span className="lp-head-score">
        <BestLpCell best={best} timeframe={timeframe} ready={ready} transferFee={transferFee} />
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
 * The rest of the asset's Meteora pools, loaded on demand (expanded refresh). Opening them also
 * discovers pools newer than the last scheduled discovery, so the loaded count is reported back.
 */
function OtherPools({ a, timeframe, lpReady, onCount, dex }: { a: AssetListItem; timeframe: Timeframe; lpReady: boolean; onCount: (n: number | null) => void; dex: DexFilter }) {
  const res = useApi<AssetPoolsResponse>(`/api/assets/${a.mint}/pools`, { timeframe }, POLL_MS);
  const [sort, setSort] = useState<PoolSort>('volume');
  const data = res.data && res.data.timeframe === timeframe ? res.data : null;
  // Per tracked venue (DEX filter applied): everything but each venue's top USDC / SOL pool.
  const otherAddresses = data ? (data.venues?.length ? filterVenues(data.venues, dex).flatMap((v) => v.others) : data.meteora.others) : null;
  const count = otherAddresses ? otherAddresses.length : null;
  useEffect(() => {
    onCount(count);
    return () => onCount(null);
  }, [count, onCount]);
  const now = useLiveExpiry(data?.pools.map((p) => p.liveAt) ?? []);
  if (res.error && !data) return <ErrorBanner message={res.error} onRetry={res.reload} />;
  if (!data) return <div className="skeleton block small" />;
  const byAddress = new Map(data.pools.map((p) => [p.address, p]));
  const others = sortPoolsBy(
    (otherAddresses ?? []).map((x) => byAddress.get(x)).filter((p): p is PoolView => p !== undefined),
    sort,
    timeframe,
  );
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
        <PoolRow key={p.address} pool={p} timeframe={timeframe} now={now} lpReady={lpReady && data.lpReady} transferFee={a.transferFee} bestQuote={bestQuoteOf(a, p.address)} />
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
  /** Which tracked DEX's pools to show (all | meteora | raydium | orca); never filters assets. */
  dex?: DexFilter;
}

/**
 * One token: identity, selected-timeframe market figures and price trend, the two
 * selected-timeframe LP Scores (SOL / USDC), compact token details, then its main Meteora pools.
 * Memoised: re-renders only when its data changes or one of its values reaches the
 * 60 s live limit — a refresh in flight never blanks a still-valid value.
 */
export const AssetCard = memo(function AssetCard({ a, timeframe, lpReady, othersOpen, onToggleOthers, dex = 'all' }: CardProps) {
  const [verOpen, setVerOpen] = useState(false);
  // Other pools as loaded (null until open); the list's count may trail a pool discovered on opening.
  const [loadedOthers, setLoadedOthers] = useState<number | null>(null);
  // Tracked venues (Meteora, Raydium, Orca) narrowed by the DEX filter; older responses without venues fall back to the Meteora pair.
  const allVenues = a.venues ?? [];
  const venues = filterVenues(allVenues, dex);
  const usdc = a.meteora?.usdc ?? null;
  const sol = a.meteora?.sol ?? null;
  const topRows = allVenues.length > 0 ? venues.flatMap((v) => [v.usdc ? { pool: v.usdc, role: 'Top USDC' } : null, v.sol ? { pool: v.sol, role: 'Top SOL' } : null]) : [usdc ? { pool: usdc, role: 'Top USDC' } : null, sol ? { pool: sol, role: 'Top SOL' } : null];
  const top = topRows.filter((x): x is { pool: PoolView; role: string } => x !== null);
  const now = useLiveExpiry([a.headlineAt, ...top.map((t) => t.pool.liveAt)]);
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const live = isLiveAt(a.headlineAt, now);
  const change = live ? changeClass(a.priceChange) : 'flat';
  const shown = new Set(top.map((t) => t.pool.address));
  // Where a headline score comes from when its pool is not one of the visible pools.
  const hiddenNote =
    (
      [
        ['SOL', a.bestLpSol],
        ['USDC', a.bestLpUsdc],
      ] as const
    )
      .filter(([, b]) => b && !shown.has(b.address))
      .map(([q, b]) => `Best ${tf} ${q} LP Score: ${[b!.pair ?? 'another pool', b!.info].filter(Boolean).join(' · ')}, in other pools`)
      .join(' · ') || null;
  const otherCount = allVenues.length > 0 ? venues.reduce((s, v) => s + v.otherCount, 0) : (a.meteora?.otherCount ?? 0);
  const dexLabel = dex === 'all' ? 'Meteora / Raydium / Orca' : dexFamilyName(dex);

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
        <div className="card-lp">
          <LpHead best={a.bestLpSol} quote="SOL" timeframe={timeframe} ready={lpReady} transferFee={a.transferFee} />
          <LpHead best={a.bestLpUsdc} quote="USDC" timeframe={timeframe} ready={lpReady} transferFee={a.transferFee} />
          {/* Per-venue best scores (Meteora, Raydium, Orca), each within its own DEX; only when more than one venue is scored. */}
          {(a.lpVenues ?? []).length > 1 ? <LpVenues venues={a.lpVenues} timeframe={timeframe} transferFee={a.transferFee} /> : null}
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

      {a.meteora || allVenues.length > 0 ? (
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
                  bestQuote={bestQuoteOf(a, t.pool.address)}
                />
              ))}
            </>
          ) : (
            <p className="muted card-empty">No eligible {dexLabel} USDC or SOL pool for this asset.</p>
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
          {othersOpen && otherCount > 0 ? <OtherPools a={a} timeframe={timeframe} lpReady={lpReady} onCount={setLoadedOthers} dex={dex} /> : null}
        </div>
      ) : null}
    </article>
  );
});
