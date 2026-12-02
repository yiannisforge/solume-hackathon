# Solume for the Solana Breakpoint badge

A handheld view of [solume.fun](https://solume.fun) for the Breakpoint 2026 badge (320 × 240 screen, D-pad, SELECT,
CANCEL): the verified tokenized stocks and RWAs Solume lists, their price, change and token volume, the SOL and USDC LP
Scores of their Meteora pools (DLMM, DLMM Pro, DAMM v2), and each pool's volume, LP fees, liquidity, bin step and fee
rate — in all six timeframes, in USD or SOL, with QR codes to the token's GMGN chart and the exact pool on Meteora.

It is a Lua app for stock Solana OS (the badge's own `ui`, `http`, `timer`, `storage` modules; no firmware change), and
it reads one small, read-only API on Solume: `GET /api/badge/v1/…`.

**Solana OS.** Validated against Solana OS 2.5.1 (solana-os commit `f18d4d7`): its API reference, its implementation
(`main/lua/`), and the official emulator, which is that firmware built for the browser (`npm run badge:emulator`). It
needs Solana OS 2.0.0 or later: the app takes about 230 KB of Lua memory, and a badge below 2.0.0 gives an app 96 KB.

```
badge/
  app/            the app as the App Store takes it
    main.lua        starts the app
    app.json        the manifest (id "solume", permission http, host solume.fun)
    art/            the splash's two pictures (PNG): the Solume symbol and wordmark
    lib/splash.lua    the splash
    lib/api.lua       the API, its fields, the freshness rules, the QR links
    lib/fmt.lua       figures as text (as solume.fun writes them), and how wide text is
    lib/theme.lua     colours and the screen grid
    lib/kit.lua       header, toolbar chips, table text, selection bar, key hints
    lib/app.lua       settings, the screen stack, the refresh cycle, cells per state
    lib/markets.lua   the list            lib/asset.lua   an asset and its pools
    lib/pool.lua      a pool              lib/qr.lua      a QR code
    lib/menu.lua      timeframe and sort (the badge's list widget)
  tests/          the app's tests: real Lua on a stand-in badge (see "Tests")
    emulator/       what the emulator run puts beside the app (never in the upload)
  scripts/        build-zip.mjs, emulator.mjs, preview.mjs, splash-art.mjs, format-vectors.mjs
  dist/           build output (not committed): the upload ZIP, the emulator screenshots, the screen preview
  DEPLOY.md       going live, and going back
  TESTING.md      the draft, Try in emulator, Run on badge, and the checklist for a badge
```

The API side lives with the rest of the Worker: `src/shared/badge.ts` (the wire format), `src/worker/api/badge.ts`
(the two routes), `src/worker/api/badge-auth.ts` (per-badge rate limiting), `tests/badge-api.test.ts`,
`tests/badge-auth.test.ts`.

## Screens and keys

| Screen | Shows | Keys |
|---|---|---|
| **Splash** | The Solume symbol with the wordmark under it, for 1.5 s at launch | CANCEL exit (nothing else does anything yet) |
| **Markets** | Eight assets a page: symbol, price, change, the sort's volume column, LP Score SOL / USDC | UP / DOWN row · LEFT / RIGHT page · SELECT open · UP from the first row: toolbar · CANCEL exit |
| **Asset** | Price, change, token volume, LP Score SOL / USDC; its Meteora pools, five a page: kind, quote, bin step / tick spacing, fee, volume, LP fees, LP Score | UP / DOWN pool · LEFT / RIGHT page · SELECT open · CANCEL back |
| **Pool** | Volume, LP fees, liquidity, LP Score, Vol/TVL, fee rate, bin step / tick spacing, how current it is, why there is no score | LEFT / RIGHT chip · SELECT use · CANCEL back |
| **QR** | A 180 px code: `gmgn.ai/sol/token/<mint>` or `app.meteora.ag/{dlmm,dlmm-pro,dammv2}/<pool>` | CANCEL back |
| **Menus** | Timeframe (5M, 15M, 30M, 1H, 6H, 24H) and sort (token volume; LP Score, pool volume, Vol/TVL — each for SOL and for USDC pools) | UP / DOWN · SELECT choose · CANCEL back |

Every data screen has a toolbar of chips: timeframe, (sort,) USD / SOL, (QR,) REFRESH. Timeframe, sort and currency are
kept on the badge across launches.

**The splash.** Once a launch. The first Markets request goes out the moment the app starts — the one request Markets
would make on opening, made under the splash, not one more — so the list is usually there when the splash leaves by
itself (a timer; nothing blocks). If the answer is slow or fails, Markets opens on its own loading or error state as
always. The two pictures are the website's brand images (`public/brand/`, from the supplied originals in `brand-src/`),
resized only: `npm run badge:art` writes them. A badge draws a PNG pixel solid or not at all, so their soft edges are
blended over the app's navy beforehand; they are 96 × 96 and 129 × 30 pixels, palette PNGs, 6.4 KB together. Should a
picture not load, the name is written instead and the app starts all the same.

**Freshness is Solume's own.** The status pill reads `LIVE 23s` while every pool value on screen is within 60 s,
`STALE 2m` while a refresh is late, and the failure (`OFFLINE`, `TIMEOUT`, `PAUSED`, …) while requests fail. Values are
refreshed every 30 s and on demand; between refreshes they age on the badge. A value kept from a late refresh is drawn
amber; pool figures and scores older than 15 minutes are withdrawn (`--`), structure (kind, step, fee) stays. `...` is
"not fetched / not ranked yet" (a token still refreshing, LP Scores warming up, a 15M / 30M change without enough price
history); `n/a` is "the source has no such figure at this timeframe" (token volume at 15M / 30M). Nothing is estimated
on the badge. In SOL, figures are the SOL equivalent at the one SOL/USD reference of the data on screen; when that
reference is missing or overdue the app shows USD and the chip reads `USD!`.

**Figures are written as the site writes them**, with one limit: a badge calculates in 32-bit floats. A value exactly
on a rounding boundary (12,350 between `$12.3k` and `$12.4k`) can fall to the other side there: one in the last digit
shown. On the emulator 181 of the 185 test figures are identical and the other four are such boundaries.

## The API

```
GET https://solume.fun/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8
GET https://solume.fun/api/badge/v1/assets/<mint>?tf=1h&o=0&n=5[&pool=<address>]
```

`tf` 5m | 15m | 30m | 1h | 6h | 24h · `s` vol | lps | lpu | pvs | pvu | vts | vtu · `o` offset · `n` rows (≤ 12 assets,
≤ 10 pools). Answers are positional arrays with one clock value (`t`, unix seconds) and every other time as an age in
seconds — the badge's Lua has 32-bit integers and 32-bit floats. The fields are documented in `src/shared/badge.ts`; a
change of meaning is a new version (`v2` beside `v1`).

**Size.** A badge receives the answer inside the badge server's own JSON answer, of which the firmware keeps 4,095
bytes; the documented allowance for a body is about 3.5 KB. The limit here is 3,000 bytes, counted as the badge
receives it (quotes escaped). The largest page of the longest rows the API can write is about 2.4 KB; a page of the
app's own size is about 1 KB (eight assets) or 0.7 KB (an asset and five pools).

The routes project the web API's own functions (`listAssetsLive`, `assetItemLive`, `assetPoolsLive`), so the order,
figures, freshness and LP Scores are the site's; a request reads the live service's cache only — no upstream call, no
D1 write — and nothing from the underlying-market layer is in an answer. They sit behind the same maintenance switch,
edge cache (5 s) and rate limits as the public routes, and have a switch of their own (`BADGE_API=off`: 503 on these
routes only). A badge reaches Solume through the badge server, so a request that server signed is counted **per badge**
rather than per IP; anything else is counted per IP as before (the root README, "Rate limits").

## Tests

```bash
npm run test:badge      # the app: 82 tests, real Lua on a stand-in badge (Node 22+)
npm test                # the Worker, including tests/badge-api.test.ts, badge-auth.test.ts and badge-format.test.ts
npm run check           # everything CI runs
npm run badge:emulator  # the app on the official Solana OS emulator (network and a Chromium browser; not in check)
```

**On the official emulator** (`npm run badge:emulator`). `solana.com/breakpoint/badge/emulator` is the badge's firmware
built for the browser: its Lua 5.5 with 32-bit numbers, its `ui`, fonts, list, QR and PNG code, its limits. The script
opens it in a headless Edge or Chrome, copies the app onto the emulated badge through the console's `lua put`, and:

1. runs `lib/fmt.lua` against the site's formatting vectors and `lib/api.lua` against the API fixtures on that Lua and
   that `json.decode`, with a set of checks of what the app relies on (integer sizes, `null` inside arrays, a whole
   number too large for the badge, `storage`);
2. walks the app through every screen key by key, saving the badge's frame buffer at each step — in the Dark theme and
   again in the Light theme — and reads the console's `lua mem` (peak memory, most instructions in a callback);
3. fails on a Lua error, an app that closed unexpectedly, or a check that does not hold.

Requests are answered from the fixtures there (`tests/emulator/shim.lua` in front of `main.lua`): the emulated badge is
not registered with the badge server, and the API need not be deployed. A last launch without the shim shows the app as
shipped meeting a badge without Wi-Fi. The screenshots land in `badge/dist/emulator/index.html`. What this does not
cover: the real request path (badge server to solume.fun), speed, and a real badge's memory (see below).

**On a stand-in badge** (`npm run test:badge`, in CI). The app's own Lua (wasmoon: Lua 5.4 in WebAssembly) on
`tests/sim/host.lua`, a stand-in for the Solana OS host that draws nothing but records what the app shows and asks for
— and enforces what the badge enforces: the sandbox (no `io` / `os` / `load`, no stray globals), 200 000 VM instructions
per callback, 128 UI objects, 200 bytes per label, 8 timers, 60 requests a minute, https to the manifest's hosts only,
JSON numbers as 32-bit integers and floats. On top of it:

- `app.test.mjs` — every screen and key, the splash (once, 1.5 s, the first request under it, slow and failed answers,
  no pictures), the 30 s refresh, paging, menus in both badge themes, USD / SOL, stale / withdrawn / warming states,
  every way a request can fail, a layout check on every screen (text inside its column and the screen, nothing
  overlapping, only characters the badge's fonts have), and random key presses against random answers.
- `api.test.mjs`, `fmt.test.mjs` — the API read into fields; figures written exactly as the site writes them.
- `package.test.mjs` — the manifest, the package limits, the splash pictures' format, Lua 5.5 rules, the ZIP.
- `fonts.test.mjs` — text is measured with the fonts' own advances (`tests/fixtures/badge-glyph-widths.json`, from the
  firmware's font tables and confirmed on the emulator); with a checkout the fixture is compared with the tables:
  `SOLANA_OS_DIR=/path/to/solana-os npm run test:badge` (skipped otherwise).

Four files tie the app to the API, the site and the firmware, so that none can change alone:
`tests/fixtures/badge-markets-v1.json` and `badge-asset-v1.json` are what the real routes answer for a seeded scenario
(`tests/badge-api.test.ts` fails if they differ) and what the app is tested against; `badge-format-vectors.json` is
what the site's formatters write (`tests/badge-format.test.ts`), which `fmt.lua` must reproduce
(`npm run badge:vectors` regenerates it); `badge-glyph-widths.json` is how wide the badge draws each character.

`npm run badge:preview` writes `badge/dist/preview.html`: every screen, the splash first, drawn from what the app asks
the badge to draw (positions, sizes, colours, text exact; fonts approximate, the native list sketched) — a quick look
at the layout without a browser run.

## Build the upload

```bash
npm run badge:zip       # badge/dist/solume-badge-<version>.zip
```

`main.lua`, `app.json`, `lib/` and `art/` at the root of the archive, LF line endings in the text files, reproducible
(the same sources give the same bytes; the SHA-256 is printed).

## Install and test on a badge

The app calls `https://solume.fun/api/badge/v1/…`, so **the API has to be deployed first** ([DEPLOY.md](DEPLOY.md)).
Until then the app starts and reads `MISSING — Solume has no such page (HTTP 404)`.

1. **Deploy the API** and check it: `curl "https://solume.fun/api/badge/v1/markets?n=2"`.
2. Open <https://solana.com/breakpoint/badge/apps/submit>, signed in, with X linked to the account (the badge server
   only makes `http` requests for a draft whose author has X linked; the app says `LINK X` otherwise).
3. Drop `badge/dist/solume-badge-1.0.0.zip` (or the `badge/app` folder) on the page. The form fills in from
   `app.json`; check the host `solume.fun` and the permission `http`.
4. **Try in emulator** — the app runs in the page on an emulated badge with a test run of the draft (its requests go
   through the badge server like a real badge's). `print()` output and errors show below it.
5. **Run on badge** — desktop Chrome or Edge, the badge on USB-C with a microSD card and Wi-Fi joined, Solana OS 2.0.0
   or later. It copies the files, starts the app and shows the badge's console.
6. Walk through [TESTING.md](TESTING.md): what each result on the emulator means, and the checklist for a badge.
   **Publish** only after that — it puts the app in the store.

### Things to check on a badge (not covered by the tests)

- The list answers `LIVE`: the badge server reaches `solume.fun`. `BLOCKED`, `ERROR` or `BUSY` here means something
  in front of Solume (Bot Fight Mode, the zone's rate-limiting rule) answered the badge server instead of the Worker.
- It starts: the splash shows and Markets follows. Run on badge compiles the Lua on the badge, within 1.5 s for
  `main.lua` and what it loads (the app loads only the splash and the list then); a store install runs compiled code
  and has no such step. "Script took too long" at launch would be this.
- Memory: `lua mem` on the badge's console after a few minutes of use (peak heap; on the emulator about 230 KB of 6 MB), and
  `heap` for the badge's own memory with Wi-Fi joined. "The badge is low on memory" would be this.
- Text: nothing wrapped onto a second line, nothing cut; the selected row and focused chip are obvious.
- Each QR code scans from a phone and opens the right page: GMGN token chart; Meteora DLMM, DLMM Pro, DAMM v2 pool.
- 10 minutes on the list: it keeps refreshing (the age restarts every 30 s); turn Wi-Fi off and on: `OFFLINE`, then back.
- Both badge themes (Settings): the app keeps Solume's navy in both; the menus are the badge's list, on navy in Dark
  and on the theme's white in Light.

Two things that are the badge's, not the app's: a toast (the SOL / USD note, a system notice) covers two table rows
for a couple of seconds; and a badge whose owner switched on the Collaborator opens its own screen after 30 s without
a key press, which closes any app that is only being looked at.

## Releasing a new version

Bump `version` in `app/app.json`, `npm run check`, `npm run badge:emulator`, `npm run badge:zip`, upload it on the
app's page. A change to the API that the published app would read differently is a new API version, not an edit of
`v1`: badges keep the app they installed until they update.
