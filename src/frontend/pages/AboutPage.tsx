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
  { id: "underlying", title: "Underlying market intelligence" },
  { id: "closed", title: "What happens when stock markets are closed?" },
  { id: "disclaimer", title: "Disclaimer" },
];

const BITQUERY_WEEKEND = "https://bitquery.io/investigations/tokenized-stocks-weekend-trading";
const BITQUERY_SOLANA = "https://www.bitquery.io/investigations/solana-tokenized-stocks-xstocks";

function Ext({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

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

      <Section id="underlying" title="Underlying market intelligence">
        <p>
          A tokenized stock trades on Solana around the clock, while the share it
          represents trades on an exchange with sessions, holidays and a daily close.
          The two can therefore diverge: the on-chain token keeps pricing new
          information while the underlying market is closed, and the last
          traditional-market figure stays where it was until trading resumes.
        </p>
        <p>
          Solume shows the traditional-market figure as a{" "}
          <strong>reference</strong>, not as a guarantee of fair value, and always
          labels the session, the source and the timestamp. During a live US session
          it uses the labelled market-data feed; while the exchange is closed it
          deliberately shows the <strong>last close</strong> with its session (for
          example <em>LAST CLOSE · FRI 16:00 ET</em>) rather than pretending to have a
          live price.
        </p>
        <dl className="about-rows">
          <Row term="Underlying">
            The reference price of the listed underlying, with its source and age
            (for example <em>IEX reference · 8s</em>).
          </Row>
          <Row term="Token / underlying">
            The token’s current price relative to that reference:
            ((token ÷ reference) − 1) × 100. A positive value is a{" "}
            <strong>premium</strong> (token above the reference), a negative value a{" "}
            <strong>discount</strong> (token below it). Neither is inherently good or
            bad, so Solume shows the direction in neutral text; what it highlights is
            the <strong>absolute size</strong> of the gap. Against a carried-over close
            the label reads <em>Token / last close</em>.
          </Row>
          <Row term="Divergence risk">
            A small badge classifies the absolute gap, the same way for a premium and a
            discount. Against a <strong>live</strong> reference (pre-market, core,
            after-hours or the overnight session) a gap of 1–2 % reads{" "}
            <em>Elevated convergence risk</em>, 2–4 % <em>High convergence risk</em> and
            4 % or more <em>Extreme divergence</em>; 0.5–1 % is merely noted. Against the{" "}
            <strong>last close</strong> the bands are wider and the wording is
            “repricing” rather than “convergence” — 2–4 % <em>Elevated repricing risk</em>,
            4 % or more <em>High repricing risk</em>, 1–2 % noted — because a gap against
            a deliberately stale close may reflect information released while the
            market was closed rather than a token mispricing. A large gap against a live
            market may indicate elevated convergence or repricing risk; it never says
            which price will move. These thresholds are intentionally conservative
            starting heuristics, not statistically derived Solume findings, and may be
            refined with Solume’s accumulated five-minute research data. The badge does
            not feed the LP Score, Vol/TVL or any ranking.
          </Row>
          <Row term="Session">
            Where the underlying market is in its day: pre-market, core, after-hours,
            the US overnight session, or closed, from the exchange calendar (holidays
            and early closes included), in New York time.
          </Row>
          <Row term="Premium ≠ signal">
            A premium does <strong>not</strong> mean the stock will rise, and a
            discount does <strong>not</strong> mean the token must rise. Solume does
            not call this arbitrage and never turns it into a buy or sell
            recommendation; the LP Score ignores it entirely.
          </Row>
          <Row term="Three ways to converge">
            A gap can close because the <strong>token</strong> moves back towards
            the underlying when liquidity and arbitrage return; because the{" "}
            <strong>underlying</strong> moves towards the token when trading
            resumes and reflects information released while the exchange was
            closed; or because <strong>both</strong> adjust as broader price
            discovery resumes. These are conceptual scenarios, not research
            findings. Solume cannot know in advance which path will occur.
          </Row>
          <Row term="Source">
            US underlying references are supplied using Alpaca market data. The free
            live US feed uses IEX, a single US exchange rather than the consolidated
            SIP, and overnight values may use Alpaca’s indicative overnight feed.
            Solume always labels the session/source and timestamp. Small differences
            from other market pages are expected, and precision is not overstated:
            when a quote is stale, one-sided, inverted or otherwise fails Solume’s
            checks, the card shows — instead of a manufactured figure.
          </Row>
          <Row term="Scope (v1)">
            US-listed equities and ETFs only, mapped by the exact Solana mint from the
            issuer’s own record. Private and pre-IPO exposure (for example OpenAI or
            Anduril tokens) has no listed underlying and shows —, as do non-US
            listings, treasuries, bonds, funds and commodities not tied to a specific
            listed fund. Where a company is listed, only tokens whose issuer ties the
            mint to that listing are priced: Backpack’s and xStocks’ SPCX tokens
            reference SpaceX’s Nasdaq listing (SPCX), while PreStocks’ and Tessera’s
            SpaceX tokens are private-market exposure and show —.
          </Row>
        </dl>
      </Section>

      <Section id="closed" title="What happens when stock markets are closed?">
        <p>
          Two external studies by Bitquery (not Solume research) describe how
          tokenized stocks behaved around market closes. They are summarised here as
          published; past patterns do not guarantee future behaviour.
        </p>
        <dl className="about-rows">
          <Row
            term={
              <Ext href={BITQUERY_WEEKEND}>
                Tokenized Stocks Trade All Weekend but Price In Monday Late
              </Ext>
            }
          >
            The study examined 13 weekends, six issuers and 132 stocks. By 6pm
            Sunday ET the typical token had incorporated about 10% of the eventual
            Monday opening move, with the direction correct around 56% of the time;
            by 9am Monday it had incorporated about 85% of the move, and much of the
            catch-up occurred after traditional futures and overnight markets
            reopened.
          </Row>
          <Row
            term={
              <Ext href={BITQUERY_SOLANA}>
                The Stock Market That Took a Holiday It Had Never Heard Of
              </Ext>
            }
          >
            The Solana study analysed 1,785,543 trades across 82 tickers. 60.98% of
            weekday volume occurred during the 6½-hour US regular session and the
            first 30 minutes after the opening bell accounted for 17.87% of daily
            volume. The measured mean closing-price deviation was +0.022%, and 98.2%
            of measured token-days were within 1% of the underlying closing price.
          </Row>
        </dl>
        <ul className="about-refs">
          <li className="about-ref">
            Research 1: <Ext href={BITQUERY_WEEKEND}>{BITQUERY_WEEKEND}</Ext>
          </li>
          <li className="about-ref">
            Research 2: <Ext href={BITQUERY_SOLANA}>{BITQUERY_SOLANA}</Ext>
          </li>
        </ul>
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
