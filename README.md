# Solume

**SOL + volume.** A live market-discovery screener for **genuine tokenized real-world assets trading on Solana**: tokenized public stocks, ETFs, pre-IPO equity, treasuries, commodities, funds and credit.

Open the URL and see, within seconds, which genuine tokenized assets are trading right now, how much, and on which SOL/USDC markets.

It is read-only: no wallet, no signing, no accounts, no notifications, no paid data APIs.

## Cost constraint (by design)

Solume V1 is designed to operate within a recurring infrastructure budget of **no more than $10/month**:

| Item | Cost |
|---|---|
| Cloudflare Workers Paid (Worker + Static Assets + D1 + Cron Triggers) | ~$5/month |
| Jupiter Tokens API (keyless, or free key) | free |
| Meteora DLMM Data API | free |
| Raydium public API | free |
| GeckoTerminal public API (called from the **browser**, see below) | free |
| Solana Tracker public RPC / PublicNode (Token-2022 fee checks) | free |
| Paid market-data APIs | **none** |

No dependency in this repository requires a paid market-data plan. Any field a free source cannot provide degrades gracefully (shown as "—").

---

## What the Markets screen shows

```
SOLUME   Tokenized markets on Solana              [Markets] [About]   ● Live · 1m ago
Timeframe: [ 1 hour ▼ ]     212 assets trading · $8.1m 1H token volume · updated 1m ago
| Token | Issuer | Type | Price | Change | Volume | Markets | Transfer fee | Trend |
```

- **Timeframe** (5 minutes / 1 hour / 6 hours / 24 hours, default 1 hour) controls every figure on the screen: volume, change, sorting, the summary, pool volumes and the sparkline window.
- **Volume** is **Jupiter's token-level volume** for the timeframe, across every venue Jupiter indexes. It answers "how much is this asset trading right now?".
- **Markets** lists the DEXes that have **eligible pools**. A pool is eligible when the exact verified mint is paired with canonical **USDC** (`EPjFWdd5…Dt1v`) or **wrapped SOL** (`So111…1112`, displayed as **SOL**), and the DEX is not Pump.fun. Expanding a row shows those pools. Pool volumes need not add up to the headline Volume, and Solume does not force them to.
- **Transfer fee** is the Token-2022 transfer fee read directly from the mint account: `0%`, `⚠ 1.00%`, or `0% · mutable` when a fee authority could raise it.
- **Filters:** search, type, issuer, DEX (built from eligible pools only), transfer fee (All / No fee / Fee-bearing), verification status, **New only**, **Include assets without pools**. Assets without an eligible pool are hidden by default.
- **NEW ASSET / NEW POOL** badges appear for newly admitted assets and for new *eligible* pools only.
- **Navigation** is just Markets and About. Status and the Candidates audit view are linked in the footer.

## Architecture

```
 Tokenized-asset sources          Market data (all free)                    Browser (while Solume is open)
 (issuer APIs, registries)        ─────────────────────                     ───────────────────────────────
        │                         Jupiter Tokens API  → headline            GeckoTerminal public API (CORS *)
        │                         Meteora Data API    → DLMM pools            · live pool data for the top 10
        │                         Raydium v3 API      → Raydium pools           rows, expanded and searched assets
        │                         Solana RPC (free)   → Token-2022 fees       · newest-pools feed (1 call/min)
        │                         GeckoTerminal       → opportunistic only    · 60 s cache, paced queue,
        ▼                                ▼                                       429/CORS backoff
 ┌────────────────────────────────────────────────────────────┐                     │
 │ Cloudflare Worker — Cron Triggers run all collection jobs  │                     │
 │ verification policy · eligibility · aggregation · budgets  │                     │
 └────────────────────────────────────────────────────────────┘                     │
        ▼                                                                             │
 Cloudflare D1  ──►  /api/* (normalised, validated) ──►  React SPA (Static Assets) ◄─┘
```

Why the browser calls GeckoTerminal directly: GeckoTerminal's keyless quota is **per IP**, and Cloudflare Workers leave through **shared egress IPs**, so server-side calls are throttled. This was measured from production: 429s in ~5 ms. From the user's own connection, the public API (~30 calls/min, 60 s cached) works. The browser only requests what is on screen and never writes back to the server.

```
src/
  shared/            domain types, API types, eligibility rule (used by Worker AND browser)
  worker/
    api/             Hono routes, validation, access-control boundary, read model
    jobs/            market tick, source sync, reconcile, housekeeping
    services/        verification, classification, eligibility-aware aggregation, Jupiter refresh,
                     free pool sync, transfer-fee inspection, summaries
    providers/
      rwa/           RwaSourceAdapter implementations
      market/        Jupiter Tokens API (headline), GeckoTerminal (opportunistic)
      pools/         Meteora + Raydium pool sources (free, work from Workers)
      dex/           DexEnrichmentProvider (Meteora DLMM bin step)
      chain/         Token-2022 mint inspection via free RPC
    db/  lib/
  frontend/          React app (lib/gecko.ts = browser GeckoTerminal client)
migrations/  tests/  scripts/
```

## Verification model

The **exact Solana mint address** is the identity. Names and tickers are never evidence.

| Status | Meaning |
|---|---|
| **VERIFIED** | Exact mint listed by a first-party issuer source (or an operator's manual verification with recorded evidence) |
| **CORROBORATED** | No issuer source, but independent registries list the exact mint with combined weight ≥ 2 (RWA Sonar 1, Jupiter tags 1, tokens.xyz 2) |
| **CANDIDATE** | Heuristic or insufficient independent evidence. Shown only in the Candidates audit view |
| **REJECTED** | Manually rejected |

Heuristic evidence can never produce VERIFIED or CORROBORATED ([`verification.ts`](src/worker/services/verification.ts)). Stablecoins and protocol governance tokens are excluded from the universe.

## Data sources (implemented and operational)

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

| Layer | Source | How it is used |
|---|---|---|
| **Headline** (price, 5m/1h/6h/24h change and volume) | **Jupiter Tokens API v2** `/tokens/v2/search?query=<≤100 mints>` | Server cron, batched 100 mints per call. Active assets (traded in the last hour) every ~60 s, quiet ones every 5 min, dormant ones every 30 min. Works from Workers |
| Meteora DLMM pools | Meteora Data API `/pools?query=<mint>`, `/pools/{address}`, `/pools/{address}/ohlcv?timeframe=5m` | Server. Discovers eligible DLMM pools per asset and refreshes busy pools every minute. 5m/1h/6h volume are summed from 5-minute candles (5m = last complete candle), 24h is native |
| Raydium pools | Raydium v3 `/pools/info/mint?mint1=<asset>&mint2=<USDC/WSOL>`, `/pools/info/ids` | Server. Discovers and refreshes eligible CLMM/CPMM/AMM pools. Raydium reports 24h volume and TVL only, so 5m/1h/6h come from the browser layer |
| Any DEX (Orca, Manifest, ZeroFi, …) | GeckoTerminal public API | **Browser**: live pools for the top 10 rows, expanded rows and searches, plus the newest-pools feed while open. Server: opportunistic (it is throttled on Cloudflare) |
| DLMM bin step / fees | Meteora Data API `/pools/{address}` | Server enrichment, displayed as `DLMM · Bin 10 · 0.1% fee`. Never guessed, never shown for non-DLMM pools |
| Token-2022 transfer fees | `getMultipleAccounts` (jsonParsed) + `getEpochInfo` via **Solana Tracker public RPC** (100 accounts per call), with **PublicNode** as fallback (10 per call) | Server, cached for 6 h for active assets and 7 days for dormant ones |

RPC endpoint choice was measured from Cloudflare's edge (October 2026). `api.mainnet-beta.solana.com` blocks Workers ("Your IP or provider is blocked"). PublicNode, OnFinality and OmniaTech answer 429 from shared egress. Solana Tracker's public RPC works. DEX Screener is not used.

## Pool eligibility (enforced at the data layer)

[`src/shared/eligibility.ts`](src/shared/eligibility.ts) is applied at ingest, in aggregation, in every pool/filter query, and in the browser:

- One side is the exact verified/corroborated mint. The other side is exactly canonical USDC or WSOL. Matching is always by mint, never by symbol: a token *called* USDC is not USDC.
- Pump.fun is excluded: bonding curves (`pump-fun`) and Pump.fun's own AMM (`pumpswap`), even when paired with SOL/USDC. A Pump.fun pool never contributes to volume, counts, rankings, DEX filters or NEW POOL badges.
- RWA/RWA, USDT and arbitrary-token pairs are excluded.
- Abandoned pools (under $100 liquidity and no 24h volume) are not shown as markets.

## Discovery

- **New assets:** issuer catalogues are re-synced every 15–60 minutes. A new exact mint becomes VERIFIED automatically and shows a NEW ASSET badge.
- **Pools for known assets:** every 15 minutes, the assets Jupiter shows trading are scanned on Meteora and Raydium. Active assets are rescanned every 30 minutes, quieter ones every 6 hours. GeckoTerminal reconciliation also runs when Cloudflare is not throttled.
- **New pools:**
  - Server: Meteora/Raydium rescans, plus GeckoTerminal's feed when available.
  - Browser: GeckoTerminal's newest-pools feed every minute while Solume is open, matched against the verified mint set (`/api/universe`). New eligible pools surface immediately with a NEW POOL badge.

## When the browser is closed vs open

| Works with no browser open (Cloudflare cron) | On demand when Solume is open |
|---|---|
| Issuer catalogue sync, verification, candidates | Live GeckoTerminal pools (any DEX, 5m/1h/6h/24h) for the top 10 rows, expanded and searched assets |
| Jupiter headline refresh (≈1 min for active assets) | GeckoTerminal newest-pools feed (1 call/min) |
| Meteora and Raydium pool discovery and refresh | |
| Meteora DLMM enrichment | |
| Token-2022 transfer-fee inspection | |
| Sparkline price history | |

**Browser request budget:** at most 20 GeckoTerminal calls per minute, about 11/min at steady state (10 top rows plus the feed). All responses are cached for 60 s and requests are de-duplicated. A 429 is reported as a CORS failure, because GeckoTerminal's 429 has no CORS header, and triggers a 30 s backoff.

## Development

```bash
npm run setup        # npm install + local D1 migrations
npm run dev:all      # Vite dev server (React + Worker in workerd) + Cron emulator → http://localhost:5173
npm run typecheck && npm run lint && npm test && npm run build
npm run validate:live -- --url=http://localhost:5173
```

Optionally copy `.dev.vars.example` to `.dev.vars` (sets `ADMIN_TOKEN` for `POST /api/admin/jobs/:job`).

## Deployment

```bash
npm install
npx wrangler login
npx wrangler d1 create solume                 # paste database_id into wrangler.jsonc
npx wrangler secret put ADMIN_TOKEN           # optional: run jobs on demand
npx wrangler secret put JUPITER_API_KEY       # optional, free key (portal.jup.ag): 1 req/s per org instead of 0.5 req/s per IP
npm run deploy                                # = remote D1 migrations → build → wrangler deploy
curl https://solume.<subdomain>.workers.dev/api/status
```

`npm run deploy` always applies D1 migrations before uploading code. Never deploy code ahead of its schema.

The first cron tick bootstraps the catalogue sync. Jupiter headline data follows within minutes. Free pool discovery covers the active assets over the next 1–2 reconcile runs, and fee inspection the whole universe over a few source-sync runs.

**Custom domain (later):** Dashboard → Workers & Pages → solume → Settings → Domains & Routes → Add custom domain `solume.fun`, or add `"routes": [{ "pattern": "solume.fun", "custom_domain": true }]` to `wrangler.jsonc`.

## Cron jobs

| Schedule (UTC) | Job | Work |
|---|---|---|
| `* * * * *` | market-tick | Jupiter headline refresh (≤8 batched calls) → Meteora/Raydium refresh of due eligible pools → GeckoTerminal feed and refresh (opportunistic) → summaries → DLMM enrichment of new pools |
| `*/15 * * * *` | source-sync | Issuer/registry sync → verification → DLMM enrichment refresh → Token-2022 transfer-fee inspection |
| `5,20,35,50 * * * *` | reconcile | Meteora/Raydium discovery for Jupiter-ranked assets → GeckoTerminal reconciliation (opportunistic) |
| `40 * * * *` | housekeeping | Retention (rate windows, price series 26 h, events 90 d) |

## Configuration & secrets

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `DB` | D1 binding | **required** | Database |
| `ADMIN_TOKEN` | secret | optional | Enables `POST /api/admin/jobs/:job` |
| `JUPITER_API_KEY` | secret | optional (free) | `api.jup.ag` with 1 req/s per organisation. Keyless `lite-api` is used otherwise |
| `SOLANA_RPC_URL` | var | optional | Your own free RPC endpoint, tried first for fee inspection |
| `TOKENS_XYZ_API_KEY` | secret | optional | Enables the tokens.xyz registry source |
| `COINGECKO_API_KEY` + `MARKET_API_TIER` | secret + var | optional | Only affects the opportunistic server-side GeckoTerminal path. A free Demo key works and is paced to its monthly credits (`demo`). Not needed: the headline uses Jupiter and pools come from free sources and the browser |
| `NEW_BADGE_HOURS`, `STALE_AFTER_MINUTES`, `MARKET_CALLS_PER_MINUTE`, `MARKET_DAILY_CALL_LIMIT` | var | optional | Tuning |

## D1 usage within the plan

Writes are kept inside Workers Paid's included allowance:
- Per-minute rows (`token_market_state`, sparkline summaries) have **no secondary indexes**. D1 bills each index entry as an extra written row.
- Only assets that traded in the last hour are rewritten every minute.
- Unchanged catalogue rows are never rewritten.

Expected volume is roughly 20–30M rows written per month (the plan includes 50M).

## Adding another issuer (RwaSourceAdapter)

Implement `RwaSourceAdapter` in `src/worker/providers/rwa/<issuer>.ts`, validate the response with zod, normalise it to `DiscoveredRwaAsset` (exact Solana mint), and append it to `createRwaSources()` in `providers/rwa/registry.ts`. No schema change is needed.

## Adding a pool source or DEX enrichment

- **Pool source:** implement `PoolSource` (`discoverEligiblePools`, `refreshes`, `refreshPools`) in `src/worker/providers/pools/`, filter with `eligibleQuote()`, and add it to `freePoolSources`.
- **Enrichment:** implement `DexEnrichmentProvider` in `src/worker/providers/dex/` and add it to `dexEnrichmentProviders`. Results are stored generically (`pool_type`, `bin_step`, `fee_info`).

## API

| Route | Purpose |
|---|---|
| `GET /api/assets?timeframe=&sort=&direction=&type=&issuer=&dex=&status=&fee=all\|none\|bearing&new=1&search=&markets=active\|all&limit≤200&offset` | Markets (headline from Jupiter, eligible-pool markets) |
| `GET /api/assets/:mint` | Asset, transfer fee, identity evidence |
| `GET /api/assets/:mint/pools?timeframe=` | Eligible SOL/USDC pools sorted by timeframe volume |
| `GET /api/filters` · `/api/status` · `/api/candidates` · `/api/new` · `/api/universe` | Filters (eligible DEXes only), health, candidate audit, new listings, admitted mint list for browser matching |

Inputs are zod-validated and size-capped, and SQL is parameterised. There is no URL proxy. Strict CSP: `connect-src 'self' https://api.geckoterminal.com`.

## Maintenance

`npm run maintenance -- show|review-candidate|reject-candidate|add-evidence|verify|reject-asset <mint> [...]` runs escaped SQL through `wrangler d1 execute` (`--remote` for production). There is no public mutation endpoint.

## Known limitations

- **Headline and pool volumes differ by definition.** Jupiter counts all venues it indexes; pool rows are individual eligible SOL/USDC markets. Measured on TTWO: Jupiter was 0.92–1.22× the pool sum (1h–24h).
- **Pool-level 5m/1h/6h windows depend on the source.**
  - Meteora: all four windows, from candles.
  - Raydium (server): 24h only.
  - Other DEXes and live windows: come from the browser's GeckoTerminal calls, so they are fresh only for assets on screen while Solume is open.
- **GeckoTerminal is throttled on Cloudflare.** The server-side GeckoTerminal path rarely succeeds in production, and pools that only GeckoTerminal knows (e.g. Orca, ZeroFi, Manifest) are discovered when Solume is open in a browser. They are not persisted server-side, because the browser never writes to the API.
- **The free RPC is a single point.** Solana Tracker's public RPC is the only free endpoint measured to work from Workers. If it stops, fee data stays at its last check (shown with its timestamp) until an endpoint works. Set `SOLANA_RPC_URL` to add your own free endpoint.
- **PumpSwap is excluded** as part of the Pump.fun family. To include it, edit `EXCLUDED_DEX_IDS` in `src/shared/eligibility.ts` (one line).
- **Coverage is the listed issuers and registries.** Delistings are not auto-demoted. Asset-type labels use issuer fields or naming rules.
- **Sparklines fill over time** from Jupiter prices: about 5 minutes for the 5m view, up to 24 hours for the 24h view.

## Future commercialisation

Authentication and entitlements belong in `src/worker/api/access.ts` (`accessControl` middleware). Collection, storage and the frontend are separate layers.
