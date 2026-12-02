-- Test only (never in the upload ZIP): put in front of main.lua when the app runs
-- on the official Solana OS emulator (badge/scripts/emulator.mjs).
--
-- The emulator's badge is not registered with the badge server and the Solume
-- API may not be deployed, so `http` is answered here from fixture rows in the
-- API's wire format (emu/data.lua, generated from tests/fixtures). Everything
-- else is the emulator's own: Lua 5.5, json.decode, ui, timers, storage, keys.

do
  local D = require("emu.data")

  local function page(rows, o, n)
    local out = {}
    for i = o + 1, math.min(o + n, #rows) do out[#out + 1] = rows[i] end
    return table.concat(out, ",")
  end

  local function answer(url)
    local path, query = url:match("^https://solume%.fun/api/badge/v1(/[^?]*)%??(.*)$")
    if not path then return 404, '{"error":{"code":"not_found","message":"Not found"}}' end
    local q = {}
    for k, v in query:gmatch("([^&=]+)=([^&]*)") do q[k] = v end
    local o, n = tonumber(q.o) or 0, tonumber(q.n) or 8
    local tf = q.tf or "1h"
    local t = D.t0 + sys.millis() // 1000
    -- Token volume has no 15M / 30M window; the change there is Solume's own.
    local short = tf == "15m" or tf == "30m"
    local head = string.format('{"v":1,"t":%d,"tf":"%s","r":30,"sol":%s,"lp":%s,"tv":%d,"tc":%d,', t, tf, D.sol, D.lp, short and 0 or 1, short and 2 or 1)
    if path == "/markets" then
      return 200, head .. string.format('"s":"%s","o":%d,"total":%d,"rows":[%s]}', q.s or "vol", o, #D.rows, page(D.rows, o, n))
    end
    local mint = path:match("^/assets/(%w+)$")
    if not mint then return 404, '{"error":{"code":"not_found","message":"Not found"}}' end
    local pools = D.pools
    if q.pool then
      pools = {}
      for i = 1, #D.pools do
        if D.pools[i]:find(q.pool, 1, true) then pools[#pools + 1] = D.pools[i] end
      end
    end
    return 200, head .. string.format('"a":%s,"o":%d,"total":%d,"pools":[%s]}', D.heads[mint] or D.head, o, #pools, page(pools, o, n))
  end

  http = {
    get = function(url, a, b)
      local cb = b or a
      print("GET " .. url .. (b and " (manual)" or ""))
      timer.after(D.delay, function()
        local status, body = answer(url)
        cb(true, { status = status, body = body, type = "application/json", truncated = false })
      end)
    end,
  }
  badge.online = function() return true end
end

