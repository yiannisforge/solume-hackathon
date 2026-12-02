-- The parts every Solume screen is built from: header with a status pill, a
-- toolbar of chips, table text, the selection bar, a message area and the key
-- hints. All of it is the badge's own UI objects (ui.label, ui.rect,
-- ui.gradient); objects are drawn in the order they are made, so a screen makes
-- its backgrounds before its text.

local T = require("lib.theme")
local F = require("lib.fmt")

local K = {}

-- A label that remembers what it shows, so setting the same text or colour
-- again costs nothing (a screen re-renders every second).
function K.label(x, y, text, opts)
  return { obj = ui.label(x, y, text, opts), text = text, color = opts.color }
end

function K.set(l, text, color)
  if text ~= nil and l.text ~= text then
    l.obj:text(text)
    l.text = text
  end
  if color ~= nil and l.color ~= color then
    l.obj:color(color)
    l.color = color
  end
end

-- 12 px text. Left-aligned text has no width (a label with a width wraps what
-- does not fit, so callers cut it with fmt.fit); right-aligned and centred text
-- has a column to sit in.
function K.text(x, y, s, color)
  return K.label(x, y, s or "", { size = 12, color = color or T.TEXT })
end

function K.right(x, w, y, s, color)
  return K.label(x, y, s or "", { size = 12, color = color or T.TEXT, w = w, align = "right" })
end

function K.center(x, w, y, s, color)
  return K.label(x, y, s or "", { size = 12, color = color or T.TEXT, w = w, align = "center" })
end

-- The top bar: a title on the left, the status pill ("LIVE 12s") on the right.
function K.header(title)
  ui.bg(T.BG)
  ui.rect(0, 0, T.W, T.HEAD_H, { color = T.PANEL })
  return {
    title = K.label(6, 4, title, { size = 14, color = T.TEXT }),
    status = K.right(196, 120, 5, "", T.DIM),
  }
end

-- The Solana gradient as a hairline under the header.
function K.accent()
  ui.gradient(0, T.HEAD_H, T.W, 2)
end

function K.status(head, text, color)
  K.set(head.status, text, color)
end

-- A row of chips under the header. `widths`: one per chip, left to right.
function K.toolbar(widths)
  local bar = { chips = {} }
  local x = 4
  for i = 1, #widths do
    local w = widths[i]
    bar.chips[i] = {
      rect = ui.rect(x, T.BAR_Y, w, T.BAR_H, { color = T.RAISED, radius = 4 }),
      label = K.center(x, w, T.BAR_Y + 2, "", T.TEXT),
      w = w,
      bg = T.RAISED,
      fg = T.TEXT,
    }
    x = x + w + 4
  end
  return bar
end

-- What chip i says, and its colour while it is not the focused one.
function K.chip(bar, i, text, color)
  local c = bar.chips[i]
  c.fg = color or T.TEXT
  K.set(c.label, F.fit(text, c.w - 6))
end

-- Highlight chip i (nil: none has the focus).
function K.focus(bar, i)
  for n = 1, #bar.chips do
    local c = bar.chips[n]
    local bg = n == i and T.PURPLE or T.RAISED
    if c.bg ~= bg then
      c.rect:color(bg)
      c.bg = bg
    end
    K.set(c.label, nil, n == i and 0xFFFFFF or c.fg)
  end
end

-- The selected row: a purple bar with a green edge, made before the rows' text.
function K.selection(h)
  return {
    bg = ui.rect(2, 0, T.W - 4, h, { color = T.SELECT, radius = 3 }),
    mark = ui.rect(2, 0, 3, h, { color = T.GREEN, radius = 1 }),
    shown = true,
  }
end

-- Put the selection at y, or hide it (y = nil).
function K.select(sel, y)
  local show = y ~= nil
  if show and sel.y ~= y then
    sel.bg:pos(2, y)
    sel.mark:pos(2, y)
    sel.y = y
  end
  if sel.shown ~= show then
    sel.bg:show(show)
    sel.mark:show(show)
    sel.shown = show
  end
end

-- Two centred lines for "loading", "nothing here" and errors.
function K.message(y)
  return { a = K.center(8, 304, y, "", T.TEXT), b = K.center(8, 304, y + 17, "", T.DIM) }
end

function K.say(m, a, b, color)
  K.set(m.a, a and F.fit(a, 300) or "", color or T.TEXT)
  K.set(m.b, b and F.fit(b, 300) or "")
end

-- Key hints along the bottom, in Solume's colours whichever theme the badge has.
function K.footer()
  ui.rect(0, T.FOOT_Y, T.W, T.FOOT_H, { color = T.PANEL })
  ui.rect(0, T.FOOT_Y, T.W, 1, { color = T.LINE })
  return K.text(6, T.FOOT_Y + 2, "", T.DIM)
end

function K.hint(foot, text)
  K.set(foot, F.fit(text, T.W - 12))
end

return K
