# Proposal: the evening re-discovery stall (not implemented)

Status: approved for implementation on 12 December 2026 and implemented in commit `cb552eb` (see
`docs/PREVIEW_RELEASE_3.md` for the tests, the benchmark and the deployment commands). Not deployed. Preview release 2
(`b231bf3`, version `b1149b01`) is unchanged. Written 12 December 2026, about 23:00 UTC.

## 1. What is measured

From the passive monitor (public API, catalogue sweep every 15 minutes). "Discovery" = an asset's pool list was
re-read (its `discoveredAt` changed).

| | 11 Dec (Fri) | 12 Dec (Sat) |
|---|---|---|
| Re-discovery runs freely until | about 19:00 UTC | 18:02:55 UTC |
| Then no discovery at all for | not resolved | about 2 hours (18:03-20:xx) |
| Discoveries in the evening after that | 54 | 43 (4, 23 and 16 in the hours from 20:00, 21:00 and 22:00) |
| ...of assets with more than 20 pools (more than one page) | **0** | **0** |
| Overdue assets (older than 6.25 h) late evening | 62 at 23:51, oldest 20.5 h | 24 at 22:11, oldest 10.1 h |
| Multi-page assets overdue late evening | 22 (ANT, SPCX, GOOGLx, NVDAx, TSLAx, QQQx...) | RBLX, GLDx, METAx so far |
| Cleared after midnight UTC | yes, 74 assets in 00:01-00:05 | to be measured |

- Before 18:03 on 12 December, 98 of 504 observed discoveries (19 %) were of multi-page assets. After it, 0 of 43.
  On 11 December evening, 0 of 54. Small assets get through in the evening; assets needing more than one page never do.
- About 21 of the 123 assets have more than 20 tracked pools. One full round is at least about 170 calls (estimate
  from tracked pools; a lower bound).
- Panels stayed ok and current throughout. The effect is on pool coverage (12 Dec 22:11: TSLAx 53 %, NEURALINK 61 %,
  NFLX 76 %; 11 Dec 23:51: DJT 78 %, LLY 79 %, GOOGLx 80 %).
- The owner's check of Cloudflare Observability for 17:55-19:00 UTC on 12 December: no errors, no
  `activity.call_failed`, no confirmed 429. That rules out a CoinGecko failure or rate limit and is what a refusal by
  Solume's own budget looks like (those refusals are not logged as failures).

## 2. Cause

Read from the deployed source; the budget counters themselves were not available (no admin token), so the numbers
behind it are inferred.

1. `budget.ts`, `blocked('discovery')`: discovery may start a call while the day's spend is under 85 % of what the
   pace has released, **or** while discovery itself has spent less than 8 % of what has been released (its reserve).
2. During the day the first rule holds and discovery spends freely, well past its 8 %. In the evening the total
   spend passes 85 % of the released line. Discovery is then held until the 8 % reserve line has grown past what
   discovery already spent (the two silent hours), and after that it may make a call only each time the reserve
   line moves up by one call: a trickle.
3. `market-activity.ts`, `discover()`: an asset's pages are fetched one call at a time, each asking the budget
   again. In the trickle, page 1 is allowed and page 2 is refused. The `catch` treats that refusal like a provider
   failure: the page already paid for is thrown away, `discoveryFailures` goes up and the next attempt is pushed
   back (1 minute, doubling, up to 6 hours). The next attempt does the same. A multi-page asset therefore cannot
   complete in the evening, and each attempt spends one credit for nothing. (`refresh()` in the same file already
   treats a budget refusal differently from a failure; `discover()` does not.)
4. At 00:00 UTC the counters start again with a tenth of the day spendable, so everything overdue runs at once.

Points 1, 3 and 4 are the code as written. Point 2 is the inference; the measured pattern (free, then silent, then
a trickle of single-page assets only, then cleared at midnight) is what it predicts.

## 3. Proposed correction (minimal, two parts)

**A. A budget refusal is not a discovery failure.** In `discover()`, when the error is a `CallBudgetError`: do not
count a failure and do not push `nextDiscoveryAt` back. The asset stays due and is taken again as soon as the lane
allows. Same rule `refresh()` already follows.

**B. Do not start a discovery the lane cannot finish.** Before starting, ask the budget whether the discovery lane
has room for the number of pages the asset needed last time (1 to 5; 1 for an asset never discovered), not just for
one call. If not, the discovery lane waits; it does not skip ahead to a smaller asset. This is a stricter start
condition, checked against the same 85 % and 8 % rules.

Size: one small method on `CallBudget` (room for n calls in a lane), about 20 lines in `market-activity.ts`, and
unit tests for both. No constant changes.

## 4. What it does and does not change

| | Effect |
|---|---|
| CoinGecko calls per day | Not increased. Discovery is still bounded by the same ceiling and reserve; the credits now spent on abandoned page-1 calls become useful. |
| Daily cap, plan cap, pacing, lane ceilings and reserves, 429 pause | Unchanged. Part B is a stricter check, not a looser one. |
| Opened-panel 30-second refresh, busy-pool and price refresh | Unchanged: other lanes are not touched and discovery gets no extra allowance. |
| DEX and pool coverage, page limit, coverage target | Unchanged. |
| LP Score, premium/discount, freshness thresholds | Unchanged. |
| Order of re-discovery | Unchanged (never discovered first, then longest overdue), except that small assets no longer overtake a large one that is waiting for room. |

## 5. What I expect, and what I cannot promise

- Expected: large assets complete in the evening in their turn, so the coverage erosion on the busiest assets
  (the part that affects accuracy) stops being systematic.
- Not established: whether the evening trickle is large enough to clear the whole 18:00 round before midnight. That
  depends on the effective daily cap and the lane counters, which I could not read. If a backlog remains after A and
  B, it would be smaller and oldest-first, and the next question would be the size of the discovery reserve. I am
  not proposing to change that without the counters.
- Risk: with B, if the asset at the head of the queue needs 5 pages, small assets behind it wait until it has room
  (estimated minutes, from the measured evening rate of 16-23 calls an hour). They no longer jump ahead.

## 6. If approved

Implement A and B with tests on the working branch, run the existing test suite, and hand over for the owner to
deploy to the preview only. Validation: the same passive monitor across one evening and one midnight; success is
multi-page assets among the evening discoveries and no asset left overdue for more than a few hours. Rollback
target: the current version `b1149b01`.
