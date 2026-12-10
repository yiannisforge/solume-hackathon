# How Solume uses the CoinGecko API

Data by [CoinGecko API](https://www.coingecko.com/en/api/).

Solume uses the CoinGecko Pro API (on-chain DEX endpoints, Solana network) for two things, both built for the
CoinGecko × Superteam "Long Tail" hackathon (work started 1 December 2026):

1. **Token market data** — with `TOKEN_MARKET_PROVIDER=coingecko`, CoinGecko is the primary source of each tokenized
   asset's headline price and 24H price change, and adds volume for two timeframes Solume could not show before (15M
   and 30M, from CoinGecko-covered pools). Token-wide volume stays with Jupiter, which is fresher and wider for that
   one metric. Jupiter, the provider Solume ran on before, also stays in the code unchanged as a labelled per-token
   price fallback and as the complete rollback.
2. **Market Intelligence** — a panel in each asset card (`MARKET_ACTIVITY=on`): volume and liquidity by DEX across every
   CoinGecko-covered pool of the asset, buys and sells, the Meteora DLMM / DLMM Pro / DAMM v2 breakdown, and how the
   combined DLMM share of volume moved in the last hour against the preceding 23 hours.

Meteora's own APIs remain the source for pool listings, pool fees, Fee/TVL and the LP Score; Alpaca remains the source
for underlying stock prices. Nothing from CoinGecko enters the LP Score.

Everything below is implemented in:

| File | What it holds |
|---|---|
| [`src/worker/providers/coingecko/client.ts`](../src/worker/providers/coingecko/client.ts) | The API client: endpoints, response validation, normalisation |
| [`src/worker/providers/coingecko/budget.ts`](../src/worker/providers/coingecko/budget.ts) | Solume's own call budget (daily cap, lanes, pacing, 429 handling) |
| [`src/worker/live/market-activity.ts`](../src/worker/live/market-activity.ts) | The central pool collector (discovery, paging, refresh cadence) |
| [`src/shared/market-activity.ts`](../src/shared/market-activity.ts) | The Market Intelligence calculations (pure functions, shared with the tests) |
| [`src/worker/providers/market/coingecko-tokens.ts`](../src/worker/providers/market/coingecko-tokens.ts) | CoinGecko as token-market provider: the source of each metric, and the Jupiter fallback rules |
| [`src/worker/providers/chain/ui-multiplier.ts`](../src/worker/providers/chain/ui-multiplier.ts) | Token-2022 UI multipliers read from Solana (needed to use CoinGecko's price) |
| [`src/frontend/components/MarketActivity.tsx`](../src/frontend/components/MarketActivity.tsx) | The panel |
| [`tests/market-activity.test.ts`](../tests/market-activity.test.ts), [`tests/coingecko-provider.test.ts`](../tests/coingecko-provider.test.ts), [`tests/market-activity-ui.test.ts`](../tests/market-activity-ui.test.ts) | Tests (CoinGecko is scripted; no test makes a real request) |

## Endpoints

Base URL `https://pro-api.coingecko.com/api/v3`, key in the `x-cg-pro-api-key` request header (never in a URL).

| Endpoint | Used for | Batch |
|---|---|---|
| `GET /onchain/networks/solana/tokens/{mint}/pools?sort=h24_volume_usd_desc&page=N` | Discovering an asset's pools (every DEX CoinGecko covers) | 20 pools a page, up to 5 pages |
| `GET /onchain/networks/solana/pools/multi/{addresses}?include_volume_breakdown=true` | Refreshing pools: volume, buy / sell volume, transactions, reserve — six windows (5m, 15m, 30m, 1h, 6h, 24h) | 50 pools a call |
| `GET /onchain/simple/networks/solana/token_price/{mints}?include_24hr_vol…&include_24hr_price_change…&include_total_reserve_in_usd…&include_inactive_source=true` | Token price, the time of the trade it comes from (`last_trade_timestamp`, reported with `include_inactive_source`), token-level 24h volume, 24h change, total reserve | 100 tokens a call |
| `GET /simple/token_price/solana?contract_addresses=…&include_last_updated_at=true` | CoinGecko's aggregated price: a cross-check of the on-chain price, never a served value | 100 tokens a call |
| `GET /key` | The account's own usage counters, for monitoring | every 6 hours |

**No visitor ever causes a CoinGecko request.** All calls are made by one place — the `LiveMarket` Durable Object's
background loop — and visitors read what it holds, through the edge cache. Opening a Market Intelligence panel only marks
that asset as "being watched", which shortens its refresh interval inside the same budget.

## 1. CoinGecko as the token-market provider

Selected with `TOKEN_MARKET_PROVIDER=coingecko` (and the `COINGECKO_API_KEY` secret). Each token is refreshed on the
schedule Solume already had (listed and busy tokens every 55 s, in batches of up to 100). A batch makes one CoinGecko
price call and one Jupiter call — Jupiter is asked exactly as often as when it is the provider.

### One named source per metric

Every figure has **one** source, and the API and the interface say which (`headlineSource` for the price,
`volumeSource` for the selected timeframe's volume, each with its own timestamps). No figure is a blend of two sources.

| Metric | Source for a CoinGecko-priced asset | Refreshed |
|---|---|---|
| **Price** | CoinGecko's on-chain token price **÷ the mint's Token-2022 UI multiplier** (see below), with the time of the trade it comes from | every 55 s |
| **24H price change** | CoinGecko's token-level figure | every 55 s |
| **5M / 15M / 30M / 1H / 6H price change** | Solume's own: two samples of the price it served, with their real timestamps (the reference sample within 90 seconds of the target time, never interpolated; unavailable until that much history exists) | every 55 s |
| **Token volume, 5M / 1H / 6H / 24H** | **Jupiter's** token-wide rolling windows, read in the same batch, with Jupiter's own update time | every 55 s |
| **Covered-pool volume, 15M / 30M** | The **sum over the asset's CoinGecko-covered pools** that Solume tracks — windows Jupiter does not have. Not token-wide volume and never presented as such: it carries the number of pools, their share of CoinGecko's own token-level 24h volume, and the fetch time of the oldest pool figure | with the pools: 2.5–24 min |

(CoinGecko reports short price changes per pool, not per token; measured against Jupiter they differed by about 2
percentage points at the 90th percentile, so they are not used.)

### Why token volume stays with Jupiter

Solume's short-term volume freshness matters: under Jupiter every listed asset's 5M / 1H / 6H / 24H volume is at most
about a minute old and covers every venue Jupiter indexes. CoinGecko's on-chain API reports volume per pool, so a
token-level figure has to be built by adding up pools, and that cannot meet either requirement:

- **Freshness** — reading the busy pools (about 400) every 55 seconds instead of about every 3 minutes would add
  roughly 9,000 calls a day, taking the total to about 24,000 against a plan average of 16,100 a day. Quiet pools would
  still be over 20 minutes old.
- **Coverage** — the pools' sum is not token-wide. Measured live on 5 December 2026 over 60 listed assets it was a
  median 0.94 × Jupiter's 24h figure, 0.72 × at the 10th percentile and 0.26 × at worst.

So the windows Jupiter has stay Jupiter's, unchanged; CoinGecko's pool data adds the two windows Jupiter does not have
(15M and 30M, which previously showed no volume at all) and powers Market Intelligence, where per-pool, per-DEX figures are
exactly what is wanted.

### When CoinGecko's price cannot stand: Jupiter, whole and labelled

A token whose CoinGecko price fails one of these rules is served by Jupiter instead (`market:jupiter`) — price, changes
and volume exactly as under `TOKEN_MARKET_PROVIDER=jupiter`, marked "via Jupiter" in the interface with the reason:

| Reason | Rule |
|---|---|
| `no_price` | CoinGecko has no on-chain price for the mint (asked again every 6 hours) |
| `stale_price` | The trade the price comes from is more than 60 minutes old, or CoinGecko does not say when it happened |
| `multiplier_unknown` | The mint's UI multiplier has not been read from the chain (or the reading is over 3 hours old) |
| `thin_liquidity` | The token's pools hold under $5,000 in total: the price would be one small pool's last trade |
| `price_disagrees` | CoinGecko's on-chain price differs by more than 1 % from CoinGecko's own aggregated price, or from Jupiter's price of the same batch (each only when updated within 15 minutes) |
| `price_unconfirmed` | The mint's UI multiplier is more than 1 % from 1 and neither second price is recent enough (15 minutes) to confirm the converted price |
| `coingecko_unavailable` / `budget` | CoinGecko did not answer, or Solume's own call budget is spent |

A token that left CoinGecko over data quality (an old trade, thin liquidity, disagreement) stays on Jupiter for 10 minutes, so a
figure near a threshold does not flap between sources. An outage ends as soon as CoinGecko answers again. Such an asset
has no 15M / 30M volume (Jupiter has no window, and the figure is not borrowed).

The second price check uses the Jupiter answer the batch already has, at no extra cost. It catches what the aggregated
price cannot see in time — above all a UI multiplier that has just changed on-chain (a split or dividend adjustment)
before Solume's next reading of it.

**When the 1 % tolerance applies.** A second price is compared only when it is itself current: CoinGecko's aggregated
price when CoinGecko updated it within 15 minutes, Jupiter's when Jupiter updated the token within 15 minutes. An
older second price says nothing about the price now, so it neither confirms nor contradicts. Two consequences:

- A token with a multiplier within 1 % of 1 (most tokens: no multiplier, or a small dividend adjustment) whose second
  prices are both older than 15 minutes is served from CoinGecko unchecked, as long as its own trade is under 60
  minutes old. Its price can then stand further than 1 % from Jupiter's older one. Measured on 5 December 2026: one
  asset of 66 was in that state, 1.65 % from production's Jupiter price (its trade 53 minutes old, Jupiter's update 29
  minutes old); the 64–65 assets whose Jupiter price was current were all within 0.86 %.
- A token whose multiplier is more than 1 % from 1 is never served unchecked (`price_unconfirmed`, see
  [why the UI multiplier matters](#why-the-ui-multiplier-matters)): Jupiter's price is shown instead, labelled. When
  Jupiter has no price for it either, or does not answer, nothing new is stored: the asset keeps its last snapshot,
  shown with its age and marked stale once overdue, and is asked again (after 30 seconds, then at its usual cadence).
  Such a token returns to CoinGecko as soon as a second price confirms it; there is no waiting period, because the
  price was not found wrong.

### What an on-chain price is, and why its age is checked

CoinGecko's on-chain token price is the price of the **last trade** in the pool its routing picks for the token ("based
on liquidity and activity"). Two things follow, both measured on 5 December 2026:

- **It can be old.** Wrapped SOL itself was priced at $56.91 from a trade 13 hours old while SOL traded at $54.9 — 3.7 %
  off. A check against a second price catches that only while the second price is itself recent, so Solume also
  reads the trade's time with the price and does not use a price whose trade is more than 60 minutes old. That time is also served as the price's own timestamp (`headlineSourceAt`), beside the
  time Solume fetched it.
- **It is an executed price, not a mid price.** A trade's price includes the pool's fee and its price impact, so it sits
  a little above or below where the pool stands afterwards. Against Jupiter's price the difference was a median 0.3 %
  to 0.45 % (90th percentile about 1 %) over two runs before the price check was set to 1 %, and did not shrink for
  recent trades. Jupiter's price matched
  the current price of the asset's deepest Meteora pool more closely in about nine cases in ten (98 of 105, then 75 of
  84). See *Known limitations* for what that means for the token / underlying premium.

### When covered-pool volume is withheld

The 15M / 30M figure is shown only when it can stand; otherwise the cell shows — with the reason, and nothing is put in
its place. The price and Jupiter's token volume are not affected.

| Reason | Rule |
|---|---|
| `no_pools` / `pools_pending` | CoinGecko lists no traded pool, or Solume has not collected the pools yet |
| `pools_stale` | The oldest pool figure is over 45 minutes old |
| `low_coverage` | The tracked pools hold under 90 % of CoinGecko's token-level 24h volume |
| window too old | More than 1 % of the window's sum rests on pool figures older than the window itself (a figure fetched 20 minutes ago does not describe "the last 15 minutes") |

### When Jupiter does not answer

- CoinGecko-priced tokens keep a current price. Their token volume shows Jupiter's previous answer, marked as such,
  for at most 10 minutes — and each window only while Jupiter's own rule still holds (a 5M figure is dropped once
  Jupiter's update is more than five minutes old). After that the volume is unavailable, never replaced by the pools'
  sum.
- Tokens that need Jupiter keep their last snapshot (marked stale when overdue) and are retried.
- A 429 from Jupiter pauses the token schedule until its reset time, as it always did.

### Why the UI multiplier matters

Many tokenized stocks are Token-2022 mints with the `scaledUiAmountConfig` extension: a wallet shows
`raw amount × multiplier`, and the issuer changes the multiplier for splits and dividends. CoinGecko's on-chain price is
quoted per **raw** token unit, so it is `multiplier` times the price of one displayed token. Measured on 5 December
2026, 63 of 197 priced mints had an effective multiplier other than 1 (for example 10, 8, about 2.01, and dividend
adjusters such as 1.0057).

Solume reads each mint account from Solana (`getMultipleAccounts`, `jsonParsed`) every 30 minutes and applies

    UI price = raw-unit price ÷ effective multiplier
    effective multiplier = newMultiplier once newMultiplierEffectiveTimestamp has passed, else multiplier

A mint that could not be read is *unknown*, never assumed to be 1: the token is served by Jupiter until it is read.

**The unit of CoinGecko's price is not the same in every pool.** Measured on 5 December 2026 on a token with
multiplier 8: CoinGecko priced its largest pool (on one DEX, about $100,000 of volume a day) per *displayed* token,
about $103, and its fourteen other traded pools per raw unit, about $826. The token-level price follows the pool that
traded last, so price ÷ multiplier was right at one moment and eight times too low at the next. Of the eight listed
assets with a multiplier of 1.4 or more, this was the only one with such a pool. Solume therefore does not rely on
the conversion alone: a price converted by a multiplier more than 1 % from 1 is used only when a current second price
confirms it within 1 % (the rule above). A multiplier within 1 % of 1 needs no confirmation — a mistaken unit there
moves the price by less than the check itself allows, which also means it cannot be detected: such a price can be off
by the multiplier's distance from 1.

### Measured (5 December 2026)

The local build against the live APIs and against production (which runs on Jupiter), Saturday 5 December 2026. The US
market was closed, so trading was thin: a weekday has fewer old trades and fewer assets handed to Jupiter. The price
rows are from the evening run, with the 1 % price check in force.

| What was checked | Result |
|---|---|
| Listed assets | 126, all priced. Every asset priced in production was priced here; on a preview Worker loaded with production's catalogue, all 139 assets production listed were listed, priced and live |
| Price source | 70 CoinGecko; 56 Jupiter, each labelled: 43 last trade over 60 minutes old, 10 price disagrees (more than 1 % from a second price), 3 thin liquidity |
| CoinGecko-priced assets against CoinGecko price ÷ on-chain multiplier, read independently | median 0.00 %, 90th percentile 0.00 %, largest 0.11 % (a trade between the two reads); 24 scaled-multiplier mints included |
| The same assets against Jupiter's price | median 0.21 %, 90th percentile 0.49 %, largest 0.83 % |
| Age of the trade behind a CoinGecko price when fetched | median 7 minutes, 90th percentile 45, largest 58 |
| The same from Cloudflare (preview Worker with production's catalogue, late evening) | 138 listed, as in production; 65–71 CoinGecko, the rest Jupiter, labelled; served price = CoinGecko price ÷ on-chain multiplier read independently: median 0.00 %, 90th percentile 0.05 % (20 scaled-multiplier mints among them) |
| Assets with a multiplier more than 1 % from 1, with the confirmation rule in force | 20 listed: 3 priced by CoinGecko, each confirmed by a Jupiter price under 5 minutes old and within 0.51 % of production; 17 by Jupiter, labelled |
| Jupiter-priced assets against Jupiter | median 0.00 % |
| Token volume (5M / 1H / 6H / 24H) | 127 of 127 labelled Jupiter with both times; fetched a median 34 s before (90th percentile 39 s); the 24H figure equals Jupiter's own (median difference 0.00 %) |
| Covered-pool volume (15M / 30M) | shown for the 81 CoinGecko-priced assets and no others; tracked pools hold 99.4 % of CoinGecko's token-level 24h volume at the 10th percentile (lowest 96.8 %); oldest pool figure a median 6.7 minutes old |
| Market Intelligence, recomputed from CoinGecko's raw pool rows | six assets, six windows each: five match to the dollar (volume, liquidity, buys / sells, DEX shares, DLMM share and movement). The sixth differed in short windows because three pools began trading after the last discovery — see *Known limitations* |
| LP Score against production | same best pool on 136 of 141 sides at 1H and 141 of 141 at 24H; every score within 2 points (median difference 0) |
| Premium / discount against production | formula unchanged; the figure moves with the price source — see *Known limitations* |
| Daily cap reached (`COINGECKO_DAILY_CALLS` set below the day's spend) | all 127 assets priced by Jupiter, labelled with the reason; no CoinGecko request made |
| `TOKEN_MARKET_PROVIDER=jupiter`, panel on | all 127 priced by Jupiter with no source labels, as before the integration; CoinGecko is called for Market Intelligence only |
| Both switches off | no CoinGecko request at all; the panel does not exist; all 127 priced |

A price handed to Jupiter for an old trade returns to CoinGecko by itself once the token trades again and the
10-minute dwell has passed (observed).

### Switching back

`TOKEN_MARKET_PROVIDER=jupiter` (or removing the `COINGECKO_API_KEY` secret) puts Solume back on Jupiter alone: the
Jupiter adapter is used unchanged, no CoinGecko request is made for token data, and stored CoinGecko snapshots are not
loaded. No code change is needed. As with any provider switch, each asset's price series starts again, so sparklines
and the sample-based price changes rebuild over the following minutes and hours.

## 2. Market Intelligence

`GET /api/assets/{mint}/activity?timeframe=5m|15m|30m|1h|6h|24h` and the panel that reads it.

### What is collected

- **Discovery** — every 6 hours per asset, its pools sorted by 24h volume, page by page (20 a page, at most 5 pages),
  stopping when another full page could add less than 0.2 % of the volume already seen. An asset is re-discovered early
  (not more than every 15 minutes) when its tracked pools fall below 90 % of CoinGecko's token-level 24h volume — that
  is how a new or newly busy pool is found.
- **Tracking** — the pools holding 99.5 % of the discovered 24h volume (at least three). Whether more pages existed than
  were read is recorded and shown.
- **Refresh** — every 2.5 to 3 minutes: pools with at least $100 of volume in the last hour, and any pool whose last
  figures show a trade in the last 15 minutes, however small (so a 5M or 15M figure that is not zero is never older
  than that). The rest every 20 to 24 minutes. A quiet pool is read at once, rather than up to 20 minutes later, when
  another source shows it trading: the asset's token-level volume rising at CoinGecko, Jupiter's 5-minute volume for
  the token (assets none of whose pools is busy), or the pool's own 5-minute volume in Solume's Meteora data. Each
  signal acts at most once per busy interval.
- **Opened panels** — the pools of an asset whose panel is open are read every 30 seconds, from a lane of their own
  (15 % of what the day's pace has released so far). A panel counts as open once the same visitor has polled the same
  asset twice (the panel polls every 15 seconds); a single request is answered from what is held and accelerates
  nothing. A visitor's two most recently polled assets count; an asset counts once however many visitors have it
  open; at most 400 pools are accelerated at a time over all visitors. When the lane is short, the visitors who ask
  for least are served first, and opened pools fall back to their own schedule: they never crowd other pools out of
  the background calls. Visitors are counted by network address, hashed, held in memory for 90 seconds, never stored
  or logged.
- **Full calls** — one call reads up to 50 pools. Pools fall due in the small groups they were first read in, so a due
  pool waits up to a fifth of its interval (30 seconds for a busy pool, 4 minutes for a quiet one) for its call to
  fill; a full call goes at once. Measured, this halved the calls spent on pools (see *Call budget*).
- **No double counting** — a pool shared by two listed assets is held once and read from each asset's side; a pool row
  whose DEX or token pair does not match the pool Solume discovered is rejected.

### How fresh a window is

A pool figure fetched longer ago than the selected window is long describes a window that is over. For 5M, 15M and
30M the limit is the window's own length; for the longer windows 40 minutes (the slowest schedule plus a missed
round). The panel states one of four things, and only the last three are ever visible as a warning:

| State | Meaning | Shown as |
|---|---|---|
| current | At most 1 % of the window's volume (or $1) comes from late figures | "5M current · oldest figure fetched …" in the footer |
| partly late | More than that, less than half | One line saying how much, and a "late" mark on the DEX and pool-type rows it enters |
| stale | Half or more, or a pool figure older than any schedule allows | The stale note; the figures stay, marked |
| unavailable | Never collected, or the pool has no figure for the window | The collection status; pools without a figure are counted and left out, never shown as zero |

Late figures stay in the totals, shares, buy / sell split and DLMM breakdown (leaving them out would understate the
window); the rows they enter are the ones marked. The DLMM share movement compares the last hour with the 23 before
it and falls under the 40-minute rule. The asset list's 15M / 30M volume uses the stricter rule it always had: the
figure is withheld when more than 1 % of it is late.

### What is calculated

For the selected timeframe, over the tracked pools:

- **Volume by DEX** and each DEX's **share of the covered volume**; **liquidity** (reserve of pools that traded in the
  last 24 hours) by DEX and its share.
- **Buys and sells** (transactions and USD volume) *of the asset*: CoinGecko reports them for a pool's base token, so in
  a pool where the asset is the quote token they are swapped.
- **Meteora breakdown**: DLMM, DLMM Pro and DAMM v2 separately, and the **combined DLMM share** (DLMM + DLMM Pro).

### DLMM share movement

Compares the last hour with the preceding 23 hours (24h − 1h) over the same pools:

- combined DLMM **share** of covered volume in each period, and the change in **percentage points** (a move of at
  least 5 pp counts as a shift);
- the **dollar** volume through DLMM pools in the last hour against its average per hour over the preceding 23 hours
  (within ±10 % is "in line").

The two are reported separately, and the wording never calls a rising *share* a rise in *volume* unless the dollar
figure rose too (a share can rise while everything falls). A pool is left out of the comparison when its windows are
inconsistent (its 1h volume exceeding its 24h volume); when the covered volume is under $1,000 an hour in either
period the comparison is reported as too thin to mean anything.

### Honest labelling

The panel says its figures cover **CoinGecko-covered pools**, not the whole of Solana, shows how many pools are tracked
and what share of CoinGecko's own token-level volume they hold, and shows the age of the figures. Figures older than
40 minutes are marked stale. Market Intelligence is display only: it does not enter the LP Score.

## Call budget and rate limits

The Analyst plan allows 500,000 calls a month at up to 500 a minute. Solume keeps its own, lower limits
([`budget.ts`](../src/worker/providers/coingecko/budget.ts)):

- a **daily cap** (`COINGECKO_DAILY_CALLS`, default 18,000), counted per UTC day and persisted, so a restart neither
  resets nor refills it;
- a **plan cap** that keeps the month whole: 18,000 a day is more than 500,000 a month, so Solume reads the plan's own
  counters (`/key`: credits left this month) first after every start and then every six hours, and allows a day no
  more than (credits left + today's spend so far − a reserve of 5,000) ÷ the days left in the UTC month. The lower of
  the two caps is in force (`effectiveCap` in the owner diagnostics). Something else spending from the same key, or a
  busy first half of the month, lowers the days that remain instead of exhausting the subscription; with nothing
  spendable left the cap is zero and every asset is priced by Jupiter, labelled. Reading the counters stays possible
  at any spend: it is what lifts the cap again;
- a **pace through the day**: at any moment only a share of the cap is spendable — a tenth at 00:00 UTC, the rest
  released until 24:00 by the US market's sessions ([`market-pace.ts`](../src/worker/providers/coingecko/market-pace.ts):
  regular hours 1.6, after-hours 1.3, pre-market 1.2, overnight / weekend / holiday 1; `pace` in the owner
  diagnostics). The sessions come from the trading calendar Solume already holds, so a holiday is a quiet day and an
  early close is honoured. A day that wants more than the cap can no longer spend it by the evening and leave the
  last hours of the UTC day with nothing;
- **lanes** that stop in order of value as the spend nears what is released so far: discovery and quiet pools at
  85 %, opened panels and cross-checks at 90 %, busy pools at 95 %, prices only at 100 %. Reader-driven refreshes can
  never take more than 15 % of the day;
- a **reserve per lane** (opened panels 15 % — the whole of their share —, discovery 8 %, quiet pools 8 %,
  cross-checks 4 % of what is released): while a lane has spent less than its reserve it may go on past its ceiling,
  up to 98 %. Busy pools, allowed up to 95 %, can therefore never hold the spend above the level at which discovery
  stops, and a panel a reader has open keeps its 30-second refresh ahead of background work;
- **no interval is ever lengthened**: every pool is due at its fixed interval (30 s opened, 2.5 min busy, 20 min
  quiet). When the budget cannot pay for a due read, the read waits, the panel says so ("refreshed less often for
  now", `limited` in the activity response) and figures past their age limit are marked stale as before;
- **pacing**: 2 calls a second, never a burst above 6 — far under the plan's 500 a minute;
- **429 and failures**: a 429 pauses every lane until CoinGecko's `Retry-After`; repeated failures back off. A failed
  call is not retried at once.

Measured use with CoinGecko as provider and the panel on (Solume's own counters by lane, 30 minutes of steady running
with no visitor, Saturday 5 December 2026; about 190 assets with pools, 1,770 tracked pools):

| Work | Calls a day |
|---|---|
| Token prices (every token batch) | ≈ 3,500 |
| Aggregated-price cross-check (every priced token, every 5 minutes, 100 a call) | ≈ 1,700 |
| Busy pools (350–450 pools, every 2.5–3 min) | ≈ 5,700 |
| Quiet pools (about 1,350 pools, every 20–24 min) | ≈ 1,900 |
| Re-discovery between passes (coverage dropped, new assets) | ≈ 900 |
| Scheduled discovery (every 6 h, about 330 calls a pass; also once after every deploy) | ≈ 1,300 |
| **Total** | **≈ 15,000** |

That leaves about 3,000 calls a day under the default cap for readers opening panels (each open panel is refreshed
every 30 seconds, up to 15 % of the day) and for a weekday, which has more pools above the busy threshold than the
quiet Saturday measured here. On 5 December 492,000 credits were left for the 27 days to the end of the hackathon
key: the plan cap was 18,034 a day, so the configured 18,000 was in force. When a cap is reached the lanes stop in
that order; prices are the last to go, and then every asset is priced by Jupiter, labelled, until the pace releases
more.

**Restarts and deploys.** What the collector holds (each asset's pools and their last snapshots) is stored in the
LiveMarket object's storage every three minutes when it changed
([`activity-storage.ts`](../src/worker/live/activity-storage.ts)) and read back at start. A restart or deploy costs
no rediscovery (it used to cost about 330 calls and, late in a busy day, could not be paid at all: see below); the
snapshots keep their own fetch times, so figures that are old by then are marked stale and refreshed first. A stored
state older than 24 hours is not used.

**What went wrong on 9 December 2026.** At 22:38 UTC every asset's panel on the hackathon deployment read "Collecting
from CoinGecko…" and stayed so. Measured from outside (14 assets across the catalogue, the busiest included, each
polled twice while "opened"): all `pending`, while CoinGecko prices were still being served. The collector held its state in
memory only; the object had restarted after the day's spend had passed 90 % of the cap; discovery (85 %) and opened
panels (90 %) were shut until midnight UTC, so nothing could be collected again, and the panel's text gave no reason.
Seen from the public API (the owner diagnostics were not available): at 23:22 UTC the object restarted on its own
(for one reading every asset was priced by Jupiter with "multiplier not read yet", a store kept in memory only); no
pool was collected for the whole hour before midnight; and from 00:00:52 UTC, with the new day's budget, all 67
CoinGecko-priced assets had their pools within three minutes. The stored state, the pace, the reserves and the panel's wording above are the fix; the calls that bought nothing were removed at the same time ([COINGECKO_BUDGET_REVIEW.md](COINGECKO_BUDGET_REVIEW.md)).

The first measurement of this run found about 22,900 calls a day: pool calls were going out less than half full and
the cross-check made one small call per token batch. Both now fill their calls (busy and quiet pools together fell
from about 15,500 to about 7,700 a day, the cross-check from about 2,900 to 1,700).

Keeping token-wide volume on Jupiter costs no CoinGecko call, and Jupiter is asked exactly as often as when it is the
provider (once per token batch). Serving that volume from CoinGecko's pools at the same 55-second freshness would need
about 9,000 more calls a day — more than the plan allows on average.

Usage is visible to the owner in the diagnostics route (calls by lane and endpoint, refusals, the plan's own monthly
counters from `/key`).

## When CoinGecko is unavailable

- Token data: every token is priced by Jupiter, labelled "via Jupiter", on the same schedule, and token volume was
  Jupiter's already — the product keeps working as it did before the integration. The 15M / 30M covered-pool volume is
  not shown for an asset while Jupiter prices it.
- Market Intelligence: the last good figures stay, with their age, and are marked stale after 40 minutes; nothing is
  blanked or zeroed. Pool listings, fees and the LP Score do not depend on CoinGecko at all.
- With no key, or with both switches off, no CoinGecko request is made and the panel does not exist.

## Configuration

| Name | Kind | Default | Effect |
|---|---|---|---|
| `COINGECKO_API_KEY` | secret | none | The Pro API key. Sent only as a request header to CoinGecko; never logged, never in a URL, never sent to the browser |
| `TOKEN_MARKET_PROVIDER` | var | `jupiter` | `coingecko` = CoinGecko for price, Jupiter for token-wide volume and as the price fallback (needs the key; without it Solume runs on Jupiter alone) |
| `MARKET_ACTIVITY` | var | `off` | `on` = the Market Intelligence panel and its API route (needs the key) |
| `COINGECKO_DAILY_CALLS` | var | `18000` | Solume's own cap on calls per UTC day (500–100,000); the plan cap above can only lower it |

The two switches are independent: the provider can run without the panel and the panel without the provider.

## Known limitations

- CoinGecko's on-chain coverage is not every Solana venue: covered-pool volume is lower than token-wide volume for some
  assets. It is used only where it is labelled as covered-pool volume — the 15M / 30M volume and Market Intelligence.
- Pool figures are refreshed every 2.5–3 minutes (busy) to 20–24 minutes (quiet): a deliberate trade to stay inside the
  call budget. That is the age of Market Intelligence and of the 15M / 30M volume; prices and Jupiter's token volume are
  refreshed every 55 seconds.
- With CoinGecko as provider Solume depends on two services for a full card. If Jupiter is down, CoinGecko-priced
  assets keep their price and lose token volume after 10 minutes; if CoinGecko is down, everything runs on Jupiter. A
  429 from Jupiter pauses the shared token schedule (as it always did), so prices also wait until it resumes.
- A 5M / 1H / 6H / 24H total on the summary tiles and the 15M / 30M total are different measures (token-wide against
  covered pools); each is labelled, and the two are never added together.
- **Premium / discount moves with the price source, within the 1 % price check.** The token / underlying comparison
  uses the card's price. With CoinGecko's last-trade price in place of Jupiter's, the premium or discount of the same
  asset at the same moment differed from production's by a median 0.18 percentage points (90th percentile 0.48, largest
  0.82): 428 pairs over four rounds, each pair fetched by the two apps within 90 seconds, both prices per UI token,
  against the same reference (Saturday 5 December 2026, market closed, so every comparison was against the last
  close). A CoinGecko price more than 1 % from a *current* Jupiter price is not used, which bounds the difference
  whenever Jupiter updated the token within 15 minutes (see
  [when the 1 % tolerance applies](#when-coingeckos-price-cannot-stand-jupiter-whole-and-labelled)); on a later run one
  asset of 66 without a current Jupiter price stood 1.65 % from production's. Within the
  bound, 9 of 58 CoinGecko-priced assets stood in a different convergence-risk band than in production and 1 had the
  other sign — each a premium closer to a band edge than the two prices were to each other. The age of the trade
  behind the price made little difference (trades up to 5 minutes old: largest 0.63 points; 5 to 60 minutes old: 0.82).
  Assets priced by Jupiter reproduced production's figure. The formula is unchanged and the LP Score is not affected.
  Not measured: a live session, when the reference moves while a token's last trade ages; the same 1 % check against
  Jupiter's price is the bound there while that price is current.
- **Quiet hours hand more assets to Jupiter.** A price needs a trade in the last 60 minutes. On a Saturday evening 43 of
  126 assets had none and were priced by Jupiter, labelled; they return by themselves when they trade.
- **Token multipliers need a keyed Solana RPC endpoint on Cloudflare.** A CoinGecko price is divided by the mint's
  Token-2022 UI multiplier, read from the chain (`getMultipleAccounts`, every 30 minutes; kept in memory, so read again
  after every restart). Until a mint's multiplier has been read its asset is priced by Jupiter (`multiplier_unknown`),
  labelled. The reads go through the one Helius key Solume uses (`HELIUS_LANE=on`, `HELIUS_API_KEY_1`), under the
  RPC pool's existing request management: the key is paced, cools when it throttles
  or is refused, and every call is counted against its daily and monthly credit budget. Only the keyed endpoint is
  asked (100 mints a call, against 27,000 credits a day). Measured on a preview Worker with that one key on
  5 December 2026: 298 multipliers read within three minutes of a restart, 555 mints over 55 calls in
  the first 33 minutes, no failure and no throttle; the key's usage carried across the next restart.
  When no key is configured, or the key cannot take a read, it goes to `SOLANA_RPC_URL` if set and then to the keyless
  public endpoints — which do not serve Cloudflare's shared addresses reliably: from a preview Worker on 5 December
  2026, without a key, one answered 401 and the other 429 after a few calls (40 of 287 multipliers in the first
  twenty minutes), while the same endpoint answered every call from a home connection.
- **A pool that starts trading between discoveries is missed until the next one.** Pools are discovered every six
  hours (sooner when the tracked pools fall under 90 % of CoinGecko's token-level volume — a 24-hour measure, which a
  pool that has just started barely moves). Until then a new pool's volume is missing from Market Intelligence and from
  the 15M / 30M covered-pool volume. It matters for tokens that other tokens are launched against: on 5 December 2026
  CoinGecko listed 199 pools for GLDx, 179 of them traded in 24 hours and 80 created in the previous 24 hours (new
  pairs quoted in GLDx on launch venues), and in one measured 5-minute window about half of GLDx's volume was in pools
  that had appeared since the last discovery. Fifteen minutes after a discovery the gap was small (eight assets
  together: 1.6 % of 5M volume, 0.3 % of 1H; one asset 13 % of a thin 5M window). The panel says so beside the
  coverage figure: when the pools were last searched, and that a pool trading since then is not counted yet. Only the
  100 largest pools by 24h volume are read for a token; the coverage figure is their share of CoinGecko's own total.
- **The call budget is tight.** Measured idle use is about 15,000 calls a day against a cap of 18,000. Weekday trading
  and readers opening panels add to it; when the cap is reached, discovery and quiet pools stop first, then
  cross-checks and opened panels, then busy pools, then prices (Jupiter takes over, labelled). Since the pace this
  shows as some reads waiting during the day, with a notice, not as an outage in its last hours. The figures above
  are from before the review of 10 December 2026 ([COINGECKO_BUDGET_REVIEW.md](COINGECKO_BUDGET_REVIEW.md)), which
  brought a simulated weekday to about 13,800–14,700. Over a whole month the plan averages 16,100 a day: a month run at the
  cap from its first day is slowed by the plan cap in its last days, so on a paid plan the busy threshold or the
  intervals would need widening.
- An asset whose pools were never collected says why and until when (`collection` in the activity response): being
  fetched now, waiting for Solume's request allowance (with the time it resumes), CoinGecko pausing Solume (until
  when), or the last request failed (next attempt). It never says "collecting" without a fetch under way.
- After switching provider, the sample-based price changes need their window's worth of history again (a 6H change
  appears after six hours). An ordinary restart does not lose it for trading assets: the stored price series (one point
  about every minute for the last six hours) seeds the samples.
- Buy / sell volume comes from CoinGecko's breakdown; a pool without it contributes volume but no buy / sell split.
