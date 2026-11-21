import { useEffect, useRef, useState } from 'react';
import type { MarketStatusResponse, MarketStatusView } from '../../shared/underlying';
import { useApi } from '../hooks/useApi';
import { useNow } from '../hooks/useNow';
import { localClock } from '../lib/time';

/** The strip re-reads market status every 30 s; the clocks tick locally in between. */
const POLL_MS = 30_000;

function phaseClass(m: MarketStatusView): string {
  if (m.phase === 'open') return 'is-open';
  if (m.phase === 'closed' || m.phase === 'unknown') return 'is-closed';
  return 'is-extended';
}

function marketTitle(m: MarketStatusView): string {
  const source = m.source === 'alpaca' ? 'Alpaca trading calendar' : m.source === 'calendar' ? 'Solume exchange calendar' : 'calendar unavailable';
  const next = m.nextChangeAt ? ` · next change ${new Date(m.nextChangeAt).toISOString().slice(11, 16)} UTC` : '';
  return `${m.exchange} (${m.timeZone}): ${m.phaseLabel}${m.note ? ` · ${m.note}` : ''}${next} · ${source}`;
}

/** Scrolling speed of the ticker when the markets do not fit on one line (CSS pixels per second: slow, readable). */
const TICKER_PX_PER_S = 36;

function MarketItems({ markets, now, hidden }: { markets: MarketStatusView[]; now: number; hidden?: boolean }) {
  return (
    <>
      {markets.map((m) => (
        <span key={m.id} role={hidden ? undefined : 'listitem'} className={`mkt ${phaseClass(m)}`} title={hidden ? undefined : marketTitle(m)}>
          <span className="mkt-city">{m.city}</span>
          <span className="mkt-time num">{localClock(now, m.timeZone)}</span>
          <span className="mkt-dot" aria-hidden="true" />
          <span className="mkt-phase">{m.phaseLabel}</span>
        </span>
      ))}
    </>
  );
}

/**
 * Presentational strip: city, local exchange time and the current phase for each tracked market, on one line at every
 * width. When the line does not fit, it scrolls right to left in a seamless loop (CSS animation over an aria-hidden
 * copy of the set); a ResizeObserver measures the set once per resize — no timer, no per-frame layout work — and
 * hover, a held touch or keyboard focus pauses the motion. Screen readers see one list, never the copy.
 */
export function MarketStripView({ markets, now }: { markets: MarketStatusView[]; now: number }) {
  const strip = useRef<HTMLDivElement | null>(null);
  const set = useRef<HTMLDivElement | null>(null);
  /** The distance of one loop (one set plus the gap) in px when the set overflows the strip; null when it fits. */
  const [shift, setShift] = useState<number | null>(null);
  const [held, setHeld] = useState(false);
  useEffect(() => {
    const el = strip.current;
    const s = set.current;
    if (!el || !s || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      const cs = getComputedStyle(el);
      const room = el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      const width = s.scrollWidth;
      const gap = parseFloat(getComputedStyle(s.parentElement!).columnGap) || 20;
      setShift(width > room + 1 ? Math.round(width + gap) : null);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    ro.observe(s);
    measure();
    return () => ro.disconnect();
  }, []);
  const style = shift !== null ? ({ '--strip-shift': `${shift}px`, '--strip-dur': `${(shift / TICKER_PX_PER_S).toFixed(1)}s` } as React.CSSProperties) : undefined;
  return (
    <div
      ref={strip}
      className={`market-strip${shift !== null ? ' is-marquee' : ''}${held ? ' is-held' : ''}`}
      style={style}
      tabIndex={0}
      onPointerDown={() => setHeld(true)}
      onPointerUp={() => setHeld(false)}
      onPointerCancel={() => setHeld(false)}
      onPointerLeave={() => setHeld(false)}
    >
      <div className="strip-track">
        <div ref={set} className="strip-set" role="list" aria-label="Global market status">
          <MarketItems markets={markets} now={now} />
        </div>
        <div className="strip-set strip-copy" aria-hidden="true">
          <MarketItems markets={markets} now={now} hidden />
        </div>
      </div>
    </div>
  );
}

/**
 * Slim terminal-style status line for the five markets Solume tracks. New York comes from
 * the Alpaca trading calendar (holidays, early closes); the others from Solume's embedded
 * exchange calendars. Nothing renders until the first status arrives (no layout jump later:
 * the strip is one text line).
 */
export function MarketStrip() {
  const res = useApi<MarketStatusResponse>('/api/markets/status', {}, POLL_MS);
  const now = useNow(15_000);
  if (!res.data) return null;
  return <MarketStripView markets={res.data.markets} now={now} />;
}
