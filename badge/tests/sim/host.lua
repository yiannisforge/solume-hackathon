-- A stand-in for the Solana OS Lua host, for running the Solume badge app on a
-- computer (solana-os docs/LUA_API.md is the reference). It is not the badge:
-- it draws nothing. It records what the app shows and asks for, and it enforces
-- what the badge enforces, so that a mistake fails here rather than on a badge:
--
--   * the sandbox: no io / os / debug / package / load, no stray globals
--   * 200 000 VM instructions per callback ("Script took too long")
--   * 128 UI objects, 200 bytes per label, 12 KB of label text, one QR code
--   * 8 timers; 16 server calls waiting; 60 http requests a minute
--   * http only to the manifest's hosts, https only, answers within 6 s
--   * whole-number coordinates, label sizes 12 / 14 / 20 / 32, valid colours
--
-- The harness (harness.mjs) passes __host = { take = fn, give = fn }: take()
-- returns the JSON text the harness hands over, give(text) hands a result back.
-- It drives the app through __sim.

local host = __host
__host = nil

local real_debug, real_loadfile, real_collect, real_open = debug, loadfile, collectgarbage, io.open
local traceback = debug.traceback

local LIMIT = {
  STEPS = 200000, OBJECTS = 128, LABEL_BYTES = 200, TEXT_TOTAL = 12 * 1024, TIMERS = 8, TIMER_MIN_MS = 20,
  CALLS = 16, HTTP_PER_MIN = 60, HTTP_TIMEOUT_MS = 6000, URL = 512, HEADERS = 8, STORAGE = 16 * 1024,
  QR_MIN = 25, QR_MAX = 218, QR_TEXT = 256,
}
local W, H = 320, 218

local sim = {
  clock = 0,              -- ms since the app started
  unix = 1796126400,      -- the badge server's clock when the app started (nil = never synced)
  online = true,
  hosts = {},             -- the manifest's hosts
  objs = {},              -- UI objects on screen, in the order made
  text_total = 0,
  timers = {},
  timer_seq = 0,
  requests = {},          -- http requests waiting for an answer
  request_seq = 0,
  sent = {},              -- every http request made: {id, url, headers, at}
  toasts = {},
  prints = {},
  storage = {},
  peak = 0,               -- most instructions one callback has used
  exited = false,
}

-- ---------------------------------------------------------------------------
-- A small JSON encoder (for state handed to the harness, json.encode and storage).

local function encode(v, out)
  local t = type(v)
  if t == "nil" then
    out[#out + 1] = "null"
  elseif t == "boolean" then
    out[#out + 1] = v and "true" or "false"
  elseif t == "number" then
    if v ~= v or v == math.huge or v == -math.huge then
      out[#out + 1] = "null"
    elseif math.type(v) == "integer" then
      out[#out + 1] = string.format("%d", v)
    else
      out[#out + 1] = string.format("%.17g", v)
    end
  elseif t == "string" then
    out[#out + 1] = '"' .. v:gsub('[%c"\\]', function(c)
      if c == '"' then return '\\"' end
      if c == "\\" then return "\\\\" end
      return string.format("\\u%04x", c:byte())
    end) .. '"'
  elseif t == "table" then
    local n = #v
    if n > 0 or next(v) == nil then
      out[#out + 1] = "["
      for i = 1, n do
        if i > 1 then out[#out + 1] = "," end
        encode(v[i], out)
      end
      out[#out + 1] = "]"
    else
      out[#out + 1] = "{"
      local first = true
      local keys = {}
      for k in pairs(v) do keys[#keys + 1] = tostring(k) end
      table.sort(keys)
      for _, k in ipairs(keys) do
        if not first then out[#out + 1] = "," end
        first = false
        encode(k, out)
        out[#out + 1] = ":"
        local value = v[k]
        if value == nil then value = v[tonumber(k)] end
        encode(value, out)
      end
      out[#out + 1] = "}"
    end
  else
    error("cannot encode a " .. t)
  end
end

local function to_json(v)
  local out = {}
  encode(v, out)
  return table.concat(out)
end

-- A JSON decoder with the badge's numbers (main/lua/lua_json.c): null is nil, a
-- whole number that fits 32 bits is an integer, any other number a 32-bit float.
local function float32(v)
  return (string.unpack("f", string.pack("f", v)))
end

local ESCAPES = { ['"'] = '"', ["\\"] = "\\", ["/"] = "/", b = "\b", f = "\f", n = "\n", r = "\r", t = "\t" }

local function from_json(text)
  local pos = 1
  local value

  local function fail(what)
    error({ json = what .. " at " .. pos }, 0)
  end

  local function space()
    pos = text:find("[^ \t\r\n]", pos) or #text + 1
  end

  local function str()
    local out = {}
    pos = pos + 1
    while true do
      local stop = text:find('["\\]', pos)
      if not stop then fail("unterminated string") end
      out[#out + 1] = text:sub(pos, stop - 1)
      if text:sub(stop, stop) == '"' then
        pos = stop + 1
        return table.concat(out)
      end
      local e = text:sub(stop + 1, stop + 1)
      if e == "u" then
        local hex = text:match("^%x%x%x%x", stop + 2)
        if not hex then fail("bad unicode escape") end
        out[#out + 1] = utf8.char(tonumber(hex, 16))
        pos = stop + 6
      elseif ESCAPES[e] then
        out[#out + 1] = ESCAPES[e]
        pos = stop + 2
      else
        fail("bad escape")
      end
    end
  end

  local function number()
    local s = text:match("^-?%d+%.?%d*[eE]?[+-]?%d*", pos)
    if not s or s == "" then fail("invalid value") end
    pos = pos + #s
    local n = tonumber(s)
    if not n then fail("invalid number") end
    if not s:find("[%.eE]") and n >= -2147483648 and n <= 2147483647 then return math.tointeger(n) end
    return float32(n + 0.0)
  end

  local function container(close, object)
    local t = {}
    pos = pos + 1
    space()
    if text:sub(pos, pos) == close then
      pos = pos + 1
      return t
    end
    local i = 1
    while true do
      space()
      local key = i
      if object then
        if text:sub(pos, pos) ~= '"' then fail("expected a key") end
        key = str()
        space()
        if text:sub(pos, pos) ~= ":" then fail("expected ':'") end
        pos = pos + 1
      end
      t[key] = value()
      i = i + 1
      space()
      local c = text:sub(pos, pos)
      pos = pos + 1
      if c == close then return t end
      if c ~= "," then fail("expected ',' or '" .. close .. "'") end
    end
  end

  function value()
    space()
    local c = text:sub(pos, pos)
    if c == "{" then return container("}", true) end
    if c == "[" then return container("]", false) end
    if c == '"' then return str() end
    if text:sub(pos, pos + 3) == "true" then pos = pos + 4 return true end
    if text:sub(pos, pos + 4) == "false" then pos = pos + 5 return false end
    if text:sub(pos, pos + 3) == "null" then pos = pos + 4 return nil end
    return number()
  end

  local v = value()
  space()
  if pos <= #text then fail("trailing text") end
  return v
end

-- ---------------------------------------------------------------------------
-- Callbacks run with the badge's instruction budget.

local steps = 0
local function over()
  steps = steps + 1000
  if steps > LIMIT.STEPS then error("Script took too long", 0) end
end

local function run(what, fn, ...)
  steps = 0
  real_debug.sethook(over, "", 1000)
  local r = table.pack(xpcall(fn, traceback, ...))
  real_debug.sethook()
  if steps > sim.peak then
    sim.peak = steps
    sim.peak_in = what
  end
  if not r[1] then
    sim.failed = what .. ": " .. tostring(r[2])
    error(sim.failed, 0)
  end
  return table.unpack(r, 2, r.n)
end

-- ---------------------------------------------------------------------------
-- Arguments, checked as the badge's C functions check them.

local function whole(v, what)
  if math.type(v) == "integer" then return v end
  if type(v) == "number" and v == math.floor(v) then return math.tointeger(v) end
  error(what .. " must be a whole number, got " .. tostring(v), 3)
end

local THEME = { text = 0xFFFFFF, dim = 0x8E8C9E, bg = 0x000000, panel = 0x111116, border = 0x2A2935, purple = 0x9945FF, green = 0x14F195,
  pink = 0xEB54BC, lpurple = 0xB6B0FF, blue = 0x64A8F2, aqua = 0x80ECFF, lime = 0xACFF9B, yellow = 0xE8F180, orange = 0xFF754A }

-- The Light theme (core/ui.c ui_col): surfaces and text swap, some accents get deeper shades.
local LIGHT = { text = 0x000000, dim = 0x6B6880, bg = 0xFFFFFF, panel = 0xF4F3F8, border = 0xD5D2E0, green = 0x0A9E62, pink = 0xC8319A, lpurple = 0x6B5CF0,
  blue = 0x2A76D2, aqua = 0x0089A8, lime = 0x3A9A28, yellow = 0x8F8A00, orange = 0xE04E1E }

local function colour(v)
  if math.type(v) == "integer" then return v & 0xFFFFFF end
  if type(v) == "number" and v == math.floor(v) then return math.tointeger(v) & 0xFFFFFF end
  if type(v) == "string" and THEME[v] then return sim.light and LIGHT[v] or THEME[v] end
  error("colour must be a theme name or 0xRRGGBB, not '" .. tostring(v) .. "'", 3)
end

local function clip(text)
  if type(text) == "number" then text = tostring(text) end
  if type(text) ~= "string" then error("text must be a string, got " .. type(text), 3) end
  if #text <= LIMIT.LABEL_BYTES then return text end
  local cut = LIMIT.LABEL_BYTES - 3
  while cut > 0 and text:byte(cut + 1) & 0xC0 == 0x80 do cut = cut - 1 end
  return text:sub(1, cut) .. "..."
end

-- ---------------------------------------------------------------------------
-- ui

local order = 0
local methods = {}

local function object(kind, fields)
  local live = 0
  for _ in pairs(sim.objs) do live = live + 1 end
  if live >= LIMIT.OBJECTS then error("too many UI objects (" .. LIMIT.OBJECTS .. ")", 3) end
  order = order + 1
  fields.kind = kind
  fields.id = order
  fields.hidden = false
  sim.objs[order] = fields
  return setmetatable({ __obj = fields }, methods[kind])
end

local function target(handle, kind)
  local o = type(handle) == "table" and rawget(handle, "__obj")
  if not o then error("UI object expected", 3) end
  if o.removed then error("this object was removed", 3) end
  if kind and o.kind ~= kind then error(kind .. " expected, got " .. o.kind, 3) end
  return o
end

local function remove(o)
  if o.removed then return end
  if o.kind == "label" then sim.text_total = sim.text_total - #o.text end
  o.removed = true
  sim.objs[o.id] = nil
end

local common = {
  pos = function(self, x, y)
    local o = target(self)
    o.x, o.y = whole(x, "x"), whole(y, "y")
  end,
  -- obj:show() shows; obj:show(nil) hides, like obj:show(false) (lua_ui.c: absent or truthy shows).
  show = function(self, ...)
    target(self).hidden = not (select("#", ...) == 0 or (...))
  end,
  remove = function(self)
    local o = type(self) == "table" and rawget(self, "__obj")
    if o then remove(o) end
  end,
}

local function kind_methods(kind, own)
  local m = {}
  for k, v in pairs(common) do m[k] = v end
  for k, v in pairs(own) do m[k] = v end
  methods[kind] = { __index = m, __metatable = "UI object" }
end

local function set_text(o, text)
  text = clip(text)
  if sim.text_total - #o.text + #text > LIMIT.TEXT_TOTAL then error("too much text on screen (12 KB per app)", 3) end
  sim.text_total = sim.text_total - #o.text + #text
  o.text = text
end

kind_methods("label", {
  text = function(self, text) set_text(target(self, "label"), text) end,
  color = function(self, c) target(self, "label").color = colour(c) end,
})
kind_methods("rect", {
  size = function(self, w, h)
    local o = target(self, "rect")
    o.w, o.h = whole(w, "w"), whole(h, "h")
  end,
  color = function(self, c) target(self, "rect").color = colour(c) end,
})
kind_methods("gradient", {
  size = function(self, w, h)
    local o = target(self, "gradient")
    o.w, o.h = whole(w, "w"), whole(h, "h")
  end,
})
kind_methods("bar", {
  set = function(self, v) target(self, "bar").value = whole(v, "value") end,
})
kind_methods("qr", {
  text = function(self, text)
    local o = target(self, "qr")
    if type(text) ~= "string" then error("ui.qr: text must be a string", 2) end
    if #text > LIMIT.QR_TEXT then error("ui.qr: text is " .. #text .. " bytes (at most 256)", 2) end
    o.text = text
  end,
})
kind_methods("image", {})
kind_methods("list", {
  items = function(self, items)
    local o = target(self, "list")
    if type(items) ~= "table" then error("items must be a table", 2) end
    o.items = items
    if o.selected > #items then o.selected = #items end
  end,
  selected = function(self)
    local o = target(self, "list")
    if o.selected < 1 then return nil end
    return o.selected
  end,
  -- Out of range is brought into it (core/ui.c ui_list_refresh).
  select = function(self, i)
    local o = target(self, "list")
    i = whole(i, "index")
    if i > #o.items then i = #o.items end
    if i < 1 then i = #o.items > 0 and 1 or 0 end
    o.selected = i
  end,
})
-- A canvas keeps its pixels as the screen does: 16-bit colour (RGB565), read back as 0xRRGGBB.
local function rgb565(c)
  local r, g, b = (c >> 16 & 0xFF) >> 3, (c >> 8 & 0xFF) >> 2, (c & 0xFF) >> 3
  return (r << 3 | r >> 2) << 16 | (g << 2 | g >> 4) << 8 | (b << 3 | b >> 2)
end
kind_methods("canvas", {
  pixel = function(self, x, y, c)
    local o = target(self, "canvas")
    x, y = whole(x, "x"), whole(y, "y")
    if x >= 0 and y >= 0 and x < o.pw and y < o.ph then o.px[y * o.pw + x] = rgb565(colour(c)) end
  end,
  get = function(self, x, y)
    local o = target(self, "canvas")
    return o.px[whole(y, "y") * o.pw + whole(x, "x")]
  end,
  clear = function(self) target(self, "canvas").px = {} end,
})

local SIZES = { [12] = true, [14] = true, [20] = true, [32] = true }
local OPTIONS = {
  label = { size = true, color = true, mono = true, w = true, align = true },
  rect = { color = true, radius = true, border = true },
  list = { on_select = true },
}

local function options(kind, opts)
  if opts == nil then return {} end
  if type(opts) ~= "table" then error("options must be a table", 3) end
  for k in pairs(opts) do
    if not OPTIONS[kind][k] then error("ui." .. kind .. ": unknown option '" .. tostring(k) .. "'", 3) end
  end
  return opts
end

ui = {
  W = W,
  H = H,
  bg = function(c) sim.bg = colour(c) end,
  label = function(x, y, text, opts)
    opts = options("label", opts)
    local size = opts.size == nil and 14 or whole(opts.size, "size")
    if not SIZES[size] then error("size must be 12, 14, 20 or 32", 2) end
    local w = opts.w ~= nil and whole(opts.w, "option 'w'") or 0
    local align = opts.align or "left"
    if align ~= "left" and align ~= "center" and align ~= "right" then error("align must be left, center or right", 2) end
    text = clip(text)
    if sim.text_total + #text > LIMIT.TEXT_TOTAL then error("too much text on screen (12 KB per app)", 2) end
    sim.text_total = sim.text_total + #text
    return object("label", { x = whole(x, "x"), y = whole(y, "y"), text = text, size = size, w = w, align = align,
      color = colour(opts.color == nil and "text" or opts.color) })
  end,
  rect = function(x, y, w, h, opts)
    opts = options("rect", opts)
    return object("rect", { x = whole(x, "x"), y = whole(y, "y"), w = whole(w, "w"), h = whole(h, "h"),
      color = colour(opts.color == nil and "panel" or opts.color), radius = opts.radius ~= nil and whole(opts.radius, "radius") or 0,
      border = opts.border ~= nil and colour(opts.border) or nil })
  end,
  gradient = function(x, y, w, h)
    return object("gradient", { x = whole(x, "x"), y = whole(y, "y"), w = whole(w, "w"), h = whole(h, "h") })
  end,
  bar = function(x, y, w, h, v)
    return object("bar", { x = whole(x, "x"), y = whole(y, "y"), w = whole(w, "w"), h = whole(h, "h"), value = v and whole(v, "value") or 0 })
  end,
  list = function(x, y, w, h, items, opts)
    if type(items) ~= "table" then error("items must be a table", 2) end
    opts = options("list", opts)
    if opts.on_select ~= nil and type(opts.on_select) ~= "function" then error("on_select must be a function", 2) end
    return object("list", { x = whole(x, "x"), y = whole(y, "y"), w = whole(w, "w"), h = whole(h, "h"), items = items,
      on_select = opts.on_select, selected = #items > 0 and 1 or 0 })
  end,
  qr = function(x, y, size, text)
    size = whole(size, "size")
    if type(text) ~= "string" then error("ui.qr: text must be a string", 2) end
    if #text > LIMIT.QR_TEXT then error("ui.qr: text is " .. #text .. " bytes (at most 256)", 2) end
    if size < LIMIT.QR_MIN or size > LIMIT.QR_MAX then error("ui.qr: size must be 25 to 218", 2) end
    for _, o in pairs(sim.objs) do
      if o.kind == "qr" then error("ui.qr: 1 QR code at a time (change its text, or remove it first)", 2) end
    end
    return object("qr", { x = whole(x, "x"), y = whole(y, "y"), w = size, h = size, text = text })
  end,
  hint = function(text) sim.hint = text ~= nil and text ~= "" and clip(text) or nil end,
  -- A bundled PNG, as lua_img.c and lua_png.c take one: at most 1024 pixels a side, not interlaced.
  image = function(x, y, src, opts)
    if type(src) ~= "string" then error("ui.image: this stand-in shows bundled PNG files only", 2) end
    if opts ~= nil and type(opts) ~= "table" then error("ui.image: options must be a table", 2) end
    local scale = opts and opts.scale ~= nil and whole(opts.scale, "scale") or 1
    if scale < 1 or scale > 16 then error("ui.image: scale must be 1 to 16", 2) end
    if src == "" or src:sub(1, 1) == "/" or src:find("..", 1, true) or src == "main.lua" or src == "app.json" then
      error("ui.image: " .. src .. " not found", 2)
    end
    local f = real_open("/app/" .. src, "rb")
    if not f then error("ui.image: " .. src .. " not found", 2) end
    local head = f:read(33) or ""
    f:close()
    if #head < 33 or head:sub(1, 8) ~= "\137PNG\r\n\26\n" or head:sub(13, 16) ~= "IHDR" then error("ui.image: " .. src .. ": not a PNG or GIF", 2) end
    local w, h, depth, color, compression, filter, interlace = string.unpack(">I4I4BBBBB", head, 17)
    if w < 1 or h < 1 or w > 1024 or h > 1024 then error("ui.image: " .. src .. ": too big (1024 x 1024 at most)", 2) end
    local depths = ({ [0] = { 1, 2, 4, 8, 16 }, [2] = { 8, 16 }, [3] = { 1, 2, 4, 8 }, [4] = { 8, 16 }, [6] = { 8, 16 } })[color]
    local valid = false
    for _, d in ipairs(depths or {}) do valid = valid or d == depth end
    if not valid or compression ~= 0 or filter ~= 0 then error("ui.image: " .. src .. ": not a valid PNG", 2) end
    if interlace ~= 0 then error("ui.image: " .. src .. ": interlaced (save it without interlacing)", 2) end
    return object("image", { x = whole(x, "x"), y = whole(y, "y"), w = w * scale, h = h * scale, path = src })
  end,
  -- A canvas, as far as the app uses one (a pixel written and read back: lib/theme.lua).
  canvas = function(x, y, w, h, opts)
    w, h = whole(w, "w"), whole(h, "h")
    if w < 1 or h < 1 or w > 1024 or h > 1024 then error("ui.canvas: 1 to 1024 pixels per side", 2) end
    local scale = type(opts) == "table" and opts.scale ~= nil and whole(opts.scale, "scale") or 1
    return object("canvas", { x = whole(x, "x"), y = whole(y, "y"), w = w * scale, h = h * scale, pw = w, ph = h, px = {} })
  end,
  toast = function(text)
    if type(text) ~= "string" then error("ui.toast: text must be a string", 2) end
    sim.toasts[#sim.toasts + 1] = text
  end,
  confirm = function() error("ui.confirm is not part of this stand-in", 2) end,
  input = function() error("ui.input is not part of this stand-in", 2) end,
  clear = function()
    for _, o in pairs(sim.objs) do o.removed = true end
    sim.objs = {}
    sim.text_total = 0
    sim.hint = nil
  end,
}

-- ---------------------------------------------------------------------------
-- timer, sys, badge, json, storage

timer = {
  after = function(ms, fn) return sim.add_timer(ms, fn, false) end,
  every = function(ms, fn) return sim.add_timer(ms, fn, true) end,
  cancel = function(id)
    id = whole(id, "id")
    sim.timers[id] = nil
  end,
}

function sim.add_timer(ms, fn, every)
  ms = whole(ms, "ms")
  if type(fn) ~= "function" then error("a function is expected", 3) end
  if ms < LIMIT.TIMER_MIN_MS then ms = LIMIT.TIMER_MIN_MS end
  local n = 0
  for _ in pairs(sim.timers) do n = n + 1 end
  if n >= LIMIT.TIMERS then error("too many timers (" .. LIMIT.TIMERS .. ")", 3) end
  sim.timer_seq = sim.timer_seq + 1
  sim.timers[sim.timer_seq] = { id = sim.timer_seq, due = sim.clock + ms, period = every and ms or nil, fn = fn }
  return sim.timer_seq
end

sys = {
  millis = function() return sim.clock end,
  time = function()
    if not sim.unix then return nil end
    return sim.unix + sim.clock // 1000
  end,
  battery = function() return nil end,
  keys = function() return {} end,
  memory = function() return { used = math.floor(real_collect("count") * 1024), max = 6291456 } end,
  exit = function() sim.exited = true end,
}

badge = {
  id = function() return "7K2Q9M" end,
  owner = function() return "@tester" end,
  online = function() return sim.online end,
}

json = {
  encode = function(v) return to_json(v) end,
  decode = function(text)
    if type(text) ~= "string" then return nil, "a string is expected" end
    local ok, value = pcall(from_json, text)
    if not ok then return nil, type(value) == "table" and value.json or "invalid JSON" end
    return value
  end,
}

storage = {
  get = function(key)
    local raw = sim.storage[key]
    if raw == nil then return nil end
    return (json.decode(raw))
  end,
  set = function(key, value)
    if type(key) ~= "string" then error("a string key is expected", 2) end
    local raw = to_json(value)
    local total = #raw
    for k, v in pairs(sim.storage) do
      if k ~= key then total = total + #v end
    end
    if total > LIMIT.STORAGE then error("storage is full (16 KB per app)", 2) end
    sim.storage[key] = raw
    sim.storage_sets = (sim.storage_sets or 0) + 1
  end,
  remove = function(key) sim.storage[key] = nil end,
}

-- ---------------------------------------------------------------------------
-- http: the badge server makes the request. Here it is recorded, and the test
-- answers it (sim.respond) or lets it time out.

local RESERVED = { ["host"] = true, ["user-agent"] = true, ["content-length"] = true, ["connection"] = true }

local function finish_later(cb, ok, res)
  sim.request_seq = sim.request_seq + 1
  sim.requests[sim.request_seq] = { id = sim.request_seq, cb = cb, at = sim.clock, settled = { ok, res } }
end

local function http_get(url, a, b)
  local headers, cb = a, b
  if type(a) == "function" then headers, cb = nil, a end
  if type(cb) ~= "function" then error("a callback is expected", 2) end
  if type(url) ~= "string" or #url <= 8 or #url > LIMIT.URL or url:sub(1, 8) ~= "https://" or url:find("[^\33-\126]") then
    error("an https:// URL without spaces, at most 512 characters", 2)
  end
  local sent_headers, count = {}, 0
  local refused
  if headers ~= nil then
    if type(headers) ~= "table" then error("headers are a table", 2) end
    for k, v in pairs(headers) do
      if type(k) ~= "string" or type(v) ~= "string" or k == "" or #k > 40 or #v > 256 or k:find("[^%w%-]") or v:find("[^\32-\126]") then
        error("headers are name = value: letters, digits and - = printable text, at most 256", 2)
      end
      count = count + 1
      if count > LIMIT.HEADERS then error("at most 8 headers", 2) end
      local lower = k:lower()
      if RESERVED[lower] or lower:sub(1, 8) == "x-badge-" then refused = k end
      sent_headers[lower] = v
    end
  end
  local waiting = 0
  for _ in pairs(sim.requests) do waiting = waiting + 1 end
  local recent = 0
  for i = 1, #sim.sent do
    if sim.clock - sim.sent[i].at < 60000 then recent = recent + 1 end
  end
  local hostname = url:match("^https://([^/:?#]+)")
  if waiting >= LIMIT.CALLS then return finish_later(cb, false, "busy") end
  if not sim.online then return finish_later(cb, false, "offline") end
  if refused then return finish_later(cb, false, "bad header: " .. refused) end
  if not sim.hosts[hostname] then return finish_later(cb, false, "host not allowed") end
  if recent >= LIMIT.HTTP_PER_MIN then return finish_later(cb, false, "too fast") end
  sim.request_seq = sim.request_seq + 1
  local id = sim.request_seq
  sim.requests[id] = { id = id, cb = cb, at = sim.clock, url = url }
  sim.sent[#sim.sent + 1] = { id = id, url = url, headers = sent_headers, at = sim.clock }
end

http = {
  get = http_get,
  post = function() error("this stand-in has http.get only: the Solume app reads, it never posts", 2) end,
  request = function() error("this stand-in has http.get only: the Solume app reads, it never posts", 2) end,
}

-- ---------------------------------------------------------------------------
-- The sandbox: what a badge app does not have.

local app_print = {}
function print(...)
  local parts = table.pack(...)
  for i = 1, parts.n do app_print[i] = tostring(parts[i]) end
  sim.prints[#sim.prints + 1] = table.concat(app_print, "\t", 1, parts.n)
end

local loaded, loading = {}, {}
function require(name)
  -- Lowercase letters, digits, "_" and "-", with dots between folders (lua_fs.c).
  if type(name) ~= "string" or name:find("[^a-z0-9_%.%-]") then error("bad module name", 2) end
  if loaded[name] ~= nil then return loaded[name] end
  if loading[name] then error('require: module "' .. name .. '" requires itself', 2) end
  loading[name] = true
  local path = "/app/" .. name:gsub("%.", "/") .. ".lua"
  local chunk, err = real_loadfile(path)
  if not chunk then error("module '" .. name .. "' not found: " .. tostring(err), 2) end
  local value = chunk()
  if value == nil then value = true end
  loaded[name] = value
  loading[name] = nil
  return value
end

io, os, debug, package, load, loadfile, dofile, warn = nil, nil, nil, nil, nil, nil, nil, nil
string.dump = nil
function collectgarbage(what)
  if what == "count" then return real_collect("count") end
  error("collectgarbage('" .. tostring(what) .. "') is not available on the badge", 2)
end

-- A badge app defines its callbacks as globals and nothing else: any other
-- global written or read is a typo.
local CALLBACKS = { on_key = true, on_key_up = true, on_tick = true, on_mesh = true, on_meet = true, on_exit = true, on_service = true, on_mail = true }
local ABSENT = { led = true, wifi = true, mesh = true, ble = true, lamps = true, items = true, profile = true, quest = true, rpc = true, ws = true,
  crypto = true, solana = true, fs = true }
setmetatable(_G, {
  __newindex = function(t, k, v)
    if not CALLBACKS[k] then error("the app set a global: " .. tostring(k), 2) end
    rawset(t, k, v)
  end,
  __index = function(_, k)
    if CALLBACKS[k] or ABSENT[k] then return nil end
    error("the app read an undefined global: " .. tostring(k), 2)
  end,
})

-- ---------------------------------------------------------------------------
-- Driving the app

function sim.boot()
  local chunk, err = real_loadfile("/app/main.lua")
  if not chunk then error(err, 0) end
  run("main.lua", chunk)
end

-- A list on screen takes UP / DOWN, and SELECT when it has on_select, before on_key.
local function focused_list()
  local best
  for _, o in pairs(sim.objs) do
    if o.kind == "list" and not o.hidden and (not best or o.id > best.id) then best = o end
  end
  return best
end

-- Returns true when the app handled the key. BACK left unhandled closes the app.
function sim.key(key, rep)
  if sim.exited then return false end
  local list = focused_list()
  if list and (key == "up" or key == "down") then
    -- A press past either end goes round to the other; a held key stops at the end (core/ui.c).
    local n = #list.items
    local to = list.selected + (key == "up" and -1 or 1)
    if to < 1 then to = rep and 1 or n elseif to > n then to = rep and n or 1 end
    if n > 0 then list.selected = to end
    return true
  end
  if list and key == "select" and list.on_select and list.selected >= 1 then
    run("on_select", list.on_select, list.selected, list.items[list.selected])
    return true
  end
  local on_key = rawget(_G, "on_key")
  local handled = on_key and run("on_key " .. key, on_key, key, rep == true) or false
  if key == "back" and not handled then sim.exit() end
  return handled == true
end

function sim.exit()
  if sim.exited then return end
  local on_exit = rawget(_G, "on_exit")
  if on_exit then run("on_exit", on_exit) end
  sim.exited = true
end

-- Let `ms` pass: timers fire in order, unanswered requests time out after 6 s.
function sim.advance(ms)
  local target_ms = sim.clock + ms
  while not sim.exited do
    local next_due, what
    for _, t in pairs(sim.timers) do
      if t.due <= target_ms and (not next_due or t.due < next_due or (t.due == next_due and t.id < what.id)) then
        next_due, what = t.due, t
      end
    end
    for _, r in pairs(sim.requests) do
      local due = r.settled and r.at or (r.at + LIMIT.HTTP_TIMEOUT_MS)
      if due <= target_ms and (not next_due or due < next_due) then next_due, what = due, r end
    end
    if not what then break end
    if next_due > sim.clock then sim.clock = next_due end
    if what.cb then
      sim.requests[what.id] = nil
      if what.settled then
        run("http callback", what.cb, what.settled[1], what.settled[2])
      else
        run("http callback", what.cb, false, "timeout")
      end
    else
      if what.period then what.due = what.due + what.period else sim.timers[what.id] = nil end
      run("timer", what.fn)
    end
  end
  if target_ms > sim.clock then sim.clock = target_ms end
end

-- Answer request `id`: respond(id, false, "offline") or respond(id, true, {status=, body=, ...}).
function sim.respond(id, ok, res)
  local r = sim.requests[id]
  if not r then error("no such waiting request: " .. tostring(id), 0) end
  sim.requests[id] = nil
  if ok and type(res) == "table" then
    if res.truncated == nil then res.truncated = false end
    if res.type == nil then res.type = "application/json" end
  end
  run("http callback", r.cb, ok, res)
end

-- The same, with the answer taken from the harness: {"ok": true, "res": {"status": 200, "body": "..."}}
-- or {"ok": false, "res": "offline"}.
function sim.respond_taken(id)
  local p = from_json(host.take())
  sim.respond(id, p.ok == true, p.res)
end

-- Hand a result to the harness (as JSON text; a string is passed as it is).
function sim.reply(value)
  host.give(type(value) == "string" and value or to_json(value))
end

-- A JSON value from the harness, as a Lua value.
function sim.take()
  return from_json(host.take())
end

-- Settings of a run, from the harness: {"hosts": [...], "storage": {key: json text}, "online": bool, "unix": seconds | false}
function sim.configure()
  local c = from_json(host.take())
  sim.hosts = {}
  for i = 1, #(c.hosts or {}) do sim.hosts[c.hosts[i]] = true end
  for k, v in pairs(c.storage or {}) do sim.storage[k] = v end
  if c.online ~= nil then sim.online = c.online end
  if c.unix ~= nil then sim.unix = c.unix or nil end
  sim.light = c.light == true   -- the badge's Light theme
end

-- Text widths by the app's own estimate (lib/fmt.lua), for the layout checks: a JSON list in, a JSON list out.
function sim.measure()
  local texts = from_json(host.take())
  local F = require("lib.fmt")
  local out = {}
  for i = 1, #texts do out[i] = F.textw(texts[i]) end
  return to_json(out)
end

-- What is on screen and what the app is waiting for, as JSON for the harness.
function sim.state()
  local objs = {}
  for _, o in pairs(sim.objs) do
    local copy = {}
    for k, v in pairs(o) do
      if k == "items" then
        local items = {}
        for i = 1, #v do
          local it = v[i]
          items[i] = type(it) == "table" and { title = it.title, sub = it.sub, right = it.right } or { title = tostring(it) }
        end
        copy.items = items
      elseif type(v) ~= "function" and type(v) ~= "table" then
        copy[k] = v
      end
    end
    objs[#objs + 1] = copy
  end
  table.sort(objs, function(a, b) return a.id < b.id end)
  local waiting = {}
  for _, r in pairs(sim.requests) do
    if not r.settled then waiting[#waiting + 1] = { id = r.id, url = r.url, at = r.at } end
  end
  table.sort(waiting, function(a, b) return a.id < b.id end)
  local timers = 0
  for _ in pairs(sim.timers) do timers = timers + 1 end
  local stored = {}
  for k, v in pairs(sim.storage) do stored[#stored + 1] = { key = k, value = v } end
  local modules = {}
  for name in pairs(loaded) do modules[#modules + 1] = name end
  table.sort(modules)
  return to_json({
    clock = sim.clock, objs = objs, bg = sim.bg or false, hint = sim.hint or false, text_total = sim.text_total,
    waiting = waiting, sent = sim.sent, timers = timers, toasts = sim.toasts, prints = sim.prints, modules = modules,
    storage = stored, storage_sets = sim.storage_sets or 0, peak = sim.peak, peak_in = sim.peak_in or "", exited = sim.exited,
  })
end

rawset(_G, "__sim", sim)
