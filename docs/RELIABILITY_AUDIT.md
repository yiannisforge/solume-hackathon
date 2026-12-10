# Reliability, resource and security audit: LiveMarket Durable Object and its readers (10 December 2026)

Source audit of commit `be36605` plus what the preview's public API showed on 10 December. **No Cloudflare metric,
log or owner diagnostic was available**, so nothing here states why the object restarts: section 4 lists what would.
Nothing in this document has been changed in code. "Preview" = `solume-preview` (CoinGecko and Market Intelligence
on, Raydium / Orca off, so the on-chain collector, its WebSocket and rolling windows are not built there).

## 1. The pace and a counter above the line (10 December deployment)

**Measured:** deployed 11:47 UTC; at 12:06 all 122 priced assets were on the Jupiter fallback with reason `budget`
and all sampled panels were `pending / allowance`, resuming "15:20"; unchanged at 12:41.

**Cause (from code, counter value not confirmed):** the day's counter, run up by the unpaced code, was above the
pace line, and the pace holds every lane while that is so. The benchmark never showed it: every scenario began at
00:00 with a counter of zero. `tests/coingecko-pace-inherit.test.ts` now pins the behaviour.

Can it happen again? (tests named where one exists)

| Trigger | Result | Likelihood |
|---|---|---|
| Deploying paced code onto a counter from unpaced code, or rolling back to the old version and forward again | Every lane held for hours (test: prices 3.5 h, discovery up to 5.7 h with 11,000 inherited at 11:47) | Only by such a deployment. New-on-new deployments inherit a counter that was itself paced |
| Trading surge, heavy visitors | Lower lanes wait in order; **prices are never held** (test: unlimited demand all day, 0 minutes) | Cannot reproduce it |
| Effective cap falling during the day by a few per cent (plan cap re-read every 6 h; credits spent with the same key elsewhere) | Lower lanes pause briefly; prices continue (test, 3 %) | Possible, harmless |
| Effective cap falling a lot at once (test, 20 %): `COINGECKO_DAILY_CALLS` lowered, or the plan cap first learned as much lower | Every lane held until the lower line catches up (test: prices 2.5 h) | Needs a config change or a large outside spend |
| Restart | The plan cap is not stored (test); CoinGecko is asked again in the first slice, so the configured cap applies for seconds | Harmless |
| First day of a month | The plan cap computed on the last day stays until the next reading (up to 6 h); if the month ended nearly spent, the new month starts throttled | After the hackathon; real |
| Midnight | Counter resets, 10 % is released at once | Clears today's hold |

Two further consequences, **not yet confirmed and important**:

- If December's credits are already well used, the plan cap is below 18,000 every day (credits left ÷ days left).
  The new code needs 15,200–16,500 on a weekday; a plan cap under that means the lower lanes (quiet pools,
  rediscovery, then opened panels) wait every afternoon. Only `budget.plan` in the diagnostics tells.
- Today the panels need discovery first (no stored state at first start). Discovery is the last lane to reopen; with
  11,000 inherited it reopens about two hours after prices. Panels may therefore fill later than the "15:20" shown.

Weakness worth fixing (not implemented): when the counter is above the line, the price lane is held like the
rest. A proposal is in section 5.

## 2. Confirmed from source

Ranked by what they mean for restarts and for a visitor.

| # | Finding | Evidence | Matters because |
|---|---|---|---|
| 1 | The asset list takes 1.1–2.2 s per request on the preview (**measured**, 50 rows, 715 kB, 59 kB compressed; 0.66 s for 5 rows). Every request does the D1 universe query, two Durable Object calls and receives whole-universe maps whatever the page size | `api/read-model.ts:55-165`, `api/live-view.ts:665-760`, `live/core.ts:1056-1078`; preview runs with `EDGE_CACHE=off` | The first screen a judge sees, re-polled every 10 s. Production has the 5 s edge cache; the preview does not |
| 2 | Start-up loads the whole `price_series` table and parses every row inside `blockConcurrencyWhile`, with no timeout; two more D1 reads beside it | `live/durable.ts:269-282`, `services/token-markets.ts:180-183` | Over 30 s resets the object; it is also the moment of peak memory. A plausible restart loop ingredient, unconfirmed |
| 3 | Memory held for the object's life is large: price samples up to 2,400 points × every scheduled token for 24 h (estimate 15–30 MB), underlying minute bars for 24 h (estimate 10–30 MB), every pool in four maps with a `structuredClone` of all of them at each 30 s publish, 1,000-row Meteora pages parsed three at a time | `live/price-samples.ts:14-67`, `underlying/bars.ts:21-70`, `live/core.ts:532-543,766`, `providers/pools/meteora-pools.ts:469-493` | Limit is 128 MB. Estimates, not measurements; the leading suspect for spontaneous restarts |
| 4 | No unbounded or client-controllable structure exists. Everything keyed by a request value is validated against the universe and capped | `api/live-view.ts:697-706`, `live/market-activity.ts:288-338` | A visitor cannot grow memory |
| 5 | One alarm tick lasts as long as its slowest job: pool pass (42–210 Meteora calls behind one 150 ms gate, 30 s hold on a 429), Alpaca refresh (sequential, 10–20 s timeouts), and D1 calls with no timeout (`refreshUniverse`, `flushTokens`) | `live/durable.ts:565-612`, `live/core.ts:406-409,504`, `underlying/service.ts:349-482` | Errors are isolated (`allSettled`), delay is not: a slow provider stretches everyone's cadence |
| 6 | The Meteora history pass (one call per active pool, up to ~1,870 per 5 minutes) and the token slice run as promises left behind by an alarm invocation | `live/core.ts:503-505,805-838`, `live/durable.ts:602` | If Cloudflare counts them against that invocation, the 1,000-subrequest limit is crossed. Needs the logs |
| 7 | The loop cannot stop for good: any request and the minute cron revive it. It can be dark for up to 60 s | `live/durable.ts:782-784`, `index.ts:44` | Sound |
| 8 | The CoinGecko budget checks, waits for spacing, then counts on success: calls in flight together can overshoot a line by their number (at most 12) | `providers/coingecko/budget.ts:305-325` | Negligible against 18,000 |
| 9 | Stored state: no storage write per request. Market Activity: meta and chunks in one put; surplus chunks deleted in a second step (harmless: the meta bounds the read); a failed save is not retried until the next change; meta (all assets and their pool addresses) is one value with no size guard | `live/activity-storage.ts:29-45`, `live/durable.ts:670-676` | Safe today (1.4–1.5 MB over 9 values); the meta value is the one to watch as the universe grows |
| 10 | Lost at a restart and not restored: provider back-off and limiter pauses (the provider is hit at base rate again), CoinGecko provider maps and UI multipliers (every token "never asked": a burst of price calls and chain reads), Meteora history windows (5M / 15M / 30M / 6H missing up to ~5 min), underlying 24 h bars (backfilled 8 symbols a call), price samples older than 6 h (15-minute buckets: 24H high / low partial), opened-panel records (re-confirmed in 10 s) | `live/token-scheduler.ts:237-245`, `providers/market/coingecko-tokens.ts:185-217`, `live/core.ts:768-784`, `underlying/service.ts:517-521`, `services/price-series.ts:9-11` | Each restart costs calls and a few minutes of thinner data exactly when the object is weakest |
| 11 | A universe reload race: the research capture marks the universe fresh without telling the token scheduler or Market Activity, so a newly verified token can miss the schedule for 10 more minutes | `live/durable.ts:376-379,757` | Rare, self-healing |

Security (public read-only screener, no accounts):

| # | Finding | Evidence | Severity here |
|---|---|---|---|
| S1 | Rate limits are keyed on the full client address: an IPv6 client rotating inside its /64 gets a fresh bucket each time. With no WAF and no edge cache on the preview, every request reaches D1 and the object | `api/app.ts:214-225` | Medium on the preview |
| S2 | On the preview (`ENVIRONMENT=preview`) an unhandled 500 returns the raw exception text; production returns "Internal error". The only behavioural difference of the flag | `api/app.ts:529` | Low; could leak D1 or internal error text to a visitor |
| S3 | `x-solume-refresh: 1` lets anyone bypass and overwrite the shared cache entry, bounded only by the per-address limit | `api/app.ts:266-280` | Low (production) |
| S4 | Owner routes: constant-time token comparison, 404 when unset, every owner path covered and re-checked, never cached. Guessing is bounded by token length only (see S1) | `api/access.ts:28-35`, `api/app.ts:122,199,245` | Sound if the token is long |
| S5 | SQL is bound or built from validated integers and enums; inputs are capped; no caller-controlled URL is fetched; no secret name in the client bundle; the CoinGecko key travels in a header only. A key inside the *path* of `SOLANA_RPC_URL` would not be redacted from logs | `api/schemas.ts`, `lib/http.ts:77-133`, `onchain/rpc.ts:54` | Sound; one caveat |

## 3. Priorities for the five days (as first proposed; section 6 records what has since been built)

1. **List response time on the preview** (finding 1). Cheapest first: confirm whether the edge cache can simply be
   switched on for the preview (a variable; whether the Cache API is effective on workers.dev must be tested), then
   trim what each response carries.
2. **Know the plan cap** (section 1) before relying on the afternoon behaviour.
3. **Keep prices running when the counter is above the line** (section 5).
4. **Restart cause** (findings 2, 3, 6): needs the data in section 4; then the fix is targeted, not guessed.
5. **Generic 500 text on the preview** (S2) and the /64 rate-limit key (S1): one line each.

## 4. What is needed from Cloudflare and the owner token (one request)

1. `GET /api/live/diagnostics` with the owner token, saved to a file, now and once after the next restart. It
   contains no key. Used for: `marketActivity.budget` (counter, plan cap, pace, refused lanes), `marketActivity.account`
   (credits left), `loop` (uptime, longest alarm, last error), `samples`, `underlying.bars`, `live` (publish and
   ranking times, history failures).
2. Workers Logs for `solume-preview`, last 48 h, exported or pasted, for these searches: `exceeded` (memory / CPU),
   `blockConcurrencyWhile`, `reset`, `Too many subrequests`, `restore_failed`, `save_failed`, `api.unhandled`,
   `tokens.restored` (one line per start: gives every restart time), `activity.state_restored`.
3. Dashboard, Durable Objects, namespace `829f99ea…`, last 48 h: screenshots of requests / alarms, wall time and CPU
   time (p50 / p99), errors by type, storage read / write units and stored bytes.
4. Dashboard, Workers, `solume-preview`, Metrics: CPU time p99 and errors; D1 `solume-preview`: rows read per day.
5. The CoinGecko developer dashboard's credits used this month, if easier than item 1.

## 5. Proposal: the pace when the counter is above the line (since implemented, see 6.3; not deployed)

Today's rule: nothing may be spent while the counter is above what the pace has released. Proposed rule: when a
counter is found above the line (at a restore, or when the cap falls), spread **what is left of the cap over what is
left of the day** by the same session weights, from that moment, and remember that moment with the stored counter so
a later restart does not grant it twice. The day still cannot end early, the cap and every lane limit are unchanged,
and on a day that starts at zero the rule is identical to today's. Effect on 10 December: prices and busy pools
would have continued from 11:47 at roughly the remaining 7,000 calls over 12 hours, with quiet pools and rediscovery
waiting, instead of everything stopping for three and a half hours. It touches the budget core, so it needs its own
tests and a benchmark run (a mid-day start scenario) before it is considered for deployment.

## 6. Follow-up, 10 December afternoon (nothing below is deployed)

Each statement is marked **measured** (observed on the preview or in a local run), **tested** (covered by the test
suite), **simulated** (the consumption benchmark) or **hypothesis** (needs Cloudflare metrics or a deployment to settle).

### 6.1 Memory, CPU and restarts

Measured locally with the real classes under Node 22 (not workerd: V8 pointer compression there may make the real
figures lower; scheduler maps were not measured):

| Structure | Retained | Note |
| --- | --- | --- |
| Price samples, 275 tokens at 55 s | 30.8 MB | about 74 bytes a sample |
| Price samples, realistic mix (275 + 200 at 5 min + 3,000 at 30 min) | 46.2 MB | every scheduled token is sampled |
| Underlying minute bars, 120 symbols x 960 | 17.1 MB | about 160 bytes a bar |
| Pool maps, 1,900 pools | 16.6 MB (18.5 during a pass) | plus about 49 MB of short-lived garbage per 30 s publish |
| Market Activity state | 3.3 MB | |
| Constructor seed from `price_series` (275 rows) | 22.6 MB transient, 30 ms | 23-53 MB transient in the larger mixes |

- Realistic steady state is about 85 MB, two thirds of the 128 MB limit; the worst case as specified is about 160 MB.
  The restart seed and the publish garbage come on top for a moment. So memory pressure is **plausible but not
  proven**: the pool maps are not duplicated four times as first suspected (`view` exists only with on-chain windows,
  `staging` only during a pass).
- The cause of the observed restarts is a **hypothesis** until the Cloudflare logs and the memory percentiles of the
  Durable Object are read (section 4). No change to these structures is proposed before that.
- If the metrics confirm pressure, the smallest change is to keep samples in typed arrays (about 16 bytes a sample
  instead of 74, same values, same accuracy); the constructor load would shrink with it.
- Subrequests and slow jobs: from source, a tick lasts as long as its slowest job and D1 reads have no time limit; the
  history pass can issue up to about 1,870 requests in five minutes. Whether Cloudflare counts those against one
  invocation is a **hypothesis**: the log search for `Too many subrequests` settles it.

### 6.2 Asset list response time

Measured against the preview from a US-East container (Worker ran at IAD, D1 is in western Europe), 10 December:

| Request | Time |
| --- | --- |
| `/api/config` | 0.18-0.40 s |
| `/api/filters` | 0.25-0.30 s |
| `/api/assets?search=` with no match | 0.38-0.52 s |
| `/api/assets?search=SPYx` (one or two assets) | 0.64-1.3 s |
| `/api/assets?limit=50` | 1.2-2.4 s (715 kB, 59 kB compressed) |
| `/api/assets?limit=1` | not faster than `limit=50` |
| asset detail / pools / activity | 0.55-0.60 / 0.54-0.75 / 0.26-0.36 s |

- **Measured conclusion:** the time is not the size of the response nor the first database query (an empty search is
  fast, one row is as slow as fifty). It is the number of sequential backend round trips of one request: the matching
  query, a live read, the pool rows in sequential chunks of 45, a second live read, sometimes a trends query: five to
  six, each crossing the Atlantic from a non-European visitor.
- **Built and tested (not deployed):** `src/worker/api/short-cache.ts` and `live-view.ts`.
  - The matched assets of a filter and each asset's pool rows are reused for 15 s inside one isolate, identical loads
    in flight shared. Both are structure written by background jobs (discovery every 15 minutes, stored state every
    minute). **Every price, volume, LP Score, premium/discount and pool figure still comes from the live service on
    every request**, so the refresh targets are unchanged.
  - Pool-row chunks are read in parallel.
  - `/api/assets` answers with a `Server-Timing` header (`db_match`, `live_headline`, `db_pools`, `live_page`,
    `db_trends`, `total`), so after the next deployment the stage times are measured, not inferred.
  - Bounded: 200 filters and 4,000 assets at most, oldest dropped; a failed read is not kept. Tests:
    `tests/short-cache.test.ts`.
- **Expected effect (hypothesis until deployed):** a warm request drops from five or six round trips to two live
  reads, both inside the Worker's own region. Whether that reaches 500 ms depends on where the Durable Object lives
  relative to the visitor.
- **Market Intelligence is not affected:** the activity route does not use this cache, and opened-panel priority is
  recorded by that route on every poll.
- **Open, needs a decision or a fact from Cloudflare:**
  - The preview runs with `EDGE_CACHE=off`. With it on, the list is served from the edge for 5 s (`EDGE_TTL.live`).
    Whether the Cache API stores anything on a `workers.dev` hostname is unverified (the documentation could not be
    read from this environment); a check after a deployment is one request: the second response within 5 s should
    carry `x-solume-cache: hit`.
  - Smart Placement would run the Worker next to D1 and the Durable Object. Hypothesis only; it changes the wrangler
    configuration, so it is listed for approval rather than done.
  - Not done on purpose: trimming the response (the universe maps are used by the page) and merging the two live reads
    (a larger change to the ranking path; to be judged from the `Server-Timing` figures).

### 6.3 Budget: counter above the pace line (implemented and tested, commit `3b7f79a`)

- When the counter is found at least 1 % of the cap (20 calls minimum) above the released line, the pace is measured
  from that point: the remaining cap over the remaining day, with the same lead. At most three times a day, stored
  with the counter. The daily cap, the plan cap, the lane ceilings and reserves are checked as before, in absolute
  terms.
- **Tested** (`tests/coingecko-pace-inherit.test.ts`, 11 cases): deployment at 11:47 onto 11,000 used calls collects
  at once and ends the day under 18,000; restart keeps the same base; rollback and return; cap reductions of 3 % and
  20 %; a trading surge (no re-base, prices never held); a slowly creeping counter under a tiny cap (no re-base).
- **Simulated** (benchmark re-run on the new code): ordinary days are unchanged: weekday 13,647 calls, with three
  restarts 14,342, the same as before the change.

### 6.4 Security (implemented and tested, commit `9444c15`)

- Rate limits and the opened-panel visitor key use the /64 network of an IPv6 address, not the single address.
- An unhandled error answers `Internal error` outside development; the text stays in the logs.
- RPC and HTTP error text has endpoint URLs reduced to scheme and host, and query strings removed, before it is logged
  or shown in diagnostics.

### 6.5 Live observations, 10 December

- 11:47-13:01 UTC (**measured**, public API, every five minutes): every asset priced by Jupiter with fallback reason
  `budget`; sampled panels `pending` / `allowance`; no errors; asset list 1.4-2.7 s.
- 13:06 UTC (**measured**): CoinGecko prices returned for 70 of 122 assets, earlier than the 15:20 the panels
  reported; panels still pending (they need a discovery pass first).
