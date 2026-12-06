import { useEffect, type MouseEvent, type ReactNode } from 'react';
import { Icon, type IconName } from './components/Icon';
import { navigate, usePathname } from './hooks/useRouter';
import { useNow } from './hooks/useNow';
import { DexesProvider, IntegrationsProvider, MarketActivityProvider, TokenMarketProvider, useAppConfig } from './lib/dexes';
import { CurrencyProvider } from './lib/money';
import { liveLabel, useLiveParts, windowLabel, windowParts } from './lib/live';
import { requestRefresh, useRefresh } from './lib/refresh';
import { AboutPage } from './pages/AboutPage';
import { LegalPage } from './pages/LegalPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { MarketsPage } from './pages/MarketsPage';
import { NotFoundPage } from './pages/NotFoundPage';
import { SupportPage } from './pages/SupportPage';

const NAV: { path: string; label: string; icon: IconName }[] = [
  { path: '/', label: 'Markets', icon: 'chart' },
  { path: '/about', label: 'About', icon: 'info' },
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
 * Header indicator and manual refresh (Markets only). It reflects the oldest pool value used by the visible view:
 * "Live · 23s" while every one is ≤ 60 s old, "Updating…" while some value has not been fetched yet, "Stale" while a
 * refresh is late or failing (the last valid values stay on screen, each with its fetch time). Pressing it asks every
 * request on the page to fetch again at once — the same requests, for the same timeframe, filters and sort — and reads
 * "Refreshing…" until they answer; a second press meanwhile is ignored.
 */
export function StatusPill() {
  const parts = useLiveParts();
  const now = useNow(1_000);
  const { busy } = useRefresh();
  if (parts.length === 0) return null;
  const state = liveLabel(parts, now);
  const win = windowLabel(parts);
  const winParts = windowParts(parts);
  const label = busy ? 'Refreshing…' : state.label;
  const failNote = state.failing
    ? ` The page could not refresh since ${hms(state.failing.since)} UTC: the figures shown are the last valid ones (each marked stale once past its freshness)${state.failing.retryAt ? `; the next automatic attempt is at about ${hms(state.failing.retryAt)} UTC (attempts slow down while it keeps failing)` : ''}. Press to try now.`
    : '';
  return (
    <button
      type="button"
      className={`status-pill ${busy ? 'is-busy' : state.live ? 'is-live' : state.failing ? 'is-failing' : 'is-refreshing'}`}
      aria-busy={busy || undefined}
      aria-label={`${label}. Refresh the market data now`}
      title={`Press to fetch the current figures now (the selected timeframe, filters and sort stay as they are). Live · Xs = data freshness: every pool value on screen was fetched by Solume's background jobs within the last 60 seconds (X = the oldest); token prices, volume and change follow the token-market schedule (each card says when a figure is stale). Updating = not fetched yet. Stale = a refresh is late: the last valid values stay visible with their fetch time. Refresh failed = the page's requests are failing.${failNote}${win ? ` ${win}: the Meteora pool figures at 5M / 15M / 30M measure the last 1 / 3 / 6 complete 5-minute intervals, which ended before the fetch — not a rolling window ending now.` : ''}`}
      onClick={() => requestRefresh()}
    >
      <span className="pill-main">
        <span className="dot" />
        <span className="pill-label">{label}</span>
        <Icon name="refresh" size={13} className="pill-refresh" />
      </span>
      {/* One line on wide screens (" · 5M pools measure 13:00–13:05 UTC"); phones show the window under the status as
          "5M pools · 13:00–13:05 UTC" — the CSS swaps the separators, the figures are the same. */}
      {winParts && !busy ? (
        <span className="pill-window">
          <span className="pill-sep"> · </span>
          {winParts.what}
          <span className="pill-desk"> measure </span>
          <span className="pill-phone"> · </span>
          {winParts.when}
        </span>
      ) : null}
    </button>
  );
}

const hms = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** The floating glass bar: the supplied brand lockup, the pill navigation (docked at the bottom on phones) and the live pill. */
export function SiteHeader({ path, status }: { path: string; status: ReactNode }) {
  return (
  <header className="header">
      <div className="header-bar">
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
            {/* The supplied brand assets, never redrawn: the symbol (transparent PNG, 128 px for high-density screens) and the
                wordmark's own glyphs in white for the dark interface (the symbol is the favicon and app icon too). */}
            <img className="brand-mark" src="/brand/solume-symbol-128.png" alt="" width={28} height={28} decoding="async" />
            <img className="brand-word" src="/brand/solume-wordmark-white-80.png" alt="Solume" width={64} height={15} decoding="async" />
          </a>
        </div>
        {status}
      </div>
      {/* The pill navigation floats in the bar on wide screens and docks as a bottom bar on phones (CSS only). */}
      <nav className="nav" aria-label="Main">
        {NAV.map((n) => (
          <NavLink key={n.path} to={n.path} active={n.path === path}>
            <Icon name={n.icon} size={15} />
            <span className="nav-label">{n.label}</span>
          </NavLink>
        ))}
        <NavLink to="/support" active={path === '/support'} className="nav-support" title="Like Solume? Buy me a coffee">
          <Icon name="heart" size={15} className="heart" />
          <span className="nav-label">Support</span>
        </NavLink>
      </nav>
    </header>
  );
}

/**
 * html[data-scrolled] while the page is scrolled away from the top: the sticky bars show their gradient ring (CSS
 * only). A passive scroll listener coalesced to one frame; nothing is measured, nothing re-renders.
 */
function useScrolledFlag() {
  useEffect(() => {
    let frame = 0;
    const apply = () => {
      frame = 0;
      document.documentElement.toggleAttribute('data-scrolled', window.scrollY > 4);
    };
    const onScroll = () => {
      if (!frame) frame = requestAnimationFrame(apply);
    };
    apply();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('scroll', onScroll);
      if (frame) cancelAnimationFrame(frame);
      document.documentElement.removeAttribute('data-scrolled');
    };
  }, []);
}

export function App() {
  const path = usePathname();
  useScrolledFlag();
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
    case '/privacy':
      page = <PrivacyPage />;
      break;
    case '/legal':
      page = <LegalPage />;
      break;
    default:
      page = <NotFoundPage />;
  }
  return (
    <div className="app">
      <SiteHeader path={path} status={<StatusPill />} />
      <main>
        {config ? (
          <DexesProvider value={config.dexes}>
            <TokenMarketProvider value={config.tokenMarket}>
              <MarketActivityProvider value={config.marketActivity}>
                <IntegrationsProvider value={config.integrations}>
                  <CurrencyProvider>{page}</CurrencyProvider>
                </IntegrationsProvider>
              </MarketActivityProvider>
            </TokenMarketProvider>
          </DexesProvider>
        ) : null}
      </main>
    </div>
  );
}
