# Preview release 3: the evening re-discovery stall in Market Intelligence

Prepared 13 December 2026, 00:15 UTC. **Nothing here is deployed.** The preview runs release 2 (`b231bf3`, Worker
version `b1149b01-50bd-4e8b-838c-b29dc159a075`, since 11 December 11:05 UTC). Production is untouched. Deployment
needs the owner's approval and uses the procedure of `docs/PREVIEW_DEPLOYMENT.md` unchanged.

Evidence labels: **measured** (preview, public API), **tested** (`npm run check`), **simulated** (day benchmark, real
code on a virtual clock), **inferred**.

## 1. What is fixed

Code commit `cb552eb`: 2 source files, +72 / -20 lines (`src/worker/live/market-activity.ts`,
`src/worker/providers/coingecko/budget.ts`). Tests and benchmark scenarios are in the same commit.

| | Before | After |
|---|---|---|
| Starting a pool-list re-discovery | Started when the discovery lane had room for one call, whatever the asset needs (up to five pages) | Starts only when the lane has room for all the pages the asset read last time. The check uses the same 85 % ceiling and 8 % reserve, tested as they will stand before the last page: stricter, never looser |
| The budget refuses a page half-way | Counted as a failure: pages already paid for thrown away, back-off of 1 minute doubling to 6 hours, then page 1 again | Not a failure and no back-off. The asset stays due and remembers the page it reached; the next attempt starts only with room for at least that many |
| A large asset first in line, short of room | Every smaller asset behind it took each call as it was released; the large one never completed | The others wait with it for at most 15 minutes (`discoveryHoldMs`); then one that fits goes ahead and the wait starts again |
| An asset that needs more pages than last time | Same loop as above | With room: read at once. Short of room: at most one attempt per extra page is spent for nothing, then it completes |
| Owner diagnostics | | One new counter, `discoveryRefusals` |

Unchanged: daily cap (18,000), plan cap, pacing, every lane ceiling and reserve, the 429 pause, every refresh interval
(opened panels 30 s, busy pools 150 s, quiet pools 20 min, re-discovery 6 h, early re-discovery from 15 min), page
limit, coverage target, DEX and pool coverage, LP Score, premium/discount, freshness thresholds, `EDGE_CACHE`,
Smart Placement, every binding, variable and secret. No UI, cache or route changes. No migration. The stored state
keeps its version; state written by release 2 is read as is (the page count is estimated from the pools found), and
release 2 reads state written by this release (it ignores the one extra field), so a rollback needs no clean-up.

## 2. Evidence

### The problem (measured)

| | Fri 11 Dec | Sat 12 Dec |
|---|---|---|
| Re-discovery runs freely until | about 19:00 UTC | 18:02:55 UTC |
| Evening re-discoveries after that | 54 | 43, after about two silent hours |
| ...of assets with more than 20 pools | 0 | 0 (before 18:03: 98 of 504) |
| Overdue pool lists, last sweep before midnight | 62, oldest 20.5 h | 33 (7 multi-page), oldest 11.8 h |
| Assets under 90 % pool coverage then | DJT 78 %, LLY 79 %, GOOGLx 80 %, OPENAI 81 %... | 17: SNDKx 29 %, TSLAx 54 %, NKE 59 %, NEURALINK 61 %, NFLX 71 %, DJT 77 %... |

**Midnight recovery, 13 December (measured):** 69 assets re-discovered between 00:00:03 and 00:02:46 UTC, 24 of them
multi-page. At the 00:07 sweep: 0 overdue (33 at 23:52), 3 assets under 90 % (SPCX 90 %, LLY 88 %, NEURALINK 64 %),
nothing pending or limited, no list error. The same as the night before (74 assets in 00:01-00:05). So the backlog
is a budget effect that ends when the counters restart, not lost state.

The owner's Observability check for 17:55-19:00 UTC on 12 December (no errors, no `activity.call_failed`, no confirmed
429) rules out a CoinGecko failure; a refusal by Solume's own budget is not logged as a failure.

### The correction (tested)

`npm run check` passes: 1,085 tests (1,077 before, 8 new), type-check, lint, production build, bundle check. The 8
new tests fail on the previous code and pass on this one:

1. Room for several calls: every limit tested as it will stand before the last call; one call is the rule as before.
2. Never more permissive for more calls than for fewer (400 generated budget states, all lanes), and a run it allows
   is then granted call by call.
3. A refusal between two pages: no failure counted, no back-off, **no call at all** while there is no room for the
   pages needed, then one complete run.
4. A re-discovery the lane cannot finish is not started; it completes in one run once it can.
5. Small assets behind a large one: nothing for the 15-minute hold, then one small asset (within a minute of the
   hold), then the large one whole in one run before a second small one; all discovered, nothing refused half-way.
6. An asset that grew from one page to three: three calls with room; with a short budget 1 + 2 + 3 calls (three for
   nothing), then no more.
7. The page count survives a restart, and state stored before the change is estimated correctly.
8. A real failure (HTTP 500) still backs off exactly as before; with no room at all no request is made.

### Old against new under the observed conditions (simulated)

`npm run bench:coingecko` (`VITE_BENCH_ONLY='evening:'`): the real schedule, provider, collector and budget on a
virtual clock, the deployment's universe (123 listed assets, about 27 needing more than one page), the passive
monitor running, Friday as a trading day with a restart at 11:05 and Saturday with the market shut. New pools appear
through the day (one per large asset every two hours with 2.2 % of its volume: an assumption sized to the erosion
measured on 11 December). The deployment's effective cap could not be read, so it is bracketed: at 18,000 the
simulated day never runs short, at 16,000 to 11,000 it does. Old = `b231bf3` source, new = `cb552eb`.

| Scenario | Total calls old → new | Discovery calls | Multi-page discoveries | Calls wasted on abandoned discoveries | Assets under 90 % coverage at 24:00 | Lowest coverage at 24:00 |
|---|---|---|---|---|---|---|
| Fri, cap 18,000 | 14,147 = 14,147 | 1,577 = 1,577 | 111 = 111 | 0 = 0 | 1 = 1 | 84.4 % = 84.4 % |
| Sat, cap 18,000 | 12,976 = 12,976 | 1,451 = 1,451 | 111 = 111 | 0 = 0 | 1 = 1 | 84.4 % = 84.4 % |
| Fri, cap 16,000 | 13,749 → 13,802 | 1,280 → 1,278 | 56 → 96 | 369 → 14 | 23 → 1 | 71.9 % → 87.5 % |
| Sat, cap 16,000 | 12,976 = 12,976 | 1,451 = 1,451 | 111 = 111 | 0 = 0 | 1 = 1 | 84.4 % = 84.4 % |
| Fri, cap 14,000 | 13,198 → 13,283 | 1,120 → 1,118 | 30 → 87 | 415 → 14 | 24 → 1 | 71.9 % → 87.5 % |
| Sat, cap 14,000 | 12,558 → 12,619 | 1,120 → 1,118 | 64 → 89 | 111 → 7 | 17 → 1 | 75.0 % → 87.5 % |
| Fri, cap 11,000 | 10,450 = 10,450 | 880 = 880 | 29 → 61 | 205 → 12 | 24 → 1 | 70.4 % → 85.9 % |
| Sat, cap 11,000 | 10,450 = 10,450 | 880 = 880 | 29 → 83 | 164 → 14 | 24 → 1 | 70.4 % → 84.4 % |

(The one asset under 90 % in every run is in the fixture: CoinGecko's pool list does not cover its volume.)

- **Where the budget is not short, nothing changes:** the 18,000-cap evening scenarios, Saturday at 16,000 and 8 of the 16
  existing regression scenarios give the same figures in every lane, call for call. The other 8 are days on which
  the simulated budget runs short; they change in the same direction as the table (for example "busy day + readers":
  multi-page discoveries 56 → 110, wasted calls 256 → 1, total calls 16,484 → 16,491).
- **The old code reproduces the fault:** in every short scenario it completes no multi-page discovery between 18:00
  and 24:00 (0 against 5 to 27 with the fix), as measured on both evenings.
- **Discovery consumption is not increased:** the lane makes the same number of calls or 2 fewer. It is bounded by
  the same 8 % reserve; the calls that were wasted now complete discoveries.
- **Total consumption:** equal, or up to 0.6 % higher (53 to 85 calls a day) in the 14,000 and 16,000 scenarios,
  always under the unchanged cap. That difference is not discovery: pools the completed discoveries find are then
  refreshed like any other tracked pool.
- **Other lanes:** opened-panel figures unchanged where panels were simulated (99.3 % within 45 s before and after;
  heavy-reader scenarios within 0.2 points). Busy-pool age p95 within 0.1 minute of before in every scenario. Share of panels
  with a current 5-minute window: unchanged at 16,000 and above; 99.74 % → 99.46 % (Fri, 14,000).
- **One trade-off, in the two 11,000 scenarios only:** current 5-minute windows 72.7 % → 70.6 % (Fri) and 90.0 % →
  84.5 % (Sat). There the whole day is starved (pool refreshes held for 650 to 790 minutes in both old and new,
  which the preview has never shown: 0 limited readings measured), and the same number of refresh calls is spread
  over the additional pools the fix discovers. Completed discoveries on Saturday at 11,000 are also fewer in number
  (673 → 614) because the calls go to large assets (29 → 83 multi-page).

## 3. Existing functionality and refresh frequencies

- **Tested:** the full suite passes unchanged apart from the 8 added tests; no existing test was modified.
- **Simulated:** 8 regression scenarios identical; in the other 8 (budget short) the differences are those above.
- **Code review of the diff:** the only behaviour that changes is when a discovery starts and what a budget refusal
  does to it. Refresh scheduling, lanes other than discovery, panel responses and calculations are not touched.
  For a single call `allows(lane)` and `blocked(lane)` return exactly what they did (tested for every lane).

## 4. Remaining limitations

1. **Not proven on the deployment.** The cause is read from the code and reproduced in simulation; the budget
   counters of the preview could not be read. The first evening after deployment is the proof.
2. **A backlog can remain.** The fix does not give discovery more budget. If the evening reserve is smaller than the
   evening's demand, some lists still wait for midnight, oldest first and large assets included, instead of only
   small ones getting through. In the simulations coverage held at 84 % or above; I cannot promise that figure for
   the deployment.
3. **Small assets can wait up to 15 minutes** behind a large one when the lane is short. Never longer.
4. **Not addressed (out of scope, measured):** the asset list fell from 128 to 123 on 12 December (RDDT, CRWV, ICE,
   DELL, HTZ left it); BLK's first opened-panel refresh took about 90 s at 14:26 UTC on 12 December; single rounds
   with all prices from Jupiter (07:23 UTC 12 December). None is caused or changed by this release.

## 5. Deployment blockers

None found. `npm run check` and `npm run preview:dry-run` pass in this checkout ("Dry run passed. Nothing was
uploaded."); the dry run lists the same bindings and variables as release 2. I could not run `preview:verify-live`
(it needs the Cloudflare login); it is part of the commands below.

## 6. Commands (preview only)

Deploy the head of `claude/funny-newton-g217q4` (the commit named in the report that accompanies this document; it
contains code commit `cb552eb` plus documents).

```powershell
$dir = "$env:USERPROFILE\solume-preview-deploy"
Set-Location $dir
git fetch origin claude/funny-newton-g217q4
git checkout --detach origin/claude/funny-newton-g217q4
git log -1 --format="%h %s"          # must be the commit in the report
git merge-base --is-ancestor cb552eb HEAD; $LASTEXITCODE   # 0
npm ci

npx wrangler deployments list --name solume-preview      # current version should be b1149b01-…
npx wrangler versions view b1149b01-50bd-4e8b-838c-b29dc159a075 --name solume-preview --json | Out-File -Encoding utf8 live-version.json
npm run preview:verify-live -- live-version.json
npm run preview:dry-run

npm run preview:deploy -- --confirm=solume-preview
npx wrangler deployments list --name solume-preview      # note the new version id
```

Roll back:

```powershell
npx wrangler rollback b1149b01-50bd-4e8b-838c-b29dc159a075 --name solume-preview
```

Timing: any time. A deployment restarts the Durable Object, which restores its stored state and budget counters as
release 2 did on 11 December. Deploying before about 17:00 UTC lets the same day's evening serve as the proof.

## 7. After deployment

The passive monitor and the two-hourly review continue unchanged. Success: multi-page assets among the evening
re-discoveries, no asset's pool list older than a few hours past its 6-hour refresh, coverage of the large assets
not eroding through the evening, and no change in opened-panel refresh, list errors or stale panels. Roll back if
panels become pending, stale or limited where they were not, if discovery stops for assets that completed before,
or if daily consumption rises materially.

## 8. Recommendation

**Go**, for the preview. The change is small, confined to discovery, strictly inside the existing budget rules, fully
reversible in seconds, and in every tested and simulated case it is equal to or better than release 2 on completed
discoveries and coverage, with the one stated trade-off in a starvation scenario the preview has not shown. The
alternative is to leave release 2, which is stable and whose evening erosion clears by itself at midnight UTC.
