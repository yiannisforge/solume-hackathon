import { StatusBadge } from '../components/common';

export function AboutPage() {
  return (
    <div className="page narrow">
      <section className="panel prose">
        <h2>About Solume</h2>
        <p>
          Solume (SOL + volume) is a live screener for genuine tokenized assets trading on Solana — tokenized stocks, ETFs, pre-IPO equity, treasuries, commodities,
          funds and credit. It answers one question quickly: <em>what is trading right now, how much, and where?</em>
        </p>
        <h3>How assets get in</h3>
        <p>Identity is the exact Solana mint address — never a ticker or a name. Anyone can create a token called “AAPL”.</p>
        <ul className="status-list">
          <li>
            <StatusBadge status="verified" /> The exact mint is published by the issuer itself (issuer API or official issuer dataset).
          </li>
          <li>
            <StatusBadge status="corroborated" /> No issuer source, but independent tokenized-asset registries list the exact mint with enough combined weight.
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
          Issuer catalogues are synchronised continuously to discover newly issued assets. Pools for assets that are trading are discovered from Meteora and Raydium
          on a schedule, and — while Solume is open — from GeckoTerminal directly in your browser, including Solana’s newest pools on any DEX.
        </p>
        <h3>Volume, markets and transfer fees</h3>
        <p>
          <strong>Volume</strong> is Jupiter’s token-level trading volume for the selected timeframe (5 minutes, 1 hour, 6 hours or 24 hours) across every venue
          Jupiter indexes. <strong>Markets</strong> lists only pools that pair the exact verified mint with canonical USDC or SOL; Pump.fun is excluded. Pool volumes
          are per market and need not add up to the headline Volume.
        </p>
        <p>
          <strong>Transfer fee</strong> is read directly from the token’s mint account. Some Token-2022 assets charge a fee on every transfer — including swaps and
          adding or removing liquidity — so repeated LP actions compound the cost. “0% · mutable” means the fee is zero today but an authority can change it.
        </p>
        <p className="muted small">Solume is a read-only discovery tool. Nothing here is investment advice. Data can be delayed or incomplete.</p>
      </section>
    </div>
  );
}
