-- 0006 ran a minute before the new code went live; the previous version's cron
-- tick in between re-created GeckoTerminal's health row. The current code has
-- no GeckoTerminal provider, so this cleanup is final.
DELETE FROM source_sync_state WHERE source_id LIKE 'market:geckoterminal%';
DELETE FROM rate_limit_windows WHERE provider LIKE 'market:geckoterminal%';
