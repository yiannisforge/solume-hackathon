-- Timeframe and sort are chosen from the badge's own list widget: UP / DOWN
-- move, SELECT chooses, CANCEL leaves things as they were.

local api = require("lib.api")
local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")

local M = {}
M.__index = M

local TF_TITLE = { ["5m"] = "5 minutes", ["15m"] = "15 minutes", ["30m"] = "30 minutes", ["1h"] = "1 hour", ["6h"] = "6 hours", ["24h"] = "24 hours" }
local CURRENT = "\226\128\162"   -- a bullet beside the current choice

-- args: kind = "tf" | "sort"
function M.new(args)
  local self = setmetatable({}, M)
  self.kind = args.kind == "sort" and "sort" or "tf"
  return self
end

function M:enter()
  local u = {}
  local s = app.settings
  local items, current = {}, 1
  if self.kind == "tf" then
    u.head = K.header("Timeframe")
    for i = 1, #api.TIMEFRAMES do
      local tf = api.TIMEFRAMES[i]
      if tf == s.tf then current = i end
      items[i] = { title = TF_TITLE[tf], right = tf == s.tf and (api.TF_LABEL[tf] .. " " .. CURRENT) or api.TF_LABEL[tf] }
    end
  else
    u.head = K.header("Sort by")
    for i = 1, #api.SORTS do
      local sort = api.SORTS[i]
      if sort.code == s.sort then current = i end
      items[i] = { title = sort.title, sub = sort.sub, right = sort.code == s.sort and CURRENT or "" }
    end
  end
  -- From the header to the footer: 180 px, five of the list's 36 px rows.
  local top = T.HEAD_H
  local h = T.FOOT_Y - top
  -- The list writes in the badge theme's colours: dark text in the Light theme,
  -- which needs the theme's own light background behind it instead of the navy.
  if T.light() then ui.rect(0, top, T.W, h, { color = "bg" }) end
  u.list = ui.list(0, top, T.W, h, items, { on_select = function(i) self:choose(i) end })
  u.list:select(current)
  K.accent()
  u.foot = K.footer()
  K.hint(u.foot, "SELECT choose   CANCEL back")
  self.ui = u
end

function M:choose(i)
  if self.done then return end
  self.done = true
  local s = app.settings
  if self.kind == "tf" then
    local tf = api.TIMEFRAMES[i]
    if tf and tf ~= s.tf then
      s.tf = tf
      app.save()
      app.timeframe_changed()
    end
  else
    local sort = api.SORTS[i]
    if sort and sort.code ~= s.sort then
      s.sort = sort.code
      app.save()
      local list = app.stack[1]
      if list and list.reload then list:reload(true) end
    end
  end
  -- The list is still handling the key that chose: close once it has returned.
  timer.after(20, function()
    if app.top() == self then app.pop() end
  end)
end

function M:key(k, rep)
  if k == "back" then
    if not self.done then return app.back(rep) end
    return true
  end
  return true
end

return M
