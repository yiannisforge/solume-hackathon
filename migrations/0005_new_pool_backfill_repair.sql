-- Pools found by a rescan (not an asset's first scan) were flagged NEW POOL even
-- when created long before Solume found them (e.g. a dead pool that revived).
-- NEW POOL means a newly created market: a pool created more than 24 h before
-- Solume first saw it is history.
UPDATE pools SET is_backfill = 1
WHERE is_backfill = 0 AND discovered_via = 'reconciliation'
  AND pool_created_at IS NOT NULL AND first_seen - pool_created_at > 86400000;

UPDATE pools SET next_market_refresh_at = 0 WHERE is_backfill = 1 AND first_seen > 1792440000000 AND eligible = 1;
