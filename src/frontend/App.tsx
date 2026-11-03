import type { MouseEvent, ReactNode } from 'react';
import { familiesText } from '../shared/venues';
import { Icon } from './components/Icon';
import { navigate, usePathname } from './hooks/useRouter';
import { useNow } from './hooks/useNow';
import { DexesProvider, TokenMarketProvider, useAppConfig } from './lib/dexes';
import { liveLabel, useLiveParts, windowLabel } from './lib/live';
import { AboutPage } from './pages/AboutPage';
import { MarketsPage } from './pages/MarketsPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SupportPage } from './pages/SupportPage';

const NAV = [
  { path: '/', label: 'Markets' },
  { path: '/about', label: 'About' },
];

function NavLink({ to, children, active, className, title }: { to: string; children: ReactNode; active: boolean; className?: string; title?: string }) {
  const onClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate(to);
  };
  return (
    <a href={to} onClick={onClick} className={`${active ? 'active' : ''} ${className ?? ''}`.trim() || undefined} aria-current={active ? 'page' : undefined} title={title}>
      {children}
    </a>
  );
}

/**
 * Header indicator (Markets only). It reflects the oldest pool value used by the visible view: "Live · 23s" while every
 * one is ≤ 60 s old, "Updating…" while some value has not been fetched yet, "Stale" while a refresh is late or failing
 * (the last valid values stay on screen, each with its fetch time).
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
      title={`Live · Xs = data freshness: every pool value on screen was fetched by Solume's background jobs within the last 60 seconds (X = the oldest); token prices, volume and change follow the token-market schedule (each card says when a figure is stale). Updating = not fetched yet. Stale = a refresh is late or failing: the last valid values stay visible with their fetch time.${win ? ` ${win}: the Meteora pool figures at 5M / 15M / 30M measure the last 1 / 3 / 6 complete 5-minute intervals, which ended before the fetch — not a rolling window ending now.` : ''}`}
    >
      <span className="dot" />
      <span className="pill-label">{state.label}</span>
      {win ? <span className="pill-window"> · {win}</span> : null}
    </span>
  );
}

export function App() {
  const path = usePathname();
  // The DEXes switched on (server feature flags): known before any page renders, so a DEX switched off never flashes.
  const config = useAppConfig();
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
            {/* Brand lockup: the approved mark (the artwork itself, trimmed to a transparent 4× PNG; same artwork as the favicon) and the SOLUME wordmark. */}
            <img className="brand-mark" src="/brand/solume-mark.png" alt="" width={18} height={26} />
            <img className="brand-word" src="/brand/solume-wordmark.svg" alt="Solume" width={115} height={13} />
          </a>
          <span className="tagline">{config ? `Tokenized markets on ${familiesText(config.dexes)}` : null}</span>
        </div>
        <nav className="nav" aria-label="Main">
          {NAV.map((n) => (
            <NavLink key={n.path} to={n.path} active={n.path === path}>
              {n.label}
            </NavLink>
          ))}
          <NavLink to="/support" active={path === '/support'} className="nav-support" title="Like Solume? Buy me a coffee">
            <Icon name="heart" size={13} className="heart" />
            Support
          </NavLink>
        </nav>
        <StatusPill />
      </header>
      <main>
        {config ? (
          <DexesProvider value={config.dexes}>
            <TokenMarketProvider value={config.tokenMarket}>{page}</TokenMarketProvider>
          </DexesProvider>
        ) : null}
      </main>
    </div>
  );
}
