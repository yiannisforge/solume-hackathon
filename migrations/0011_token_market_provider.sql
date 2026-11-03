-- Token-market provider switch (TOKEN_MARKET_PROVIDER = gmgn | jupiter). Additive only.
-- 15M / 30M token figures (GMGN: the last 3 / 6 complete 5-minute candles; Jupiter has none: NULL).
ALTER TABLE token_market_state ADD COLUMN volume_15m REAL;
ALTER TABLE token_market_state ADD COLUMN volume_30m REAL;
ALTER TABLE token_market_state ADD COLUMN change_15m REAL;
ALTER TABLE token_market_state ADD COLUMN change_30m REAL;

-- The provider whose prices a series holds: a series is restarted when the provider changes (never mixed).
ALTER TABLE price_series ADD COLUMN source TEXT;
