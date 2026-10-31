import { useState } from 'react';
import type { FiltersResponse } from '../../shared/api-types';
import { ASSET_TYPE_LABELS, TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import { Icon } from './Icon';
import { Popover } from './Popover';

/** Minimum LP fees steps (USD); 0 = any. The URL value is one of these, anything else reads as any. */
export const MIN_FEES_STEPS = [1, 5, 10, 25, 50, 100] as const;
export function parseMinFees(value: string | null): number {
  const n = Number(value);
  return (MIN_FEES_STEPS as readonly number[]).includes(n) ? n : 0;
}

export interface FilterValues {
  type: string;
  issuer: string;
  status: string;
  fee: 'all' | 'none' | 'bearing';
  minFees: number;
  newOnly: boolean;
  includeAll: boolean;
}

/** How many secondary filters are away from their default (the badge on the trigger). */
export function activeFilterCount(v: FilterValues): number {
  return [v.type, v.issuer, v.status, v.fee !== 'all', v.minFees > 0, v.newOnly, v.includeAll].filter(Boolean).length;
}

interface FiltersPanelProps {
  timeframe: Timeframe;
  values: FilterValues;
  options: FiltersResponse | undefined;
  /** Live result count for the current state (null while loading). */
  resultCount: number | null;
  onChange: (patch: Partial<FilterValues>) => void;
  onClear: () => void;
  /** Visual QA only: render open. */
  initialOpen?: boolean;
}

function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly { value: T; label: string; title?: string }[]; onChange: (v: T) => void }) {
  return (
    <div className="fp-row" role="group" aria-label={label}>
      <span className="fp-label">{label}</span>
      <div className="seg fp-seg">
        {options.map((o) => (
          <button key={o.value} type="button" className={o.value === value ? 'active' : ''} aria-pressed={o.value === value} title={o.title} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Secondary filters behind one FILTERS control: a popover beside the trigger on wide screens, a bottom sheet on
 * phones. Small option sets are segments (the scanner's own control language); issuers are a searchable list. The
 * live result count and a Clear action sit in the panel, and the trigger badge says how many filters are set.
 */
export function FiltersPanel({ timeframe, values, options, resultCount, onChange, onClear, initialOpen = false }: FiltersPanelProps) {
  const [open, setOpen] = useState(initialOpen);
  const [issuerQuery, setIssuerQuery] = useState('');
  const tf = TIMEFRAME_LABEL_SHORT[timeframe];
  const count = activeFilterCount(values);
  const issuers = (options?.issuers ?? []).filter((i) => !issuerQuery || i.name.toLowerCase().includes(issuerQuery.toLowerCase()));
  return (
    <Popover
      open={open}
      onOpenChange={setOpen}
      role="dialog"
      label="Filters"
      align="right"
      className="filters-menu"
      trigger={(attrs) => (
        <button type="button" className={`filters-trigger ${count > 0 ? 'is-set' : ''}`.trim()} {...attrs}>
          <Icon name="filter" size={13} />
          Filters
          {count > 0 ? <span className="count">{count}</span> : null}
        </button>
      )}
    >
      <div className="fp">
        <div className="fp-head">
          <span className="fp-title">Filters</span>
          <span className="fp-count" aria-live="polite">
            {resultCount === null ? '…' : `${resultCount} ${resultCount === 1 ? 'asset' : 'assets'}`}
          </span>
          <button type="button" className="fp-close" aria-label="Close filters" onClick={() => setOpen(false)}>
            <Icon name="x" size={14} />
          </button>
        </div>
        <Seg
          label="Verification"
          value={values.status || 'all'}
          options={[
            { value: 'all', label: 'All verified' },
            { value: 'verified', label: 'Issuer', title: 'Verified by the issuer' },
            { value: 'corroborated', label: 'Independent', title: 'Verified by independent evidence' },
          ]}
          onChange={(v) => onChange({ status: v === 'all' ? '' : v })}
        />
        <Seg
          label="Transfer fee"
          value={values.fee}
          options={[
            { value: 'all', label: 'Any' },
            { value: 'none', label: 'None' },
            { value: 'bearing', label: 'Fee-bearing', title: 'Token-2022 transfer fee on every transfer' },
          ]}
          onChange={(v) => onChange({ fee: v })}
        />
        <Seg
          label={`Min LP fees · ${tf}`}
          value={String(values.minFees)}
          options={[{ value: '0', label: 'Any' }, ...MIN_FEES_STEPS.map((v) => ({ value: String(v), label: `$${v}` }))]}
          onChange={(v) => onChange({ minFees: Number(v) })}
        />
        <p className="fp-help">At least one pool on the selected DEXes and quotes must show this much LP-attributable {tf} fees. Unavailable fees never count; nothing is estimated to meet it.</p>
        <div className="fp-row">
          <label className="fp-label" htmlFor="fp-type">
            Asset type
          </label>
          <select id="fp-type" value={values.type} onChange={(e) => onChange({ type: e.target.value })}>
            <option value="">All types</option>
            {(options?.assetTypes ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {ASSET_TYPE_LABELS[t.id]} ({t.count})
              </option>
            ))}
          </select>
        </div>
        <div className="fp-row fp-issuer" role="group" aria-label="Issuer">
          <span className="fp-label">Issuer</span>
          <div className="fp-issuer-box">
            <input type="search" placeholder="Find issuer" value={issuerQuery} onChange={(e) => setIssuerQuery(e.target.value)} aria-label="Find issuer" />
            <div className="fp-issuer-list" role="listbox" aria-label="Issuers">
              <button type="button" role="option" aria-selected={values.issuer === ''} className={values.issuer === '' ? 'is-selected' : ''} onClick={() => onChange({ issuer: '' })}>
                <Icon name="check" size={11} className="sort-check" />
                All issuers
              </button>
              {issuers.map((i) => (
                <button key={i.id} type="button" role="option" aria-selected={values.issuer === i.id} className={values.issuer === i.id ? 'is-selected' : ''} onClick={() => onChange({ issuer: i.id })}>
                  <Icon name="check" size={11} className="sort-check" />
                  <span>{i.name}</span>
                  <span className="muted">{i.count}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
        <div className="fp-row fp-toggles">
          <label className={`toggle ${values.newOnly ? 'is-set' : ''}`}>
            <input type="checkbox" checked={values.newOnly} onChange={(e) => onChange({ newOnly: e.target.checked })} />
            New assets and pools only
          </label>
          <label className={`toggle ${values.includeAll ? 'is-set' : ''}`} title="Also list verified assets that currently have no pool matching the selected DEXes, quotes and fee floor.">
            <input type="checkbox" checked={values.includeAll} onChange={(e) => onChange({ includeAll: e.target.checked })} />
            Show assets with no matching pool
          </label>
        </div>
        <div className="fp-foot">
          <button type="button" className="clear-btn" onClick={onClear} disabled={count === 0}>
            <Icon name="x" size={12} />
            Clear filters
          </button>
          <button type="button" className="link-button fp-done" onClick={() => setOpen(false)}>
            Done
          </button>
        </div>
      </div>
    </Popover>
  );
}
