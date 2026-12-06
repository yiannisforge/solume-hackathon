# Hackathon submission material

CoinGecko × Superteam "Long Tail" Solana hackathon — Trading & Financial Markets track. Text and outline to copy into
the submission form; the technical detail is in [COINGECKO.md](COINGECKO.md) and the [README](../README.md).

## Links

| | |
|---|---|
| Live | <https://solume.fun> |
| Repository | *(public repository URL)* |
| Demo video (≤ 3 min) | *(video URL)* |

## One line

Solume shows where tokenized stocks and other real-world assets actually trade on Solana — and whether Meteora DLMM is
winning or losing that flow right now — using CoinGecko's on-chain pool data.

## Short description (about 100 words)

Solume is a live screener for genuine tokenized real-world assets on Solana: tokenized stocks, ETFs, pre-IPO equity,
treasuries and commodities, each verified by its exact mint. For the hackathon it gained **Market Intelligence**, built on
the CoinGecko API: for every asset, volume and liquidity by DEX across all CoinGecko-covered pools, buys against sells,
the Meteora DLMM / DLMM Pro / DAMM v2 breakdown, and how the DLMM share of volume moved in the last hour against the
preceding 23 — in percentage points and in dollars, so a rising share is never mistaken for rising volume. CoinGecko
also became the screener's primary token price source, with every figure naming its source and Jupiter as a labelled
fallback.

## What is new (built from 1 December 2026)

1. **Market Intelligence panel** in every asset card (5M · 15M · 30M · 1H · 6H · 24H): volume by DEX and each DEX's share of
   covered volume, liquidity distribution, buy and sell transactions and dollar volume (oriented to the asset whether it
   is a pool's base or quote token), the Meteora DLMM / DLMM Pro / DAMM v2 breakdown and the combined DLMM share.
2. **DLMM share movement**: last hour against the preceding 23 hours over the same pools — share in percentage points
   beside DLMM dollar volume against its 23-hour hourly average, with explicit wording for each combination ("share up,
   volume down" is a different story from "share up, volume up"), and "too thin to say" when it is.
3. **CoinGecko as the primary token-market provider**: headline price and 24H change per asset from CoinGecko, and
   15M / 30M volume (from CoinGecko-covered pools, labelled) that Solume could not show before. Each metric names its
   one source and its timestamps. Token-wide volume stays Jupiter's, where it is fresher (55 s) and wider; an asset
   whose CoinGecko price cannot stand is priced by Jupiter with the reason shown; one variable switches everything back.
4. **On-chain correction of CoinGecko prices**: tokenized stocks use the Token-2022 scaled-UI-amount extension for
   splits and dividends; Solume reads each mint's multiplier from Solana and divides CoinGecko's raw-unit price by it
   (63 of 197 priced mints needed it on 5 December).
5. **A central, budgeted collector**: paged pool discovery, batched refreshes, a daily call cap with priority lanes,
   pacing, 429 handling and usage monitoring inside the existing Cloudflare Durable Object. Visitors never trigger a
   CoinGecko request.

## How CoinGecko API data is at work

- On-chain DEX endpoints for Solana: token pools (discovery), multi-pool data with the buy / sell volume breakdown
  (six windows), on-chain token prices with 24h volume and reserves, the aggregated token price as a cross-check, and
  the key-usage endpoint for monitoring.
- About 15,000 calls a day (measured) for roughly 190 assets and 1,800 tracked pools, under a self-imposed daily cap
  with priority lanes, lowered by itself to what the plan's remaining credits allow (the Analyst plan allows 500,000 a
  month). Calls are filled: 50 pools or 100 tokens each.
- Coverage is stated, not assumed: every figure is labelled as covering CoinGecko-covered pools, with the number of
  pools and the share of CoinGecko's own token-level volume they hold, and its age.
- CoinGecko's attribution is shown wherever its data appears: its linked "CoinGecko API" logo leads the "Powered by"
  strip beside the Markets heading (providers are listed only while their integration is switched on), and "Data by
  CoinGecko API" is linked in the Market Intelligence panel and on the About page.

## How Solana is used

- The whole universe is Solana mints (SPL Token and Token-2022), verified by exact mint address against issuers'
  first-party catalogues.
- Mint accounts are read from Solana RPC for Token-2022 transfer fees and scaled-UI-amount multipliers.
- Meteora DLMM, DLMM Pro and DAMM v2 pools are listed and scored for liquidity providers; Market Intelligence adds every
  other covered Solana DEX.
- SOL is a display currency and a quote token; links open Meteora, GMGN, DEX Screener and Solscan.

## Are the numbers right, is the risk handled

- Calculations are pure functions with tests on real captured pool data (three fixtures) and on edge cases: zero,
  missing, stale and inconsistent windows, shared pools counted once, base / quote orientation.
- Measured against Jupiter on live data: median price difference 0.2 %, largest 0.83 %. A token whose CoinGecko price comes from a
  trade over an hour old, differs by more than 1 % from CoinGecko's aggregated price or from Jupiter's (each when
  updated within 15 minutes), whose pools hold under $5,000, whose multiplier is unknown, or whose multiplier is not 1
  while no current second price confirms the converted price, is not priced from CoinGecko.
- Covered-pool volume was measured too (a median 0.94 × Jupiter's token-wide 24h figure, refreshed every 2.5–24
  minutes), which is why it is shown only where it is labelled as such and the existing token-wide windows were kept.
- A covered-pool window resting on pool figures older than the window is withheld rather than shown as current.
- If CoinGecko is unreachable or the budget is spent, prices fall back to Jupiter (labelled) and the panel keeps its
  last figures with their age; pool listings, fees and the LP Score never depended on it.
- Known and stated: an on-chain price is a last-trade price, so the token / underlying premium differs slightly from
  the one computed on Jupiter's price (median 0.3 percentage points; see COINGECKO.md, *Known limitations*).
- Not financial advice; Market Intelligence does not enter the LP Score.

## Demo video outline (≤ 3 minutes)

| Time | On screen | Say |
|---|---|---|
| 0:00–0:20 | Markets page, cards updating | What Solume is: verified tokenized stocks and other real-world assets on Solana, live, with Meteora LP scores |
| 0:20–0:40 | A card's headline; hover the price, then switch to 15M and hover the volume | New: the price now comes from CoinGecko's on-chain data; at 15M and 30M the card shows covered-pool volume — the tooltip says how many CoinGecko-covered pools, and how much of the token's volume they hold. Each figure names its source and time |
| 0:40–1:25 | Open **Market Intelligence** on a busy asset (e.g. NVDAx); switch 1H → 24H | Volume and liquidity by DEX, shares, buys against sells, the Meteora DLMM / DLMM Pro / DAMM v2 breakdown |
| 1:25–2:00 | The share-movement block on two assets with different outcomes | DLMM share last hour against the preceding 23 hours in percentage points, beside dollar volume against its hourly average — and why a rising share with falling dollars is worded differently |
| 2:00–2:25 | An asset marked "via Jupiter", its reason; a stock whose multiplier is not 1, priced correctly | One source per figure; price fallback with the reason; the on-chain multiplier that makes CoinGecko's raw price right |
| 2:25–2:45 | Owner diagnostics (calls by lane, daily cap) or the README table | Central collection, batching, call budget; no visitor request reaches CoinGecko |
| 2:45–3:00 | About page attribution; repository README | Data by CoinGecko API; setup, tests, how to switch back |

## Screenshots

In [`docs/screenshots/`](screenshots/), taken from the local build against live data on 5 December 2026:

| File | Shows |
|---|---|
| [`markets-15m-desktop.png`](screenshots/markets-15m-desktop.png) | The Markets page at 15M: CoinGecko prices, covered-pool volume |
| [`market-activity-desktop.png`](screenshots/market-activity-desktop.png) | The Market Intelligence panel: DLMM share movement, volume by DEX, Meteora breakdown, buying against selling, coverage and age |
| [`dlmm-share-movement.png`](screenshots/dlmm-share-movement.png) | The DLMM share movement block alone |
| [`card-via-jupiter.png`](screenshots/card-via-jupiter.png) | An asset priced by Jupiter instead, marked "via Jupiter" |
| [`markets-15m-phone.png`](screenshots/markets-15m-phone.png) | The Markets page on a phone |
| [`market-activity-phone.png`](screenshots/market-activity-phone.png) | The panel on a phone |

The local build has no stock-market data key, so the underlying reference, the token / underlying premium and the
session tiles read "unavailable" in these images; in production they are filled. It was a Saturday: the US market was
closed.
