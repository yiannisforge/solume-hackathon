/**
 * lib/api.lua: the API's answers read into named fields (against the fixtures the Worker's tests pin), answers that
 * are not what they should be, the freshness rules, and the links behind the QR codes.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { REPO_DIR, fixture, launch } from './harness.mjs';

let badge;
before(async () => {
  badge = await launch({ boot: false });
});
after(() => badge.close());

const source = (file) => readFileSync(join(REPO_DIR, file), 'utf8');

describe('reading the API', () => {
  it('a Markets answer: the envelope and every row field', async () => {
    const m = await badge.eval(`return require("lib.api").read_markets(input)`, fixture('badge-markets-v1.json'));
    assert.deepEqual(
      { t: m.t, tf: m.tf, refresh: m.refresh, tv: m.tv, tc: m.tc, sort: m.sort, offset: m.offset, total: m.total, sol: m.sol, lp: m.lp },
      { t: 1796126412, tf: '1h', refresh: 30, tv: true, tc: 1, sort: 'vol', offset: 0, total: 5, sol: { price: 142.30999755859375, age: 12, fresh: 103 }, lp: { ready: true, state: 0, age: 12, universe: 8 } },
    );
    assert.equal(m.rows.length, 5);
    assert.deepEqual(m.rows[0], {
      sym: 'ALPHAx', mint: '5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w', price: Math.fround(421.2), chg: Math.fround(-0.677), vol: 50000, lp_sol: 79, lp_usdc: 41,
      status: 0, age: 12, fresh: 103, pool_age: 12, vol_held: false, chg_held: false, lp_sol_est: false, lp_usdc_est: true,
    });
    // A missing figure is absent (nil), not zero: DELTA has no change and no SOL pool score.
    const delta = m.rows[3];
    assert.equal('chg' in delta, false);
    assert.equal('lp_sol' in delta, false);
    assert.equal(delta.lp_usdc, 0);
  });

  it('an asset answer: the asset, and each pool kind with what applies to it', async () => {
    const a = await badge.eval(`return require("lib.api").read_asset(input)`, fixture('badge-asset-v1.json'));
    assert.deepEqual(a.asset, {
      sym: 'ALPHAx', name: 'Alpha Industries xStock', type: 'Stock', price: Math.fround(421.2), chg: Math.fround(-0.677), vol: 50000, lp_sol: 79, lp_usdc: 41,
      status: 0, age: 12, fresh: 103, vol_held: false, chg_held: false, lp_sol_est: false, lp_usdc_est: true,
    });
    assert.equal(a.total, 5);
    const by = (kind, quote) => a.pools.find((p) => p.kind === kind && p.quote === quote);
    assert.deepEqual(by(0, 0), { address: 'u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33', kind: 0, quote: 0, step: 20, fee: Math.fround(0.2), vol: 5000, fees: 10, tvl: 40000, lp: 79, age: 12,
      fees_est: false, lp_est: false, fee_variable: false, is_new: false, thin: false, no_score: 0 });
    const pro = by(1, 0);
    assert.deepEqual([pro.step, pro.fee, pro.fee_variable, pro.fees], [4, Math.fround(0.04), true, 1.5]);
    const damm = by(2, 1);
    assert.deepEqual(['step' in damm, damm.fees_est, damm.lp_est, damm.lp], [false, true, true, 41]);
    const dust = a.pools.find((p) => p.no_score === 4);
    assert.deepEqual(['lp' in dust, dust.tvl], [false, 50]);
  });

  it('numbers arrive as the badge holds them: 32-bit integers, 32-bit floats, null as nothing', async () => {
    const got = await badge.eval(
      `local d = json.decode(input)
       return { math.type(d[1]), math.type(d[2]), math.type(d[3]), d[3] == 3000000000, d[4] == nil, d[5], d[2] }`,
      '[1796126412, 421.2, 3000000000, null, 5]',
    );
    assert.deepEqual(got, ['integer', 'float', 'float', true, true, 5, Math.fround(421.2)]);
  });

  it('fields of the wrong type are no value, rows that are not rows are dropped: never an error', async () => {
    const got = await badge.eval(
      `local api = require("lib.api")
       local m = api.read_markets(input.markets)
       local a = api.read_asset(input.asset)
       return { rows = #m.rows, first = m.rows[1], tf = m.tf or false, sol = m.sol or false, lp = m.lp, total = m.total, refresh = m.refresh,
                pools = #a.pools, pool = a.pools[1], name = a.asset.name, sym = a.asset.sym, none = api.read_asset({ a = "x" }) == nil }`,
      {
        markets: {
          v: 1, t: 'now', tf: '2h', r: 1, sol: ['x', 1, 1], lp: 'ready', tv: 'yes', tc: {}, s: 'drop table', o: -3.5, total: '9',
          rows: [null, 'row', [], ['NOADDR', 'not-an-address', 1], [42, '5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w', '9', {}, [], 'x', true, null, 'live', -1, 'a', 'b', 'c'], { 1: 'A' }],
        },
        asset: {
          v: 1, a: ['SYMé中', 12], lp: [1, 0, 1, 30],
          pools: [['u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33', 7, 0], ['u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33', 0, 5], ['u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33', 2, 1, 'x', 'y', {}, [], null, '80', 'old', 'flags', 99]],
        },
      },
    );
    assert.equal(got.rows, 1);
    assert.deepEqual(got.first, { sym: '?', mint: '5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w', status: 3, age: -1, vol_held: false, chg_held: false, lp_sol_est: false, lp_usdc_est: false });
    assert.deepEqual([got.tf, got.sol, got.total, got.refresh], [false, false, 0, 10]);
    assert.deepEqual(got.lp, { ready: false, state: 2, universe: 0 });
    assert.equal(got.pools, 1);
    assert.deepEqual(got.pool, { address: 'u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33', kind: 2, quote: 1, fees_est: false, lp_est: false, fee_variable: false, is_new: false, thin: false, no_score: 99 });
    assert.match(got.sym, /^SYM\?+$/);
    assert.equal(got.name, '');
    assert.equal(got.none, true);
  });
});

describe('freshness: the site rules, on the badge clock', () => {
  it('pool values are live to 60 s, stale to 15 minutes, then withdrawn', async () => {
    const got = await badge.eval(
      `local api = require("lib.api")
       local out = {}
       for i = 1, #input do out[i] = api.pool_state(input[i][1], input[i][2]) end
       out[#out + 1] = api.pool_state(nil, 0)
       return out`,
      [[0, 0], [12, 48], [12, 49], [60, 0], [61, 0], [0, 900], [10, 890], [10, 891], [901, 0]],
    );
    assert.deepEqual(got, ['live', 'live', 'stale', 'live', 'stale', 'stale', 'stale', 'gone', 'gone', 'gone']);
    // The same limits as the site (src/shared/domain.ts).
    assert.match(source('src/shared/domain.ts'), /LIVE_MAX_AGE_MS = 60_000;/);
    assert.match(source('src/shared/domain.ts'), /POOL_STALE_MAX_MS = 15 \* 60_000;/);
  });

  it('a token is live until its scheduled refresh is overdue, then stale; refreshing and unknown are their own states', async () => {
    const got = await badge.eval(
      `local api = require("lib.api")
       local out = {}
       for i = 1, #input do out[i] = api.token_state({ status = input[i][1], fresh = input[i][2] }, input[i][3]) end
       out[#out + 1] = api.token_state({ status = 0 }, 500)
       return out`,
      [[0, 103, 0], [0, 103, 103], [0, 103, 104], [0, -5, 0], [1, 50, 0], [2, 0, 0], [3, 0, 0]],
    );
    assert.deepEqual(got, ['live', 'live', 'stale', 'stale', 'stale', 'wait', 'none', 'live']);
  });

  it('the SOL rate converts only while it is current', async () => {
    const got = await badge.eval(
      `local api = require("lib.api")
       local m = { sol = { price = 142.31, age = 12, fresh = 103 } }
       local function r(mm, el) local rate, why = api.sol_rate(mm, el); return { rate or false, why or false } end
       return { r(m, 0), r(m, 103), r(m, 104), r({}, 0) }`,
    );
    assert.deepEqual(got, [[142.31, false], [142.31, false], [false, 'stale'], [false, 'missing']]);
  });

  it('elapsed time counts from the answer, plus the few seconds it was already old (bounded: two clocks)', async () => {
    const b = await launch({ boot: false, unix: 1000 });
    const got = await b.eval(
      `local api = require("lib.api")
       local out = {}
       for i = 1, #input do
         local m = api.read_markets({ v = 1, t = input[i], rows = {} })
         -- stamp() is applied by the request path; here through the same field the screens read
         m.rx = sys.millis()
         local skew = sys.time() - m.t
         if skew < 0 then skew = 0 elseif skew > api.MAX_SKEW_S then skew = api.MAX_SKEW_S end
         m.skew = skew
         out[i] = api.elapsed(m)
       end
       return out`,
      [1000, 996, 900, 1500],
    );
    assert.deepEqual(got, [0, 4, 15, 0]);
    b.close();
  });
});

describe('links for the QR codes', () => {
  it('are the site patterns for the token and for each pool kind, from checked addresses only', async () => {
    const mint = '5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w';
    const got = await badge.eval(
      `local api = require("lib.api")
       return { api.gmgn_url(input), api.pool_url(0, input), api.pool_url(1, input), api.pool_url(2, input),
                api.gmgn_url("javascript:alert(1)") or false, api.pool_url(3, input) or false, api.pool_url(0, input .. "/../x") or false, api.gmgn_url(nil) or false, api.gmgn_url("0OIl") or false }`,
      mint,
    );
    assert.deepEqual(got, [`https://gmgn.ai/sol/token/${mint}`, `https://app.meteora.ag/dlmm/${mint}`, `https://app.meteora.ag/dlmm-pro/${mint}`, `https://app.meteora.ag/dammv2/${mint}`, false, false, false, false, false]);
    // The same patterns as src/shared/pools.ts (nativePoolLink, gmgnTokenLink).
    const pools = source('src/shared/pools.ts');
    for (const pattern of ['https://app.meteora.ag/dlmm/${address}', 'https://app.meteora.ag/dlmm-pro/${address}', 'https://app.meteora.ag/dammv2/${address}', 'https://gmgn.ai/sol/token/${mint}']) assert.ok(pools.includes(pattern), pattern);
    // Every link fits a QR code the badge can draw (256 bytes) with room to spare.
    for (const url of got.slice(0, 4)) assert.ok(url.length <= 84, url);
  });
});

describe('the app and the API agree on the vocabulary', () => {
  it('sort codes, timeframes and pool kinds are the ones in src/shared/badge.ts', async () => {
    const got = await badge.eval(
      `local api = require("lib.api")
       local sorts = {}
       for i = 1, #api.SORTS do sorts[i] = api.SORTS[i].code end
       return { sorts = sorts, tfs = api.TIMEFRAMES, version = api.VERSION, base = api.BASE, kinds = { api.KINDS[0].path, api.KINDS[1].path, api.KINDS[2].path } }`,
    );
    const shared = source('src/shared/badge.ts');
    const codes = [...shared.matchAll(/^ {2}(\w+): '[^']+',$/gm)].map((m) => m[1]);
    assert.deepEqual(got.sorts, codes);
    assert.deepEqual(got.sorts, ['vol', 'lps', 'lpu', 'pvs', 'pvu', 'vts', 'vtu']);
    assert.deepEqual(got.tfs, ['5m', '15m', '30m', '1h', '6h', '24h']);
    assert.match(shared, new RegExp(`BADGE_API_VERSION = ${got.version};`));
    assert.equal(got.base, 'https://solume.fun/api/badge/v1');
    assert.match(shared, /meteora: 0, 'meteora-dlmm-pro': 1, 'meteora-damm-v2': 2/);
    assert.deepEqual(got.kinds, ['dlmm', 'dlmm-pro', 'dammv2']);
  });

  it('what an error means: a status word and a sentence for each way a request can fail', async () => {
    const errs = [
      { kind: 'net', code: 'offline' }, { kind: 'net', code: 'not linked' }, { kind: 'net', code: 'denied' }, { kind: 'net', code: 'host not allowed' }, { kind: 'net', code: 'too fast' },
      { kind: 'net', code: 'timeout' }, { kind: 'net', code: 'unreachable' }, { kind: 'http', status: 429 }, { kind: 'http', status: 503 }, { kind: 'http', status: 404 }, { kind: 'http', status: 403 }, { kind: 'http', status: 500 },
      { kind: 'version' }, { kind: 'bad', code: 'json' },
      // What the firmware itself says (lua_net.c): a 429 from the badge server, an answer it could not read, and a
      // test run from an account without X linked.
      { kind: 'net', code: 'rate limited' }, { kind: 'net', code: 'bad answer from the server' }, { kind: 'net', code: 'Link X at /profile to test http, ws and rpc before publishing' },
    ];
    const got = await badge.eval(
      `local api = require("lib.api")
       local F = require("lib.fmt")
       local out = {}
       for i = 1, #input do
         local word, why = api.explain(input[i])
         out[i] = { word, why, F.textw(word .. " 119s"), F.textw(why), api.retry_after(input[i], 1), api.retry_after(input[i], 9) }
       end
       return out`,
      errs,
    );
    // The stand-in badge is online here, and a badge with Wi-Fi says "offline" when its server does not answer.
    assert.deepEqual(got.map((g) => g[0]), ['NO LINK', 'UNLINKED', 'DENIED', 'DENIED', 'BUSY', 'TIMEOUT', 'NO LINK', 'BUSY', 'PAUSED', 'MISSING', 'BLOCKED', 'ERROR', 'UPDATE', 'ERROR', 'BUSY', 'ERROR', 'LINK X']);
    assert.deepEqual([got[0][1], got[14][4], got[15][1], got[16][1]], ['The badge server did not answer', 60, 'The answer could not be read', 'Link X on your profile to test http']);
    // Without Wi-Fi the same word from the badge means what it says.
    await badge.set('__sim.online = false');
    assert.deepEqual(await badge.eval('return { require("lib.api").explain({ kind = "net", code = "offline" }) }'), ['OFFLINE', 'No Wi-Fi: join a network in Settings']);
    await badge.set('__sim.online = true');
    for (const [word, why, pill, line, first, later] of got) {
      assert.ok(pill <= 96, `${word}: the status pill fits beside a title`);
      assert.ok(line <= 300, `${why}: fits one line`);
      assert.ok(first >= 10 && later >= first && later <= 600, `${word}: retries back off (${first}s, ${later}s)`);
    }
  });
});
