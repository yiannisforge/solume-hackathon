import type { MouseEvent } from 'react';
import { navigate } from '../hooks/useRouter';
import { useDexes, useIntegrations, useMarketActivity, useTokenMarket } from '../lib/dexes';
import { activeProviders, type ProviderCredit } from '../lib/providers';

/** Presentational: the strip for a given provider list (nothing when the list is empty). */
export function PoweredByView({ providers }: { providers: readonly ProviderCredit[] }) {
  if (providers.length === 0) return null;
  const toSources = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    navigate('/about#about-sources');
  };
  return (
    <aside className="powered" aria-label="Data providers">
      <span className="powered-label">Powered by</span>
      <ul className="powered-list">
        {providers.map((p) => (
          <li key={p.id}>
            <a
              className={`powered-item provider-${p.id}${p.lockup ? ' is-lockup' : ''}`}
              href={p.href}
              target="_blank"
              rel="noopener noreferrer"
              title={`${p.attribution ?? p.name} — ${p.role}`}
              aria-label={`${p.attribution ?? p.name}: ${p.role}`}
            >
              <img className="powered-logo" src={p.logo} alt="" width={p.w} height={p.h} decoding="async" />
              {p.lockup ? null : <span className="powered-name">{p.name}</span>}
            </a>
          </li>
        ))}
      </ul>
      {/* Which figure comes from which source is explained on the About page, not on the scanner. */}
      <a className="powered-more" href="/about#about-sources" onClick={toSources} title="Which source each figure comes from, and its limits">
        Data sources
      </a>
    </aside>
  );
}

/**
 * "Powered by", beside the Markets heading: the official marks of the data providers Solume is reading from right now,
 * each linked to its own site. Conditional on the server's configuration (see activeProviders): an integration that is
 * switched off is not credited. CoinGecko comes first, as its own "CoinGecko API" lockup linked to its API page — so the
 * strip reads "Powered by CoinGecko API", one of the wordings its attribution guide gives; "Data by CoinGecko API" is the
 * link's accessible name and tooltip, and stays in words in the Market Intelligence panel and on the About page.
 */
export function PoweredBy() {
  const tokenMarket = useTokenMarket();
  const marketActivity = useMarketActivity();
  const dexes = useDexes();
  const integrations = useIntegrations();
  return <PoweredByView providers={activeProviders({ tokenMarket, marketActivity, dexes, integrations })} />;
}
