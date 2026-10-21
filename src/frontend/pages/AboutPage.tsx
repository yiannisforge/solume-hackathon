import { StatusBadge } from '../components/common';

export function AboutPage() {
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>About Solume</h1>
        </div>
        <p>
          Solume (SOL + volume) is a live scanner for genuine tokenized assets trading on Solana — tokenized stocks, ETFs, pre-IPO equity, treasuries, commodities,
          funds and credit — built for finding attractive <strong>Meteora</strong> liquidity pools. Pick a timeframe, scan each asset’s card — token volume, its 1H and
          24H LP Scores, its top Meteora USDC and SOL pools — and open Meteora or GMGN when one looks interesting.
        </p>
        <h3>How assets get in</h3>
        <p>Identity is the exact Solana mint address — never a ticker or a name. Anyone can create a token called “AAPL”.</p>
        <ul className="status-list">
          <li>
            <StatusBadge status="verified" /> The exact mint is confirmed by the issuer or another first-party source (issuer API or official issuer dataset).
          </li>
          <li>
            <StatusBadge status="corroborated" /> No issuer source, but the exact mint is confirmed by sufficient trusted independent evidence (independent
            tokenized-asset registries with enough combined weight).
          </li>
          <li>
            <StatusBadge status="candidate" /> Seen in market activity (or in a single registry) and might be a tokenized asset, but not proven. Shown only under
            Candidates.
          </li>
          <li>
            <StatusBadge status="rejected" /> Investigated and excluded.
          </li>
        </ul>
        <p>Stablecoins such as USDC and USDT are treated as quote currencies, not investment assets. Governance tokens of RWA protocols are not tokenized assets.</p>
        <h3>How markets are found</h3>
        <p>
          Issuer catalogues are synchronised continuously to discover newly issued assets. Meteora pools (DLMM and DAMM v2) of assets that are trading are
          discovered from Meteora’s own free APIs on a schedule; an asset’s other pools are discovered as soon as they are opened.
        </p>
        <h3>Live data</h3>
        <p>
          <strong>Live</strong> means refreshed within the last 60 seconds. Every current market value — price, change, volume, fees, liquidity, LP score — is
          shown only while it is that fresh; anything older is unavailable (—), never shown as current. The indicator at the top right reads “Live · 23s” (the oldest
          value on screen) or “Refreshing…”. What is on screen is refreshed first: an asset whose other pools are open immediately, the visible Markets page every
          15–25 seconds. Structure — pool identity, pool type, bin step, configured fee, creation time — is kept until Meteora reports a change.
        </p>
        <h3>Volume and Meteora pools</h3>
        <p>
          <strong>Volume</strong> on an asset card is Jupiter’s token-level trading volume for the selected timeframe (5 minutes, 1 hour, 6 hours or 24 hours)
          across every Solana venue Jupiter indexes — how active the asset itself is. It is not Meteora pool volume: the card’s pool rows show each Meteora
          pool’s own volume. Only pools that pair the exact verified mint with canonical USDC or SOL count; Pump.fun is excluded.
        </p>
        <p>
          Each card shows the asset’s top <strong>Meteora pools</strong>: the highest-volume USDC pool and the highest-volume SOL pool for the selected
          timeframe, with “View other pools” for the rest. Pool volume, fees, LP Yield and Volume / TVL follow the selected timeframe. <strong>NEW POOL</strong> marks the first eligible pool ever seen for an asset on Meteora, for 24 hours.
          <strong> Fees</strong> are the LP fees Meteora reports for the timeframe; ≈ marks an estimate, made only for fixed-fee pools (fixed rate × live volume).
          Dynamic fees are never estimated; without a reliable figure Solume shows —. <strong>Pool info</strong> shows the pool type, bin step and base fee,
          e.g. “DLMM · Bin 10 · 0.10%”.
        </p>
        <h3>LP Score</h3>
        <p>
          The <strong>LP Score</strong> (0–100) ranks how attractive a Meteora pool is to a liquidity provider right now, relative to every other scoreable
          Meteora pool Solume sees: 65 % LP fee yield (LP fees ÷ liquidity), 25 % Volume / TVL and 10 % absolute volume, each as a percentile. It is computed
          over two fixed windows — <strong>1H LP</strong> (the last hour) and <strong>24H LP</strong> (the last 24 hours) — whatever timeframe is selected,
          because those are the windows Meteora reports LP fees for. A pool is scored only with live volume, LP fees and at least $100 of liquidity; a pool with
          no volume in the window scores 0. An asset’s 1H and 24H LP Scores are its best Meteora pool for each window; BEST 1H / BEST 24H marks that pool, and
          the card says so when it is among the other pools. <strong>THIN</strong> marks pools with under $2,000 of liquidity (little capital can be
          deployed). It is a relative ranking — not a profitability estimate and not a probability of profit — and transfer fees are not included in it.
        </p>
        <p>
          <strong>Transfer fee</strong> is read directly from the token’s mint account. Some Token-2022 assets charge a fee on every transfer — including swaps and
          adding or removing liquidity — so repeated LP actions compound the cost. “0% · mutable” means the fee is zero today but an authority can change it.
        </p>
        <p className="footnote">Solume is a read-only discovery tool using only free data sources. Nothing here is investment advice.</p>
      </article>
    </div>
  );
}
