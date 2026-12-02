/**
 * lib/fmt.lua: figures as solume.fun writes them (the vectors come from the site's own formatters and are 32-bit
 * floats, the numbers a badge holds), and text cut to what fits a column.
 */
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { fixture, launch } from './harness.mjs';

let badge;
before(async () => {
  badge = await launch({ boot: false });
});
after(() => badge.close());

describe('figures', () => {
  const vectors = fixture('badge-format-vectors.json');

  for (const name of ['usd_compact', 'usd_price', 'sol_compact', 'sol_price', 'pct', 'turnover', 'fee_pct']) {
    it(`${name} writes what the site writes`, async () => {
      const got = await badge.eval(
        `local F = require("lib.fmt")
         local out = {}
         for i = 1, #input.rows do
           local text, reads = F[input.name](input.rows[i][1])
           out[i] = { text, reads or false }
         end
         return out`,
        { name, rows: vectors[name] },
      );
      assert.ok(vectors[name].length > 10);
      vectors[name].forEach(([input, text, reads], i) => {
        assert.equal(got[i][0], text, `${name}(${input})`);
        if (reads !== undefined) assert.equal(got[i][1], reads, `${name}(${input}) reads`);
      });
    });
  }

  it('a missing or non-finite figure is "--", never a number', async () => {
    const got = await badge.eval(
      `local F = require("lib.fmt")
       local out = {}
       for _, name in ipairs({ "usd_compact", "usd_price", "sol_compact", "sol_price", "pct", "turnover", "fee_pct" }) do
         out[#out + 1] = (F[name](nil))
         out[#out + 1] = (F[name](0 / 0))
         out[#out + 1] = (F[name](math.huge))
         out[#out + 1] = (F[name]("12"))
       end
       out[#out + 1] = F.compact({}, nil)
       out[#out + 1] = F.price({ rate = 100 }, nil)
       return out`,
    );
    assert.deepEqual([...new Set(got)], ['--']);
  });

  it('the display currency converts with one rate, and USD always carries its $', async () => {
    const got = await badge.eval(
      `local F = require("lib.fmt")
       local usd, sol = {}, { rate = 142.31 }
       return { F.price(usd, 421.2), F.price(sol, 421.2), F.compact(usd, 1450000), F.compact(sol, 1450000), F.compact(sol, 0.004), F.price(sol, 0) }`,
    );
    assert.deepEqual(got, ['$421.20', '2.9597', '$1.45m', '10.2k', '<0.0001', '0']);
  });

  it('ages: seconds to two minutes, then minutes, then hours', async () => {
    const got = await badge.eval(`local F = require("lib.fmt"); local out = {}; for i = 1, #input do out[i] = F.age(input[i]) end; return out`, [0, 12, 119, 120, 599, 7199, 7200, 90000, -5]);
    assert.deepEqual(got, ['0s', '12s', '119s', '2m', '9m', '119m', '2h', '25h', '0s']);
  });
});

describe('text that fits', () => {
  it('fit() cuts to the width and marks the cut; pick() takes the first candidate that fits', async () => {
    const got = await badge.eval(
      `local F = require("lib.fmt")
       return {
         F.fit("TSLAx", 80), F.fit("Take-Two Interactive Software, Inc.", 112), F.fit("WWWWWWWWWW", 60), F.fit("", 10),
         F.textw(F.fit("Take-Two Interactive Software, Inc.", 112)) <= 112,
         F.pick(63, "$12,345.68", "$12,346", "$12.3k"), F.pick(30, "$12,345.68", "$12,346", "$12.3k"), F.pick(200, "a", "b"),
         F.short("5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w", 6, 6), F.short("short"),
         F.fit("Tick 4 \\226\\128\\162 dynamic fee", 60),
       }`,
    );
    assert.deepEqual(got, ['TSLAx', 'Take-Two Intera..', 'WWWWW..', '', true, '$12,346', '$12.3k', 'a', '5FbXHZ..9Muo5w', 'short', 'Tick 4 •..']);
  });

  it('never ends in the middle of a multi-byte character', async () => {
    const got = await badge.eval(`local F = require("lib.fmt"); local out = {}; for px = 20, 90, 5 do out[#out + 1] = F.fit("Bin 20 \\226\\128\\162 0.20% \\226\\128\\162 new", px) end; return out`);
    for (const s of got) assert.doesNotMatch(s, /�/, s);
  });
});
