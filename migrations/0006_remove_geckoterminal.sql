-- GeckoTerminal is no longer a Solume data provider (server or browser).

-- Its health rows and call-budget windows.
DELETE FROM source_sync_state WHERE source_id LIKE 'market:geckoterminal%';
DELETE FROM rate_limit_windows WHERE provider LIKE 'market:geckoterminal%';

-- Background pool state last written by GeckoTerminal: drop its short-window
-- volumes, price changes and transactions so no old figure can resurface.
-- (Displayed values come only from live native sources, ≤ 60 s.)
UPDATE pool_market_state
SET volume_5m = NULL, volume_1h = NULL, volume_6h = NULL,
    change_5m = NULL, change_1h = NULL, change_6h = NULL, change_24h = NULL, txns_json = NULL
WHERE source = 'market:geckoterminal';
