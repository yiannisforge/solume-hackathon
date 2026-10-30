-- Session-transition research: make each five-minute snapshot reconstructable
-- relative to the US regular-market open (holiday / early-close / DST aware, from
-- the Alpaca calendar) and record the asset's tracked DEX activity by venue, so
-- pre-open / post-open behaviour can be analysed per venue without replaying
-- live data. All columns are nullable; existing rows and columns are untouched.
ALTER TABLE underlying_snapshots ADD COLUMN session_open_at INTEGER;      -- regular-market open of the snapshot's trading day, unix ms (NULL: no trading day / unknown)
ALTER TABLE underlying_snapshots ADD COLUMN minutes_from_open INTEGER;    -- bucket_at − session_open_at in minutes (negative before the open)
ALTER TABLE underlying_snapshots ADD COLUMN dex_vol_1h_meteora REAL;      -- Σ live 1H volume over the asset's eligible Meteora pools (NULL when any active pool lacks the figure)
ALTER TABLE underlying_snapshots ADD COLUMN dex_vol_1h_raydium REAL;      -- same for Raydium (on-chain rolling 1H; NULL while any active pool is unmonitored or warming)
ALTER TABLE underlying_snapshots ADD COLUMN dex_vol_1h_orca REAL;
ALTER TABLE underlying_snapshots ADD COLUMN dex_fees_1h_meteora REAL;     -- Σ LP-attributable 1H fees, same completeness rule
ALTER TABLE underlying_snapshots ADD COLUMN dex_fees_1h_raydium REAL;
ALTER TABLE underlying_snapshots ADD COLUMN dex_fees_1h_orca REAL;
