import type { ReactNode } from "react";
import { navigate } from "../hooks/useRouter";

function Section({
  id,
  title,
  children,
}: {
  id: string;
  title: string;
  children: ReactNode;
}) {
  return (
    <section className="about-section" aria-labelledby={`about-${id}`}>
      <h2 id={`about-${id}`}>{title}</h2>
      <div className="about-body">{children}</div>
    </section>
  );
}

/** One "term — meaning" row (verification states, timeframes, volumes). */
function Row({ term, children }: { term: ReactNode; children: ReactNode }) {
  return (
    <div className="about-row">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * The public explanation of what Solume shows and how to read it: short sections a reader can
 * scan, in the product's own terms. No internal pipeline, candidate or operational detail.
 */
const TOC: { id: string; title: string }[] = [
  { id: "what", title: "What is Solume?" },
  { id: "how", title: "How to use Solume" },
  { id: "lp", title: "LP Score" },
  { id: "timeframes", title: "Timeframes" },
  { id: "volume", title: "Token volume vs pool volume" },
  { id: "liquidity", title: "Liquidity (TVL)" },
  { id: "verification", title: "Verification" },
  { id: "fees", title: "Transfer fees" },
  { id: "live", title: "Live data" },
  { id: "disclaimer", title: "Disclaimer" },
];

export function AboutPage() {
  return (
    <div className="page about">
      <div className="page-head">
        <h1>About Solume</h1>
        <p className="page-lede">How to read the scanner, in the product's own terms.</p>
      </div>
      <div className="about-layout">
      <nav className="about-toc" aria-label="On this page">
        <ul>
          {TOC.map((t) => (
            <li key={t.id} className="about-toc-item">
              <a href={`#about-${t.id}`}>{t.title}</a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="about-content">

      <Section id="what" title="What is Solume?">
        <p>
          Solume is a live scanner for tokenized assets on Solana, focused on
          finding and comparing <strong>Meteora</strong> liquidity-pool
          opportunities. It is read-only: no wallet, no sign-in, no paid data.
        </p>
        <p>
          It covers genuine tokenized assets — stocks, ETFs, private and pre-IPO
          equity, treasuries, commodities, funds and credit — where Solume has
          sufficient verification evidence for the exact Solana mint. It is a
          market-data and discovery tool, not investment tooling.
        </p>
      </Section>

      <Section id="how" title="How to use Solume">
        <ol className="about-steps">
          <li>
            <span className="about-step">
              <strong>Choose a timeframe</strong> — 5M, 1H, 6H or 24H. Every
              activity figure on the page follows it.
            </span>
          </li>
          <li>
            <span className="about-step">
              <strong>Review token-market activity</strong> — price, price
              change, token volume and the price trend show how active the asset
              is right now.
            </span>
          </li>
          <li>
            <span className="about-step">
              <strong>
                Compare the asset’s SOL LP Score and USDC LP Score
              </strong>{" "}
              — its best SOL-quoted and best USDC-quoted Meteora pool for the
              timeframe.
            </span>
          </li>
          <li>
            <span className="about-step">
              <strong>Inspect the individual Meteora pools</strong> — volume,
              fees, liquidity, LP Score, LP Yield, Vol/TVL and the pool
              configuration; open “View other pools” for the rest.
            </span>
          </li>
          <li>
            <span className="about-step">
              <strong>Follow the links</strong> — Meteora, GMGN, DEX Screener,
              Solscan and Solana Explorer — when deeper analysis is needed.
            </span>
          </li>
        </ol>
      </Section>

      <Section id="lp" title="LP Score">
        <p>
          The LP Score is a <strong>relative opportunity ranking</strong>, not a
          predicted return. It compares each eligible Meteora pool with the
          other scoreable pools for the selected timeframe: pools that generate
          more LP fees and trading activity relative to the liquidity competing
          for those fees generally rank more highly.
        </p>
        <p>
          It weighs fee efficiency (65 %), trading volume relative to liquidity
          (25 %) and absolute volume (10 %), so a tiny pool with one trade
          cannot top the list on ratios alone.
        </p>
        <dl className="about-rows">
          <Row term="0 – 100">
            A higher score means the pool ranks more attractively relative to
            the current comparison universe for that timeframe.
          </Row>
          <Row term="100">
            Does <strong>not</strong> mean guaranteed profit — only that the
            pool ranks at the top right now.
          </Row>
          <Row term="SOL / USDC">
            The two scores are calculated independently, each from the asset’s
            pools quoted in that currency; the card names the pool each one
            comes from.
          </Row>
          <Row term="Transfer fees">
            Shown separately beside the score, never hidden inside it.
          </Row>
          <Row term="—">
            A pool is scored only when its volume, LP fees and liquidity are all
            current; otherwise it shows no score.
          </Row>
        </dl>
      </Section>

      <Section id="timeframes" title="Timeframes">
        <dl className="about-rows">
          <Row term="5M">
            Uses Meteora’s most recent <strong>complete</strong> five-minute
            interval, not an exact now-minus-five-minutes window, because
            Meteora’s history works in fixed five-minute buckets and exposes no
            finer granularity. The exact interval is shown in the scanner beside
            the figures.
          </Row>
          <Row term="1H · 24H">
            Meteora’s own rolling one-hour and 24-hour figures, current to the
            last refresh.
          </Row>
          <Row term="6H">
            Built from Meteora’s five-minute history: the last 72 complete
            intervals plus the in-progress one, so the most recent activity is
            included.
          </Row>
        </dl>
      </Section>

      <Section id="volume" title="Token volume vs pool volume">
        <dl className="about-rows">
          <Row term="Token volume">
            The asset-level figure on each card: trading activity for the token
            across the Solana venues indexed by Solume’s token-market source. It
            is not Meteora volume.
          </Row>
          <Row term="Pool volume">
            The Volume inside a pool row: trading activity for that specific
            Meteora pool over the selected timeframe.
          </Row>
        </dl>
      </Section>

      <Section id="liquidity" title="Liquidity (TVL)">
        <p>
          A pool row’s <strong>Liquidity</strong> is the current total value
          locked in that Meteora pool. It is current pool state and means the
          same thing on 5M, 1H, 6H and 24H: the timeframe changes the activity
          (volume and fees) being compared against that current liquidity, never
          the liquidity itself.
        </p>
      </Section>

      <Section id="verification" title="Verification">
        <p>
          Anyone can create a token called “AAPL”, so Solume identifies assets
          by their exact mint address, never by name or ticker.
        </p>
        <dl className="about-rows">
          <Row term="Verified">
            The exact Solana mint has been confirmed by the issuer or another
            first-party source.
          </Row>
          <Row term="Verified independently">
            The exact mint has sufficient corroborating evidence from trusted
            independent sources.
          </Row>
        </dl>
      </Section>

      <Section id="fees" title="Transfer fees">
        <p>
          Some Token-2022 assets charge a transfer fee whenever tokens move.
          Solume highlights these because the fee can materially affect entering
          a position, exiting it, repositioning liquidity and the overall
          realised return. If the fee is marked mutable, the token’s authority
          may be able to change it.
        </p>
      </Section>

      <Section id="live" title="Live data">
        <dl className="about-rows">
          <Row term="≤ 60 s">
            Solume treats a current market value as live only when it was
            refreshed within the last 60 seconds.
          </Row>
          <Row term="Updates">
            Routine background updates keep the existing, still-valid values
            visible until their replacements arrive — values are never flashed
            to “—” just because an update is in progress.
          </Row>
          <Row term="Expiry">
            If a value cannot be refreshed before it is older than 60 seconds,
            Solume stops showing it as current.
          </Row>
          <Row term="Updated Xs">
            How fresh a pool row’s current values are (the time since they were
            fetched).
          </Row>
          <Row term="5M timing">
            At 5M the measurement interval is shown separately from freshness,
            because 5M uses the last complete five-minute interval.
          </Row>
        </dl>
      </Section>

      <Section id="disclaimer" title="Disclaimer">
        <p>
          Solume is a market-data and discovery tool, not financial advice. LP
          Scores are comparative indicators only and do not predict profit.
          Always review the underlying pool, asset, transfer fees and risks
          before making a decision.
        </p>
        <p className="about-support">
          Solume is free to use.{" "}
          <a
            href="/support"
            onClick={(e) => {
              e.preventDefault();
              navigate("/support");
            }}
          >
            Find it useful? Buy me a coffee.
          </a>
        </p>
      </Section>
      </div>
      </div>
    </div>
  );
}
