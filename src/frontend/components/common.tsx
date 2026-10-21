import { useState, type ReactNode } from 'react';
import { STATUS_DISPLAY, type AssetStatus, type CandidateStatus } from '../../shared/domain';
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
  ...STATUS_DISPLAY,
  candidate: 'Candidate',
  review: 'In review',
  promoted: 'Promoted',
};

const STATUS_HELP: Partial<Record<AssetStatus | CandidateStatus, string>> = {
  verified: 'Exact mint confirmed by the issuer or another first-party source',
  corroborated: 'Exact mint confirmed by sufficient trusted independent evidence (no issuer source)',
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

/** Up to two letters for the fallback badge: "NVDAx" → "NV", "tSpaceX" → "TS", "$WIF" → "WI". */
export function tokenInitials(symbol: string): string {
  const s = symbol.replace(/[^A-Za-z0-9]/g, '');
  return (s.slice(0, 2) || '?').toUpperCase();
}

/** Stable palette slot (0–5) per symbol, so a token's badge colour never changes. */
function badgeTone(symbol: string): number {
  let h = 0;
  for (const c of symbol) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % 6;
}

/**
 * Token logo with a guaranteed visual: the image when it loads with real content, otherwise
 * (no URL, an error, or a blank / tracking-pixel image) a badge with the symbol's initials.
 */
export function TokenIcon({ url, symbol, size = 'md' }: { url: string | null; symbol: string; size?: 'sm' | 'md' | 'lg' }) {
  const href = safeHref(url);
  const [failedFor, setFailedFor] = useState<string | null>(null);
  if (!href || failedFor === href) {
    return (
      <span className={`token-icon token-icon-${size} fallback tone-${badgeTone(symbol)}`} aria-hidden="true">
        {tokenInitials(symbol)}
      </span>
    );
  }
  return (
    <img
      className={`token-icon token-icon-${size}`}
      src={href}
      alt=""
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
      onError={() => setFailedFor(href)}
      onLoad={(e) => {
        if (e.currentTarget.naturalWidth < 8) setFailedFor(href);
      }}
    />
  );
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

/** Placeholder cards while the first page loads. */
export function SkeletonCards({ count = 6 }: { count?: number }) {
  return (
    <>
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="card card-skeleton" aria-hidden="true">
          <span className="skeleton" />
          <span className="skeleton" />
        </div>
      ))}
    </>
  );
}
