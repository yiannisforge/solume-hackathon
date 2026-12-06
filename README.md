# Solume

**SOL + volume.** A live market-discovery screener for **genuine tokenized real-world assets trading on Solana**: tokenized public stocks, ETFs, pre-IPO equity, treasuries, commodities, funds and credit.

**Meteora-focused:** open the URL, pick 5M / 1H / 6H / 24H, scan one card per tokenized asset — how active it is (token volume), how attractive its **Meteora** LP pools are (the **LP Score** for the selected timeframe), its top Meteora USDC / SOL pools — and open Meteora, GMGN, DEX Screener or an explorer.

It is read-only: no wallet, no signing, no accounts, no notifications. It runs on free data sources; the CoinGecko API integration (below) is optional and switchable. The public site has three pages: **Markets**, **About** and **Support** (buy me a coffee). Operational data (provider / job health, candidates, collector diagnostics) is owner-only, behind `ADMIN_TOKEN`.

## CoinGecko × Superteam "Long Tail" hackathon

Solume is an existing project (public since 22 November 2026). Its entry in the Trading & Financial Markets track is the
work below, built from 1 December 2026 on the branch `feature/coingecko-hackathon`, in which CoinGecko API data plays the
central role. Data by [CoinGecko API](https://www.coingecko.com/en/api/).

- **Live (hackathon version):** <https://solume-preview.yjc-1994.workers.dev> — a separate deployment of this repository's code, with CoinGecko
  as the price provider and Market Intelligence switched on. The production site, <https://solume.fun>, runs the release
  from before the hackathon work.
- **Submission text and demo script:** [docs/HACKATHON_SUBMISSION.md](docs/HACKATHON_SUBMISSION.md)
- **Full write-up of the integration:** [docs/COINGECKO.md](docs/COINGECKO.md)

### What was built for the hackathon (from 1 December 2026)

| New | What it does |
|---|---|
| **Market Intelligence** panel in every asset card | Where the asset actually trades: volume and liquidity by DEX across every CoinGecko-covered pool, each DEX's share, buys and sells (correct for the asset whether it is a pool's base or quote token), the Meteora DLMM / DLMM Pro / DAMM v2 breakdown, for 5M · 15M · 30M · 1H · 6H · 24H |
| **DLMM share movement** | The combined Meteora DLMM share of volume in the last hour against the preceding 23 hours, in percentage points, next to the dollar volume through DLMM pools against its 23-hour hourly average — worded so that a rising share is never called rising volume unless the dollars rose too |
| **CoinGecko as the primary token-market provider** | Headline price and 24H change of each asset from CoinGecko, plus volume for two timeframes Solume could not show before (15M and 30M, from CoinGecko-covered pools, labelled). Every figure names its one source and its times. Token-wide volume stays Jupiter's, where it is fresher and wider; Jupiter (the previous provider) is also kept unchanged as the per-token price fallback, with the reason shown, and as a one-variable rollback |
| **Token-2022 UI multipliers read from Solana** | CoinGecko quotes on-chain prices per raw token unit; tokenized stocks that use the `scaledUiAmountConfig` extension (splits, dividends) need the mint's multiplier from the chain to turn that into the price of one displayed token |
| **Central collection inside a call budget** | One collector in the existing Durable Object: pool discovery with paging, batched refreshes (50 pools / 100 tokens a call), a daily call cap with priority lanes, pacing, 429 handling and usage monitoring. No visitor request ever reaches CoinGecko |
| Public-release preparation | Secret-safe templates, repository audit fixes, this documentation |

Everything else described in this README existed before 1 December: the verified asset universe, Meteora pool listings
and fees, the LP Score, underlying-market data, the About / Support pages, the badge API. (The repository's commits of
1–2 December before the branch point — a Meteora DLMM Pro listing fix and badge-app documentation — are not part of
the entry and do not use CoinGecko.) The hackathon work is the commits after `67a6404` — in the public repository,
the commits after the tag `hackathon-baseline` (the tag `pre-hackathon` marks the last commit before 1 December).

Nothing from CoinGecko enters the **LP Score**, and the pool listings stay Meteora's: Meteora's own APIs remain the
source for pool fees, Fee/TVL and the DLMM / DLMM Pro / DAMM v2 pools; Alpaca remains the source for underlying stock
prices.

### Screenshots

Taken from the hackathon deployment against live data on 6 December 2026 (a Sunday: the US market was closed, so each
underlying reference is Friday's close). More, including the phone layout, are in [docs/screenshots/](docs/screenshots/).

**The Markets page at 15M** — prices from CoinGecko, covered-pool volume, the "Powered by" strip:

![The Markets page at 15M: CoinGecko prices and covered-pool volume](docs/screenshots/markets-15m-desktop.png)

**Market Intelligence in an asset card** — volume and liquidity by DEX, the Meteora breakdown, buying against selling,
coverage and age:

![The Market Intelligence panel in an asset card](docs/screenshots/market-activity-desktop.png)

**DLMM share movement** — the last hour against the preceding 23, in percentage points and in dollars:

![The DLMM share movement block](docs/screenshots/dlmm-share-movement.png)

**An asset priced by Jupiter instead** — the fallback is labelled, with its reason:

![An asset card marked "via Jupiter"](docs/screenshots/card-via-jupiter.png)

### How Coingecko API is used

CoinGecko Pro API, on-chain DEX endpoints for the `solana` network (details, rules and measurements in
[docs/COINGECKO.md](docs/COINGECKO.md)):

| Endpoint | Role |
|---|---|
| `/onchain/networks/solana/tokens/{mint}/pools` (paged) | Discover every covered pool of an asset, on every DEX |
| `/onchain/networks/solana/pools/multi/{≤50}?include_volume_breakdown=true` | Pool volume, buy / sell volume, transactions and reserves for six windows — the Market Intelligence panel and the headline volume |
| `/onchain/simple/networks/solana/token_price/{≤100}` | Headline token price, 24H change, token-level 24h volume (the coverage reference), total reserve |
| `/simple/token_price/solana` | CoinGecko's aggregated price, as a cross-check of the on-chain price |
| `/key` | The plan's own usage counters, for monitoring |

- **Meaningful, not decorative:** with `TOKEN_MARKET_PROVIDER=coingecko` every asset's price — and so its premium or
  discount, its sparkline and its price changes — comes from CoinGecko, and the Market Intelligence panel exists only
  because of CoinGecko's cross-DEX pool data: Solume had no source for other DEXes' short windows, for buy / sell
  volume, or for any 15M / 30M volume before.
- **Honest about coverage:** volume from CoinGecko is the sum over CoinGecko-covered pools and is labelled that way,
  with the number of pools and the share of CoinGecko's own token-level volume they hold; it is never presented as
  complete Solana volume. Measured, that sum is a median 0.94 × Jupiter's token-wide 24h figure and is refreshed every
  2.5–24 minutes, so the token-wide volume windows Solume already had (5M / 1H / 6H / 24H, 55 seconds fresh) stay
  Jupiter's.
- **One source per metric:** each figure has one named source with its own timestamps, in the API and in the
  interface; nothing is a blend. When CoinGecko's price cannot stand (no price, a price from a trade over an hour old, unknown
  multiplier, thin liquidity, a disagreement of more than 1 % with CoinGecko's aggregated price or with Jupiter's when
  either is current, a price converted by a multiplier other than 1 that no current second price confirms, outage,
  budget), that asset is priced by Jupiter and marked "via Jupiter" with the reason.
- **Within the plan:** about 15,000 calls a day measured for the current universe, under a self-imposed daily cap
  (default 18,000) that lowers itself to what the plan's remaining credits allow until the month ends (the Analyst
  plan allows 500,000 a month; Solume reads the plan's own counters), paced at 2 a second. Calls are filled — 50 pools or 100 tokens each — and when the cap is near, work stops in order of value.
- **Switchable:** `TOKEN_MARKET_PROVIDER=jupiter` and `MARKET_ACTIVITY=off` (or removing the key) return Solume to
  exactly what it was, with no CoinGecko request and no code change.

### How Solana is used

- **Every asset is a Solana mint.** The universe is tokenized stocks, ETFs, pre-IPO equity, treasuries, commodities and
  funds issued as SPL Token / Token-2022 mints; an asset is listed only when its exact mint address is confirmed by the
  issuer's own catalogue or by sufficient independent registries.
- **Mint accounts are read from Solana RPC** (`getMultipleAccounts`, `jsonParsed`): the Token-2022 transfer-fee
  extension (shown as a warning on the card and beside every LP score) and, for the hackathon, the
  `scaledUiAmountConfig` multiplier that converts CoinGecko's raw-unit price into the displayed token's price.
- **Liquidity pools are Solana programs' accounts.** Meteora DLMM, DLMM Pro and DAMM v2 pools are listed by pool
  address with their bin step / tick spacing and fee configuration and scored for liquidity providers; Market Intelligence
  adds the asset's pools on every other Solana DEX CoinGecko covers (Raydium, Orca, and others).
- **SOL is a display currency** (USD / SOL switch) and a quote token: SOL- and USDC-quoted pools are ranked separately.
- **Links go to Solana tools**: Meteora (the exact pool), GMGN, DEX Screener, Solscan; support uses Solana Pay.
- An optional on-chain layer (`logsSubscribe` swap streams for Raydium / Orca pools) is retained in the code.

### Run it locally with CoinGecko

```bash
npm run setup                    # npm install + local D1 migrations
cp .env.example .dev.vars        # then, in .dev.vars, set:
#   COINGECKO_API_KEY=<your CoinGecko Pro API key>
#   TOKEN_MARKET_PROVIDER=coingecko
#   MARKET_ACTIVITY=on
npm run dev:all                  # http://localhost:5173 (the cron emulator fills the local catalogue in a few minutes)
npm run check                    # typecheck, lint, tests, build, bundle scan — no test makes a real CoinGecko request
```

Without a key everything still runs: token data comes from Jupiter (keyless) and the Market Intelligence panel is absent.
`.dev.vars` is git-ignored; in production the key is a Cloudflare secret (`wrangler secret put COINGECKO_API_KEY`).

---

## Cost constraint (by design)

Solume operates within a recurring budget of **no more than $10/month**, targeting ~$5:

| Item | Cost |
|---|---|
| Cloudflare Workers Paid (Worker + Static Assets + D1 + Cron Triggers + one Durable Object) | ~$5/month |
| On-chain short-window layer (always-on Durable Object + WebSocket messages, measured) | ≈ $0–1/month (see [Usage within the plan](#usage-within-the-plan)) |
| Jupiter Tokens API (keyless `lite-api.jup.ag`, deprecated with no fixed date; or a free key on `api.jup.ag` at 1 req/s) | free |
| Meteora DLMM, DLMM Pro and DAMM v2 Data APIs | free |
| Raydium v3 public API | free |
| Orca public API | free |
| Solana Tracker public RPC / PublicNode (Token-2022 fee checks; Raydium/Orca swap stream) | free |
| Helius Free (optional keyed HTTP endpoint: one key, with a guarded credit budget) | free |
| CoinGecko Pro API (optional: Market Intelligence, and token data with `TOKEN_MARKET_PROVIDER=coingecko`) | Analyst plan; a complimentary hackathon key until 31 Dec 2026 |
| Other paid market-data APIs, keyless GeckoTerminal, DEX Screener API | **none** |

No dependency requires a paid plan: without a CoinGecko key Solume runs on Jupiter and the Market Intelligence panel is absent. Anything a source cannot provide is shown as —.

---

## The live rule

**Live = refreshed within the last 60 seconds.** Every *current* market value — headline price, change and volume, pool volume, pool fees, liquidity, LP score — is shown only while it is at most 60 s old. Anything older is **unavailable (—)**, never "stale" or "delayed", and never carried forward.

- The API returns a value only if it was fetched ≤ 60 s ago, with its fetch time (`headlineAt`, `liveAt`, `split.asOf`).
- The browser also hides a value the moment it passes 60 s, even before the next poll.
- **Stale-while-revalidate:** a refresh never blanks a value. While a replacement is being fetched (or after a fetch fails) the previous value stays visible for as long as it is ≤ 60 s old, and a successful fetch replaces it atomically — `old value → new value`, never `old → — → new`. In the live service a Meteora listing that omits a known pool triggers a direct re-fetch of that pool instead of marking it missing; a failed re-fetch keeps the previous snapshot until it ages out. In the browser, the previous response stays on screen (with its own timeframe labels) until the next one lands. A cold start is different: with no previous value, "—" / loading is shown.
- The top-right indicator reads **`Live · 23s`**: the age of the oldest current value used by the visible Markets view (cards, their top pools and any open other pools). If any such value is waiting for a replacement it reads **`Updating…`** — the cards stay populated.
- **Structure** is not subject to the rule and is kept until a native DEX source reports a change: pool identity, quote mint, DEX, pool type, bin step / tick spacing, configured fee, creation time.

## What the Markets screen shows

```
[mark] SOLUME   Tokenized markets on Meteora     [Markets] [About] [♥ Like Solume? Buy me a coffee!]        ● Live · 23s
[5M|1H|6H|24H] [search] [type] [issuer] [transfer fee] [quote pools] [verified] ☐ New only ☐ Include assets without Meteora pools   112 ASSETS  $20.4M 1H TOKEN VOLUME
[Sort: 1H token volume ▾] [↓]
┌──────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ (logo) TTWO              PRICE     1H CHANGE  1H TOKEN VOLUME  TRANSFER FEE  ┌ PRICE TREND 1H ┐ ┌ 1H SOL LP SCORE ┐ ┌ 1H USDC LP SCORE ┐ │
│        Take-Two Inter…   $208.06   +0.72%     $2.09m           0%            │   ╱╲╱‾          │ │ 55              │ │ 97               │ │
│                                                                              └─────────────────┘ │ TTWO / SOL      │ │ TTWO / USDC      │ │
│ POOL                          VOLUME  FEES  LIQUIDITY  LP SCORE  LP YIELD  VOL/TVL  POOL INFO       UPDATED  LINKS │
│ TTWO / USDC  TOP USDC  BEST USDC  $412k  $412  $90.0k   97      0.46%     4.6x     DLMM · Bin 10…  4s   [M][G][D][S] │
│ TTWO / SOL   TOP SOL   BEST SOL   $38.1k  $76  $12.0k   55      0.63%     3.2x     DAMM v2 …       6s   [M][G][D][S] │
│ ▸ View other pools (7)    Best 1H SOL LP Score: …, in other pools  (only when that pool is not shown)   │
│ ISSUER Backpack · TYPE Stock · MINT TTWo…KbQ ⧉ · VERIFIED Issuer · TRANSFER FEE 0% · LINKS [S][E][G]   Verification details › │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **One card per asset**, in a single-column list: header (logo, ticker, name), market row (price, change, token volume, transfer fee), the **Price trend** box, the **LP Score** for the selected timeframe, the top Meteora pools, **View other pools (N)**, token details and a collapsed **Verification details ›**.
- **Timeframe** (5M / 1H / 6H / 24H buttons, default 1H) drives everything: the token's price change, token volume and price trend, the visible pools' volume, fees, LP Yield and Vol/TVL, which pools are the top USDC / SOL pools (by that timeframe's volume), and the **LP Score** (see [LP Activity Score](#lp-activity-score)).
- **SOL LP Score / USDC LP Score** (`{TF} SOL LP SCORE`, `{TF} USDC LP SCORE`): two independent scores per card. The SOL score is the asset's best LP Activity Score among its scoreable eligible **SOL/WSOL-quoted** Meteora pools for the selected timeframe, the USDC score the same among its **canonical-USDC-quoted** pools, each ranked against every scoreable Meteora pool for that timeframe (the same formula; the quotes are never compared against each other). The pool's pair is shown under each score; ≈ when that pool's fee is a fixed-fee estimate; — when no pool of that quote can be scored for that timeframe (the other quote's score is never substituted, nor another timeframe's).
- **Sort:** token volume for the selected timeframe (default), the timeframe's SOL LP score (`sort=lp_sol`), USDC LP score (`sort=lp_usdc`), **Vol/TVL** (`sort=vol_tvl`: the asset's highest selected-timeframe Vol/TVL among its eligible Meteora pools — a sort key only; a pool contributes only with a live volume and ≥ $100 of liquidity), **SOL Vol/TVL** / **USDC Vol/TVL** (`sort=sol_vol_tvl` / `usdc_vol_tvl`: the highest per-pool selected-timeframe Vol/TVL — each pool's own volume / its current TVL, ≥ $100 of liquidity — among the asset's live eligible Meteora pools quoted in that currency; the pool rows' own ratio, never summed volume over summed TVL; served as `solVolTvl` / `usdcVolTvl`; a valid 0x is a value, no such pool = unavailable and last in both directions), **SOL pool volume** / **USDC pool volume** (`sort=sol_pool_volume` / `usdc_pool_volume`: the highest selected-timeframe volume among the asset's live eligible Meteora pools quoted in that currency — the pool row's own figure, never a sum; served as `solPoolVolume` / `usdcPoolVolume`; an asset without such a pool has no value and sorts last in both directions; the quote-pool filter decides membership, the sort only the order), change, price, liquidity (the live sum of the asset's Meteora pool TVL, ≤ 60 s), symbol, newest; ↓ / ↑ toggles the direction, and assets without a value for the chosen key sort last in both directions. The older `lp` / `lp_1h` / `lp_24h` / `best_lp` still work for saved URLs (the better of the two quote scores). Every filter (search, type, issuer, transfer fee, quote pools, verified, new only, include assets without Meteora pools) applies to the cards.
- **Quote pools** filter (`quote=all|sol|usdc|both`, default All): SOL = the asset must have at least one eligible Meteora SOL/WSOL-quoted pool, USDC = at least one canonical-USDC-quoted pool, Both = one of each. Applied in the query (`hasMeteoraPoolSql(mint, quote)`), so counts, pages, sorting, search and the other filters all see the same set; it takes precedence over "Include assets without Meteora pools".
- **Include assets without Meteora pools** (default off): with it off, an asset is listed only if it has at least one eligible Meteora (DLMM / DLMM Pro / DAMM v2) pool pairing its exact mint with canonical USDC or WSOL — pools on Raydium, Orca, ZeroFi, Manifest, Byreal, PancakeSwap or any other DEX do not count. The filter is applied in the query (`hasMeteoraPoolSql`), so counts, pages, sorting, search and the other filters all see the same set. With it on, every verified asset may appear.
- **Visual:** every card has a 1 px Solume-purple border (no glow or shadow; slightly brighter on hover); the card's market-data labels (PRICE, change, TOKEN VOLUME, TRANSFER FEE, PRICE TREND, the two LP SCORE labels) and the token-detail labels (ISSUER, TYPE, MINT, VERIFIED, TRANSFER FEE, LINKS) are purple, while values keep their own semantic colours.
- **Price change colour** follows the *displayed* value: green when it reads positive, red when it reads negative, amber when it reads `0.00%` (never `+0.00%` in green or `-0.00%` in red).
- **Price trend** is a small labelled chart box (`PRICE TREND · 1H`) of the token-market provider's price samples (Jupiter by default) over the selected timeframe, coloured green / red / amber by that timeframe's movement.
- **Highs and lows** (`1H ON-CHAIN H / L`, `1H NASDAQ H / L · CORE`): the selected timeframe's highest and lowest observed prices, served as `ranges` on each asset. On-chain = the token-market price samples the central schedule already takes (≈ every 55 s for listed assets, kept 24 h in the LiveMarket object and seeded from `price_series` after a restart) — sampled, not candles, and labelled so, with coverage (complete / `≈ partial 62%` / —) and freshness kept apart. Market = Alpaca 1-minute bars (consolidated SIP where entitled, 15 min delayed; IEX for the latest minutes) over the US sessions (pre-market, core, after-hours; holidays and early closes from the calendar) inside the rolling window only, with the session named; a window without trading reads `— Closed`, never a carried-over value. One batched IEX call per minute and one SIP call per five minutes during US sessions, a 24 h backfill on a cold start, nothing while the market is closed; no D1 writes.
- **Token volume** (`{TF} TOKEN VOLUME`, and `$20.4M 1H TOKEN VOLUME` in the toolbar) is Jupiter's token-level volume across every Solana venue Jupiter indexes — how active the asset itself is. It is not Meteora pool volume; the pool rows' **Volume** is each pool's own. Under `TOKEN_MARKET_PROVIDER=coingecko` it is still Jupiter's at 5M / 1H / 6H / 24H; at 15M and 30M, where Jupiter has no window, the card shows **covered-pool volume** (`15M COVERED VOL`): the sum over the asset's CoinGecko-covered pools, with their number and coverage in the tooltip.
- **Top pools:** the highest-volume eligible **USDC** pool and the highest-volume eligible **SOL** pool for the timeframe (TOP USDC / TOP SOL; only one if only one quote exists), with Volume, Fees, Liquidity, LP Score, LP Yield, Vol/TVL, Pool info, Updated and links. **BEST SOL** / **BEST USDC** marks the pool each quote score comes from (the only pool of a quote still gets the tag when it is scoreable); when such a pool is not one of the top pools, the card says so ("Best 6H SOL LP Score: TTWO / SOL · DLMM · Bin 10 · 0.10%, in other pools"); the score box's tooltip names the scored pool with its type, bin step, fee and address, since an asset often has several pools of one pair. **View other pools (N)** opens the rest (sortable by the timeframe's volume or LP Score; one asset at a time, kept in the URL as `open=`). Opening them also lists the asset's Meteora pools live, so a pool newer than the last discovery run appears at once; the open toggle shows the loaded count.
- **Logos:** the issuer's logo, else Jupiter's token icon; if neither exists or the image fails to load (or is a 1-px placeholder), an initials badge on one of six muted tones (stable per symbol).
- **Progressive loading:** the list shows the first **20** assets and appends the next 20 each time the reader approaches the end (an IntersectionObserver presses an understated **Load next 20** button, which is also the keyboard path; a quiet "Loading the next 20 assets…" line while a batch is in flight, a compact **Retry** if one fails — every card already shown stays — and "All N assets loaded" at the end). Every batch is its own server page ( of the same filtered, sorted query; nothing is fetched and hidden), mints already shown are never rendered twice, and the count ("111 ASSETS") is always the full filtered total. Any change of timeframe, search, filter, sort or direction starts again from the first 20. An expanded card stays open while batches are appended ( in the URL). Only the batches near the viewport (±700 px) or holding the opened asset keep polling, so loading 100+ cards does not make every card a high-priority live target — the live service keeps focusing on what is on screen; a batch scrolled back into view refetches at once. No Prev / Next pagination and no site footer: the live-data explanation and the disclaimer live on the About page.
- **Phones and tablets:** a two-row header (brand + indicator, then Markets · About · ♥ Like Solume? Buy me a coffee!), a wrapped filter bar (timeframe and totals, full-width search, selects two to a row, 30 px controls), vertical cards (identity, 2 × 2 market metrics, full-width price trend, the two score boxes side by side, pools, details), and each pool as a compact labelled block (pair + tags, Vol / Fees / Liq, LP Score / Yield / Vol/TVL, Pool info / Updated, 26 px link targets) instead of a squeezed table — no horizontal scrolling at 390 / 430 / 768 / 900 px.
- **Rendering:** cards are memoised and re-render only when their own data changes or one of their values reaches the 60 s limit; the "Updated" ages tick on one shared 1 s clock; off-screen cards skip layout (`content-visibility: auto`); the top pools come with the list (no request per card) and other pools / verification are fetched only when opened.
- **Links** are self-hosted service logos (`public/icons/`, never hot-linked), each with a tooltip and `aria-label` and the exact destination: Meteora (exact pool, highlighted) · **GMGN** (token chart, `https://gmgn.ai/sol/token/<mint>`) · DEX Screener (exact pool) · Solscan (pool account); token details link Solscan · Solana Explorer (the Explorer's own mint `#14F195` mark, `solana-explorer.svg`, distinct from the Solana network logo) · GMGN.
- **Quote logos on the score boxes:** `{TF} SOL LP SCORE` carries the Solana three-bar mark on a black disc (`public/icons/quote-sol.svg`), `{TF} USDC LP SCORE` the blue USDC logo (`quote-usdc.svg`) — 13 px, on the heading line, labelled `SOL` / `USDC` (tooltip and alt), self-hosted; identifiers only.
- **Brand:** the header shows the supplied Solume symbol and wordmark (brand-src/, served from public/brand/); the favicon and the installed-app icons are resized from the same originals by `scripts/app-icons.mjs` (`scripts/icon-check.mjs` verifies them). The interface is a "liquid glass" dark theme on midnight navy: tokens and glass surfaces at the top of `src/frontend/styles.css`.
- **NEW POOL** = the first eligible SOL/USDC pool ever observed for the asset on Meteora (DLMM, DLMM Pro and DAMM v2 count as Meteora), for 24 h.
- **Transfer fee:** Token-2022 transfer fee read from the mint account: `0%`, `⚠ 1.00%`, or `0% · mutable`; shown in the card's market row, its token details and beside every LP score of the asset.
- **Cross-DEX analytics appear only in the Market Intelligence panel** (CoinGecko-covered pools, `MARKET_ACTIVITY=on`; see [docs/COINGECKO.md](docs/COINGECKO.md)): volume and liquidity by DEX, buys and sells, the Meteora breakdown and the DLMM share movement. The pool listings, the LP Score and the rest of the card stay Meteora-only (no DEX filter, no other DEXes' pools). Raydium and Orca pool listings are kept in the code, switched off by configuration (`DEX_RAYDIUM=off`, `DEX_ORCA=off`).
- **Status names:** *Verified* = exact mint confirmed by the issuer or another first-party source. *Verified (independent)* = confirmed by sufficient trusted independent evidence (backend status `corroborated`).

## Architecture

```
                         Free native sources
   Jupiter Tokens API ─ Meteora DLMM / DLMM Pro / DAMM v2 Data APIs ─ Raydium v3 ─ Orca ─ free Solana RPC
          │                           │                                         │
          ▼                           ▼                                         ▼
 ┌──────────────────────────────────────────────┐        ┌───────────────────────────────────┐
 │ LiveMarket Durable Object (in memory)        │        │ Cron jobs (background, D1)        │
 │ current values ≤ 60 s for what is on screen: │        │ catalogue sync · verification     │
 │  open other pools → refreshed now, ~15 s     │        │ pool discovery · structure/fees   │
 │  visible page   → headline ~20 s, pools ~25 s│        │ Jupiter ranking + sparklines      │
 │ LP universe: all Meteora pools, ~30 s        │
 │ 5M/6H on screen → Meteora 5-min history/pool │
 │ stops when nobody is viewing (~45 s / 10 min)│        │ Token-2022 transfer fees          │
 └──────────────────────────────────────────────┘        └───────────────────────────────────┘
                     │  live values                                 │  structure + ranking
                     └────────────────► API Worker (/api/*) ◄───────┘
                                              │
                                  React SPA (Static Assets), polls every 10 s
```

- **Why a Durable Object:** cron runs at most once a minute, so cron-captured data is routinely older than 60 s by the time it is read. The live service refreshes on demand and every few seconds while someone is viewing, keeps values in memory (no D1 writes per refresh), and goes idle when nobody is.
- **Prioritisation:** 1) assets whose other pools are open (immediate refresh, Meteora first), 2) the visible first Markets page (50 rows), 3) the LP score universe (every displayable Meteora pool, in the background, ~30 s), 4) the highest-volume assets (background Jupiter refresh for ranking), 5) everything else progressively less often. Quiet assets are not kept live because they are not shown as current.
- **Browser:** talks only to Solume's API (`connect-src 'self'`). It makes no third-party data requests.

```
src/
  shared/            domain, API types, eligibility, live rule, volume split, Meteora selection, links, fee rules
  worker/
    api/             Hono routes, validation, read model (D1), live view (composition)
    live/            LiveMarket Durable Object + LiveMarketCore (refresh, prioritisation, ≤ 60 s)
    jobs/            market tick (background), source sync, discovery, housekeeping
    services/        verification, classification, aggregation, Jupiter refresh, free pool sync, fees, summaries
    providers/
      rwa/           RwaSourceAdapter implementations
      market/        Jupiter Tokens API
      pools/         Meteora DLMM + DAMM v2, Raydium, Orca (free; report fees + DEX info)
      dex/           DexEnrichmentProvider (Meteora DLMM)
      chain/         Token-2022 mint inspection via free RPC
  frontend/          React app (lib/live.ts = live indicator state + client-side 60 s expiry)
migrations/  tests/  scripts/
```

## Verification model

The **exact Solana mint address** is the identity. Names and tickers are never evidence.

| Status (backend) | Shown as | Meaning |
|---|---|---|
| **VERIFIED** | Verified | Exact mint listed by a first-party issuer source (or an operator's manual verification with recorded evidence) |
| **CORROBORATED** | Verified (independent) | No issuer source, but independent registries list the exact mint with combined weight ≥ 2 (RWA Sonar 1, Jupiter tags 1, tokens.xyz 2) |
| **CANDIDATE** | Candidate | Heuristic or insufficient independent evidence. Never shown on the public site; audited by the owner through `GET /api/candidates` (Bearer `ADMIN_TOKEN`) and the maintenance CLI |
| **REJECTED** | Rejected | Manually rejected |

Heuristic evidence can never produce VERIFIED or CORROBORATED ([`verification.ts`](src/worker/services/verification.ts)). Stablecoins and protocol governance tokens are excluded from the universe.

## Data sources

### Tokenized-asset sources

| Source | Strength | Endpoint |
|---|---|---|
| xStocks (Backed) | first-party | `api.xstocks.fi/api/v2/public/assets?page=N` |
| Backpack Securities | first-party | `api.backpack.exchange/api/v1/assets` |
| Ondo Global Markets + OUSG/USDY | first-party dataset | `docs.ondo.finance/addresses.md` → official token CSV |
| Superstate | first-party | `api.superstate.com/v3/instruments` |
| PreStocks | first-party | `prestocks.com/api/prestocks` |
| RWA Sonar | independent (weight 1) | `rwasonar.com/api/tokens` |
| Jupiter verified tags | independent (weight 1) | `lite-api.jup.ag/tokens/v2/tag?query=verified` |
| tokens.xyz | independent (weight 2) | `api.tokens.xyz/v2/registry` (only with an optional free key) |

### Market data

| Data | Source | Windows | Fees |
|---|---|---|---|
| **Headline** price, change, volume (default provider). Under `TOKEN_MARKET_PROVIDER=coingecko`: token-wide volume for every asset, and the per-token price fallback | Jupiter Tokens API v2 `/tokens/v2/search?query=<≤100 mints>` | 5m · 1h · 6h · 24h | — |
| **Headline** price, 24h change (`TOKEN_MARKET_PROVIDER=coingecko`) | CoinGecko Pro API `/onchain/simple/networks/solana/token_price/<≤100 mints>` (price ÷ the mint's UI multiplier) | shorter changes sampled by Solume | — |
| **Covered-pool volume** (`TOKEN_MARKET_PROVIDER=coingecko`) | Sum over the asset's CoinGecko-covered pools (the Market Intelligence collection below), labelled with pools and coverage | 15m · 30m | — |
| **Market Intelligence** (every covered DEX; `MARKET_ACTIVITY=on`) | CoinGecko Pro API `/onchain/networks/solana/tokens/<mint>/pools` (discovery, paged), `/onchain/networks/solana/pools/multi/<≤50>?include_volume_breakdown=true` | 5m · 15m · 30m · 1h · 6h · 24h | — (pool fees stay Meteora's) |
| **Meteora DLMM** pools | `dlmm.datapi.meteora.ag/pools?query=<mint>` (all pools of an asset in one call), `/pools/{id}` (one pool), `/pools/{id}/volume/history?timeframe=5m&start_time&end_time` (per-bucket volume, LP fees, protocol fees) | 1h · 24h native rolling; **5m** = the last complete 5-minute bucket; **6h** = the 72 complete 5-minute buckets before the in-progress one plus the in-progress bucket, i.e. [E − 6 h, fetch time] (same interval for volume and fees, explicit start / end) | reported 1h · 24h (LP fees, dynamic fee included); 5m / 6h = the LP fees **collected in those buckets** (never volume × rate) |
| **Meteora DLMM Pro** pools | `dlmm-pro.datapi.meteora.ag` (list, detail and 5m history endpoints; listing calls get one 6 s attempt, so a slow Pro API holds the other Meteora pools for seconds, not for the 46 s of three 15 s attempts) | Same history-window calculation as DLMM | LP fees only, never estimated: 1h · 24h = the pool endpoint's `fees` − `limit_order_fees` (its `fees` include limit-order maker fees); 5m–6h = the history buckets' `fees` (LP fees alone); protocol share excluded. Tick spacing (1–256), not a bin step. |
| **Meteora DAMM v2** pools | `damm-v2.datapi.meteora.ag` (same shape) | as DLMM | as DLMM; a fixed-fee pool with volume but no reported fee falls back to ≈ volume × rate × its observed LP share (the LP Score's own input) |
| **Raydium** CLMM / CPMM / AMM v4 | `api-v3.raydium.io/pools/info/ids` (batches of 50), `/pools/info/mint` (discovery) | 24h native; **5m · 1h · 6h on-chain** (below) | reported 24h (`day.volumeFee`); 5m/1h/6h exact from swap events |
| **Orca** Whirlpools / Splash | `api.orca.so/v2/solana/pools?addresses=` (batches of 40), `?tokensBothOf=` (discovery) | 24h native (null = no trades → 0); **5m · 1h · 6h on-chain** (below) | reported 24h (adaptive surcharge included); 5m/1h/6h exact from swap events |
| **Raydium / Orca swap stream** | `logsSubscribe` per pool on `wss://rpc.solanatracker.io/public` (free, keyless); `getSignaturesForAddress` / `getTransaction` / `getBlockTime` for gaps and timing | 5m · 1h · 6h | LP + protocol (+ fund) fees per swap |
| ZeroFi, Manifest, Byreal, PancakeSwap, FluxBeam | no reliable free API | — | — (listed as "not measured") |
| Token-2022 transfer fees | `getMultipleAccounts` + `getEpochInfo` via Solana Tracker public RPC (PublicNode fallback) | — | — |

Raydium, Orca and the swap stream are only used with `LIVE_DEX_SCOPE=all` (retained multi-DEX mode); production is Meteora-only.

Measured from Cloudflare's edge (Oct 2026): Jupiter, Meteora DLMM/DAMM v2, Raydium and Orca all work; GeckoTerminal, CoinGecko keyless and DEX Screener are throttled on Cloudflare's shared egress IPs and are not used (the CoinGecko integration uses the keyed Pro API, `pro-api.coingecko.com`, which is limited per key rather than per IP). `api.mainnet-beta.solana.com` blocks Workers; Solana Tracker's public RPC works.

## On-chain short windows (Raydium, Orca) — disabled

> **Effectively off** since Solume became Meteora-focused (the vars may read `on`, but with `DEX_RAYDIUM` / `DEX_ORCA` off no on-chain window is collected or shown): nothing customer-facing uses Raydium / Orca data any more. The code, tests and the Helius key are kept; set both to `on` (and `LIVE_DEX_SCOPE=all`) to restore it. The description below is of the retained mechanism.

Raydium and Orca publish only 24-hour pool figures, so Solume measures 5m / 1h / 6h itself from the chain, inside the existing LiveMarket Durable Object (`src/worker/onchain/`):

- **Mechanism — swap events, not counters.** Raydium CLMM's `swap_in/out_amount` counters are no longer maintained by the deployed program (the fields are now padding and read 0 or frozen on live pools), CPMM has no counters, and Orca Whirlpools have none. Every swap instead emits an event in its transaction logs — Raydium CLMM / CPMM `SwapEvent`, Orca `Traded` — with the exact amounts and fees. A `logsSubscribe({mentions:[pool]})` stream per pool delivers every successful transaction's logs; events are attributed to the emitting program via the invoke stack and filtered to that pool.
- **Counting:** quote side only (the exact USDC or WSOL leg), once per swap, both directions; SOL converted with the SOL/USD price at the swap's own time (Jupiter sample ≤ 2 min away, interpolated; never one final price). Failed transactions, duplicates, other pools' events and absurd values are discarded.
- **Fees:** Raydium `trade_fee` (LP + protocol + fund, dynamic part included) and Orca `lp_fee + protocol_fee`, exactly as charged; a fee charged in the RWA token is converted at that swap's own rate. Never estimated from a nominal rate.
- **Time base:** each swap is stamped with its block time (slot clock fitted from one `getBlockTime` per minute) into 10-second buckets. Windows end on a bucket boundary 5–15 s behind now, so swaps still in flight (p99 delay 4 s) are never missing at the edge.
- **Warm-up, never fabricated:** a window is shown only when observation spans all of it (coverage intervals per pool). Until then the pool cell reads *warming up* and the volume split says *"Raydium 1H volume warming up"*. A fresh start has 5m after 5 minutes, 1h after an hour, 6h after six hours; nothing is extrapolated.
- **Survives restarts and deploys:** buckets are checkpointed to the object's own storage (one record per minute plus a small state record, every ~15 s; never D1). After a restart, buckets and coverage are restored and the downtime is backfilled from the pool's signatures (`getSignaturesForAddress` + `getTransaction`, rate-limit aware). A gap that cannot be recovered stays uncovered and the windows spanning it stay *warming up*.
- **Reliability:** two sockets × ≤ 75 pools; heartbeats every 10 s; a socket silent for 30 s with an unanswered heartbeat is reconnected with backoff and its gap backfilled; a subscribe reply that never arrives is retried after 15 s.
- **Verification (the free stream can silently drop notifications under load):** every tracked pool is audited on its own cadence — expanded assets every 30 s, the 20 busiest pools every 60 s, the next busiest (top 60) every 120 s, the rest every 300 s — slower tiers stretched (≤ 10 min) when the total would exceed 0.7 audits/s. An audit lists *all* of the pool's signatures since its last verified point and checks every successful one was received; a missed one is fetched and counted, and every pool on that socket becomes due for audit at once. Three or more missed swaps in one audit resubscribe the pool **make-before-break**: the replacement subscription is requested at once and the old one keeps streaming until it is confirmed (overlapping notifications are deduplicated), so the switch itself loses nothing — before, the pool was unsubscribed until the next tick, which on a busy pool lost more swaps than the threshold and kept it in a resubscribe / repair loop. On the free provider, repairs come first but take at most half of a tick's audit budget while other pools are due, and a transaction not yet served moves to the back of the queue instead of stopping the tick. All collector RPC shares a ~1 call/s budget (the free provider's tolerance).
- **Fail closed:** a pool's 5m/1h/6h value is shown only when its socket and subscription are healthy (≤ 45 s, so the ≤ 60 s rule holds), the window was observed in full, its last successful audit is recent (≤ 2 × its interval + 30 s), and no repair, truncated-log lookup or SOL pricing is pending (a gap still being backfilled is a coverage hole, so windows spanning it are *warming up*). Otherwise the cell is — (*unverified*) or *warming up* — never a possibly wrong figure.
- **Which pools (≈ 115–150, measured coverage):** baseline = the global top 75 pools by 24h volume ∪, for each of the top-50 Markets assets, its pools until ≥ 95 % of that asset's Raydium/Orca volume — 114 pools holding 95.3 % of all eligible Raydium/Orca volume, with every top-50 asset at ≥ 95 % of its own (a plain global top-100 would hold 95.7 % of volume but leave 20 of those assets under-covered). On top: **every** pool of an expanded asset (even above the 140-pool cap), and the 95 % set of each asset visible on the Markets page; interest is sticky for 10 minutes (no subscription churn while scrolling), and a newly added pool gets its last 65 minutes backfilled so 1h is available at once. Token order is read from each pool account, never assumed.
- **Measured accuracy (production, Oct 2026):** per-signature reconciliation of five pools (TTWO, TSLAx, NVDAx, SPCX; Raydium CLMM and Orca; USDC and SOL) over ~50 minutes: **all 2,755 on-chain swaps counted, 0 missed, 0 amount mismatches**; 5m windows vs an independent chain recount: −0.022 % aggregate over 11 pools; 1h vs DEX Screener: median ±0.15 % (worst −2.7 %); 6h vs DEX Screener: median ±0.5 % (worst +1.8 %). Details in [BUILD_REPORT.md](BUILD_REPORT.md) Part M.
- **Optional Helius key in the RPC pool (HTTP only; one key, one budget):** with `HELIUS_LANE=on` and the secret `HELIUS_API_KEY_1`, the key becomes the one keyed endpoint (`helius`) of the collector's RPC pool (`src/worker/onchain/rpc.ts`, `helius.ts`), with its own health, pacing and credit budget; it is tried before the keyless endpoints, which stay as the fallback. **Exactly one key is read** (`HELIUS_API_KEY_1`), and Solume stays within that key's allowance; the RPC client accepts at most one keyed endpoint. A call goes to the key when it can take it; when it cannot (cooling, paced out or out of credits) a keyless endpoint does. One call tries at most three endpoints. By default the pace starts at 2 requests/s and eases to at most 5 (`HELIUS_KEY_MAX_RPS`; Helius Free allows 10); credits refill at no more than 27,000 a day (`HELIUS_KEY_DAILY_CREDITS`) and never faster than what is left of 850,000 a month (`HELIUS_KEY_MONTHLY_CREDITS`) spread over the rest of the UTC month, in a bucket holding at most ten minutes of that rate; at either limit the key takes nothing more until the next day / month. Both defaults sit inside Helius Free's allowance (10 requests/s and 1M credits/month per project). A throttle, timeout or server error cools the key (the server's Retry-After, else exponential backoff); a key the provider refuses (401 / 403 / "max usage") cools for 30 minutes, doubling to 6 hours. Credit usage is persisted in the object's storage, so a restart or deploy neither resets the budget nor hands out a fresh burst. The WebSocket stream stays on the free provider (Helius charges 2 credits per 0.1 MB of WebSocket data: the measured ~54 KB/s stream alone would be ≈ 2.8M credits/month). `HELIUS_LANE` is `on` or off: any other value leaves the key out of the pool. The key never appears in logs, errors, diagnostics or the frontend: only the endpoint name `helius`.
- **Mode:** `ONCHAIN_WINDOWS` = `off` | `shadow` (collect + diagnostics only) | `on` (shown). 24h stays the DEX's own figure. Diagnostics: `GET /api/live/onchain?pools=<a,b>`.

## Pool eligibility (enforced at the data layer)

[`src/shared/eligibility.ts`](src/shared/eligibility.ts) is applied at ingest, in aggregation, in every pool/filter query and in the live view:

- One side is the exact verified mint; the other side is exactly canonical USDC or WSOL (shown as SOL). Matching is by mint, never by symbol.
- Pump.fun is excluded (bonding curves and PumpSwap) everywhere: volume, counts, shares, rankings, DEX filter, NEW POOL.
- RWA/RWA, USDT and arbitrary-token pairs are excluded. Abandoned pools (< $100 liquidity and no volume) are not listed.

## Meteora share and top DEX — not shown

> Not part of the Meteora-focused UI. The API still computes the split (over Meteora pools only when `LIVE_DEX_SCOPE=meteora`); the description below is of the retained mechanism.

For the selected timeframe, `freshEligiblePoolVolume` = Σ volume of eligible pools whose values were refreshed within 60 s, aggregated by DEX (Meteora DLMM + DAMM v2 count as Meteora). Shown as `Meteora 45% · Raydium 31% · Orca 16% · …`; the Markets table shows the compact Meteora share and the top DEX.

The split is shown only when it is trustworthy:
- every measured pool that matters has a live value for the timeframe — a pool with no 24h volume counts as 0; a pool whose DEX does not publish the timeframe is ignored only if it is immaterial (≤ 2 % of the asset's live 24h pool volume);
- otherwise **"Volume split unavailable"** with the reason (e.g. *Raydium does not publish 1H pool volume*, or *Pool data refreshing*);
- DEXes with eligible pools but no free source (ZeroFi, Manifest, …) are not in the denominator and are disclosed: **"Measured 1H volume: Meteora 61% · Raydium 30% · Orca 9% · Other eligible DEXes not measured: ZeroFi"**. It is a share of *measured* volume and is never called complete market share.

Raydium and Orca 5m / 1h / 6h come from the on-chain layer (above). The split at those timeframes is authoritative only when pools with a verified value hold **≥ 95 % of the asset's known Raydium/Orca 24h volume** (an uncovered remainder ≤ 2 % of the asset's total eligible volume cannot distort it and is ignored); otherwise it reads *"Volume split unavailable"* with the reason — *Raydium 1H volume warming up*, *Orca 5M volume being verified*, or *Raydium/Orca 1H coverage 87% (needs 95%)*. A share is never computed from one tracked pool while other meaningful pools are missing.

## Pool fees

Structural fee configuration (DLMM base fee and bin step, Raydium fee rate and tick spacing, Orca fee tier, DAMM v2 base fee) is stored and merged field by field: a source that later omits a field never erases it. Fee **revenue** follows the selected timeframe and the live rule:

| | Reported (`$x`) | Estimated (`≈$x`) | Unavailable (—) |
|---|---|---|---|
| Meteora DLMM | 1h, 24h (rolling); 5m, 6h (collected in the 5-minute history buckets) | never (dynamic fee) | 5m, 6h only while the history cannot be fetched or is lagging (the newest complete bucket not yet served) |
| Meteora DAMM v2 | 1h, 24h; 5m, 6h from the history buckets | only a fixed-fee pool with volume but no reported fee for the window: volume × fixed rate × the pool's observed LP share (`estimateLpFees` — the LP Score's own fee input, so the row and the score agree) | dynamic / scheduled pools without history at 5m, 6h; a fixed-fee pool whose LP share Meteora has not reported yet |
| Raydium | 24h; 5m, 1h, 6h exact from swap events (LP + protocol + fund) | only a swap whose logs were truncated (flagged ≈) | windows still warming |
| Orca | 24h; 5m, 1h, 6h exact from swap events (lp_fee + protocol_fee) | only a swap whose logs were truncated (flagged ≈) | windows still warming |
| Unmeasured DEXes | — | — | all |

Dynamic or adaptive fees are never estimated from a nominal rate. A window with no volume has 0 fees. **Meteora fee semantics** (verified against the live DLMM and DAMM v2 Data APIs, 2026-10-22; BUILD_REPORT Part T.6): on the pool endpoints and in the history buckets, `fees` is the **LP-attributable** share of trading fees and `protocol_fees` the protocol's share, reported separately (DLMM `protocol_fees / (fees + protocol_fees)` ≈ the configured 10 %; DAMM v2 ≈ its configured 20 %). The **FEES** column, LP Yield and the LP Score all use `fees` only — LP fees, never total trading fees and never protocol fees. The sum of the 12 complete 5-minute buckets of an hour equals that hour's 1h bucket exactly. Raydium and Orca figures (retained multi-DEX mode only) are totals paid by traders (LP + protocol (+ fund)) and are multiplied by the LP share for the score.

**Meteora history semantics (measured 2026-10-22):** `start_time` and `end_time` snap down to 5-minute bucket boundaries and buckets are whole — a window can never begin mid-bucket. The bucket at the snapped `end_time` counts trades only up to that instant, so with `end_time = E + 5 min` the in-progress bucket at E carries its cumulative volume and fees, updated within seconds (it moved in step with the pool endpoint's rolling 30m figure at every 10-second poll). Hence:

| Timeframe | Window Solume shows (Meteora pools) | Recency |
|---|---|---|
| **5M** | the **last complete 5-minute interval** [E − 5 min, E) — e.g. 14:30–14:35 UTC. A rolling five minutes ending now is impossible: the oldest bucket cannot be trimmed, and the in-progress bucket alone covers 0–5 min | ended 0–5 min before the fetch; labelled as such everywhere (card score box, tooltips, the indicator: `Live · 23s · 5M pools measure 14:30–14:35 UTC`) |
| **6H** | the 72 complete buckets before E **plus the in-progress bucket**: [E − 6 h, fetch time], 6 h 0 m–6 h 5 m long (contains the last six hours) | current to the fetch (newest activity seconds old) |
| 1H / 24H | Meteora's own rolling figures | current to the fetch |

Volume and fees always share the window; the API serves it per pool (`windows[tf] = { start, end, buckets, partial }`) and the LP Score carries it (`lp.window`), so a 5M score is never presented as rolling. 15M and 30M are built the same way from the last 3 and 6 complete buckets. The history pass runs once per 5-minute bucket for every pool with 24 h volume (one call serves 5M / 15M / 30M / 6H), independent of what is on screen. "Live · Xs" is **data freshness** (how long ago the values were fetched), distinct from the **measurement window**, which each figure's tooltip names.

**Liquidity (TVL) is current pool state, not a timeframe figure.** A pool row's Liquidity is Meteora's `tvl` for that pool (token amounts × its prices) from the same Data API pool-state response that supplies the rolling 1H / 24H volume and fees, fetched by the live service's central pass (every tracked pool every ~30 s, in the background) and served only while ≤ 60 s old — the same figure on 5M, 1H, 6H and 24H. It is never taken from the background D1 state. Measured 2026-10-23 against on-chain reserve balances read at the same instant (nine pools, 36 samples each): the Data API's amounts trail the chain by 0–10 s typically and ≤ 40 s on a busy pool, its `tvl` is within 0.3 % of reserves × its own prices, the list and single-pool endpoints agree (same index), and Solume's row equals the API to the cent at a median age of 5 s. The Meteora pool page shows the same `tvl` and does not refresh it after load. An asset often has several pools of one pair (TTWO has three TTWO / USDC pools with different TVLs); the card's score box names the pool it scores (pair, pool type, bin step, fee) in its tooltip, and each row's Pool info tells them apart. The LP Score's fee-efficiency input and the Vol/TVL column use this current TVL as their denominator on every timeframe (5M / 6H volume and fees describe their interval; the TVL is the pool now — intentionally; no historical TVL is invented). The `Sort: liquidity` key is the live sum of the asset's displayable Meteora pool TVL (≤ 60 s), with the stored summary only while the live universe warms up.

## LP Activity Score

*Given the trading activity, the fees it generated and the liquidity competing for them, how active has this pool been relative to its peers?* — a **relative comparison of observed activity** for the **selected timeframe** (5M, 15M, 30M, 1H, 6H or 24H). Not a profitability estimate or a probability.

- **Inputs (per selected timeframe):** `feeYield = LP fees / current TVL`, `turnover = volume / current TVL`, the absolute LP fees and the absolute volume. The denominator is the pool's **current** total liquidity (TVL, ≤ 60 s) on every timeframe — the timeframe decides the fees and volume, never the TVL (Meteora active-bin liquidity is not used: it would make DLMM incomparable with the others).
- **Score** = `0.45 × fee-yield percentile + 0.20 × turnover percentile + 0.25 × LP-fees percentile + 0.10 × volume percentile` (`LP_WEIGHTS`), rounded to 0–100. Percentiles are mid-rank over **every scoreable eligible pool of the same DEX family that traded in the timeframe** (DLMM and DAMM v2 form one Meteora universe; not the page, filter or asset; never across DEXes); a scoreable pool with no volume in the timeframe scores 0 and is not counted in the ranking. **A ranking is published only when at least 20 such pools traded** (`LP_MIN_UNIVERSE_POOLS`): below that every pool of the DEX shows — for the timeframe. The same formula for every DEX — no Meteora bonus.
- **LP fees, best source first:** 1) Raydium / Orca 5m/1h/6h measured on-chain (complete, verified windows only; retained multi-DEX mode) × the pool's LP share; 2) the DEX's own figure — Meteora `fees` (already LP-only): the rolling 1h / 24h figure, or for 5M / 6H the fees collected in its 5-minute history buckets; Raydium `day.volumeFee` × LP share; Orca `stats.fees` × LP share; 3) a fixed-fee estimate (volume × fixed rate × LP share, shown `≈ 84`; `estimateLpFees` in `src/shared/pools.ts`, the same function behind the row's `≈$x` fee, so the figure shown is the score's input), only for a fixed-fee pool with no reported figure and a known LP share; otherwise no score (`—`). Dynamic / adaptive fees are never estimated from a configured rate, and a tracked on-chain window that is warming up or unverified gives no score rather than an estimate. LP share: Raydium `1 − (protocolFeeRate + fundFeeRate) / 10⁶` (typically 0.84); Orca `1 − protocolFeeRate / 10⁴` (typically 0.87; equal to the swap events' `lp_fee`); Meteora's `fees` are already LP-only; LaunchLab-migrated Raydium CPMM pools (creator fees) get none.
- **A score needs** live (≤ 60 s) timeframe volume, timeframe LP fees and liquidity, with **liquidity ≥ $100** (Solume's dust / abandoned-pool threshold: below it the liquidity has usually been withdrawn after trading and ratios against it are meaningless). No partial scores, no stale values, no substitution from another timeframe.
- **Universe:** every eligible Meteora pool (exact asset mint against canonical USDC or WSOL) of a verified / corroborated asset with ≥ $100 liquidity or any 24 h volume, loaded from D1 every 10 min (~310 pools of ~225 assets, Nov 2026) and refreshed centrally every ~30 s whether or not anyone is viewing, 40 assets per list call; the 5-minute history pass (one call per pool with 24 h volume, ≤ 2.5/s) runs once per bucket. Rankings are recomputed in the background every 60 s at 5M / 15M / 30M / 1H and every 5 min at 6H / 24H (bucketed inputs change once per bucket), published only while ≥ 90 % of the universe is live, and retained for 10 / 20 / 30 / 60 min and 3 / 6 h respectively before reading `expired`; `warming up` until the first complete pass after a restart.
- **Warnings beside the score, outside it:** *Thin liquidity* under $2,000 (the bottom 36 % of scoreable pools, carrying 0.63 % of 24h volume) — little capital can be deployed; **⚠ 1.00% transfer fee** for Token-2022 assets charging one (never hidden by a high score; not in the maths, since its cost depends on deposits, withdrawals and holding period).
- **Shown as:** `LP SCORE` with a tooltip (the timeframe's fee efficiency %, Volume / TVL, volume, LP fees, liquidity, fee source: native DEX / estimated, percentiles) in every Meteora pool row (a THIN flag and a ⚠ transfer-fee mark where they apply), and as the asset's **SOL** and **USDC** cells in the card's LP Score panel (its best SOL-quoted and best USDC-quoted Meteora pool for the timeframe, independently, with that pool's fees and TVL underneath). The pool rows show Volume, Fees, TVL, LP Score and Vol/TVL (computed in the browser from the row's volume and liquidity); the fee-efficiency ratio (fees ÷ TVL) is an input of the score and is not shown as a column. Markets can be sorted by either quote score (`sort=lp:sol` / `lp:usdc`), LP fees, pool volume or Vol/TVL; other pools by volume or LP Score. No annualised APR is shown.

## Discovery

- **New assets:** issuer catalogues re-synced every 15–60 minutes; a new exact mint becomes VERIFIED automatically (NEW ASSET).
- **Pools:** the reconcile cron (`5,20,35,50 * * * *`) sweeps a quarter of the verified / corroborated universe on Meteora DLMM and DAMM v2 each run — every asset about once an hour — plus every asset that traded in the last hour on every run, 40 mints per batched list call at ≤ 2.5 calls/s; the live service's 30 s central pass stores any new live pool it lists at once. Raydium / Orca discovery exists but is off while `DEX_RAYDIUM` / `DEX_ORCA` are `off`. Only eligible pools (exact asset mint against canonical USDC / WSOL) with ≥ $100 liquidity or any 24 h volume are stored.
- **D1 resilience:** every write made by discovery and the health bookkeeping is an idempotent upsert (discovery events are inserted with a `WHERE NOT EXISTS` guard), run with bounded retries on transient D1 failures (`D1_ERROR: Network connection lost`, resets, timeouts, SQLITE_BUSY: 3 retries at 250 ms / 1 s / 3 s). A job that still fails is recorded as `[database] …` or `[upstream] …`, so a D1 outage is never read as a Meteora problem, and the next successful run restores `healthy` automatically.
- Pools found on an asset's first scan, or on a DEX source's first scan of an asset, are history (no NEW POOL).

## Development

```bash
npm run setup        # npm install + local D1 migrations
npm run dev:all      # Vite dev server (React + Worker + Durable Object in workerd) + Cron emulator → http://localhost:5173
npm run check        # typecheck, lint, tests, badge app tests, build, brand assets, client-bundle scan (what CI runs)
npm run test:badge   # the badge app alone (badge/README.md): its Lua on a stand-in badge; badge:zip builds the App Store upload
npm run badge:emulator   # the badge app on the official Solana OS emulator, in a headless browser (needs the network; not part of check)
npm run check:release   # public-launch gate: check:bundle plus the operator identity published on the policy pages
npm run validate:live -- --url=https://solume.fun      # ADMIN_TOKEN=… adds the owner /api/status checks
```

## Deployment

```bash
npm install
npx wrangler login
npx wrangler d1 create solume                 # paste database_id into wrangler.jsonc
npx wrangler secret put ADMIN_TOKEN           # optional: run jobs on demand
npx wrangler secret put JUPITER_API_KEY       # optional, free key (portal.jup.ag): 1 req/s per org instead of ~0.5 req/s per shared IP
npm run deploy                                # = remote D1 migrations → build → wrangler deploy (incl. the LiveMarket Durable Object)
curl https://solume.fun/api/health
curl -H "Authorization: Bearer $ADMIN_TOKEN" https://solume.fun/api/status   # owner-only
```

`npm run deploy` always applies D1 migrations before uploading code. A deploy restarts the live service; the first view afterwards shows "Refreshing…" for a few seconds.

## Cron jobs (background only)

| Schedule (UTC) | Job | Work |
|---|---|---|
| `* * * * *` | market-tick | Jupiter refresh into D1 (ranking, sparklines) → background Meteora pool state (hot pools every 5 min) → summaries → DLMM enrichment of new pools |
| `*/15 * * * *` | source-sync | Issuer/registry sync → verification → enrichment refresh → Token-2022 transfer-fee inspection |
| `5,20,35,50 * * * *` | reconcile | Pool discovery (Meteora DLMM / DLMM Pro / DAMM v2) — Raydium / Orca only with `LIVE_DEX_SCOPE=all`; the job's label follows its scope |
| `40 * * * *` | housekeeping | Retention |

Nothing a cron writes is shown as a current market value.

## Configuration & secrets

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `DB` | D1 binding | **required** | Database |
| `LIVE` | Durable Object binding | **required** | Live market service (`LiveMarket`) |
| `ADMIN_TOKEN` | secret | optional | Enables `POST /api/admin/jobs/:job` |
| `JUPITER_API_KEY` | secret | optional (free) | `api.jup.ag` at 1 req/s per organisation; keyless `lite-api` otherwise |
| `SOLANA_RPC_URL` | var / secret | optional | Your own free-tier RPC endpoint (fee inspection; the Token-2022 UI multipliers when no Helius key is configured or it cannot take the read; tried first by the on-chain layer). The keyless public endpoints answer 401 / 429 to Cloudflare's shared addresses |
| `SOLANA_WS_URL` | var / secret | optional | WebSocket endpoint paired with `SOLANA_RPC_URL` (default: derived from it) |
| `ONCHAIN_WINDOWS` | var | optional | `off` \| `shadow` \| `on` — the Raydium/Orca 5m/1h/6h layer |
| `HELIUS_API_KEY_1` | secret | optional; needed in practice with `TOKEN_MARKET_PROVIDER=coingecko` on Cloudflare | The Helius key for the on-chain RPC pool: one HTTP endpoint, `helius`, with one budget. It is the only Helius secret read. With `HELIUS_LANE=on` and CoinGecko as the price provider, the Token-2022 UI multipliers CoinGecko prices are divided by are read through it (100 mints a call, a few calls every half hour), whether or not the on-chain windows are collected |
| `HELIUS_LANE` | var | optional | `on` \| `off` (default; any other value is off) — whether the Helius key joins the RPC pool |
| `HELIUS_KEY_DAILY_CREDITS` / `HELIUS_KEY_MONTHLY_CREDITS` | var | optional | The key's credit limits per UTC day / month (defaults 27000 / 850000); one number each |
| `HELIUS_KEY_MAX_RPS` | var | optional | The key's request-rate ceiling (default 5/s, at most 9; Helius Free allows 10/s) |
| `LIVE_DEX_SCOPE` | var | optional | `meteora` (production: only Meteora pools are refreshed live, returned, scheduled for discovery / background refresh, and counted as "has markets") \| `all` (default: every free source) |
| `TOKENS_XYZ_API_KEY` | secret | optional | Enables the tokens.xyz registry source |
| `COINGECKO_API_KEY` | secret | optional | CoinGecko Pro API key: needed by `TOKEN_MARKET_PROVIDER=coingecko` and `MARKET_ACTIVITY=on`; without it neither makes a request |
| `TOKEN_MARKET_PROVIDER` | var | `jupiter` (default) \| `coingecko` \| `gmgn` | Token price, change and volume. `coingecko` = CoinGecko for price and 24H change (and 15M / 30M covered-pool volume), Jupiter for token-wide volume and as the labelled per-token price fallback (without the key: Jupiter alone). `jupiter` is the complete rollback |
| `MARKET_ACTIVITY` | var | `off` (default) \| `on` | The Market Intelligence panel and `/api/assets/:mint/activity` |
| `COINGECKO_DAILY_CALLS` | var | optional | Solume's own cap on CoinGecko calls per UTC day (default 18000; 500–100000). The plan's remaining monthly credits lower it further when they would not last the month |
| `NEW_BADGE_HOURS` | var | optional | NEW ASSET window (NEW POOL is fixed at 24 h) |
| `SUPPORT_STRIPE_URL` | var (**public**) | set: `https://buy.stripe.com/14A28k5uA4amc0U2NGgbm01` | Stripe hosted Payment Link (`https://buy.stripe.com/…` or `donate.stripe.com`) for card / Apple Pay / Google Pay support; served by `GET /api/support` |
| `SUPPORT_SOLANA_ADDRESS` | var (**public**) | set: `F6n783LDjKHsCQehb5XRJ7ARGfE9b3oGeDqGBmdjUJor` | Public Solana wallet address that receives SOL / USDC support (Solana Pay); served by `GET /api/support` |
| `PUBLIC_ACCESS` | var | `on` (default) \| `off` | Emergency switch: `off` makes every public `/api` route answer 503 with `retry-after` while the owner routes keep working. Editable in the dashboard (Settings → Variables) without a code deploy; re-enabling Cloudflare Access on the hostname is the instant alternative |
| `EDGE_CACHE` | var | `on` (default) \| `off` | Shared per-data-centre cache in front of the public GET routes (5 s live, 15 s market status, 30 s filters, 60 s config) |
| `BADGE_API` | var | `on` (default) \| `off` | The badge API's own switch: `off` makes `/api/badge/v1/*` answer 503 with `retry-after` (the badge app says "PAUSED" and keeps what it shows) and skips the badge signature check; the website and every other route are untouched. Changing it in the dashboard needs no build but is a deployment: a new version of the same code with the new value, and the next `wrangler deploy` restores the value in `wrangler.jsonc` ([badge/DEPLOY.md](badge/DEPLOY.md)) |
| `UNDERLYING_MARKET_DATA` | var | `on` (default) \| `off` | The Alpaca layer: `off` builds no client (no request, nothing served: underlying reference, premium / discount, market H/L, the New York session) whatever the secrets; the other exchanges' embedded calendars stay |
| `ALPACA_API_KEY_ID` / `ALPACA_API_SECRET_KEY` | secrets | optional | Alpaca Market Data (Basic). **Public redistribution of Alpaca data is unresolved** (Alpaca's terms limit the Basic plan to personal, non-commercial use; written confirmation requested; see [Open items since the public launch](#open-items-since-the-public-launch)): `UNDERLYING_MARKET_DATA=off` withdraws the layer |
| `API_RL` / `API_RL_HEAVY` / `ADMIN_RL` | rate-limit bindings | configured | Per-IP ceilings: public reads 300/min, asset detail + pools 120/min, owner routes 30/min (see Security) |

Every variable and secret the Worker reads is listed with its default in `.env.example` (identical to `.dev.vars.example`). For local development copy it to `.dev.vars`, which is git-ignored; production secrets are set with `wrangler secret put` and are never committed.

**Private vs public configuration.** Private, server-side only (Cloudflare secrets, read inside the Worker / Durable Object, sent to the provider as a header or in the request the Worker makes, never in a client URL or bundle): `JUPITER_API_KEY`, `COINGECKO_API_KEY`, `TOKENS_XYZ_API_KEY`, `HELIUS_API_KEY_1`, `ADMIN_TOKEN`, `SOLANA_RPC_URL` / `SOLANA_WS_URL`. Intentionally public (plain vars; they appear in `GET /api/support` and on the Support page): the Stripe Payment Link URL, the receiving Solana address and the canonical USDC mint. The browser never talks to an authenticated provider: `browser → Solume Worker → provider`. No `VITE_` variable exists, source maps are not emitted, and the test suite asserts that no public or owner response contains a configured secret (`tests/security.test.ts`).

## Usage within the plan

- **Live refreshes write nothing to D1**: current values live in the Durable Object's memory; only the alarm is stored. Live market refreshes run only while someone is viewing (interest lapses ~45 s after the last request).
- **On-chain layer (measured in production, Oct 2026):** the object stays active (alarm every ~10 s, two outbound WebSockets, ~115–150 pools): ≈ 330k GB-s/month of duration (included: 400k), ≈ 0.35M invocations, ≈ 0.35M storage rows written (included: 50M); WebSocket messages received fall with the smaller set (they were 24–52/s for 300 pools, mostly from the busiest pools, which are still tracked) → at most ≈ $0.95/month if billed at 20:1; total ≈ $5.3–6/month. No D1 writes; free RPC capped at ~1 call/s (audits, repairs, backfill).
- **D1 writes** come from background jobs: Jupiter rows only for assets that traded in the last hour; background pool state every 5–60 min by tier (no longer every minute); structure only when it changes. Per-minute tables have no secondary indexes.
- **Upstream calls while one person views Markets**: Jupiter ~4–6 calls/min (batched 100), Meteora ~2 list calls per visible Meteora asset every ~25 s — all within free limits. The LP score universe adds, while Solume is in use (+10 min): ~230 Meteora list calls every ~30 s (1H and 24H fees come with them). While **5M or 6H** is selected, one history call per active Meteora pool per refresh is added (visible page + universe ≈ 280 pools / 30 s, spaced ≤ 20 requests/s; nothing at 1H / 24H), well inside Meteora's 30 requests/s. No D1 writes; it stops when nobody uses Solume. Scheduled Raydium / Orca calls: none under `LIVE_DEX_SCOPE=meteora`.

## API

| Route | Purpose |
|---|---|
| `GET /api/assets?timeframe=&sort=(volume\|price\|change\|liquidity\|pools\|symbol\|name\|first_seen\|lp_sol\|lp_usdc\|vol_tvl\|lp\|lp_1h\|lp_24h\|best_lp)&direction=&type=&issuer=&dex=&status=&fee=&quote=all\|sol\|usdc\|both&new=1&search=&markets=active\|all&limit≤100&offset` | Markets: one item per card — live headline, `bestLpSol` / `bestLpUsdc` (selected timeframe, per quote), `volTvl` (sort key), `meteora` (top USDC / SOL pool views + `otherCount`), token links. `markets=active` = at least one eligible Meteora pool; `quote` = eligible Meteora pool(s) of that quote |
| `GET /api/assets/:mint` | Asset, transfer fee, identity evidence |
| `GET /api/assets/:mint/activity?timeframe=` | Market Intelligence for one asset (CoinGecko-covered pools): volume, liquidity, buys / sells by DEX, the Meteora breakdown, DLMM share movement, coverage and the age of the figures. Answers `status: "off"` unless `MARKET_ACTIVITY=on` with a key; never causes an upstream call |
| `GET /api/assets/:mint/pools?timeframe=` | Expanded asset: refreshes its pools now (Meteora first); pools (`lp`, `windows` = exact 5m / 6h interval), Meteora selection, split |
| `GET /api/badge/v1/markets?tf=&s=(vol\|lps\|lpu\|pvs\|pvu\|vts\|vtu)&o=&n≤12` · `GET /api/badge/v1/assets/:mint?tf=&o=&n≤10&pool=` | The same Markets data for the [Solana Breakpoint badge app](badge/README.md): one page of the list, and an asset with its Meteora pools (DLMM, DLMM Pro, DAMM v2), as positional arrays under 3 KB with ages in seconds (`src/shared/badge.ts`). Projections of the routes above — same order, figures, freshness and LP Scores; no underlying-market fields |
| `GET /api/filters` · `GET /api/support` · `GET /api/health` | Filters; public support configuration (Stripe link, wallet, USDC mint); liveness |
| `GET /api/status` · `/api/candidates` · `/api/live/onchain?pools=` · `/api/live/diagnostics` | **Owner-only** (`Authorization: Bearer <ADMIN_TOKEN>`; 401 without it, 404 when no token is configured): provider / job health and counts, candidate audit, on-chain layer diagnostics, central-fetch diagnostics including `lpCoverage` — per timeframe and DEX, why each universe pool has no LP Score right now (not loaded / stale / dust / bucket pending / no volume / no fees / under the $100 floor / idle) against the active population and the 20-pool minimum; in-memory state, no upstream call, no D1 write |
| `POST /api/admin/live/restart` · `/api/admin/jobs/:job` | Owner-only maintenance: restart the LiveMarket object; run a job on demand |

Responses are `cache-control: no-store` (the support configuration is cacheable for 5 min). Inputs are zod-validated and size-capped; SQL is parameterised; there is no URL proxy. CSP `connect-src 'self'`. The former `/status` and `/candidates` pages answer **404** at the Worker (`run_worker_first`), not the SPA fallback.

## Support (buy me a coffee)

`/support` (linked from the navigation as **♥ Like Solume? Buy me a coffee!** — the heart in the Solume accent — and from the About page) offers a one-off, supporter-chosen amount by **card / Apple Pay / Google Pay** through a Stripe hosted Payment Link, or **SOL / USDC** to the public Solume support wallet as a Solana Pay transfer request (`solana:<address>?amount=&spl-token=<canonical USDC>&label=Solume&message=Support%20Solume`) with a QR code (inline SVG), an "Open in wallet" deep link and a copy-address fallback. No wallet connection is needed to open the page, no payment is tracked, and nothing about support influences rankings, LP Scores, which tokens are shown or any market data. No Meteora referral links are used. Until `SUPPORT_STRIPE_URL` / `SUPPORT_SOLANA_ADDRESS` are configured each option shows "not set up yet".

## Security and abuse protection

- **Owner routes** (`/api/status`, `/api/candidates`, `/api/live/*`, `/api/underlying/*`, `/api/admin/*`) need `Authorization: Bearer <ADMIN_TOKEN>` (constant-time comparison): 404 when no token is configured, 401 without the bearer. The check runs in the `/api/*` middleware on the normalised, percent-decoded path (doubled slashes, `.`/`..` segments and `%73tatus` spellings resolve to the same route; control characters answer 400) **and** inside every handler, for every HTTP method. Recommended in addition: a path-scoped Cloudflare Access application with a service token in front of the same paths.
- **Public routes are read-only**: a visitor's request reads the LiveMarket object's cache and writes nothing to D1 and makes no upstream call; the structure the live service learns is persisted by the market-tick cron (`services/live-persist.ts`). Inputs are zod-validated and size-capped; URLs over 2 KB answer 414; SQL is parameterised; no URL proxy; external links are built only from validated addresses.
- **Rate limits** (Workers rate-limit bindings, keyed by `cf-connecting-ip`, per data centre, approximate): public reads 300/min, asset detail + pools 120/min, owner routes 30/min; `/api/health` exempt; 429 with `retry-after: 10`. A viewer makes ~15–30 requests a minute (a poll per visible batch of cards every 10 s, filters every 2 min, market status every 30 s, an opened card's pools every 10 s). Badges are the one exception to the IP key: they all reach Solume through the badge server (`badge-api.solana.com`), which signs each request with the badge it comes from (Ed25519), so a request on `/api/badge/v1/*` — and on no other path — that verifies is counted under `badge:<id>` in the same buckets (a badge makes 2 requests a minute). Verified means: Solume's app id, a time within a minute of the Worker's clock, a signature over the method and the exact URL by the key the request names, and a request id not seen in that minute; anything else (unsigned, forged, old, replayed, another app's) is counted per IP like every other request and still served, the data being public (`src/worker/api/badge-auth.ts`, `tests/badge-auth.test.ts`). The signing key is the only request the Worker sends for a badge: at most once a minute per isolate, when a request names a key not held, with a 2 s limit and no redirects; if it cannot be had, badges are counted per IP. `BADGE_API=off` pauses the badge routes alone. Zone-level backstop: one WAF rate-limiting rule on `/api/*` and Bot Fight Mode (dashboard).
- **Edge cache**: identical public GETs within 5 s (live routes) are served from the data centre's cache — one Durable Object read per data centre per interval however many viewers poll — while the client keeps receiving `cache-control: no-store` and every value keeps its own fetch time (`x-solume-cache: hit | miss | bypass | off`). Cache keys are canonical (only the parameters the route reads, sorted), so junk or reordered query parameters cannot fragment the cache or force live reads; the Live pill's manual refresh sends `x-solume-refresh: 1`, which bypasses the shared copy and renews it.
- **Headers**: API responses carry `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy`, a `default-src 'none'` CSP, `Cross-Origin-Resource-Policy: same-origin`, `Strict-Transport-Security` (6 months) and `X-Robots-Tag: noindex`; static pages get the same family plus a strict CSP (`script-src 'self' https://static.cloudflareinsights.com`, `connect-src 'self' https://cloudflareinsights.com` for Cloudflare Web Analytics only) from `public/_headers`. `workers.dev` and preview URLs are disabled in `wrangler.jsonc` so the custom domain (and the WAF rule and Bot Fight Mode on its zone) cannot be bypassed.
- **Secrets** never reach the browser or a response: no `VITE_` variable, no source maps (`vite.config.ts`), `npm run check:bundle` scans the built client for secret names, `tests/security.test.ts` asserts no public or owner response contains a configured secret. Logs are structured JSON with query strings redacted; the application logs no IP addresses.
- **Emergency switches**: `PUBLIC_ACCESS=off` (503 for visitors), or re-enable Cloudflare Access on the hostname; `BADGE_API=off` (503 on `/api/badge/v1/*` only: the badge app, nothing else).

## Open items since the public launch

Solume has been public since 22 November 2026. The custom domain's zone applies a WAF rate-limiting rule and Bot Fight
Mode, the Worker applies its own per-IP rate-limit bindings, and every owner endpoint needs the `ADMIN_TOKEN` bearer
(see [Security and abuse protection](#security-and-abuse-protection)). The items below are compliance and licensing
questions that were open at launch and remain open; they are tracked here, apart from technical readiness.

- **Operator identity.** The Privacy and Terms pages describe the operator as "an independent analytics tool" and give
  the X / Telegram / Discord channels for contact; no name, address or e-mail is published
  (`src/frontend/lib/operator.ts`, `identityPublished: false`). A UK service made available to the public is expected
  to state the operator's name, geographic address and an e-mail address (Electronic Commerce (EC Directive)
  Regulations 2002 reg. 6; Companies Act 2006 trading disclosures if a company) and a privacy notice is expected to
  identify the controller and give contact details (UK GDPR art. 13). Which regime applies, and what is to be
  published, has not been settled; `npm run check:release` fails until `identityPublished` is true.
- **Financial-promotion and cryptoasset rules.** The pages state that nothing on Solume is advice and that the operator
  is not FCA-authorised; whether any content or the tips page is caught by the UK financial-promotion regime for
  cryptoassets has not been assessed by a professional.
- **Alpaca market data.** Public redistribution of Alpaca Basic-plan data is unresolved (personal, non-commercial use
  in Alpaca's terms; written confirmation requested). `UNDERLYING_MARKET_DATA=off` withdraws the layer without
  touching the secrets.
- **Jupiter.** The keyless `lite-api.jup.ag` endpoint is deprecated without a fixed date; a free key on `api.jup.ag`
  carries Jupiter's API terms, and the About page shows "Powered by Jupiter" as the Tokens API terms ask.
- **Meteora, DEX Screener, GMGN, Solscan.** Solume reads free public APIs and links to these services; none of the
  links is a referral, and their marks appear only as link icons. Their terms have not been reviewed by a professional.
- **Platform marks.** The X, Telegram and Discord icons on the Support, About and policy pages are the platforms' own
  marks (simple-icons outlines) used to identify the channels, under those platforms' brand guidelines.
- **Analytics.** The Privacy page describes Cloudflare Web Analytics as deployed; if Web Analytics is not enabled on
  the zone, the page's statement that no analytics are collected is the accurate one. Keep the page and the dashboard
  setting in step.

## Maintenance

`npm run maintenance -- show|review-candidate|reject-candidate|add-evidence|verify|reject-asset <mint> [...]` runs escaped SQL through `wrangler d1 execute` (`--remote` for production). There is no public mutation endpoint.

## Known limitations

- **Raydium / Orca short windows depend on one free WebSocket provider** (Solana Tracker public; `api.mainnet-beta` blocks Workers, PublicNode rate-limits subscriptions). If it is down the windows go — (never stale); a second free-tier endpoint can be added with `SOLANA_RPC_URL` / `SOLANA_WS_URL`.
- **Warm-up after a fresh start or a long outage:** 1h needs an hour and 6h six hours of observation. Restarts and deploys are bridged by persistence + backfill (measured: 300 gaps cleared in ~5–11 min, 0 unrecovered), but a gap with > 600 missed transactions (or > 65 min) cannot be backfilled on a free RPC, so windows spanning it stay "warming up" until it ages out.
- **Liquidity operations are never counted as volume**: only swap events count. (A truncated-log transaction — 1–3 % of busy-pool transactions — is valued from the pool's vault balances; an LP rebalance with truncated logs could in principle be mistaken for a swap there; its fee is flagged ≈.)
- **About 115–150 Raydium/Orca pools are observed** (see *Which pools*). For an asset outside the top 50 that nobody is looking at, its short-window split may read *coverage below 95 %* until it is viewed; the 24h split is unaffected. Raydium AMM v4 has no eligible pools; Raydium CPMM is supported but every eligible CPMM pool is currently immaterial.
- **24h stays native**: Raydium's API 24h reads 5–18 % below DEX Screener for CLMM pools; Orca's matches within 0.5 %.
- **ZeroFi, Manifest, Byreal, PancakeSwap and FluxBeam have no reliable free API.** Their eligible pools are listed (structure, links) with — values and disclosed as "not measured"; they are not counted in the split. ZeroFi is material for some assets (prop AMM, no LP liquidity).
- **New pools on DEXes without a free source are no longer discovered** (that came from GeckoTerminal). Pools stored earlier remain listed.
- **5m on Meteora** is the last *complete* 5-minute interval (Meteora reports whole buckets; a rolling five minutes ending now cannot be built from them), so it ended 0–5 minutes before the fetch — the UI says so wherever the figure appears. 6h is rolling to the fetch (72 complete buckets plus the in-progress one, 6 h 0–5 m long). While the history endpoint is unavailable or lagging those two timeframes show — (never an estimate for a dynamic-fee pool).
- **After switching to 5M or 6H** the LP Scores read "warming up" for one refresh pass (~20–30 s) while the history of every universe pool is fetched.
- **Candidates** now come from registries only (the GeckoTerminal new-pool feed that fed heuristic candidates is gone), and are reviewed owner-side only (no public page).
- **Headline vs pool volumes differ by definition** (Jupiter counts all venues). Under `TOKEN_MARKET_PROVIDER=coingecko` the 15M / 30M headline volume is the sum over CoinGecko-covered pools on every DEX, labelled as such — a different, narrower measure than the token-wide figure of the other timeframes.
- **CoinGecko pool figures are refreshed every 2.5–3 minutes (busy pools) to 20–24 minutes (quiet pools)**, inside the call budget: that is the age of Market Intelligence and of the 15M / 30M covered-pool volume; a window resting on older figures than the window itself is withheld, not shown as current. See [docs/COINGECKO.md](docs/COINGECKO.md) for the other limits of the integration.
- **On-chain highs / lows are sampled**, not candle-based: Jupiter has no OHLC endpoint, and the Meteora Data API's per-pool `ohlcv` candles are not used yet (their shape and price units have not been verified from the edge). An extreme between two ~55 s samples is missed; the figure is labelled sampled and its coverage shown. The stored series is coarse (15-minute buckets) beyond 6 h, so a 24H window reads partial until the object has observed it itself.
- **Market highs / lows** come from IEX bars for the latest 15 minutes (one exchange) and the consolidated tape before that where the Basic plan allows it; a thinly traded symbol can have no IEX bar in a short window (shown as —, no trades).
- **Free RPC is a single point** for transfer-fee checks (Solana Tracker); set `SOLANA_RPC_URL` to add one.
- **PumpSwap is excluded** as part of the Pump.fun family (`EXCLUDED_DEX_IDS`).
- **LP score coverage follows the data:** in the retained multi-DEX mode, Raydium / Orca have no free 5m/1h/6h source except the on-chain collector, so only its observed pools can be scored at those timeframes. The score ranks *current* TVL against volume that may have traded at a different liquidity level within the window.

## Future commercialisation

Authentication and entitlements belong in `src/worker/api/access.ts` (`accessControl` middleware). Collection, live service, storage and frontend are separate layers.
