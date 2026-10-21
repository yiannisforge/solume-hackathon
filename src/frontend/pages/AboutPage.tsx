import { StatusBadge } from '../components/common';

export function AboutPage() {
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>About Solume</h1>
        </div>
        <p>
          Solume (SOL + volume) is a live screener for genuine tokenized assets trading on Solana — tokenized stocks, ETFs, pre-IPO equity, treasuries, commodities,
          funds and credit. It answers one question quickly: <em>what is trading right now, how much, and where?</em>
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
          Issuer catalogues are synchronised continuously to discover newly issued assets. Pools for assets that are trading are discovered from the DEXes’ own
          free APIs — Meteora (DLMM and DAMM v2), Raydium and Orca — on a schedule; an expanded asset’s Meteora pools are discovered immediately.
        </p>
        <h3>Live data</h3>
        <p>
          <strong>Live</strong> means refreshed within the last 60 seconds. Every current market value — price, change, volume, fees, liquidity, volume shares — is
          shown only while it is that fresh; anything older is unavailable (—), never shown as current. The indicator at the top right reads “Live · 23s” (the oldest
          value on screen) or “Refreshing…”. What is on screen is refreshed first: an expanded asset immediately (Meteora first), the visible Markets page every
          15–25 seconds. Structure — pool identity, DEX, pool type, bin or tick spacing, configured fee, creation time — is kept until the DEX reports a change.
        </p>
        <h3>Volume, Meteora share and markets</h3>
        <p>
          <strong>Volume</strong> is Jupiter’s token-level trading volume for the selected timeframe (5 minutes, 1 hour, 6 hours or 24 hours) across every venue
          Jupiter indexes. Only pools that pair the exact verified mint with canonical USDC or SOL count as markets; Pump.fun is excluded.
        </p>
        <p>
          <strong>Meteora share</strong> and <strong>Top DEX</strong> use only live eligible pool volume for the timeframe (never Jupiter’s broader headline).
          Raydium and Orca publish 24-hour pool figures only; Solume measures their 5-minute, 1-hour and 6-hour volume and fees itself from on-chain swap
          events. A window is shown only once it has been fully observed (until then the split reads “warming up”). Shares are of measured volume: DEXes with no
          free data source (e.g. ZeroFi, Manifest) are not counted and are listed as not measured, so this is not complete market share.
        </p>
        <p>
          Expanding an asset shows <strong>Meteora</strong> first: the highest-volume USDC pool and the highest-volume SOL pool for the timeframe, with
          “View other Meteora pools” for the rest, then the other DEXes. <strong>NEW POOL</strong> marks the first eligible pool ever seen for an asset on a DEX,
          for 24 hours.
        </p>
        <p>
          <strong>Fees</strong> are the trading fees the DEX reports for the timeframe. ≈ marks an estimate, made only for fixed-fee pools (fixed rate × live
          volume). Dynamic or adaptive fees are never estimated; without a reliable figure Solume shows —. <strong>Pool info</strong> shows the pool type and
          configured fee, e.g. “DLMM · Bin 10 · 0.10%” or “CLMM · Tick 60 · 0.25%”.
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
