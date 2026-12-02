-- The splash: the Solume symbol with the wordmark under it, on the app's navy,
-- for a second and a half when the app starts. The first Markets request is
-- already on its way meanwhile (lib/app.lua launch), so the list is often there
-- when the splash leaves; if it is not, Markets shows its own loading or error
-- state as always.
--
-- The two pictures are the website's brand images, resized for the badge
-- (badge/scripts/splash-art.mjs): PNGs with a palette, their soft edges already
-- blended over the navy, because a badge draws a pixel solid or not at all.

local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")

local M = {}
M.__index = M

local SHOW_MS = 1500

-- The symbol is 96 x 96, the wordmark 129 x 30, 16 px apart, centred together.
local LOGO = { path = "art/logo.png", x = 112, y = 38 }
local WORD = { path = "art/wordmark.png", x = 96, y = 150 }

function M.new()
  return setmetatable({}, M)
end

function M:enter()
  ui.bg(T.BG)
  -- ui.image is Solana OS 0.5.9; without it, or should a picture not load, the name alone.
  local drawn = ui.image ~= nil and pcall(function()
    ui.image(LOGO.x, LOGO.y, LOGO.path)
    ui.image(WORD.x, WORD.y, WORD.path)
  end)
  if not drawn then
    ui.clear()
    ui.bg(T.BG)
    K.label(0, 92, "SOLUME", { size = 32, color = T.TEXT, w = T.W, align = "center" })
  end
  self.ui = {}
  -- Entered once: the splash is never covered, and nothing opens it again.
  timer.after(SHOW_MS, function()
    if app.top() == self then app.pop() end
  end)
end

-- CANCEL leaves the app, as on the first screen; nothing else does anything yet.
function M:key(k)
  return k ~= "back"
end

return M
