-- Test only (never in the upload ZIP): the main.lua of a second app that
-- badge/scripts/emulator.mjs runs on the official Solana OS emulator, beside the
-- app's own lib/ files. It prints, for the script to compare:
--
--   V <formatter> <i> <text> <reads>   lib/fmt.lua on the site's own vectors
--   P <name> <value>                   how this Lua and this host behave where
--                                      the app depends on it
--
-- so that what tests/fmt.test.mjs checks on Lua 5.4 with 64-bit numbers is also
-- checked on the badge's Lua 5.5 with 32-bit integers and floats.

local F = require("lib.fmt")
local A = require("lib.api")
local V = require("emu.vectors")
local D = require("emu.data")

local function out(...)
  local t = table.pack(...)
  for i = 1, t.n do t[i] = tostring(t[i]) end
  print(table.concat(t, "\t"))
end

local function probe(name, fn)
  local r = table.pack(pcall(fn))
  if r[1] then
    local t = {}
    for i = 2, r.n do t[#t + 1] = tostring(r[i]) end
    out("P", name, table.concat(t, " | "))
  else
    out("P", name, "ERROR " .. tostring(r[2]))
  end
end

local jobs = {}

for _, set in ipairs(V) do
  jobs[#jobs + 1] = function()
    for i = 1, #set.inputs do
      local text, reads = F[set.name](set.inputs[i])
      out("V", set.name, i, text, reads == nil and "-" or reads)
    end
  end
end

jobs[#jobs + 1] = function()
  probe("version", function() return _VERSION end)
  probe("integers", function() return math.maxinteger, math.mininteger, math.type(1), math.type(1.5) end)
  probe("float digits", function() return 16777217.0 == 16777216.0, tostring(0.1), tostring(1.0), tostring(1e15), tostring(12345.678) end)
  probe("format float", function() return string.format("%.2f %.1f %.0f %.4f", 12.345, 12.35, 2.5, 0.00012345) end)
  probe("format %d of 3.0", function() return string.format("%d", 3.0) end)
  probe("format %d of 3.5", function() return string.format("%d", 3.5) end)
  probe("tointeger", function() return math.tointeger(3.0), math.tointeger(3.5), math.tointeger(4e9), math.type(math.floor(4e9)) end)
  probe("json int", function() return math.type(json.decode("1796126412")), json.decode("1796126412") end)
  probe("json big", function() return math.type(json.decode("4000000000")), json.decode("4000000000") end)
  probe("json float", function() return math.type(json.decode("421.2")), math.type(json.decode("1e-7")), math.type(json.decode("5.0")) end)
  probe("json null in array", function()
    local t = json.decode('["a",null,3,null,null,6,null]')
    return t[1], t[2], t[3], t[6], t[7]
  end)
  probe("json bad", function() return json.decode("{nope") end)
  probe("json empty", function() return type(json.decode("[]")), type(json.decode("{}")), json.decode("null") end)
  probe("host", function() return ui.W, ui.H, type(ui.image), type(ui.qr), type(ui.list), type(sys.budget), type(on_key_up) end)
  probe("clock", function() return math.type(sys.millis()), type(sys.time()), badge.online() end)
  probe("budget", function() return sys.budget and sys.budget() end)
  probe("storage", function()
    storage.set("probe", { tf = "1h", n = 3, on = true })
    local s = storage.get("probe")
    return s.tf, math.type(s.n), s.on
  end)
  probe("collectgarbage", function() return math.type(collectgarbage("count")) end)
end

-- The fixtures through this host's json.decode and the app's own reading.
jobs[#jobs + 1] = function()
  probe("markets", function()
    local d = json.decode(D.markets_body)
    local m = A.read_markets(d)
    local r = m.rows[1]
    return #m.rows, m.total, math.type(m.t), r.sym, r.price, tostring(r.chg), tostring(r.vol), tostring(r.lp_sol), tostring(r.lp_usdc), tostring(m.rows[2].lp_sol), m.lp.ready
  end)
  probe("asset", function()
    local d = json.decode(D.asset_body)
    local m = A.read_asset(d)
    local p = m.pools[1]
    return m.asset.sym, m.asset.name, #m.pools, m.total, p.kind, p.quote, tostring(p.step), tostring(p.fee), tostring(p.vol), tostring(p.lp)
  end)
  probe("oversized whole numbers", function()
    local body = D.markets_body:gsub('"total":%d+', '"total":4000000000'):gsub('"o":%d+', '"o":3000000000')
    local d = json.decode(body)
    local m = A.read_markets(d)
    return math.type(m.total), m.total, math.type(m.offset), m.offset
  end)
  probe("links", function()
    return A.gmgn_url("5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w"), A.pool_url(1, "u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33")
  end)
end

jobs[#jobs + 1] = function()
  out("DONE")
end

-- One job a tick: each has a callback's instruction budget to itself.
local next_job = 1
ui.label(8, 8, "Solume: runtime checks", { size = 14 })
local status = ui.label(8, 30, "", { size = 12 })
local ticker
ticker = timer.every(60, function()
  local job = jobs[next_job]
  if not job then
    timer.cancel(ticker)
    return
  end
  next_job = next_job + 1
  status:text("job " .. (next_job - 1) .. " of " .. #jobs)
  job()
end)
