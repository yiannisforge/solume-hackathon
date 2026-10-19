-- Solume initial schema.
-- All timestamps are INTEGER milliseconds since the Unix epoch (UTC).
-- Mint addresses and pool addresses are base58 strings and are the identity keys.

-- ---------------------------------------------------------------------------
-- Tokenized assets admitted to the universe (VERIFIED / CORROBORATED) plus any
-- that were explicitly REJECTED after admission. Unverified mints live in
-- candidate_assets instead.
-- ---------------------------------------------------------------------------
CREATE TABLE assets (
  mint                   TEXT PRIMARY KEY,
  symbol                 TEXT NOT NULL,
  name                   TEXT NOT NULL,
  issuer                 TEXT,             -- display name, e.g. "xStocks", "Backpack Securities"
  issuer_id              TEXT,             -- normalized slug, e.g. "xstocks"
  asset_type             TEXT NOT NULL DEFAULT 'other',
  underlying_symbol      TEXT,
  underlying_name        TEXT,
  isin                   TEXT,
  logo_url               TEXT,
  verification_status    TEXT NOT NULL CHECK (verification_status IN ('verified', 'corroborated', 'rejected')),
  verification_source    TEXT,             -- source_id of the strongest evidence
  verification_evidence  TEXT,             -- JSON summary of the strongest evidence
  status_override        TEXT CHECK (status_override IS NULL OR status_override IN ('verified', 'corroborated', 'rejected')),
  status_override_reason TEXT,
  first_seen             INTEGER NOT NULL,
  last_seen              INTEGER NOT NULL, -- last time any source listed this mint
  verified_at            INTEGER,
  is_backfill            INTEGER NOT NULL DEFAULT 0, -- admitted during a source's first sync (not "new")
  listing_active         INTEGER NOT NULL DEFAULT 1, -- issuer reports the product as active/transferable
  market_hint_usd        REAL,             -- third-party liquidity hint used only to prioritise reconciliation
  has_markets            INTEGER NOT NULL DEFAULT 0,
  presence_checked_at    INTEGER,
  next_presence_check_at INTEGER NOT NULL DEFAULT 0,
  pools_reconciled_at    INTEGER,
  next_reconcile_at      INTEGER NOT NULL DEFAULT 0,
  metadata_json          TEXT
);
CREATE INDEX idx_assets_status ON assets (verification_status);
CREATE INDEX idx_assets_issuer ON assets (issuer_id);
CREATE INDEX idx_assets_type ON assets (asset_type);
CREATE INDEX idx_assets_first_seen ON assets (first_seen);
CREATE INDEX idx_assets_presence_due ON assets (next_presence_check_at);
CREATE INDEX idx_assets_reconcile_due ON assets (has_markets, next_reconcile_at);

-- ---------------------------------------------------------------------------
-- Structured, append/refresh-only evidence linking an exact mint to a product.
-- Keyed by mint (not a foreign key) so candidates can accumulate evidence too.
-- ---------------------------------------------------------------------------
CREATE TABLE verification_evidence (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_mint        TEXT NOT NULL,
  source_id         TEXT NOT NULL,
  source_type       TEXT NOT NULL CHECK (source_type IN ('issuer_api', 'issuer_dataset', 'independent_registry', 'heuristic', 'manual')),
  strength          TEXT NOT NULL CHECK (strength IN ('first_party', 'third_party', 'heuristic', 'manual')),
  evidence_type     TEXT NOT NULL,     -- exact_mint_listing | heuristic_match | manual_verification | manual_rejection
  source_reference  TEXT,              -- URL or record id at the source
  issuer_id         TEXT,              -- issuer the source attributes this mint to
  first_observed_at INTEGER NOT NULL,
  observed_at       INTEGER NOT NULL,
  metadata_json     TEXT,
  UNIQUE (asset_mint, source_id, evidence_type)
);
CREATE INDEX idx_evidence_mint ON verification_evidence (asset_mint);
CREATE INDEX idx_evidence_source ON verification_evidence (source_id, observed_at);

-- ---------------------------------------------------------------------------
-- Mints seen in market activity that might be tokenized assets but are not
-- proven. Never shown in the main scanner.
-- ---------------------------------------------------------------------------
CREATE TABLE candidate_assets (
  mint           TEXT PRIMARY KEY,
  symbol         TEXT,
  name           TEXT,
  first_seen     INTEGER NOT NULL,
  last_seen      INTEGER NOT NULL,
  source_pool    TEXT,
  source_dex     TEXT,
  reason         TEXT NOT NULL,
  score          INTEGER NOT NULL DEFAULT 0,
  evidence_json  TEXT,
  status         TEXT NOT NULL DEFAULT 'candidate' CHECK (status IN ('candidate', 'review', 'rejected', 'promoted')),
  status_note    TEXT,
  status_changed_at INTEGER
);
CREATE INDEX idx_candidates_status ON candidate_assets (status, last_seen);

-- ---------------------------------------------------------------------------
-- DEX pools. Economic identity = (network, address). The DEX is a free-form id
-- supplied by the market-data provider: there is deliberately no DEX enum.
-- A pool belongs to an asset when either side's mint equals the asset mint.
-- ---------------------------------------------------------------------------
CREATE TABLE pools (
  network           TEXT NOT NULL,
  address           TEXT NOT NULL,
  dex_id            TEXT NOT NULL,
  dex_name          TEXT,
  name              TEXT,
  rwa_mint          TEXT,            -- primary tokenized-asset side (base preferred)
  base_mint         TEXT NOT NULL,
  quote_mint        TEXT NOT NULL,
  base_symbol       TEXT,
  quote_symbol      TEXT,
  pool_type         TEXT,            -- e.g. "DLMM" (from enrichment)
  bin_step          INTEGER,         -- only set by an enrichment provider that reports it
  fee_info          TEXT,            -- JSON from enrichment
  pool_created_at   INTEGER,         -- on-chain creation time reported by the provider
  first_seen        INTEGER NOT NULL,-- first time Solume saw the pool
  last_seen         INTEGER NOT NULL,
  discovered_via    TEXT NOT NULL,   -- new_pool_feed | reconciliation | presence_sweep
  is_backfill       INTEGER NOT NULL DEFAULT 0,
  enrichment_source TEXT,
  enrichment_status TEXT,            -- ok | not_applicable | error
  enriched_at       INTEGER,
  enrichment_json   TEXT,
  metadata_json     TEXT,
  next_market_refresh_at INTEGER NOT NULL DEFAULT 0,
  market_last_attempt_at INTEGER,
  market_last_error TEXT,
  PRIMARY KEY (network, address)
) WITHOUT ROWID;
CREATE INDEX idx_pools_base ON pools (base_mint);
CREATE INDEX idx_pools_quote ON pools (quote_mint);
CREATE INDEX idx_pools_rwa ON pools (rwa_mint);
CREATE INDEX idx_pools_first_seen ON pools (first_seen);
CREATE INDEX idx_pools_dex ON pools (dex_id);
CREATE INDEX idx_pools_enrich ON pools (dex_id, enriched_at);
CREATE INDEX idx_pools_refresh_due ON pools (next_market_refresh_at);

-- ---------------------------------------------------------------------------
-- Last known-good market state per pool (updated in place, not appended).
-- Failed refreshes never overwrite it; staleness is judged from captured_at.
-- ---------------------------------------------------------------------------
CREATE TABLE pool_market_state (
  network          TEXT NOT NULL,
  pool_address     TEXT NOT NULL,
  captured_at      INTEGER NOT NULL,  -- when the provider data was fetched
  source           TEXT NOT NULL,
  base_price_usd   REAL,
  quote_price_usd  REAL,
  volume_5m        REAL,
  volume_1h        REAL,
  volume_6h        REAL,
  volume_24h       REAL,
  change_5m        REAL,              -- base-token price change %, as reported by the provider
  change_1h        REAL,
  change_6h        REAL,
  change_24h       REAL,
  liquidity_usd    REAL,
  fdv_usd          REAL,
  txns_json        TEXT,
  PRIMARY KEY (network, pool_address)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- Materialised per-asset market summary, recomputed after market refreshes.
-- The main scanner reads only this table + assets.
-- ---------------------------------------------------------------------------
CREATE TABLE asset_market_summary (
  mint              TEXT PRIMARY KEY,
  computed_at       INTEGER NOT NULL,
  data_as_of        INTEGER,          -- oldest capture among pools that drive the numbers
  price_usd         REAL,
  price_pool        TEXT,
  change_5m         REAL,
  change_1h         REAL,
  change_6h         REAL,
  change_24h        REAL,
  volume_5m         REAL NOT NULL DEFAULT 0,
  volume_1h         REAL NOT NULL DEFAULT 0,
  volume_6h         REAL NOT NULL DEFAULT 0,
  volume_24h        REAL NOT NULL DEFAULT 0,
  liquidity_usd     REAL,
  pool_count        INTEGER NOT NULL DEFAULT 0,
  priced_pool_count INTEGER NOT NULL DEFAULT 0,
  dex_ids           TEXT NOT NULL DEFAULT '', -- ",dex-a,dex-b," for filtering
  dex_breakdown_json TEXT,           -- per-timeframe volume by DEX
  sparkline_json    TEXT,            -- per-timeframe downsampled price points
  newest_pool_first_seen INTEGER
);
CREATE INDEX idx_summary_vol_5m ON asset_market_summary (volume_5m);
CREATE INDEX idx_summary_vol_1h ON asset_market_summary (volume_1h);
CREATE INDEX idx_summary_vol_6h ON asset_market_summary (volume_6h);
CREATE INDEX idx_summary_vol_24h ON asset_market_summary (volume_24h);

-- ---------------------------------------------------------------------------
-- Lightweight price series for sparklines: one row per asset holding a bounded
-- JSON array of [ts, price] points (fine resolution recently, coarse older,
-- dropped after 25h). Bounded by construction; no unbounded snapshot table.
-- ---------------------------------------------------------------------------
CREATE TABLE price_series (
  mint        TEXT PRIMARY KEY,
  updated_at  INTEGER NOT NULL,
  points_json TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Health and cursors for sources, providers and jobs.
-- ---------------------------------------------------------------------------
CREATE TABLE source_sync_state (
  source_id            TEXT PRIMARY KEY,
  kind                 TEXT NOT NULL CHECK (kind IN ('rwa_source', 'market_provider', 'dex_enrichment', 'job')),
  label                TEXT,
  status               TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('healthy', 'degraded', 'failing', 'disabled', 'unknown')),
  last_attempt         INTEGER,
  last_success         INTEGER,
  last_failure         INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  error                TEXT,
  cooldown_until       INTEGER,
  cursor               TEXT,
  stats_json           TEXT
);

-- ---------------------------------------------------------------------------
-- Shared per-minute call budget for rate-limited providers (all cron
-- invocations draw from the same window). Rows older than an hour are purged.
-- ---------------------------------------------------------------------------
CREATE TABLE rate_limit_windows (
  provider     TEXT NOT NULL,
  window_start INTEGER NOT NULL,
  used         INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider, window_start)
) WITHOUT ROWID;

-- ---------------------------------------------------------------------------
-- Structural discovery history (asset admitted, pool discovered, candidate
-- created, status changed). Retained 90 days.
-- ---------------------------------------------------------------------------
CREATE TABLE discovery_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at INTEGER NOT NULL,
  event_type  TEXT NOT NULL,
  mint        TEXT,
  pool        TEXT,
  source      TEXT,
  detail_json TEXT
);
CREATE INDEX idx_events_time ON discovery_events (occurred_at);
CREATE INDEX idx_events_type ON discovery_events (event_type, occurred_at);
