# Solume for the Solana Breakpoint badge

A handheld view of [solume.fun](https://solume.fun) for the Breakpoint 2026 badge (320 × 240 screen, D-pad, SELECT,
CANCEL): the verified tokenized stocks and RWAs Solume lists, their price, change and token volume, the SOL and USDC LP
Scores of their Meteora pools (DLMM, DLMM Pro, DAMM v2), and each pool's volume, LP fees, liquidity, bin step and fee
rate — in all six timeframes, in USD or SOL, with QR codes to the token's GMGN chart and the exact pool on Meteora.

It is a Lua app for stock Solana OS (the badge's own `ui`, `http`, `timer`, `storage` modules; no firmware change), and
it reads one small, read-only API on Solume: `GET /api/badge/v1/…`.

```
badge/
  app/            the app as the App Store takes it
    main.lua        starts the app
    app.json        the manifest (id "solume", permission http, host solume.fun)
    lib/api.lua       the API, its fields, the freshness rules, the QR links
    lib/fmt.lua       figures as text (as solume.fun writes them), and how wide text is
    lib/theme.lua     colours and the screen grid
    lib/kit.lua       header, toolbar chips, table text, selection bar, key hints
    lib/app.lua       settings, the screen stack, the refresh cycle, cells per state
    lib/markets.lua   the list            lib/asset.lua   an asset and its pools
    lib/pool.lua      a pool              lib/qr.lua      a QR code
    lib/menu.lua      timeframe and sort (the badge's list widget)
  tests/          the app's tests: real Lua on a stand-in badge (see "Tests")
  scripts/        build-zip.mjs, preview.mjs, format-vectors.mjs
  dist/           build output (not committed): the upload ZIP, the screen preview
```

The API side lives with the rest of the Worker: `src/shared/badge.ts` (the wire format), `src/worker/api/badge.ts`
(the two routes), `src/worker/api/badge-auth.ts` (per-badge rate limiting), `tests/badge-api.test.ts`.

## Screens and keys

| Screen | Shows | Keys |
|---|---|---|
| **Markets** | Eight assets a page: symbol, price, change, the sort's volume column, LP Score SOL / USDC | UP / DOWN row · LEFT / RIGHT page · SELECT open · UP from the first row: toolbar · CANCEL exit |
| **Asset** | Price, change, token volume, LP Score SOL / USDC; its Meteora pools, five a page: kind, quote, bin step / tick spacing, fee, volume, LP fees, LP Score | UP / DOWN pool · LEFT / RIGHT page · SELECT open · CANCEL back |
| **Pool** | Volume, LP fees, liquidity, LP Score, Vol/TVL, fee rate, bin step / tick spacing, how current it is, why there is no score | LEFT / RIGHT chip · SELECT use · CANCEL back |
| **QR** | A 180 px code: `gmgn.ai/sol/token/<mint>` or `app.meteora.ag/{dlmm,dlmm-pro,dammv2}/<pool>` | CANCEL back |
| **Menus** | Timeframe (5M, 15M, 30M, 1H, 6H, 24H) and sort (token volume; LP Score, pool volume, Vol/TVL — each for SOL and for USDC pools) | UP / DOWN · SELECT choose · CANCEL back |

Every data screen has a toolbar of chips: timeframe, (sort,) USD / SOL, (QR,) REFRESH. Timeframe, sort and currency are
kept on the badge across launches.

**Freshness is Solume's own.** The status pill reads `LIVE 23s` while every pool value on screen is within 60 s,
`STALE 2m` while a refresh is late, and the failure (`OFFLINE`, `TIMEOUT`, `PAUSED`, …) while requests fail. Values are
refreshed every 30 s and on demand; between refreshes they age on the badge. A value kept from a late refresh is drawn
amber; pool figures and scores older than 15 minutes are withdrawn (`--`), structure (kind, step, fee) stays. `...` is
"not fetched / not ranked yet" (a token still refreshing, LP Scores warming up, a 15M / 30M change without enough price
history); `n/a` is "the source has no such figure at this timeframe" (token volume at 15M / 30M). Nothing is estimated
on the badge. In SOL, figures are the SOL equivalent at the one SOL/USD reference of the data on screen; when that
reference is missing or overdue the app shows USD and the chip reads `USD!`.

## The API

```
GET https://solume.fun/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8
GET https://solume.fun/api/badge/v1/assets/<mint>?tf=1h&o=0&n=5[&pool=<address>]
```

`tf` 5m | 15m | 30m | 1h | 6h | 24h · `s` vol | lps | lpu | pvs | pvu | vts | vtu · `o` offset · `n` rows (≤ 12 assets,
≤ 10 pools). Answers are positional arrays under 3 KB (a badge receives about 3.5 KB), with one clock value (`t`, unix
seconds) and every other time as an age in seconds — the badge's Lua has 32-bit integers and 32-bit floats. The fields
are documented in `src/shared/badge.ts`; a change of meaning is a new version (`v2` beside `v1`).

The routes project the web API's own functions (`listAssetsLive`, `assetItemLive`, `assetPoolsLive`), so the order,
figures, freshness and LP Scores are the site's; a request reads the live service's cache only — no upstream call, no
D1 write — and nothing from the underlying-market layer is in an answer. They sit behind the same maintenance switch,
edge cache (5 s) and rate limits as the public routes. A badge reaches Solume through the badge server, so a request
that server signed is counted **per badge** rather than per IP; anything else is counted per IP as before.

## Tests

```bash
npm run test:badge      # the app: 67 tests, real Lua on a stand-in badge (Node 22+)
npm test                # the Worker, including tests/badge-api.test.ts and tests/badge-format.test.ts
npm run check           # everything CI runs
```

`npm run test:badge` runs the app's own Lua (wasmoon: Lua 5.4 in WebAssembly) on `tests/sim/host.lua`, a stand-in
for the Solana OS host that draws nothing but records what the app shows and asks for — and enforces what the badge
enforces: the sandbox (no `io` / `os` / `load`, no stray globals), 200 000 VM instructions per callback, 128 UI objects,
200 bytes per label, 8 timers, 60 requests a minute, https to the manifest's hosts only, JSON numbers as 32-bit integers
and floats. On top of it:

- `app.test.mjs` — every screen and key, the 30 s refresh, paging, menus, USD / SOL, stale / withdrawn / warming states,
  every way a request can fail, a layout check on every screen (text inside its column and the screen, nothing
  overlapping, only characters the badge's fonts have), and random key presses against random answers.
- `api.test.mjs`, `fmt.test.mjs` — the API read into fields; figures written exactly as the site writes them.
- `package.test.mjs` — the manifest, the package limits, Lua 5.5 rules (the tests run 5.4), the ZIP.
- `fonts.test.mjs` — the width estimates against the firmware's real font tables; needs a checkout:
  `SOLANA_OS_DIR=/path/to/solana-os npm run test:badge` (skipped otherwise).

Three files tie the app to the API and the site, so that none can change alone:
`tests/fixtures/badge-markets-v1.json` and `badge-asset-v1.json` are what the real routes answer for a seeded scenario
(`tests/badge-api.test.ts` fails if they differ) and what the app is tested against; `badge-format-vectors.json` is
what the site's formatters write (`tests/badge-format.test.ts`), which `fmt.lua` must reproduce
(`npm run badge:vectors` regenerates it).

What these tests are not: the badge. The stand-in has no LVGL and no radio; fonts, the native list and the QR renderer
are the firmware's. That part is the emulator's and a real badge's (below).

`npm run badge:preview` writes `badge/dist/preview.html`: every screen drawn from what the app asks the badge to draw
(positions, sizes, colours, text exact; fonts approximate) — a quick look at the layout without a badge.

## Build the upload

```bash
npm run badge:zip       # badge/dist/solume-badge-<version>.zip
```

`main.lua`, `app.json` and `lib/` at the root of the archive, LF line endings, reproducible (the same sources give the
same bytes; the SHA-256 is printed).

## Install and test on a badge

The app calls `https://solume.fun/api/badge/v1/…`, so **the API has to be deployed first** (`npm run deploy`, from the
branch that has it). Until then the app starts and reads `MISSING — Solume has no such page (HTTP 404)`.

1. **Deploy the API** and check it: `curl "https://solume.fun/api/badge/v1/markets?n=2"`.
2. Open <https://solana.com/breakpoint/badge/apps/submit>, signed in, with X linked to the account (the badge server
   only makes `http` requests for a draft whose author has X linked).
3. Drop `badge/dist/solume-badge-1.0.0.zip` (or the `badge/app` folder) on the page. The form fills in from
   `app.json`; check the host `solume.fun` and the permission `http`.
4. **Try in emulator** — the app runs in the page on an emulated badge with a test run of the draft (its requests go
   through the badge server like a real badge's). `print()` output and errors show below it.
5. **Run on badge** — desktop Chrome or Edge, the badge on USB-C with a microSD card and Wi-Fi joined (Solana OS 0.5.3
   or later for QR codes; the app targets 2.x). It copies the files, starts the app and shows the badge's console.
6. Walk through `Things to check on a badge` below. **Publish** only after that — it puts the app in the store.

### Things to check on a badge (not covered by the tests)

- The list answers `LIVE`: the badge server reaches `solume.fun`. `BLOCKED` or `ERROR — cannot read` here means a
  firewall in front of Solume (Bot Fight Mode, a WAF rule) answered the badge server with a challenge.
- Text: nothing wrapped onto a second line, nothing cut; the selected row and focused chip are obvious.
- Each QR code scans from a phone and opens the right page: GMGN token chart; Meteora DLMM, DLMM Pro, DAMM v2 pool.
- The native menus (timeframe, sort): the current choice is highlighted; SELECT applies; CANCEL leaves.
- 10 minutes on the list: it keeps refreshing (the age restarts every 30 s); turn Wi-Fi off and on: `OFFLINE`, then back.
- Both badge themes (dark and light): the app keeps Solume's navy in both; only the native menus follow the theme.

## Releasing a new version

Bump `version` in `app/app.json`, `npm run check`, `npm run badge:zip`, upload it on the app's page. A change to the
API that the published app would read differently is a new API version, not an edit of `v1`: badges keep the app they
installed until they update.
