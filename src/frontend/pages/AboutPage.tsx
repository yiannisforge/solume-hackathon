import { navigate } from '../hooks/useRouter';

export function AboutPage() {
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>About Solume</h1>
        </div>

        <h3>What is Solume?</h3>
        <p>
          Solume is a live scanner for genuine tokenized assets on Solana — tokenized stocks, ETFs, pre-IPO equity, treasuries, commodities, funds and credit —
          focused on discovering attractive <strong>Meteora</strong> liquidity pools. It is read-only: no wallet, no sign-in, no paid data.
        </p>

        <h3>How to use it</h3>
        <ol>
          <li>Choose a timeframe: 5M, 1H, 6H or 24H. Every figure on the page follows it.</li>
          <li>Compare each asset’s Token Volume, price change and Price Trend to see what is active right now.</li>
          <li>Compare LP Scores to see where liquidity has been earning the most relative to its size.</li>
          <li>Inspect the asset’s best Meteora USDC and SOL pools (volume, fees, liquidity, LP Yield, Vol/TVL), and open the other pools when there are more.</li>
          <li>Use the Meteora, GMGN, DEX Screener and explorer icons to investigate further and act on Meteora itself.</li>
        </ol>
        <p>
          <strong>Token Volume</strong> is the asset’s trading volume across every Solana venue Jupiter indexes — how active the token is. It is not Meteora pool
          volume; each pool row shows that pool’s own volume.
        </p>

        <h3>LP Score</h3>
        <p>
          The LP Score (0–100) is a relative ranking of Meteora liquidity opportunities for the selected timeframe. For each pool it looks at three things over
          that timeframe:
        </p>
        <ul>
          <li>how much LP fee income the pool generated relative to its liquidity;</li>
          <li>how much trading turnover it saw relative to its liquidity;</li>
          <li>whether it carried meaningful absolute activity, so a tiny pool with one trade cannot top the list on ratios alone.</li>
        </ul>
        <p>
          Each pool is ranked against every other scoreable Meteora pool for that timeframe. An asset’s LP Score is its best pool; the card names it. A score of
          100 does <strong>not</strong> mean guaranteed profit — it means the pool ranks very highly relative to the others right now. A pool is only scored when
          its volume, LP fees and liquidity are all current; otherwise it shows —. The ≈ mark means part of the input is estimated (only ever for fixed-fee
          pools), and THIN marks pools with very little liquidity.
        </p>

        <h3>Verification</h3>
        <p>Anyone can create a token called “AAPL”, so Solume identifies assets by their exact mint address, never by name or ticker.</p>
        <ul>
          <li>
            <strong>Verified</strong> — the exact mint is confirmed by the issuer or another first-party source.
          </li>
          <li>
            <strong>Verified (independent)</strong> — the exact mint is confirmed by sufficient trusted independent evidence.
          </li>
        </ul>

        <h3>Data freshness</h3>
        <p>
          Current market values must have been refreshed within the last 60 seconds, or Solume stops showing them as current (they become —). During routine
          background refreshes, previous still-fresh values remain visible until their replacements arrive, so the page never flashes blank. The indicator at the
          top right reads “Live · 23s” (how long ago the oldest value on screen was fetched) or “Updating…”.
        </p>
        <p>
          One nuance at <strong>5M</strong>: Meteora reports pool activity in whole 5-minute buckets, so the Meteora pool volume, fees and LP Score at 5M measure
          the <strong>last complete 5-minute interval</strong> (for example 14:30–14:35 UTC), which ended up to five minutes before the fetch — not a rolling five
          minutes ending now. The interval is named beside the indicator and in each figure’s tooltip. At 6H the window runs through the in-progress bucket to the
          fetch, and 1H and 24H are Meteora’s own rolling figures. The token-level price change and volume are always Jupiter’s rolling figures.
        </p>

        <h3>Transfer fees</h3>
        <p>
          Some Token-2022 assets charge a fee on every transfer — including swaps and adding or removing liquidity — which can affect trading and LPing. Solume
          reads the fee from the mint itself and shows it on the card and beside the LP Score. It is not included in the score.
        </p>

        <h3>Disclaimer</h3>
        <p>
          Solume is a market-data and scanner tool. It is not financial advice. LP Scores are comparative signals, not profitability guarantees. Always do your own
          research before providing liquidity.
        </p>
        <p className="footnote">
          Solume is free to use.{' '}
          <a
            href="/support"
            onClick={(e) => {
              e.preventDefault();
              navigate('/support');
            }}
          >
            Find it useful? Buy me a coffee.
          </a>
        </p>
      </article>
    </div>
  );
}
