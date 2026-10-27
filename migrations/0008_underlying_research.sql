-- Underlying Market Intelligence v1: 5-minute research snapshots of each mapped
-- tokenized asset against its underlying reference. One row per (mint, bucket);
-- inserts are INSERT OR IGNORE so a retried capture cannot duplicate a bucket.
-- Retained 90 days by default (housekeeping, bounded deletes). Nothing here is
-- shown as a current market value.
CREATE TABLE underlying_snapshots (
  bucket_at          INTEGER NOT NULL,   -- 5-minute bucket start, unix ms (UTC)
  mint               TEXT NOT NULL,      -- exact Solana mint
  captured_at        INTEGER NOT NULL,
  symbol             TEXT NOT NULL,      -- token symbol at capture time
  issuer_id          TEXT,
  underlying_symbol  TEXT NOT NULL,
  ref_price          REAL,               -- underlying reference price (USD)
  ref_at             INTEGER,            -- reference timestamp (quote / trade / bar time; close instant for a last close)
  ref_kind           TEXT,               -- quote_mid | trade | minute_bar | overnight_quote | last_close
  ref_feed           TEXT,               -- iex | overnight | sip_daily | iex_daily
  session            TEXT NOT NULL,      -- overnight | pre_market | core | after_hours | closed | unknown
  token_price        REAL,               -- live Jupiter headline price (USD)
  token_at           INTEGER,
  divergence_pct     REAL,               -- ((token / ref) - 1) * 100; NULL when withheld
  best_sol_pool      TEXT,               -- best eligible SOL pool (LP Score when ranked, else highest 1H volume)
  best_usdc_pool     TEXT,
  sol_tvl            REAL,
  usdc_tvl           REAL,
  sol_vol_1h         REAL,
  usdc_vol_1h        REAL,
  sol_vol_24h        REAL,
  usdc_vol_24h       REAL,
  sol_fees_1h        REAL,
  usdc_fees_1h       REAL,
  sol_lp_1h          REAL,               -- 1H LP Score of that pool (NULL while the universe is warming up)
  usdc_lp_1h         REAL,
  sol_vol_tvl_1h     REAL,
  usdc_vol_tvl_1h    REAL,
  token_vol_1h       REAL,
  token_vol_24h      REAL,
  transfer_fee_bps   INTEGER,
  unavailable        TEXT,               -- why no reference / divergence (see shared/underlying.ts)
  PRIMARY KEY (mint, bucket_at)
) WITHOUT ROWID;
CREATE INDEX idx_underlying_snapshots_bucket ON underlying_snapshots (bucket_at);
