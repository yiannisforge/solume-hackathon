import { useEffect, useState } from 'react';
import type { CandidateListResponse } from '../../shared/api-types';
import { Address, EmptyState, ErrorBanner, SkeletonRows, StatusBadge } from '../components/common';
import { useApi } from '../hooks/useApi';
import { formatDate, timeAgo } from '../lib/format';

const STATUS_OPTIONS = [
  { value: '', label: 'Open (candidate + review)' },
  { value: 'candidate', label: 'Candidate' },
  { value: 'review', label: 'In review' },
  { value: 'promoted', label: 'Promoted' },
  { value: 'rejected', label: 'Rejected' },
];

function evidenceSummary(evidence: unknown): string {
  if (!evidence || typeof evidence !== 'object') return '—';
  const e = evidence as { signals?: { detail?: unknown; weight?: unknown }[]; thirdPartySources?: unknown[] };
  if (Array.isArray(e.thirdPartySources) && e.thirdPartySources.length > 0) return `Registries: ${e.thirdPartySources.map(String).join(', ')}`;
  if (Array.isArray(e.signals)) {
    return (
      e.signals
        .map((s) => `${typeof s.weight === 'number' && s.weight > 0 ? '+' : ''}${String(s.weight)} ${String(s.detail)}`)
        .join('; ') || '—'
    );
  }
  return '—';
}

export function CandidatesPage() {
  const [status, setStatus] = useState('');
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  useEffect(() => {
    const id = window.setTimeout(() => setDebounced(search.trim()), 250);
    return () => window.clearTimeout(id);
  }, [search]);
  const res = useApi<CandidateListResponse>('/api/candidates', { status, search: debounced, limit: 200 }, 60_000);

  return (
    <div className="page">
      <div className="page-head">
        <h1>Candidates</h1>
        <span className="muted">Possible tokenized assets awaiting proof of identity — never shown in Markets</span>
      </div>
      <p className="intro">
          Mints that might be tokenized assets — seen in new pools or listed by a single independent registry — but whose identity is not yet proven. Candidates never
          appear in Markets. A candidate is admitted only when an issuer source lists the exact mint (Verified) or enough trusted independent registries do (Verified (independent));
          naming heuristics alone can never admit one.
        </p>
        <div className="market-toolbar">
          <input type="search" placeholder="Search symbol, name or mint" value={search} onChange={(e) => setSearch(e.target.value)} maxLength={64} aria-label="Search candidates" />
          <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Candidate status">
            {STATUS_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {res.data ? (
            <div className="market-stats">
              <span>
                <b>{res.data.total}</b> total
              </span>
            </div>
          ) : null}
        </div>
        {res.error ? <ErrorBanner message={res.error} onRetry={res.reload} /> : null}
        <div className="table-scroll">
          <table className="grid candidate-table">
            <thead>
              <tr>
                <th>Symbol</th>
                <th>Name</th>
                <th>Mint</th>
                <th>First seen</th>
                <th>Source DEX</th>
                <th>Source pool</th>
                <th>Reason detected</th>
                <th>Evidence</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {res.loading ? <SkeletonRows cols={9} rows={6} /> : null}
              {(res.data?.items ?? []).map((c) => (
                <tr key={c.mint}>
                  <td className="strong">{c.symbol ?? '?'}</td>
                  <td className="name-cell" title={c.name ?? ''}>
                    {c.name ?? '—'}
                  </td>
                  <td>
                    <Address value={c.mint} label="mint address" />
                  </td>
                  <td className="muted nowrap" title={formatDate(c.firstSeen)}>
                    {timeAgo(c.firstSeen)}
                  </td>
                  <td className="muted">{c.sourceDex ?? '—'}</td>
                  <td>{c.sourcePool ? <Address value={c.sourcePool} label="pool address" /> : <span className="muted">—</span>}</td>
                  <td className="reason">{c.reason}</td>
                  <td className="reason muted">{evidenceSummary(c.evidence)}</td>
                  <td>
                    <StatusBadge status={c.status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {res.data && res.data.items.length === 0 ? <EmptyState title="No candidates in this view" /> : null}
    </div>
  );
}
