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

/** Presentational strip: city, local exchange time and the current phase for each tracked market. */
export function MarketStripView({ markets, now }: { markets: MarketStatusView[]; now: number }) {
  return (
    <div className="market-strip" role="list" aria-label="Global market status" tabIndex={0}>
      {markets.map((m) => (
        <span key={m.id} role="listitem" className={`mkt ${phaseClass(m)}`} title={marketTitle(m)}>
          <span className="mkt-city">{m.city}</span>
          <span className="mkt-time num">{localClock(now, m.timeZone)}</span>
          <span className="mkt-dot" aria-hidden="true" />
          <span className="mkt-phase">{m.phaseLabel}</span>
        </span>
      ))}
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
