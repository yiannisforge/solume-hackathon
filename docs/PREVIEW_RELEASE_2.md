# Preview release candidate: changes since the deployed commit `abf838c`

Prepared 10 December 2026, 17:30 UTC. **Nothing here is deployed.** The preview runs `abf838c` (Worker version
`0fdda23a-4eb1-42b3-8cf5-9ba4c06cc9f7`, since 11:47 UTC). Production is untouched. Deployment needs approval and uses
the procedure of `docs/PREVIEW_DEPLOYMENT.md` unchanged (`npm run preview:deploy -- --confirm=solume-preview`); no
configuration, binding, secret or migration changes are part of this release. Rollback target after the release:
version `0fdda23a-4eb1-42b3-8cf5-9ba4c06cc9f7`.

Evidence labels: **measured** (preview or local run), **tested** (in `npm run check`, 1,077 tests passing),
**simulated** (day benchmark on a virtual clock), **estimate**.

## 1. What changes in the Worker (10 source files, +375 / -48 lines)

| Area | Change | Files |
| --- | --- | --- |
| Budget resilience | A counter found at least 1 % of the cap (20 calls minimum) above the pace line is taken as the new starting point; what is left of the cap is spread over what is left of the day. At most three times a day, stored with the counter. Daily cap, plan cap, lane ceilings and reserves unchanged and still absolute | `providers/coingecko/budget.ts` |
| Availability | Listed assets are handed to the collector by trading activity (1h, then 24h token volume), not by mint address | `live/market-activity.ts`, `live/durable.ts` |
| Performance | Asset list: matched assets per filter and pool rows per asset held 15 s in the isolate; pool-row chunks read side by side; the page read sent together with the headline read when the page is the expected one; `Server-Timing` header. Panel route: the symbol lookup held 60 s | `api/live-view.ts`, `api/short-cache.ts`, `api/app.ts` |
| Security | Rate limits and the opened-panel visitor key per client network (IPv6 /64); `Internal error` instead of exception text on every deployed environment; endpoint URLs and query strings removed from RPC / HTTP error text | `lib/client-network.ts`, `api/app.ts`, `api/market-activity.ts`, `lib/http.ts`, `onchain/rpc.ts` |

Not in the Worker: the monitor and cross-check scripts, the benchmark scenarios, tests and documents.
Unchanged on purpose: freshness thresholds, refresh intervals, LP Score and premium/discount calculations, DEX and pool
coverage, `EDGE_CACHE`, Smart Placement, the daily cap, every binding.

## 2. Verification before release

### Discovery order and starvation
- **Cause, measured on the preview:** discovery followed the mint alphabet; the `Xs…` mints (SPYx, NVDAx, CRCLx, QQQx,
  TSLAx among them) came last. 4 of 123 panels at 16:24 UTC, 31 at 16:40, 77 at 16:57, 104 at 17:11; 18 pending.
- **Tested:** the order function; discovery follows the order given; with 150 calls for a whole day, an order that
  is reshuffled every ten minutes and the busiest asset's search failing all day, every other asset (the quietest
  included) is discovered before midday and the failing one keeps being retried without holding anything back.
  Why it cannot starve: the order is only used among assets never discovered, each success leaves that set for good,
  a failing asset is skipped until its retry time, and re-discovery of known assets is by how overdue they are, not
  by volume.
- **Simulated:** a first start discovers all 118 listed assets with pools within 4 minutes (00:00 on an empty
  counter, and 11:47 on 11,000 inherited calls); the ten busiest after 2 minutes in activity order, 4 in mint order.

### Budget re-basing
- **Tested (14 cases, `tests/coingecko-pace-inherit.test.ts`):** deployment at 11:47 onto 11,000 calls (collection at
  once, prices never held, day ends under 18,000); restart (same base, no second lead); rollback and return (at most
  three re-bases); slow creep under a tiny cap (no re-base); surge (no re-base, prices never held); plan cap down 3 %
  (lower lanes pause) and 20 % (re-base inside the lower cap); plan cap not stored across a restart; a counter at or
  above the cap stays shut in every lane; lower lanes never allowed past their share of the whole cap after a
  re-base; one day combining inherited counter, restart, rollback with unpaced spending, return and a 10 % cap fall
  ends under the lower cap with the month's reserve intact.
- **Simulated:** all 25 day scenarios give the same call totals as before the change (weekday 13,647; busiest
  17,098).

### Caches: invalidation, bounds, concurrency, snapshot consistency
- What is held: structure only (which assets match a filter; an asset's pool rows; the last page's asset list; a
  symbol). Never a price, volume, score or pool figure: those are read from the live service on every request.
- Invalidation: by age only (15 s structure, 60 s page guess and symbol). The data behind it is written by
  background jobs at minute cadence or slower; a new listing or pool appears at most 15 s later than today.
- Bounds (**tested**): 200 filters and 20,000 asset rows; 4,000 assets and 20,000 pool rows; 400 page guesses;
  4,000 symbols. Oldest dropped first, expired entries dropped on every insert, a value larger than the bound is
  answered but not kept, failed reads and unknown mints are never kept. 430 distinct requests over the whole
  catalogue stay inside the bounds. This bound was added during this review: the first version limited entries, not
  rows.
- Concurrency (**tested**): identical requests in flight share one read; twelve concurrent requests give twelve
  identical answers from one stored match.
- Snapshot consistency: the page read sent ahead is used only if the ranking names exactly its assets and it passes
  the same `sameSnapshot` check the sequential reads pass; otherwise the page is read again as before (**tested**,
  including a ranking change: three live reads instead of two, new order shown).
- Exhaustion protections: the list route never registers an opened panel; the panel route still calls the collector
  on every request with the visitor's network key; nothing per visitor is cached.

### Ranking, filtering, sorting, pagination and figures unchanged
- **Tested (`tests/asset-list-equivalence.test.ts`, 77 requests on a frozen clock):** every sort field in both
  directions, venue sorts, all five timeframes, pagination including past the end, type / issuer / DEX / quote /
  status / search / fee / minimum-fee / new filters, `markets=all`. Each is answered by the path without caches (the
  deployed behaviour), cold, warm and warm again: the four JSON bodies are identical character for character.

### Security
- **Tested (`tests/security-hardening.test.ts`):** IPv4, IPv4-mapped and IPv6 keys; query strings and RPC keys in
  URL paths absent from error text and diagnostics. The generic 500 text applies to every environment but
  development.
- Not changed (audit S3, S4): the manual refresh header can bypass the edge cache within the per-network limit
  (production only, low); owner routes rely on the token's length.

### Monitoring is passive
- **Tested and simulated:** asking each asset in one burst per round costs no call and changes no order (13,597
  calls a day with and without the monitor). The script enforces it (no second request for an asset within 100 s).
  The only active test is `--watch` (two opened panels for six minutes, about 30 calls, five times a day).
- The first monitor versions (12:04-16:55 UTC on 10 December) did open panels: a few hundred calls (**estimate**).

### Freshness comparison
- Thresholds unchanged.
- **Same-family check (GeckoTerminal is CoinGecko's own on-chain data, fetched independently and timestamped by
  us):** `scripts/freshness-crosscheck.mjs`. It tells whether the collector's copy lags its own source. Not run: the
  session's permission rules refused it twice; ready for the owner's machine.
- **Independent provider (Jupiter):** the monitor now records, for the fixed set every five minutes, Jupiter's
  token-level 5M volume (with Jupiter's timestamp) next to the panel's CoinGecko 5M total and freshness state.
  Definitions differ (all venues and routes against tracked pools), so it shows direction and gross disagreement,
  not equality. Results accumulate overnight and during Friday's session.
- **Measured so far (before / after a forced full refresh, four assets):** two exact, one quiet asset missing a
  $213 trade of the last four minutes, one busy asset 70 % higher after refresh, all four marked current within the
  definition.

## 3. Benefits

| Benefit | Evidence |
| --- | --- |
| A deployment or restart onto a used counter no longer holds every lane for hours | tested; simulated: full catalogue in 4 minutes against 5.5 hours and counting on 10 December (measured) |
| The assets people open first are collected first after a start | tested; simulated: 2 minutes for the ten busiest |
| Asset list: 3 database reads and 2 sequential live reads become 0 and 2 parallel when warm | measured locally (calls). Response time after release: **estimate** 0.4-0.8 s warm against 1.2-3.7 s measured today; `Server-Timing` will give the real split |
| Panel poll: one database read a minute per asset instead of one per poll | by construction; time saved not measured |
| IPv6 rotation no longer multiplies rate limits or opened panels | tested |
| No internal error text or RPC key reaches a visitor or a log | tested |

## 4. Outstanding limitations

1. Response-time gains are not measured until deployed; sub-500 ms warm is not assured from every region.
2. The caches are per isolate: a visitor routed to a cold isolate pays the full path once per 15 s.
3. The first request of a page (or after its ranking changes) is not sent ahead.
4. Memory: about 85 MB steady in the Durable Object measured locally (two thirds of the limit); restart causes
   unconfirmed; price-sample compaction not done, pending Cloudflare metrics.
5. Real API consumption on the preview is unknown without the owner diagnostics; all consumption figures are
   simulated.
6. Durable Object: a tick is as long as its slowest job, D1 reads have no time limit, the constructor loads the
   whole `price_series` table (audit section 2): unchanged in this release.
7. `fresh` for 5M tolerates figures up to five minutes old on panels nobody has open (by definition; unchanged).
8. Rolling back to `0fdda23a` after this release returns the pace without re-base: a used counter would again hold
   the lanes until the line catches up. Rolling back early in the UTC day avoids it.

## 5. Release conditions for Friday

- Overnight: the deployed version keeps the catalogue available across midnight (monitor running, passive).
- Allowance: a deployment early in the UTC day starts near the pace line; with the re-base a later one is safe too.
  The actual counter can only be read from the owner diagnostics.
- After deployment (same day): `Server-Timing` on `/api/assets`; catalogue sweep until 123 of 123; opened-panel
  test; pending reasons; list answers compared before and after for the same request.

## 6. Frozen (10 December 2026, 17:40 UTC)

The release candidate is commit **`b231bf3`**. From here only documents and monitoring records are committed; the
check that nothing else moved is `git diff --stat b231bf3 HEAD -- src package.json package-lock.json wrangler.jsonc
wrangler.preview.jsonc scripts/preview.mjs` printing nothing.

## 7. The two security findings accepted for the hackathon

**S3: `x-solume-refresh: 1` bypasses and rewrites the shared edge-cache entry.**
- On the preview it does not exist: `EDGE_CACHE` is off and Cloudflare's Cache API has no effect on a `workers.dev`
  host, so every request is already answered without a cache.
- Where the cache is on (a custom domain), the header makes a request cost what every request costs on the preview
  today: reads of what the live service holds in memory and of D1, never an upstream call, never a CoinGecko credit.
  The entry it rewrites is the correct current answer, valid for 5 seconds; it cannot place wrong content.
- It is bounded by the same rate limits as any request (300 a minute, 120 for asset routes), which this release keys
  per network, closing the IPv6 rotation that would have multiplied them.
- Removing it would remove the manual refresh the interface offers. Accepting it costs nothing on the judged host.

**S4: owner routes are protected by a bearer token alone.**
- What is in place: constant-time comparison, 404 when no token is configured, every owner path covered and never
  cached, 30 requests a minute per network on those routes (per /64 with this release), generic error text.
- What it rests on: the token's length. At 30 guesses a minute per network, a random token of 32 characters or more
  is out of reach by many orders of magnitude; a short or guessable one is not.
- What the routes expose if it were guessed: diagnostics and maintenance of the preview (read-mostly); no wallet, no
  user data, no payment. The secret itself is never returned by any route.
- Acceptance condition, for the owner to check privately (no rotation is proposed here): the preview's `ADMIN_TOKEN`
  is random and at least 32 characters. If it is, a second factor or an allow-list would add complexity without a
  realistic gain before the deadline.
