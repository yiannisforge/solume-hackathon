-- Pool fees, DEX-native enrichment and pair-label repair.

-- Trading fees per window as reported by the pool's DEX (Meteora, Raydium, Orca):
-- {"1h":{"usd":60.1,"estimated":false},"24h":{"usd":94.3,"estimated":false}}.
-- Absent windows mean "no reliable figure" (shown as —).
ALTER TABLE pool_market_state ADD COLUMN fees_json TEXT;

-- Per-side symbols were overwritten by sources listing the two sides in the
-- opposite order (Raydium "WSOL / MSFTx" vs GeckoTerminal "MSFTx / SOL"), so a
-- side could carry the other mint's symbol ("SOL / SOL"). Re-derive every
-- symbol from the exact mint: canonical quotes by mint, assets from their own row.
UPDATE pools SET base_symbol = 'SOL' WHERE base_mint = 'So11111111111111111111111111111111111111112' AND base_symbol IS NOT 'SOL';
UPDATE pools SET quote_symbol = 'SOL' WHERE quote_mint = 'So11111111111111111111111111111111111111112' AND quote_symbol IS NOT 'SOL';
UPDATE pools SET base_symbol = 'USDC' WHERE base_mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' AND base_symbol IS NOT 'USDC';
UPDATE pools SET quote_symbol = 'USDC' WHERE quote_mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' AND quote_symbol IS NOT 'USDC';
UPDATE pools SET base_symbol = (SELECT a.symbol FROM assets a WHERE a.mint = pools.base_mint)
  WHERE base_mint IN (SELECT mint FROM assets) AND base_symbol IS NOT (SELECT a.symbol FROM assets a WHERE a.mint = pools.base_mint);
UPDATE pools SET quote_symbol = (SELECT a.symbol FROM assets a WHERE a.mint = pools.quote_mint)
  WHERE quote_mint IN (SELECT mint FROM assets) AND quote_symbol IS NOT (SELECT a.symbol FROM assets a WHERE a.mint = pools.quote_mint);

-- Market state written by a source with the opposite orientation may carry
-- swapped base/quote prices; refresh those pools on the next tick.
UPDATE pools SET next_market_refresh_at = 0 WHERE eligible = 1;
