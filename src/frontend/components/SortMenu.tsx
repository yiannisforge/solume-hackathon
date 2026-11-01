import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { TIMEFRAME_LABEL_SHORT, overallSortKey, parseOverallSort, parseVenueSort, venueSortKey, type SortDirection, type Timeframe, type VenueSortKind } from '../../shared/domain';
import { dexFamilyName } from '../../shared/eligibility';
import { QUOTE_KINDS, TRACKED_FAMILIES, type QuoteKind, type TrackedFamily } from '../../shared/venues';
import { Icon } from './Icon';
import { Popover } from './Popover';

export interface SortOption {
  key: string;
  label: string;
  /** Group heading the option is listed under. */
  group: string;
  /** The direction a fresh selection starts in. */
  naturalDirection: SortDirection;
}

const ASSET_SORTS: readonly { key: string; label: (tf: string) => string; naturalDirection: SortDirection }[] = [
  { key: 'volume', label: (tf) => `${tf} token volume`, naturalDirection: 'desc' },
  { key: 'change', label: (tf) => `${tf} change`, naturalDirection: 'desc' },
  { key: 'price', label: () => 'Price', naturalDirection: 'desc' },
  { key: 'liquidity', label: () => 'Liquidity (TVL)', naturalDirection: 'desc' },
  { key: 'first_seen', label: () => 'Newest', naturalDirection: 'desc' },
  { key: 'symbol', label: () => 'Symbol', naturalDirection: 'asc' },
];

const VENUE_KINDS: readonly { kind: VenueSortKind; label: string }[] = [
  { kind: 'lp', label: 'LP Score' },
  { kind: 'lp_fees', label: 'LP fees' },
  { kind: 'pool_volume', label: 'Pool volume' },
  { kind: 'vol_tvl', label: 'Vol/TVL' },
];

/**
 * The sorts that make sense for the current selection: the asset sorts always; the All-DEXes pool sorts (defined over
 * Meteora + Raydium + Orca: the cross-DEX LP Score ranking, and the highest single pool's LP fees, volume and Vol/TVL)
 * only while all three DEXes are selected; then one group per selected DEX with its four pool sorts for each selected
 * quote, each reading that DEX's own figure.
 */
export function sortOptions(timeframe: Timeframe, dexes: readonly TrackedFamily[], quotes: readonly QuoteKind[]): SortOption[] {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const out: SortOption[] = ASSET_SORTS.map((s) => ({ key: s.key, label: s.label(tf), group: 'Asset', naturalDirection: s.naturalDirection }));
  if (TRACKED_FAMILIES.every((f) => dexes.includes(f))) {
    for (const quote of QUOTE_KINDS.filter((q) => quotes.includes(q))) {
      for (const k of VENUE_KINDS) out.push({ key: overallSortKey({ kind: k.kind, quote }), label: `${quote} ${k.label}`, group: `All DEXes · ${tf}`, naturalDirection: 'desc' });
    }
  }
  for (const family of TRACKED_FAMILIES.filter((f) => dexes.includes(f))) {
    const name = dexFamilyName(family);
    for (const quote of QUOTE_KINDS.filter((q) => quotes.includes(q))) {
      for (const k of VENUE_KINDS) out.push({ key: venueSortKey({ kind: k.kind, quote, family }), label: `${quote} ${k.label}`, group: `${name} pools · ${tf}`, naturalDirection: 'desc' });
    }
  }
  return out;
}

/** The option a (possibly legacy) sort key resolves to among the current options; null when it is not offered. */
export function resolveSort(sort: string, options: readonly SortOption[]): SortOption | null {
  const direct = options.find((o) => o.key === sort);
  if (direct) return direct;
  const vs = parseVenueSort(sort);
  if (vs) return options.find((o) => o.key === venueSortKey(vs)) ?? null;
  return null;
}

/** Human label of a sort key for the trigger (legacy keys included); falls back to the key. */
export function sortLabel(sort: string, timeframe: Timeframe): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const asset = ASSET_SORTS.find((s) => s.key === sort);
  if (asset) return asset.label(tf);
  const overall = parseOverallSort(sort);
  if (overall) return `${tf} Overall ${overall.quote} ${VENUE_KINDS.find((k) => k.kind === overall.kind)?.label ?? overall.kind}`;
  const vs = parseVenueSort(sort);
  if (vs) return `${dexFamilyName(vs.family)} ${vs.quote} ${VENUE_KINDS.find((k) => k.kind === vs.kind)?.label ?? vs.kind}`;
  if (sort === 'vol_tvl') return `${tf} Vol/TVL (Meteora)`;
  if (sort === 'name') return 'Name';
  if (sort === 'pools') return 'Pool count';
  return sort;
}

interface SortMenuProps {
  timeframe: Timeframe;
  dexes: readonly TrackedFamily[];
  quotes: readonly QuoteKind[];
  sort: string;
  direction: SortDirection;
  onChange: (sort: string, direction: SortDirection) => void;
  /** Visual QA only: render open. */
  initialOpen?: boolean;
}

/**
 * Contextual sort: a trigger that states the active sort and direction, opening a listbox grouped by Asset and by
 * selected DEX (its pool sorts per selected quote). Arrow keys move, Enter / Space select, Escape closes; the direction
 * toggle sits beside the active entry and in the trigger. Selecting an option again flips the direction.
 */
export function SortMenu({ timeframe, dexes, quotes, sort, direction, onChange, initialOpen = false }: SortMenuProps) {
  const [open, setOpen] = useState(initialOpen);
  const options = sortOptions(timeframe, dexes, quotes);
  const active = resolveSort(sort, options);
  const activeKey = active?.key ?? sort;
  const [cursor, setCursor] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  // Opening puts the cursor on the active entry (set before the panel renders, so the first focus lands on it).
  const onOpenChange = useCallback(
    (next: boolean) => {
      if (next) setCursor(Math.max(0, options.findIndex((o) => o.key === activeKey)));
      setOpen(next);
    },
    [options, activeKey],
  );
  useEffect(() => {
    if (!open) return;
    listRef.current?.querySelectorAll<HTMLElement>('[role="option"]')[cursor]?.focus();
  }, [open, cursor]);

  const choose = useCallback(
    (o: SortOption) => {
      // Re-selecting the active sort flips its direction; a new sort starts in its natural direction.
      onChange(o.key, o.key === activeKey ? (direction === 'desc' ? 'asc' : 'desc') : o.naturalDirection);
      setOpen(false);
    },
    [onChange, activeKey, direction],
  );
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setCursor((c) => Math.min(options.length - 1, c + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setCursor((c) => Math.max(0, c - 1));
    } else if (e.key === 'Home') {
      e.preventDefault();
      setCursor(0);
    } else if (e.key === 'End') {
      e.preventDefault();
      setCursor(options.length - 1);
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const o = options[cursor];
      if (o) choose(o);
    }
  };

  const groups: { name: string; items: { o: SortOption; index: number }[] }[] = [];
  options.forEach((o, index) => {
    const g = groups.find((x) => x.name === o.group) ?? (groups.push({ name: o.group, items: [] }), groups[groups.length - 1]!);
    g.items.push({ o, index });
  });
  const dirLabel = direction === 'desc' ? 'high to low' : 'low to high';
  const isSet = activeKey !== 'volume' || direction !== 'desc';

  return (
    <Popover
      open={open}
      onOpenChange={onOpenChange}
      role="listbox"
      label="Sort assets"
      className="sort-menu"
      trigger={(attrs) => (
        <button type="button" className={`sort-trigger ${isSet ? 'is-set' : ''}`.trim()} title={`Sorted by ${sortLabel(activeKey, timeframe)}, ${dirLabel}`} {...attrs}>
          <span className="ctl-label" aria-hidden="true">
            Sort
          </span>
          <span className="sort-current">{sortLabel(activeKey, timeframe)}</span>
          <Icon name={direction === 'desc' ? 'arrow-down' : 'arrow-up'} size={12} className="sort-dir" />
          <Icon name="chevron-down" size={12} className="sort-caret" />
        </button>
      )}
    >
      <div className="sort-list" ref={listRef} onKeyDown={onKey}>
        {!active ? <p className="sort-note">The saved sort is not offered for the selected DEXes and quotes; pick one below (token volume applies meanwhile).</p> : null}
        {groups.map((g) => (
          <div key={g.name} className="sort-group" role="group" aria-label={g.name}>
            <div className="sort-group-name" aria-hidden="true">
              {g.name}
            </div>
            {g.items.map(({ o, index }) => {
              const selected = o.key === activeKey;
              return (
                <button
                  key={o.key}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  tabIndex={index === cursor ? 0 : -1}
                  className={`sort-option ${selected ? 'is-selected' : ''}`.trim()}
                  onClick={() => choose(o)}
                  onFocus={() => setCursor(index)}
                >
                  <Icon name="check" size={11} className="sort-check" />
                  <span>{o.label}</span>
                  {selected ? (
                    <span className="sort-option-dir" title={`${dirLabel} (select again to flip)`}>
                      <Icon name={direction === 'desc' ? 'arrow-down' : 'arrow-up'} size={11} />
                      {direction === 'desc' ? 'desc' : 'asc'}
                    </span>
                  ) : null}
                </button>
              );
            })}
          </div>
        ))}
      </div>
    </Popover>
  );
}
