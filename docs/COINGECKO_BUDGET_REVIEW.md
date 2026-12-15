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

### Opened panels and many visitors, and the panel's freshness marker

Both were open findings of this review. Both are now addressed: see section 7.

## 7. Freshness of short timeframes and protection of opened-panel collection (added 10 December)

All figures in this section are **simulated** (the real scheduler, collector and budget on a virtual clock, against
activity scripted from the 07:40 UTC sample), on the market-weighted pace, weekday with 3 restarts and 3 ordinary
panels open 13:00–23:00 UTC unless stated. Tests: `npm run check`, 971 passed (**measured**).

### 7.1 Freshness

What was wrong: a pool under $100 of hourly volume was read every 20 minutes, so a 5M figure could describe a
five-minute window that ended up to 20 minutes ago, with nothing saying so.

What is done, in combination:

1. **Read what just traded sooner.** A pool whose last figures show any trade in the last 15 minutes is read at the
   busy cadence (2.5 min), whatever its hourly volume. No pool is read less often than before.
2. **Reuse existing signals.** A quiet pool is read at once when the asset's token volume rises at CoinGecko (as
   before), when Jupiter shows 5-minute volume for an asset with no busy pool (as approved), and now when Solume's
   own Meteora data shows 5-minute volume on that pool. Each acts at most once per busy interval and costs no call
   of its own.
3. **State per timeframe.** A pool figure fetched longer ago than the window is long is "late" for 5M, 15M, 30M.
   The panel is *current* (late share at most 1 % or $1), *partly late* (more, under half), *stale* (half or more,
   or a figure older than any schedule allows) or *unavailable* (never collected; pools without a figure for the
   window are counted and left out, never shown as zero).
4. **Calculations say what they contain.** Late figures stay in totals, DEX shares, buy / sell and the DLMM
   breakdown (dropping them would understate the window), and every DEX row and Meteora pool-type row they enter
   carries a small "late" mark. LP Score and premium / discount are untouched.
5. **Clean interface.** A current panel shows no warning: only the footer reads "5M current · oldest figure
   fetched …". Partly late is one line; it never stacks with the stale or "refreshing less often" notes.

Cost and benefit of step 1 (share of open-panel views by state, all assets, whole day):

| Recent-trade window | Calls / day | 5M current / partly late / stale | 15M current / partly late / stale |
|---|---|---|---|
| Off (as before) | 14,871 | 84.6 % / 12.3 % / 3.0 % | 93.6 % / 5.1 % / 1.3 % |
| 5 minutes | 15,029 (+158) | 99.95 % / 0 / 0.05 % | 95.9 % / 2.9 % / 1.3 % |
| **15 minutes (chosen)** | **15,246 (+375)** | **99.94 % / 0 / 0.06 %** | **100 % / 0 / 0** |

The earlier estimate was +500 calls a day; the benchmark gives +375 (2.5 % of the day) and turns roughly one 5M view
in seven from late into current. **Worthwhile.** The remaining 0.06 % is the minutes after a restart.

What it cannot see (stated, not hidden): a pool that was idle for more than 15 minutes and starts trading is noticed
through the signals in step 2 or at its next 20-minute read. In the simulation about 0.4 % of real 5-minute volume
and 0.15 % of 15-minute volume was in such pools at the moment of a view. Its figure is then not late but not yet
read; closing that entirely means reading every pool every few minutes (≈ +55,000 calls a day), which the plan
cannot pay.

### 7.2 Opened-panel protection

What was wrong: any single request marked an asset as opened for 90 s, with no limit on how many. One client
polling every asset used the lane's whole share in about 40 minutes, and (found by this benchmark) opened pools,
always the most overdue, also crowded quiet pools out of the ordinary calls.

What is done. Everything governs accelerated *collection* only; every request is still answered from what is held.

| Protection | Rule |
|---|---|
| Confirmation | An asset counts as opened once the same visitor has polled it twice, at least 10 s apart (the panel polls every 15 s). A single request, a crawler pass or panel switching accelerates nothing |
| Per visitor | A visitor's 2 most recently polled assets count |
| Deduplication | An asset counts once however many visitors have it open |
| Global bound | At most 400 pools accelerated at a time; assets with more visitors first, then smaller ones |
| Fair order | When the lane is short, pools of the visitor asking for least are read first |
| Expiry | 90 s after a visitor's last poll (unchanged) |
| Paced share | The 15 % is released through the day with the pace instead of being spendable at once. **The 15 % itself is unchanged** |
| Isolation | Opened pools use the watch lane and otherwise their own schedule; they can no longer displace other pools in the busy or quiet lanes |
| Identity | Network address (IPv6 by /64), hashed, in memory for 90 s, never stored or logged. Rotating a client identifier does nothing: none is read |
| Notice | "Refreshing less often" is shown only on a panel that is actually held back |

| Scenario | Calls / day | Readers' panels fully ≤ 45 s old | Busy-pool age p95 / worst | 5M current | Budget |
|---|---|---|---|---|---|
| Normal: 3 panels, 10 h | 15,246 | 99.3 % | 2.4 / 5.1 min | 99.94 % | 85 % |
| Concurrent judges: 10 different panels, 6 h | 15,620 | 99.2 % | 2.5 / 5.1 | 99.94 % | 87 % |
| 25 different panels, 6 h | 15,732 | 63.2 % (share used after ≈ 3 h; then background cadence, with notice) | 2.4 / 5.1 | 99.94 % | 87 % |
| Heavy legitimate: 3 readers + one visitor on the 2 largest assets all day | 15,819 | 90.3 % | 2.5 / 5.3 | 99.93 % | 88 % |
| Abusive: 3 readers + one client polling every panel all day | 15,761 | 93.3 % | 2.4 / 6.0 | 99.92 % | 88 % |
| Abusive, distributed: 3 readers + 60 addresses each cycling through assets | 16,035 | **2.3 %** (readers at background cadence) | 2.4 / 3.5 | 100 % | 89 % |
| Same abusive client on the **original code** | 18,000 (cap exhausted) | — (panels available 30 % of the time) | ≈ 187 min | 56 % | 100 % |

One visitor cannot degrade the others: a single client, however it polls, costs the readers about 6 points of
30-second service and nothing else. The distributed case is the stated limit: 60 addresses behaving like 60 visitors
are 60 visitors to this code; they take the accelerated share, readers fall back to the background schedule (2.5
minutes for trading pools, 5M still current, labelled), and the budget and background collection are untouched.
Stopping that belongs at the Cloudflare edge; the preview host has no WAF rule in front of it.

### 7.3 Totals after this work

| Day | Calls |
|---|---|
| Weekday, no visitors | 13,647 |
| Weekday, 3 restarts, 3 panels | 15,246 |
| Heavy day, 3 restarts, 3 panels | 16,484 |
| Overnight / weekend level | 12,794 |
| Overnight surge then weekday | 16,257 (61 minutes in which a busy read waited; worst busy pool 18.6 min) |

Month: 23 × 15,246 + 8 × 12,794 ≈ **453,000**; if every weekday were a heavy day ≈ 481,000. Both under 500,000, and
the plan cap enforces it regardless. The daily cap, lanes, reserves and rate limits are as strict as before or
stricter (the watch share is now paced).

### 7.4 Remaining limitations

- A newly active non-Meteora pool on an asset that already has busy pools waits for its 20-minute read (7.1).
- Many distinct addresses can occupy the accelerated share (7.2). Visitors behind one address count as one visitor.
- 25 or more different assets open for hours use the unchanged 15 % share; panels then refresh at 2.5 minutes.
- On the worst simulated day (heavy day, three largest assets open 8 h) panels were fully ≤ 45 s old 51 % of the
  time and 2.7 % of 5M views were stale, and marked so.
- An asset never collected before starts collection at the panel's second poll (≈ 15 s later than before).
- Nothing here has run against CoinGecko yet; the cause of the Durable Object restarts is still unknown.

## 8. Deployment readiness

**Ready for the hackathon preview**, with these stated limits:

- Everything above the line "measured" in section "What is measured" is simulation. **No live measurement of the
  new code exists yet**: it has never run against CoinGecko. The US-session samples (15:30 and 22:15 UTC today)
  measure the *currently deployed original code* and the market's real activity; they validate the benchmark's
  inputs, not the new code's behaviour.
- Projected monthly use against the credits actually left, and actual spend by lane, wait for the owner
  diagnostics. The plan cap protects the month in any case: a day may never spend more than the credits left
  divided by the days left.
- Why the Durable Object restarts several times a day is still unknown. The stored state makes a restart harmless.

## 9. Deployment and rollback plan (hackathon preview only)

`wrangler.jsonc` in this repository is the **production** worker (`solume`, solume.fun), and `npm run deploy`
deploys it. **Neither may be used.** I searched the repository (all branches, workflows, scripts, documents) and the preview's
public API: the only trace of the preview is its URL. Its public configuration reads `dexes: ["meteora"]`, token
provider CoinGecko with Jupiter fallback, Market Intelligence on. Its worker name, bindings (D1, Durable Object,
rate limiters), variables and deploy command exist only on your machine or in the Cloudflare dashboard, so I cannot
state them exactly; `npx wrangler deploy --dry-run` with your preview flags prints the name and bindings it would
use without deploying, and that output should be checked against production's before the real deploy. The preview worker (`solume-preview`) is deployed with a configuration that is
not in the repository; `<preview>` below stands for the flags you deploy it with (its own config file or name).

### Recovering the preview configuration (10 December, 10:05 UTC)

**Superseded:** the preview now has its own configuration and guarded commands; see `PREVIEW_DEPLOYMENT.md`. The
commands below with `<cfg>` / `<preview>` are replaced by the ones there.

Searched: this repository (every branch), the private development repository on GitHub (last pushed 2 December,
every branch: only the production worker `solume`), the container's Wrangler state. Not found anywhere: the preview's
Wrangler config, commit `68f9a0d` (a local commit id; no id here or on GitHub matches) and version `2495a4fa`. No
Cloudflare credential and no folder of the original machine is available to this session. So the following is
**not verified** and must come from the machine the preview was deployed from, with these read-only commands
(`<cfg>` = the preview's config file, or replace `--config <cfg>` by the flags it was deployed with):

```
git log -1 --format='%h %ad %s' 68f9a0d                      # what the recorded commit was
ls wrangler*.json* wrangler*.toml; git status --short         # the preview config and anything uncommitted
npx wrangler whoami                                           # account
npx wrangler deployments list --name solume-preview           # current version = rollback target
npx wrangler versions list --name solume-preview
npx wrangler d1 list                                          # the preview database is not b36c3401-… (production)
npx wrangler secret list --name solume-preview                # names only
npx wrangler deploy --config <cfg> --dry-run                  # prints name, bindings, variables; deploys nothing
```

The dry run must show: name `solume-preview` (not `solume`); `DB` bound to a database other than production's
`b36c3401-58b1-4b07-b692-510e6bf3424a`; `LIVE` → `LiveMarket` (a Durable Object namespace belongs to its worker, so a
different worker name is a different namespace); the three rate limiters; no route and no custom domain (workers.dev
only); `TOKEN_MARKET_PROVIDER` `coingecko`, `MARKET_ACTIVITY` `on`, `UNDERLYING_MARKET_DATA` `on`, `HELIUS_LANE`
`on`; and the same Durable Object migration tag (`v1-live-market`) as is already applied, so the deploy creates
nothing. This repository's own dry run (production config, nothing deployed) builds and lists exactly those binding
names (**measured**, 1,003 KiB upload); this change adds no binding, variable, secret or migration.

Observed on the preview from outside (**measured**): Meteora only, CoinGecko with Jupiter fallback, Market
Intelligence on, underlying data and Helius on, owner routes closed (401), `x-solume-cache: off` on `/api/config`.
The CoinGecko allowance left today and this month is only readable through the owner diagnostics.

Before:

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
10. After 24 hours: calls by lane against the simulated 13,600–15,300 for a weekday; this is the first live
    measurement of the new code and goes into this document as measured.

Roll back if: panels stay pending beyond 10 minutes, any lane is refused on an ordinary day, the price lane exceeds
its old rate, or errors appear in the logs.

- `npx wrangler rollback <version id from step 2> <preview>`: the previous code is live again within seconds.
- Nothing needs undoing in storage: the new keys (`cg:activity:v1:*`, nine values) are ignored by the old code, the
  budget counter's stored format is unchanged, and D1 is untouched. The old code then rediscovers every asset once,
  as it did after every deploy (≈ 360 calls).
- Rolling forward again later is safe: a stored state older than 24 hours is discarded, a newer one is used.

## 10. Live validation after the preview deployment

`node scripts/preview-monitor.mjs --url=https://solume-preview.yjc-1994.workers.dev --interval=300 --hours=30
--panels=3 --jupiter --out=monitor.jsonl`, with `ADMIN_TOKEN` in the environment for the owner figures. Read-only;
one JSON line per round and a summary. Started before 13:00 UTC it covers the US pre-market, the whole regular
session (14:30–21:00 UTC), after-hours and the first hours after midnight UTC.

| What | How it is read | Pass |
|---|---|---|
| CoinGecko calls by lane and endpoint | diagnostics `budget.byLane` / `byEndpoint`, every 5 min | Weekday total 13,600–16,500; price ≈ 2,700; no lane refused outside a surge |
| Remaining allowance, CoinGecko's own counters | `budget.remainingToday`, `account` | Never 0; monthly projection under 500,000 |
| Panel availability and freshness | 3 busiest assets polled as an open panel, 5M / 15M / 1H | `ok` ≥ 99 %; 5M current ≥ 99 %; stale only after a restart |
| Opened-panel refresh | age of the panel's oldest figure | p95 ≤ 45 s while the share lasts |
| State save and restore, restarts | diagnostics uptime dropping; `restoredAt`; log lines `activity.state_restored`, and `activity.state_restore_failed` / `activity.state_save_failed` (must not appear) | After a restart panels stay `ok` and the oldest-figure age continues |
| Prices and volume | list price against Jupiter at the same moment (`--jupiter`); fallback reasons counted | CoinGecko-priced within 1 %; dormant tokens labelled stale price, on Jupiter |
| Response times, errors | every request timed; HTTP status; `budget.failedAttempts`; Workers logs for `error` | List p95 under 2 s; no 5xx |
| Midnight UTC | the rounds either side of 00:00 | Counters reset, pace restarts at 10 %, panels stay `ok` |

After 24 hours the figures go into this document as measured, beside the simulated ones.

### Measured, 10 December 2026, 11:47-15:30 UTC (preview, version 0fdda23a, public API only)

All figures below are measured by `scripts/preview-monitor.mjs` every five minutes (three assets, three windows each)
plus one manual sample at 15:30 UTC. The day's counter and the effective cap were not visible (no owner diagnostics).

| Time (UTC) | CoinGecko-priced assets | Sampled panels answering | Note |
| --- | --- | --- | --- |
| 11:47-13:01 | 0 of 123 | 0 of 9 | all prices from Jupiter, fallback `budget`; panels `pending` / `allowance` |
| 13:06 | 70 of 122 | 0 of 9 | price lane resumed (panels had announced 15:20) |
| 13:36 | 59 of 123 | 3 of 9 | first panel filled, flagged limited until 14:06 |
| 14:41 | 67 of 123 | 6 of 9 | |
| 15:16 | 65 of 123 | 9 of 9 | every sampled panel answering, none limited |
| 15:30 | 74 of 100 listed | 9 of 9 | Jupiter for the rest: 17 `price_disagrees`, 7 `stale_price`, 2 `thin_liquidity`; none `budget` |

- Freshness state of every answering panel (5M, 15M, 1H): `fresh`, late volume 0, no stale notice, no errors, HTTP 200
  throughout.
- Oldest pool figure in a panel: 170-1,230 s. An opened panel (ANT, 5M) polled three times 12 s apart at 15:30: newest
  pool figure 55, 68, 81 s old, oldest 781-806 s. **Correction (16:30 UTC): that test was too short to say anything.**
  A panel counts as opened only from the second request at least 10 s after the first, and its first refresh follows
  within 30 s; three polls in 24 s end before that. The six-minute tests below show the target being met.
- CoinGecko-priced share moves between 58 and 82 of 123 from sample to sample; whether that is the cross-check
  rejecting prices or the price lane being paced cannot be told from outside.
- Plausibility at 15:30 (US core session): premium/discount against the underlying for 79 assets: median 0.33 %,
  90th percentile 0.96 %, largest 2.35 % (MUon, Jupiter-priced); CoinGecko-priced and Jupiter-priced assets have the
  same median (0.33 % and 0.35 %).
- Response times: asset list 1.4-4.5 s (median about 2.6 s), panels 0.23-0.63 s.

### Measured, 10 December 2026, 16:20-16:45 UTC: whole catalogue, fixed set, opened panels

The monitor now also reads a fixed set every round (ANT, MU, SPCX, GOOGLx, SNDK, NET, LLY, NEURALINK, BLK: busy to
quiet) and, every 15 minutes, one panel request for each of the 123 listed assets (a single request opens no panel).

**Discovery across the catalogue (the earlier samples of three busiest assets hid this):**

| Time (UTC) | Panels with data | Pending | Reason given for pending |
| --- | --- | --- | --- |
| 16:23 | 4 of 123 | 119 | `allowance`, resuming 16:25 |
| 16:40 | 31 of 123 (30 ok, 1 no pools) | 92 | 89 `allowance`, 2 `retrying`, 1 `queued` |

- Until 16:25, four and a half hours after the deployment, the only assets collected were the four the monitor itself
  had opened (ANT 13:31, SKHY 14:36, MU 15:11, SPCX 16:19: opened panels are discovered in the reader lane). The
  discovery lane for everything else was shut by the inherited counter.
- From 16:25 the discovery lane released about 27 assets in 15 minutes and was shut again at 16:40.
- SPCX: first collected 16:19:01 UTC (84 pools tracked, 96 % of its 24h volume).
- Observation to explain (not yet a finding): the busiest listed assets (SPYx, NVDAx, CRCLx, QQQx, TSLAx) were still
  pending at 16:40 while quieter ones had been collected, although discovery is meant to go busiest first.

**Opened panels, polled every 15 s for six minutes (5M window):**

| Asset | State before | Seconds between refreshes (median / max) | Age of newest figure at a poll (median / max) | Polls within 45 s | Limited / stale |
| --- | --- | --- | --- | --- | --- |
| ANT (busy, 68 pools) | collected | 34 / 34 | 16 / 31 s | 100 % | 0 / 0 |
| MU (busy, 8 pools) | collected | 33 / 34 | 16 / 31 s | 100 % | 0 / 0 |
| NET (quiet, 22 pools) | collected minutes earlier | 27 / 35 | 11 / 26 s | 100 % | 0 / 0 |
| BLK (quiet, 8 pools) | collected minutes earlier | 33 / 35 | 19 / 34 s | 100 % | 0 / 0 |

Every pool of the asset was refreshed on each cycle (oldest figure equal to newest within a second or two). The first
refresh arrived 15-30 s after the first request.

**Freshness indicator against the data (panel read just before and just after a full refresh, 5M):**

| Asset | Before: state, oldest figure, 5M volume | After refresh: 5M volume | Reading |
| --- | --- | --- | --- |
| MU | fresh, 650 s, $84,120 | $84,120 | accurate: the old pools had no 5M volume |
| NET | fresh, 332 s, $179 | $179 | accurate |
| BLK | fresh, 241 s, $0 | $213 (one pool) | within its definition (no figure older than 300 s), but a trade of the last four minutes was not yet shown |
| ANT | fresh, 282 s (newest 97 s), $77,289 | $131,202, then $142,230 | within its definition, yet the total rose 70 % on refresh |

- `fresh` for 5M means: no material volume from a figure older than five minutes. On a busy asset read on the
  background schedule (150 s) the five-minute total can still be materially behind, as ANT shows. A visitor sees this
  only for the first 15-30 s of an opened panel, after which every figure is at most about 35 s old. Whether the 5M
  limit should be tighter than 300 s for the first paint is a product decision; nothing was changed.
- Two samples per case: to be repeated on more assets after midnight and during tomorrow's session.

**Asset list changes on the branch, benchmarked locally** (`tests/asset-list-roundtrips.test.ts`, 120 assets, 240 pools):

| Request | D1 statements | Live-service reads |
| --- | --- | --- |
| Deployed code path (cache off) | 3 (match, two pool-row chunks in sequence) | 2 |
| Branch, cold | 3 (the two chunks side by side) | 2 |
| Branch, warm (within 15 s) | 0 | 2 |
| Branch, warm, other sort or next page | 0-1 | 2 |

Measured locally: the round trips. Not measurable locally: their duration on Cloudflare. From the preview timings
(no backend 0.2-0.4 s; one database read and one live read 0.4-0.5 s; full list 1.2-2.4 s) a warm request on the branch
is estimated at 0.5-0.8 s from this vantage point (**estimate**); the `Server-Timing` header will give the split
between the two live reads once deployed. If the second live read dominates, merging the two is the next step.

### Discovery order, monitor influence, list reads: findings of 10 December, 17:00 UTC

**Why quiet assets were discovered before SPYx, NVDAx, CRCLx, QQQx, TSLAx (confirmed from source and from the live order).**
The collector discovers never-seen assets in the order it is handed them (`setAssets`), which its comments call
"busiest first". The Durable Object hands it `loadLiveUniverse`'s rows, and those are sorted by mint address
(`live/universe.ts`). Backpack mints begin with the ticker (`ANT…`, `AMD…`, `BABA…`), xStocks mints begin with `Xs…`,
so every xStock comes last. The measured discovery times on the preview follow the mint alphabet exactly (AMD, AMZN,
BABA, BE, BOT, BXBL, COST, COPX, DELL, DRAM, EWY, FLWS, …). The consumption benchmark fed the collector a
busiest-first list, so it never showed this.

- Fix on the branch (not deployed): `byTradingActivity` orders the listed assets by the token market's 1h then 24h
  volume before they are handed over; ties and unknowns by mint. Tests in `tests/market-activity.test.ts`.
- Starvation (simulated, `bench/coingecko-day.bench.ts`, scenarios `discovery:`): with the branch's budget a first
  start discovers all 118 listed assets with pools within 4 minutes, both at 00:00 on an empty counter and at 11:47 on
  11,000 inherited calls; the ten busiest are complete after 4 minutes in mint order and 2 minutes in activity order.
  The discovery lane is then shut for 723 minutes of the inherited day without leaving any asset undiscovered. So the
  scheduler itself does not starve discovery; what was measured live (nothing for 4.6 hours, then 2-3 assets a
  minute from 16:25) is the deployed budget holding the discovery lane after the inherited counter. The order only
  decides who waits when the lane is rationed, which is exactly the case that happened.
- Live progress (measured): 4 of 123 at 16:24, 31 at 16:40, 77 at 16:57; the 45 still pending are the `Xs…` mints.

**Did the monitoring influence the collector? Yes, the first versions did; the current one does not.**

- A panel counts as opened when the same address asks for the same asset again 10-90 s after its first request. The
  monitor run from 12:04 to 16:55 UTC polled its three busiest assets twice, 12 s apart, every five minutes: that
  opened them (reader lane, 30-second refreshes for about 90 s per round) and is why ANT, SKHY, MU and SPCX were
  discovered hours before anything else. From 16:24 the fixed set and the sweep overlapped in the same way, which
  discovered NET, GOOGLx, SNDK, LLY and BLK through the reader lane at 16:25. One trial sweep at 16:15 also asked
  for unlisted assets.
- Cost (simulated, worst case of that pattern running all day from one address): 15,301 calls against 13,597 without
  a monitor: about 1,700 a day, 2,695 of them in the reader lane. It ran for under five hours, so a few hundred calls
  at most on 10 December (estimate; the real counter needs the owner diagnostics).
- Since 16:57 UTC the monitor asks each asset in one burst per round and never twice within 100 s. Tested at the
  collector (`a monitor that asks each asset in one burst per round costs no call and changes no order`) and simulated
  over a day: 13,597 calls with the passive monitor, 13,597 without, same discovery times.
- The opened-panel test (`--watch`) opens two panels on purpose: about 30 calls per six-minute test (estimate). It is
  now run five times a day, not twelve.

**Asset list: the two live reads.** They cannot be merged into one without moving the ranking into the live service
(the page read needs the page, the page needs the headline's ranking). They can be sent together: the page read goes
out with the headline read for the assets the last answer to the same request showed, and is used only if the ranking
then names exactly those assets and both reads pass the existing same-snapshot check; otherwise the page is read as
before. Tested (`tests/asset-list-roundtrips.test.ts`): same answer either way; a ranking change costs one extra live
read (3 instead of 2) and still shows the new order. A warm request is then one live round trip long instead of two
(**measured locally: the calls; the time saved needs a deployment**). The panel route also keeps an asset's symbol
for a minute instead of reading D1 on every poll.

**Edge cache (from Cloudflare's documentation and the code; nothing changed).**

- The Cache API has no effect on `*.workers.dev`; it needs a route or custom domain. `EDGE_CACHE` therefore cannot
  help or be tested on the preview host; on a custom domain it holds a list answer for 5 s per data centre.
- Freshness: at most 5 s added, only for a second visitor of the same data centre asking the same thing.
- Opened panels: a panel polls every 15 s and the entry lives 5 s, so a lone visitor's polls always reach the
  collector. With several visitors on one asset some polls are answered from the cache and are not counted for that
  visitor; the asset stays opened through the others. Worst case when the others leave: one extra poll interval
  before the remaining visitor counts as opened.
- Exhaustion protections: a cache hit never reaches the collector, so it cannot open or widen anything; the
  per-visitor and total limits apply to the requests that do reach it. The answer contains nothing per visitor (the
  `limited` notice is per asset), so sharing it is safe. The in-isolate caches added on the branch are bounded and
  keyed only by validated input; unknown mints are not kept.
- Cost: none beyond normal requests; fewer Worker and Durable Object invocations.

**Smart Placement (from the documentation; not configured, not tested).** It moves the Worker's fetch handler next to
what it talks to (D1 is named explicitly); Durable Objects place themselves. Expected effect (**hypothesis**): the D1
reads of a cold list request get short, the visitor's hop to the Worker gets longer; with the branch's cache a warm
list request has no D1 read, so the gain would be small for the list and none for panels. It is a line in the wrangler
configuration, takes effect only after Cloudflare has observed traffic, and has no separate price in the pages read.
It does not touch freshness or panel priority (the visitor's address still arrives in `cf-connecting-ip`). Recommended
order: measure the branch with `Server-Timing` first, decide on Smart Placement from those figures.

**Freshness thresholds: unchanged.** `scripts/freshness-crosscheck.mjs` compares a panel's 5M total, trades and
traded pools with GeckoTerminal's public pool data read at the same moment (no key, no plan credits, one passive panel
request per asset). The environment now allows the host, but running it from this session was refused by the
session's permission rules; it is ready to be run from the owner's machine.

- 17:11 UTC (measured): 104 of 123 panels resolved (101 with data, 3 without pools), 18 pending, all `Xs…` mints
  (SPYx, CRCLx among them). Release candidate summary: `docs/PREVIEW_RELEASE_2.md`.

### Measured, 10 December 2026, 17:20-18:20 UTC (passive monitor)

- Catalogue: 114 of 121-123 listed assets resolved since 17:35 (109 with data, 5 without pools). **Seven have been
  pending for over an hour in state `retrying`: SPYx, MSFTx, MCDx, GLDx, AMC, DJT, TTWO** (MSTRx recovered at 17:35).
  Their discovery call fails repeatedly; the public API does not say why.
- From source: every failed discovery doubles the wait before the next attempt (1, 2, 4 … minutes, up to 6 hours),
  and a discovery of several pages that is refused part-way by the allowance counts as a failure and discards the
  pages already read. Either an upstream error for these tokens or the rationed discovery lane could be the cause
  (**hypothesis**; a local experiment on an empty counter did not reproduce the second). The Workers Logs event
  `activity.call_failed` names the error. Not changed: the release candidate is frozen.
- Prices: 61-76 of about 122 from CoinGecko; the rest Jupiter for `stale_price` (19), `price_disagrees` (14),
  `thin_liquidity` (2); none for allowance.
- Panels: none stale, partly late or limited in five sweeps; oldest pool figure median about 13 minutes, maximum 21.
- Jupiter comparison (fixed set, 141 readings with data, all marked current): panel 5M total over Jupiter's token 5M
  volume: 10th percentile 0.33, median 0.68, 90th percentile 1.04. No panel showed zero while Jupiter showed more
  than $1,000, and none the reverse. (Jupiter counts every venue and route; the panel counts tracked pools.)
- Asset list: no errors; 1.6-5.5 s. No sign of a restart or data loss.

### Measured, 10 December 18:20 UTC - 11 December 00:30 UTC: evening and the midnight reset (passive monitor)

Deployed version unchanged (`abf838c`, 0fdda23a). Passive monitor every 5 minutes, catalogue sweep every 15; two
six-minute opened-panel tests (the only requests that open panels).

- **Catalogue before midnight (measured).** From 17:35 to 23:45 UTC the same seven listed assets stayed pending
  (SPYx, MSFTx, MCDx, GLDx, AMC, DJT, TTWO); 108-110 had data, 5-6 had no pools.
- **Catalogue after midnight (measured).** SPYx was discovered at 23:58:44; MSFTx, AMC, MCDx, GLDx and DJT between
  00:00:04 and 00:00:23; TTWO at 00:03:47. The 00:15 sweep showed 116 with data, 5 with no pools, **0 pending**:
  the first time the whole listed catalogue was available since the deployment (12 h 28 min after it).
- **Re-discovery (measured).** ANT, SPCX, GOOGLx, SNDK, NET, NVDAx, TSLAx and BLK, discovered 13:31-18:53 on
  10 December, were all discovered again between 00:05:53 and 00:07:43. Several had been due (6-hour interval) since
  the evening and had not run.
- **Reading (inferred, not measured).** Both facts fit one cause: on 10 December the discovery lane had no
  allowance left under the inherited counter, so first discoveries were refused part-way, counted as failures and
  backed off, and due re-discoveries waited; with the fresh counter all ran within four minutes. This is the
  restriction that disappeared with the reset. The release candidate addresses the inherited counter (re-base) and
  the order; it does not change the failure counting or the back-off. Workers Logs (`activity.call_failed`) would
  confirm the refusal reason.
- **Panels (measured).** None stale, partly late or limited in any round, before or after midnight.
- **Opened panels (measured).** 20:24 UTC: SPCX 34 s between refreshes (p50 = max), LLY 34 s; newest figure within
  45 s at 100 % and 91 % of polls. 00:24 UTC: GOOGLx p50 15 s / max 34 s, NEURALINK 34 s; 100 % and 95 %. Nothing
  limited or stale. The 30-second target holds on both sides of the reset (34 s measured from polls 15 s apart).
- **Prices (measured).** 57-79 of 121-122 from CoinGecko. Fallbacks `stale_price`, `price_disagrees`,
  `thin_liquidity`. Two single rounds were entirely Jupiter-priced and recovered by the next round: 21:15:33
  (`coingecko_unavailable` 49, `budget` 30, `stale_price` 21) and 23:20:44 (`multiplier_unknown` 94). No `budget`
  fallback after midnight (5 rounds).
- **Restart or data loss.** No list errors, no asset returned to pending, no discovery time was lost. The two
  one-round price fallbacks above are the only anomalies; a restart at those times is possible but not shown by
  the public API (**hypothesis**; the owner diagnostics or Durable Object metrics would settle it).
- **Jupiter comparison (measured; direction only).** Panel 5M total over Jupiter 5M: 21:15-24:00, 264 readings,
  p10 0.24, p50 0.74, p90 1.79; after midnight, 46 readings, p10 0.06, p50 0.63, p90 1.03. One case of a panel
  marked current at $0 while Jupiter showed over $1,000: BLK, 21:35 ($1,985 at Jupiter; BLK's oldest pool figure
  was 18 minutes old). None the reverse.
- **Asset list (measured).** No errors; median 2.5-2.9 s, maximum 5.9 s.

### Go / no-go for the release candidate, 11 December 2026, 06:25 UTC

**Recommendation: GO** for deploying the release candidate to the preview (`solume-preview` only), subject to the
owner's approval. Worker code: commit `b231bf3`. Branch head `3fb963a` plus this entry differ from it in documents
only (`git diff --stat b231bf3 HEAD -- src package.json package-lock.json wrangler.jsonc wrangler.preview.jsonc
scripts/preview.mjs` prints nothing). Rollback target: version `0fdda23a-4eb1-42b3-8cf5-9ba4c06cc9f7` (`abf838c`).

Overnight on the deployed version, 00:00-06:21 UTC, 77 passive rounds (measured unless marked):

- **Catalogue.** Fully available from the 00:15 sweep and in every sweep since (23 sweeps): 116-118 with data,
  5 with no pools, 0 pending. On 10 December seven assets had stayed pending for over six hours until the reset.
- **Midnight reset.** The stuck discoveries and overdue re-discoveries all ran within four minutes of 00:00
  (see the previous entry). Six-hourly re-discovery then ran on time at 06:01-06:11. Cause of the 10 December
  blockage is inferred (discovery lane without allowance under the inherited counter), not measured.
- **Prices.** 57-74 of 121-122 from CoinGecko (median 63); fallbacks `stale_price`, `price_disagrees`,
  `thin_liquidity`; none for allowance. One round (01:21) at 20 with `multiplier_unknown` 57, recovered next round;
  similar single rounds at 21:15 and 23:20 on 10 December. Cause unknown; prices were shown throughout.
- **Opened panels.** 00:24 test: GOOGLx median 15 s / max 34 s between refreshes, NEURALINK 34 s; nothing limited.
- **Passive panels.** 3,465 panel readings: all with data, none stale, partly late or limited. Oldest pool figure
  median 17 minutes, maximum 21.
- **Jupiter comparison (direction only).** 716 readings marked current: ratio p10 0.33, p50 0.84, p90 2.16. One
  panel at $0 while Jupiter showed over $1,000 (NEURALINK 02:26, $3,019); five the reverse.
- **Restart or data loss.** No list errors, no asset back to pending, no discovery time lost. Not provable from the
  public API; the single-round price fallbacks are the only candidates.
- **Asset list.** No errors; median 2.2 s, 95th percentile 4.1 s, maximum 4.5 s.

Blockers: none found. Known and accepted: failed or refused discoveries back off up to six hours (unchanged in the
release candidate); S3 and S4 (PREVIEW_RELEASE_2.md section 7); the list is still slower than the 500 ms aim on the
deployed version, which the release candidate is expected (local benchmark, not live) to improve.

After deployment: `Server-Timing` on `/api/assets` over the first hour; catalogue sweep until 0 pending and the
time it takes (the restart starts discovery again); one opened-panel test; list answers and prices each round;
allowance behaviour through the US session and the next midnight.

### Release 2 on the preview: first measurements, 11 December 2026, 11:05-11:25 UTC

Deployed by the owner at 11:05:30 UTC: commit `b231bf3`, version `b1149b01-50bd-4e8b-838c-b29dc159a075`. Previous
version `0fdda23a` (`abf838c`) is the comparison baseline. All figures measured through the public API from one
client in North America (requests arrived at the IAD data centre) unless marked.

- **Catalogue after the restart.** No recovery was needed. The first round after deployment (11:06:56, 86 s later)
  showed every fixed panel with data and its earlier discovery time (for example ANT 06:06:18, MU 03:19:05); the
  11:11 sweep showed 117 with data, 5 with no pools, 0 pending, as before. Discovery state survives a deployment.
- **Discovery order.** Not observable yet, because nothing had to be discovered again. First evidence will be the
  six-hourly re-discovery at about 12:06 UTC and tomorrow's first-time discoveries, if any.
- **Budget re-base.** Not exercised: today's counter was not inherited from an over-spending version. No `budget`
  fallback in the rounds after deployment; 69-72 of 122 assets CoinGecko-priced. Remains verified by test and
  simulation only.
- **Asset list, `Server-Timing` (62 requests: 3 s apart, 20 s apart, and a sorted 1H query).** Client total median
  1.61 s, 95th percentile 2.17 s, maximum 2.52 s. Server total median 1.32 s, 95th percentile 1.82 s. Stage
  medians: `db_match` 174 ms, `live_headline` 218 ms, `db_pools` 460 ms, `live_page` 367 ms.
- **The 15-second structure cache is rarely hit from one client.** Only 6 of 62 requests found it warm (server
  median 273 ms, client 438 ms); the other 56 paid the database reads again (server median 1.34 s). Requests 3 s
  apart were mostly served by Worker instances that had not seen the previous one. A page that refreshes less often
  than every 15 seconds never benefits either. The cache works as designed when hit; it is hit too rarely to carry
  the sub-500 ms aim on its own.
- **Against yesterday (same monitor request, `limit=100`).** 10 December 12:00-24:00: median 2.68 s, p95 4.21 s
  (143 rounds). 11 December 00:00-11:05: 2.20 s, 3.44 s (133 rounds). After deployment: 1.30-1.99 s (3 rounds so
  far; too few for a percentile). The parallel pool reads account for most of the gain (`db_pools` median 460 ms);
  the cache for little.
- **Page load in a headless browser.** Navigation to first asset card: desktop 1.1-1.6 s, phone profile 1.9-2.4 s.
- **Opened panels (11:14 test, MU and NET).** Median 33 s between refreshes for both; one gap of 57 s each (a
  missed cycle); newest figure within 45 s at 86 % and 91 % of polls; nothing limited or stale. Earlier tests on
  the previous version had a maximum of 34 s. One test; to be repeated at 14:22.
- **Restart or data loss.** None seen: no list errors, no asset back to pending, discovery times kept.

### Release 2, 11 December 2026, 11:05-14:30 UTC: Market Intelligence during the US morning (passive monitor)

All measured through the public API unless marked otherwise. No change proposed.

- **Availability.** 40 rounds, no list error; catalogue 117 ok / 5 no_pools / 0 pending in every sweep; sampled
  and fixed panels all ok, none stale, late or limited.
- **Prices.** 57-77 of 122 CoinGecko-priced; fallback reasons only `stale_price`, `price_disagrees`,
  `thin_liquidity`; no `budget`, no all-Jupiter round.
- **Opened panels (14:23 test, SPCX and LLY).** Seconds between refreshes: SPCX p50 14, max 23; LLY p50 34,
  max 36; newest figure within 45 s at 100 % of polls; nothing limited or stale. The 57 s gap of the 11:14 test
  did not recur.
- **Six-hourly re-discovery is running late, on both versions.** Previous version: after the 06:01-06:11 round,
  one re-discovery between 06:12 and 11:05 while 26 assets became overdue. Release 2: 46 re-discoveries between
  11:10 and 14:12, about one every 70 s since 12:57, the longest overdue first (as the code orders them; busiest
  first applies only to assets never discovered, none today). At 14:12, 71 assets were past six hours, the
  oldest pool list 12.4 h old (ICE). None of the 22 overdue assets with more than 20 pools has been re-discovered
  yet (ANT, NVDAx, SPCX, TSLAx, GMEx, RBLX among them).
  - *Inferred from the code, not measured:* the discovery lane is paced by the day's budget; a discovery that
    needs several pages and is refused part-way counts as failed and waits 1, 2, 4 ... minutes, so large assets
    come last. That release 2 resumed re-discovery where the previous version had stopped is consistent with the
    budget re-base, but the counter itself is not visible from outside.
  - *Effect on the figures, measured:* small so far. Pools already tracked go on refreshing; tracked pools cover
    a median 99.6 % of CoinGecko's token-level 24 h volume for the overdue assets (10th percentile 98.0 %). One
    asset is under the 90 % early-re-discovery line: DFDVx at 81.8 %. Watching; last night the overdue
    re-discoveries all ran within eight minutes of midnight UTC.

### Trading-day assessment for Market Intelligence, release 2, 11 December 2026, 11:05-22:20 UTC

Passive monitor through the public API: 134 rounds five minutes apart (three short gaps when the monitoring
session restarted), 46 whole-catalogue sweeps, 6,030 panel readings, three opened-panel tests. No change was made
to the deployment.

**Measured**

- **Availability.** No asset-list error in 134 rounds (list response p50 2.3 s, p95 3.2 s, max 4.1 s). No asset
  pending, and none limited, in any of the 46 sweeps. All 6,030 panel readings returned ok. The catalogue grew
  from 122 to 126 assets (HTZ, TQQQx, BACon, TSLA); each new asset was discovered and serving within the sweep
  that first saw it. Assets with no traded pool: 5 in the morning, 7-8 in the afternoon (small assets found
  without 24 h trading at re-discovery).
- **Freshness.** Panels current in every round but one. **19:46 UTC: collection was held for about five to ten
  minutes.** That round, all 100 headline prices came from Jupiter (reason `budget` for 90, `stale_price` for
  10) and 11 of 45 panel readings were stale on the 5-minute window (newest figure 200-350 s old). The 19:41
  and 19:52 rounds were normal, the 19:52 sweep showed nothing stale. Not seen again up to 22:18.
- **Opened panels.** 11:14 MU, NET: median 33 s between refreshes, one 57 s gap each. 14:23 SPCX, LLY: median
  14 s and 34 s, max 23 s and 36 s. 20:20 GOOGLx, NEURALINK: median 33 s, max 51 s and 34 s. Newest figure
  within 45 s at 86-100 % of polls; nothing limited or stale in any test. The 57 s gap did not recur; one 51 s
  gap did.
- **Prices.** 39-78 of 122-126 CoinGecko-priced outside the 19:46 round (median 66). 14:37: 45 assets on
  Jupiter for `price_disagrees`, back to normal in ten minutes. 15:22: 29 assets `multiplier_unknown` for one
  round (the intermittent fallback of earlier days, partial this time). A price was shown for every asset in
  every round.
- **Restart or data loss.** None seen: discovery times kept across the deployment, no asset back to pending.
- **Six-hourly re-discovery fell behind and did not catch up.** 95 of 119 assets were re-discovered after the
  deployment; none of the assets with more than 20 pools was (ANT, NVDAx, SPCX, TSLAx, GOOGLx, SPYx, QQQx,
  GMEx, RBLX and others: pool lists from 06:00-06:08 UTC, up to 18.9 h old at 22:13). From about 19:00 the
  smaller assets stopped as well: 25 overdue at 18:56, 65 at 22:13.
- **Effect on accuracy.** Tracked pools go on refreshing, but pools that began trading since the last discovery
  are missing. Share of CoinGecko's token-level 24 h volume covered, at 22:13: ANT 86 %, SPCX 87 %, OPENAI
  88 %, GOOGLx 82 %, DJT 81 % (all not re-discovered since the morning; the early re-discovery below 90 % did
  not run either). Until 18:00 no large asset was under 90 %.

**Inferred, not measured**

- The discovery lane is paced by the day's budget and comes last; a discovery refused part-way through its
  pages counts as failed and backs off, so many-page assets never complete while the lane is short, and late in
  the day the lane has nothing at all. Consistent with: the same stall on the previous version from 06:12, the
  slow single-file re-discoveries after the deployment, and last night's catch-up within eight minutes of
  midnight UTC.
- The 19:46 hold was Solume's own budget (the reason given is `budget`): pacing or a pause after a rate-limit
  answer from CoinGecko. Which one is not visible from outside; the Workers Logs for 19:40-19:52 UTC or the
  owner diagnostics would show it.
- Busiest-first discovery and the budget re-base could not be observed directly: no asset was undiscovered at
  the deployment, and the counter is not public.

**Assessment.** Availability and freshness held through the US session with one short hold. The open issue is
accuracy late in the UTC day: volume coverage of the busiest assets erodes when re-discovery starves. Next
measurement: whether the backlog clears after midnight UTC, and how long the catalogue stays inside six hours
on a day that starts with a clean counter. No change proposed before that.

### Midnight UTC, 11 to 12 December 2026: the re-discovery backlog cleared (passive monitor)

Measured, 22:20-00:11 UTC: 23 rounds, no list error, 60-70 of 126 CoinGecko-priced, no `budget` reason, no panel
stale or limited, nothing pending in any sweep.

- **Before midnight.** 52-65 assets past six hours in every sweep from 22:21 to 23:51, the oldest pool list
  20.5 h old; eight re-discoveries of small assets between 22:51 and 23:32, none of a large one. Coverage under
  90 % at 23:51: ANT 83 %, GOOGLx 80 %, SPCX 87 %, OPENAI 81 %, DJT 78 %, RDDT 90 %, SQQQ 87 %, LLY 79 %.
- **After midnight.** 74 assets re-discovered between 00:01:03 and 00:04:42, 71 of them in the first 105 s,
  the large ones included (GOOGLx 00:01:12, OPENAI 00:01:19, SPCX 00:01:25, TSLAx 00:02:08, NVDAx 00:02:19,
  ANT 00:02:22). At the 00:06 sweep: 0 overdue, oldest pool list 5.9 h, 120 ok / 6 no_pools, and only ICE under
  90 % coverage (85 %). The pool lists changed: GOOGLx 35 to 78 pools, OPENAI 44 to 85, ANT 65 to 80.
- **Reading.** That the whole backlog clears within two minutes of the daily counter's reset, two nights
  running, supports the inference that the day's budget, not CoinGecko, was holding re-discovery. The order was
  not busiest first (it is longest overdue first for re-discovery, by design).
- **To measure on 12 December.** Almost the whole catalogue is now due together at about 06:01, 12:01 and 18:01
  UTC. On 11 December the 06:01 round ran in ten minutes and the 12:00 round did not run for the large assets.

### Saturday 12 December 2026, 00:15-20:20 UTC: stable, and re-discovery stopped again in the evening

Release 2 (`b231bf3`, version `b1149b01`), unchanged. All figures measured from the public API by the passive monitor
unless marked otherwise.

- **Availability and freshness.** About 240 rounds, 0 asset-list errors; every catalogue sweep: nothing pending,
  stale or limited; every sampled panel reading ok and current.
- **Prices.** 44-70 assets priced from CoinGecko. One all-Jupiter round at 07:23 UTC (`multiplier_unknown` 65,
  `stale_price` 35); no `budget` fallback all day.
- **Opened panels, 14:26-14:32 UTC (ANT, BLK).** ANT: refresh p50 16 s, max 23 s, 100 % of polls with a figure of
  45 s or newer. BLK: 17-18 s between refreshes once running, but its first refresh came about 90 s after the panel
  was opened (newest figure 152 s at worst). Nothing limited or stale. The 57 s gap of 11 December did not recur.
- **Re-discovery.** The 00:01, 06:01, 12:01 and 18:01 UTC rounds ran on time and included the large assets (ANT,
  GOOGLx, SPCX, TSLAx, NVDAx). 0 assets overdue at every sweep until 18:17 UTC.
- **Re-discovery stopped at 18:02:55 UTC.** No asset has been re-discovered since (sweeps 18:32-20:14: none in the
  last 30 minutes each time). Overdue (older than 6.25 h): 7 at 18:32, 13 at 20:14, oldest 8.2 h. This is the same
  pattern as 11 December (stopped about 19:00 UTC, cleared at 00:01 UTC). Assets under 90 % pool coverage at 20:14:
  NEURALINK 61 %, TSLAx 73 %, NFLX 76 %, PLTRx 84 %, RBLX 89 %. Panels remain ok and current: the effect is on how
  complete the pool list is, not on whether figures are shown.
- **Asset list.** 128 at 12:00, then RDDT (15:15), CRWV (15:40) and ICE (19:59) left it: 125. Cause not established.

Inferred, not measured: the discovery lane may start a call only while the day's spend is under 85 % of what the
pace has released, or while discovery itself has used less than its 8 % reserve (`LANE_CEILING`, `LANE_RESERVE` in
`budget.ts`). In the evening both conditions appear to fail until the counters reset at 00:00 UTC. The owner
diagnostics (`/api/live/diagnostics`: `pace`, `byLane`, `refused`) would confirm or refute this in one reading.

### Midnight UTC, 12 to 13 December 2026: the backlog cleared again

Measured, release 2 unchanged. Last sweep before midnight (23:52): 33 pool lists overdue (7 multi-page), oldest
11.8 h, 17 assets under 90 % coverage. 69 assets were re-discovered between 00:00:03 and 00:02:46 UTC, 24 of them
multi-page. At 00:07: 0 overdue, 3 assets under 90 % (SPCX 90 %, LLY 88 %, NEURALINK 64 %), nothing pending or
limited, no list error. The correction prepared for this is in `docs/PREVIEW_RELEASE_3.md` (not deployed).

### Release 3, Sunday 13 December 2026, 00:17 UTC to 00:20 UTC Monday: the evening stall did not recur

Release 3 (`cb552eb`, deployed as `a89e3da`, version `3ee44c37`), unchanged since 00:16 UTC on 13 December. All
figures measured from the public API by the passive monitor unless marked otherwise.

- **Availability and freshness.** 285 rounds, 0 asset-list errors. 99 catalogue sweeps: none with anything stale or
  limited; one with an asset pending (BACon at 15:51, a newly listed asset queued for its first discovery, ok at the
  next sweep). Every sampled panel read ok and current; panel response p95 under 530 ms in every hour.
- **Prices.** 40-71 assets priced from CoinGecko. Seven rounds between 05:03 and 10:38 UTC priced 40-44, with the
  rest falling back for `stale_price` and `price_disagrees` (weekend quotes); no `budget` fallback and no
  all-Jupiter round all day. 53-66 from 22:20 to midnight.
- **Opened panels, 14:27-14:33 UTC (MU, NET).** Both ok, fresh and never limited. About 150 s passed after opening
  before every pool of both panels had been refreshed (NET's newest figure reached 216 s); after that MU refreshed
  every 4-32 s and NET every 15-34 s, oldest figure 35 s at most, no gap over 45 s. The first full refresh took
  longer than BLK's 90 s on 12 December; it is noted here and will be checked at Monday's tests.
- **Re-discovery, the purpose of release 3.** The 06:00, 12:00 and 18:00 UTC rounds completed (18:00-18:02: ANT 79
  pools, TSLAx 88, TTWO 59, GOOGLx 38, ANTHROPIC 33, QQQx 26, AMZNx 24, MSTRx 22). Unlike 11 and 12 December, assets
  with more than 20 pools kept being re-discovered through the evening: 150 re-discoveries between 18:00 and 24:00,
  26 of them multi-page, including RBLX 18:30, DJT 18:59, OPENAI 19:17 (92 pools), SPCX 20:13 (93), TSLAx 21:25,
  NVDAx 21:44, DJT 22:27, QQQx 22:38, ANT 23:17 (82) and SPYx 23:48. Small assets kept getting through (124 with 20
  pools or fewer). Overdue pool lists (older than 6.25 h): 0 at every sweep all day; oldest 6.0 h.
- **Pool coverage.** No asset under 90 % from the afternoon on (NEURALINK 56-64 % until midday, then above 90 %).
  At the same point on Saturday under release 2: 33 overdue (7 multi-page), oldest 11.8 h, 17 assets under 90 %
  (TSLAx 54 %, SNDKx 29 %).
- **Midnight UTC.** Nothing to clear: 25 assets re-discovered between 00:00 and 00:20 (4 multi-page: GOOGLx,
  AMZNx, ANTHROPIC, DJT), against 69 under release 2 the night before, when the backlog was released at once. At
  00:08: 0 overdue, none under 90 %, nothing pending or limited.
- **Asset list.** 120-122 during the day (BACon added); 121 at midnight.

Comparison with release 2 is between days, not a controlled experiment: Saturday and Sunday differ in market
activity. The benchmark in `docs/PREVIEW_RELEASE_3.md` predicted no difference at an 18,000 daily cap and the
improvement only under a short budget; the live evening is consistent with the fix (no stall), but the owner
diagnostics were not read, so the budget state behind it is inferred, not measured.

### Release 3, Monday 14 December 2026, 00:20 UTC to 00:20 UTC Tuesday: a weekday under release 3

Same deployment, still unchanged. All figures measured from the public API by the passive monitor unless marked
otherwise. The weekday comparison is with Friday 11 December under release 2.

- **Availability and freshness.** 284 rounds, 0 asset-list errors. 99 catalogue sweeps: none with anything pending,
  stale or limited. Every sampled panel read ok and current in every monitor run. Panel response p95 over an hour
  was 400-680 ms all day, except 1.4 s in the hour to 19:05 UTC (US trading); back to 600-680 ms after 21:00.
  Asset-list response p50/p95 2.1/3.6 s. Asset list 118-124.
- **Prices.** 37-80 assets priced from CoinGecko. The low point was at the US open (14:36 and 14:41 UTC: 37 and 43),
  from `price_disagrees` (up to 43) and `stale_price`; no `budget` fallback and no all-Jupiter round all day.
- **Opened panels, 14:29-14:35 UTC (SPCX, LLY).** LLY (6 pools) had every pool refreshed about 90 s after opening,
  then every 33-35 s. SPCX (92 pools) took about 3 min, then refreshed every 15-30 s, oldest figure 31 s at most.
- **Opened panels, 20:24-20:30 UTC (GOOGLx, NEURALINK).** Both had every pool refreshed about 60 s after opening
  (GOOGLx 36 pools, NEURALINK 7). Afterwards 22 polls each, all ok and fresh, never limited; refreshes every 21-34 s
  (p50 27 s and 21 s), oldest figure 33 s at most, no gap over 45 s. Across the three release 3 tests the time to
  the first full refresh varied from about 60 s to 3 min; larger pool counts took longer in two of them (inferred).
- **Re-discovery.** 395 re-discoveries before 18:00 UTC (61 multi-page) and 131 between 18:00 and 24:00 (28
  multi-page: SPYx 44 pools, ANTHROPIC 55, OPENAI 93, SPCX 86, DJT 58, TTWO 53, TSLAx 47, NVDAx 46, NET 43 and
  others).
  - **One slowdown, 17:31 to 18:18 UTC.** Only one re-discovery in those 47 minutes, while the batch first listed
    around noon came due. Overdue pool lists rose to 12 at 18:25 (3 multi-page: SPYx 6.6 h, ANTHROPIC, MSTRx; the
    rest small assets such as QQQ, NVDA and COIN). It cleared without intervention: re-discovery resumed at 18:26,
    8 lists were overdue at 18:55 and 0 at 20:06. Seven small lists were briefly overdue at 22:18 (oldest 6.4 h).
    Overdue was 0 at 23:45.
  - **Cause not established.** The owner diagnostics were not read, so the cause is unknown; a budget hold is
    possible but not measured.
  - **Release 2 on Friday 11 December, same windows.** 25 lists overdue at 18:26 (oldest 12.3-15.1 h, every large
    asset), 71 at 22:21 (oldest 16.4 h). No asset over 20 pools was re-discovered all evening.
- **Pool coverage.** Three assets fell under 90 % during the slowdown (BXBL 27 % with 5 pools at 18:25, MRVLx 62-72 %,
  OPENAI 86-88 %); BXBL recovered at its 18:35 re-discovery (9 pools). None under 90 % from 20:06 to midnight.
- **Midnight UTC.** Nothing to clear: 6 re-discoveries between 23:30 and 00:25 (DJT 64 pools at 00:01), against 36
  the night before under release 3 and 69 two nights before under release 2. At 00:15: 0 overdue, oldest 6.0 h,
  none under 90 %, nothing pending or limited.

Comparison with release 2 is between days, not a controlled experiment. The evening slowdown is the only departure
from Sunday's pattern; it was shorter and far smaller than release 2's stall and cleared on its own. No change was
made in response.
