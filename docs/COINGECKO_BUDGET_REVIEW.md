# CoinGecko API consumption: review of 10 December 2026

Status: **for review. Nothing here is deployed.** The code is on the hackathon branch only; the preview and
production deployments are untouched.

**Verdict.** The 500,000-credit allowance is enough. The original implementation projects to about 506,000 calls in a
31-day month (over the allowance) and loses its Market Intelligence state on every restart; the reviewed code projects
to about 437,000 with **no refresh interval changed**, and to about 466,000 if every weekday were a heavy one. The
saving comes from calls that bought nothing, not from reading anything less often.

## What is measured and what is estimated

| Figure | Kind |
|---|---|
| Universe: 3,265 tokens; 125 listed assets; 1,627 tracked pools (2,478 discovered); 508 / 410 / 228 pools traded in the last 1h / 30m / 5m; which tokens CoinGecko can price (≈ 90), has only an old trade for (≈ 660) or does not know (≈ 2,500) | **Measured** from the hackathon deployment's public API, Thursday 10 Dec 2026, 07:40 UTC (US overnight) |
| Calls by lane on an idle Saturday: ≈ 15,000 a day | **Measured** by the authors on 5 Dec ([COINGECKO.md](COINGECKO.md)) |
| The 9 Dec outage; restarts at ≈ 23:21 UTC on 9 Dec and between 07:10 and 07:30 UTC on 10 Dec (117 of 118 assets rediscovered in those 20 minutes) | **Measured** from the public API |
| Calls a day per approach, freshness, availability (tables below) | **Simulated**: the real schedule, provider, collector and budget code, run for 24 virtual hours against a scripted CoinGecko and Jupiter shaped from the measured universe ([`bench/coingecko-day.bench.ts`](../bench/coingecko-day.bench.ts), `npm run bench:coingecko`). The original code in this simulator, at the overnight level all day, spends 14,905: within 1 % of the Saturday measurement |
| How much busier pools are in US hours (weekday: ×1.15 pre-market, ×1.5 regular hours, ×1.25 after-hours; heavy day: ×1.5 / ×2.2 / ×1.8) | **Estimate.** To be replaced by samples taken during today's US session |
| Three restarts a day | **Assumption** from two seen in nine hours |
| Actual calls used, effective cap, credits left, refusals by lane, why the object restarts | **Unknown**: needs the owner diagnostics or Cloudflare logs |

## 1. Audit: where the calls went (original code, simulated weekday, 3 restarts, 3 open panels)

| Lane | Endpoint | Purpose | Calls / day | Finding |
|---|---|---|---|---|
| price | `simple/networks/solana/token_price` (100 a call) | On-chain price, token 24h volume | 3,631 | Two calls every 55 s. The ≈ 90 tokens CoinGecko can price were split over two batches, and every batch also re-asked tokens whose last trade is over an hour old: about 660 tokens asked all day for an answer that cannot be used |
| crosscheck | `simple/token_price/solana` (100 a call) | Aggregated price, second reference | 1,790 (+259 refused) | Fetched for every token with a price, every 5 minutes. It is only ever consulted for a token whose on-chain price passed the age check: ≈ 85 % of these reads were never looked at |
| pools_hot | `pools/multi` (50 a call) | Busy pools, 2.5 min | 6,564 | Efficient: calls 94–96 % full. No duplicate reads found |
| pools_warm | `pools/multi` | Quiet pools, 20 min | 1,438 | Efficient |
| watch | `pools/multi` | Opened panels, 30 s | 1,133 | Efficient (shared calls across panels). Stopped for 105 minutes late in the day: budget gone |
| discovery | `tokens/{mint}/pools` (20 a page) | Find an asset's pools | 2,257 | Every restart rediscovered everything (≈ 360 calls at once, panels empty meanwhile: 96.7 % availability). Two assets whose pools cannot reach 90 % coverage were rediscovered every 15 minutes, all day |
| usage | `/key` | Plan counters | 4 | Fine |
| **Total** | | | **16,819** | |

Other findings:

- **Batch endpoints are filled**: price and cross-check calls carry 97–100 tokens, pool calls 45–48 of 50. The waste
  was in *what* filled them, not in empty slots.
- **No two components fetch the same data independently.** Prices, cross-checks and pools each have one reader; the
  panel, the asset list and the 15M / 30M figures all read the collector's one copy.
- **Late-day starvation**: without pacing the day's cap is spent in arrival order, so discovery and quiet pools were
  shut for the last 3–5 hours of the UTC day (US after-hours) whenever a day ran hot. That, plus memory-only state, is
  the 9 December outage.

## 2. What was changed (optimise before restricting)

No interval, cadence, coverage rule or calculation was changed. LP Score and premium / discount are not touched.

| Change | Effect (simulated weekday) | Cost to data |
|---|---|---|
| Collector state stored in the Durable Object and restored at start | A restart no longer empties any panel (availability 96.7 % → 99.8 %) and costs ≈ 85 calls instead of a full rediscovery | None |
| A token whose last CoinGecko trade is over an hour old is not re-asked every batch: asked at once when Jupiter shows it trading (one early read; back-off if CoinGecko still shows the old trade), otherwise every 15 minutes, sharing calls | price 3,631 → 2,640 | None to served data: such a token is priced by Jupiter, labelled, before and after. See decision 1 |
| Tokens CoinGecko can price travel in one scheduler batch | One price call per cycle carries all of them | None: same tokens, same 55 s |
| Cross-check only for tokens whose on-chain price can stand | crosscheck 1,790 → 278 | None: the other reads were never consulted. A token that starts trading has its reference fetched before first use |
| Thin-coverage rediscovery backs off (15 min doubling to 6 h) instead of repeating forever | discovery 2,257 → 1,702 with the stored state | None: coverage is what CoinGecko lists; repeating the search found the same pools |
| An asset leaving the list keeps its pools for 30 minutes; an empty list never clears the collector | No rediscovery after a brief catalogue hiccup | None |
| Jupiter's 5-minute volume pokes the pools of an asset CoinGecko last showed quiet | pools_hot +≈ 1,200 | **Fresher**: a quiet asset that starts trading shows 5M data within one cycle instead of up to 20 minutes |
| Accurate status text and a `limited` notice | Panels say why and until when | — |

Result, same day: **14,749** (from 16,819), with the 5M freshness improvement included.

Considered and **not** done, because each trades something you asked to protect: reading pools that traded in the
last hour but not the last 30 minutes less often (≈ −1,000 / day; slower 5M pick-up); scheduled rediscovery every
24 h instead of 6 h while coverage holds (≈ −1,000 / day; a new pool could be found later); CoinGecko's WebSocket
(different product surface, not benchmarked).

## 3. Budget management

Caps and protections are unchanged: 18,000 a day, the plan cap, lane ceilings, the 15 % limit on reader-driven calls,
2 calls / s, 429 handling. Added:

- **Pace**: the day's cap is released through the day rather than all at 00:00 UTC. Linear and session-weighted
  variants were benchmarked. The weights (regular hours 1.6, after-hours 1.3, pre-market 1.2, otherwise 1) follow the
  trading calendar Solume already holds, so weekends and holidays are flat and early closes are honoured.
  Unexpected on-chain activity outside those hours is covered by the 10 % released at 00:00 and by whatever earlier
  hours left unspent.
- **Reserves** through the whole UTC day: opened panels 15 % (their whole share), discovery 8 %, quiet pools 8 %,
  cross-checks 4 % of what is released. A never-collected asset or an opened panel can always be served.
- **No silent slow-down**: the first fix stretched the busy-pool interval up to 4×. That is removed. Every pool is due
  at its fixed interval; if the budget cannot pay, the read waits and the panel says "refreshed less often for now".

## 4. Comparison (simulated Thursday; 3 restarts; 3 ordinary panels open 13:00–23:00 UTC unless stated)

"Busy p95" is the 95th-percentile age of a busy pool's figures (target 2.5 min). "Panel ≤ 45 s" is the share of
open-panel minutes in which every pool of the panel was at most 45 s old (target 30 s).

| Approach | Weekday calls | Heavy-day calls | Month (23 weekdays + 8 weekend days) | Busy p95, weekday / heavy | Panel ≤ 45 s, weekday / heavy | Panels available | What gives |
|---|---|---|---|---|---|---|---|
| 1. Original | 16,819 | 17,425 | ≈ 506,000 (**over**) | 2.5 / **20.8** min | 97.7 % / 84.1 % | 96.7 % (empty after each restart; on 9 Dec, for hours) | Heavy day: budget gone by evening, busy pools unread for 120 min, a panel's oldest pool up to 61 min old |
| 2. Stored state, no pacing (estimate: approach 1 without restart cost) | ≈ 16,300 | ≈ 17,300 | ≈ 495,000 (at the limit) | 2.5 / ≈ 20 min | as 1 | 99.8 % | Same heavy-day evening shortfall; no headroom in the month |
| 3. Optimised consumption, no pacing | 14,749 | 15,985 | ≈ 437,000 | 2.4 / 2.5 min | 99.2 % / 99.2 % | 99.8 % | Nothing on these days. With the three largest panels open 8 h on a heavy day (17,301): budget gone at ≈ 22:00 UTC, busy p95 13 min, max 80 min |
| 4. Optimised + linear pacing | 14,749 | 15,749 | ≈ 437,000 | 2.4 / 2.4 min | 99.2 % / 99.3 % | 99.8 % | Largest-panels heavy day: busy p95 stays 2.5 min (max 3.4); quiet pools p95 36 min; panels fall back to 2.5 min after their share is used |
| 5. Optimised + market-aware pacing (**recommended**) | 14,749 | 15,871 | ≈ 437,000 | 2.4 / 2.4 min | 99.2 % / 99.3 % | 99.8 % | As 4, with quiet pools better served (p95 27 min, max 66 vs 84) because more is released while the market is open |
| (First fix: interval stretch, rejected) | 15,908 | 16,566 | ≈ 480,000 | **6.3 / 7.3 min** | 99.5 % / 97.7 % | 99.8 % | Busy pools read 2–4× less often every day: the cost you objected to |

Reading the table:

- Functionality and coverage are identical in every row: same DEXes, same pools (99.5 % of 24h volume plus every
  Meteora pool), same calculations.
- On an ordinary weekday approaches 3, 4 and 5 behave the same: demand is under the cap, so pacing never acts.
  Pacing matters only on a day that wants more than the cap; then it decides *when* the shortfall falls. Without it,
  the whole shortfall lands on the last hours of the UTC day (US after-hours); with it, busy pools and prices stay on
  schedule and quiet pools and scheduled rediscovery wait.
- **One existing limit is real and unchanged**: opened panels may use 15 % of the day (2,700 calls). That is about 22
  panel-hours of an ordinary asset (≈ 15 pools) at 30 s, or about 5 hours of the three largest assets (≈ 80 pools
  each) open together. Beyond it a panel is refreshed with the busy pools (2.5 min) and says so. Raising it would
  weaken a budget protection, so it is left for your decision.

## 5. Decisions for you

1. **Dormant-token recheck (15 min).** A token CoinGecko has only an old trade for is re-asked when Jupiter shows it
   trading, or every 15 minutes. Until then it is priced by Jupiter and labelled, as it is today, so no figure is
   wrong or older; only the switch back to "CoinGecko" as the named source can lag by up to 15 minutes if Jupiter
   missed the trade. Approve, shorten, or revert (reverting costs ≈ 1,000 calls / day).
2. **Jupiter poke (+≈ 1,200 calls / day)** for faster 5M pick-up on assets that start trading. It spends calls to
   improve freshness; say if you would rather bank them.
3. **Opened-panel reserve raised from 5 % to 15 %** of what is released (the lane's existing maximum, not above it),
   so panels come ahead of background work on a tight day.
4. **Session weights** are estimates until the US-session samples are in.

## 6. Still to do before any deploy

- Sample the deployment's public API during today's US regular hours and after-hours, replace the activity estimates
  with measured pool counts, and re-run the benchmark.
- With the owner token or Cloudflare logs: confirm actual spend by lane, and find why the Durable Object restarts
  several times a day (the stored state makes a restart harmless, but the cause is unknown).
