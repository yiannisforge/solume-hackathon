-- Solume on the badge: colours and the screen grid.
--
-- Colours are fixed 0xRRGGBB values, not the badge's theme names: Solume's midnight
-- navy stays the same whichever theme (dark / light) the badge is set to.

local T = {}

T.BG = 0x070B1E       -- midnight navy (Solume --bg)
T.PANEL = 0x0B1130    -- header, footer (--bg-2)
T.RAISED = 0x161D48   -- chips
T.LINE = 0x1E2756     -- hairlines
T.SELECT = 0x2B1B66   -- the selected row: purple wash on navy

T.TEXT = 0xF4F6FF
T.DIM = 0x8E97BF
T.FAINT = 0x5D6690

T.PURPLE = 0x9945FF   -- Solana purple
T.GREEN = 0x14F195    -- Solana green
T.BLUE = 0x9DC9FF

T.UP = 0x34D399
T.DOWN = 0xFB7185
T.WARN = 0xFBBF24
T.STALE = 0xC9A545    -- a value kept from a late refresh

-- The app area is 320 x 218 below the badge's status bar.
T.W = 320
T.H = 218
T.HEAD_H = 22
T.BAR_Y = 27          -- toolbar chips
T.BAR_H = 18
T.FOOT_H = 16
T.FOOT_Y = T.H - T.FOOT_H
T.ROW_H = 17          -- a table row (12 px text)

-- Whether the badge is set to its Light theme. Only the badge's own list widget
-- (the menus) follows the theme: its text is then dark, and needs a light
-- surface under it. There is no setting to read, so one pixel is drawn in the
-- theme's background colour on a canvas, and looked at.
function T.light()
  if not ui.canvas then return false end
  local ok, light = pcall(function()
    local c = ui.canvas(0, 0, 1, 1)
    c:pixel(0, 0, "bg")
    local v = c:get(0, 0)
    c:remove()
    return v ~= nil and (v >> 16) & 0xFF > 0x80
  end)
  return ok and light == true
end

-- LP Score tiers, as on solume.fun: 90+ strong, 75+ lighter, 50+ plain, below neutral.
function T.lp_color(score)
  if score >= 90 then return T.GREEN end
  if score >= 75 then return T.BLUE end
  if score >= 50 then return T.TEXT end
  return T.DIM
end

return T
