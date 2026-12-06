import { useTokenMarket } from '../lib/dexes';
import { ATTRIBUTION_TEXT, COINGECKO_API_URL, sourceLineText } from '../lib/token-source';

/** CoinGecko's attribution, as its API terms ask for it: the words "Data by CoinGecko API" linking to its API page. */
export function CoinGeckoCredit({ className = '' }: { className?: string }) {
  return (
    <a className={`cg-credit ${className}`.trim()} href={COINGECKO_API_URL} target="_blank" rel="noopener noreferrer">
      {ATTRIBUTION_TEXT}
    </a>
  );
}

/**
 * The About page's summary of the token figures' sources under the CoinGecko token-market provider (at the head of its
 * Data sources section; it used to sit under the Markets page's market strip): which source each token figure comes
 * from (CoinGecko's price; Jupiter's token volume; CoinGecko-covered pools at 15M / 30M; Jupiter for the assets
 * CoinGecko cannot price — the cards mark those) and CoinGecko's attribution. Renders nothing under the other
 * providers, where every figure has the one source the tooltips already name.
 */
export function TokenSourceLine({ credit = true }: { credit?: boolean }) {
  const tm = useTokenMarket();
  if (tm.provider !== 'coingecko' || !tm.fallback) return null;
  return (
    <p className="source-line">
      {sourceLineText(tm)}
      {credit ? (
        <>
          {" "}
          <CoinGeckoCredit />
        </>
      ) : null}
    </p>
  );
}
