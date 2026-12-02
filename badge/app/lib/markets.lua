-- Markets: the verified tokenized stocks and RWAs with a Meteora pool, eight to
-- a page, in the chosen timeframe and sort.
--
--   UP / DOWN    move through the rows (UP from the first row: the toolbar)
--   LEFT / RIGHT previous / next page
--   SELECT       open the asset
--   toolbar      timeframe, sort, USD / SOL, refresh

local api = require("lib.api")
local F = require("lib.fmt")
local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")
local poll = app.poll

local M = {}
M.__index = M

local PAGE = 8
local ROWS_Y = 64
local HEAD_Y = 49

-- Columns: x and width (right-aligned ones). The symbol also gets whatever the
-- price beside it leaves free, so its own column is only as wide as most symbols.
local SYM_X, SYM_W = 6, 70
local PRICE_X, PRICE_W = 76, 65
local CHG_X, CHG_W = 143, 52
local METRIC_X, METRIC_W = 197, 52
local LPS_X, LPS_W = 253, 31
local LPU_X, LPU_W = 287, 31

local METRIC_HEAD = { vol = "VOL", pool = "P.VOL", ratio = "V/TVL" }

local HINTS = {
  rows = "SELECT open   < > page   CANCEL exit",
  "SELECT timeframe   DOWN list",
  "SELECT sort order   DOWN list",
  "SELECT USD / SOL   DOWN list",
  "SELECT refresh now   DOWN list",
}

function M.new()
  local self = setmetatable({}, M)
  poll.init(self)
  self.offset = 0
  self.sel = 1
  self.focus = "rows"
  self.chip = 1
  return self
end

function M:fetch(manual, cb)
  local s = app.settings
  api.markets(s.tf, s.sort, self.offset, PAGE, manual, cb)
end

-- The page asked for is past the end (the list got shorter): go to the last page.
function M:loaded(data)
  if #data.rows == 0 and data.total > 0 and self.offset > 0 then
    self.offset = ((data.total - 1) // PAGE) * PAGE
    poll.reload(self, false)
  end
end

function M:reload(first_page)
  if first_page then
    self.offset = 0
    self.sel = 1
  end
  poll.reload(self, false)
end

function M:enter()
  local u = {}
  u.head = K.header("SOLUME")
  u.page = K.text(80, 5, "", T.DIM)
  K.accent()
  u.bar = K.toolbar({ 44, 112, 48, 92 })
  u.cols = {
    sym = K.text(SYM_X, HEAD_Y, "ASSET", T.FAINT),
    price = K.right(PRICE_X, PRICE_W, HEAD_Y, "PRICE", T.FAINT),
    chg = K.right(CHG_X, CHG_W, HEAD_Y, "", T.FAINT),
    metric = K.right(METRIC_X, METRIC_W, HEAD_Y, "", T.FAINT),
    lps = K.right(LPS_X, LPS_W, HEAD_Y, "LP S", T.FAINT),
    lpu = K.right(LPU_X, LPU_W, HEAD_Y, "LP U", T.FAINT),
  }
  u.sel = K.selection(T.ROW_H)
  u.rows = {}
  for i = 1, PAGE do
    local y = ROWS_Y + (i - 1) * T.ROW_H + 2
    u.rows[i] = {
      sym = K.text(SYM_X + 4, y, ""),
      price = K.right(PRICE_X, PRICE_W, y, ""),
      chg = K.right(CHG_X, CHG_W, y, ""),
      metric = K.right(METRIC_X, METRIC_W, y, ""),
      lps = K.right(LPS_X, LPS_W, y, ""),
      lpu = K.right(LPU_X, LPU_W, y, ""),
    }
  end
  u.msg = K.message(112)
  u.foot = K.footer()
  self.ui = u
  self:render()
  poll.wake(self)
end

local function blank(row)
  K.set(row.sym, "")
  K.set(row.price, "")
  K.set(row.chg, "")
  K.set(row.metric, "")
  K.set(row.lps, "")
  K.set(row.lpu, "")
end

function M:render()
  local u = self.ui
  if not u then return end
  local s, d = app.settings, self.data
  local sort = api.SORT_BY_CODE[s.sort]
  local el = d and api.elapsed(d) or 0
  local money = app.money(d, el)
  local rows = d and d.rows or {}
  local n = #rows

  -- Toolbar and column headers follow the settings; the sorted column is lit.
  K.chip(u.bar, 1, api.TF_LABEL[s.tf])
  K.chip(u.bar, 2, sort.chip)
  K.chip(u.bar, 3, app.currency_chip(money))
  K.chip(u.bar, 4, self.manual and "REFRESHING" or "REFRESH")
  K.set(u.cols.chg, api.TF_LABEL[s.tf] .. "%")
  K.set(u.cols.metric, METRIC_HEAD[sort.metric], (s.sort == "vol" or sort.metric ~= "vol") and T.GREEN or T.FAINT)
  K.set(u.cols.lps, nil, s.sort == "lps" and T.GREEN or T.FAINT)
  K.set(u.cols.lpu, nil, s.sort == "lpu" and T.GREEN or T.FAINT)

  -- Rows. While another page / timeframe / sort is on its way, the rows still
  -- on screen are the old ones: shown faint, never as the new answer.
  local old = self.pending
  local oldest, stale, waiting = nil, false, false
  for i = 1, PAGE do
    local r, row = rows[i], u.rows[i]
    if not r then
      blank(row)
    else
      local st = api.token_state(r, el)
      local ps = api.pool_state(r.pool_age, el)
      if st == "wait" then waiting = true end
      if r.pool_age and ps ~= "gone" then
        local a = r.pool_age + el
        if not oldest or a > oldest then oldest = a end
        if ps == "stale" then stale = true end
      end
      local price, price_c = app.price_cell(r, st, money, PRICE_W)
      local chg, chg_c = app.change_cell(r, st, d)
      local metric, metric_c
      if sort.metric == "vol" then
        metric, metric_c = app.volume_cell(r, st, d, money)
      elseif sort.metric == "pool" then
        metric, metric_c = app.pool_cell(r.metric, ps, money, false, METRIC_W)
      else
        metric, metric_c = app.ratio_cell(r.metric, ps, METRIC_W)
      end
      local lps, lps_c = app.lp_cell(d.lp, r.lp_sol, r.lp_sol_est, ps, LPS_W)
      local lpu, lpu_c = app.lp_cell(d.lp, r.lp_usdc, r.lp_usdc_est, ps, LPU_W)
      if old then price_c, chg_c, metric_c, lps_c, lpu_c = T.FAINT, T.FAINT, T.FAINT, T.FAINT, T.FAINT end
      -- The symbol has its column, and whatever the price beside it leaves free.
      local room = PRICE_X + PRICE_W - F.textw(price) - 6 - (SYM_X + 4)
      if room < SYM_W - 4 then room = SYM_W - 4 end
      K.set(row.sym, F.fit(r.sym, room), old and T.FAINT or (st == "stale" and T.STALE or T.TEXT))
      K.set(row.price, price, price_c)
      K.set(row.chg, chg, chg_c)
      K.set(row.metric, metric, metric_c)
      K.set(row.lps, lps, lps_c)
      K.set(row.lpu, lpu, lpu_c)
    end
  end

  -- Where the page is in the list.
  if d and d.total > 0 then
    local last = self.offset + (old and PAGE or n)
    if last > d.total then last = d.total end
    K.set(u.page, string.format("%d-%d/%d", self.offset + 1, last, d.total))
  else
    K.set(u.page, "")
  end

  -- Nothing to list: say why.
  if n == 0 and self.err then
    local _, why = api.explain(self.err)
    K.say(u.msg, why, "Trying again in " .. poll.retry_in(self) .. "s", T.WARN)
  elseif n == 0 and (not d or old) then
    K.say(u.msg, "Loading Solume markets...", nil, T.DIM)
  elseif n == 0 then
    K.say(u.msg, "No assets with a Meteora pool right now", nil, T.DIM)
  else
    K.say(u.msg, nil, nil)
  end

  -- Focus: a row, or a toolbar chip.
  app.settle_focus(self, n)
  if self.focus == "rows" and not old then
    K.select(u.sel, ROWS_Y + (self.sel - 1) * T.ROW_H)
    K.focus(u.bar, nil)
    K.hint(u.foot, HINTS.rows)
  else
    K.select(u.sel, nil)
    K.focus(u.bar, self.focus == "bar" and self.chip or nil)
    K.hint(u.foot, self.focus == "bar" and HINTS[self.chip] or "Loading...")
  end

  K.status(u.head, app.status(self, oldest, stale, waiting))
end

function M:tick()
  poll.tick(self)
  self:render()
end

-- Move by a page. `to_first`: land on the first row (arriving from the row above).
function M:page(dir, to_first)
  local d = self.data
  local total = d and d.total or 0
  local offset = self.offset + dir * PAGE
  if offset < 0 or (dir > 0 and offset >= total) then return end
  self.offset = offset
  if to_first then self.sel = 1 end
  poll.reload(self, true)
end

function M:act(chip)
  if chip == 1 then
    app.push("menu", { kind = "tf" })
  elseif chip == 2 then
    app.push("menu", { kind = "sort" })
  elseif chip == 3 then
    app.toggle_currency(self.data)
  else
    poll.refresh(self)
  end
end

function M:key(k, rep)
  if k == "back" then return app.back(rep) end
  local d = self.data
  local n = d and #d.rows or 0
  if self.focus == "bar" then
    self.parked = false
    if k == "left" then
      if self.chip > 1 then self.chip = self.chip - 1 end
    elseif k == "right" then
      if self.chip < 4 then self.chip = self.chip + 1 end
    elseif k == "down" then
      if n > 0 and not self.pending then self.focus = "rows" end
    elseif k == "select" then
      self:act(self.chip)
    end
  elseif not self.pending then
    if k == "up" then
      if self.sel > 1 then self.sel = self.sel - 1 else self.focus = "bar" end
    elseif k == "down" then
      if self.sel < n then self.sel = self.sel + 1 else self:page(1, true) end
    elseif k == "left" then
      self:page(-1)
    elseif k == "right" then
      self:page(1)
    elseif k == "select" then
      local r = d and d.rows[self.sel]
      if r then app.push("asset", { mint = r.mint, sym = r.sym, row = r, from = d }) end
    end
  elseif k == "left" then
    self:page(-1)
  elseif k == "right" then
    self:page(1)
  elseif k == "up" then
    self.focus = "bar"
  end
  if self.ui then self:render() end
  return true
end

return M
