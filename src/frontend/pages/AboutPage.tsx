import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { TIMEFRAMES, TIMEFRAME_LABEL_SHORT } from '../../shared/domain';
import { dexFamilyName } from '../../shared/eligibility';
import { familiesText } from '../../shared/venues';
import { navigate } from '../hooks/useRouter';
import { LegalLinks } from '../components/LegalLinks';
import { SocialLinks } from '../components/SocialLinks';
import { usePageMeta } from '../hooks/usePageMeta';
import { CoinGeckoCredit, TokenSourceLine } from '../components/DataCredit';
import { useDexes, useMarketActivity, useTokenMarket } from '../lib/dexes';

/*
 * The public guide: what Solume is, what every figure on the dashboard means, where the data comes from, which
 * timeframes carry which figures, how fresh the data is, the risks, and a FAQ. Every technical statement here is
 * traced to the implementation (the audit is kept with the release notes); nothing describes a planned feature.
 */

const TOC: { id: string; title: string }[] = [
  { id: 'what', title: 'What is Solume?' },
  { id: 'dashboard', title: 'Understanding the dashboard' },
  { id: 'sources', title: 'Data sources' },
  { id: 'timeframes', title: 'Timeframes and availability' },
  { id: 'freshness', title: 'Freshness and accuracy' },
  { id: 'risks', title: 'Risks and limitations' },
  { id: 'faq', title: 'FAQ' },
];

const LINKS = {
  jupiter: 'https://dev.jup.ag/docs/token-api/v2',
  jupiterSite: 'https://jup.ag/',
  coingecko: 'https://docs.coingecko.com/',
  meteoraDlmm: 'https://docs.meteora.ag/overview/products/dlmm/what-is-dlmm',
  meteoraDamm: 'https://docs.meteora.ag/overview/products/damm-v2/what-is-damm-v2',
  meteoraDlmmPro: 'https://docs.meteora.ag/core-products/dlmm-pro/what-is-dlmm-pro',
  meteoraApi: 'https://docs.meteora.ag/',
  alpaca: 'https://docs.alpaca.markets/docs/about-market-data-api',
  alpacaFeeds: 'https://docs.alpaca.markets/docs/real-time-stock-pricing-data',
  solanaRpc: 'https://solana.com/docs/rpc',
  token2022: 'https://solana.com/docs/tokens/extensions/transfer-fee',
  xstocks: 'https://xstocks.com/',
  backpack: 'https://backpack.exchange/',
  ondo: 'https://ondo.finance/',
  superstate: 'https://superstate.com/',
  prestocks: 'https://prestocks.com/',
  rwaSonar: 'https://rwasonar.com/',
  tokensXyz: 'https://tokens.xyz/',
  jupiterVerified: 'https://station.jup.ag/',
};

function Ext({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** In-page link to a section or FAQ group. */
function Jump({ to, children }: { to: string; children: ReactNode }) {
  return <a href={`#about-${to}`}>{children}</a>;
}

function Section({ id, title, lede, children }: { id: string; title: string; lede?: ReactNode; children: ReactNode }) {
  return (
    <section className="about-section" aria-labelledby={`about-${id}`}>
      <h2 id={`about-${id}`}>{title}</h2>
      {lede ? <p className="about-lede">{lede}</p> : null}
      <div className="about-body">{children}</div>
    </section>
  );
}

function Sub({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <div className="about-sub" id={`about-${id}`}>
      <h3>{title}</h3>
      {children}
    </div>
  );
}

/** One "term — meaning" row. */
function Row({ term, children }: { term: ReactNode; children: ReactNode }) {
  return (
    <div className="about-row">
      <dt>{term}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Note({ tone = 'info', children }: { tone?: 'info' | 'warn'; children: ReactNode }) {
  return (
    <p className={`about-note about-note-${tone}`} role="note">
      {children}
    </p>
  );
}

/** A responsive table: on phones each cell carries its column name (data-label) and the rows stack. */
function Table({ caption, head, rows, kind }: { caption: string; head: readonly string[]; rows: readonly (readonly ReactNode[])[]; kind: 'sources' | 'avail' | 'fresh' }) {
  return (
    <div className="about-table-wrap">
      <table className={`about-table about-table-${kind}`}>
        <caption>{caption}</caption>
        <thead>
          <tr>
            {head.map((h) => (
              <th key={h} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              {r.map((cell, j) => (j === 0 ? <th key={j} scope="row">{cell}</th> : <td key={j} data-label={head[j]}>{cell}</td>))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const DEX_POOL_TYPES: Record<string, string> = {
  meteora: 'DLMM, DLMM Pro and DAMM v2',
  raydium: 'CLMM, CPMM and the classic AMM',
  orca: 'Whirlpools and Splash pools',
};

/** "<b>Meteora</b>, <b>Raydium</b> and <b>Orca</b>". */
function DexNames({ dexes, detail = false }: { dexes: readonly string[]; detail?: boolean }) {
  return (
    <>
      {dexes.map((f, i) => (
        <Fragment key={f}>
          {i > 0 ? (i === dexes.length - 1 ? ' and ' : ', ') : null}
          <strong>{dexFamilyName(f)}</strong>
          {detail ? ` (${DEX_POOL_TYPES[f]})` : null}
        </Fragment>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// FAQ

interface FaqEntry {
  q: string;
  a: ReactNode;
}
interface FaqGroup {
  id: string;
  title: string;
  items: FaqEntry[];
}

/**
 * `two`: under the CoinGecko token-market provider the token figures have two named sources — CoinGecko for the price
 * (Jupiter where its price cannot stand), Jupiter for token volume, CoinGecko's covered pools for 15M / 30M volume —
 * so the answers about token figures describe both. `activity`: the Market Intelligence panel is on. With
 * neither, every answer — and the number of answers — is exactly what it was with one source.
 */
function faqGroups(dexes: readonly string[], tmLabel: string, two: TwoSources | null = null, activity = false): FaqGroup[] {
  const dex = familiesText(dexes);
  // Who reports an asset's price, and where its price samples come from.
  const priceSource = two ? `${two.primary}, or ${two.fallback} for an asset marked “via ${two.fallback}”` : tmLabel;
  const upstream = two || activity ? 'CoinGecko, Jupiter, Meteora or Alpaca' : 'Jupiter, Meteora or Alpaca';
  return [
    {
      id: 'faq-general',
      title: 'General',
      items: [
        {
          q: 'What is Solume?',
          a: (
            <>
              A free, read-only analytics and discovery dashboard for tokenised stocks and other real-world assets on Solana. It shows each asset’s
              token price and volume, its {dex} liquidity pools with their fees, liquidity and LP Score, and the price of the underlying stock for
              comparison. See <Jump to="what">What is Solume?</Jump>.
            </>
          ),
        },
        { q: 'Is Solume free?', a: <>Yes. There is no sign-in, no wallet connection and no paid tier. If you find it useful you can support it on the Support page.</> },
        {
          q: 'Can I trade or provide liquidity directly through Solume?',
          a: (
            <>
              No. Solume never asks for a wallet and never sends a transaction. The pool links open the pool on Meteora (and the token on DEX Screener,
              Solscan or GMGN) where you decide what to do yourself.
            </>
          ),
        },
        {
          q: dexes.length === 1 ? `Why does Solume only show ${dex} pools?` : 'Which DEXes does Solume track?',
          a: (
            <>
              {dexes.length === 1 ? (
                <>
                  Solume tracks the DEX it can measure end to end today: {dex}’s own data API reports pool volume, LP fees and liquidity for the
                  pools it lists, including 5-minute history. Raydium and Orca pools are not currently tracked, so a token’s activity on those venues is
                  not part of any pool figure here{' '}
                  {two ? (
                    <>
                      (it is still inside the asset-level <em>token volume</em>, which comes from {two.fallback} and covers every venue {two.fallback}{' '}
                      indexes; at 15M and 30M the card’s <em>covered-pool volume</em> adds up every pool of the token that {two.primary} indexes and
                      Solume tracks, on any DEX).
                    </>
                  ) : (
                    <>
                      (it is still inside the asset-level <em>token volume</em>, which comes from {tmLabel}).
                    </>
                  )}
                </>
              ) : (
                <>Solume tracks {dex}. Each DEX is measured separately and scored only against its own pools.</>
              )}
            </>
          ),
        },
        {
          q: 'What are tokenised stocks?',
          a: (
            <>
              Solana tokens issued by a company (the <em>issuer</em>, for example Backed’s xStocks or Backpack Securities) that are designed to track the
              price of a specific stock, ETF or fund. They trade on Solana around the clock, in liquidity pools against SOL or USDC.
            </>
          ),
        },
        {
          q: 'Are tokenised stocks the same as owning shares?',
          a: (
            <>
              Not necessarily. What a token entitles its holder to — if anything beyond price exposure — depends entirely on the issuer’s terms.
              Solume does not read or assess those terms; it only confirms that a mint address is the one the issuer (or independent registries)
              publish, and measures how it trades. Read the issuer’s documentation before assuming any shareholder rights, dividends or redemption.
            </>
          ),
        },
        {
          q: 'Where does Solume obtain its data?',
          a: (
            <>
              {two ? `Token prices and price changes from ${two.primary} — or from ${two.fallback}, for an asset ${two.primary} cannot price — and token volume from ${two.fallback}` : 'Token prices, volume and price changes from Jupiter'}; pool
              volume, fees and liquidity from {dex}’s data API; where underlying market data
              is enabled, stock prices, sessions and bars from Alpaca Markets; Token-2022 transfer fees from public Solana RPC; and the list of genuine
              mints from issuer catalogues and independent registries.{activity ? ' The Market Intelligence panel uses CoinGecko’s on-chain pool data.' : ''} Everything
              is listed in <Jump to="sources">Data sources</Jump>.
            </>
          ),
        },
      ],
    },
    {
      id: 'faq-data',
      title: 'Data and timeframes',
      items: [
        {
          q: 'Why are some values missing on the 15-minute and 30-minute timeframes?',
          a: (
            <>
              {two ? (
                <>
                  Token volume comes from {two.fallback}, which reports 5-minute, 1-hour, 6-hour and 24-hour windows only, and Solume does not estimate
                  a 15M or 30M token volume from overlapping windows. At 15M and 30M an asset priced by {two.primary} shows{' '}
                  <em>covered-pool volume</em> instead — the volume {two.primary} reports for the token’s pools that Solume tracks, added up, which
                  is not token-wide volume — and an asset marked <em>via {two.fallback}</em> shows —. The 15M and 30M price change is Solume’s own
                  for every asset: the current price against Solume’s sample of it from 15 or 30 minutes earlier (the two times are in its tooltip).
                </>
              ) : (
                <>
                  Token volume comes from {tmLabel}, which reports 5-minute, 1-hour, 6-hour and 24-hour windows only. Solume does not estimate a 15M or
                  30M token volume from overlapping windows or from pool volume, so that cell shows —. The 15M and 30M price change is Solume’s own: the
                  current {tmLabel} price against Solume’s sample of it from 15 or 30 minutes earlier (the two times are in its tooltip).
                </>
              )}{' '}
              Pool volume, fees, LP Score, highs/lows and the price trend are available at 15M and 30M because Solume builds them itself. See the{' '}
              <Jump to="timeframes">availability table</Jump>.
            </>
          ),
        },
        {
          q: 'How are the 15-minute and 30-minute price changes calculated?',
          a: (
            <>
              {two ? (
                <>
                  Neither source reports them, so Solume compares the asset’s current price with the price Solume itself recorded about 15 or 30
                  minutes earlier: ((current price ÷ earlier price) − 1) × 100. Solume records the price at every refresh (about once a minute for
                  assets with pools), from whichever source prices the asset at that moment. For an asset priced by {two.primary}, the 5M, 1H and 6H
                  changes are computed the same way, because {two.primary}’s own token-level price change covers 24H only.
                </>
              ) : (
                <>
                  {tmLabel} has no 15M or 30M window, so Solume compares the current {tmLabel} price with the price Solume itself recorded about 15 or
                  30 minutes earlier: ((current price ÷ earlier price) − 1) × 100. Solume records {tmLabel}’s price at every refresh (about once a minute
                  for assets with pools).
                </>
              )}{' '}
              The earlier price must lie within 90 seconds of the target time; otherwise the cell shows — rather than an
              interpolated figure. The tooltip names both times. After a restart the recent prices are reloaded from Solume’s stored history, so the
              figure returns at the next refresh.
            </>
          ),
        },
        {
          q: 'Why can a single pool show more volume than the token volume?',
          a: (
            <>
              They come from different sources over different intervals.{' '}
              {two ? (
                <>
                  Token volume is {two.fallback}’s rolling window, ending when {two.fallback} last updated the token, across every venue it indexes.
                  (At 15M and 30M the card shows covered-pool volume instead: {two.primary}’s figures for the token’s covered pools, added up,
                  each ending when that pool was last read.)
                </>
              ) : (
                <>
                  Token volume is {tmLabel}’s rolling window, ending when {tmLabel} last updated the token, across every venue it indexes.
                </>
              )}{' '}
              Pool volume is {dex}’s figure for one pool: the last complete 5-minute buckets at
              5M, 15M and 30M, and {dex}’s own rolling figure at 1H and 24H. Over a short window a burst of trades can fall inside one interval and
              outside the other, so one pool can exceed the {two ? 'headline' : 'token'} figure. Neither is adjusted to match the other.
            </>
          ),
        },
        {
          q: 'Why do some metrics show a dash (—)?',
          a: (
            <>
              A dash means “no defensible figure right now”, never zero. Common reasons: the source has no window for that timeframe; a pool has not
              been refreshed within 15 minutes; fewer than 20 pools traded so no LP Score is published; the underlying has no live quote that passes the
              quality checks; too few price samples fall inside the window. Hover (or tap) the dash — the tooltip names the reason.
            </>
          ),
        },
        {
          q: 'Why is the token price different from the underlying stock price?',
          a: (
            <>
              They are two different markets. The token price is what the token last traded at on Solana (as reported by {priceSource}); the underlying
              price is a reference from the US market via Alpaca. The gap is shown as a premium or discount and can come from on-chain liquidity,
              arbitrage activity, the stock market being closed, or the timing of the two feeds. See{' '}
              <Jump to="premium">Premium / discount</Jump>.
            </>
          ),
        },
        {
          q: 'Why does the underlying price sometimes stop updating?',
          a: (
            <>
              Outside a US session there is no live quote, so Solume deliberately shows the <strong>last close</strong> with its date and time (the
              label says so) rather than a stale “live” price. During a session a reference can also be withheld — shown as — with the reason — when
              the quote is older than 5 minutes, one-sided, inverted or wider than 2 % of the price, when a stock split is pending, or when the feed
              moved more than 35 % in a day.
            </>
          ),
        },
        {
          q: 'Why do prices change when the US stock market is closed?',
          a: (
            <>
              Solana trades 24/7, so the token keeps pricing new information while the exchange is shut; the underlying reference stays at the last
              close until trading resumes. That is why the comparison label switches to <em>Token / last close</em> and the divergence badge uses wider
              bands against a close.
            </>
          ),
        },
        {
          q: 'What does SAMPLED mean next to the on-chain high / low?',
          a: (
            <>
              The on-chain high and low are the highest and lowest of the token prices Solume <em>sampled</em> from{' '}
              {two ? `the source pricing the asset at the time (${two.primary} or ${two.fallback})` : tmLabel} — about one sample a
              minute for listed assets — not trade-by-trade candles. A spike between two samples is not captured, so the figure is a lower bound on the
              true range, and the line says so.
            </>
          ),
        },
        {
          q: 'Why are on-chain highs/lows different from Nasdaq highs/lows?',
          a: (
            <>
              Different markets, different sources, different coverage: the on-chain pair is sampled token prices over the whole rolling window (the
              token trades at night and at weekends); the market pair is built from 1-minute bars over the US trading sessions that fall inside the
              window only. A window with no US session reads “— Closed”.
            </>
          ),
        },
        {
          q: 'Why do some assets have no underlying price?',
          a: (
            <>
              Solume prices an underlying only when the issuer’s own record ties the mint to an active US listing (a US exchange code or US ISIN) and
              Alpaca knows the symbol. Private and pre-IPO tokens (PreStocks, Tessera), non-US listings, funds, treasuries and commodities without a
              listed ETF show — with the reason.
            </>
          ),
        },
        {
          q: 'How frequently does Solume update?',
          a: (
            <>
              Pool state every 30 seconds (live for 60 s); token prices and volume every ~55 seconds for assets with pools and actively traded tokens,
              every 5 minutes for quieter ones and every 30 minutes for dormant ones; stock references every 20 seconds during a US session; the page
              re-reads the cache every 10 seconds, and identical requests within 5 seconds share one answer cached at Cloudflare’s edge. Full detail
              in <Jump to="freshness">Freshness and accuracy</Jump>.
            </>
          ),
        },
        {
          q: 'What does the Live indicator mean?',
          a: (
            <>
              <em>Live · 23s</em> means every pool value on screen — the DEXes and quotes you selected — was fetched by Solume’s background jobs
              within the last 60 seconds (23 s being the oldest). <em>Updating…</em> means something has not been fetched yet; <em>Stale</em> means
              a refresh is late and the last valid values are still shown with their fetch time; <em>Refresh failed</em> means the page’s own
              requests to Solume are failing: the figures shown are the last valid answer, and the page retries less and less often (never
              sooner than the server asks) until it recovers — press the pill to try at once. Stale figures are dimmed with a dotted underline;
              ages are measured against Solume’s clock, so a wrong device clock does not make them look fresher or older than they are.
            </>
          ),
        },
        {
          q: 'Why does manually refreshing not always change the values?',
          a: (
            <>
              Pressing the Live pill re-requests every figure on the page from Solume’s server, skipping the 5-second shared cache, so you get the
              latest values Solume holds. It never triggers a new call to {upstream} — those run on their own schedules — so if
              nothing upstream has changed since the last cycle you see the same values with a younger age.
            </>
          ),
        },
        {
          q: 'Why is the 5-minute timeframe not “the last five minutes”?',
          a: (
            <>
              Meteora publishes pool history in fixed 5-minute buckets. 5M is therefore the last <em>complete</em> bucket (it ended 0–5 minutes
              before the fetch); 15M and 30M are the last three and six complete buckets. The exact interval is in each figure’s tooltip. A new
              bucket appears once every pool’s history for it has been fetched — Solume starts 20 seconds after the bucket closes, and it usually
              takes about a minute — and every pool row and the LP Scores switch to it together, so a score never sits beside figures from a
              different bucket.{' '}
              {two
                ? `Token volume at 5M is different: it is ${two.fallback}’s rolling 5-minute window.`
                : `Token volume at 5M is different: it is ${tmLabel}’s rolling 5-minute window.`}
            </>
          ),
        },
        {
          q: 'What do “Too many requests” and “temporarily unavailable” mean?',
          a: (
            <>
              To keep Solume responsive for everyone, each network address can make a limited number of requests per minute — far more than normal
              browsing needs. Many open tabs or an automated script can exceed it; the page then shows “Too many requests” and tries again at its next
              refresh. “Solume is temporarily unavailable” means the public data service is paused for maintenance. In both cases the figures already
              on the page stay visible.
            </>
          ),
        },
        {
          q: 'What does the ≈ sign mean?',
          a: (
            <>
              An estimate. On a fee figure or an LP Score it means the pool reported no fee for that window and Solume used volume × the pool’s
              fixed fee rate × the pool’s LP share instead (only possible for fixed-fee DAMM v2 pools; DLMM and DLMM Pro fees are never estimated). The fee shown
              and the score’s fee input are the same estimate. On a high/low it means the window is only partly covered, with the coverage shown
              beside it.
            </>
          ),
        },
        {
          q: 'Can I see figures in SOL instead of USD?',
          a: (
            <>
              Yes: the USD / SOL switch in the toolbar. Every money figure is divided by the current SOL/USD reference from {two ? 'Solume’s token-market sources' : tmLabel}, shown beside
              the switch. The choice is kept on this device; switching makes no new request. See <Jump to="currency">Display currency</Jump>.
            </>
          ),
        },
        {
          q: 'Are SOL figures the asset’s performance in SOL?',
          a: (
            <>
              No. Every SOL figure — including volume, fees and highs and lows from earlier in the window — is the USD figure converted at the{' '}
              <em>current</em> SOL rate. It is not the SOL value at the time of each trade and not how the asset moved against SOL; when SOL moves,
              every SOL figure moves with it.
            </>
          ),
        },
        {
          q: 'Why do percentage changes stay in USD when SOL is selected?',
          a: (
            <>
              {two
                ? 'They are changes of the USD price: the price source’s own figure, or the change between two of Solume’s USD price samples.'
                : `They are the USD price changes ${tmLabel} reports.`}{' '}
              A change measured in SOL would mix the asset’s move with SOL’s own, so Solume shows
              the USD change and labels it <em>USD</em> in SOL mode. LP Scores, fee %, Vol/TVL, the premium / discount and the transfer fee do not
              depend on the currency.
            </>
          ),
        },
        {
          q: 'Does SOL display show only SOL pools?',
          a: (
            <>
              No. The display currency and the SOL / USDC pool-quote filter are independent: the currency changes how amounts are written, the
              quote filter changes which pools are shown and scored.
            </>
          ),
        },
        {
          q: two ? 'Why does the volume tile not cover every asset?' : 'Why does the token volume tile not cover every asset?',
          a: (
            <>
              It adds up only the assets with a current {two ? '' : `${tmLabel} `}volume for the timeframe (the line under it says how many). An asset whose
              figure is withheld, stale or not reported is left out rather than counted as zero, so the tile can be lower than the true total.
              {two
                ? ` At 15M and 30M the tile adds up covered-pool volume — ${two.primary}’s figures for each token’s covered pools, not token-wide volume — and assets marked “via ${two.fallback}” have no figure there.`
                : ''}
            </>
          ),
        },
        // Two sources only: what the two labels on a card mean (absent with one source, so the FAQ is then unchanged).
        ...(two
          ? [
              {
                q: 'What is covered-pool volume?',
                a: (
                  <>
                    The volume on the card at 15M and 30M for an asset priced by {two.primary}, labelled <em>covered vol</em>. {two.fallback}, the
                    source of token volume, has no 15M or 30M window, so for those two timeframes the card shows the volume {two.primary} reports
                    for each of the token’s pools that Solume tracks through it, added up. It is not the token’s volume across every venue — pools{' '}
                    {two.primary} does not index are not counted. The tooltip says how many pools are added up, what share of {two.primary}’s own
                    24H volume for the token they hold, and when the oldest pool figure was fetched. It shows — while the token’s pools are not
                    collected yet, are too old or hold too small a share of its volume, or when too much of the sum would rest on pool figures
                    older than the timeframe itself.
                  </>
                ),
              },
              {
                q: `What does “via ${two.fallback}” mean on a card?`,
                a: (
                  <>
                    That asset’s price and price change come from {two.fallback} instead of {two.primary}. Solume uses {two.fallback}’s price for an
                    asset only where {two.primary}’s cannot stand: it has no on-chain price for the token, its price comes from a trade more than an
                    hour old (an on-chain price is the price of the last trade), the pools it prices the token from hold
                    too little liquidity, its on-chain price disagrees with its own aggregated price or with {two.fallback}’s current price, Solume
                    has not yet read the on-chain multiplier that converts its price into the token’s displayed units, {two.primary} could not be
                    reached, or Solume’s request allowance was used up. The tag’s tooltip names the reason. Token volume comes from{' '}
                    {two.fallback} for every asset either way; an asset marked <em>via {two.fallback}</em> has no 15M or 30M volume. No figure is
                    ever a blend of the two sources.
                  </>
                ),
              },
            ]
          : []),
      ],
    },
    {
      id: 'faq-pools',
      title: 'Liquidity pools',
      items: [
        {
          q: 'What is Meteora DLMM?',
          a: (
            <>
              Meteora’s Dynamic Liquidity Market Maker: a concentrated-liquidity pool where liquidity sits in discrete price <em>bins</em> (the “Bin
              10” in a pool label is the bin step). Fees are dynamic — they rise with volatility — so Solume never estimates DLMM fees from volume.{' '}
              <Ext href={LINKS.meteoraDlmm}>Meteora’s DLMM documentation</Ext>.
            </>
          ),
        },
        {
          q: 'What is DLMM Pro?',
          a: (
            <>
              Meteora’s separate concentrated-liquidity protocol built on price <em>ticks</em> instead of bins, where limit orders sit in the same
              pool as LP liquidity. Solume labels these pools <em>DLMM Pro</em> with their base fee (the tick spacing is in the tooltip) and ranks
              eligible SOL and USDC pools in the same Meteora universe. Their fees are the fees earned by liquidity providers only: Meteora’s
              protocol share and the fees paid to limit-order makers are left out, and nothing is estimated.{' '}
              <Ext href={LINKS.meteoraDlmmPro}>Meteora’s DLMM Pro documentation</Ext>.
            </>
          ),
        },
        {
          q: 'What is DAMM v2?',
          a: (
            <>
              Meteora’s Dynamic AMM v2: a constant-product style pool that may use a fixed fee or a dynamic / scheduled fee. Solume labels each pool
              with its type and base fee. <Ext href={LINKS.meteoraDamm}>Meteora’s DAMM v2 documentation</Ext>.
            </>
          ),
        },
        {
          q: 'What is the difference between SOL and USDC pools?',
          a: (
            <>
              The quote side of the pair. A SOL pool pairs the asset with wrapped SOL, a USDC pool with canonical USDC. Solume tracks only these two
              quotes (matched by exact mint, never by symbol) and keeps the asset’s best SOL-quoted and best USDC-quoted pool separate — the two LP
              Scores on a card are never merged or substituted for each other.
            </>
          ),
        },
        {
          q: 'What does LP Score mean?',
          a: (
            <>
              The LP Activity Score: a 0–100 comparison of a pool’s observed activity in the selected timeframe — the fees and trading it saw
              relative to the liquidity in it — with the other {dex} pools that traded in the same timeframe. 100 means the pool ranked at the top of
              that comparison over that interval. It is not a prediction, a return, a probability or a safety rating. See{' '}
              <Jump to="lp">LP Score</Jump>.
            </>
          ),
        },
        {
          q: 'How is LP Score calculated?',
          a: (
            <>
              For the selected timeframe Solume takes four figures per pool: LP fees ÷ TVL, volume ÷ TVL, LP fees and volume. Each becomes a
              percentile from 0 to 100 (pools with equal values share the average rank) among the {dex} pools — DLMM, DLMM Pro and DAMM v2 together — that
              traded in that timeframe. Score = 0.45 × fees-÷-TVL percentile + 0.20 × volume-÷-TVL percentile + 0.25 × LP-fees percentile + 0.10 ×
              volume percentile, rounded. A pool needs valid volume and fees and at least $100 of TVL; a pool that did not trade scores 0; no score is
              published unless at least 20 pools traded. Full method in <Jump to="lp">LP Score</Jump>.
            </>
          ),
        },
        {
          q: 'Why do LP Scores differ between timeframes?',
          a: (
            <>
              Each timeframe is ranked on its own, against the pools that traded in that window. A short window such as 5M may include only a few
              dozen pools and can be moved by a single burst of trades; 24H includes more pools and smooths bursts out. A 90 at 5M and a 90 at 24H
              are positions in two different comparisons and are not interchangeable.
            </>
          ),
        },
        {
          q: 'Does a higher LP Score mean I will earn more?',
          a: (
            <>
              No. The score ranks the recent past of whole pools. Its fee inputs use the pool’s total TVL, but in a DLMM pool only liquidity in the
              active price bins earns fees, so a concentrated position near the price can earn far more than the pool-wide ratio — or nothing at all
              once the price leaves its range. Future fees depend on future trading, and impermanent loss and transfer fees can outweigh them.
            </>
          ),
        },
        {
          q: 'What do pool fees represent?',
          a: (
            <>
              The LP-attributable trading fees the pool earned in the selected timeframe, as reported by Meteora (Meteora’s protocol share is reported
              separately and excluded; so are the fees a DLMM Pro pool pays to limit-order makers). 1H and 24H are Meteora’s own rolling figures; 5M,
              15M, 30M and 6H are summed from Meteora’s 5-minute fee history. They are pool-wide totals, not what any one LP earned.
            </>
          ),
        },
        {
          q: 'What is the fee-efficiency input of the LP Score (fees ÷ TVL)?',
          a: (
            <>
              LP fees for the selected timeframe ÷ the pool’s current total liquidity (TVL) — for example $1,240 of 1H fees on $682k of TVL = 0.18 %.
              It is the largest input of the LP Score (45 % of the weight, as a percentile among peers) and appears in the score’s tooltip; it is not
              shown as a column. Solume calculates it from the pool’s whole TVL (not just the active bins), for the selected timeframe only — it is{' '}
              <strong>not annualised</strong>, not projected, and a pool-wide ratio rather than an individual LP’s realised return, which depends on
              the price range chosen, time in range, impermanent loss and transfer fees.
            </>
          ),
        },
        {
          q: 'Why can a pool show high volume but relatively low TVL?',
          a: (
            <>
              Volume is activity over a window; TVL is the capital in the pool right now. A small pool that is actively traded has a high Vol/TVL
              ratio, which generally means more fees per dollar of liquidity — and also more price impact per trade and a higher chance that a
              concentrated position moves out of range. Solume flags liquidity under $2,000 as THIN.
            </>
          ),
        },
        {
          q: 'Does a high LP Score mean a pool is safe?',
          a: (
            <>
              No. The score only says the pool ranked highly on recent fee and volume ratios compared with its peers. It knows nothing about the token’s
              issuer, smart-contract risk, how long the activity will last, or whether the price will leave your range.
            </>
          ),
        },
        {
          q: 'Can I lose money providing liquidity?',
          a: (
            <>
              Yes. Concentrated-liquidity positions suffer impermanent loss when the price moves, earn nothing while out of range, pay transfer fees on
              fee-bearing tokens, and depend on the token keeping its peg and the pool contract working. See{' '}
              <Jump to="risks">Risks and limitations</Jump>.
            </>
          ),
        },
        {
          q: 'What does “insufficient universe” or “scores warming up” mean?',
          a: (
            <>
              <em>Insufficient universe</em>: fewer than 20 {dex} pools traded in that timeframe, so no score is published for anyone (a percentile
              among a handful of pools is not a ranking). <em>Warming up</em>: Solume has just started and has not completed a full refresh of every
              pool yet. <em>Refreshing</em>: the scores shown are the last complete ranking, computed from the same pool figures shown beside them,
              while newer ones are prepared — on 5M, 15M, 30M and 6H while the next 5-minute bucket is being fetched (both still describe the
              previous bucket), on any timeframe when the pool figures are more than 60 seconds old. <em>Expired</em>: the pool figures the
              ranking was computed from are no longer shown (15 minutes without a refresh, or a 5-minute bucket older than the previous one), so
              neither is its score.
            </>
          ),
        },
      ],
    },
    {
      id: 'faq-verification',
      title: 'Verification and coverage',
      items: [
        {
          q: 'What does “Issuer” verified mean?',
          a: (
            <>
              The issuer itself (or another first-party source, such as its public API or official address list) lists this exact mint address.
              Solume identifies assets by mint, never by name or ticker, because anyone can create a token called “AAPL”.
            </>
          ),
        },
        {
          q: 'What does “Independent” mean?',
          a: (
            <>
              No first-party listing was found, but enough trusted independent registries list the exact mint: tokens.xyz on its own, or RWA Sonar
              together with Jupiter’s verified “rwa” token tag. Solume shows a diamond mark and the words <em>Verified (independent)</em>. Heuristics
              alone never produce a verified label.
            </>
          ),
        },
        {
          q: 'What is a transfer fee?',
          a: (
            <>
              A Token-2022 extension that charges a percentage on every transfer of the token — including deposits into and withdrawals from a pool and
              every swap — so repeated LP actions compound it. Solume reads the fee from the mint on-chain, shows it as a percentage with a warning,
              notes when the issuer can change it (<em>mutable</em>) or has a change scheduled, and keeps it out of the LP Score.
            </>
          ),
        },
        {
          q: 'Why are some assets marked private or pre-IPO?',
          a: (
            <>
              Tokens from PreStocks or Tessera, or classed as private equity by their issuer, represent exposure to companies with no public listing.
              They have no underlying market price, so the underlying, premium/discount and market high/low read — with the reason.
            </>
          ),
        },
        {
          q: 'Why is an asset or pool missing?',
          a: (
            <>
              An asset appears only once its exact mint is verified (issuer or independent). A pool appears only if it pairs the exact mint with
              canonical USDC or wrapped SOL on {dex}, and holds at least $100 of liquidity or has traded in the last 24 hours. New pools are picked up
              within the 30-second refresh for tracked assets and by a full sweep of every asset about once an hour; new listings in issuer
              catalogues are checked every 15 minutes.
            </>
          ),
        },
        {
          q: 'What do NEW ASSET and NEW POOL mean?',
          a: <>NEW ASSET: the asset was admitted within the last 24 hours (not during a catalogue’s first import). NEW POOL: the first eligible pool for the asset on that DEX, first seen (and created) within the last 24 hours.</>,
        },
      ],
    },
  ];
}

/** The visible text of an answer, for the search box. */
function textOf(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join(' ');
  if (typeof node === 'object' && 'props' in node) return textOf((node as { props: { children?: ReactNode } }).props.children);
  return '';
}

function Faq({ groups }: { groups: FaqGroup[] }) {
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = useMemo(
    () => groups.map((g) => ({ ...g, items: q ? g.items.filter((i) => `${i.q} ${textOf(i.a)}`.toLowerCase().includes(q)) : g.items })).filter((g) => g.items.length > 0),
    [groups, q],
  );
  const count = shown.reduce((n, g) => n + g.items.length, 0);
  return (
    <div className="faq">
      <label className="faq-search">
        <span className="ctl-label">Search the FAQ</span>
        <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="e.g. stale, 15M, transfer fee" maxLength={64} />
      </label>
      <p className="faq-count" aria-live="polite">
        {q ? `${count} matching question${count === 1 ? '' : 's'}` : `${count} questions`}
      </p>
      {shown.map((g) => (
        <div className="faq-group" key={g.id} id={`about-${g.id}`}>
          <h3>{g.title}</h3>
          {g.items.map((i) => (
            <details className="faq-item" key={i.q} open={q ? true : undefined}>
              <summary>{i.q}</summary>
              <div className="faq-a">{i.a}</div>
            </details>
          ))}
        </div>
      ))}
      {count === 0 ? <p className="muted">No question matches. Try a shorter word.</p> : null}
    </div>
  );
}

/** The token-market provider has two named sources: the provider itself (the price) and its fallback (token volume; the price where the provider's cannot stand). */
interface TwoSources {
  primary: string;
  fallback: string;
}

// ---------------------------------------------------------------------------------------------------------------------

export function AboutPage() {
  const dexes = useDexes();
  const tm = useTokenMarket();
  const activityOn = useMarketActivity();
  // CoinGecko as the token-market provider: the price is CoinGecko's (Jupiter's where it cannot stand) and token volume
  // is Jupiter's, so the page then describes both. With one source (and the Market Intelligence panel off) it reads exactly as it always did.
  const two = useMemo<TwoSources | null>(() => (tm.provider === 'coingecko' && tm.fallback ? { primary: tm.label, fallback: tm.fallback.label } : null), [tm]);
  const coingeckoUsed = two !== null || activityOn;
  const multi = dexes.length > 1;
  const dex = familiesText(dexes);
  usePageMeta(
    'About Solume — how the tokenised-stock dashboard works',
    'What Solume shows for tokenised stocks on Solana: token prices and volume, Meteora pool fees, liquidity and LP Score, underlying stock references, highs and lows, data sources, timeframes, freshness and risks.',
  );
  const groups = useMemo(() => faqGroups(dexes, tm.label, two, activityOn), [dexes, tm.label, two, activityOn]);
  // Arriving on a section's link (the Markets page's "Data sources" goes to #about-sources): this page is rendered by
  // the app, after the browser has looked for the anchor, so it is brought into view here.
  useEffect(() => {
    const id = window.location.hash.slice(1);
    const target = id.startsWith('about-') ? document.getElementById(id) : null;
    (target?.closest('.about-section') ?? target)?.scrollIntoView();
  }, []);
  const tokenWindows = tm.timeframes.map((t) => TIMEFRAME_LABEL_SHORT[t]).join(', ');
  const yes = <span className="about-yes">Yes</span>;
  const no = <span className="about-no">—</span>;

  return (
    <div className="page about">
      <div className="page-head">
        <h1>About Solume</h1>
        <p className="page-lede">Everything the dashboard shows, where it comes from, and what it does not mean.</p>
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
          {/* ---------------------------------------------------------------------------------------- A */}
          <Section id="what" title="What is Solume?" lede="A read-only analytics and discovery dashboard for tokenised real-world assets on Solana.">
            <p>
              <strong>Tokenised stocks</strong> are Solana tokens issued by a company (the <em>issuer</em>) to track the price of a specific stock, ETF or
              fund. Other tokenised real-world assets work the same way for treasuries, funds, commodities and private-company exposure. Unlike the
              shares they track, these tokens trade on Solana 24 hours a day, every day, in liquidity pools against SOL or USDC.
            </p>
            <p>
              Those pools are where the activity happens. On {dex}, anyone can trade a tokenised stock, and anyone can act as a{' '}
              <strong>liquidity provider</strong> (LP) by depositing the token and its quote currency into a pool to earn a share of the trading fees.
              Solume measures that activity: for every verified asset it shows the token’s own price, volume and price change, each tracked{' '}
              <DexNames dexes={dexes} detail /> pool with its volume, fees, liquidity and <strong>LP Score</strong>, and the price of the underlying
              stock for comparison.
            </p>
            <dl className="about-rows">
              <Row term="For traders">
                Where an asset is liquid, what it costs relative to the stock it tracks (premium or discount), how it has moved over the selected
                timeframe, and whether the US market is open.
              </Row>
              <Row term="For liquidity providers">
                Which pools are earning fees relative to the liquidity competing for them, how active they are, their fee model and transfer-fee
                costs — ranked by the LP Score within the selected timeframe.
              </Row>
              <Row term="What Solume is not">
                Not an exchange, a wallet, a broker or an advisor. It never holds funds, never sends transactions and never asks you to sign anything.
                It gives no advice: every figure is a measurement or a relative ranking, not a recommendation or a prediction.
              </Row>
              <Row term="Coverage">
                {multi ? (
                  <>
                    Pools on <DexNames dexes={dexes} />, each measured and scored separately.
                  </>
                ) : (
                  <>
                    Pools on <DexNames dexes={dexes} detail /> only. Raydium and Orca are not currently tracked, so activity on those venues appears only
                    inside the asset-level token volume, never in any pool figure or LP Score.
                  </>
                )}{' '}
                Assets are listed by their exact mint address once an issuer or independent registries confirm it (see{' '}
                <Jump to="labels">Verification</Jump>).
              </Row>
            </dl>
          </Section>

          {/* ---------------------------------------------------------------------------------------- B */}
          <Section id="dashboard" title="Understanding the dashboard" lede="Every figure on an asset card, in the order it appears.">
            <Sub id="overview" title="Asset overview">
              <dl className="about-rows">
                {two ? (
                  <>
                    <Row term="Source">
                      Each figure on a card has <strong>one</strong> named source. The price and price change come from {two.primary} wherever its
                      price can be used; otherwise from {two.fallback}, and the card says <em>via {two.fallback}</em> under the price with the reason
                      in its tooltip. Token volume comes from {two.fallback} for every asset. No figure is a blend of the two. See{' '}
                      <Jump to="sources">Data sources</Jump>.
                    </Row>
                    <Row term="Price">
                      The token’s current price in USD: {two.primary}’s on-chain price for the token, converted to the token’s displayed units where
                      the mint scales its balances — or {two.fallback}’s price for an asset marked <em>via {two.fallback}</em>. It is refreshed on
                      Solume’s schedule (about every 55 seconds for assets with pools or active trading; see <Jump to="freshness">Freshness</Jump>)
                      and is not tied to the timeframe.
                    </Row>
                    <Row term="Change">
                      The token’s price change over the selected timeframe. For an asset priced by {two.primary}, 24H is {two.primary}’s own
                      token-level figure and every shorter timeframe is Solume’s own: the current price against Solume’s sample of the price from one
                      timeframe earlier (within 90 seconds); the tooltip names both times. For an asset marked <em>via {two.fallback}</em>, 5M, 1H, 6H and 24H
                      are {two.fallback}’s figures and 15M and 30M are sampled the same way. With no such sample yet, or after a gap, it shows —
                      rather than an interpolated figure. A {two.fallback} change is also withheld (—) when {two.fallback} last updated the token
                      longer ago than the window.
                    </Row>
                    <Row term="Token volume / covered-pool volume">
                      <strong>Token volume</strong> is {two.fallback}’s figure for the <em>token</em> across every Solana venue {two.fallback} indexes
                      — aggregators and DEXes Solume does not measure included — for 5M, 1H, 6H and 24H. It is refreshed with the price (about every
                      55 seconds for assets with pools), is withheld (—) when {two.fallback}’s windows contradict each other or are out of date, and
                      its tooltip shows when {two.fallback} last updated the token separately from when Solume fetched the figure. At 15M and 30M,
                      where {two.fallback} has no window, an asset priced by {two.primary} shows <strong>covered-pool volume</strong> (labelled{' '}
                      <em>covered vol</em>): the volume {two.primary} reports for each of the token’s pools that Solume tracks through it, added up.
                      It is not the token’s volume across every venue: pools {two.primary} does not index are not counted. Its tooltip says how many
                      pools are added up, what share of {two.primary}’s own 24H volume for the token they hold, and when the oldest pool figure was
                      fetched; it is withheld (—) while the pools are not collected yet, are too old or cover too little, or when too much of the
                      sum would rest on figures older than the timeframe. Neither figure is {dex} volume, and neither is expected to equal the sum of
                      the pool volumes below it.
                    </Row>
                  </>
                ) : (
                  <>
                    <Row term="Price">
                      The token’s current price in USD as reported by {tm.label}, Solume’s token-market source. It is refreshed on Solume’s schedule (about
                      every 55 seconds for assets with pools or active trading; see <Jump to="freshness">Freshness</Jump>) and is not tied to the timeframe.
                    </Row>
                    <Row term="Change">
                      The token’s price change over the selected timeframe, as reported by {tm.label} for that window ({tokenWindows}). At 15M and 30M,
                      where {tm.label} has no window, Solume compares the current {tm.label} price with its own sample of that price from 15 or 30 minutes
                      earlier (within 90 seconds); the tooltip names both times. With no such sample yet, or after a gap, it shows — rather than an
                      interpolated figure. A {tm.label} change is also withheld (—) when {tm.label} last updated the token longer ago than the window:
                      its figure would describe an earlier interval, not the last 5 minutes or hour.
                    </Row>
                    <Row term="Token volume">
                      Trading activity for the <em>token</em> across every Solana venue {tm.label} indexes — aggregators and DEXes Solume does not measure
                      included. It is not {dex} volume and is not expected to equal the sum of the pool volumes below it. Jupiter’s windows are checked for
                      consistency: a figure is withheld (—) when a shorter window reports more than a longer one that contains it, or when the source last
                      updated the token longer ago than the window. {tm.label}’s windows end when {tm.label} last updated the token; the tooltip shows that
                      time separately from the time Solume fetched the figure.
                    </Row>
                  </>
                )}
                <Row term="Underlying">
                  Where underlying market data is enabled: the reference price of the listed stock or ETF the token tracks, from Alpaca Markets, with its
                  source and age beneath it (for example{' '}
                  <em>IEX · 12s</em>). During a US session it is, in order of preference, the IEX quote midpoint, the latest IEX trade, the latest IEX
                  minute bar, or the 15-minute-delayed consolidated (SIP) quote; overnight it is Alpaca’s indicative overnight quote; while the exchange
                  is closed it is the <strong>last close</strong>, labelled as such with its time. A quote that fails Solume’s checks (older than 5 minutes
                  in the core session, one-sided, inverted, wider than 2 % of the price) is not shown. When underlying market data is switched off, the
                  underlying, the premium / discount and the market highs and lows show — with the reason.
                </Row>
                <Row term="Token / underlying" >
                  <span id="about-premium" /> ((token price ÷ underlying reference) − 1) × 100. A positive value is a <strong>premium</strong>, a negative
                  value a <strong>discount</strong>; the direction is shown in neutral text because neither is inherently good or bad. It is shown only
                  when it describes one moment: the token price must be current (not past its scheduled refresh), and a live reference must have been
                  observed within 5 minutes of it — otherwise it reads — with the reason. Against a carried-over close (a closed market, weekends and
                  holidays included) the label reads <em>Token / last close</em>; against the 15-minute-delayed SIP quote it reads{' '}
                  <em>Token / delayed</em> and carries no risk badge, because a gap against a price 15 minutes old says nothing about current
                  convergence. A badge classifies the <em>absolute</em> gap: against a live reference
                  0.5–1 % is noted, 1–2 % <em>elevated convergence risk</em>, 2–4 % <em>high convergence risk</em>, 4 % or more <em>extreme divergence</em>;
                  against a last close the bands are wider (1–2 % noted, 2–4 % elevated, 4 % or more high <em>repricing</em> risk) because the gap may
                  reflect news released while the market was closed. These bands are provisional heuristics, not statistically derived findings, and the
                  badge never feeds the LP Score.
                </Row>
                <Row term="Market session">
                  Where the underlying exchange is in its day — pre-market, open (core), after-hours, overnight or closed — from Alpaca’s trading
                  calendar (holidays and early closes included), with the New York time. It needs underlying market data; when that is switched off the
                  New York entry reads “US trading calendar unavailable”.
                </Row>
                <Row term="Market strip">
                  New York, London, Frankfurt, Tokyo and Hong Kong: whether each exchange is open, with its local time. New York uses Alpaca’s calendar;
                  the others use Solume’s built-in exchange calendar. It is informational: tokenised stocks keep trading on Solana whatever the exchanges
                  are doing.
                </Row>
                <Row term="Price trend">
                  A small line of the token’s price over the selected timeframe, drawn from the same price samples as the headline price and the
                  on-chain highs and lows (one per {two ? 'token-market' : tm.label} refresh, about one a minute for listed assets, kept 24 hours), downsampled to at most 36
                  points. Each point sits at the time its price was fetched and the line spans the whole window up to now, so a gap stays a gap: the
                  line is never stretched or extended to the present, and the newest point is the headline price. Direction only, no axes; it colours
                  by the timeframe’s price change where the source has that window, otherwise by first-to-last of the drawn samples. Its tooltip gives
                  the number of samples and their time span. It reads <em>Collecting price history</em> until two samples fall inside the window.
                </Row>
                <Row term="LP Score panel">
                  For each tracked DEX, the asset’s best SOL-quoted and best USDC-quoted pool for the selected timeframe: its LP Score, and under it that
                  pool’s LP fees and TVL. Explained in <Jump to="lp">LP Score</Jump>.
                </Row>
              </dl>
            </Sub>

            <Sub id="ranges" title="Highs and lows">
              <dl className="about-rows">
                <Row term="On-chain H / L · SAMPLED">
                  The highest and lowest token prices Solume <strong>sampled</strong> inside the rolling window — one sample per token-market refresh,
                  about every 55 seconds for listed assets, kept for 24 hours. They are samples, not trade-by-trade candles: an extreme between two
                  samples is not captured, so the pair is a lower bound on the true range. Coverage is reported: complete when samples describe at
                  least 97 % of the window, <em>≈ partial</em> with its percentage down to 25 %, — below that or with fewer than two samples. A gap of
                  10 minutes or more between samples, or history older than 6 hours (kept at 15-minute resolution), marks the pair as coarse.
                </Row>
                <Row term="Market H / L · CORE / PRE / AH">
                  The highest and lowest 1-minute bars of the underlying stock over the US trading sessions that fall inside the window (pre-market,
                  core and after-hours; the overnight session is excluded), with the sessions named on the line. Bars come from Alpaca’s consolidated
                  tape (SIP, 15 minutes delayed) where entitled and from IEX for the latest minutes. Coverage is complete when at most 2 minutes of
                  trading time are uncovered, otherwise ≈ partial with its share; a window with no session reads <em>— Closed</em>.
                </Row>
                <Row term="Freshness vs coverage">
                  Coverage says how much of the window the observations describe; freshness (in the tooltip) says how old the newest observation is.
                  A stale mark means the sampling or the bar feed is late or failing — the last valid pair stays visible.
                </Row>
              </dl>
            </Sub>

            <Sub id="lp" title="LP Score">
              <p>
                The LP Activity Score (<strong>LP Score</strong> on the dashboard) is a <strong>comparison of observed pool activity</strong>, not a predicted return or a recommendation. It compares each eligible pool
                with the other scoreable pools <strong>on the same DEX</strong> that traded in the selected timeframe: pools that generate more LP
                fees and trading activity relative to the liquidity competing for those fees generally rank more highly.
                {multi ? (
                  <>
                    {' '}
                    The same methodology is used on {dex}, but each DEX is its own percentile universe, so a 90 on one DEX is not claimed to be
                    equivalent to a 90 on another.
                  </>
                ) : null}
              </p>
              <dl className="about-rows">
                <Row term="Inputs">
                  Four figures for the selected timeframe: LP fees ÷ TVL (<strong>fee efficiency</strong> — the largest input, visible in the score’s
                  tooltip rather than as a column), volume ÷ TVL (turnover, the Vol/TVL column), absolute LP fees, absolute volume. TVL is the pool’s
                  current total liquidity, not the liquidity in the active bins; the ratio is for the timeframe only and is never annualised.
                </Row>
                <Row term="Method">
                  Each input is turned into a 0–100 mid-rank percentile among the pools of that DEX that traded (volume &gt; 0) in the timeframe —
                  {dexes.includes('meteora') ? <> for {dexFamilyName('meteora')}, DLMM, DLMM Pro and DAMM v2 pools are ranked together as one universe —</> : null} then
                  weighted: fee efficiency (45 %), trading volume relative to liquidity (20 %), absolute LP fees earned (25 %) and absolute volume
                  (10 %). The result is rounded to a whole number. A scoreable pool with no volume scores 0 and is not counted in the population.
                  Percentiles keep the order but not the size of differences: a pool with six times the fees of the next one may score only a few
                  points more.
                </Row>
                <Row term="Floors">
                  A pool needs valid volume, LP fees and at least $100 of liquidity to be scored. A score is published only when at least 20{' '}
                  {multi ? 'pools of that DEX' : `${dex} pools`} traded in the selected timeframe; with fewer, every pool shows — with the reason, because
                  a percentile among a handful of pools is not a ranking.
                </Row>
                <Row term="0 – 100">
                  Higher means more observed activity relative to liquidity within the current comparison universe for that timeframe. 100 does{' '}
                  <strong>not</strong> mean guaranteed profit — only that the pool ranked at the top over that interval; a high score is no guide to future results. The colour tiers are 90 and above,
                  75–89, 50–74 and below 50.
                </Row>
                <Row term="Across timeframes">
                  Every timeframe is its own ranking, against the pools that traded in that window. Short windows have fewer pools and react to single
                  bursts of trades; long windows have more and are steadier. Scores from different timeframes are not comparable with each other.
                </Row>
                <Row term="Not an earnings estimate">
                  The ratios use the pool’s total TVL. In a DLMM pool only liquidity in the active price bins earns fees, so a concentrated position can
                  earn much more than the pool-wide ratio, or nothing while out of range. The score describes what whole pools did recently; it does not
                  estimate what a position would earn.
                </Row>
                <Row term="SOL / USDC">
                  The two scores on a card are calculated independently from the asset’s pools quoted in that currency, each being the best-scoring
                  pool of that quote; the pool is named, and the same pool heads the pool table.
                </Row>
                {multi ? (
                  <Row term="BEST">
                    With more than one DEX selected, BEST is the single pool with the highest of those venue scores, per quote — a real pool, shown in
                    the top rows with its own score and DEX, not a separate ranking across DEXes.
                  </Row>
                ) : null}
                <Row term="Refresh">
                  Rankings are recomputed in the background whether or not anyone is viewing, every timeframe at once, in the same step as the
                  pool figures they are computed from are published: after every pool refresh (about every 30 seconds) and when a new 5-minute
                  history bucket is complete. A score and the volume, fees and TVL shown beside it therefore always come from one snapshot.
                  {dex} 5M/15M/30M/6H inputs change once per 5-minute bucket; until every pool’s new bucket has been fetched they read
                  <em> refreshing</em> and, like the rows, describe the previous bucket. A score is withdrawn together with the pool figures it was
                  computed from (15 minutes without a refresh); the venue then shows <em>expired</em> until replaced.
                </Row>
                <Row term="Outside the score">
                  Transfer fees and thin liquidity (under $2,000) are flagged beside the score, never folded into it. The premium/discount badge does not
                  feed it either. The MIN LP FEES filter only changes which pools are eligible to be shown; it never recomputes a score.
                </Row>
                <Row term="Trading consistency">
                  In the score’s tooltip ({dex} pools): how many of the period’s 5-minute intervals had trades — so a score earned by one burst can be
                  told from one earned steadily. It is not part of the score. It comes from the same {dex} history and the same snapshot as the
                  score (no extra requests). The period is named: 3, 6 and 72 intervals at 15M, 30M and 6H; the last 12 complete intervals at 1H;
                  the last hour at 5M (one interval says little); and the last 6 hours at 24H, because {dex}’s history covers 6 hours. An interval
                  without history is said and not counted — never treated as no trading.
                </Row>
              </dl>
            </Sub>

            <Sub id="pools" title="Pool table">
              <dl className="about-rows">
                <Row term="Pool">
                  Venue, quote (SOL or USDC) and pool type with its base fee, for example <em>DLMM 0.10 %</em> (a DLMM pool’s bin step or a DLMM
                  Pro pool’s tick spacing is in the tooltip). The two rows the card is built around carry a violet edge;{' '}
                  <em>View other pools</em> loads the rest on demand.
                </Row>
                <Row term="Volume">
                  Trading volume inside this pool for the selected timeframe. 1H and 24H are Meteora’s rolling figures to the fetch; 5M, 15M and 30M
                  are the last one, three and six <strong>complete</strong> 5-minute intervals (ending 0–5 minutes before the fetch); 6H is the last
                  72 complete intervals plus the in-progress one. The exact interval is in the tooltip.
                </Row>
                <Row term="Fees">
                  LP-attributable trading fees earned by the pool in the same window, as reported by Meteora (Meteora’s protocol share is excluded,
                  and for a DLMM Pro pool the fees paid to limit-order makers).
                  The 5M–6H figures are summed from Meteora’s 5-minute fee history. <em>≈</em> marks an estimate, used only when a fixed-fee DAMM v2
                  pool reports volume but no fee for the window: volume × the pool’s fixed fee rate × the LP share Meteora reports for that pool (its
                  LP fees ÷ LP plus protocol fees, shown in the tooltip). The row and the LP Score use the same estimate, so the ≈ figure shown is
                  exactly the score’s fee input; until Meteora has reported the pool’s LP share nothing is estimated and the cell shows —.
                  Dynamic-fee pools, including every DLMM pool, are never estimated.
                </Row>
                <Row term="TVL">
                  The pool’s current total liquidity (total value locked) at the last refresh — the same on every timeframe; the timeframe changes the
                  activity compared against it, never the liquidity itself.
                </Row>
                <Row term="LP Score">
                  <span id="about-fees-tvl" /> The pool’s own score for the timeframe (above), with its inputs in the tooltip — including the fee
                  efficiency (LP fees for the selected timeframe ÷ current TVL, as a percentage) that Solume calculates from the Fees and TVL columns.
                  That ratio is not shown as a column: it is the score’s largest input, a pool-wide ratio for the window, not annualised and not an
                  individual LP’s realised return.
                </Row>
                <Row term="Vol/TVL">
                  Volume for the selected timeframe ÷ current TVL (for example 2.4x): how hard the liquidity is working. A high ratio tends to mean
                  more fees per dollar of liquidity, and also more price impact per trade and a greater chance of a concentrated position moving out of
                  range.
                </Row>
                <Row term="live · 15s">The age of the oldest value in the rows (live while ≤ 60 s). Pool values go stale after 60 s and are withdrawn after 15 minutes without a refresh.</Row>
                <Row term="Links">
                  Each pool row links to the pool on Meteora (where you can trade or provide liquidity yourself), the token chart on GMGN, the pool on DEX
                  Screener and the pool account on Solscan; each card links to the token on Solscan, Solana Explorer and GMGN. Links open in a new tab,
                  carry no referral or affiliate code and send no referrer. They are independent sites with their own terms; Solume never embeds them or
                  acts on your behalf.
                </Row>
              </dl>
            </Sub>

            <Sub id="labels" title="Labels, badges, verification and the toolbar">
              <dl className="about-rows">
                <Row term="Verified · Issuer">
                  The issuer (or another first-party source — its public API or official address list) lists this exact mint. Solume identifies
                  assets by mint address, never by name or ticker. The evidence, with the date each source last confirmed it, is under{' '}
                  <em>Verification details</em>.
                </Row>
                <Row term="Verified (independent)">
                  No first-party listing, but enough trusted independent registries list the exact mint (tokens.xyz alone, or RWA Sonar together with
                  Jupiter’s verified “rwa” tag). Shown with a diamond mark. Heuristics alone never verify an asset; unverified tokens are not listed.
                </Row>
                <Row term="Transfer fee">
                  Read from the mint’s Token-2022 transfer-fee extension on-chain and rechecked within 6 hours for active assets: the current fee as a
                  percentage, <em>mutable</em> when the issuer’s authority can change it, and any scheduled change with its epoch. Charged on every
                  transfer — deposits, withdrawals and swaps — so it compounds with repeated LP actions. Not included in the LP Score.
                </Row>
                <Row term="Mint">The token’s Solana mint address, shortened, with a copy button — the only identity Solume trusts.</Row>
                <Row term="NEW ASSET · NEW POOL">
                  Admitted, or first seen with an eligible pool on that DEX, within the last 24 hours (never for assets imported in a catalogue’s first
                  sync).
                </Row>
                <Row term="THIN">Pool liquidity under $2,000: little capital can be deployed. A warning beside the score, not part of it.</Row>
                <Row term="Timeframe">
                  5M, 15M, 30M, 1H, 6H, 24H. Every activity figure on the page follows it; prices and TVL are current. See{' '}
                  <Jump to="timeframes">availability</Jump>.
                </Row>
                <Row term="Pool quote">SOL, USDC or both: which quote’s pools the cards and scores show. At least one stays selected.</Row>
                <Row term="Sort">
                  By token volume, change, price, liquidity, newest or symbol; or by a pool metric for the selected quote — LP Score, LP fees, pool
                  volume or Vol/TVL. Token volume cannot sort at 15M or 30M (no source window) and is replaced, visibly, by pool volume.
                  Current figures sort first; a token figure whose scheduled refresh is overdue (marked stale on the card) sorts after every
                  current one; assets without a figure sort last.
                </Row>
                <Row term="Filters">
                  Verification (issuer / independent), transfer fee (none / fee-bearing), minimum LP fees in the timeframe ($1–$100), asset type,
                  issuer, new assets and pools only, and “show assets with no matching pool”. The selection is kept in the page address, so a view can
                  be shared.
                </Row>
                <Row term="Search">Symbol, name, underlying ticker, or an exact mint address.</Row>
                <Row term="Currency · SOL reference">
                  Show money figures in US dollars (the default) or in SOL; see <Jump to="currency">Display currency</Jump>. The chip beside it is the
                  current SOL/USD reference price, always in USD. Your choice is remembered on this device.
                </Row>
              </dl>
            </Sub>
            <Sub id="currency" title="Display currency (USD / SOL)">
              <dl className="about-rows">
                <Row term="What changes">
                  Every money figure on the page: token and underlying prices, on-chain and market highs and lows, token volume, pool volume, LP fees
                  and TVL, the money in the LP Score summary and tooltips, the summary tiles, the price-trend tooltips and the expanded pools. Switching
                  is instant: the page already holds the SOL reference, so it makes no new request and does not reload.
                </Row>
                <Row term="What does not change">
                  The LP Score (its formula, weights, thresholds and rankings are computed in USD on the server and are identical in both modes),
                  trading consistency, fee %, the premium / discount, Vol/TVL, the transfer fee, every percentage change, sorting, filters and the
                  data Solume stores. Fixed USD thresholds — the $1–$100 fee filter, the $2,000 THIN mark, the $100 minimum liquidity — stay in
                  USD because that is how they are applied.
                </Row>
                <Row term="SOL reference">
                  The current price of wrapped SOL in USD from {two ? `Solume’s token-market sources (${two.primary}, or ${two.fallback} where ${two.primary} cannot price it)` : tm.label}, about every 55 seconds. It is never a request of its own: it rides in a
                  token-market call Solume is making anyway, normally in a slot no asset that is due needs (if full calls keep it out for 15 seconds,
                  it takes one call’s last slot and that asset moves to the next call). The chip’s tooltip gives its fetch time and how long it stays
                  current; one reference serves the whole page, the newest the page has received.
                </Row>
                <Row term="How a figure is converted">
                  SOL figure = USD figure ÷ current SOL/USD reference. Values from earlier in the window (volume, fees, highs and lows) are converted
                  at the <em>current</em> rate too, so a SOL figure is the SOL equivalent of the USD figure today — not what the same activity was worth
                  in SOL at the time, and not the asset’s performance measured in SOL. Every converted tooltip names the rate and its time.
                </Row>
                <Row term="Percentages stay USD">
                  {two
                    ? 'Price changes are changes of the USD price: the price source’s own figure, or the change between two of Solume’s USD price samples.'
                    : `Price changes are the USD price change reported by ${tm.label} (or Solume’s USD samples at 15M and 30M).`}{' '}
                  A SOL-denominated change
                  would also move with SOL itself, so Solume does not recompute it; in SOL mode the change is labelled <em>USD</em>. The price-trend
                  line is likewise the USD price movement.
                </Row>
                <Row term="Missing or stale reference">
                  If the SOL reference is missing, invalid or older than its freshness limit, the page shows every figure in USD rather than convert
                  with an outdated rate or mix the two currencies. It says so: the chip reads <em>SOL price stale · showing USD</em> (or{' '}
                  <em>unavailable</em>), the SOL button keeps its selection with an amber dot, and every figure’s tooltip gives the reason. It
                  returns to SOL by itself once a current reference arrives.
                </Row>
                <Row term="Not the pool quote">
                  The display currency is independent of the SOL / USDC pool-quote filter: choosing SOL display never hides USDC pools, and choosing
                  SOL pools never changes the currency figures are shown in.
                </Row>
                <Row term="Precision">
                  Small amounts keep significant digits (◎0.0042), large ones are compacted (◎12.3k, ◎1.2m), a non-zero value is never rounded to
                  zero (&lt; ◎0.0001), and a true zero (◎0) is distinct from an unavailable figure (—).
                </Row>
              </dl>
            </Sub>
            <Sub id="summary" title="Summary tiles">
              <dl className="about-rows">
                <Row term="Assets">The number of assets in the current view, after the quote, DEX and filter selection.</Row>
                {two ? (
                  <Row term="Token volume / covered-pool volume">
                    The sum of the volume shown on each card for the selected timeframe, over the assets that have a current figure; the line beneath
                    names the source and says how many. At 5M, 1H, 6H and 24H it is {two.fallback}’s token volume. At 15M and 30M, where{' '}
                    {two.fallback} has no window, it is covered-pool volume — {two.primary}’s figures for each token’s covered pools, not token-wide
                    volume — and assets marked <em>via {two.fallback}</em> have no figure. Assets with no figure (withheld, stale or not reported)
                    are left out, never counted as $0.
                  </Row>
                ) : (
                  <Row term="Token volume">
                    The sum of {tm.label}’s token volume for the selected timeframe over the assets that have a current figure; the line beneath says how
                    many. Assets with no figure (withheld, stale or not reported) are left out, never counted as $0, so the total covers only part of
                    the view when some figures are unavailable. Not available at 15M and 30M, where {tm.label} has no volume window.
                  </Row>
                )}
                <Row term="Live now">
                  Assets whose token-market snapshot is within its scheduled refresh (about every 55 seconds for listed assets); the rest are shown
                  with their fetch time, marked stale.
                </Row>
                <Row term="US markets">The US stock-market session the underlying prices follow, with its local time.</Row>
              </dl>
            </Sub>
          </Section>

          {/* ---------------------------------------------------------------------------------------- C */}
          <Section id="sources" title="Data sources" lede="Every external provider used in production, what Solume takes from it and what depends on it. All of them are read-only.">
            {/* Which source the token figures come from (shown where there are two); CoinGecko's linked attribution is in its row below. */}
            <TokenSourceLine credit={false} />
            <Table
              kind="sources"
              caption="Production data sources"
              head={['Source', 'What Solume takes', 'Kind', 'Feeds', 'Limits']}
              rows={[
                // CoinGecko: listed only where it is used — as the token-market source, for the Market Intelligence panel, or both.
                ...(coingeckoUsed
                  ? [
                      [
                        <>
                          <Ext href={LINKS.coingecko}>CoinGecko API</Ext> (on-chain data)
                          <br />
                          <span className="muted small powered-by">
                            <CoinGeckoCredit />
                          </span>
                        </>,
                        two ? (
                          <>
                            Per token: its on-chain price, its 24H price change and 24H volume, and an aggregated price used only as a cross-check.
                            Per pool of the token: volume for the 5M, 15M, 30M, 1H, 6H and 24H windows and liquidity
                            {activityOn ? ', with the pool’s DEX and its buy and sell volume for the Market Intelligence panel' : ''}.
                          </>
                        ) : (
                          <>For each asset, the pools CoinGecko indexes for the token: each pool’s DEX, volume per window, buy and sell volume and liquidity.</>
                        ),
                        <>Market-data aggregator (CoinGecko indexes on-chain pools).</>,
                        two ? (
                          <>
                            For every asset CoinGecko can price: Price, Change (24H), Price trend and On-chain H/L (from Solume’s samples of the
                            price) and the token side of the premium; and Covered-pool volume at 15M and 30M{activityOn ? '. Also the Market Intelligence panel' : ''}.
                          </>
                        ) : (
                          <>The Market Intelligence panel only; no other figure on the card.</>
                        ),
                        two ? (
                          <>
                            Covered-pool volume is a sum over the pools Solume tracks, not token-wide volume; pools CoinGecko does not index are not
                            counted, and pool figures are read in turn within a limited number of calls, so they can be minutes old — which is why
                            token volume stays with Jupiter. No token-level price change below 24H (Solume computes those from its own samples). A
                            token whose CoinGecko price cannot stand — no price, too little liquidity, prices that disagree — is priced by Jupiter
                            instead.
                          </>
                        ) : (
                          <>Covers only the pools CoinGecko indexes, not all of Solana. Read in turn within a limited number of calls, so figures can be minutes old; the panel shows their age.</>
                        ),
                      ],
                    ]
                  : []),
                [
                  <>
                    <Ext href={LINKS.jupiter}>Jupiter Tokens API</Ext>
                    {two ? ' (token volume; price fallback)' : null}
                    <br />
                    <span className="muted small powered-by">
                      Powered by <Ext href={LINKS.jupiterSite}>Jupiter</Ext>
                    </span>
                  </>,
                  <>Token price (USD), volume and price change for the 5M, 1H, 6H and 24H windows, the time the token was last updated, and an icon.</>,
                  <>Market-data aggregator (Jupiter indexes Solana venues).</>,
                  two ? (
                    <>
                      Token volume for every asset. For an asset CoinGecko cannot price (marked <em>via Jupiter</em>): also Price, Change, Price trend,
                      On-chain H/L (from Solume’s samples of the price) and the token side of the premium. Its current price is also a cross-check of
                      CoinGecko’s. The SOL/USD reference for the SOL display currency comes from whichever of the two prices wrapped SOL.
                    </>
                  ) : (
                    <>Price, Change, Token volume, Price trend, On-chain H/L (from Solume’s samples of the price), the token side of the premium, and the SOL/USD reference for the SOL display currency.</>
                  ),
                  <>
                    No 15M or 30M window (Solume computes those price changes from its own samples of the price; no 15M or 30M volume). Updated
                    asynchronously per window, so Solume withholds inconsistent or outdated windows. Requested in batches
                    of up to 100 tokens at Solume’s rate, not in real time.
                  </>,
                ],
                [
                  <>
                    <Ext href={LINKS.meteoraApi}>Meteora data API</Ext> (DLMM, DLMM Pro, DAMM v2)
                  </>,
                  <>Pool listings per asset, each pool’s TVL, rolling 1H and 24H volume and LP fees, token prices, pool configuration, and 5-minute volume/fee history.</>,
                  <>Venue data (Meteora’s own figures for its pools).</>,
                  <>Pool Volume, Fees, TVL, Vol/TVL, LP Score, pool discovery.</>,
                  <>
                    5M/15M/30M are fixed complete 5-minute intervals, not rolling. The history pass runs once per bucket and every pool switches to the
                    new bucket together when it completes. Pool values are live for 60 s and withdrawn after 15 minutes without a refresh.
                  </>,
                ],
                [
                  <>
                    <Ext href={LINKS.alpaca}>Alpaca Markets</Ext> (where enabled)
                  </>,
                  <>
                    Stock quotes, trades and minute bars (IEX real time; consolidated SIP 15 minutes delayed where entitled; indicative overnight
                    quotes), daily bars for the last close, the trading calendar and clock, split notices, and the listing status of each symbol.
                  </>,
                  <>Market-data provider (US equities).</>,
                  <>Underlying, Token / underlying, Market session, Market H/L, the New York entry of the market strip.</>,
                  <>
                    US listings only. IEX is one exchange, not the whole market; the consolidated tape is delayed 15 minutes. Nothing is fetched while
                    the market is closed except the last close.
                  </>,
                ],
                [
                  <>
                    <Ext href={LINKS.solanaRpc}>Solana RPC</Ext> (public endpoints)
                  </>,
                  <>The Token-2022 transfer-fee configuration of each verified mint and the current epoch.</>,
                  <>On-chain.</>,
                  <>Transfer fee label, warning and filter.</>,
                  <>Rechecked within 6 hours for active assets, 7 days for dormant ones; public endpoints can rate-limit, in which case the last reading stays.</>,
                ],
                [
                  <>
                    Issuer catalogues: <Ext href={LINKS.xstocks}>xStocks (Backed)</Ext>, <Ext href={LINKS.backpack}>Backpack</Ext>,{' '}
                    <Ext href={LINKS.ondo}>Ondo</Ext>, <Ext href={LINKS.superstate}>Superstate</Ext>, <Ext href={LINKS.prestocks}>PreStocks</Ext>
                  </>,
                  <>Each issuer’s published list of mint addresses with the symbol, name, type and (where given) the underlying ticker, exchange or ISIN.</>,
                  <>First-party (issuer) records.</>,
                  <>Which assets exist, “Verified · Issuer”, issuer and type filters, the underlying-symbol mapping.</>,
                  <>Checked every 15 minutes (each catalogue re-read on its own cadence of 14–55 minutes). A catalogue that stops publishing keeps its last confirmed listings.</>,
                ],
                [
                  <>
                    Independent registries: <Ext href={LINKS.tokensXyz}>tokens.xyz</Ext>, <Ext href={LINKS.rwaSonar}>RWA Sonar</Ext>,{' '}
                    <Ext href={LINKS.jupiterVerified}>Jupiter verified tokens</Ext> (“rwa” tag)
                  </>,
                  <>Lists of real-world-asset mints they recognise.</>,
                  <>Third-party registries.</>,
                  <>“Verified (independent)” for a mint no issuer catalogue lists: tokens.xyz alone, or RWA Sonar together with the Jupiter tag.</>,
                  <>Corroboration only; none can override an issuer. Re-read every 55 minutes (Jupiter), 6 hours (RWA Sonar, tokens.xyz).</>,
                ],
                [
                  <>Solume’s exchange calendar</>,
                  <>Opening hours, lunch breaks, holidays and half days for the London, Frankfurt, Tokyo and Hong Kong entries of the market strip.</>,
                  <>Built into Solume (maintained through 2027).</>,
                  <>The market strip (except New York, which uses Alpaca).</>,
                  <>Informational: no price data is attached to those exchanges.</>,
                ],
              ]}
            />
            <dl className="about-rows">
              <Row term="Upstream vs derived">
                Price, change, token volume, pool volume, fees, TVL, stock quotes and bars are <strong>upstream figures</strong> shown as reported.
                {two ? ` Two exceptions under ${two.primary}: covered-pool volume is Solume’s sum of ${two.primary}’s pool figures, and the price is ${two.primary}’s on-chain price converted to the token’s displayed units.` : ''}{' '}
                Vol/TVL, the LP Score and its fee-efficiency input, the premium/discount, the price trend, both high/low pairs and every “live /
                stale” mark are{' '}
                <strong>Solume’s own calculations</strong> from those figures. <em>≈</em> always marks an estimate or a partial window.
              </Row>
              <Row term="Not used">
                {two ? (
                  <>
                    Solume holds no other price feeds. Each token figure has one named source — {two.primary} for the price, {two.fallback} for token
                    volume and for the price of an asset {two.primary} cannot price — and no figure is a blend of the two. A third token-market
                    integration exists in the code but is switched off. Raydium and Orca pool integrations exist but are switched off.
                  </>
                ) : (
                  <>
                    Solume holds no other price feeds and no paid data. A second token-market integration exists in the code but is switched off and is
                    never blended in or used as a fallback. Raydium and Orca pool integrations exist but are switched off.
                  </>
                )}
              </Row>
              <Row term="Nothing from your browser">
                For market data the page talks only to Solume’s own server, which serves a central cache; your browser never calls{' '}
                {coingeckoUsed ? 'CoinGecko, ' : ''}Jupiter, Meteora, Alpaca or an RPC node, and nothing you do on the page triggers an upstream request. Token logos load from the issuer’s or Jupiter’s image
                host, and links you open go to the sites named (see <Jump to="pools">Pool table</Jump> and the Privacy page).
              </Row>
            </dl>
          </Section>

          {/* ---------------------------------------------------------------------------------------- D */}
          <Section id="timeframes" title="Timeframes and availability" lede="5M, 15M, 30M, 1H, 6H and 24H. What each figure means at each one.">
            <Table
              kind="avail"
              caption="Availability by timeframe"
              head={['Figure', ...TIMEFRAMES.map((t) => TIMEFRAME_LABEL_SHORT[t])]}
              rows={[
                ['Token price', <>Current</>, <>Current</>, <>Current</>, <>Current</>, <>Current</>, <>Current</>],
                ...(two
                  ? [
                      [`Price change (${two.primary}-priced)`, <>Sampled</>, <>Sampled</>, <>Sampled</>, <>Sampled</>, <>Sampled</>, yes],
                      [`Price change (via ${two.fallback})`, yes, <>Sampled</>, <>Sampled</>, yes, yes, yes],
                      [`Token volume (${two.fallback})`, yes, no, no, yes, yes, yes],
                      [`Covered-pool volume (${two.primary}-priced)`, no, yes, yes, no, no, no],
                    ]
                  : [
                      ['Token price change', yes, <>Sampled</>, <>Sampled</>, yes, yes, yes],
                      ['Token volume', yes, no, no, yes, yes, yes],
                    ]),
                ['Pool volume', <>1 bucket</>, <>3 buckets</>, <>6 buckets</>, <>Rolling</>, <>72 + current</>, <>Rolling</>],
                ['Pool fees', <>1 bucket</>, <>3 buckets</>, <>6 buckets</>, <>Rolling</>, <>72 + current</>, <>Rolling</>],
                ['Vol/TVL', yes, yes, yes, yes, yes, yes],
                ['LP Score', <>Per bucket</>, <>Per bucket</>, <>Per bucket</>, <>Every min</>, <>Per bucket</>, <>Every 5 min</>],
                ['Price trend', yes, yes, yes, yes, yes, yes],
                ['On-chain H / L', yes, yes, yes, yes, yes, yes],
                ['Market H / L', yes, yes, yes, yes, yes, yes],
              ]}
            />
            <dl className="about-rows">
              <Row term="Yes / —">
                <em>Yes</em>: available for that window. <em>—</em>: not available, because {two ? two.fallback : tm.label} reports 5M, 1H, 6H and 24H windows only and Solume
                never estimates a figure from another window. <em>Sampled</em>:{' '}
                {two
                  ? 'the current price against Solume’s own sample of the price from one timeframe earlier, with both times in the tooltip. Covered-pool volume is shown only where there is no token volume.'
                  : `the current ${tm.label} price against Solume’s own sample of it from 15 or 30 minutes earlier, with both times in the tooltip.`}{' '}
                A dash never means zero.
              </Row>
              <Row term="Bucket">
                Meteora publishes pool history in fixed 5-minute buckets, so 5M, 15M and 30M are the last 1, 3 and 6 <strong>complete</strong> buckets —
                an interval that ended 0–5 minutes before the fetch, not “the last N minutes to now”. 6H is the last 72 complete buckets plus the
                in-progress one (current to the fetch). The exact interval is in each figure’s tooltip and beside the Live indicator.
              </Row>
              <Row term="Rolling">Meteora’s own 1-hour and 24-hour figures, rolling to the fetch; {two ? `${two.fallback}’s 5M, 1H, 6H and 24H token windows and ${two.primary}’s pool windows` : `${tm.label}’s 5M, 1H, 6H and 24H token windows`} are rolling too.</Row>
              <Row term="LP Score cadence">
                Every timeframe is re-ranked with every publication of pool figures (about every 30 seconds, and when a 5-minute bucket is
                complete), from exactly the figures published. Where the inputs are bucketed (5M, 15M, 30M, 6H) the ranking moves to a new bucket
                together with the pool rows, usually about a minute after the bucket closes, and reads refreshing until then. A ranking is
                withdrawn with its pool figures, after 15 minutes without a refresh.
              </Row>
              <Row term="Highs / lows">
                Always a rolling window ending now. On-chain pairs need at least two samples and 25 % coverage; the market pair needs a US session inside
                the window (otherwise <em>— Closed</em>).
              </Row>
              <Row term="Why the dash matters">
                Missing data is shown as missing rather than as 0 or as a figure borrowed from another window or source, so that a quiet pool and an
                unmeasured pool never look the same.
              </Row>
            </dl>
          </Section>

          {/* ---------------------------------------------------------------------------------------- E */}
          <Section id="freshness" title="Freshness and accuracy" lede="How often each figure is collected, what the Live indicator means, and why a value can lag.">
            <Table
              kind="fresh"
              caption="Collection and refresh intervals"
              head={['Data', 'Collected by Solume', 'Counts as live', 'Then']}
              rows={[
                ['Pool state (volume, fees, TVL)', <>Every 30 s for every tracked pool, in the background; each refresh published at once, with the rankings</>, <>≤ 60 s after the fetch</>, <>Marked stale; withdrawn after 15 min without a refresh</>],
                ['Pool 5-minute history', <>Once per 5-minute bucket, starting 20 s after it closes, paced (backs off if Meteora rate-limits)</>, <>The newest complete bucket, once every pool has it</>, <>Every row keeps the previous bucket until the pass completes, never older</>],
                ['Token price, change, volume', <>~55 s for assets with pools or active trading; 5 min for quieter tokens; 30 min for dormant ones</>, <>Until the next scheduled refresh + 60 s</>, <>Marked stale with its fetch time; never zeroed or substituted</>],
                ['SOL/USD reference', <>~55 s, in spare slots of token-market calls already being made</>, <>Until the next scheduled refresh + 60 s</>, <>SOL display shows USD, saying so, until a current reference arrives</>],
                ['LP Score rankings', <>Every timeframe with each pool refresh (~30 s) and each complete history bucket</>, <>While its pool figures are live (≤ 60 s); bucketed: the bucket the rows show</>, <>Reads refreshing; withdrawn with its pool figures after 15 min</>],
                ['Underlying reference', <>Every 20 s in a US session, 30 s overnight, 30 min while closed</>, <>Age shown beside it</>, <>Last close carried over while closed, labelled</>],
                ['Market 1-minute bars', <>Every 60 s (IEX) and 5 min (SIP) during a session; none while closed</>, <>Coverage shown on the line</>, <>≈ partial with its share; — when a feed is unavailable</>],
                ['Market sessions', <>Alpaca calendar every 6 h; status served with a 15 s cache</>, <>Clock ticks locally</>, <>“Calendar unavailable” if it cannot be read</>],
                ['Issuer catalogues, transfer fees', <>Every 15 min (catalogues on their own 14–55 min cadence; fees within 6 h for active assets)</>, <>—</>, <>Last confirmed value stays</>],
                ['Your page', <>Re-reads the cache every 10 s for cards near the viewport; filters every 2 min; market status every 30 s</>, <>—</>, <>Paused in a background tab; refetched on return; backs off while requests fail; when the order moves, the next block of 20 is reloaded so no asset is skipped</>],
              ]}
            />
            <dl className="about-rows">
              <Row term="Source vs page">
                Two clocks run: how often Solume collects from a provider (the table above), and how often your page re-reads Solume’s cache (every 10
                seconds for the cards on screen). Identical requests within 5 seconds share one answer cached at Cloudflare’s edge, so a figure can be a
                few seconds older than Solume’s cache. A figure can therefore be up to a collection interval old when you see it, and no action on the
                page shortens the collection interval.
              </Row>
              <Row term="Live · 23s">
                Every pool value on screen (the selected DEXes and quotes, including expanded pools) was fetched within the last 60 seconds (23 s =
                the oldest). <em>Updating…</em>: something has not been fetched yet. <em>Stale</em>: a refresh is late; the last valid values stay
                visible with their fetch time, dimmed with a dotted underline. <em>Refresh failed</em>: the page’s requests are failing; it keeps the
                last valid answer, marks each figure stale once past its freshness, and retries with growing pauses (10 s, 20 s, 40 s … at most 5
                minutes, never sooner than the server’s Retry-After). A score is marked stale with the pool row it names and withdrawn with it.
                Token figures have their own schedule: each card says when one is stale, and a premium / discount is withheld once its token price
                is no longer current. Every age is measured against Solume’s server clock, corrected for the device’s.
              </Row>
              <Row term="Manual refresh">
                Pressing the Live pill re-requests every figure on the page at once, for the same timeframe, filters and sort, and keeps your scroll
                position. It skips the 5-second shared cache and reads Solume’s central cache; it cannot make Jupiter, Meteora or Alpaca answer sooner,
                so identical values after a refresh are expected when nothing upstream changed. A second press while one is in flight is ignored.
              </Row>
              <Row term="Changing timeframe">
                Changes which window every activity figure describes and therefore which sources can supply it: token volume vanishes at 15M and
                30M and the token change there is Solume’s own, pool figures switch between Meteora’s rolling values and its 5-minute buckets, LP Scores come from that timeframe’s own
                ranking. Values are not interpolated between timeframes.
              </Row>
              <Row term="When a value lags">
                A provider can rate-limit or fail (Solume backs off and keeps the last valid value, marked stale); a window can be withheld as
                inconsistent; the market can be closed (last close); Solume can have just restarted (scores read <em>warming up</em>, highs/lows and
                trends rebuild from stored history — fine for 6 hours, 15-minute points beyond); a pool can drop below $100 of liquidity (no score,
                no ratios). In every case the dash or the mark says why.
              </Row>
              <Row term="Not real time">
                Nothing here is a real-time feed. Pool figures are up to 30 seconds behind Meteora,{' '}
                {two ? `token prices and token volume up to a minute behind their source, covered-pool volume (15M and 30M) as old as its oldest ${two.primary} pool figure (minutes; the tooltip gives the time)` : 'token figures up to a minute behind Jupiter'}, stock
                references up to 20 seconds behind IEX (and 15 minutes behind the consolidated tape). Treat every figure as a recent measurement, not a
                live quote.
              </Row>
            </dl>
          </Section>

          {/* ---------------------------------------------------------------------------------------- F */}
          <Section id="risks" title="Risks and limitations" lede="What the figures cannot tell you, and what can go wrong.">
            <dl className="about-rows">
              <Row term="Providing liquidity">
                An LP position earns fees only while trades route through it, and its value changes with the price of both tokens. A high LP Score
                describes the recent past of the whole pool relative to its peers; it is not a forecast and not what any individual position earned.
              </Row>
              <Row term="Impermanent loss">
                When the token’s price moves relative to its quote, the pool rebalances the position into the weaker asset; withdrawing then realises
                less than holding would have. Fees may or may not cover it. Concentrated liquidity amplifies both the fees and the loss.
              </Row>
              <Row term="Out of range">
                In a DLMM pool liquidity sits in price bins. When the price leaves a position’s range the position stops earning and is held entirely
                in one asset until the price returns or the position is moved. Tokenised stocks can gap at the US open or on news while Solana trades
                through the night, so ranges set during a quiet session can be left quickly.
              </Row>
              <Row term="Volatility and slippage">
                Many pools are small. A high Vol/TVL ratio means fees per dollar of liquidity but also price impact: trades move the price more, and
                exiting a position can cost more than the quoted price suggests. Pools under $2,000 are flagged THIN.
              </Row>
              <Row term="Issuer and redemption">
                A tokenised stock is a claim on its issuer, not on the exchange-listed company. Whether and how it can be redeemed, what backs it,
                and what rights (if any) it carries are set by the issuer’s terms, which Solume does not read or assess. Verification only confirms the
                mint address; it says nothing about the issuer’s solvency or conduct.
              </Row>
              <Row term="Smart contracts and tokens">
                Pools, tokens and the Token-2022 extensions they use are code. A transfer fee can be changed by its authority when marked mutable;
                a token can be frozen or upgraded by its issuer where the mint allows it. Solume shows what it can read on-chain and nothing more.
              </Row>
              <Row term="Markets that never close vs markets that do">
                The token prices continuously; the underlying stock trades in sessions with holidays, early closes and a daily close. A premium or
                discount against the last close may be the token reacting to news the exchange has not traded on yet, or a mispricing, or thin liquidity
                — Solume cannot know which, and never calls it arbitrage.
              </Row>
              <Row term="Data limits">
                Highs and lows are sampled, not exhaustive. Token volume comes from an aggregator whose coverage Solume cannot audit. IEX is one
                exchange; the consolidated tape is delayed. Pool history is bucketed. Verification depends on issuer and registry publications being
                correct. Every provider can fail or rate-limit, and every figure can be up to its collection interval old.
              </Row>
            </dl>
            <Note tone="warn">
              Solume is an information service. Nothing on it is financial, investment, legal or tax advice, an offer, or a recommendation to buy,
              sell, hold or provide liquidity in any asset. Figures are measurements and relative rankings of recent activity; past activity does not
              predict future results, and a high score or ratio is not a guarantee of profit. Solume does not verify issuers, custody arrangements or
              the regulatory status of any token, and makes no claim about its own regulatory status. Do your own research and consider your own
              situation before acting.
            </Note>
            <div className="about-note about-note-warn about-disclaimer" role="note" aria-label="Disclaimer">
              <p>
                Solume is an independent analytics tool providing market data and liquidity pool information for informational and educational
                purposes only.
              </p>
              <p>
                Nothing displayed on Solume constitutes financial or investment advice, a recommendation to trade, or a guarantee of returns.
                Cryptocurrency and liquidity provision involve significant risks, including potential loss of capital.
              </p>
              <p>Always conduct your own research. You are solely responsible for your investment decisions.</p>
            </div>
            <p className="about-support">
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
            <div className="about-social">
              <span className="muted">Find me on</span>
              <SocialLinks compact />
            </div>
            <LegalLinks />
          </Section>

          {/* ---------------------------------------------------------------------------------------- FAQ */}
          <Section id="faq" title="FAQ" lede="Expand a question, or search.">
            <Faq groups={groups} />
          </Section>
        </div>
      </div>
    </div>
  );
}
