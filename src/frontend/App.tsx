import type { MouseEvent, ReactNode } from 'react';
import { navigate, usePathname } from './hooks/useRouter';
import { useNow } from './hooks/useNow';
import { liveLabel, useLiveParts, windowLabel } from './lib/live';
import { AboutPage } from './pages/AboutPage';
import { MarketsPage } from './pages/MarketsPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SupportPage } from './pages/SupportPage';

const NAV = [
  { path: '/', label: 'Markets' },
  { path: '/about', label: 'About' },
];

function NavLink({ to, children, active, className }: { to: string; children: ReactNode; active: boolean; className?: string }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} className={`${active ? 'active' : ''} ${className ?? ''}`.trim() || undefined} aria-current={active ? 'page' : undefined}>
      {children}
    </a>
  );
}

/**
 * Header indicator (Markets only). It reflects the oldest current value used by the
 * visible view: "Live · 23s" while every one is ≤ 60 s old, "Updating…" while some
 * value is waiting for its replacement (still-fresh values stay on screen meanwhile).
 */
function StatusPill() {
  const parts = useLiveParts();
  const now = useNow(1_000);
  if (parts.length === 0) return null;
  const state = liveLabel(parts, now);
  const win = windowLabel(parts);
  return (
    <span
      className={`status-pill ${state.live ? 'is-live' : 'is-refreshing'}`}
      title={`Live · Xs = data freshness: every current value on screen was fetched within the last 60 seconds (X = the oldest). Updating = a replacement is on its way and still-fresh values stay visible.${win ? ` ${win}: the Meteora pool figures at 5M measure the last complete 5-minute interval, which ended before the fetch — not a rolling 5 minutes ending now.` : ''}`}
    >
      <span className="dot" />
      {state.label}
      {win ? <span className="pill-window"> · {win}</span> : null}
    </span>
  );
}

export function App() {
  const path = usePathname();
  let page: ReactNode;
  switch (path) {
    case '/':
      page = <MarketsPage />;
      break;
    case '/about':
      page = <AboutPage />;
      break;
    case '/support':
      page = <SupportPage />;
      break;
    default:
      page = <NotFoundPage />;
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
            <NavLink key={n.path} to={n.path} active={n.path === path}>
              {n.label}
            </NavLink>
          ))}
          <NavLink to="/support" active={path === '/support'} className="nav-support">
            <span className="heart" aria-hidden="true">
              ♥
            </span>{' '}
            Buy me a coffee
          </NavLink>
        </nav>
        <StatusPill />
      </header>
      <main>{page}</main>
      <footer className="footer">
        <span>Read-only market discovery · not investment advice</span>
        <span className="sep">·</span>
        <a
          href="/about"
          onClick={(e) => {
            e.preventDefault();
            navigate('/about');
          }}
        >
          About
        </a>
        <span className="sep">·</span>
        <a
          href="/support"
          onClick={(e) => {
            e.preventDefault();
            navigate('/support');
          }}
        >
          Support Solume
        </a>
      </footer>
    </div>
  );
}
