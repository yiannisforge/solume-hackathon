-- One Meteora pool: volume, LP fees, liquidity, LP Score, Vol/TVL and fee rate
-- for the chosen timeframe, with its bin step or tick spacing where it has one.
--
--   LEFT / RIGHT move along the toolbar: timeframe, USD / SOL, pool QR, refresh
--   SELECT       use the chip
--   CANCEL       back to the asset

local api = require("lib.api")
local F = require("lib.fmt")
local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")
local poll = app.poll

local M = {}
M.__index = M

local COL = { 6, 112, 218 }
local BULLET = " \226\128\162 "

local KIND_COLOR = { [0] = T.TEXT, [1] = T.GREEN, [2] = T.BLUE }

local HINTS = {
  "SELECT timeframe   CANCEL back",
  "SELECT USD / SOL   CANCEL back",
  "SELECT Meteora pool QR   CANCEL back",
  "SELECT refresh now   CANCEL back",
}

-- args: mint, sym, pool (the row it was opened from) and the answer it came in.
function M.new(args)
  local self = setmetatable({}, M)
  poll.init(self)
  self.mint = args.mint
  self.sym = args.sym or "?"
  self.address = args.pool.address
  self.kind = args.pool.kind
  self.quote = args.pool.quote
  self.chip = 3
  local from = args.from
  self.data = {
    t = from.t, tf = from.tf, refresh = from.refresh, tv = from.tv, tc = from.tc, sol = from.sol, lp = from.lp,
    rx = from.rx, skew = from.skew,
    asset = from.asset, offset = 0, total = 1, pools = { args.pool },
  }
  return self
end

function M:fetch(manual, cb)
  api.asset(self.mint, app.settings.tf, 0, 1, self.address, manual, cb)
end

function M:reload()
  poll.reload(self, false)
end

function M:enter()
  local u = {}
  u.head = K.header(self.sym .. " / " .. api.QUOTES[self.quote])
  K.accent()
  u.bar = K.toolbar({ 44, 48, 104, 104 })
  u.kind = K.text(6, 49, api.KINDS[self.kind].name, KIND_COLOR[self.kind])
  u.config = K.right(126, 190, 49, "", T.DIM)
  u.caps, u.vals = {}, {}
  for i = 1, 6 do
    local x = COL[(i - 1) % 3 + 1]
    local y = i <= 3 and 66 or 106
    u.caps[i] = K.text(x, y, "", T.FAINT)
    u.vals[i] = K.label(x, y + 13, "", { size = 20, color = T.TEXT })
  end
  u.fresh = K.text(6, 148, "", T.DIM)
  u.note = K.text(6, 164, "", T.DIM)
  u.where = K.text(6, 180, "", T.FAINT)
  u.foot = K.footer()
  self.ui = u
  self:render()
  poll.wake(self)
end

-- Why there is no LP Score, in a line (the codes of src/shared/badge.ts BADGE_NO_SCORE).
local function no_score(code, tf)
  if code == 1 then return "No LP Score: the pool was not refreshed" end
  if code == 2 then return "LP Scores expired: no current ranking" end
  if code == 3 then return "LP Scores are warming up" end
  if code == 4 then return "No LP Score: under $100 of liquidity" end
  if code == 5 then return "No LP Score: no " .. tf .. " volume figure" end
  if code == 6 then return "No LP Score: no " .. tf .. " LP fee figure" end
  if code == 7 then return "No LP Score: too few pools traded in " .. tf end
  return "No LP Score for this pool right now"
end

function M:render()
  local u = self.ui
  if not u then return end
  local s, d = app.settings, self.data
  local el = api.elapsed(d)
  local money = app.money(d, el)
  local tf = api.TF_LABEL[s.tf]
  local p = d.pools[1]
  local old = self.pending and d.tf ~= s.tf

  K.chip(u.bar, 1, tf)
  K.chip(u.bar, 2, app.currency_chip(money))
  K.chip(u.bar, 3, "POOL QR")
  K.chip(u.bar, 4, self.manual and "REFRESHING" or "REFRESH")
  K.focus(u.bar, self.chip)
  K.hint(u.foot, HINTS[self.chip])

  K.set(u.caps[1], "VOLUME " .. tf)
  K.set(u.caps[2], "LP FEES " .. tf)
  K.set(u.caps[3], "LIQUIDITY")
  K.set(u.caps[4], "LP SCORE " .. tf)
  K.set(u.caps[5], "VOL / TVL")
  -- A DLMM's fee is always dynamic; elsewhere a variable part on top of the base rate is said.
  K.set(u.caps[6], (p and p.fee_variable) and "BASE FEE +DYN" or "FEE RATE")

  if not p then
    -- Solume no longer lists it (withdrawn liquidity, or it left the asset's eligible pools).
    for i = 1, 6 do K.set(u.vals[i], F.NONE, T.FAINT) end
    K.set(u.config, "")
    K.set(u.fresh, "This pool is not listed on Solume right now", T.WARN)
    K.set(u.note, "")
    K.set(u.where, "Pool " .. F.short(self.address, 6, 6))
    K.status(u.head, app.status(self, nil, false, false))
    return
  end

  local ps = api.pool_state(p.age, el)
  local kind = api.KINDS[p.kind]

  -- Structure: what kind of pool it is, never withdrawn with the figures.
  K.set(u.config, (p.step and kind.step) and F.fit(kind.step .. " " .. tostring(p.step), 190) or "")

  local vol, vol_c = app.pool_cell(p.vol, ps, money, false)
  local fees, fees_c = app.pool_cell(p.fees, ps, money, p.fees_est)
  local tvl, tvl_c = app.pool_cell(p.tvl, ps, money, false)
  local lp, lp_c = app.lp_cell(d.lp, p.lp, p.lp_est, ps)
  -- Volume against the pool's own liquidity, only with at least $100 of it (as on solume.fun).
  local ratio, ratio_c = F.NONE, T.FAINT
  if ps ~= "gone" and p.vol and p.tvl and p.tvl >= 100 then
    ratio, ratio_c = F.turnover(p.vol / p.tvl), ps == "stale" and T.STALE or T.TEXT
  end
  if old then vol_c, fees_c, tvl_c, lp_c, ratio_c = T.FAINT, T.FAINT, T.FAINT, T.FAINT, T.FAINT end
  K.set(u.vals[1], vol, vol_c)
  K.set(u.vals[2], fees, fees_c)
  K.set(u.vals[3], tvl, tvl_c)
  K.set(u.vals[4], lp, lp_c)
  K.set(u.vals[5], ratio, ratio_c)
  K.set(u.vals[6], p.fee and F.fee_pct(p.fee) or F.NONE, p.fee and T.TEXT or T.FAINT)

  -- How current the figures are.
  local oldest = p.age and ps ~= "gone" and (p.age + el) or nil
  if ps == "live" then
    K.set(u.fresh, "Updated " .. F.age(oldest) .. " ago", T.DIM)
  elseif ps == "stale" then
    K.set(u.fresh, "Stale: last refreshed " .. F.age(oldest) .. " ago", T.STALE)
  else
    K.set(u.fresh, "Unavailable: no refresh in the last 15 minutes", T.DOWN)
  end

  -- What the score means here, or why there is none.
  local note
  if p.lp and d.lp.ready and ps ~= "gone" then
    note = "Ranked among " .. tostring(d.lp.universe) .. " Meteora pools in " .. tf
  elseif not d.lp.ready then
    note = no_score(d.lp.state == 3 and 2 or 3, tf)
  else
    note = no_score(ps == "gone" and 1 or p.no_score, tf)
  end
  K.set(u.note, F.fit(note, 306))

  local where = "Pool " .. F.short(p.address, 6, 6)
  if p.is_new then where = where .. BULLET .. "new" end
  if p.thin then where = where .. BULLET .. "thin liquidity" end
  if p.fees_est or p.lp_est then where = where .. BULLET .. "~ estimated fees" end
  K.set(u.where, F.fit(where, 306))

  K.status(u.head, app.status(self, oldest, ps == "stale", false))
end

function M:tick()
  poll.tick(self)
  self:render()
end

function M:act(chip)
  if chip == 1 then
    app.push("menu", { kind = "tf" })
  elseif chip == 2 then
    app.toggle_currency(self.data)
  elseif chip == 3 then
    local kind = api.KINDS[self.kind]
    app.push("qr", {
      title = "Meteora pool",
      name = self.sym .. " / " .. api.QUOTES[self.quote],
      detail = kind.name,
      url = api.pool_url(self.kind, self.address),
      address = self.address,
    })
  else
    poll.refresh(self)
  end
end

function M:key(k, rep)
  if k == "back" then return app.back(rep) end
  if k == "left" then
    if self.chip > 1 then self.chip = self.chip - 1 end
  elseif k == "right" then
    if self.chip < 4 then self.chip = self.chip + 1 end
  elseif k == "select" then
    self:act(self.chip)
  end
  if self.ui then self:render() end
  return true
end

return M
