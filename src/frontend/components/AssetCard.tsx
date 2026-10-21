import { memo, useEffect, useState } from 'react';
import type { AssetDetailResponse, AssetListItem, AssetPoolsResponse, BestLpView, PoolView } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { useApi } from '../hooks/useApi';
import { useLiveExpiry } from '../hooks/useNow';
import { changeClass, formatDate, formatPct, formatPrice, formatUsdCompact, timeAgo } from '../lib/format';
import { isLiveAt } from '../lib/live';
import { Address, Badge, ErrorBanner, Links, TokenIcon } from './common';
import { BestLpCell } from './LpScore';
import { PoolHead, PoolRow } from './PoolRows';
import { Sparkline } from './Sparkline';
import { TransferFeeBadge, TransferFeeText } from './TransferFee';

const STRENGTH_LABEL: Record<string, string> = {
  first_party: 'Issuer source',
  third_party: 'Independent registry',
  heuristic: 'Heuristic',
  manual: 'Manual review',
};

/** Other pools refresh every 10 s while open (the live service refreshes an opened asset every ~15 s). */
const POLL_MS = 10_000;

type PoolSort = 'volume' | 'lp1h' | 'lp24h';

/** Selected-timeframe volume (server order) or a fixed-window LP score, descending; unscored last. */
export function sortPoolsBy(pools: PoolView[], by: PoolSort, timeframe: Timeframe): PoolView[] {
  if (by === 'volume') return pools;
  const score = (p: PoolView) => (by === 'lp1h' ? p.lp1h : p.lp24h)?.score ?? -1;
  return [...pools].sort((a, b) => score(b) - score(a) || (b.volumes[timeframe] ?? -1) - (a.volumes[timeframe] ?? -1));
}

/** "1H LP 97" with the pool it comes from, so the headline score is never ambiguous. */
function LpHead({ label, best, window, ready, transferFee }: { label: string; best: BestLpView | null; window: '1h' | '24h'; ready: boolean; transferFee: AssetListItem['transferFee'] }) {
  return (
    <div className="lp-head">
      <span className="lp-head-label">{label}</span>
      <span className="lp-head-score">
        <BestLpCell best={best} timeframe={window} ready={ready} transferFee={transferFee} />
      </span>
      <span className="lp-head-src" title={best ? `${best.pair ?? ''} · ${best.dexName}` : undefined}>
        {best?.pair ?? ''}
      </span>
    </div>
  );
}

/**
 * The rest of the asset's Meteora pools, loaded on demand (expanded refresh). Opening them also
 * discovers pools newer than the last scheduled discovery, so the loaded count is reported back.
 */
function OtherPools({ a, timeframe, lpReady, onCount }: { a: AssetListItem; timeframe: Timeframe; lpReady: boolean; onCount: (n: number | null) => void }) {
  const res = useApi<AssetPoolsResponse>(`/api/assets/${a.mint}/pools`, { timeframe }, POLL_MS);
  const [sort, setSort] = useState<PoolSort>('volume');
  const data = res.data && res.data.timeframe === timeframe ? res.data : null;
  const count = data ? data.meteora.others.length : null;
  useEffect(() => {
    onCount(count);
    return () => onCount(null);
  }, [count, onCount]);
  const now = useLiveExpiry(data?.pools.map((p) => p.liveAt) ?? []);
  if (res.error && !data) return <ErrorBanner message={res.error} onRetry={res.reload} />;
  if (!data) return <div className="skeleton block small" />;
  const byAddress = new Map(data.pools.map((p) => [p.address, p]));
  const others = sortPoolsBy(
    data.meteora.others.map((x) => byAddress.get(x)).filter((p): p is PoolView => p !== undefined),
    sort,
    timeframe,
  );
  return (
    <div className="other-pools">
      <div className="seg other-sort" role="group" aria-label="Sort other pools">
        <span className="seg-label">Sort</span>
        {(
          [
            ['volume', `${TIMEFRAME_LABEL_SHORT[timeframe]} Volume`],
            ['lp1h', '1H LP'],
            ['lp24h', '24H LP'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} type="button" className={sort === k ? 'active' : ''} aria-pressed={sort === k} onClick={() => setSort(k)}>
            {label}
          </button>
        ))}
      </div>
      {others.map((p) => (
        <PoolRow
          key={p.address}
          pool={p}
          timeframe={timeframe}
          now={now}
          lpReady={lpReady && data.lpReady}
          transferFee={a.transferFee}
          best1h={p.address === a.bestLp1h?.address}
          best24h={p.address === a.bestLp24h?.address}
        />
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
}

/**
 * One token: identity, selected-timeframe market figures, fixed 1H / 24H LP scores,
 * its main Meteora pools, then compact token details. Memoised: re-renders only when
 * its data changes or one of its values reaches the 60 s live limit.
 */
export const AssetCard = memo(function AssetCard({ a, timeframe, lpReady, othersOpen, onToggleOthers }: CardProps) {
  const [verOpen, setVerOpen] = useState(false);
  // Other pools as loaded (null until open); the list's count may trail a pool discovered on opening.
  const [loadedOthers, setLoadedOthers] = useState<number | null>(null);
  const usdc = a.meteora?.usdc ?? null;
  const sol = a.meteora?.sol ?? null;
  const now = useLiveExpiry([a.headlineAt, usdc?.liveAt, sol?.liveAt]);
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const live = isLiveAt(a.headlineAt, now);
  const top = [usdc ? { pool: usdc, role: 'Top USDC' } : null, sol ? { pool: sol, role: 'Top SOL' } : null].filter((x): x is { pool: PoolView; role: string } => x !== null);
  const shown = new Set(top.map((t) => t.pool.address));
  // Where the headline scores come from when it is not one of the visible pools.
  const hidden = [
    a.bestLp1h && !shown.has(a.bestLp1h.address) ? { w: '1H', b: a.bestLp1h } : null,
    a.bestLp24h && !shown.has(a.bestLp24h.address) ? { w: '24H', b: a.bestLp24h } : null,
  ].filter((x): x is { w: string; b: BestLpView } => x !== null);
  const hiddenNote =
    hidden.length === 2 && hidden[0]!.b.address === hidden[1]!.b.address
      ? `Best 1H and 24H scores: ${hidden[0]!.b.pair ?? 'another pool'}, in other pools`
      : hidden.map((h) => `Best ${h.w} score: ${h.b.pair ?? 'another pool'}, in other pools`).join(' · ');
  const otherCount = a.meteora?.otherCount ?? 0;

  return (
    <article className="card" aria-label={`${a.symbol} — ${a.underlyingName ?? a.name}`}>
      <header className="card-head">
        <TokenIcon url={a.logoUrl} symbol={a.symbol} size="lg" />
        <div className="card-id">
          <div className="card-title">
            <span className="symbol">{a.symbol}</span>
            {a.status === 'corroborated' ? (
              <span className="corroborated-mark" title="Verified (independent): exact mint confirmed by sufficient trusted independent evidence; no issuer source">
                ◇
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
        <dl className="card-market">
          <div>
            <dt>Price</dt>
            <dd className="num">{live ? formatPrice(a.priceUsd) : '—'}</dd>
          </div>
          <div>
            <dt>{tf} change</dt>
            <dd className={`num ${live ? changeClass(a.priceChange) : ''}`}>{live ? formatPct(a.priceChange) : '—'}</dd>
          </div>
          <div>
            <dt title={`${tf} token volume across all Solana venues (Jupiter) — not Meteora pool volume`}>{tf} volume</dt>
            <dd className="num strong">{live ? formatUsdCompact(a.volume) : '—'}</dd>
          </div>
          <div>
            <dt>Transfer fee</dt>
            <dd>
              <TransferFeeBadge fee={a.transferFee} />
            </dd>
          </div>
        </dl>
        <div className="card-spark">
          <Sparkline points={a.sparkline} width={96} height={26} />
        </div>
        <div className="card-lp">
          <LpHead label="1H LP" best={a.bestLp1h} window="1h" ready={lpReady} transferFee={a.transferFee} />
          <LpHead label="24H LP" best={a.bestLp24h} window="24h" ready={lpReady} transferFee={a.transferFee} />
        </div>
      </header>

      {a.meteora ? (
        <div className="card-pools" role="table" aria-label={`${a.symbol} Meteora pools`}>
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
                  best1h={t.pool.address === a.bestLp1h?.address}
                  best24h={t.pool.address === a.bestLp24h?.address}
                />
              ))}
            </>
          ) : (
            <p className="muted card-empty">No eligible Meteora USDC or SOL pool for this asset.</p>
          )}
          {otherCount > 0 || hiddenNote ? (
            <div className="card-others">
              {otherCount > 0 ? (
                <button type="button" className="row-toggle" aria-expanded={othersOpen} onClick={() => onToggleOthers(a.mint, !othersOpen)}>
                  <span className="chevron">{othersOpen ? '▾' : '▸'}</span>
                  {othersOpen ? `Hide other pools (${loadedOthers ?? otherCount})` : `View other pools (${otherCount})`}
                </button>
              ) : null}
              {hiddenNote ? <span className="best-note">{hiddenNote}</span> : null}
            </div>
          ) : null}
          {othersOpen && otherCount > 0 ? <OtherPools a={a} timeframe={timeframe} lpReady={lpReady} onCount={setLoadedOthers} /> : null}
        </div>
      ) : null}

      <footer className="card-foot">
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
            <dd>{a.status === 'verified' ? 'Issuer' : a.status === 'corroborated' ? 'Independent' : a.status}</dd>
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
              <Links links={a.links} />
            </dd>
          </div>
        </dl>
        <button type="button" className="row-toggle ver-toggle" aria-expanded={verOpen} onClick={() => setVerOpen((v) => !v)}>
          Verification details <span className="chevron">{verOpen ? '▾' : '›'}</span>
        </button>
      </footer>
      {verOpen ? <Verification mint={a.mint} timeframe={timeframe} /> : null}
    </article>
  );
});
