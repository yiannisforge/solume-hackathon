-- One asset: its price, change and token volume, its SOL and USDC LP Scores,
-- and its Meteora pools (DLMM, DLMM Pro, DAMM v2), five to a page.
--
--   UP / DOWN    move through the pools (UP from the first: the toolbar)
--   LEFT / RIGHT previous / next page of pools
--   SELECT       open the pool
--   toolbar      timeframe, USD / SOL, GMGN chart QR, refresh

local api = require("lib.api")
local F = require("lib.fmt")
local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")
local poll = app.poll

local M = {}
M.__index = M

local PAGE = 5
local STATS_Y = 74
local HEAD_Y = 93
local ROWS_Y = 108

-- Pool columns.
local TYPE_X = 10
local QUOTE_X = 56
local STEP_X, STEP_W = 88, 32
local FEE_X, FEE_W = 122, 46
local VOL_X, VOL_W = 170, 50
local FEES_X, FEES_W = 222, 50
local LP_X, LP_W = 274, 42

local KIND_COLOR = { [0] = T.TEXT, [1] = T.GREEN, [2] = T.BLUE }

local HINTS = {
  rows = "SELECT pool   < > page   CANCEL back",
  "SELECT timeframe   DOWN pools",
  "SELECT USD / SOL   DOWN pools",
  "SELECT GMGN chart QR   DOWN pools",
  "SELECT refresh now   DOWN pools",
}

-- args: mint, sym, and (from the list) the row it was opened from with the
-- answer that row came in, so the screen shows the asset at once.
function M.new(args)
  local self = setmetatable({}, M)
  poll.init(self)
  self.mint = args.mint
  self.sym = args.sym or "?"
  self.offset = 0
  self.sel = 1
  self.focus = "rows"
  self.chip = 3
  local r, from = args.row, args.from
  if r and from then
    self.data = {
      t = from.t, tf = from.tf, refresh = from.refresh, tv = from.tv, tc = from.tc, sol = from.sol, lp = from.lp,
      rx = from.rx, skew = from.skew,
      asset = {
        sym = r.sym, name = "", type = "", price = r.price, chg = r.chg, vol = r.vol, lp_sol = r.lp_sol, lp_usdc = r.lp_usdc,
        status = r.status, age = r.age, fresh = r.fresh, vol_held = r.vol_held, chg_held = r.chg_held,
        lp_sol_est = r.lp_sol_est, lp_usdc_est = r.lp_usdc_est,
      },
      offset = 0, total = 0, pools = {},
      seeded = true,   -- the pools are not known yet
    }
  end
  return self
end

function M:fetch(manual, cb)
  api.asset(self.mint, app.settings.tf, self.offset, PAGE, nil, manual, cb)
end

function M:loaded(data)
  if #data.pools == 0 and data.total > 0 and self.offset > 0 then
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
  u.head = K.header(self.sym)
  u.name = K.text(108, 5, "", T.DIM)
  K.accent()
  u.bar = K.toolbar({ 44, 48, 104, 104 })
  u.price = K.label(6, 48, "", { size = 20, color = T.TEXT })
  u.chg = K.label(176, 52, "", { size = 14, color = T.DIM, w = 140, align = "right" })
  u.vol_cap = K.text(6, STATS_Y, "VOL", T.FAINT)
  u.vol = K.text(36, STATS_Y, "")
  u.lps_cap = K.text(112, STATS_Y, "LP SOL", T.FAINT)
  u.lps = K.text(160, STATS_Y, "")
  u.lpu_cap = K.text(206, STATS_Y, "LP USDC", T.FAINT)
  u.lpu = K.text(264, STATS_Y, "")
  ui.rect(6, 90, T.W - 12, 1, { color = T.LINE })
  u.cols = {
    pools = K.text(6, HEAD_Y, "POOLS", T.FAINT),
    step = K.right(STEP_X, STEP_W, HEAD_Y, "STEP", T.FAINT),
    fee = K.right(FEE_X, FEE_W, HEAD_Y, "FEE", T.FAINT),
    vol = K.right(VOL_X, VOL_W, HEAD_Y, "VOL", T.FAINT),
    fees = K.right(FEES_X, FEES_W, HEAD_Y, "FEES", T.FAINT),
    lp = K.right(LP_X, LP_W, HEAD_Y, "LP", T.FAINT),
  }
  u.sel = K.selection(T.ROW_H)
  u.rows = {}
  for i = 1, PAGE do
    local y = ROWS_Y + (i - 1) * T.ROW_H + 2
    u.rows[i] = {
      kind = K.text(TYPE_X, y, ""),
      quote = K.text(QUOTE_X, y, "", T.DIM),
      step = K.right(STEP_X, STEP_W, y, "", T.DIM),
      fee = K.right(FEE_X, FEE_W, y, "", T.DIM),
      vol = K.right(VOL_X, VOL_W, y, ""),
      fees = K.right(FEES_X, FEES_W, y, ""),
      lp = K.right(LP_X, LP_W, y, ""),
    }
  end
  u.msg = K.message(134)
  u.foot = K.footer()
  self.ui = u
  self:render()
  poll.wake(self)
end

local function blank(row)
  K.set(row.kind, "")
  K.set(row.quote, "")
  K.set(row.step, "")
  K.set(row.fee, "")
  K.set(row.vol, "")
  K.set(row.fees, "")
  K.set(row.lp, "")
end

-- A pool's fee rate as a row shows it: "0.25%", "0.04%+" when a variable part comes on top.
local function fee_text(p, px)
  if not p.fee then return "" end
  local s = F.fee_pct(p.fee)
  if p.fee_variable then s = F.pick(px, s .. "+", s) end
  return s
end

function M:render()
  local u = self.ui
  if not u then return end
  local s, d = app.settings, self.data
  local el = d and api.elapsed(d) or 0
  local money = app.money(d, el)
  local tf = api.TF_LABEL[s.tf]
  local a = d and d.asset
  local pools = d and d.pools or {}
  local n = #pools
  -- Figures of another timeframe (the new one is on its way) are shown faint.
  local old_head = self.pending and d ~= nil and d.tf ~= s.tf
  local old_rows = self.pending and not (d and d.seeded)

  K.chip(u.bar, 1, tf)
  K.chip(u.bar, 2, app.currency_chip(money))
  K.chip(u.bar, 3, "GMGN QR")
  K.chip(u.bar, 4, self.manual and "REFRESHING" or "REFRESH")

  -- The oldest pool value on the page decides the status pill and how the asset's LP Scores read.
  local oldest, stale, waiting, worst = nil, false, false, "live"
  for i = 1, n do
    local p = pools[i]
    local ps = api.pool_state(p.age, el)
    if p.age and ps ~= "gone" then
      local age = p.age + el
      if not oldest or age > oldest then oldest = age end
    end
    if ps == "stale" then
      stale = true
      if worst == "live" then worst = "stale" end
    end
  end
  if n > 0 and oldest == nil then worst = "gone" end

  if a then
    local st = api.token_state(a, el)
    if st == "wait" then waiting = true end
    local price, price_c = app.price_cell(a, st, money, 100)
    local chg, chg_c = app.change_cell(a, st, d)
    local vol, vol_c = app.volume_cell(a, st, d, money)
    local lps, lps_c = app.lp_cell(d.lp, a.lp_sol, a.lp_sol_est, worst)
    local lpu, lpu_c = app.lp_cell(d.lp, a.lp_usdc, a.lp_usdc_est, worst)
    if old_head then price_c, chg_c, vol_c, lps_c, lpu_c = T.FAINT, T.FAINT, T.FAINT, T.FAINT, T.FAINT end
    K.set(u.head.title, a.sym)
    K.set(u.name, F.fit(a.name, 112))
    K.set(u.price, price, price_c)
    K.set(u.chg, chg .. "  " .. tf, chg_c)
    K.set(u.vol, vol, vol_c)
    K.set(u.lps, lps, lps_c)
    K.set(u.lpu, lpu, lpu_c)
  else
    K.set(u.price, F.WAIT, T.FAINT)
    K.set(u.chg, "")
    K.set(u.vol, "")
    K.set(u.lps, "")
    K.set(u.lpu, "")
  end

  -- Pools.
  for i = 1, PAGE do
    local p, row = pools[i], u.rows[i]
    if not p then
      blank(row)
    else
      local ps = api.pool_state(p.age, el)
      local kind = api.KINDS[p.kind]
      local vol, vol_c = app.pool_cell(p.vol, ps, money, false, VOL_W)
      local fees, fees_c = app.pool_cell(p.fees, ps, money, p.fees_est, FEES_W)
      local lp, lp_c = app.lp_cell(d.lp, p.lp, p.lp_est, ps)
      if old_rows then vol_c, fees_c, lp_c = T.FAINT, T.FAINT, T.FAINT end
      K.set(row.kind, kind.tag, old_rows and T.FAINT or KIND_COLOR[p.kind])
      K.set(row.quote, api.QUOTES[p.quote])
      K.set(row.step, p.step and F.fit(tostring(p.step), STEP_W) or "")
      K.set(row.fee, fee_text(p, FEE_W))
      K.set(row.vol, vol, vol_c)
      K.set(row.fees, fees, fees_c)
      K.set(row.lp, lp, lp_c)
    end
  end

  if d and not d.seeded and d.total > 0 then
    local last = self.offset + (old_rows and PAGE or n)
    if last > d.total then last = d.total end
    local range = string.format("%d-%d/%d", self.offset + 1, last, d.total)
    K.set(u.cols.pools, F.pick(84, "POOLS " .. range, range))
  else
    K.set(u.cols.pools, "POOLS")
  end

  if n == 0 and self.err then
    local _, why = api.explain(self.err)
    if self.err.kind == "http" and self.err.status == 404 then why = "No longer listed on Solume" end
    K.say(u.msg, why, "Trying again in " .. poll.retry_in(self) .. "s", T.WARN)
  elseif n == 0 and (not d or d.seeded or self.pending) then
    K.say(u.msg, "Loading pools...", nil, T.DIM)
  elseif n == 0 then
    K.say(u.msg, "No Meteora pool meets Solume's requirements", nil, T.DIM)
  else
    K.say(u.msg, nil, nil)
  end

  app.settle_focus(self, n)
  if self.focus == "rows" and not old_rows then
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
    app.toggle_currency(self.data)
  elseif chip == 3 then
    local a = self.data and self.data.asset
    app.push("qr", {
      title = "GMGN chart",
      name = self.sym,
      detail = a and a.name or "",
      url = api.gmgn_url(self.mint),
      address = self.mint,
    })
  else
    poll.refresh(self)
  end
end

function M:key(k, rep)
  if k == "back" then return app.back(rep) end
  local d = self.data
  local n = d and #d.pools or 0
  local busy = self.pending and not (d and d.seeded)
  if self.focus == "bar" then
    self.parked = false
    if k == "left" then
      if self.chip > 1 then self.chip = self.chip - 1 end
    elseif k == "right" then
      if self.chip < 4 then self.chip = self.chip + 1 end
    elseif k == "down" then
      if n > 0 and not busy then self.focus = "rows" end
    elseif k == "select" then
      self:act(self.chip)
    end
  elseif not busy then
    if k == "up" then
      if self.sel > 1 then self.sel = self.sel - 1 else self.focus = "bar" end
    elseif k == "down" then
      if self.sel < n then self.sel = self.sel + 1 else self:page(1, true) end
    elseif k == "left" then
      self:page(-1)
    elseif k == "right" then
      self:page(1)
    elseif k == "select" then
      local p = d and d.pools[self.sel]
      if p then app.push("pool", { mint = self.mint, sym = self.sym, pool = p, from = d }) end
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
