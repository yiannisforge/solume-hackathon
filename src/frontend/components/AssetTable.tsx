import { Fragment, useState } from 'react';
import type { AssetListItem, VolumeSplitView } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type AssetSortField, type SortDirection, type Timeframe } from '../../shared/domain';
import { useNow } from '../hooks/useNow';
import { changeClass, formatPct, formatPrice, formatUsdCompact } from '../lib/format';
import { isLiveAt } from '../lib/live';
import { AssetExpansion } from './AssetExpansion';
import { Badge, SkeletonRows, TokenIcon } from './common';
import { Sparkline } from './Sparkline';
import { TransferFeeBadge } from './TransferFee';
import { BestLpCell } from './LpScore';

interface Props {
  items: AssetListItem[];
  timeframe: Timeframe;
  sort: AssetSortField;
  direction: SortDirection;
  onSort?: (field: AssetSortField) => void;
  loading?: boolean;
  /** LP scores ranked (false while the scoring universe warms up). */
  lpReady?: boolean;
  /** Controlled expansion (e.g. from the URL); uncontrolled when omitted. */
  expanded?: string | null;
  onToggle?: (mint: string | null) => void;
}

const COLS = 11;

const pct = (share: number) => `${Math.round(share * 100)}%`;

/** A split is shown only while every pool value behind it is ≤ 60 s old. */
function liveSplit(split: VolumeSplitView | null, now: number): VolumeSplitView | null {
  if (!split) return null;
  if (split.status === 'ok' && !isLiveAt(split.asOf, now)) return { ...split, status: 'unavailable', reason: 'Pool data refreshing', refreshing: true };
  return split;
}

function splitTitle(split: VolumeSplitView, tf: string): string {
  if (split.status !== 'ok') return `Volume split unavailable: ${split.reason ?? 'no data'}`;
  const parts = split.shares.map((s) => `${s.name} ${pct(s.share)}`).join(' · ');
  const unmeasured = split.unmeasured.length > 0 ? `\nOther eligible DEXes not measured: ${split.unmeasured.join(', ')} (shares are of measured volume, not complete market share)` : '';
  return `Measured volume: share of live ${tf} eligible SOL/USDC pool volume (${formatUsdCompact(split.total)}): ${parts}${unmeasured}`;
}

export function MeteoraShareCell({ split, tf }: { split: VolumeSplitView | null; tf: string }) {
  if (!split) return <span className="muted">—</span>;
  if (split.status !== 'ok') {
    return (
      <span className="muted" title={splitTitle(split, tf)}>
        —
      </span>
    );
  }
  const share = split.meteoraShare ?? 0;
  return (
    <span className="share" title={splitTitle(split, tf)}>
      <span className="share-bar" aria-hidden="true">
        <span style={{ width: `${Math.round(share * 100)}%` }} />
      </span>
      <span className="tabular">{pct(share)}</span>
    </span>
  );
}

export function TopDexCell({ split, tf }: { split: VolumeSplitView | null; tf: string }) {
  if (!split || split.status !== 'ok' || !split.top) {
    return (
      <span className="muted" title={split ? splitTitle(split, tf) : undefined}>
        —
      </span>
    );
  }
  return (
    <span className={`top-dex ${split.top.family === 'meteora' ? 'is-meteora' : ''}`} title={splitTitle(split, tf)}>
      {split.top.name} <span className="muted tabular">{pct(split.top.share)}</span>
    </span>
  );
}

function SortHeader({ field, label, props, className, title }: { field: AssetSortField; label: string; props: Props; className?: string; title?: string }) {
  const active = props.sort === field;
  const arrow = active ? (props.direction === 'desc' ? '↓' : '↑') : '';
  if (!props.onSort)
    return (
      <th className={className} title={title}>
        {label}
      </th>
    );
  return (
    <th className={`${className ?? ''} sortable ${active ? 'sorted' : ''}`} aria-sort={active ? (props.direction === 'desc' ? 'descending' : 'ascending') : 'none'} title={title}>
      <button type="button" onClick={() => props.onSort?.(field)}>
        {label} <span className="arrow">{arrow}</span>
      </button>
    </th>
  );
}

export function AssetTable(props: Props) {
  const { items, timeframe, loading } = props;
  const [localExpanded, setLocalExpanded] = useState<string | null>(null);
  const expanded = props.expanded !== undefined ? props.expanded : localExpanded;
  const setExpanded = props.onToggle ?? setLocalExpanded;
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  // Re-render every second so a value is hidden the moment it passes 60 s.
  const now = useNow(1_000);

  return (
    <div className="table-scroll main">
      <table className="asset-table">
        <thead>
          <tr>
            <SortHeader field="symbol" label="Token" props={props} />
            <th className="hide-md">Issuer</th>
            <th className="hide-md">Type</th>
            <SortHeader field="price" label="Price" props={props} className="num" />
            <SortHeader field="change" label="Change" props={props} className="num" title={`Price change over ${tf}`} />
            <SortHeader field="volume" label="Volume" props={props} className="num" title={`${tf} token volume across all venues (Jupiter)`} />
            <th className="num" title={`Meteora's share of live ${tf} eligible SOL/USDC pool volume`}>
              Meteora share
            </th>
            <th className="hide-sm" title={`DEX with the most live ${tf} eligible SOL/USDC pool volume`}>
              Top DEX
            </th>
            <SortHeader
              field="best_lp"
              label="Best LP"
              props={props}
              className="num"
              title={`Highest ${tf} LP Opportunity Score among the asset's eligible pools (relative to every scoreable Solume pool; not a profitability estimate)`}
            />
            <th className="num" title="Token-2022 transfer fee read from the mint account">
              Transfer fee
            </th>
            <th className="hide-sm">Trend</th>
          </tr>
        </thead>
        <tbody>
          {loading && items.length === 0 ? <SkeletonRows cols={COLS} /> : null}
          {items.map((a) => {
            const open = expanded === a.mint;
            const live = isLiveAt(a.headlineAt, now);
            const split = liveSplit(a.split, now);
            return (
              <Fragment key={a.mint}>
                <tr
                  className={`asset-row ${open ? 'open' : ''}`}
                  onClick={() => setExpanded(open ? null : a.mint)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setExpanded(open ? null : a.mint);
                    }
                  }}
                  tabIndex={0}
                  aria-expanded={open}
                >
                  <td>
                    <div className="token-cell">
                      <span className="chevron">{open ? '▾' : '▸'}</span>
                      <TokenIcon url={a.logoUrl} symbol={a.symbol} />
                      <span className="token-text">
                        <span className="symbol">
                          {a.symbol}
                          {a.status === 'corroborated' ? (
                            <span className="corroborated-mark" title="Verified (independent): exact mint confirmed by sufficient trusted independent evidence; no issuer source">
                              ◇
                            </span>
                          ) : null}
                        </span>
                        <span className="token-name" title={a.name}>
                          {a.underlyingName ?? a.name}
                        </span>
                      </span>
                      {a.isNew ? (
                        <Badge>NEW ASSET</Badge>
                      ) : a.hasNewPool ? (
                        <Badge tone="muted" title="First eligible pool for this asset on a DEX, in the last 24 h">
                          NEW POOL
                        </Badge>
                      ) : null}
                    </div>
                  </td>
                  <td className="hide-md muted nowrap">{a.issuer ?? '—'}</td>
                  <td className="hide-md muted nowrap">{ASSET_TYPE_LABELS[a.assetType]}</td>
                  <td className="num">{live ? formatPrice(a.priceUsd) : '—'}</td>
                  <td className={`num ${live ? changeClass(a.priceChange) : ''}`}>{live ? formatPct(a.priceChange) : '—'}</td>
                  <td className="num strong">{live ? formatUsdCompact(a.volume) : '—'}</td>
                  <td className="num">
                    <MeteoraShareCell split={split} tf={tf} />
                  </td>
                  <td className="hide-sm nowrap">
                    <TopDexCell split={split} tf={tf} />
                  </td>
                  <td className="num nowrap">
                    <BestLpCell best={a.bestLp} timeframe={timeframe} ready={props.lpReady ?? true} transferFee={a.transferFee} />
                  </td>
                  <td className="num">
                    <TransferFeeBadge fee={a.transferFee} />
                  </td>
                  <td className="hide-sm">
                    <Sparkline points={a.sparkline} />
                  </td>
                </tr>
                {open ? (
                  <tr className="expansion-row">
                    <td colSpan={COLS}>
                      <div className="show-sm mobile-meta">
                        <span>{a.underlyingName ?? a.name}</span>
                        <span>{a.issuer ?? '—'}</span>
                        <span>{ASSET_TYPE_LABELS[a.assetType]}</span>
                        <TopDexCell split={split} tf={tf} />
                      </div>
                      <AssetExpansion mint={a.mint} timeframe={timeframe} />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
