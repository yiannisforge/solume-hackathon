-- Figures as text, the way solume.fun writes them (src/frontend/lib/format.ts and
-- money.ts), and how wide that text is on the badge.
--
-- The badge's Lua has 32-bit floats (about 7 digits): nothing here needs more.
-- Money is formatted with "%.0f" / fixed(), never "%d": a large figure is a
-- float, and "%d" refuses a float that is not a whole 32-bit number.

local F = {}

local floor, abs, huge = math.floor, math.abs, math.huge
local sfmt = string.format

F.NONE = "--"      -- no value
F.WAIT = "..."     -- not fetched or ranked yet
F.NA = "n/a"       -- the source has no such figure at this timeframe

local function finite(v)
  return type(v) == "number" and v == v and v < huge and v > -huge
end
F.finite = finite

-- Powers of ten as correctly rounded literals (multiplying up drifts in 32-bit floats).
local POW = {}
for k = -12, 12 do POW[k] = tonumber("1e" .. k) end

-- floor(log10(a)) for a > 0.
local function mag(a)
  local e = 0
  if a >= 1 then
    while e < 12 and a >= POW[e + 1] do e = e + 1 end
  else
    e = -1
    while e > -12 and a < POW[e] do e = e - 1 end
  end
  return e
end

-- v with d decimals, as JavaScript's toFixed writes the figures Solume shows.
-- "%.1f" rounds the number's exact value, as toFixed does; they differ only
-- when that value lies exactly between two results (1.25: "1.2" in C, "1.3" in
-- JavaScript). Such a value is an odd multiple of 1 / 2^(d+1), and is rounded
-- away from zero here.
local function fixed(v, d)
  local m = abs(v) * (1 << (d + 1))
  if m < 1e9 and m == floor(m) and m % 2 == 1 then
    local s = POW[d]
    local n = floor(abs(v) * s + 0.5) / s
    return sfmt("%." .. d .. "f", v < 0 and -n or n)
  end
  return sfmt("%." .. d .. "f", v)
end
F.fixed = fixed

-- n significant figures in plain notation, trailing zeros kept: the decimals
-- follow the figure's own magnitude (money.ts sig()).
local function sig(v, n)
  if v == 0 then return fixed(0, n - 1) end
  local d = n - 1 - mag(abs(v))
  if d < 0 then d = 0 elseif d > 12 then d = 12 end
  return fixed(v, d)
end
F.sig = sig

-- n significant figures as JavaScript's toPrecision writes them: when rounding
-- carries into the next magnitude (0.00999 to three figures is 0.0100, not
-- 0.01000), the result still has n figures.
local function precision(v, n)
  local s = sig(v, n)
  if v ~= 0 then
    local d = n - 1 - mag(abs(v))
    local r = tonumber(s)
    if d > 0 and d <= 12 and r and r ~= 0 and mag(abs(r)) > mag(abs(v)) then return fixed(v, d - 1) end
  end
  return s
end
F.precision = precision

-- "1234567" -> "1,234,567" (the digits before a decimal point).
local function commas(s)
  local int, rest = s:match("^(%d+)(.*)$")
  if not int then return s end
  local n
  repeat
    int, n = int:gsub("^(%d+)(%d%d%d)", "%1,%2")
  until n == 0
  return int .. rest
end
F.commas = commas

local function whole(a)
  return commas(sfmt("%.0f", floor(a + 0.5)))
end

-- $0 / <$1 / $9,870 / $12.3k / $456k / $1.23m / $12.3m / $1.23b
function F.usd_compact(v)
  if not finite(v) then return F.NONE end
  local a = abs(v)
  local sign = v < 0 and "-" or ""
  if a == 0 then return "$0" end
  if a < 1 then return "<$1" end
  if a < 1e4 then return sign .. "$" .. whole(a) end
  if a < 1e6 then return sign .. "$" .. fixed(a / 1e3, a < 1e5 and 1 or 0) .. "k" end
  if a < 1e9 then return sign .. "$" .. fixed(a / 1e6, a < 1e7 and 2 or 1) .. "m" end
  return sign .. "$" .. fixed(a / 1e9, 2) .. "b"
end

-- $1,234.56 / $0.1234 / $0.00123
function F.usd_price(v)
  if not finite(v) then return F.NONE end
  if v >= 1 then return "$" .. commas(fixed(v, 2)) end
  if v >= 0.01 then return "$" .. fixed(v, 4) end
  return "$" .. precision(v, 3)
end

-- Amounts in SOL: 0.0042 / 4.10 / 12.3 / 4,210 / 12.4k / 1.25m. A genuine
-- non-zero never reads as zero. The badge's fonts have no SOL sign, so a SOL
-- figure is the bare number and a USD one always carries its "$".
function F.sol_compact(v)
  if not finite(v) then return F.NONE end
  local a = abs(v)
  local sign = v < 0 and "-" or ""
  if a == 0 then return "0" end
  if a < 0.0001 then return "<0.0001" end
  if a < 1 then return sign .. sig(a, 2) end
  if a < 100 then return sign .. fixed(a, a < 10 and 2 or 1) end
  if a < 1e4 then return sign .. whole(a) end
  if a < 1e6 then return sign .. fixed(a / 1e3, a < 1e5 and 1 or 0) .. "k" end
  return sign .. fixed(a / 1e6, 2) .. "m"
end

-- Prices in SOL: five significant figures above 1 (1.2948 / 12.500 / 125.00),
-- four below, one decimal at most from 1,000.
function F.sol_price(v)
  if not finite(v) then return F.NONE end
  if v == 0 then return "0" end
  if v >= 1000 then return (commas(fixed(v, 1)):gsub("%.0$", "")) end
  if v >= 1 then return fixed(v, v < 10 and 4 or (v < 100 and 3 or 2)) end
  return sig(v, 4)
end

-- "+1.20%" / "-0.35%" / "0.00%" and how it reads: "up", "down" or "flat". A
-- change that rounds to zero has no sign (never "-0.00%").
function F.pct(v)
  if not finite(v) then return F.NONE, "flat" end
  local s = fixed(v, abs(v) >= 100 and 0 or 2)
  if s:match("^%-?0%.?0*$") then return (s:gsub("%-", "")) .. "%", "flat" end
  if v > 0 then return "+" .. s .. "%", "up" end
  return s .. "%", "down"
end

-- Volume / TVL: 20.0x / 0.35x / 0x
function F.turnover(v)
  if not finite(v) then return F.NONE end
  if v == 0 then return "0x" end
  if v >= 1 then return fixed(v, 1) .. "x" end
  return precision(v, 2) .. "x"
end

-- A pool's configured fee rate: 0.25% / 0.005% / 0%
function F.fee_pct(p)
  if not finite(p) then return F.NONE end
  if p == 0 then return "0%" end
  if p < 0.01 then return (fixed(p, 4):gsub("0+$", ""):gsub("%.$", "")) .. "%" end
  return fixed(p, 2) .. "%"
end

-- "43s" below two minutes, then "12m", then "3h" (seconds in, never negative).
function F.age(s)
  if not finite(s) or s < 0 then s = 0 end
  if s < 120 then return sfmt("%.0f", floor(s)) .. "s" end
  if s < 7200 then return sfmt("%.0f", floor(s / 60)) .. "m" end
  return sfmt("%.0f", floor(s / 3600)) .. "h"
end

-- "5rCf..x9Qd": an address a person can tell apart.
function F.short(address, head, tail)
  head, tail = head or 4, tail or 4
  if #address <= head + tail + 2 then return address end
  return address:sub(1, head) .. ".." .. address:sub(-tail)
end

-- The display currency of one render: USD, or SOL at one rate for every figure.
-- money.rate is nil in USD. Percentages and ratios are never converted.
function F.compact(money, usd)
  if not finite(usd) then return F.NONE end
  if money.rate then return F.sol_compact(usd / money.rate) end
  return F.usd_compact(usd)
end

function F.price(money, usd)
  if not finite(usd) then return F.NONE end
  if money.rate then return F.sol_price(usd / money.rate) end
  return F.usd_price(usd)
end

-- ---------------------------------------------------------------------------
-- Text width in the badge's 12 px font, in pixels.
--
-- The 12 px font is nearly, not strictly, monospaced, and a label that is wider
-- than its column wraps onto a second line, so the app measures text before it
-- shows it. These are the font's own advances (Solana OS draws every glyph a
-- whole number of pixels wide); a character the table lacks counts as the
-- widest.
local WIDTH = {}
local function class(chars, w)
  for i = 1, #chars do WIDTH[chars:byte(i)] = w end
end
class(" !'(),.:;I[]`ijl|", 5)
class("1" .. '"' .. "*-/\\^frtz{}", 6)
class("023456789#$&+<=>?EFJKLPSTXYZ_abcdeghknopqsuvxy~", 7)
class("%@ABCDGHNOQRUVw", 8)
class("MWm", 9)
WIDTH[0xE2] = 6   -- the bullet, the one character beyond ASCII the app uses
local WIDEST = 9

function F.textw(s)
  local w = 0
  for i = 1, #s do
    local b = s:byte(i)
    -- A multi-byte character counts once, at its first byte.
    if b < 0x80 or b >= 0xC0 then w = w + (WIDTH[b] or WIDEST) end
  end
  return w
end

-- s cut to fit px, ending in ".." when something was cut.
function F.fit(s, px)
  if F.textw(s) <= px then return s end
  local room = px - 2 * WIDTH[46]
  local w, keep = 0, 0
  for i = 1, #s do
    local b = s:byte(i)
    if b < 0x80 or b >= 0xC0 then
      w = w + (WIDTH[b] or WIDEST)
      if w > room then break end
    end
    keep = i    -- the last byte of a whole character
  end
  -- "Alpha Industries..", not "Alpha Industries ..".
  while keep > 0 and s:byte(keep) == 32 do keep = keep - 1 end
  return s:sub(1, keep) .. ".."
end

-- The first of the candidates that fits px (the last one if none does).
function F.pick(px, a, b, c)
  if F.textw(a) <= px or not b then return a end
  if F.textw(b) <= px or not c then return b end
  return c
end

return F
