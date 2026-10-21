import type { MouseEvent, ReactNode } from 'react';
import type { StatusResponse } from '../shared/api-types';
import { useApi } from './hooks/useApi';
import { navigate, usePathname } from './hooks/useRouter';
import { useNow } from './hooks/useNow';
import { liveLabel, useLiveParts } from './lib/live';
import { AboutPage } from './pages/AboutPage';
import { CandidatesPage } from './pages/CandidatesPage';
import { MarketsPage } from './pages/MarketsPage';
import { StatusPage } from './pages/StatusPage';

const NAV = [
  { path: '/', label: 'Markets' },
  { path: '/about', label: 'About' },
];

/** Secondary routes (footer links), kept out of the main navigation. */
const KNOWN_PATHS = new Set([...NAV.map((n) => n.path), '/status', '/candidates']);

function NavLink({ to, children, active }: { to: string; children: ReactNode; active: boolean }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} className={active ? 'active' : ''} aria-current={active ? 'page' : undefined}>
      {children}
    </a>
  );
}

/**
 * Header indicator. On Markets it reflects the oldest current value used by the
 * visible view (table + expanded asset): "Live · 23s" while every one is ≤ 60 s
 * old, otherwise "Refreshing…". Elsewhere it reflects the live headline data
 * of the assets with markets (from /api/status).
 */
function StatusPill() {
  const parts = useLiveParts();
  const onMarkets = parts.length > 0;
  const { data, error } = useApi<StatusResponse>(onMarkets ? null : '/api/status', {}, 30_000);
  const now = useNow(1_000);
  const state = onMarkets
    ? liveLabel(parts, now)
    : error
      ? { live: false, label: 'API unavailable' }
      : !data
        ? { live: false, label: 'Connecting…' }
        : liveLabel([{ oldestAt: data.live.headlineAsOf, refreshing: false }], now);
  return (
    <a
      href="/status"
      className={`status-pill ${state.live ? 'is-live' : 'is-refreshing'}`}
      onClick={(e) => {
        e.preventDefault();
        navigate('/status');
      }}
      title="Live = every current value on screen was refreshed within the last 60 seconds. Click for data sources."
    >
      <span className="dot" />
      {state.label}
    </a>
  );
}

export function App() {
  const path = usePathname();
  let page: ReactNode;
  switch (path) {
    case '/candidates':
      page = <CandidatesPage />;
      break;
    case '/about':
      page = <AboutPage />;
      break;
    case '/status':
      page = <StatusPage />;
      break;
    default:
      page = <MarketsPage />;
  }
  return (
    <div className="app">
      <header className="header">
        <div className="brand">
          <a
            href="/"
            className="wordmark"
            aria-label="Solume — Markets"
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
          >
            {/* Brand lockup: the mark (same artwork as the favicon) and the SOLUME wordmark. */}
            <img className="brand-mark" src="/brand/solume-mark.svg" alt="" width={18} height={26} />
            <img className="brand-word" src="/brand/solume-wordmark.svg" alt="Solume" width={115} height={13} />
          </a>
          <span className="tagline">Tokenized markets on Solana</span>
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((n) => (
            <NavLink key={n.path} to={n.path} active={n.path === path || (n.path === '/' && !KNOWN_PATHS.has(path))}>
              {n.label}
            </NavLink>
          ))}
        </nav>
        <StatusPill />
      </header>
      <main>{page}</main>
      <footer className="footer">
        <span>Read-only market discovery · not investment advice</span>
        <span className="sep">·</span>
        <a
          href="/status"
          onClick={(e) => {
            e.preventDefault();
            navigate('/status');
          }}
        >
          Data sources &amp; status
        </a>
        <span className="sep">·</span>
        <a
          href="/candidates"
          onClick={(e) => {
            e.preventDefault();
            navigate('/candidates');
          }}
        >
          Candidates
        </a>
      </footer>
    </div>
  );
}
