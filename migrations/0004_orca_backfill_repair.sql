-- The Orca pool source (added 2026-10-19 ~22:26 UTC) found existing Orca pools
-- on assets that had already been scanned. Orca reports no creation time, so
-- those long-standing pools were flagged NEW POOL. Mark them as history.
-- (The discovery rule now treats a source's first scan of an asset as backfill.)
UPDATE pools SET is_backfill = 1
WHERE dex_id = 'orca' AND discovered_via = 'reconciliation' AND pool_created_at IS NULL
  AND is_backfill = 0 AND first_seen >= 1792448400000;

-- Pool summaries carry the newest non-backfill pool; recompute on the next tick.
UPDATE pools SET next_market_refresh_at = 0 WHERE dex_id = 'orca' AND eligible = 1;
