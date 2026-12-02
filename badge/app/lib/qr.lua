-- A QR code to carry on from the badge to a phone: the token's chart on GMGN,
-- or the exact pool on Meteora. The link is built from a checked address and a
-- fixed pattern (lib/api.lua); nothing in it comes from the network.

local F = require("lib.fmt")
local T = require("lib.theme")
local K = require("lib.kit")
local app = require("lib.app")

local M = {}
M.__index = M

-- 180 px: links of this length are drawn at 4 px a module, readable at arm's length.
local QR_SIZE = 180
local QR_X, QR_Y = 6, 22
local TEXT_X = 194
local TEXT_W = T.W - TEXT_X - 6

-- args: title ("GMGN chart"), name ("TSLAx"), detail, url, address
function M.new(args)
  local self = setmetatable({}, M)
  self.title = args.title or "QR code"
  self.name = args.name or ""
  self.detail = args.detail or ""
  self.url = args.url
  self.address = args.address or ""
  return self
end

-- "https://app.meteora.ag/dlmm/5rC..." -> "app.meteora.ag"
local function host(url)
  return url and url:match("^https://([^/]+)") or ""
end

-- Text cut into lines of at most px, breaking anywhere (a link has no spaces).
local function lines(s, px, max)
  local out = {}
  local from = 1
  while from <= #s and #out < max do
    local to = from
    while to < #s and F.textw(s:sub(from, to + 1)) <= px do to = to + 1 end
    out[#out + 1] = s:sub(from, to)
    from = to + 1
  end
  return out
end

function M:enter()
  local u = {}
  u.head = K.header(self.title)
  local drawn = false
  if self.url and ui.qr then
    -- The link always fits a code of this size. It can still fail: a badge short
    -- of memory, or a Solana OS before 0.5.3, which has no ui.qr at all.
    drawn = pcall(ui.qr, QR_X, QR_Y, QR_SIZE, self.url)
  end
  if drawn then
    K.label(TEXT_X, 30, F.fit(self.name, TEXT_W - 16), { size = 14, color = T.TEXT })
    K.text(TEXT_X, 50, F.fit(self.detail, TEXT_W), T.DIM)
    K.text(TEXT_X, 82, "Scan with a", T.TEXT)
    K.text(TEXT_X, 97, "phone to open", T.TEXT)
    K.text(TEXT_X, 112, F.fit(host(self.url), TEXT_W), T.GREEN)
    K.text(TEXT_X, 148, "Address", T.FAINT)
    K.text(TEXT_X, 163, F.short(self.address, 6, 6), T.DIM)
  else
    K.accent()
    K.text(8, 34, F.fit(self.name, 300), T.TEXT)
    K.text(8, 56, self.url and "The QR code could not be drawn. The link:" or "No link for this address", T.WARN)
    local ls = lines(self.url or "", 300, 5)
    for i = 1, #ls do K.text(8, 62 + i * 15, ls[i], T.DIM) end
  end
  u.foot = K.footer()
  K.hint(u.foot, "CANCEL back")
  self.ui = u
end

function M:key(k, rep)
  if k == "back" then return app.back(rep) end
  return true
end

return M
