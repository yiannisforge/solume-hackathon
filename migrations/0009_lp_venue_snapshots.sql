-- Phase 2 multi-DEX LP Scores: research snapshots record which venue the existing
-- best_sol_pool / best_usdc_pool belong to (always Meteora so far; NULL for rows
-- captured before this migration), and a narrow table keeps the best scoreable
-- pool per venue and quote so venue-specific scoring can be evaluated later.
-- Existing rows and columns are untouched.
ALTER TABLE underlying_snapshots ADD COLUMN best_sol_dex TEXT;
ALTER TABLE underlying_snapshots ADD COLUMN best_usdc_dex TEXT;

CREATE TABLE lp_venue_snapshots (
  bucket_at  INTEGER NOT NULL,   -- 5-minute bucket start, unix ms (UTC); same bucket as underlying_snapshots
  mint       TEXT NOT NULL,      -- exact Solana mint
  dex        TEXT NOT NULL,      -- meteora | raydium | orca (the percentile universe the score is relative to)
  quote      TEXT NOT NULL,      -- SOL | USDC
  pool       TEXT NOT NULL,      -- best scoreable pool of that venue and quote at capture time
  lp_1h      REAL,               -- its 1H LP Score within that venue
  tvl        REAL,
  vol_1h     REAL,
  fees_1h    REAL,               -- LP-attributable 1H fees
  PRIMARY KEY (mint, bucket_at, dex, quote)
);
CREATE INDEX idx_lp_venue_snapshots_bucket ON lp_venue_snapshots (bucket_at);
