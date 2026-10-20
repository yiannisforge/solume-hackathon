/** Number / time formatting for a dense screener. */

export function formatUsdCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs === 0) return '$0';
  if (abs < 1) return '<$1';
  if (abs < 10_000) return `${sign}$${Math.round(abs).toLocaleString('en-US')}`;
  if (abs < 1_000_000) return `${sign}$${(abs / 1_000).toFixed(abs < 100_000 ? 1 : 0)}k`;
  if (abs < 1_000_000_000) return `${sign}$${(abs / 1_000_000).toFixed(abs < 10_000_000 ? 2 : 1)}m`;
  return `${sign}$${(abs / 1_000_000_000).toFixed(2)}b`;
}

export function formatPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v >= 1) return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (v >= 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toPrecision(3)}`;
}

export function formatPct(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const s = Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2);
  return `${v > 0 ? '+' : ''}${s}%`;
}

export function changeClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || Math.abs(v) < 0.005) return 'flat';
  return v > 0 ? 'up' : 'down';
}

export function timeAgo(ts: number | null | undefined, now = Date.now()): string {
  if (ts === null || ts === undefined) return '—';
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 45) return 'just now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

export function formatDate(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return '—';
  return new Date(ts).toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatTime(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return '—';
  return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}

export function shortAddress(a: string, head = 4, tail = 4): string {
  return a.length <= head + tail + 1 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`;
}

/** Only allow https links built by our API. */
export function safeHref(url: string | null | undefined): string | undefined {
  return url && /^https:\/\/[^\s]+$/.test(url) ? url : undefined;
}

/**
 * Precise age for freshness labels: "43s ago", "1m 37s ago" (seconds kept below
 * 5 min, where Live / Delayed / Stale are decided), then "12m ago", "2h ago".
 */
export function ageLabel(ts: number | null | undefined, now = Date.now()): string {
  if (ts === null || ts === undefined) return '—';
  const s = Math.max(0, Math.floor((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 5) return `${m}m ${String(s % 60).padStart(2, '0')}s ago`;
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}
