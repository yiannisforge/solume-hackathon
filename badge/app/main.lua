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
--   lib/splash.lua   the splash (art/logo.png, art/wordmark.png)

local app = require("lib.app")

-- A screen's code is loaded when the screen is first opened, so that starting
-- the app reads and compiles only what the splash and the list need.
app.screens.splash = function() return require("lib.splash") end
app.screens.markets = function() return require("lib.markets") end
app.screens.asset = function() return require("lib.asset") end
app.screens.pool = function() return require("lib.pool") end
app.screens.qr = function() return require("lib.qr") end
app.screens.menu = function() return require("lib.menu") end

-- Markets, under the splash for the first second and a half.
app.load()
app.launch("markets")

-- Once a second: the visible screen refreshes its data when due and redraws
-- what time changes (ages, and values going stale).
timer.every(1000, app.tick)

function on_key(key, rep)
  return app.key(key, rep)
end

function on_exit()
  app.save()
end
