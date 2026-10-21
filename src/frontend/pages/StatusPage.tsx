import type { SourceStatusView, StatusResponse } from '../../shared/api-types';
import { ErrorBanner } from '../components/common';
import { useApi } from '../hooks/useApi';
import { formatDate, formatTime, timeAgo } from '../lib/format';

function HealthRow({ s }: { s: SourceStatusView }) {
  return (
    <tr>
      <td>
        <span className={`health-dot health-${s.status}`} />
        {s.label}
      </td>
      <td className={`health-text health-${s.status}`}>{s.status}</td>
      <td className="num" title={formatDate(s.lastSuccess)}>
        {s.lastSuccess ? formatTime(s.lastSuccess) : <span className="muted">never</span>}
      </td>
      <td className="num muted">{s.lastSuccess ? timeAgo(s.lastSuccess) : '—'}</td>
      <td className="muted reason">{s.error ?? ''}</td>
    </tr>
  );
}

function HealthTable({ title, rows, first }: { title: string; rows: SourceStatusView[]; first: string }) {
  const failing = rows.filter((r) => r.status === 'failing').length;
  return (
    <section className="ops-section">
      <div className="section-head">
        <h3>{title}</h3>
        <span className="muted">
          {rows.length} · {failing > 0 ? <span className="down">{failing} failing</span> : 'all healthy'}
        </span>
      </div>
      <div className="table-scroll">
        <table className="grid status-table">
          <colgroup>
            <col className="c-name" />
            <col className="c-state" />
            <col className="c-time" />
            <col className="c-age" />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th>{first}</th>
              <th>State</th>
              <th className="num">Last success</th>
              <th className="num">Age</th>
              <th>Last error</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <HealthRow key={s.id} s={s} />
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export function StatusPage() {
  const res = useApi<StatusResponse>('/api/status', {}, 30_000);
  const d = res.data;
  return (
    <div className="page">
      <div className="page-head">
        <h1>Status</h1>
        <span className="muted">Data sources, providers and scheduled jobs</span>
      </div>
      {res.error ? <ErrorBanner message={res.error} onRetry={res.reload} /> : null}
      {d ? (
        <>
          <div className="stat-strip">
            <span>
              <b>{d.counts.verified.toLocaleString()}</b> Verified issuer
            </span>
            <span>
              <b>{d.counts.corroborated.toLocaleString()}</b> Verified independent
            </span>
            <span>
              <b>{d.counts.assetsWithMarkets.toLocaleString()}</b> Markets
            </span>
            <span>
              <b>{d.counts.pools.toLocaleString()}</b> Pools · {d.counts.dexes} DEXes
            </span>
            <span>
              <b>{d.counts.candidates.toLocaleString()}</b> Candidates
            </span>
            <span title={`Assets with markets whose headline values were refreshed within ${d.live.maxAgeSeconds} s`}>
              <b>
                {d.live.liveAssets}/{d.live.trackedAssets}
              </b>{' '}
              Live headline ≤ {d.live.maxAgeSeconds}s
            </span>
          </div>
          <HealthTable title="Sources & providers" rows={d.sources} first="Source" />
          <HealthTable title="Scheduled jobs" rows={d.jobs} first="Job" />
          <p className="footnote">
            Current market values are shown only when refreshed within the last {d.live.maxAgeSeconds} seconds; anything older is unavailable (—). The live
            service refreshes what is on screen (visible Markets page, expanded assets) every 15–25 seconds; the scheduled jobs above keep ranking, discovery
            and structure up to date in the background.
          </p>
        </>
      ) : (
        <div className="skeleton block" />
      )}
    </div>
  );
}
