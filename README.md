# Solume

**SOL + volume.** A live market-discovery screener for **genuine tokenized real-world assets trading on Solana**: tokenized public stocks, ETFs, pre-IPO equity, treasuries, commodities, funds and credit.

**Meteora-focused:** open the URL, pick 5M / 1H / 6H / 24H, scan one card per tokenized asset — how active it is (token volume), how attractive its **Meteora** LP pools are (fixed **1H** and **24H LP Scores**), its top Meteora USDC / SOL pools — and open Meteora or GMGN.

It is read-only: no wallet, no signing, no accounts, no notifications, no paid data APIs.

## Cost constraint (by design)

Solume operates within a recurring budget of **no more than $10/month**, targeting ~$5:

| Item | Cost |
|---|---|
| Cloudflare Workers Paid (Worker + Static Assets + D1 + Cron Triggers + one Durable Object) | ~$5/month |
| On-chain short-window layer (always-on Durable Object + WebSocket messages, measured) | ≈ $0–1/month (see [Usage within the plan](#usage-within-the-plan)) |
| Jupiter Tokens API (keyless, or free key) | free |
| Meteora DLMM and DAMM v2 Data APIs | free |
| Raydium v3 public API | free |
| Orca public API | free |
| Solana Tracker public RPC / PublicNode (Token-2022 fee checks; Raydium/Orca swap stream) | free |
| Helius Free (optional HTTP lane; ≤ 1M credits/month, guarded) | free |
| Paid market-data APIs, GeckoTerminal, DEX Screener API | **none** |

No dependency requires a paid plan. Anything a free source cannot provide is shown as —.

---

## The live rule

**Live = refreshed within the last 60 seconds.** Every *current* market value — headline price, change and volume, pool volume, pool fees, liquidity, LP score — is shown only while it is at most 60 s old. Anything older is **unavailable (—)**, never "stale" or "delayed", and never carried forward.

- The API returns a value only if it was fetched ≤ 60 s ago, with its fetch time (`headlineAt`, `liveAt`, `split.asOf`).
- The browser also hides a value the moment it passes 60 s, even before the next poll.
- The top-right indicator reads **`Live · 23s`**: the age of the oldest current value used by the visible Markets view (cards, their top pools and any open other pools). If any such value is not live it reads **`Refreshing…`**.
- **Structure** is not subject to the rule and is kept until a native DEX source reports a change: pool identity, quote mint, DEX, pool type, bin step / tick spacing, configured fee, creation time.

## What the Markets screen shows

```
[mark] SOLUME   Tokenized markets on Solana          [Markets] [About]        ● Live · 23s
[5M|1H|6H|24H] [search] [type] [issuer] [transfer fee] [verified] ☐ New only ☐ Include assets without pools   210 ASSETS  $20.4M 1H VOLUME
[Sort: 1H volume ▾] [↓]
┌──────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│ (logo) TTWO              PRICE     1H CHANGE  1H VOLUME  TRANSFER FEE   ╱╲╱‾   ┌ 1H LP ─┐ ┌ 24H LP ─┐      │
│        Take-Two Inter…   $208.06   +0.72%     $2.09m     0%                    │ 97     │ │ 88      │      │
│                                                                                │ USDC   │ │ SOL     │      │
│ POOL               VOLUME  FEES  LIQUIDITY  1H LP  24H LP  LP YIELD  VOL/TVL  POOL INFO       UPDATED LINKS│
│ TTWO / USDC  TOP USDC  BEST 1H   $412k  $412  $90.0k   97   61   0.46%   4.6x   DLMM · Bin 10…  4s  Meteora ↗ …│
│ TTWO / SOL   TOP SOL   BEST 24H  $38.1k  $76  $12.0k   55   88   0.63%   3.2x   DAMM v2 …       6s  Meteora ↗ …│
│ ▸ View other pools (7)    Best 24H score: …, in other pools  (only when the best pool is not shown)      │
│ ISSUER Backpack · TYPE Stock · MINT TTWo…KbQ ⧉ · VERIFIED Issuer · TRANSFER FEE 0% · LINKS …   Verification details › │
└──────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- **One card per asset**, in a single-column list: header (logo, ticker, name), market row (price, change, token volume, transfer fee, trend), the **1H LP** and **24H LP** scores, the top Meteora pools, **View other pools (N)**, token details and a collapsed **Verification details ›**.
- **Timeframe** (5M / 1H / 6H / 24H buttons, default 1H) drives the token's price change, token volume and trend, the visible pools' volume, fees, LP Yield and Vol/TVL, and which pools are the top USDC / SOL pools (by that timeframe's volume). It does **not** change the LP Scores.
- **1H LP / 24H LP** are fixed windows, the same whichever timeframe is selected: each is the asset's best LP Opportunity Score among its scoreable eligible **Meteora** pools over the last hour / 24 hours (the pool's pair is shown under the score; ≈ when that pool's fee is a fixed-fee estimate; — when no Meteora pool can be scored). See [LP Opportunity Score](#lp-opportunity-score).
- **Sort:** token volume for the selected timeframe (default), 1H LP score, 24H LP score, change, price, liquidity, symbol, newest; ↓ / ↑ toggles the direction. Every filter (search, type, issuer, transfer fee, verified, new only, include assets without pools) applies to the cards.
- **Volume** is Jupiter's token-level volume across every Solana venue Jupiter indexes — how active the asset itself is. It is not Meteora pool volume (the pool rows show each pool's own volume).
- **Top pools:** the highest-volume eligible **USDC** pool and the highest-volume eligible **SOL** pool for the timeframe (TOP USDC / TOP SOL; only one if only one quote exists), with Volume, Fees, Liquidity, 1H LP, 24H LP, LP Yield, Vol/TVL, Pool info, Updated and links. **BEST 1H / BEST 24H** marks the pool an LP score comes from; when that pool is not one of the top pools, the card says so ("Best 24H score: TTWO / SOL, in other pools"). **View other pools (N)** opens the rest (sortable by volume, 1H LP or 24H LP; one asset at a time, kept in the URL as `open=`). Opening them also lists the asset's Meteora pools live, so a pool newer than the last discovery run appears at once; the open toggle shows the loaded count.
- **Logos:** the issuer's logo, else Jupiter's token icon; if neither exists or the image fails to load (or is a 1-px placeholder), an initials badge on one of six muted tones (stable per symbol).
- **Rendering:** cards are memoised and re-render only when their own data changes or one of their values reaches the 60 s limit; the "Updated" ages tick on one shared 1 s clock; off-screen cards skip layout (`content-visibility: auto`); the top pools come with the list (no request per card) and other pools / verification are fetched only when opened.
- **Links:** Meteora (exact pool) · **GMGN** (token chart, `https://gmgn.ai/sol/token/<mint>`) · DEX Screener (exact pool) · Solscan (pool account).
- **NEW POOL** = the first eligible SOL/USDC pool ever observed for the asset on Meteora (DLMM and DAMM v2 count as Meteora), for 24 h.
- **Transfer fee:** Token-2022 transfer fee read from the mint account: `0%`, `⚠ 1.00%`, or `0% · mutable`; shown in the card's market row, its token details and beside every LP score of the asset.
- **No cross-DEX analytics** are shown (no DEX share, top DEX, DEX filter or other DEXes' pools). The multi-DEX machinery is kept, switched off by configuration (`LIVE_DEX_SCOPE=meteora`, `ONCHAIN_WINDOWS=off`, `HELIUS_LANE=off`), so it can be restored.
- **Status names:** *Verified* = exact mint confirmed by the issuer or another first-party source. *Verified (independent)* = confirmed by sufficient trusted independent evidence (backend status `corroborated`).

## Architecture

```
                         Free native sources
   Jupiter Tokens API ─ Meteora DLMM / DAMM v2 Data APIs ─ Raydium v3 ─ Orca ─ free Solana RPC
          │                           │                                         │
          ▼                           ▼                                         ▼
 ┌──────────────────────────────────────────────┐        ┌───────────────────────────────────┐
 │ LiveMarket Durable Object (in memory)        │        │ Cron jobs (background, D1)        │
 │ current values ≤ 60 s for what is on screen: │        │ catalogue sync · verification     │
 │  open other pools → refreshed now, ~15 s     │        │ pool discovery · structure/fees   │
 │  visible page   → headline ~20 s, pools ~25 s│        │ Jupiter ranking + sparklines      │
 │ LP universe: all eligible pools, ~40 s       │
 │ stops when nobody is viewing (~45 s / 10 min)│        │ Token-2022 transfer fees          │
 └──────────────────────────────────────────────┘        └───────────────────────────────────┘
                     │  live values                                 │  structure + ranking
                     └────────────────► API Worker (/api/*) ◄───────┘
                                              │
                                  React SPA (Static Assets), polls every 10 s
```

- **Why a Durable Object:** cron runs at most once a minute, so cron-captured data is routinely older than 60 s by the time it is read. The live service refreshes on demand and every few seconds while someone is viewing, keeps values in memory (no D1 writes per refresh), and goes idle when nobody is.
- **Prioritisation:** 1) assets whose other pools are open (immediate refresh, Meteora first), 2) the visible first Markets page (50 rows), 3) the highest-volume assets (background Jupiter refresh for ranking), 4) everything else progressively less often. Quiet assets are not kept live because they are not shown as current.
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
| **CANDIDATE** | Candidate | Heuristic or insufficient independent evidence. Shown only in the Candidates audit view |
| **REJECTED** | Rejected | Manually rejected |

Heuristic evidence can never produce VERIFIED or CORROBORATED ([`verification.ts`](src/worker/services/verification.ts)). Stablecoins and protocol governance tokens are excluded from the universe.

## Data sources (all free)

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
| **Headline** price, change, volume | Jupiter Tokens API v2 `/tokens/v2/search?query=<≤100 mints>` | 5m · 1h · 6h · 24h | — |
| **Meteora DLMM** pools | `dlmm.datapi.meteora.ag/pools?query=<mint>` (all pools of an asset in one call), `/pools/{id}/ohlcv?timeframe=5m` | 1h · 24h native; 5m (last complete 5-min candle) and 6h from candles | reported 1h · 24h (dynamic fee included); 5m/6h — (dynamic, never estimated) |
| **Meteora DAMM v2** pools | `damm-v2.datapi.meteora.ag` (same shape) | as DLMM | reported 1h · 24h; ≈ 5m/6h for fixed-fee pools |
| **Raydium** CLMM / CPMM / AMM v4 | `api-v3.raydium.io/pools/info/ids` (batches of 50), `/pools/info/mint` (discovery) | 24h native; **5m · 1h · 6h on-chain** (below) | reported 24h (`day.volumeFee`); 5m/1h/6h exact from swap events |
| **Orca** Whirlpools / Splash | `api.orca.so/v2/solana/pools?addresses=` (batches of 40), `?tokensBothOf=` (discovery) | 24h native (null = no trades → 0); **5m · 1h · 6h on-chain** (below) | reported 24h (adaptive surcharge included); 5m/1h/6h exact from swap events |
| **Raydium / Orca swap stream** | `logsSubscribe` per pool on `wss://rpc.solanatracker.io/public` (free, keyless); `getSignaturesForAddress` / `getTransaction` / `getBlockTime` for gaps and timing | 5m · 1h · 6h | LP + protocol (+ fund) fees per swap |
| ZeroFi, Manifest, Byreal, PancakeSwap, FluxBeam | no reliable free API | — | — (listed as "not measured") |
| Token-2022 transfer fees | `getMultipleAccounts` + `getEpochInfo` via Solana Tracker public RPC (PublicNode fallback) | — | — |

Measured from Cloudflare's edge (Oct 2026): Jupiter, Meteora DLMM/DAMM v2, Raydium and Orca all work; GeckoTerminal, CoinGecko keyless and DEX Screener are throttled on Cloudflare's shared egress IPs and are not used. `api.mainnet-beta.solana.com` blocks Workers; Solana Tracker's public RPC works.

## On-chain short windows (Raydium, Orca) — disabled

> **Switched off** (`ONCHAIN_WINDOWS=off`, `HELIUS_LANE=off`) since Solume became Meteora-focused: nothing customer-facing uses Raydium / Orca data any more. The code, tests and the Helius key are kept; set both to `on` (and `LIVE_DEX_SCOPE=all`) to restore it. The description below is of the retained mechanism.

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
- **Optional Helius Free lane (HTTP only, one key, one budget):** with `HELIUS_LANE=on` and the secret `HELIUS_API_KEY_1`, high-value RPC work goes to Helius first, in this order — missing-swap repairs and truncated-log lookups (one call each; the pool is withheld until they are done), expanded-asset audits, then pool by pool in selection priority (looked-at assets, then by volume) the pool's gap backfill and its unblocking audit (not yet audited since a restart, overdue, or whose last audit could not list the whole interval). After a restart there are 100–300 gaps of many calls each; they no longer hold repairs back, and a quiet pool's gap no longer delays a busy pool's audit. Up to 6 concurrent requests. Helius Free allows 10 requests/s and 1M credits/month per project, so the lane stays inside that: ≤ 8 requests/s and daily / monthly credit guards (defaults 30,000 / 900,000; `HELIUS_DAILY_CREDITS`, `HELIUS_MONTHLY_CREDITS`; at ≥ 80 % only expanded-asset, gap and repair work, at 100 % none). A 429 / timeout / 5xx backs the key off (exponential + jitter), leaves that work to the free provider meanwhile and drops the rate to 2 requests/s for 30 s. Credit usage is persisted, so a restart cannot reset the guard. The WebSocket stream and routine audits stay on the free provider (Helius charges 2 credits per 0.1 MB of WebSocket data: the measured ~54 KB/s stream alone would be ≈ 2.8M credits/month), which also remains the fallback whenever the lane is unavailable or guarded. `HELIUS_LANE=probe` only validates the key (one `getHealth` every 5 min). The key never appears in logs, errors, diagnostics or the frontend; diagnostics show counters only.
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
| Meteora DLMM | 1h, 24h | never (dynamic fee) | 5m, 6h |
| Meteora DAMM v2 | 1h, 24h | 5m, 6h when the fee is fixed (volume × fixed rate) | dynamic / scheduled pools at 5m, 6h |
| Raydium | 24h; 5m, 1h, 6h exact from swap events (LP + protocol + fund) | only a swap whose logs were truncated (flagged ≈) | windows still warming |
| Orca | 24h; 5m, 1h, 6h exact from swap events (lp_fee + protocol_fee) | only a swap whose logs were truncated (flagged ≈) | windows still warming |
| Unmeasured DEXes | — | — | all |

Dynamic or adaptive fees are never estimated from a nominal rate. A window with no volume has 0 fees. **What the FEES column contains differs by DEX** (verified against each API and program, see BUILD_REPORT Part P): Meteora DLMM and DAMM v2 report the fees earned by LPs (`fees`; protocol fees are reported separately and not included); Raydium and Orca figures — the API's 24 h and the on-chain 5m/1h/6h — are the total fee paid by traders (LP + protocol (+ fund)). The LP Opportunity Score always uses the LP part.

## LP Opportunity Score

*Given the trading activity, the fees it generated and the liquidity competing for them, how attractive is this pool to an LP right now?* — a **relative** ranking over two fixed windows, **1H** and **24H** (the windows Meteora reports LP fees for), whatever timeframe is selected. Not a profitability estimate or a probability.

- **Inputs (per window, 1H or 24H):** `lpFeeYield = LP fees / liquidity`, `turnover = volume / liquidity` and the absolute volume. Liquidity is the pool's total current liquidity (TVL) on every DEX (Meteora active-bin liquidity is not used: it would make DLMM incomparable with the others).
- **Score** = `0.65 × fee-yield percentile + 0.25 × turnover percentile + 0.10 × volume percentile`, rounded to 0–100. Percentiles are mid-rank over **every scoreable eligible Meteora pool that traded in the window** (Meteora-only universe; not the page, filter or asset); a scoreable pool with no volume in the window scores 0 and is not counted in the ranking. The same formula for every DEX — no Meteora bonus.
- **LP fees, best source first:** 1) Raydium / Orca 5m/1h/6h measured on-chain (complete, verified windows only) × the pool's LP share; 2) the DEX's own figure (Meteora `fees`, already LP-only; Raydium `day.volumeFee` × LP share; Orca `stats.fees` × LP share); 3) a fixed-fee estimate (volume × fixed rate × LP share, shown `≈ 84`); otherwise no score (`—`). Dynamic / adaptive fees are never estimated, and a tracked on-chain window that is warming up or unverified gives no score rather than an estimate. LP share: Raydium `1 − (protocolFeeRate + fundFeeRate) / 10⁶` (typically 0.84); Orca `1 − protocolFeeRate / 10⁴` (typically 0.87; equal to the swap events' `lp_fee`); Meteora's `fees` are already LP-only; LaunchLab-migrated Raydium CPMM pools (creator fees) get none.
- **A score needs** live (≤ 60 s) window volume, LP fees and liquidity, with **liquidity ≥ $100** (Solume's dust / abandoned-pool threshold: below it the liquidity has usually been withdrawn after trading and ratios against it are meaningless). No partial scores, no stale values.
- **Universe:** while anyone uses Solume (and 10 minutes after), the live service also refreshes every displayable eligible Meteora pool in the background (~280 pools of ~115 assets, every ~40 s, 3 assets at a time), so scores rank against all of them. Scores are shown only once ≥ 90 % of those pools are live for both windows (~20–25 s after a cold start); until then every score is `—` ("warming up").
- **Warnings beside the score, outside it:** *Thin liquidity* under $2,000 (the bottom 36 % of scoreable pools, carrying 0.63 % of 24h volume) — little capital can be deployed; **⚠ 1.00% transfer fee** for Token-2022 assets charging one (never hidden by a high score; not in the maths, since its cost depends on deposits, withdrawals and holding period).
- **Shown as:** 1H LP and 24H LP with a tooltip (the window's LP fee yield %, Volume / TVL, volume, LP fees, liquidity, fee source: native DEX / estimated, percentiles) in every Meteora pool row (a THIN flag and a ⚠ transfer-fee mark where they apply), and as the asset's **1H LP** / **24H LP** on its card (its best Meteora pool per window; the pair underneath). The pool rows' LP Yield and Vol/TVL are for the *selected* timeframe (computed in the browser from the row's fees, volume and liquidity; ≈ for estimated fees). Markets can be sorted by either score (`sort=lp_1h` / `lp_24h`; `best_lp` remains an alias of `lp_1h`); other pools by volume, 1H LP or 24H LP; the Top USDC / SOL rows stay selected by volume. No annualised APR is shown.
- **Why not 5M / 6H:** Meteora reports fees for 30m / 1h / 2h / 4h / 12h / 24h windows and DLMM fees are dynamic (never estimated), so a 5M or 6H score could only rank fixed-fee DAMM v2 pools (almost every asset showed —). Fixed 1H and 24H windows score every Meteora pool from Meteora's own figures.

## Discovery

- **New assets:** issuer catalogues re-synced every 15–60 minutes; a new exact mint becomes VERIFIED automatically (NEW ASSET).
- **Pools:** every 15 minutes the assets Jupiter shows trading are scanned on Meteora DLMM, DAMM v2, Raydium and Orca (active assets every 30 min, quieter every 6 h). When an asset's **other pools** are opened its Meteora pools are listed live, so a new Meteora pool appears immediately and is stored (the card's counts catch up on the next list refresh).
- Pools found on an asset's first scan, or on a DEX source's first scan of an asset, are history (no NEW POOL).

## Development

```bash
npm run setup        # npm install + local D1 migrations
npm run dev:all      # Vite dev server (React + Worker + Durable Object in workerd) + Cron emulator → http://localhost:5173
npm run typecheck && npm run lint && npm test && npm run build
npm run validate:live -- --url=https://solume.<subdomain>.workers.dev
```

## Deployment

```bash
npm install
npx wrangler login
npx wrangler d1 create solume                 # paste database_id into wrangler.jsonc
npx wrangler secret put ADMIN_TOKEN           # optional: run jobs on demand
npx wrangler secret put JUPITER_API_KEY       # optional, free key (portal.jup.ag): 1 req/s per org instead of ~0.5 req/s per shared IP
npm run deploy                                # = remote D1 migrations → build → wrangler deploy (incl. the LiveMarket Durable Object)
curl https://solume.<subdomain>.workers.dev/api/status
```

`npm run deploy` always applies D1 migrations before uploading code. A deploy restarts the live service; the first view afterwards shows "Refreshing…" for a few seconds.

## Cron jobs (background only)

| Schedule (UTC) | Job | Work |
|---|---|---|
| `* * * * *` | market-tick | Jupiter refresh into D1 (ranking, sparklines) → background pool state (hot pools every 5 min) → summaries → DLMM enrichment of new pools |
| `*/15 * * * *` | source-sync | Issuer/registry sync → verification → enrichment refresh → Token-2022 transfer-fee inspection |
| `5,20,35,50 * * * *` | reconcile | Pool discovery on Meteora DLMM / DAMM v2, Raydium, Orca |
| `40 * * * *` | housekeeping | Retention |

Nothing a cron writes is shown as a current market value.

## Configuration & secrets

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `DB` | D1 binding | **required** | Database |
| `LIVE` | Durable Object binding | **required** | Live market service (`LiveMarket`) |
| `ADMIN_TOKEN` | secret | optional | Enables `POST /api/admin/jobs/:job` |
| `JUPITER_API_KEY` | secret | optional (free) | `api.jup.ag` at 1 req/s per organisation; keyless `lite-api` otherwise |
| `SOLANA_RPC_URL` | var / secret | optional | Your own free-tier RPC endpoint (fee inspection; tried first by the on-chain layer) |
| `SOLANA_WS_URL` | var / secret | optional | WebSocket endpoint paired with `SOLANA_RPC_URL` (default: derived from it) |
| `ONCHAIN_WINDOWS` | var | optional | `off` \| `shadow` \| `on` — the Raydium/Orca 5m/1h/6h layer |
| `HELIUS_API_KEY_1` | secret | optional | Helius Free key for the HTTP lane |
| `HELIUS_LANE` | var | optional | `off` \| `probe` (validate the key only, default) \| `on` |
| `HELIUS_DAILY_CREDITS` / `HELIUS_MONTHLY_CREDITS` | var | optional | Credit guards for the lane (defaults 30000 / 900000) |
| `LIVE_DEX_SCOPE` | var | optional | `meteora` (production: only Meteora pools refreshed live and returned) \| `all` (default: every live source) |
| `TOKENS_XYZ_API_KEY` | secret | optional | Enables the tokens.xyz registry source |
| `NEW_BADGE_HOURS` | var | optional | NEW ASSET window (NEW POOL is fixed at 24 h) |

## Usage within the plan

- **Live refreshes write nothing to D1**: current values live in the Durable Object's memory; only the alarm is stored. Live market refreshes run only while someone is viewing (interest lapses ~45 s after the last request).
- **On-chain layer (measured in production, Oct 2026):** the object stays active (alarm every ~10 s, two outbound WebSockets, ~115–150 pools): ≈ 330k GB-s/month of duration (included: 400k), ≈ 0.35M invocations, ≈ 0.35M storage rows written (included: 50M); WebSocket messages received fall with the smaller set (they were 24–52/s for 300 pools, mostly from the busiest pools, which are still tracked) → at most ≈ $0.95/month if billed at 20:1; total ≈ $5.3–6/month. No D1 writes; free RPC capped at ~1 call/s (audits, repairs, backfill).
- **D1 writes** come from background jobs: Jupiter rows only for assets that traded in the last hour; background pool state every 5–60 min by tier (no longer every minute); structure only when it changes. Per-minute tables have no secondary indexes.
- **Upstream calls while one person views Markets**: Jupiter ~4–6 calls/min (batched 100), Meteora ~2 calls per visible Meteora asset every ~25 s, Raydium/Orca a few batched calls every ~25 s — all within free limits. The LP score universe adds, while Solume is in use (+10 min): ~150 Meteora list calls every ~40 s (1H and 24H fees come with them; no candles) (≈ 4 requests/s to free, keyless APIs); no D1 writes; it stops when nobody uses Solume.

## API

| Route | Purpose |
|---|---|
| `GET /api/assets?timeframe=&sort=(volume\|price\|change\|liquidity\|pools\|symbol\|name\|first_seen\|lp_1h\|lp_24h\|best_lp)&direction=&type=&issuer=&dex=&status=&fee=&new=1&search=&markets=active\|all&limit≤100&offset` | Markets: one item per card — live headline, `bestLp1h` / `bestLp24h`, `meteora` (top USDC / SOL pool views + `otherCount`), token links |
| `GET /api/assets/:mint` | Asset, transfer fee, identity evidence |
| `GET /api/assets/:mint/pools?timeframe=` | Expanded asset: refreshes its pools now (Meteora first); pools, Meteora selection, split |
| `GET /api/filters` · `/api/status` · `/api/candidates` | Filters (eligible DEXes), health + live headline coverage, candidate audit |
| `POST /api/admin/live/restart` | Restart the LiveMarket object (restart-recovery validation; `Authorization: Bearer <ADMIN_TOKEN>`; 404 when no token is configured) |
| `GET /api/live/onchain?pools=<≤25 addresses>` | On-chain layer diagnostics: stream/connection and RPC health, per-pool windows and coverage (read-only) |

Responses are `cache-control: no-store`. Inputs are zod-validated and size-capped; SQL is parameterised; there is no URL proxy. CSP `connect-src 'self'`.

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
- **5m on Meteora** is the last *complete* 5-minute candle.
- **Candidates** now come from registries only (the GeckoTerminal new-pool feed that fed heuristic candidates is gone).
- **Headline vs pool volumes differ by definition** (Jupiter counts all venues).
- **Free RPC is a single point** for transfer-fee checks (Solana Tracker); set `SOLANA_RPC_URL` to add one.
- **PumpSwap is excluded** as part of the Pump.fun family (`EXCLUDED_DEX_IDS`).
- **LP score coverage follows the data:** Raydium / Orca have no free 5m/1h/6h source except the on-chain collector, so only its ~140–200 observed pools can be scored at those timeframes (after a restart, 1h within a few minutes, 6h only once six hours are observed); LP scores are fixed to 1H and 24H because those are the windows Meteora reports fees for. The score ranks *current* TVL against volume that may have traded at a different liquidity level within the window.

## Future commercialisation

Authentication and entitlements belong in `src/worker/api/access.ts` (`accessControl` middleware). Collection, live service, storage and frontend are separate layers.
