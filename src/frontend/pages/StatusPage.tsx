import type { SourceStatusView, StatusResponse } from '../../shared/api-types';
import { ErrorBanner } from '../components/common';
import { useApi } from '../hooks/useApi';
import { formatDate, formatTime, timeAgo } from '../lib/format';

function HealthRow({ s }: { s: SourceStatusView }) {
  return (
    <tr>
      <td>
        <span className={`health-dot health-${s.status}`} /> {s.label}
      </td>
      <td className={`health-text health-${s.status}`}>{s.status}</td>
      <td className="muted nowrap" title={formatDate(s.lastSuccess)}>
        {s.lastSuccess ? `${formatTime(s.lastSuccess)} · ${timeAgo(s.lastSuccess)}` : 'never'}
      </td>
      <td className="muted reason">{s.error ?? ''}</td>
    </tr>
  );
}

export function StatusPage() {
  const res = useApi<StatusResponse>('/api/status', {}, 30_000);
  const d = res.data;
  return (
    <div className="page">
      <section className="panel">
        <h2>Status</h2>
        {res.error ? <ErrorBanner message={res.error} onRetry={res.reload} /> : null}
        {d ? (
          <>
            <div className="stat-grid">
              <div className="stat">
                <span className="stat-value">{d.counts.verified.toLocaleString()}</span>
                <span className="stat-label">Verified (issuer)</span>
              </div>
              <div className="stat">
                <span className="stat-value">{d.counts.corroborated.toLocaleString()}</span>
                <span className="stat-label">Verified (independent)</span>
              </div>
              <div className="stat">
                <span className="stat-value">{d.counts.assetsWithMarkets.toLocaleString()}</span>
                <span className="stat-label">With DEX markets</span>
              </div>
              <div className="stat">
                <span className="stat-value">{d.counts.pools.toLocaleString()}</span>
                <span className="stat-label">Pools on {d.counts.dexes} DEXes</span>
              </div>
              <div className="stat">
                <span className="stat-value">{d.counts.candidates.toLocaleString()}</span>
                <span className="stat-label">Open candidates</span>
              </div>
              <div className="stat">
                <span className="stat-value">
                  {d.live.liveAssets}/{d.live.trackedAssets}
                </span>
                <span className="stat-label">Assets with live headline (≤ {d.live.maxAgeSeconds}s)</span>
              </div>
            </div>
            <h3>Sources &amp; providers</h3>
            <div className="table-scroll">
              <table className="status-table">
                <tbody>
                  {d.sources.map((s) => (
                    <HealthRow key={s.id} s={s} />
                  ))}
                </tbody>
              </table>
            </div>
            <h3>Scheduled jobs</h3>
            <div className="table-scroll">
              <table className="status-table">
                <tbody>
                  {d.jobs.map((s) => (
                    <HealthRow key={s.id} s={s} />
                  ))}
                </tbody>
              </table>
            </div>
            <p className="muted small">
              Current market values are shown only when refreshed within the last {d.live.maxAgeSeconds} seconds; anything older is unavailable (—). The live
              service refreshes what is on screen (visible Markets page, expanded assets) every 15–25 seconds; the scheduled jobs above keep ranking, discovery
              and structure up to date in the background.
            </p>
          </>
        ) : (
          <div className="skeleton block" />
        )}
      </section>
    </div>
  );
}
