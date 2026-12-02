-- Solume's badge API (GET https://solume.fun/api/badge/v1/...): requests, the
-- answers turned into named fields, and the freshness rules.
--
-- An answer is positional arrays (the badge receives at most about 3.5 KB), and
-- the only clock value in it is `t`, unix seconds: every other time is an age in
-- seconds relative to `t`. The layout is src/shared/badge.ts in the Solume
-- repository; a change of meaning there is a new API version, not this one.
--
-- Everything that arrives is checked before use: a field of the wrong type is
-- "no value", never an error on screen.

local A = {}

A.HOST = "solume.fun"
A.BASE = "https://" .. A.HOST .. "/api/badge/v1"
A.VERSION = 1

A.TIMEFRAMES = { "5m", "15m", "30m", "1h", "6h", "24h" }
A.TF_LABEL = { ["5m"] = "5M", ["15m"] = "15M", ["30m"] = "30M", ["1h"] = "1H", ["6h"] = "6H", ["24h"] = "24H" }

-- Sorts: `metric` says what the list's fourth column shows for it.
A.SORTS = {
  { code = "vol", chip = "VOL", title = "Token volume", sub = "All trading in the token", metric = "vol" },
  { code = "lps", chip = "LP SOL", title = "LP Score: SOL pools", sub = "Best SOL-quoted Meteora pool", metric = "vol" },
  { code = "lpu", chip = "LP USDC", title = "LP Score: USDC pools", sub = "Best USDC-quoted Meteora pool", metric = "vol" },
  { code = "pvs", chip = "POOL VOL SOL", title = "Pool volume: SOL pools", sub = "Top SOL-quoted pool", metric = "pool" },
  { code = "pvu", chip = "POOL VOL USDC", title = "Pool volume: USDC pools", sub = "Top USDC-quoted pool", metric = "pool" },
  { code = "vts", chip = "VOL/TVL SOL", title = "Vol/TVL: SOL pools", sub = "Highest pool turnover", metric = "ratio" },
  { code = "vtu", chip = "VOL/TVL USDC", title = "Vol/TVL: USDC pools", sub = "Highest pool turnover", metric = "ratio" },
}
A.SORT_BY_CODE = {}
for i = 1, #A.SORTS do A.SORT_BY_CODE[A.SORTS[i].code] = A.SORTS[i] end

-- Pool kinds: the three Meteora programs, and where each pool lives on Meteora.
A.KINDS = {
  [0] = { tag = "DLMM", name = "Meteora DLMM", step = "Bin step", path = "dlmm" },
  [1] = { tag = "PRO", name = "Meteora DLMM Pro", step = "Tick spacing", path = "dlmm-pro" },
  [2] = { tag = "DAMM2", name = "Meteora DAMM v2", step = nil, path = "dammv2" },
}
A.QUOTES = { [0] = "SOL", [1] = "USDC" }

-- Freshness, as on solume.fun: pool values are live for 60 s, then the last
-- valid ones are shown marked stale, and after 15 minutes they are withdrawn.
A.LIVE_MAX_S = 60
A.STALE_MAX_S = 900
-- The badge's clock and Solume's are compared only to cover the few seconds an
-- answer may wait in Solume's shared cache or on the way: never more than this.
A.MAX_SKEW_S = 15

local BASE58 = "^[1-9A-HJ-NP-Za-km-z]+$"

function A.is_address(s)
  return type(s) == "string" and #s >= 32 and #s <= 44 and s:match(BASE58) ~= nil
end

-- ---------------------------------------------------------------------------
-- Reading fields

local huge = math.huge

local function num(x)
  if type(x) == "number" and x == x and x < huge and x > -huge then return x end
  return nil
end

-- A whole number, or nil: also for a number too large to be one on the badge
-- (its integers are 32-bit; a larger one arrives as a float and stays a float).
local function int(x)
  local n = num(x)
  if not n then return nil end
  return math.tointeger(n) or math.tointeger(math.floor(n))
end

-- Text the badge's fonts can draw: printable ASCII, cut at `max` bytes.
local function text(x, max)
  if type(x) ~= "string" then return nil end
  x = x:gsub("[^\32-\126]", "?")
  if #x > max then x = x:sub(1, max) end
  return x
end

local function bit(flags, mask)
  return flags & mask ~= 0
end

local function envelope(d)
  local e = {
    t = int(d.t),
    tf = A.TF_LABEL[d.tf] and d.tf or nil,
    refresh = int(d.r) or 30,
    tv = d.tv == 1,
    tc = int(d.tc) or 0,
  }
  if e.refresh < 10 then e.refresh = 10 elseif e.refresh > 600 then e.refresh = 600 end
  local s = d.sol
  if type(s) == "table" and num(s[1]) and s[1] > 0 then
    e.sol = { price = s[1], age = int(s[2]) or 0, fresh = int(s[3]) or 0 }
  end
  local l = type(d.lp) == "table" and d.lp or {}
  -- state: 0 ranked, 1 refreshing (previous ranking served), 2 warming, 3 expired
  e.lp = { ready = l[1] == 1, state = int(l[2]) or 2, age = int(l[3]), universe = int(l[4]) or 0 }
  return e
end

-- status (a token headline): 0 live, 1 stale, 2 refreshing (not fetched yet), 3 none
local function market_row(r)
  if type(r) ~= "table" or not A.is_address(r[2]) then return nil end
  local flags = int(r[13]) or 0
  return {
    sym = text(r[1], 10) or "?",
    mint = r[2],
    price = num(r[3]),
    chg = num(r[4]),
    vol = num(r[5]),
    lp_sol = int(r[6]),
    lp_usdc = int(r[7]),
    metric = num(r[8]),
    status = int(r[9]) or 3,
    age = int(r[10]),
    fresh = int(r[11]),
    pool_age = int(r[12]),
    vol_held = bit(flags, 1) or bit(flags, 2),
    chg_held = bit(flags, 4),
    lp_sol_est = bit(flags, 8),
    lp_usdc_est = bit(flags, 16),
  }
end

local function asset_head(a)
  if type(a) ~= "table" then return nil end
  local flags = int(a[11]) or 0
  return {
    sym = text(a[1], 10) or "?",
    name = text(a[2], 40) or "",
    price = num(a[3]),
    chg = num(a[4]),
    vol = num(a[5]),
    lp_sol = int(a[6]),
    lp_usdc = int(a[7]),
    status = int(a[8]) or 3,
    age = int(a[9]),
    fresh = int(a[10]),
    vol_held = bit(flags, 1) or bit(flags, 2),
    chg_held = bit(flags, 4),
    lp_sol_est = bit(flags, 8),
    lp_usdc_est = bit(flags, 16),
    type = text(a[12], 24) or "",
  }
end

local function pool_row(p)
  if type(p) ~= "table" or not A.is_address(p[1]) then return nil end
  local kind, quote = int(p[2]), int(p[3])
  if not A.KINDS[kind] or not A.QUOTES[quote] then return nil end
  local flags = int(p[11]) or 0
  return {
    address = p[1],
    kind = kind,
    quote = quote,
    step = int(p[4]),
    fee = num(p[5]),
    vol = num(p[6]),
    fees = num(p[7]),
    tvl = num(p[8]),
    lp = int(p[9]),
    age = int(p[10]),
    fees_est = bit(flags, 1),
    lp_est = bit(flags, 2),
    fee_variable = bit(flags, 4),
    is_new = bit(flags, 8),
    thin = bit(flags, 16),
    -- 0 scored, 1 not refreshed, 2 expired, 3 warming, 4 dust, 5 no volume, 6 no fees, 7 small universe, 8 other
    no_score = int(p[12]) or 8,
  }
end

local function list_of(raw, read)
  local out = {}
  if type(raw) == "table" then
    for i = 1, #raw do
      local row = read(raw[i])
      if row then out[#out + 1] = row end
    end
  end
  return out
end

function A.read_markets(d)
  local m = envelope(d)
  m.sort = A.SORT_BY_CODE[d.s] and d.s or "vol"
  m.offset = int(d.o) or 0
  m.total = int(d.total) or 0
  m.rows = list_of(d.rows, market_row)
  return m
end

function A.read_asset(d)
  local a = asset_head(d.a)
  if not a then return nil end
  local m = envelope(d)
  m.asset = a
  m.offset = int(d.o) or 0
  m.total = int(d.total) or 0
  m.pools = list_of(d.pools, pool_row)
  return m
end

-- ---------------------------------------------------------------------------
-- Requests

-- When the answer was received, and how far behind Solume's clock it already
-- was then (bounded: the two clocks are not the same clock).
local function stamp(m)
  m.rx = sys.millis()
  local skew = 0
  local now = sys.time and sys.time()
  if m.t and type(now) == "number" then
    skew = now - m.t
    if skew < 0 then skew = 0 elseif skew > A.MAX_SKEW_S then skew = A.MAX_SKEW_S end
  end
  m.skew = skew
  return m
end

-- cb(data) or cb(nil, err). err = {kind = "net" | "http" | "version" | "bad", code = , status = }
local function get(path, manual, read, cb)
  local function done(ok, res)
    if not ok then return cb(nil, { kind = "net", code = tostring(res) }) end
    if type(res) ~= "table" then return cb(nil, { kind = "bad" }) end
    local body = type(res.body) == "string" and res.body or ""
    if res.status ~= 200 then
      local e = json.decode(body)
      local code = type(e) == "table" and type(e.error) == "table" and e.error.code or nil
      return cb(nil, { kind = "http", status = int(res.status) or 0, code = type(code) == "string" and code or nil })
    end
    if res.truncated then return cb(nil, { kind = "bad", code = "truncated" }) end
    local d = json.decode(body)
    if type(d) ~= "table" or type(d.v) ~= "number" then return cb(nil, { kind = "bad", code = "json" }) end
    -- An answer of another API version is not guessed at: the app says it needs an update.
    if d.v ~= A.VERSION then return cb(nil, { kind = "version" }) end
    local m = read(d)
    if not m then return cb(nil, { kind = "bad", code = "shape" }) end
    cb(stamp(m))
  end
  -- A manual refresh asks Solume to answer from its live service rather than
  -- its few-second shared copy (the same header the site's refresh button sends).
  local ok, err
  if manual then
    ok, err = pcall(http.get, A.BASE .. path, { ["X-Solume-Refresh"] = "1" }, done)
  else
    ok, err = pcall(http.get, A.BASE .. path, done)
  end
  if not ok then cb(nil, { kind = "bad", code = tostring(err) }) end
end

function A.markets(tf, sort, offset, n, manual, cb)
  get(string.format("/markets?tf=%s&s=%s&o=%d&n=%d", tf, sort, offset, n), manual, A.read_markets, cb)
end

-- `pool`: one pool of the asset by address (the pool screen), or nil for a page of them.
function A.asset(mint, tf, offset, n, pool, manual, cb)
  local path = string.format("/assets/%s?tf=%s&o=%d&n=%d", mint, tf, offset, n)
  if pool then path = path .. "&pool=" .. pool end
  get(path, manual, A.read_asset, cb)
end

-- What an error means to the person holding the badge: a short status word and a sentence.
function A.explain(err)
  if err.kind == "net" then
    local c = err.code
    if c == "offline" then
      -- The badge also says "offline" when it has Wi-Fi and its server does not answer.
      if badge.online() then return "NO LINK", "The badge server did not answer" end
      return "OFFLINE", "No Wi-Fi: join a network in Settings"
    end
    if c == "not linked" then return "UNLINKED", "Claim this badge to go online" end
    if c == "denied" or c == "host not allowed" then return "DENIED", "The badge server refused the request" end
    if c == "too fast" or c == "busy" or c == "rate limited" then return "BUSY", "Too many requests: slowing down" end
    if c == "timeout" then return "TIMEOUT", "Solume did not answer in time" end
    if c == "bad answer from the server" then return "ERROR", "The answer could not be read" end
    -- A test run before publishing, from an account without X linked.
    if c:find("Link X", 1, true) then return "LINK X", "Link X on your profile to test http" end
    return "NO LINK", "Solume could not be reached"
  end
  if err.kind == "http" then
    if err.status == 429 then return "BUSY", "Solume is rate limiting: slowing down" end
    if err.status == 503 then return "PAUSED", "Solume is temporarily unavailable" end
    if err.status == 404 then return "MISSING", "Solume has no such page (HTTP 404)" end
    if err.status == 403 then return "BLOCKED", "Solume refused the badge server (403)" end
    return "ERROR", "Solume answered " .. tostring(err.status)
  end
  if err.kind == "version" then return "UPDATE", "Update the Solume app in the App Store" end
  return "ERROR", "Solume sent an answer this app cannot read"
end

-- Seconds before the next automatic attempt after `fails` failures in a row.
function A.retry_after(err, fails)
  if err.kind == "version" then return 600 end
  if err.kind == "http" and (err.status == 429 or err.status == 503) then return 60 end
  if err.kind == "net" and (err.code == "too fast" or err.code == "busy" or err.code == "rate limited") then return 60 end
  local s = 10
  for _ = 2, fails do s = s * 2 end
  if s > 60 then s = 60 end
  return s
end

-- ---------------------------------------------------------------------------
-- Freshness (pure: what a value is `elapsed` seconds after its answer was built)

-- Seconds since the answer was built on Solume.
function A.elapsed(m)
  return m.skew + (sys.millis() - m.rx) // 1000
end

-- A token headline: "live", "stale" (the last valid snapshot; its refresh is
-- late), "wait" (not fetched yet) or "none" (the source has no data for it).
function A.token_state(h, elapsed)
  if h.status == 0 then
    if h.fresh and h.fresh - elapsed < 0 then return "stale" end
    return "live"
  end
  if h.status == 1 then return "stale" end
  if h.status == 2 then return "wait" end
  return "none"
end

-- A pool snapshot of age `age` at the answer: "live" to 60 s, "stale" to
-- 15 minutes, then "gone" (its figures are no longer shown).
function A.pool_state(age, elapsed)
  if not age then return "gone" end
  local a = age + elapsed
  if a <= A.LIVE_MAX_S then return "live" end
  if a <= A.STALE_MAX_S then return "stale" end
  return "gone"
end

-- The SOL/USD rate to convert with now, or nil and why ("stale" | "missing"):
-- a figure is never converted with a rate that is no longer current.
function A.sol_rate(m, elapsed)
  local s = m.sol
  if not s then return nil, "missing" end
  if s.fresh - elapsed < 0 then return nil, "stale" end
  return s.price
end

-- ---------------------------------------------------------------------------
-- Links for the QR codes: Solume's own fixed patterns (src/shared/pools.ts),
-- built only from checked base58 addresses.

function A.gmgn_url(mint)
  if not A.is_address(mint) then return nil end
  return "https://gmgn.ai/sol/token/" .. mint
end

function A.pool_url(kind, address)
  local k = A.KINDS[kind]
  if not k or not A.is_address(address) then return nil end
  return "https://app.meteora.ag/" .. k.path .. "/" .. address
end

return A
