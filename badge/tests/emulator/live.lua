-- Test only (never in the upload ZIP): put in front of main.lua by badge/scripts/emulator-live.mjs.
--
-- An emulated badge that nobody is signed in to cannot use the badge server, so the app's requests are carried by
-- the script instead: `http.get` prints the URL, the script asks the deployed Solume API for it and writes the answer
-- into the app's folder on the emulated card, where this reads it. The app, the Lua, json.decode, the drawing and the
-- data are the real ones; only the badge server in the middle is missing.

do
  local n = 0

  local function carry(url, manual, cb)
    n = n + 1
    local name = "emu/r" .. n .. ".txt"
    local tries = 0
    print("HTTP " .. n .. " " .. url .. (manual and " manual" or ""))
    local function look()
      tries = tries + 1
      if fs.exists(name) then
        local raw = fs.read(name)
        local status, body = raw:match("^(%d+)\n(.*)$")
        if status == "0" then
          cb(false, body)
        else
          cb(true, { status = tonumber(status), body = body, type = "application/json", truncated = false })
        end
      elseif tries > 120 then
        cb(false, "timeout") -- 6 s, as the badge server gives a host
      else
        timer.after(50, look)
      end
    end
    timer.after(50, look)
  end

  http = {
    get = function(url, a, b)
      carry(url, b ~= nil and a["X-Solume-Refresh"] ~= nil, b or a)
    end,
  }
  badge.online = function() return true end
end
