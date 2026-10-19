import { useState, type ReactNode } from 'react';
import type { AssetStatus, CandidateStatus } from '../../shared/domain';
import type { ExternalLink } from '../../shared/api-types';
import { safeHref, shortAddress } from '../lib/format';

export function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copy"
      title={`Copy ${label ?? 'address'}`}
      aria-label={`Copy ${label ?? 'address'}`}
      onClick={(e) => {
        e.stopPropagation();
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      {copied ? '✓' : '⧉'}
    </button>
  );
}

export function Address({ value, label }: { value: string; label?: string }) {
  return (
    <span className="address" title={value}>
      <code>{shortAddress(value)}</code>
      <CopyButton value={value} {...(label ? { label } : {})} />
    </span>
  );
}

const STATUS_LABEL: Record<AssetStatus | CandidateStatus, string> = {
  verified: 'Verified',
  corroborated: 'Corroborated',
  rejected: 'Rejected',
  candidate: 'Candidate',
  review: 'In review',
  promoted: 'Promoted',
};

const STATUS_HELP: Partial<Record<AssetStatus | CandidateStatus, string>> = {
  verified: 'Exact mint confirmed by the issuer’s own API or dataset',
  corroborated: 'Exact mint listed by independent tokenized-asset registries',
  candidate: 'Seen in market activity; identity not yet proven',
};

export function StatusBadge({ status }: { status: AssetStatus | CandidateStatus }) {
  return (
    <span className={`status status-${status}`} title={STATUS_HELP[status]}>
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Badge({ children, tone = 'accent', title }: { children: ReactNode; tone?: 'accent' | 'muted' | 'warn'; title?: string }) {
  return (
    <span className={`badge badge-${tone}`} title={title}>
      {children}
    </span>
  );
}

export function Links({ links }: { links: ExternalLink[] }) {
  return (
    <span className="links">
      {links.map((l) => {
        const href = safeHref(l.url);
        return href ? (
          <a key={l.url} href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            {l.label}
          </a>
        ) : null;
      })}
    </span>
  );
}

export function TokenIcon({ url, symbol }: { url: string | null; symbol: string }) {
  const [failed, setFailed] = useState(false);
  const href = safeHref(url);
  if (!href || failed) return <span className="token-icon fallback">{symbol.slice(0, 1).toUpperCase()}</span>;
  return <img className="token-icon" src={href} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)} />;
}

export function EmptyState({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children ? <div className="empty-body">{children}</div> : null}
    </div>
  );
}

export function ErrorBanner({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="banner banner-error" role="alert">
      <span>Couldn’t load data: {message}</span>
      {onRetry ? (
        <button type="button" className="link-button" onClick={onRetry}>
          Retry
        </button>
      ) : null}
    </div>
  );
}

export function SkeletonRows({ rows = 8, cols = 10 }: { rows?: number; cols?: number }) {
  return (
    <>
      {Array.from({ length: rows }, (_, r) => (
        <tr key={r} className="skeleton-row">
          {Array.from({ length: cols }, (_, c) => (
            <td key={c}>
              <span className="skeleton" />
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}
