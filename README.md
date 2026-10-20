# Solume

**SOL + volume.** A live market-discovery screener for **genuine tokenized real-world assets trading on Solana**: tokenized public stocks, ETFs, pre-IPO equity, treasuries, commodities, funds and credit.

Open the URL and see, within seconds, which genuine tokenized assets are trading right now, how much, where — and how much of it trades on **Meteora**.

It is read-only: no wallet, no signing, no accounts, no notifications, no paid data APIs.

## Cost constraint (by design)

Solume operates within a recurring budget of **no more than $10/month**, targeting ~$5:

| Item | Cost |
|---|---|
| Cloudflare Workers Paid (Worker + Static Assets + D1 + Cron Triggers + one Durable Object) | ~$5/month |
| Jupiter Tokens API (keyless, or free key) | free |
| Meteora DLMM and DAMM v2 Data APIs | free |
| Raydium v3 public API | free |
| Orca public API | free |
| Solana Tracker public RPC / PublicNode (Token-2022 fee checks) | free |
| Paid market-data APIs, GeckoTerminal, DEX Screener API | **none** |

No dependency requires a paid plan. Anything a free source cannot provide is shown as —.

---

## The live rule

**Live = refreshed within the last 60 seconds.** Every *current* market value — headline price, change and volume, pool volume, pool fees, liquidity, Meteora share, top DEX — is shown only while it is at most 60 s old. Anything older is **unavailable (—)**, never "stale" or "delayed", and never carried forward.

- The API returns a value only if it was fetched ≤ 60 s ago, with its fetch time (`headlineAt`, `liveAt`, `split.asOf`).
- The browser also hides a value the moment it passes 60 s, even before the next poll.
- The top-right indicator reads **`Live · 23s`**: the age of the oldest current value used by the visible Markets view (table + expanded asset). If any such value is not live it reads **`Refreshing…`**.
- **Structure** is not subject to the rule and is kept until a native DEX source reports a change: pool identity, quote mint, DEX, pool type, bin step / tick spacing, configured fee, creation time.

## What the Markets screen shows

```
SOLUME   Tokenized markets on Solana                 [Markets] [About]     ● Live · 23s
Timeframe: [ 1 hour ▼ ]     179 assets trading · $2.9m 1H token volume
| Token | Issuer | Type | Price | Change | Volume | Meteora share | Top DEX | Transfer fee | Trend |
  └ expanded:  Where 24H eligible volume trades: Meteora 49% · Raydium 51% · not measured: ZeroFi
               METEORA  [Top USDC pool card] [Top SOL pool card]   View other Meteora pools (7)
               OTHER DEXES  | DEX | Pair | Volume | Fees | Liquidity | Created | Updated | DEX info | Pool | Links |
```

- **Timeframe** (5 minutes / 1 hour / 6 hours / 24 hours, default 1 hour) drives every figure: headline volume and change, Meteora top-pool selection, pool volume, pool fees, Meteora share and top DEX.
- **Volume** is Jupiter's token-level volume across every venue Jupiter indexes.
- **Meteora share** is Meteora's share of *live eligible pool volume* (freshEligiblePoolVolume) for the timeframe; **Top DEX** is the DEX with the most. The denominator is eligible pool volume, never Jupiter's broader headline. See [Meteora share](#meteora-share-and-top-dex).
- **Expanded asset — Meteora first:** the highest-volume eligible **USDC** pool and the highest-volume eligible **SOL** pool for the timeframe, as cards (volume, fees, liquidity, DEX info, links). Missing quote type → only the other; neither → no Meteora section. **View other Meteora pools (N)** expands the rest (sorted by timeframe volume, no duplicates of the two primaries) and collapses again. **Other DEXes** follow (Raydium, Orca, ZeroFi, Manifest, Byreal, … — any DEX with an eligible pool), sorted by timeframe volume.
- **Links:** native DEX (exact pool) · **GMGN** (token chart, `https://gmgn.ai/sol/token/<mint>`) · DEX Screener (exact pool) · Solscan (pool account).
- **NEW POOL** = the first eligible SOL/USDC pool ever observed for the asset **on that DEX** (DLMM and DAMM v2 are one DEX, Meteora), and only for 24 h. A further pool on a DEX where the asset already trades gets no badge.
- **First seen** is internal only (discovery, audit, NEW POOL); **Created** is the on-chain creation time.
- **Transfer fee:** Token-2022 transfer fee read from the mint account: `0%`, `⚠ 1.00%`, or `0% · mutable`.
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
 │  expanded asset → refreshed now, ~15 s       │        │ pool discovery · structure/fees   │
 │  visible page   → headline ~20 s, pools ~25 s│        │ Jupiter ranking + sparklines      │
 │ stops when nobody is viewing (~45 s)         │        │ Token-2022 transfer fees          │
 └──────────────────────────────────────────────┘        └───────────────────────────────────┘
                     │  live values                                 │  structure + ranking
                     └────────────────► API Worker (/api/*) ◄───────┘
                                              │
                                  React SPA (Static Assets), polls every 10 s
```

- **Why a Durable Object:** cron runs at most once a minute, so cron-captured data is routinely older than 60 s by the time it is read. The live service refreshes on demand and every few seconds while someone is viewing, keeps values in memory (no D1 writes per refresh), and goes idle when nobody is.
- **Prioritisation:** 1) expanded assets (immediate refresh, Meteora first, then other DEXes), 2) the visible first Markets page (50 rows), 3) the highest-volume assets (background Jupiter refresh for ranking), 4) everything else progressively less often. Quiet assets are not kept live because they are not shown as current.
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
| **Raydium** CLMM / CPMM / AMM v4 | `api-v3.raydium.io/pools/info/ids` (batches of 50), `/pools/info/mint` (discovery) | **24h only** | reported 24h (`day.volumeFee`, measured to include dynamic fees) |
| **Orca** Whirlpools / Splash | `api.orca.so/v2/solana/pools?addresses=` (batches of 40), `?tokensBothOf=` (discovery) | **24h only** (null = no trades → 0) | reported 24h (adaptive surcharge included) |
| ZeroFi, Manifest, Byreal, PancakeSwap, FluxBeam | no reliable free API | — | — (listed as "not measured") |
| Token-2022 transfer fees | `getMultipleAccounts` + `getEpochInfo` via Solana Tracker public RPC (PublicNode fallback) | — | — |

Measured from Cloudflare's edge (Oct 2026): Jupiter, Meteora DLMM/DAMM v2, Raydium and Orca all work; GeckoTerminal, CoinGecko keyless and DEX Screener are throttled on Cloudflare's shared egress IPs and are not used. `api.mainnet-beta.solana.com` blocks Workers; Solana Tracker's public RPC works.

## Pool eligibility (enforced at the data layer)

[`src/shared/eligibility.ts`](src/shared/eligibility.ts) is applied at ingest, in aggregation, in every pool/filter query and in the live view:

- One side is the exact verified mint; the other side is exactly canonical USDC or WSOL (shown as SOL). Matching is by mint, never by symbol.
- Pump.fun is excluded (bonding curves and PumpSwap) everywhere: volume, counts, shares, rankings, DEX filter, NEW POOL.
- RWA/RWA, USDT and arbitrary-token pairs are excluded. Abandoned pools (< $100 liquidity and no volume) are not listed.

## Meteora share and top DEX

For the selected timeframe, `freshEligiblePoolVolume` = Σ volume of eligible pools whose values were refreshed within 60 s, aggregated by DEX (Meteora DLMM + DAMM v2 count as Meteora). Shown as `Meteora 45% · Raydium 31% · Orca 16% · …`; the Markets table shows the compact Meteora share and the top DEX.

The split is shown only when it is trustworthy:
- every measured pool that matters has a live value for the timeframe — a pool with no 24h volume counts as 0; a pool whose DEX does not publish the timeframe is ignored only if it is immaterial (≤ 2 % of the asset's live 24h pool volume);
- otherwise **"Volume split unavailable"** with the reason (e.g. *Raydium does not publish 1H pool volume*, or *Pool data refreshing*);
- DEXes with eligible pools but no free source (ZeroFi, Manifest, …) are disclosed as **not measured**.

Because Raydium and Orca publish 24-hour figures only, the split at 5m / 1h / 6h is available only for assets whose Raydium/Orca pools are immaterial (measured: 1–4 of the top 50 at 5M–6H; all 50 at 24H).

## Pool fees

Structural fee configuration (DLMM base fee and bin step, Raydium fee rate and tick spacing, Orca fee tier, DAMM v2 base fee) is stored and merged field by field: a source that later omits a field never erases it. Fee **revenue** follows the selected timeframe and the live rule:

| | Reported (`$x`) | Estimated (`≈$x`) | Unavailable (—) |
|---|---|---|---|
| Meteora DLMM | 1h, 24h | never (dynamic fee) | 5m, 6h |
| Meteora DAMM v2 | 1h, 24h | 5m, 6h when the fee is fixed (volume × fixed rate) | dynamic / scheduled pools at 5m, 6h |
| Raydium | 24h | — (no live short-window volume exists) | 5m, 1h, 6h |
| Orca | 24h | — | 5m, 1h, 6h |
| Unmeasured DEXes | — | — | all |

Dynamic or adaptive fees are never estimated from a nominal rate. Fee figures are total trading fees paid by traders. A window with no volume has 0 fees.

## Discovery

- **New assets:** issuer catalogues re-synced every 15–60 minutes; a new exact mint becomes VERIFIED automatically (NEW ASSET).
- **Pools:** every 15 minutes the assets Jupiter shows trading are scanned on Meteora DLMM, DAMM v2, Raydium and Orca (active assets every 30 min, quieter every 6 h). An **expanded** asset's Meteora pools are listed live, so a new Meteora pool appears immediately and is stored.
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
| `SOLANA_RPC_URL` | var | optional | Your own free RPC endpoint for fee inspection |
| `TOKENS_XYZ_API_KEY` | secret | optional | Enables the tokens.xyz registry source |
| `NEW_BADGE_HOURS` | var | optional | NEW ASSET window (NEW POOL is fixed at 24 h) |

## Usage within the plan

- **Live refreshes write nothing to D1**: current values live in the Durable Object's memory; only the alarm is stored. The object is active only while someone is viewing (interest lapses ~45 s after the last request).
- **D1 writes** come from background jobs: Jupiter rows only for assets that traded in the last hour; background pool state every 5–60 min by tier (no longer every minute); structure only when it changes. Per-minute tables have no secondary indexes.
- **Upstream calls while one person views Markets**: Jupiter ~4–6 calls/min (batched 100), Meteora ~2 calls per visible Meteora asset every ~25 s, Raydium/Orca a few batched calls every ~25 s — all within free limits.

## API

| Route | Purpose |
|---|---|
| `GET /api/assets?timeframe=&sort=&direction=&type=&issuer=&dex=&status=&fee=&new=1&search=&markets=active\|all&limit≤100&offset` | Markets: live headline + live volume split for the visible page |
| `GET /api/assets/:mint` | Asset, transfer fee, identity evidence |
| `GET /api/assets/:mint/pools?timeframe=` | Expanded asset: refreshes its pools now (Meteora first); pools, Meteora selection, split |
| `GET /api/filters` · `/api/status` · `/api/candidates` | Filters (eligible DEXes), health + live headline coverage, candidate audit |

Responses are `cache-control: no-store`. Inputs are zod-validated and size-capped; SQL is parameterised; there is no URL proxy. CSP `connect-src 'self'`.

## Maintenance

`npm run maintenance -- show|review-candidate|reject-candidate|add-evidence|verify|reject-asset <mint> [...]` runs escaped SQL through `wrangler d1 execute` (`--remote` for production). There is no public mutation endpoint.

## Known limitations

- **Raydium and Orca publish 24-hour pool figures only.** Their 5m/1h/6h pool volume and fees are —, and the Meteora share at those timeframes is unavailable for most assets (they trade materially on Raydium/Orca). At 24H the split is available for all visible assets.
- **ZeroFi, Manifest, Byreal, PancakeSwap and FluxBeam have no reliable free API.** Their eligible pools are listed (structure, links) with — values and disclosed as "not measured"; they are not counted in the split. ZeroFi is material for some assets (prop AMM, no LP liquidity).
- **New pools on DEXes without a free source are no longer discovered** (that came from GeckoTerminal). Pools stored earlier remain listed.
- **5m on Meteora** is the last *complete* 5-minute candle.
- **Candidates** now come from registries only (the GeckoTerminal new-pool feed that fed heuristic candidates is gone).
- **Headline vs pool volumes differ by definition** (Jupiter counts all venues).
- **Free RPC is a single point** for transfer-fee checks (Solana Tracker); set `SOLANA_RPC_URL` to add one.
- **PumpSwap is excluded** as part of the Pump.fun family (`EXCLUDED_DEX_IDS`).

## Future commercialisation

Authentication and entitlements belong in `src/worker/api/access.ts` (`accessControl` middleware). Collection, live service, storage and frontend are separate layers.
