-- What the screens share: the person's settings, the stack of screens, the
-- refresh cycle of a screen's data, and how a figure's state is shown.

local api = require("lib.api")
local F = require("lib.fmt")
local T = require("lib.theme")

local app = {
  screens = {},     -- name -> function that loads the screen's module (set by main.lua)
  stack = {},       -- the open screens, the visible one last
  settings = { tf = "1h", sort = "vol", cur = "USD" },
}

-- ---------------------------------------------------------------------------
-- Settings: timeframe, sort and display currency, kept across launches.

local function settings_key()
  local s = app.settings
  return s.tf .. " " .. s.sort .. " " .. s.cur
end

function app.load()
  local ok, s = pcall(storage.get, "settings")
  if ok and type(s) == "table" then
    if api.TF_LABEL[s.tf] then app.settings.tf = s.tf end
    if api.SORT_BY_CODE[s.sort] then app.settings.sort = s.sort end
    if s.cur == "SOL" then app.settings.cur = "SOL" end
    app.saved = settings_key()
  end
end

-- Written when a setting changed, and not otherwise (leaving the app saves too).
function app.save()
  local s = app.settings
  local key = settings_key()
  if app.saved == key then return end
  if pcall(storage.set, "settings", { tf = s.tf, sort = s.sort, cur = s.cur }) then app.saved = key end
end

-- ---------------------------------------------------------------------------
-- Screens. A screen is a table with enter() (build the UI), key(k, rep) and
-- tick(). Its `ui` holds the objects on screen and is nil while another screen
-- covers it: ui.clear() removed them, and nothing may touch them again.

function app.top()
  return app.stack[#app.stack]
end

local function show()
  if app.shown then app.shown.ui = nil end
  ui.clear()
  local s = app.top()
  app.shown = s
  s:enter()
end

function app.push(name, args)
  app.stack[#app.stack + 1] = app.screens[name]().new(args or {})
  show()
end

-- Start the app: the first screen opens under the splash. Its data is asked
-- for now (the one request it would make on opening, made a moment earlier),
-- and its UI is built when the splash leaves. Once per launch.
function app.launch(first)
  if #app.stack > 0 then return end
  local s = app.screens[first]().new({})
  app.stack[1] = s
  if s.fetch then app.poll.wake(s) end
  app.push("splash")
end

function app.pop()
  if #app.stack < 2 then return end
  local s = app.stack[#app.stack]
  app.stack[#app.stack] = nil
  s.closed = true
  if s.debounce then
    timer.cancel(s.debounce)
    s.debounce = nil
  end
  show()
end

-- The timeframe changed: every open screen shows figures of the old one.
function app.timeframe_changed()
  for i = 1, #app.stack do
    local s = app.stack[i]
    if s.reload then s:reload(true) end
  end
end

function app.key(k, rep)
  local s = app.top()
  if not s then return false end
  return s:key(k, rep)
end

function app.tick()
  local s = app.top()
  if s and s.tick then s:tick() end
end

-- BACK: one screen back; on the first screen it is left to the badge, which
-- closes the app. A held CANCEL repeats, and must not walk back through
-- several screens.
function app.back(rep)
  if #app.stack > 1 then
    if not rep then app.pop() end
    return true
  end
  return rep == true
end

-- ---------------------------------------------------------------------------
-- A screen's data: fetched when the screen opens, every `refresh` seconds while
-- it is visible (30 s unless Solume says otherwise), on demand, and again when
-- its parameters change. One request at a time; a failure keeps what is on
-- screen and tries again with a growing pause.
--
-- The screen provides fetch(manual, cb) and render().

local poll = {}
app.poll = poll

function poll.init(self)
  self.seq = 0
  self.inflight = false   -- a request is on its way
  self.queued = false     -- another is wanted as soon as that one has answered
  self.loading = false
  self.manual = false
  self.pending = true   -- what is on screen is not (yet) the answer for the current parameters
  self.fails = 0
  self.next_at = 0
  self.sent = 0
end

function poll.request(self, manual)
  if self.debounce then
    timer.cancel(self.debounce)
    self.debounce = nil
  end
  self.loading = true
  if self.inflight then
    -- One request at a time, even through a slow network: the answer on its way
    -- is for parameters since changed, and this request goes out when it has come.
    self.queued = true
    if self.ui then self:render() end
    return
  end
  self.seq = self.seq + 1
  local seq, sent = self.seq, sys.millis()
  self.manual = manual == true
  self.sent = sent
  self.inflight = true
  self.queued = false
  self:fetch(manual == true, function(data, err)
    if seq ~= self.seq then return end   -- given up on (poll.tick)
    self.inflight = false
    if self.closed then return end       -- the screen was left meanwhile
    if self.queued then
      -- For parameters since changed: dropped, and the current ones asked for
      -- (when the screen is covered, once it shows again).
      self.queued = false
      self.loading = false
      self.manual = false
      if self.ui then poll.request(self, false) end
      return
    end
    self.loading = false
    self.manual = false
    if data then
      self.data = data
      self.err = nil
      self.fails = 0
      self.pending = false
      self.next_at = sent + data.refresh * 1000
      if self.loaded then self:loaded(data) end
    else
      self.err = err
      self.fails = self.fails + 1
      self.next_at = sys.millis() + api.retry_after(err, self.fails) * 1000
      -- Failed for lack of Wi-Fi: worth trying again the moment the badge is back online.
      self.was_offline = err.kind == "net" and err.code == "offline" and not badge.online()
      if manual and self.ui then
        local _, why = api.explain(err)
        ui.toast(why)
      end
    end
    if self.ui then self:render() end
  end)
  if self.ui then self:render() end
end

-- The parameters changed (timeframe, sort, page). `soon`: wait a moment first,
-- so that holding LEFT / RIGHT through pages asks only for the page it stops on.
function poll.reload(self, soon)
  if self.inflight then self.queued = true end   -- the answer on its way is for the old parameters
  self.loading = self.inflight == true
  self.manual = false
  self.pending = true
  self.err = nil
  self.fails = 0
  self.next_at = 0
  if self.debounce then
    timer.cancel(self.debounce)
    self.debounce = nil
  end
  if not self.ui then return end   -- covered by another screen: fetched when it shows again
  if soon then
    self.debounce = timer.after(250, function()
      self.debounce = nil
      if not self.closed and self.ui then poll.request(self, false) end
    end)
  else
    poll.request(self, false)
  end
end

-- A manual refresh: ignored while a request is on its way.
function poll.refresh(self)
  if self.loading or self.debounce then return end
  poll.request(self, true)
end

-- The screen became visible: fetch now if its data is due (or was never fetched).
function poll.wake(self)
  if not self.inflight and not self.debounce and sys.millis() >= self.next_at then poll.request(self, false) end
end

-- Once a second while the screen is visible.
function poll.tick(self)
  local now = sys.millis()
  if self.inflight then
    -- The badge server answers within 6 s; an answer that never comes must not stop the refreshes.
    if now - self.sent > 20000 then
      self.seq = self.seq + 1
      self.inflight = false
      self.queued = false
      self.loading = false
      self.manual = false
      self.err = { kind = "net", code = "timeout" }
      self.fails = self.fails + 1
      self.next_at = now + api.retry_after(self.err, self.fails) * 1000
    end
    return
  end
  if self.debounce then return end
  local back_online = self.was_offline and badge.online()
  if back_online then self.was_offline = false end
  if now >= self.next_at or back_online then poll.request(self, false) end
end

-- Seconds until the next automatic attempt.
function poll.retry_in(self)
  local s = (self.next_at - sys.millis() + 999) // 1000
  if s < 0 then s = 0 end
  return s
end

-- Keep the focus on something that exists. With no rows it moves to the toolbar,
-- and goes back to the rows when they arrive, unless the toolbar was used meanwhile.
function app.settle_focus(self, n)
  if n == 0 then
    if self.focus == "rows" then
      self.focus = "bar"
      self.parked = true
    end
  elseif self.parked then
    self.focus = "rows"
    self.parked = false
  end
  if self.sel > n then self.sel = n end
  if self.sel < 1 then self.sel = 1 end
end

-- The status pill, as solume.fun words it: "LIVE 23s" while everything shown is
-- within 60 s, "STALE 2m" while a refresh is late, the failure while requests
-- fail, "LOADING" / "UPDATING" while there is nothing to show yet.
--   oldest:  age in seconds of the oldest pool value on screen (nil = none)
--   stale:   a value on screen is a kept, late one
--   waiting: a value on screen has not been fetched yet
function app.status(self, oldest, stale, waiting)
  if self.err then
    local word = api.explain(self.err)
    if oldest then word = word .. " " .. F.age(oldest) end
    return word, T.DOWN
  end
  if not self.data or self.pending then return "LOADING", T.DIM end
  if self.manual then return "UPDATING", T.DIM end
  if oldest == nil then
    if waiting then return "UPDATING", T.DIM end
    return "LIVE", T.GREEN
  end
  if stale or oldest > api.LIVE_MAX_S then return "STALE " .. F.age(oldest), T.WARN end
  return "LIVE " .. F.age(oldest), T.GREEN
end

-- ---------------------------------------------------------------------------
-- Display currency: USD, or SOL at the one SOL/USD rate of the data on screen.
-- With SOL chosen but no current rate, figures stay in USD and the chip says so.

function app.money(data, elapsed)
  if app.settings.cur ~= "SOL" then return { cur = "USD" } end
  local rate, why = nil, "missing"
  if data then rate, why = api.sol_rate(data, elapsed) end
  if rate then return { cur = "SOL", rate = rate } end
  return { cur = "USD", fallback = why }
end

function app.currency_chip(money)
  if money.fallback then return "USD!", T.WARN end
  if money.cur == "SOL" then return "SOL", T.GREEN end
  return "USD", T.TEXT
end

function app.toggle_currency(data)
  app.settings.cur = app.settings.cur == "SOL" and "USD" or "SOL"
  app.save()
  if app.settings.cur == "SOL" then
    local money = app.money(data, data and api.elapsed(data) or 0)
    if money.fallback then
      ui.toast("SOL price not current: showing USD")
    else
      ui.toast("SOL equivalent at the current SOL price")
    end
  end
end

-- ---------------------------------------------------------------------------
-- Cells: a figure's text and colour for its state. `st` is api.token_state():
-- "live", "stale", "wait" or "none". `env` is the answer the figure came in.

-- A price that fits px: in full, else with fewer figures (no cents on a large
-- price, three then two significant figures on a small one), else compact.
function app.price_cell(h, st, money, px)
  if st == "wait" then return F.WAIT, T.FAINT end
  if st == "none" or not h.price then return F.NONE, T.FAINT end
  local s = F.price(money, h.price)
  if px and F.textw(s) > px then
    local v = money.rate and h.price / money.rate or h.price
    local unit = money.rate and "" or "$"
    if v > 0 and v < 1 then
      s = F.pick(px, unit .. F.sig(v, 3), unit .. F.sig(v, 2), F.compact(money, h.price))
    elseif v >= 1000 then
      s = F.pick(px, unit .. F.commas(string.format("%.0f", math.floor(v + 0.5))), F.compact(money, h.price))
    else
      s = F.compact(money, h.price)
    end
  end
  return s, st == "stale" and T.STALE or T.TEXT
end

function app.change_cell(h, st, env)
  if env.tc == 0 then return F.NA, T.FAINT end
  if st == "wait" then return F.WAIT, T.FAINT end
  if st == "none" then return F.NONE, T.FAINT end
  if not h.chg then
    -- Computed from Solume's own price samples at this timeframe: not enough history yet.
    if env.tc == 2 and not h.chg_held then return F.WAIT, T.FAINT end
    return F.NONE, T.FAINT
  end
  local s, dir = F.pct(h.chg)
  if st == "stale" then return s, T.STALE end
  return s, (dir == "up" and T.UP) or (dir == "down" and T.DOWN) or T.DIM
end

function app.volume_cell(h, st, env, money)
  if not env.tv then return F.NA, T.FAINT end
  if st == "wait" then return F.WAIT, T.FAINT end
  if st == "none" or not h.vol then return F.NONE, T.FAINT end
  return F.compact(money, h.vol), st == "stale" and T.STALE or T.TEXT
end

-- An LP Score. `lp` is the ranking's state; `ps` the state of the pool the
-- score belongs to ("live", "stale", "gone").
function app.lp_cell(lp, score, est, ps, px)
  if not lp.ready then
    if lp.state == 3 then return F.NONE, T.FAINT end   -- the last ranking expired
    return F.WAIT, T.FAINT                              -- warming up
  end
  if not score or ps == "gone" then return F.NONE, T.FAINT end
  local s = (est and "~" or "") .. tostring(score)
  if px and F.textw(s) > px then s = tostring(score) end
  if ps == "stale" then return s, T.STALE end
  return s, T.lp_color(score)
end

-- Volume / TVL of a pool. A ratio too large for its column loses its decimal.
function app.ratio_cell(v, ps, px)
  if ps == "gone" or not v then return F.NONE, T.FAINT end
  local s = F.turnover(v)
  if px and F.textw(s) > px then s = F.fit(string.format("%.0fx", v), px) end
  return s, ps == "stale" and T.STALE or T.TEXT
end

-- A pool figure in the display currency, "~" when it is an estimate.
function app.pool_cell(v, ps, money, est, px)
  if ps == "gone" or not v then return F.NONE, T.FAINT end
  local s = (est and "~" or "") .. F.compact(money, v)
  if px and F.textw(s) > px then s = F.compact(money, v) end
  return s, ps == "stale" and T.STALE or T.TEXT
end

return app
