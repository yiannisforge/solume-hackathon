import type { MouseEvent, ReactNode } from 'react';
import type { StatusResponse } from '../shared/api-types';
import { useApi } from './hooks/useApi';
import { navigate, usePathname } from './hooks/useRouter';
import { timeAgo } from './lib/format';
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

function StatusPill() {
  const { data, error } = useApi<StatusResponse>('/api/status', {}, 60_000);
  const stale = error !== null || !data || data.marketData.stale;
  const label = error
    ? 'API unavailable'
    : !data
      ? 'Connecting…'
      : data.marketData.stale
        ? `Delayed · ${timeAgo(data.marketData.lastSuccess)}`
        : `Live · ${timeAgo(data.marketData.lastSuccess)}`;
  return (
    <a
      href="/status"
      className={`status-pill ${stale ? 'is-stale' : 'is-live'}`}
      onClick={(e) => {
        e.preventDefault();
        navigate('/status');
      }}
      title="Data sources and freshness"
    >
      <span className="dot" />
      {label}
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
            onClick={(e) => {
              e.preventDefault();
              navigate('/');
            }}
          >
            SOLUME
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
