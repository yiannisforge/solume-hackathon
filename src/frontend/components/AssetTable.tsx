import { Fragment, useState } from 'react';
import type { AssetListItem, DexVolume } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, type AssetSortField, type SortDirection, type Timeframe } from '../../shared/domain';
import { changeClass, formatPct, formatPrice, formatUsdCompact, timeAgo } from '../lib/format';
import { AssetExpansion } from './AssetExpansion';
import { Badge, SkeletonRows, TokenIcon } from './common';
import { Sparkline } from './Sparkline';
import { TIMEFRAME_SHORT } from './TimeframeSelect';
import { TransferFeeBadge } from './TransferFee';

interface Props {
  items: AssetListItem[];
  timeframe: Timeframe;
  sort: AssetSortField;
  direction: SortDirection;
  onSort?: (field: AssetSortField) => void;
  loading?: boolean;
  /** Controlled expansion (e.g. from the URL); uncontrolled when omitted. */
  expanded?: string | null;
  onToggle?: (mint: string | null) => void;
  /** DEX breakdown to show for an asset (server data merged with live browser data). */
  dexesFor?: (asset: AssetListItem) => DexVolume[];
  /** Whether live browser pool data reveals a new eligible pool for the asset. */
  hasLiveNewPool?: (asset: AssetListItem) => boolean;
}

const COLS = 9;

function Markets({ asset, dexes }: { asset: AssetListItem; dexes: DexVolume[] }) {
  if (dexes.length === 0) return <span className="muted">{asset.poolCount === 0 ? 'No SOL/USDC pool' : '—'}</span>;
  const shown = dexes.slice(0, 3);
  const more = dexes.length - shown.length;
  return (
    <span className="dex-summary" title={dexes.map((d) => `${d.dexName}: ${d.poolCount} pool${d.poolCount === 1 ? '' : 's'}`).join(' · ')}>
      {shown.map((d, i) => (
        <span key={d.dexId} className="dex-chip">
          {i > 0 ? <span className="sep">·</span> : null}
          {d.dexName}
        </span>
      ))}
      {more > 0 ? <span className="muted"> +{more}</span> : null}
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
  const tf = TIMEFRAME_SHORT[timeframe];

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
            <SortHeader
              field="volume"
              label="Volume"
              props={props}
              className="num"
              title={`${tf} token volume across all venues (Jupiter). Pool rows show individual SOL/USDC markets and need not add up to it.`}
            />
            <SortHeader field="pools" label="Markets" props={props} className="hide-sm" title="DEXes with eligible SOL/USDC pools" />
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
            const dexes = props.dexesFor ? props.dexesFor(a) : a.dexes;
            const newPool = a.hasNewPool || (props.hasLiveNewPool?.(a) ?? false);
            return (
              <Fragment key={a.mint}>
                <tr
                  className={`asset-row ${open ? 'open' : ''} ${a.stale ? 'stale' : ''}`}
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
                            <span className="corroborated-mark" title="Corroborated by independent registries (no issuer source)">
                              ◇
                            </span>
                          ) : null}
                        </span>
                        <span className="token-name" title={a.name}>
                          {a.underlyingName ?? a.name}
                        </span>
                      </span>
                      {a.isNew ? <Badge>NEW ASSET</Badge> : newPool ? <Badge tone="muted">NEW POOL</Badge> : null}
                    </div>
                  </td>
                  <td className="hide-md muted nowrap">{a.issuer ?? '—'}</td>
                  <td className="hide-md muted nowrap">{ASSET_TYPE_LABELS[a.assetType]}</td>
                  <td className="num">{formatPrice(a.priceUsd)}</td>
                  <td className={`num ${changeClass(a.priceChange)}`}>{formatPct(a.priceChange)}</td>
                  <td className="num strong">
                    {formatUsdCompact(a.volume)}
                    {a.stale ? (
                      <span className="stale-dot" title={`Token data last updated ${timeAgo(a.headlineAsOf)}`}>
                        •
                      </span>
                    ) : null}
                  </td>
                  <td className="hide-sm">
                    <Markets asset={a} dexes={dexes} />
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
                        <Markets asset={a} dexes={dexes} />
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
