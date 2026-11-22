import { usePageMeta } from '../hooks/usePageMeta';
import { navigate } from '../hooks/useRouter';
import { SocialLinks } from '../components/SocialLinks';
import { OPERATOR } from '../lib/operator';

/** Terms of use and the risk disclosures, in factual wording. The operator is described, not named, while the site is private (lib/operator.ts). */
export function LegalPage() {
  usePageMeta('Terms and risk disclosures — Solume', 'Who operates Solume, what the site is and is not, the risks of tokenised stocks and liquidity provision, and the terms that apply to using it.');
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>Terms of use and risk disclosures</h1>
          <p className="muted small">Last updated {OPERATOR.updated}.</p>
        </div>

        <h2>Who operates Solume</h2>
        <p>
          Solume is an independent analytics tool. Its operator is not authorised or regulated by the Financial Conduct Authority or any other
          financial regulator.
        </p>
        <div className="about-social">
          <span className="muted">Questions or complaints: contact the operator on</span>
          <SocialLinks compact />
        </div>

        <h2>What Solume is, and is not</h2>
        <p>
          Solume is an informational market-analytics tool. It displays measurements of public market activity: token prices and volume, liquidity-pool
          volume, fees and liquidity, relative rankings of observed pool activity, and reference data about the stocks that tokens track. It does not
          execute trades, connect to wallets, hold or transfer anyone’s funds, open accounts, or give personalised financial advice.
        </p>
        <p>
          Nothing on Solume is financial, investment, legal or tax advice, an offer, an invitation or a recommendation to buy, sell, hold or provide
          liquidity in any asset. The figures are measurements and relative rankings of recent activity; they are not predictions, and a high score or
          ratio is no guide to future results. Links to Meteora, DEX Screener, GMGN, Solscan or any other site are references to third-party services,
          not endorsements; what you do there is between you and that service.
        </p>

        <h2>Risk disclosures</h2>
        <ul>
          <li>
            <strong>Tokenised stocks are not the shares they track.</strong> They are tokens issued by a company under that issuer’s terms, which Solume
            does not read or assess. Several issuers whose tokens appear on Solume state that their products are not offered to retail investors in the
            United Kingdom or other jurisdictions. Solume lists what trades on-chain; it makes no statement about whether any token may be bought or held
            where you are.
          </li>
          <li>
            <strong>Cryptoassets are high risk.</strong> Prices can move sharply and you may lose all of the money you put in. Cryptoasset investments
            are generally not covered by the Financial Services Compensation Scheme or the Financial Ombudsman Service in the UK.
          </li>
          <li>
            <strong>Providing liquidity carries its own risks</strong>, including impermanent loss, positions moving out of range, thin liquidity, price
            impact, smart-contract failure and token-level mechanisms such as transfer fees, freezes or upgrades. Fees earned may not cover losses.
          </li>
          <li>
            <strong>Data can be delayed, incomplete or wrong.</strong> Every figure comes from a third-party source with its own coverage, timing and
            failure modes; Solume shows each figure with its source and measurement window and withdraws values that are too old, but it cannot
            guarantee accuracy. Token volume and pool volume are measured by different sources over different windows and are not reconciled.
          </li>
        </ul>

        <h2>Using the site</h2>
        <p>
          Solume is provided free of charge, as is and as available, without warranty of any kind. To the fullest extent permitted by law, the operator
          accepts no liability for any loss arising from use of the site or reliance on its contents. Automated access is limited to reasonable use;
          the API is for the site’s own pages and may be rate-limited or withdrawn. Solume’s use of third-party data is subject to those providers’
          terms, and the display of data on Solume grants you no licence to redistribute it.
        </p>

        <h2>Data sources and attribution</h2>
        <p>
          Token prices, volume and price changes are provided by Jupiter (
          <a href="https://jup.ag/" target="_blank" rel="noopener noreferrer">
            Powered by Jupiter
          </a>
          ). Liquidity-pool data comes from Meteora’s public data API. Where shown, US stock reference prices, sessions and bars come from Alpaca
          Markets. Token settings such as transfer fees are read from public Solana RPC endpoints, and the list of genuine tokens from issuer
          catalogues and independent registries. Each figure’s source and measurement window are described on the About page.
        </p>

        <h2>Tips</h2>
        <p>
          The Support page offers a way to tip the operator. Tips are voluntary gifts, are not payments for goods or services, buy nothing and are not
          refundable. Card tips are processed by Stripe under Stripe’s terms; crypto tips are irreversible on-chain transfers.
        </p>

        <h2>Law</h2>
        <p>These terms are governed by the law of England and Wales. They may change; the date at the top is the date of the last change.</p>

        <p className="about-support">
          <a
            href="/privacy"
            onClick={(e) => {
              e.preventDefault();
              navigate('/privacy');
            }}
          >
            Privacy
          </a>
        </p>
      </article>
    </div>
  );
}
