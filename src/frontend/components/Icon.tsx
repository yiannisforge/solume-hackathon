/**
 * Solume's icon set: a handful of 24-grid stroke glyphs rendered inline (no icon font, no
 * emoji, no network). Decorative by default (aria-hidden); a control that shows only an
 * icon carries its own aria-label.
 */
export type IconName =
  | 'chevron-right'
  | 'chevron-down'
  | 'copy'
  | 'check'
  | 'warn'
  | 'heart'
  | 'arrow-up'
  | 'arrow-down'
  | 'search'
  | 'filter'
  | 'x'
  | 'shield'
  | 'diamond'
  | 'external'
  | 'info'
  | 'chart'
  | 'layers'
  | 'pulse'
  | 'globe'
  | 'clock'
  | 'refresh';

const PATHS: Record<IconName, string> = {
  info: 'M12 16v-4m0-4h.01M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z',
  'chevron-right': 'M9 6l6 6-6 6',
  'chevron-down': 'M6 9l6 6 6-6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  check: 'M5 12l5 5L20 7',
  warn: 'M12 3.5L22 20H2zM12 10v4.5M12 17.5v.5',
  heart: 'M12 20.5S4 15.6 4 9.9A4.1 4.1 0 0 1 12 8a4.1 4.1 0 0 1 8 1.9c0 5.7-8 10.6-8 10.6z',
  'arrow-up': 'M12 19V5M6 11l6-6 6 6',
  'arrow-down': 'M12 5v14M6 13l6 6 6-6',
  search: 'M10.5 4a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13zM20 20l-4.5-4.5',
  filter: 'M3 6h18M6.5 12h11M10 18h4',
  x: 'M6 6l12 12M18 6L6 18',
  shield: 'M12 3l8 3v6c0 4.8-3.4 8-8 9-4.6-1-8-4.2-8-9V6zM8.8 12l2.2 2.2 4.4-4.4',
  diamond: 'M12 3l9 9-9 9-9-9z',
  external: 'M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
  chart: 'M4 20V10M10 20V4M16 20v-8M22 20H2',
  layers: 'M12 3l9 5-9 5-9-5zM3 13l9 5 9-5M3 17l9 5 9-5',
  pulse: 'M2 12h4l3-8 4 16 3-8h6',
  globe: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM2 12h20M12 2c3 3.5 3 16.5 0 20M12 2c-3 3.5-3 16.5 0 20',
  clock: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 7v5.5l3.5 2',
  refresh: 'M20 12a8 8 0 1 1-2.6-5.9M20 3.5V9h-5.5',
};

export function Icon({ name, size = 14, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg
      className={className ? `icon ${className}` : 'icon'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
