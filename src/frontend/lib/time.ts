/** Zone-aware clock labels for the market strip and the underlying section (Intl handles DST). */

const clocks = new Map<string, Intl.DateTimeFormat>();
function clock(timeZone: string): Intl.DateTimeFormat {
  let f = clocks.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clocks.set(timeZone, f);
  }
  return f;
}

/** "10:13" local time in a zone. */
export function localClock(t: number, timeZone: string): string {
  try {
    return clock(timeZone).format(new Date(t)).replace(/^24/, '00');
  } catch {
    return '—';
  }
}

/** "Fri 16:00 ET" for an instant (New York weekday and time). */
export function etStamp(t: number): string {
  try {
    const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).map((p) => [p.type, p.value]));
    return `${parts['weekday']} ${(parts['hour'] ?? '00').replace(/^24$/, '00')}:${parts['minute']} ET`;
  } catch {
    return '—';
  }
}

/** "8s" / "4m" / "2h": compact age for source lines. */
export function compactAge(t: number, now: number): string {
  const s = Math.max(0, Math.floor((now - t) / 1000));
  if (s < 90) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 90) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
