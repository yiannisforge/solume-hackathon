-- Solume 0002: Jupiter token-level market state, customer-facing pool
-- eligibility (canonical USDC / WSOL quote, no Pump.fun) and Token-2022
-- transfer-fee inspection.

-- ---------------------------------------------------------------------------
-- Token-level market state (headline price / change / volume), one row per
-- asset, updated in place from the Jupiter Tokens API.
-- ---------------------------------------------------------------------------
CREATE TABLE token_market_state (
  mint                TEXT PRIMARY KEY,
  captured_at         INTEGER NOT NULL,   -- when Solume fetched it
  provider_updated_at INTEGER,            -- provider's own updatedAt
  source              TEXT NOT NULL,
  price_usd           REAL,
  liquidity_usd       REAL,
  volume_5m           REAL,
  volume_1h           REAL,
  volume_6h           REAL,
  volume_24h          REAL,
  change_5m           REAL,
  change_1h           REAL,
  change_6h           REAL,
  change_24h          REAL,
  next_refresh_at     INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
-- Deliberately no secondary indexes: rows are rewritten every minute for active
-- assets and D1 bills each index entry as an extra row written. ~3k rows sort
-- cheaply in memory.

-- Same reasoning for the per-minute summary rows (sparkline updates).
DROP INDEX IF EXISTS idx_summary_vol_5m;
DROP INDEX IF EXISTS idx_summary_vol_1h;
DROP INDEX IF EXISTS idx_summary_vol_6h;
DROP INDEX IF EXISTS idx_summary_vol_24h;

-- ---------------------------------------------------------------------------
-- Pool eligibility: the asset side paired with canonical USDC or WSOL, on a
-- DEX outside the Pump.fun family. Ineligible rows are kept as raw discovery
-- history but never refreshed, counted or shown.
-- ---------------------------------------------------------------------------
ALTER TABLE pools ADD COLUMN eligible INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pools ADD COLUMN quote_kind TEXT;   -- 'USDC' | 'SOL'

UPDATE pools SET
  eligible = CASE
    WHEN lower(dex_id) IN ('pump-fun', 'pumpfun', 'pump_fun', 'pumpswap', 'pump-swap') THEN 0
    WHEN base_mint = rwa_mint AND quote_mint IN ('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'So11111111111111111111111111111111111111112') THEN 1
    WHEN quote_mint = rwa_mint AND base_mint IN ('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'So11111111111111111111111111111111111111112') THEN 1
    ELSE 0 END,
  quote_kind = CASE
    WHEN 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' IN (base_mint, quote_mint) THEN 'USDC'
    WHEN 'So11111111111111111111111111111111111111112' IN (base_mint, quote_mint) THEN 'SOL'
    ELSE NULL END;

CREATE INDEX idx_pools_eligible ON pools (eligible, rwa_mint);

-- Summaries were computed over all pools; they are rebuilt (eligible only) by
-- the market tick, which recomputes any asset with eligible pools and no summary.
DELETE FROM asset_market_summary;

-- ---------------------------------------------------------------------------
-- Token-2022 transfer-fee inspection (read directly from the mint account).
-- ---------------------------------------------------------------------------
ALTER TABLE assets ADD COLUMN token_program TEXT;                       -- 'spl-token' | 'token-2022'
ALTER TABLE assets ADD COLUMN has_transfer_fee INTEGER;                 -- TransferFeeConfig extension present
ALTER TABLE assets ADD COLUMN current_transfer_fee_bps INTEGER;
ALTER TABLE assets ADD COLUMN max_transfer_fee TEXT;                    -- raw u64 (token base units)
ALTER TABLE assets ADD COLUMN pending_transfer_fee_bps INTEGER;         -- newer fee not yet in effect
ALTER TABLE assets ADD COLUMN pending_transfer_fee_epoch INTEGER;
ALTER TABLE assets ADD COLUMN transfer_fee_config_authority_present INTEGER;
ALTER TABLE assets ADD COLUMN transfer_fee_last_checked INTEGER;
ALTER TABLE assets ADD COLUMN token_extensions TEXT;                    -- JSON array of Token-2022 extension names

-- Free DEX-native pool discovery (Meteora / Raydium) per asset.
ALTER TABLE assets ADD COLUMN free_pool_sync_at INTEGER;
CREATE INDEX idx_assets_fee_checked ON assets (transfer_fee_last_checked);
