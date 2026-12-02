-- Solume for the Solana Breakpoint badge.
--
-- A handheld view of solume.fun: verified tokenized stocks and RWAs on Solana,
-- their price, change and token volume, the SOL and USDC LP Scores of their
-- Meteora pools (DLMM, DLMM Pro, DAMM v2), and each pool's volume, LP fees and
-- liquidity, in six timeframes. QR codes lead to the token's GMGN chart and to
-- the exact pool on Meteora.
--
-- Everything comes from Solume's read-only badge API (lib/api.lua), refreshed
-- every 30 seconds; the app sends nothing but those requests and keeps only
-- three settings (timeframe, sort, display currency) on the badge.
--
--   lib/api.lua      the API, its fields and the freshness rules
--   lib/fmt.lua      figures as text, and how wide text is
--   lib/theme.lua    colours and the screen grid
--   lib/kit.lua      header, toolbar, table text, selection, key hints
--   lib/app.lua      settings, the screen stack, the refresh cycle
--   lib/markets.lua  the list        lib/asset.lua  an asset and its pools
--   lib/pool.lua     a pool          lib/qr.lua     a QR code
--   lib/menu.lua     timeframe and sort

local app = require("lib.app")

app.screens.markets = require("lib.markets")
app.screens.asset = require("lib.asset")
app.screens.pool = require("lib.pool")
app.screens.qr = require("lib.qr")
app.screens.menu = require("lib.menu")

app.load()
app.push("markets")

-- Once a second: the visible screen refreshes its data when due and redraws
-- what time changes (ages, and values going stale).
timer.every(1000, app.tick)

function on_key(key, rep)
  return app.key(key, rep)
end

function on_exit()
  app.save()
end
