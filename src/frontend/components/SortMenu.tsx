import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { TIMEFRAME_LABEL_SHORT, poolSortKey, poolSortOf, type SortDirection, type Timeframe, type VenueSortKind } from '../../shared/domain';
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

/** "3 DEXes", "Meteora + Orca", "Orca": the universe the pool metrics rank, named by the selected DEX buttons. */
export function scopeText(dexes: readonly TrackedFamily[]): string {
  const selected = TRACKED_FAMILIES.filter((f) => dexes.includes(f));
  return selected.length === TRACKED_FAMILIES.length ? `${selected.length} DEXes` : selected.map(dexFamilyName).join(' + ');
}

/**
 * The sorts for the current selection: the asset sorts, then ONE pool-metrics group for the selected timeframe — the
 * four pool metrics for each selected quote. The selected DEX buttons are the universe (no per-DEX groups): LP Score
 * is the BEST pool's own venue score (the highest among the selected DEXes; a single DEX is its venue score), LP fees /
 * Pool volume / Vol/TVL are the highest single pool among them.
 */
export function sortOptions(timeframe: Timeframe, dexes: readonly TrackedFamily[], quotes: readonly QuoteKind[]): SortOption[] {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const out: SortOption[] = ASSET_SORTS.map((s) => ({ key: s.key, label: s.label(tf), group: 'Asset', naturalDirection: s.naturalDirection }));
  const group = `Pool metrics · ${tf} · ${scopeText(dexes)}`;
  for (const quote of QUOTE_KINDS.filter((q) => quotes.includes(q))) {
    for (const k of VENUE_KINDS) out.push({ key: poolSortKey({ kind: k.kind, quote }), label: `${quote} ${k.label}`, group, naturalDirection: 'desc' });
  }
  return out;
}

/**
 * The option a sort key resolves to among the current options; null when it is not offered. Every pool sort — the
 * current `lp:usdc`, the earlier All-DEXes `lp:usdc:overall` and the one-DEX keys (`lp:usdc:raydium`, `lp_usdc`) —
 * resolves to the same metric and quote over the selected DEXes, so changing the DEX selection keeps the sort.
 */
export function resolveSort(sort: string, options: readonly SortOption[]): SortOption | null {
  const direct = options.find((o) => o.key === sort);
  if (direct) return direct;
  const ps = poolSortOf(sort);
  return ps ? (options.find((o) => o.key === poolSortKey(ps)) ?? null) : null;
}

/** Human label of a sort key for the trigger ("5M USDC LP Score"; the DEX buttons beside it give the scope); falls back to the key. */
export function sortLabel(sort: string, timeframe: Timeframe): string {
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const asset = ASSET_SORTS.find((s) => s.key === sort);
  if (asset) return asset.label(tf);
  const ps = poolSortOf(sort);
  if (ps) return `${tf} ${ps.quote} ${VENUE_KINDS.find((k) => k.kind === ps.kind)?.label ?? ps.kind}`;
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
 * Contextual sort: a trigger that states the active sort and direction, opening a listbox overlay grouped by Asset and
 * Pool metrics (per selected quote, over the selected DEXes). Arrow keys move, Enter / Space select, Escape closes; the direction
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
        {!active ? <p className="sort-note">The saved sort is not offered for the selected quotes; pick one below (token volume applies meanwhile).</p> : null}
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
