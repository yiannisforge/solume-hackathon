import type { ReactNode } from 'react';
import { toggleSelection } from '../../shared/venues';
import { Icon } from './Icon';

export interface SegOption<T extends string> {
  value: T;
  label: string;
  title?: string;
  /** Small mark before the label (a venue logo, a quote mark). */
  icon?: ReactNode;
}

interface MultiSegProps<T extends string> {
  /** Group label shown before the buttons ("DEX", "Pool quote"). */
  label: string;
  options: readonly SegOption<T>[];
  selected: readonly T[];
  onChange: (next: T[]) => void;
  className?: string;
}

/**
 * Multi-select segmented control for the scanner's primary filters: every option is an independent toggle
 * (`aria-pressed`), a lit option is selected, and the state IS the selection — three lit DEX buttons mean every
 * DEX, so there is no separate "All". The last selected option cannot be turned off (it stays lit and says so),
 * which keeps the controls and the result in agreement: nothing lit would never mean "everything shown".
 */
export function MultiSeg<T extends string>({ label, options, selected, onChange, className }: MultiSegProps<T>) {
  const order = options.map((o) => o.value);
  const last = selected.length === 1 ? selected[0] : null;
  return (
    <div className={`filter-group ${className ?? ''}`.trim()} role="group" aria-label={label}>
      <span className="ctl-label" aria-hidden="true">
        {label}
      </span>
      <div className="seg-multi">
        {options.map((o) => {
          const on = selected.includes(o.value);
          const pinned = on && last === o.value;
          return (
            <button
              key={o.value}
              type="button"
              className={on ? 'active' : undefined}
              aria-pressed={on}
              aria-disabled={pinned || undefined}
              title={pinned ? `${o.title ?? o.label} — at least one ${label.toLowerCase()} stays selected` : o.title}
              onClick={() => {
                if (pinned) return;
                onChange(toggleSelection(selected, o.value, order));
              }}
            >
              <Icon name="check" size={10} className="seg-check" />
              {o.icon}
              {o.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}
