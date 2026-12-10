# CoinGecko API consumption: review of 10 December 2026

Status: **for review. Nothing here is deployed.** The code is on the hackathon branch only; the preview and
production deployments are untouched.

**Verdict.** The 500,000-credit allowance is enough. The original implementation projects to about 506,000 calls in a
31-day month (over the allowance) and loses its Market Intelligence state on every restart; the reviewed code projects
to about 441,000 with **no refresh interval changed**, and to about 468,000 if every weekday were a heavy one. The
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
| A token whose last CoinGecko trade is over an hour old is not re-asked every batch: asked at once when Jupiter shows it trading (one early read; back-off if CoinGecko still shows the old trade), otherwise every 15 minutes, sharing calls | price 3,631 → 2,720 | None to served data: such a token is priced by Jupiter, labelled, before and after. See decision 1 |
| Tokens CoinGecko can price travel in one scheduler batch | One price call per cycle carries all of them | None: same tokens, same 55 s |
| Cross-check only for tokens whose on-chain price can stand | crosscheck 1,790 → 278 | None: the other reads were never consulted. A token that starts trading has its reference fetched before first use |
| Thin-coverage rediscovery backs off (15 min doubling to 6 h) instead of repeating forever | discovery 2,257 → 1,702 with the stored state | None: coverage is what CoinGecko lists; repeating the search found the same pools |
| An asset leaving the list keeps its pools for 30 minutes; an empty list never clears the collector | No rediscovery after a brief catalogue hiccup | None |
| Jupiter's 5-minute volume pokes the pools of an asset CoinGecko last showed quiet | pools_hot +≈ 1,200 | **Fresher**: a quiet asset that starts trading shows 5M data within one cycle instead of up to 20 minutes |
| Accurate status text and a `limited` notice | Panels say why and until when | — |

Result, same day: **14,870** (from 16,819), with the 5M freshness improvement included.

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
| 3. Optimised consumption, no pacing | 14,870 | 16,054 | ≈ 441,000 | 2.4 / 2.5 min | 99.2 % / 99.3 % | 99.8 % | Nothing on these days. With the three largest panels open 8 h on a heavy day (17,316): budget gone at ≈ 22:00 UTC, busy p95 18 min, max 84 min |
| 4. Optimised + linear pacing | 14,870 | 15,796 | ≈ 441,000 | 2.4 / 2.5 min | 99.2 % / 99.5 % | 99.8 % | Largest-panels heavy day: busy p95 stays 2.5 min (max 8.6); quiet pools p95 37 min; panels fall back to 2.5 min after their share is used |
| 5. Optimised + market-aware pacing (**recommended**) | 14,870 | 15,954 | ≈ 441,000 | 2.4 / 2.5 min | 99.2 % / 99.5 % | 99.8 % | As 4, with quiet pools better served (p95 27 min, max 67 vs 86) because more is released while the market is open |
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

## 5. Decisions (approved 10 December)

Dormant-token recheck, the Jupiter poke, the opened-panel reserve (15 % of what is released, the lane's existing
maximum) and session-weighted pacing (provisionally, until validated against real trading) are approved. All refresh
targets, coverage, calculations and functionality stay as they were.

## 6. Final code review

Figures in this section are **simulated** unless marked measured. After the review the ordinary weekday (3 restarts,
3 panels) costs 14,870 calls, a heavy day 15,954, the overnight level 12,383: about 441,000 for a 31-day month.

| Question | Finding |
|---|---|
| Regressions | 964 tests pass (`npm run check`). One labelling bug found and fixed: a dormant token could be labelled "no price" instead of "stale price" for one cycle when Jupiter's signal arrived inside a batch |
| Race conditions | None found. Collector slices never overlap; the provider's notes to the collector and the state export are synchronous; the state is written in one atomic put; restore happens before the object handles any event and only into an empty collector |
| Scheduling starvation | None found. Call grouping only orders tokens that are already due (a token left out goes in the next call, 2 s later). Collector lanes share 2 calls / s (172,000 a day of capacity against ≈ 15,000 used); budget starvation is what the reserves prevent: every scenario keeps 99.8 % of panels available |
| Dormant rechecks detect renewed trading | Yes. Jupiter showing 5-minute volume earns a read in the token's next batch (55 s for listed assets). **Changed in review:** CoinGecko indexes a trade a little after Jupiter reports it, so one early read could come too soon and then wait 15 minutes. Early reads now repeat after 2, 4, 8 minutes, then at the ordinary 15-minute recheck; the token is CoinGecko-priced again in the first batch after CoinGecko shows the trade (tested minute by minute). Until then it is priced by Jupiter, labelled, as before |
| Jupiter poke cannot repeat excessively | **Tightened in review:** at most one read of an asset's pools per busy interval (2.5 min), however often the signal repeats; an asset with a busy pool is never poked. Tested with the signal firing every 5 s for an hour: ≤ 24 reads. Reads go through the busy-pool lane, so the budget bounds them like any other. Worst case is "every quiet asset read as often as a busy one", never more |
| Pacing on ordinary days | Never acts: no lane is blocked for a single minute on the simulated weekday, with or without restarts and panels |
| Pacing during unexpected overnight activity | Busy pools at 2.2× the overnight level for eight hours (01:00–09:00 UTC), then an ordinary day: busy-pool p95 age 2.4 min, worst 5.3 min, 12 minutes in which a busy read waited; scheduled rediscovery was deferred within its reserve. The day ended at 15,967 calls, so those 12 minutes were pacing being cautious, not a real shortage. A larger share released at 00:00 UTC (now 10 %) would remove them at the price of less protection late in the day; left as it is |
| Opened-panel limit (15 %, unchanged) | See below |
| Storage writes, cost, memory | Stored state for 1,927 pools: **1.4–1.5 MB** as JSON, in 8 values of ≈ 190 kB (limit 2 MB each) plus one small one. Written every 3 minutes when changed: ≈ 480 writes a day, ≈ 4,300 rows a day, ≈ 130,000 a month (Cloudflare bills SQLite-backed objects per row written: a few cents a month at list price; I cannot see the account's plan). Memory: the same 1.5 MB the collector already holds, plus a short-lived copy at each write, against a 128 MB limit |
| Restored timestamps | Each pool snapshot is stored with its own fetch time and comes back with it: nothing is re-stamped at restore. A snapshot that is old by then is due at once and is flagged exactly as if the object had never restarted. A stored state older than 24 h is discarded. Tested (restart and chunked round-trip tests) |
| Stale short-timeframe data never shown as fresh | Asset list and token-level 15M / 30M: **yes**: a timeframe's figure is withheld when more than 1 % of it comes from snapshots older than the timeframe; unchanged and unaffected by restore. Panel: **partly, and as before this work**: see below |

### Opened panels and many visitors

The lane's share is 2,700 calls a day. Panels of different assets share calls (50 pools a call), visitors on the same
asset cost nothing extra, and a panel stops counting 90 s after its last poll.

| Scenario (simulated weekday) | Watch calls | Panels with every pool ≤ 45 s old | Outcome |
|---|---|---|---|
| 3 ordinary panels, 10 h | 1,189 | 99.2 % | Fine |
| 10 different panels, 6 h | 2,262 | 98.9 % | Fine, 84 % of the share used |
| 25 different panels, 6 h | 2,700 (share reached after ≈ 3 h) | 73.4 % | For the remaining 5 h 15 min every panel is refreshed with the background schedule (2.5 min busy pools, 20 min quiet) and shows the "refreshing less often" notice |
| One client polling every asset's panel (measured: this is what my own samples do, ≈ 100 calls each) | ≈ 3,900 an hour if sustained | — | The whole share gone in about 40 minutes. The per-visitor rate limit (120 requests a minute) does not prevent it, and nothing limits how many assets count as opened at once |

So the limit is comfortable for a handful of judges and becomes a problem with two dozen simultaneous visitors on
different assets for hours, or with a single scraper. Options for your decision (none implemented): count only the
N most recently opened assets as opened; or raise the share now that the day has ≈ 3,000 calls of headroom. **Found
and fixed in review:** when the opened-panel lane is the one that is shut, panels now show the "refreshing less
often" notice; before, they silently fell back to the background schedule.

### The panel's own freshness marker (pre-existing, unchanged)

The panel shows "Oldest figure fetched … ago" at all times and marks itself stale when its oldest pool snapshot is
more than 40 minutes old. A quiet pool (under $100 traded in the last hour) is read every 20 minutes, so a 5M or 15M
view can include that pool's figure from up to 20 minutes ago without the stale mark. This is how the panel worked
before this review; the amounts are small by definition, and the Jupiter poke now re-reads such pools within one
cycle when the asset trades. If you want it closed completely there are two ways, both visible changes I have not
made: read a pool at the busy cadence whenever its last read showed a trade in the last 5 minutes (≈ +500 calls a
day, an estimate), or apply the asset list's 1 % rule to the panel (more "stale" marks on quiet assets).

## 7. Deployment readiness

**Ready for the hackathon preview**, with these stated limits:

- Everything above the line "measured" in section "What is measured" is simulation. **No live measurement of the
  new code exists yet**: it has never run against CoinGecko. The US-session samples (15:30 and 22:15 UTC today)
  measure the *currently deployed original code* and the market's real activity; they validate the benchmark's
  inputs, not the new code's behaviour.
- Projected monthly use against the credits actually left, and actual spend by lane, wait for the owner
  diagnostics. The plan cap protects the month in any case: a day may never spend more than the credits left
  divided by the days left.
- Why the Durable Object restarts several times a day is still unknown. The stored state makes a restart harmless.

## 8. Deployment and rollback plan (hackathon preview only)

`wrangler.jsonc` in this repository is the **production** worker (`solume`, solume.fun), and `npm run deploy`
deploys it. **Neither may be used.** The preview worker (`solume-preview`) is deployed with a configuration that is
not in the repository; `<preview>` below stands for the flags you deploy it with (its own config file or name).

Before:

1. Final approval from you; branch `claude/funny-newton-g217q4` at the reviewed commit; `npm run check` green.
2. `npx wrangler deployments list <preview>`: note the current version id (the rollback target).
3. Read `/api/live/diagnostics` on the preview with the owner token: note calls used today, the effective cap and
   credits left. Do not deploy if less than about 3,000 calls are left for the UTC day (the first start still has to
   discover every asset once, ≈ 360 calls; later restarts do not).
4. Prefer a moment early in the UTC day (after 00:00 UTC: a full day's budget) and outside judging hours.

Deploy:

5. `npm run build`, then `npx wrangler deploy <preview>`. No database migration is part of this change. No secret or
   variable changes: `COINGECKO_DAILY_CALLS` stays as it is.
6. The new code starts with no stored collector state (first run only): expect panels to fill within about three
   minutes, as after any deploy until now.

Verify (public API plus diagnostics):

7. Within 5 minutes: `/api/assets` shows CoinGecko-priced assets with no `budget` fallback; sampled panels are `ok`.
8. Diagnostics: `pace` present, no lane refused, price calls ≈ 2 a minute or fewer, `restoredAssets` 0 on this first
   start.
9. After 10 minutes, restart check (your call, it is the existing owner route `POST /api/admin/live/restart`, or
   simply wait for the next spontaneous restart): the log line `activity.state_restored` appears, panels stay `ok`
   throughout, and each panel's "oldest figure fetched" continues from before the restart instead of resetting.
10. After 24 hours: calls by lane against the simulated 13,900–14,900 for a weekday; this is the first live
    measurement of the new code and goes into this document as measured.

Roll back if: panels stay pending beyond 10 minutes, any lane is refused on an ordinary day, the price lane exceeds
its old rate, or errors appear in the logs.

- `npx wrangler rollback <version id from step 2> <preview>`: the previous code is live again within seconds.
- Nothing needs undoing in storage: the new keys (`cg:activity:v1:*`, nine values) are ignored by the old code, the
  budget counter's stored format is unchanged, and D1 is untouched. The old code then rediscovers every asset once,
  as it did after every deploy (≈ 360 calls).
- Rolling forward again later is safe: a stored state older than 24 hours is discarded, a newer one is used.
