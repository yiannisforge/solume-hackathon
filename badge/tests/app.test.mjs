/**
 * The app as a person uses it: what each screen shows for what the API answers, what every key does, when it asks the
 * API for what, and how it behaves when values age or requests fail. Each test starts the app on a stand-in badge
 * (sim/host.lua) against a stand-in API (server.mjs) whose default answers are the Worker's pinned fixtures.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SPLASH_MS, find, has, labels, launch, layoutProblems, screen } from './harness.mjs';
import { address, marketRows, solume } from './server.mjs';

const NAVY = 0x070b1e;
const PURPLE = 0x9945ff;
const GREEN = 0x14f195;
const SELECT = 0x2b1b66;
const TEXT = 0xf4f6ff;
const FAINT = 0x5d6690;
const STALE = 0xc9a545;
const WARN = 0xfbbf24;
const DOWN = 0xfb7185;
const UP = 0x34d399;
const BLUE = 0x9dc9ff;

const ALPHA = '5FbXHZmK3bjfFPFhf7yTbVosVZVDfmqyXXB3Z19Muo5w';
const A_SOL = 'u1juPKVsHF5bj3u5qjoTPXRKuPsPoVVuDTfdFf9dXV33';
const A_PRO = 'DuBKTMdR3fPVj1yKsZ355VuVqFDyDosM3uRy1KKZKq5j';
const A_DAMM = 'qs3PHMRZD9VMKBuByPqw7D33FP9qX73VRFoM9yV3jfwd';

async function open(options = {}, prepare = () => undefined) {
  const server = solume();
  prepare(server);
  const badge = await launch({ serve: server.serve, ...options });
  return { server, badge };
}

/**
 * A test starts where the splash leaves, 1.5 s after launch (the first request went out at launch): `since(t)` is how
 * long to wait from there for the badge's clock to read `t`.
 */
const since = (ms) => ms - SPLASH_MS;
const lines = async (badge) => screen(await badge.state());
const status = async (badge) => labels(await badge.state()).find((l) => l.y === 5 && l.align === 'right');
/** The selected row (1-based) of a table starting at `top`, or null when the selection bar is hidden. */
const selected = (state, top) => {
  const bar = state.objs.find((o) => o.kind === 'rect' && o.color === SELECT);
  return bar && !bar.hidden ? (bar.y - top) / 17 + 1 : null;
};
/** The focused toolbar chip (1-based), or null. */
const chip = (state) => {
  const chips = state.objs.filter((o) => o.kind === 'rect' && o.y === 27).sort((a, b) => a.x - b.x);
  const i = chips.findIndex((c) => c.color === PURPLE);
  return i < 0 ? null : i + 1;
};
const hint = (state) => labels(state).find((l) => l.y === 204)?.text;
const clean = async (badge) => assert.deepEqual(await layoutProblems(badge, await badge.state()), []);
/** From the rows of a list or pool table to its toolbar chip `n`. */
const toChip = async (badge, n, from = 1) => {
  await badge.key('up');
  for (let i = from; i < n; i++) await badge.key('right');
  for (let i = from; i > n; i--) await badge.key('left');
};

describe('Markets', () => {
  it('opens on the list: one request, the assets with price, change, volume and both LP Scores', async () => {
    const { server, badge } = await open();
    assert.deepEqual(server.log.map((r) => r.url), ['https://solume.fun/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8']);
    assert.deepEqual(await lines(badge), [
      'SOLUME | 1-5/5 | LIVE 13s', // 12 s old when it was answered, during the splash
      '1H | VOL | USD | REFRESH',
      'ASSET | PRICE | 1H% | VOL | LP S | LP U',
      'ALPHAx | $421.20 | -0.68% | $50.0k | 79 | ~41',
      'BRAVO | $0.0123 | 0.00% | $40.0k | -- | 71',
      'CHARLIE | $12,345.68 | +2.50% | $30.0k | 99 | --',
      'DELTA | $1.00 | -- | $20.0k | -- | 0',
      'POLYMARKET | $7.50 | 0.00% | $10.0k | -- | 14',
      'SELECT open   < > page   CANCEL exit',
    ]);
    const s = await badge.state();
    assert.equal(s.bg, NAVY);
    assert.equal((await status(badge)).color, GREEN);
    assert.equal(find(s, '-0.68%').color, DOWN);
    assert.equal(find(s, '+2.50%').color, UP);
    assert.equal(find(s, '99').color, GREEN); // LP Score tiers as on the site: 90+ strong
    assert.equal(find(s, 'VOL', ).color, TEXT); // the sort chip
    assert.equal(labels(s).find((l) => l.text === 'VOL' && l.y === 49).color, GREEN); // the sorted column is lit
    assert.equal(selected(s, 64), 1);
    assert.ok(s.objs.some((o) => o.kind === 'gradient'), 'the Solana gradient under the header');
    await clean(badge);
    badge.close();
  });

  it('UP / DOWN move the selection; UP from the first row reaches the toolbar, DOWN returns', async () => {
    const { badge } = await open();
    await badge.keys('down', 'down');
    assert.equal(selected(await badge.state(), 64), 3);
    await badge.keys('down', 'down', 'down', 'down'); // the list has five rows and one page: it stops at the last
    assert.equal(selected(await badge.state(), 64), 5);
    await badge.keys('up', 'up', 'up', 'up');
    assert.equal(selected(await badge.state(), 64), 1);
    await badge.key('up');
    let s = await badge.state();
    assert.deepEqual([selected(s, 64), chip(s), hint(s)], [null, 1, 'SELECT timeframe   DOWN list']);
    await badge.keys('right', 'right', 'right', 'right');
    s = await badge.state();
    assert.deepEqual([chip(s), hint(s)], [4, 'SELECT refresh now   DOWN list']);
    await badge.keys('left', 'left', 'left', 'left', 'left');
    assert.equal(chip(await badge.state()), 1);
    await badge.key('down');
    s = await badge.state();
    assert.deepEqual([selected(s, 64), chip(s)], [1, null]);
    badge.close();
  });

  it('refreshes by itself every 30 seconds, and ages what it shows in between', async () => {
    const { server, badge } = await open();
    await badge.advance(since(10_000));
    assert.equal((await status(badge)).text, 'LIVE 22s');
    await badge.advance(19_000);
    assert.equal(server.count('/markets'), 1);
    await badge.advance(1_000);
    assert.equal(server.count('/markets'), 2);
    assert.equal((await status(badge)).text, 'LIVE 12s');
    await badge.advance(10 * 60_000);
    // 30 s after each request: 2 a minute, never more, never two at once, and without the manual-refresh header.
    assert.equal(server.count('/markets'), 22);
    assert.ok(server.log.every((r) => !('x-solume-refresh' in r.headers)));
    const s = await badge.state();
    assert.ok(s.timers <= 2);
    assert.equal(s.waiting.length, 0);
    badge.close();
  });

  it('REFRESH asks now, with the manual-refresh header, one request at a time', async () => {
    const { server, badge } = await open();
    await toChip(badge, 4);
    server.override = () => undefined; // the answer is on its way
    await badge.key('select');
    assert.equal(server.count('/markets'), 2);
    assert.equal(server.last().headers['x-solume-refresh'], '1');
    let s = await badge.state();
    assert.ok(has(s, 'REFRESHING'));
    assert.equal((await status(badge)).text, 'UPDATING');
    await badge.keys('select', 'select'); // pressed again while it is on its way: nothing more is sent
    assert.equal(server.count('/markets'), 2);
    server.override = null;
    await badge.pump();
    s = await badge.state();
    assert.ok(has(s, 'REFRESH') && !has(s, 'REFRESHING'));
    assert.equal((await status(badge)).text, 'LIVE 12s');
    // The next automatic refresh is 30 s after the manual one (the app looks once a second).
    await badge.advance(29_000);
    assert.equal(server.count('/markets'), 2);
    await badge.advance(1_500);
    assert.equal(server.count('/markets'), 3);
    badge.close();
  });

  it('LEFT / RIGHT page through the list; holding a key asks only for the page it stops on', async () => {
    const { server, badge } = await open({}, (s) => (s.markets.rows = marketRows(20)));
    assert.ok(has(await badge.state(), '1-8/20'));
    await badge.key('right');
    // The page indicator moves at once; the rows on screen are the old page, shown faint, until the answer.
    let s = await badge.state();
    assert.ok(has(s, '9-16/20'));
    assert.equal(find(s, 'A001').color, FAINT);
    assert.equal(selected(s, 64), null);
    assert.equal(server.count('/markets'), 1);
    await badge.advance(250, 50);
    assert.equal(server.last().query.o, '8');
    s = await badge.state();
    assert.equal(find(s, 'A009').color, TEXT);
    assert.equal(selected(s, 64), 1);
    // Held: three repeats inside the pause. The list has 20 rows, so it stops at the third page.
    await badge.key('right', true);
    await badge.key('right', true);
    await badge.key('right', true);
    await badge.advance(300, 50);
    assert.deepEqual(server.log.map((r) => r.query.o), ['0', '8', '16']);
    assert.ok(has(await badge.state(), '17-20/20'));
    await badge.key('right'); // already the last page
    await badge.advance(300, 50);
    assert.equal(server.count('/markets'), 3);
    await badge.key('left');
    await badge.advance(300, 50);
    assert.equal(server.last().query.o, '8');
    // DOWN past the last row is the next page, landing on its first row.
    await badge.keys('down', 'down', 'down', 'down', 'down', 'down', 'down');
    assert.equal(selected(await badge.state(), 64), 8);
    await badge.key('down');
    await badge.advance(300, 50);
    s = await badge.state();
    assert.deepEqual([server.last().query.o, selected(s, 64)], ['16', 1]);
    assert.ok(has(s, 'A017'));
    await clean(badge);
    badge.close();
  });

  it('a page past the end of a list that got shorter goes to its last page', async () => {
    const { server, badge } = await open({}, (s) => (s.markets.rows = marketRows(20)));
    await badge.key('right');
    await badge.advance(300, 50);
    await badge.key('right');
    await badge.advance(300, 50);
    assert.ok(has(await badge.state(), '17-20/20'));
    server.markets.rows = marketRows(10);
    await badge.advance(31_000);
    const s = await badge.state();
    assert.ok(has(s, '9-10/10'), screen(s).join('\n'));
    assert.ok(has(s, 'A009'));
    badge.close();
  });

  it('the sort menu is the badge list: choosing applies it, keeps it, and shows that sort column', async () => {
    const { server, badge } = await open({}, (s) => {
      s.markets.rows = s.markets.rows.map((r, i) => [...r.slice(0, 7), [26605.96, 587.2, null, 0.19, 1234567][i], ...r.slice(8)]);
    });
    await toChip(badge, 2);
    await badge.key('select');
    let s = await badge.state();
    const list = s.objs.find((o) => o.kind === 'list');
    assert.equal(list.items.length, 7);
    assert.deepEqual(list.items.map((i) => i.title), ['Token volume', 'LP Score: SOL pools', 'LP Score: USDC pools', 'Pool volume: SOL pools', 'Pool volume: USDC pools', 'Vol/TVL: SOL pools', 'Vol/TVL: USDC pools']);
    assert.equal(list.selected, 1);
    assert.equal(list.items[0].right, '•');
    assert.equal(server.count('/markets'), 1);
    await badge.keys('down', 'down', 'down', 'select'); // the list takes UP / DOWN / SELECT itself
    await badge.advance(20, 20);
    assert.deepEqual([server.last().query.s, server.last().query.o], ['pvs', '0']);
    s = await badge.state();
    assert.deepEqual(screen(s).slice(1, 5), ['1H | POOL VOL SOL | USD | REFRESH', 'ASSET | PRICE | 1H% | P.VOL | LP S | LP U', 'ALPHAx | $421.20 | -0.68% | $26.6k | 79 | ~41', 'BRAVO | $0.0123 | 0.00% | $587 | -- | 71']);
    assert.ok(has(s, '$1.23m') && screen(s)[5].includes('| -- |'), 'no SOL pool: no figure');
    assert.deepEqual(s.storage.settings, { tf: '1h', sort: 'pvs', cur: 'USD' });
    assert.equal(chip(s), 2); // back where the person was
    await clean(badge);
    // Vol/TVL is a ratio, never converted or prefixed.
    await badge.key('select');
    await badge.keys('down', 'down', 'select');
    await badge.advance(20, 20);
    s = await badge.state();
    assert.equal(server.last().query.s, 'vts');
    assert.ok(screen(s)[2].includes('V/TVL'));
    assert.ok(has(s, '0.19x'));
    await clean(badge);
    badge.close();
  });

  it('all six timeframes: choosing one asks for it, labels the change column and is remembered', async () => {
    const { server, badge } = await open();
    await toChip(badge, 1);
    const seen = [];
    for (let i = 0; i < 6; i++) {
      await badge.key('select');
      const s = await badge.state();
      const list = s.objs.find((o) => o.kind === 'list');
      assert.deepEqual(list.items.map((x) => x.title), ['5 minutes', '15 minutes', '30 minutes', '1 hour', '6 hours', '24 hours']);
      // Move to item i from wherever the current one is.
      for (let n = list.selected; n > i + 1; n--) await badge.key('up');
      for (let n = list.selected; n < i + 1; n++) await badge.key('down');
      await badge.key('select');
      await badge.advance(20, 20);
      seen.push(server.last().query.tf);
      const after = await badge.state();
      assert.ok(has(after, `${seen.at(-1).toUpperCase()}%`));
      assert.equal(after.storage.settings.tf, seen.at(-1));
      await clean(badge);
    }
    assert.deepEqual(seen, ['5m', '15m', '30m', '1h', '6h', '24h']);
    badge.close();
    // The next launch starts where this one ended.
    const again = await open({ storage: { settings: { tf: '6h', sort: 'lpu', cur: 'SOL' } } });
    assert.equal(again.server.log[0].url, 'https://solume.fun/api/badge/v1/markets?tf=6h&s=lpu&o=0&n=8');
    assert.ok(has(await again.badge.state(), 'LP USDC'));
    again.badge.close();
    // Settings that are not settings are ignored.
    const odd = await open({ storage: { settings: { tf: '2h', sort: 42, cur: 'EUR' } } });
    assert.equal(odd.server.log[0].url, 'https://solume.fun/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8');
    odd.badge.close();
  });

  it('a menu fills the room between header and footer (five rows of the badge list) and is legible in both badge themes', async () => {
    // The badge's list writes in the theme's own colours. Dark theme: light text, straight on Solume's navy.
    const dark = await open();
    await toChip(dark.badge, 1);
    await dark.badge.key('select');
    let s = await dark.badge.state();
    let list = s.objs.find((o) => o.kind === 'list');
    assert.deepEqual([list.x, list.y, list.w, list.h, Math.floor(list.h / 36)], [0, 22, 320, 180, 5]);
    assert.equal(s.objs.some((o) => o.kind === 'rect' && o.y === 22 && o.h === 180), false, 'nothing behind the list: the navy shows');
    assert.equal(s.objs.some((o) => o.kind === 'canvas'), false, 'the pixel the theme was read from is gone');
    assert.ok(s.objs.find((o) => o.kind === 'gradient').id > list.id, 'the hairline under the header is drawn over the list');
    dark.badge.close();
    // Light theme: the list's text is black, so the theme's own white is put behind it; Solume's bars stay navy.
    const light = await open({ light: true });
    await toChip(light.badge, 2);
    await light.badge.key('select');
    s = await light.badge.state();
    list = s.objs.find((o) => o.kind === 'list');
    const behind = s.objs.find((o) => o.kind === 'rect' && o.y === 22 && o.h === 180);
    assert.deepEqual([behind.color, behind.x, behind.w], [0xffffff, 0, 320]);
    assert.ok(behind.id < list.id, 'behind the list');
    assert.equal(s.bg, NAVY);
    assert.equal(s.objs.some((o) => o.kind === 'canvas'), false);
    await clean(light.badge);
    // Everything else is Solume's fixed colours in either theme.
    await light.badge.key('back');
    s = await light.badge.state();
    assert.equal(find(s, 'ALPHAx').color, TEXT);
    assert.equal(s.objs.some((o) => o.color === 0xffffff && o.kind === 'rect'), false);
    light.badge.close();
  });

  it('the badge list goes round at its ends on a press, and stops there while a key is held', async () => {
    const { server, badge } = await open();
    await toChip(badge, 1);
    await badge.key('select');
    const at = async () => (await badge.state()).objs.find((o) => o.kind === 'list').selected;
    assert.equal(await at(), 4); // 1 hour, the current one
    await badge.keys('down', 'down');
    assert.equal(await at(), 6);
    await badge.key('down', true);
    assert.equal(await at(), 6);
    await badge.key('down');
    assert.equal(await at(), 1);
    await badge.key('up');
    assert.equal(await at(), 6);
    await badge.key('select');
    await badge.advance(20, 20);
    assert.equal(server.last().query.tf, '24h');
    badge.close();
  });

  it('settings are written when one changes, and not otherwise', async () => {
    const kept = { tf: '6h', sort: 'lps', cur: 'USD' };
    const same = await open({ storage: { settings: kept } });
    await same.badge.key('select');
    await same.badge.keys('back', 'back'); // looked around, changed nothing, left
    let s = await same.badge.state();
    assert.deepEqual([s.exited, s.storage_sets, s.storage.settings], [true, 0, kept]);
    same.badge.close();
    const changed = await open({ storage: { settings: kept } });
    await toChip(changed.badge, 3);
    await changed.badge.key('select'); // SOL
    await changed.badge.keys('down', 'back');
    s = await changed.badge.state();
    assert.deepEqual([s.exited, s.storage_sets, s.storage.settings], [true, 1, { ...kept, cur: 'SOL' }]);
    changed.badge.close();
    // A first launch leaves the defaults on the badge once.
    const first = await open();
    await first.badge.key('back');
    s = await first.badge.state();
    assert.deepEqual([s.storage_sets, s.storage.settings], [1, { tf: '1h', sort: 'vol', cur: 'USD' }]);
    first.badge.close();
  });

  it('CANCEL in a menu changes nothing', async () => {
    const { server, badge } = await open();
    await toChip(badge, 1);
    await badge.key('select');
    await badge.keys('down', 'down');
    assert.equal(await badge.key('back'), true);
    const s = await badge.state();
    assert.equal(server.count('/markets'), 1);
    assert.ok(has(s, '1H%'));
    assert.equal(chip(s), 1);
    badge.close();
  });

  it('USD / SOL: one rate for every figure, no request, percentages untouched; USD again when the rate is no longer current', async () => {
    const { server, badge } = await open();
    await toChip(badge, 3);
    await badge.key('select');
    let s = await badge.state();
    assert.equal(server.count(), 1);
    assert.deepEqual(screen(s).slice(1, 5), ['1H | VOL | SOL | REFRESH', 'ASSET | PRICE | 1H% | VOL | LP S | LP U', 'ALPHAx | 2.9597 | -0.68% | 351 | 79 | ~41', 'BRAVO | 0.0000868 | 0.00% | 281 | -- | 71']);
    assert.equal(find(s, 'SOL').color, 0xffffff); // the focused chip
    assert.deepEqual(s.toasts, ['SOL equivalent at the current SOL price']);
    await badge.key('down');
    assert.equal(find(await badge.state(), 'SOL').color, GREEN);
    assert.equal(s.storage.settings.cur, 'SOL');
    await clean(badge);
    // The reference is current for 103 s after its answer. Requests fail from now on: once it is overdue nothing is converted.
    server.down = 'offline';
    await badge.advance(since(103_000));
    assert.ok(has(await badge.state(), '2.9597'));
    await badge.advance(1_000);
    s = await badge.state();
    assert.ok(has(s, '$421.20') && !has(s, '2.9597'));
    assert.equal(find(s, 'USD!').color, WARN);
    // A fresh answer brings SOL back by itself.
    server.down = null;
    await badge.advance(60_000);
    s = await badge.state();
    assert.ok(has(s, '2.9597') && has(s, 'SOL'));
    // Choosing SOL without a rate says so.
    badge.close();
    const none = await open({}, (sv) => (sv.markets.sol = null));
    await toChip(none.badge, 3);
    await none.badge.key('select');
    s = await none.badge.state();
    assert.deepEqual(s.toasts, ['SOL price not current: showing USD']);
    assert.ok(has(s, 'USD!') && has(s, '$421.20'));
    none.badge.close();
  });

  it('what is not there is said, never drawn as a figure: refreshing, unknown, withheld, no such window, warming up', async () => {
    const { badge } = await open({}, (s) => {
      const [a, b, c, d, e] = s.markets.rows;
      s.markets.tf = '15m';
      s.markets.tv = 0; // the source has no 15M volume window
      s.markets.tc = 2; // the 15M change is computed from Solume's samples
      s.markets.lp = [0, 2, null, 0]; // never ranked yet
      s.markets.rows = [
        [...a.slice(0, 2), null, null, null, null, null, null, 2, null, null, null, 0], // not fetched yet
        [...b.slice(0, 2), null, null, null, null, null, null, 3, null, null, null, 0], // the source does not know it
        [...c.slice(0, 2), 12.5, null, null, null, null, null, 0, 5, 100, 5, 0], // live, change not sampled long enough
        [...d.slice(0, 2), 3.25, null, null, null, null, null, 0, 5, 100, 5, 4], // live, change withheld
        [...e.slice(0, 2), 7.5, 1.5, null, null, null, null, 1, 400, -200, 5, 0], // the last valid snapshot, refresh late
      ];
    });
    const s = await badge.state();
    assert.deepEqual(screen(s).slice(3, 8), [
      'ALPHAx | ... | ... | n/a | ... | ...',
      'BRAVO | -- | -- | n/a | ... | ...',
      'CHARLIE | $12.50 | ... | n/a | ... | ...',
      'DELTA | $3.25 | -- | n/a | ... | ...',
      'POLYMARKET | $7.50 | +1.50% | n/a | ... | ...',
    ]);
    assert.equal(find(s, '$7.50').color, STALE);
    assert.equal(find(s, '+1.50%').color, STALE);
    assert.equal(find(s, 'POLYMARKET').color, STALE);
    assert.equal(find(s, '$12.50').color, TEXT);
    await clean(badge);
    badge.close();
    // An expired ranking is "no score", a warming one "not yet".
    const expired = await open({}, (sv) => (sv.markets.lp = [0, 3, 4000, 0]));
    assert.equal(screen(await expired.badge.state())[3], 'ALPHAx | $421.20 | -0.68% | $50.0k | -- | --');
    expired.badge.close();
  });

  it('when refreshes fail, the last values stay with their age: stale after 60 s, pool figures withdrawn after 15 minutes', async () => {
    const { server, badge } = await open();
    server.down = 'offline'; // the badge has Wi-Fi, and its server does not answer
    await badge.advance(since(48_000));
    let s = await badge.state();
    assert.equal((await status(badge)).text, 'NO LINK 60s');
    assert.equal((await status(badge)).color, DOWN);
    assert.equal(find(s, '79').color, BLUE); // 60 s old: still live
    await badge.advance(1_000);
    s = await badge.state();
    assert.equal(find(s, '79').color, STALE); // the pools behind the scores are 61 s old
    assert.equal(find(s, '$421.20').color, TEXT); // the token is current until its own refresh is overdue (103 s)
    await badge.advance(55_000);
    s = await badge.state();
    assert.equal(find(s, '$421.20').color, STALE);
    assert.equal(find(s, '-0.68%').color, STALE);
    await badge.advance(13 * 60_000);
    assert.equal(screen(await badge.state())[3], 'ALPHAx | $421.20 | -0.68% | $50.0k | 79 | ~41'); // 14 m 56 s: still shown, stale
    await badge.advance(5_000);
    s = await badge.state();
    assert.equal(screen(s)[3], 'ALPHAx | $421.20 | -0.68% | $50.0k | -- | --'); // past 15 minutes: scores withdrawn; the token's last snapshot stays, marked
    assert.match((await status(badge)).text, /^NO LINK$/);
    // It kept trying, with a growing pause (10, 20, 40, then every 60 s): far below the 60 requests a minute a badge may make.
    assert.ok(server.count() > 10 && server.count() < 25, String(server.count()));
    // Back online: the next answer replaces everything.
    server.down = null;
    await badge.advance(60_000);
    s = await badge.state();
    assert.equal((await status(badge)).text.slice(0, 4), 'LIVE');
    assert.equal(find(s, '79').color, BLUE);
    badge.close();
  });

  it('values that arrive old are shown as old', async () => {
    const { badge } = await open({}, (s) => (s.markets.rows = s.markets.rows.map((r) => [...r.slice(0, 11), 200, r[12]])));
    const st = await status(badge);
    assert.deepEqual([st.text, st.color], ['STALE 3m', WARN]);
    assert.equal(find(await badge.state(), '79').color, STALE);
    badge.close();
  });

  it('says why there is nothing to show, and keeps trying', async () => {
    const cases = [
      [(s) => (s.down = 'offline'), 'NO LINK', 'The badge server did not answer', 10],
      [(s) => (s.down = 'rate limited'), 'BUSY', 'Too many requests: slowing down', 60],
      [(s) => (s.down = 'bad answer from the server'), 'ERROR', 'The answer could not be read', 10],
      [(s) => (s.down = 'not linked'), 'UNLINKED', 'Claim this badge to go online', 10],
      [(s) => (s.down = 'denied'), 'DENIED', 'The badge server refused the request', 10],
      [(s) => (s.down = 'too fast'), 'BUSY', 'Too many requests: slowing down', 60],
      [(s) => (s.down = 'unreachable'), 'NO LINK', 'Solume could not be reached', 10],
      [(s) => (s.status = 503), 'PAUSED', 'Solume is temporarily unavailable', 60],
      [(s) => (s.status = 429), 'BUSY', 'Solume is rate limiting: slowing down', 60],
      [(s) => (s.status = 500), 'ERROR', 'Solume answered 500', 10],
      // The API is not deployed, or a firewall in front of it answers the badge server with a challenge page.
      [(s) => (s.status = 404), 'MISSING', 'Solume has no such page (HTTP 404)', 10],
      [(s) => (s.override = () => ({ status: 403, body: '<html>Just a moment...</html>' })), 'BLOCKED', 'Solume refused the badge server (403)', 10],
      [(s) => (s.override = () => ({ body: '<html>challenge</html>' })), 'ERROR', 'Solume sent an answer this app cannot read', 10],
      [(s) => (s.override = () => ({ body: { ...s.markets, v: 2 } })), 'UPDATE', 'Update the Solume app in the App Store', 600],
      [(s) => (s.override = () => ({ body: JSON.stringify(s.markets).slice(0, 300), truncated: true })), 'ERROR', 'Solume sent an answer this app cannot read', 10],
      [(s) => (s.override = () => ({ body: '[1,2,3]' })), 'ERROR', 'Solume sent an answer this app cannot read', 10],
    ];
    for (const [prepare, word, why, retry] of cases) {
      const { server, badge } = await open({}, prepare);
      const s = await badge.state();
      // The request failed at launch, under the splash: a second and a half of the wait is over.
      assert.deepEqual([(await status(badge)).text, screen(s).slice(3, 5)], [word, [why, `Trying again in ${retry - 1}s`]], word);
      assert.equal(chip(s), 1, 'with no rows the focus is on the toolbar');
      await clean(badge);
      await badge.advance(since((retry - 1) * 1000));
      assert.equal(server.count(), 1, `${word}: not before ${retry}s`);
      await badge.advance(1_000);
      assert.equal(server.count(), 2, `${word}: again after ${retry}s`);
      badge.close();
    }
  });

  it('a request nobody answers times out and is tried again; coming back online is noticed at once', async () => {
    const { server, badge } = await open({}, (s) => (s.override = () => undefined));
    assert.equal((await status(badge)).text, 'LOADING');
    assert.equal(screen(await badge.state())[3], 'Loading Solume markets...');
    await badge.advance(6_000);
    assert.equal((await status(badge)).text, 'TIMEOUT');
    server.override = null;
    await badge.advance(10_000);
    assert.equal((await status(badge)).text, 'LIVE 12s');
    assert.equal(selected(await badge.state(), 64), 1, 'the focus returns to the rows when they arrive');
    badge.close();
    // No Wi-Fi at launch; it comes back before the next scheduled attempt.
    const off = await open({ online: false });
    assert.equal((await status(off.badge)).text, 'OFFLINE');
    assert.equal(off.server.count(), 0); // the badge server was never reached
    await off.badge.advance(3_000);
    await off.badge.set('__sim.online = true');
    await off.badge.advance(1_000);
    assert.equal(off.server.count(), 1);
    assert.equal((await status(off.badge)).text, 'LIVE 12s');
    off.badge.close();
  });

  it('an empty list is said to be empty', async () => {
    const { badge } = await open({}, (s) => (s.markets.rows = []));
    const s = await badge.state();
    assert.equal(screen(s)[3], 'No assets with a Meteora pool right now');
    assert.equal((await status(badge)).text, 'LIVE');
    await badge.keys('down', 'select', 'left', 'right'); // nothing to open: no error
    badge.close();
  });
});

describe('Asset', () => {
  it('opens at once with what the list knew, then shows its Meteora pools', async () => {
    const { server, badge } = await open();
    server.override = (url) => (url.includes('/assets/') ? undefined : null);
    await badge.key('select');
    assert.equal(server.last().url, `https://solume.fun/api/badge/v1/assets/${ALPHA}?tf=1h&o=0&n=5`);
    let s = await badge.state();
    assert.deepEqual(screen(s), ['ALPHAx | LOADING', '1H | USD | GMGN QR | REFRESH', '$421.20 | -0.68%  1H', 'VOL | $50.0k | LP SOL | 79 | LP USDC | ~41', 'POOLS | STEP | FEE | VOL | FEES | LP', 'Loading pools...', 'SELECT GMGN chart QR   DOWN pools']);
    assert.equal(find(s, '$421.20').size, 20);
    server.override = null;
    await badge.pump();
    s = await badge.state();
    assert.deepEqual(screen(s), [
      'ALPHAx | Alpha Industrie.. | LIVE 12s',
      '1H | USD | GMGN QR | REFRESH',
      '$421.20 | -0.68%  1H',
      'VOL | $50.0k | LP SOL | 79 | LP USDC | ~41',
      'POOLS 1-5/5 | STEP | FEE | VOL | FEES | LP',
      'DLMM | SOL | 20 | 0.20% | $5,000 | $10 | 79',
      'DLMM | USDC | 10 | 0.10% | $3,000 | $3 | 39',
      'PRO | SOL | 4 | 0.04%+ | $2,000 | $2 | 58',
      'DAMM2 | USDC | 0.25% | $800 | ~$2 | ~41',
      'DLMM | USDC | 200 | 0.80% | $5 | <$1 | --',
      'SELECT pool   < > page   CANCEL back',
    ]);
    assert.equal(selected(s, 108), 1, 'the focus moves to the pools when they arrive');
    await clean(badge);
    // It refreshes itself like the list (30 s after each answer, looked at once a second); the list underneath asks
    // for nothing meanwhile.
    await badge.advance(61_000);
    assert.equal(server.count('/assets/'), 3);
    assert.equal(server.count('/markets'), 1);
    badge.close();
  });

  it('pages through more pools than fit', async () => {
    const { server, badge } = await open({}, (s) => {
      const pool = s.asset.pools[0];
      s.asset.pools = Array.from({ length: 12 }, (_, i) => [address(`pool-${i}`), i % 3, i % 2, i % 3 === 2 ? null : 10 + i, 0.1 + i / 100, 9000 - i * 100, 9 - i / 2, 50_000, 90 - i, 5, 0, 0]);
      s.asset.pools[11] = [...pool];
    });
    await badge.key('select');
    assert.equal(screen(await badge.state())[4], 'POOLS 1-5/12 | STEP | FEE | VOL | FEES | LP');
    await badge.key('right');
    await badge.advance(300, 50);
    assert.equal(server.last().query.o, '5');
    assert.ok(has(await badge.state(), '6-10/12'));
    await badge.keys('down', 'down', 'down', 'down', 'down');
    await badge.advance(300, 50);
    const s = await badge.state();
    assert.equal(server.last().query.o, '10');
    assert.ok(has(s, '11-12/12'));
    assert.equal(selected(s, 108), 1);
    await clean(badge);
    badge.close();
  });

  it('GMGN QR: the exact token chart, and back to the asset without asking again', async () => {
    const { server, badge } = await open();
    await badge.key('select');
    await badge.key('up');
    await badge.key('up'); // pools -> toolbar (the GMGN chip is where it lands)
    assert.equal(chip(await badge.state()), 3);
    const before = server.count();
    await badge.key('select');
    let s = await badge.state();
    const qr = s.objs.filter((o) => o.kind === 'qr');
    assert.equal(qr.length, 1);
    assert.deepEqual([qr[0].text, qr[0].w, qr[0].x, qr[0].y], [`https://gmgn.ai/sol/token/${ALPHA}`, 180, 6, 22]);
    assert.deepEqual(screen(s), ['GMGN chart', 'ALPHAx', 'Alpha Industries..', 'Scan with a', 'phone to open', 'gmgn.ai', 'Address', '5FbXHZ..9Muo5w', 'CANCEL back']);
    for (const l of labels(s)) if (l.y < 202 && l.y >= 22) assert.ok(l.x >= 192, `"${l.text}" is beside the code, not on it`);
    await clean(badge);
    assert.equal(await badge.key('back'), true);
    s = await badge.state();
    assert.equal(s.objs.filter((o) => o.kind === 'qr').length, 0);
    assert.ok(has(s, 'POOLS 1-5/5'));
    assert.equal(server.count(), before);
    badge.close();
  });

  it('a timeframe chosen here applies everywhere: this asset now, the list when it shows again', async () => {
    const { server, badge } = await open();
    await badge.key('select');
    await badge.keys('up', 'up', 'left', 'left'); // toolbar, timeframe chip
    assert.equal(chip(await badge.state()), 1);
    await badge.key('select');
    await badge.keys('down', 'down', 'select'); // 1H -> 24H
    await badge.advance(20, 20);
    assert.deepEqual([server.last().path, server.last().query.tf], [`/api/badge/v1/assets/${ALPHA}`, '24h']);
    assert.ok(has(await badge.state(), '-0.68%  24H'));
    const lists = server.count('/markets');
    await badge.key('back');
    assert.equal(server.count('/markets'), lists + 1);
    assert.equal(server.last().query.tf, '24h');
    assert.ok(has(await badge.state(), '24H%'));
    badge.close();
  });

  it('says so when the asset is gone, has no pool, or cannot be read', async () => {
    const gone = await open();
    gone.server.override = (url) => (url.includes('/assets/') ? { status: 404, body: { error: { code: 'not_found', message: 'Asset not found' } } } : null);
    await gone.badge.key('select');
    let s = await gone.badge.state();
    assert.deepEqual([(await status(gone.badge)).text, screen(s).slice(5, 7)], ['MISSING', ['No longer listed on Solume', 'Trying again in 10s']]);
    await clean(gone.badge);
    gone.badge.close();
    const none = await open({}, (sv) => (sv.asset.pools = []));
    await none.badge.key('select');
    s = await none.badge.state();
    assert.equal(screen(s)[5], "No Meteora pool meets Solume's requirements");
    assert.equal(chip(s), 3);
    await none.badge.keys('down', 'select'); // still usable: the QR chip
    assert.equal((await none.badge.state()).objs.filter((o) => o.kind === 'qr').length, 1);
    none.badge.close();
  });
});

describe('Pool', () => {
  const openPool = async (row, prepare) => {
    const { server, badge } = await open({}, prepare);
    await badge.key('select');
    for (let i = 1; i < row; i++) await badge.key('down');
    await badge.key('select');
    return { server, badge };
  };

  it('a DLMM pool: volume, LP fees, liquidity, LP Score, Vol/TVL, fee rate and bin step', async () => {
    const { server, badge } = await openPool(1);
    assert.equal(server.last().url, `https://solume.fun/api/badge/v1/assets/${ALPHA}?tf=1h&o=0&n=1&pool=${A_SOL}`);
    const s = await badge.state();
    assert.deepEqual(screen(s), [
      'ALPHAx / SOL | LIVE 12s',
      '1H | USD | POOL QR | REFRESH',
      'Meteora DLMM | Bin step 20',
      'VOLUME 1H | LP FEES 1H | LIQUIDITY',
      '$5,000 | $10 | $40.0k',
      'LP SCORE 1H | VOL / TVL | FEE RATE',
      '79 | 0.13x | 0.20%',
      'Updated 12s ago',
      'Ranked among 8 Meteora pools in 1H',
      'Pool u1juPK..9dXV33',
      'SELECT Meteora pool QR   CANCEL back',
    ]);
    assert.equal(find(s, '$5,000').size, 20);
    assert.equal(chip(s), 3);
    await clean(badge);
    badge.close();
  });

  it('a DLMM Pro pool has a tick spacing and a dynamic fee; a DAMM v2 pool no step, and says when fees are estimated', async () => {
    const pro = await openPool(3);
    let s = await pro.badge.state();
    assert.deepEqual(screen(s).slice(0, 3), ['ALPHAx / SOL | LIVE 12s', '1H | USD | POOL QR | REFRESH', 'Meteora DLMM Pro | Tick spacing 4']);
    assert.deepEqual(screen(s).slice(5, 7), ['LP SCORE 1H | VOL / TVL | BASE FEE +DYN', '58 | 0.20x | 0.04%']);
    await clean(pro.badge);
    pro.badge.close();
    const damm = await openPool(4);
    s = await damm.badge.state();
    assert.deepEqual(screen(s).slice(2, 10), [
      'Meteora DAMM v2',
      'VOLUME 1H | LP FEES 1H | LIQUIDITY',
      '$800 | ~$2 | $20.0k',
      'LP SCORE 1H | VOL / TVL | FEE RATE',
      '~41 | 0.040x | 0.25%',
      'Updated 12s ago',
      'Ranked among 8 Meteora pools in 1H',
      'Pool qs3PHM..V3jfwd • ~ estimated fees',
    ]);
    await clean(damm.badge);
    damm.badge.close();
  });

  it('POOL QR is the exact pool on Meteora for each kind', async () => {
    for (const [row, url, kind] of [[1, `https://app.meteora.ag/dlmm/${A_SOL}`, 'Meteora DLMM'], [3, `https://app.meteora.ag/dlmm-pro/${A_PRO}`, 'Meteora DLMM Pro'], [4, `https://app.meteora.ag/dammv2/${A_DAMM}`, 'Meteora DAMM v2']]) {
      const { badge } = await openPool(row);
      await badge.key('select');
      const s = await badge.state();
      assert.deepEqual(s.objs.filter((o) => o.kind === 'qr').map((o) => o.text), [url]);
      assert.deepEqual(screen(s).slice(0, 3), ['Meteora pool', row === 4 ? 'ALPHAx / USDC' : 'ALPHAx / SOL', kind]);
      assert.ok(has(s, 'app.meteora.ag'));
      await clean(badge);
      badge.close();
    }
  });

  it('a pool without a score says why; one under $100 has no Vol/TVL either', async () => {
    const { badge } = await openPool(5);
    const s = await badge.state();
    assert.deepEqual(screen(s).slice(4, 9), ['$5 | <$1 | $50', 'LP SCORE 1H | VOL / TVL | FEE RATE', '-- | -- | 0.80%', 'Updated 12s ago', 'No LP Score: under $100 of liquidity']);
    badge.close();
    const reasons = { 1: 'No LP Score: the pool was not refreshed', 5: 'No LP Score: no 1H volume figure', 6: 'No LP Score: no 1H LP fee figure', 7: 'No LP Score: too few pools traded in 1H', 8: 'No LP Score for this pool right now' };
    for (const [code, text] of Object.entries(reasons)) {
      const p = await openPool(1, (sv) => (sv.asset.pools[0] = [...sv.asset.pools[0].slice(0, 8), null, 12, 0, Number(code)]));
      assert.ok(has(await p.badge.state(), text), text);
      await clean(p.badge);
      p.badge.close();
    }
    const warming = await openPool(1, (sv) => {
      sv.asset.lp = [0, 2, null, 0];
      sv.asset.pools[0] = [...sv.asset.pools[0].slice(0, 8), null, 12, 0, 3];
    });
    const w = await warming.badge.state();
    assert.ok(has(w, 'LP Scores are warming up'));
    assert.equal(screen(w)[6].split(' | ')[0], '...');
    warming.badge.close();
  });

  it('ages like everything else: stale after 60 s, unavailable after 15 minutes, and says when Solume no longer lists it', async () => {
    const { server, badge } = await openPool(1);
    server.down = 'timeout';
    await badge.advance(49_500); // to a whole second of the badge's clock: the screen is redrawn once a second
    let s = await badge.state();
    assert.ok(has(s, 'Stale: last refreshed 61s ago'));
    assert.equal(find(s, '$5,000').color, STALE);
    assert.equal((await status(badge)).text, 'TIMEOUT 61s');
    await badge.advance(14 * 60_000);
    s = await badge.state();
    assert.ok(has(s, 'Unavailable: no refresh in the last 15 minutes'));
    assert.deepEqual(screen(s).slice(4, 7), ['-- | -- | --', 'LP SCORE 1H | VOL / TVL | FEE RATE', '-- | -- | 0.20%']); // structure stays
    assert.ok(has(s, 'Bin step 20'));
    await clean(badge);
    server.down = null;
    server.assets[ALPHA] = { ...server.asset, pools: server.asset.pools.slice(1) }; // the pool left the asset's pools
    await badge.advance(60_000);
    s = await badge.state();
    assert.ok(has(s, 'This pool is not listed on Solume right now'), screen(s).join('\n'));
    await clean(badge);
    badge.close();
  });

  it('SOL display converts the pool figures, not the ratios or the fee rate', async () => {
    const { badge } = await openPool(1);
    await badge.keys('left', 'select');
    const s = await badge.state();
    assert.deepEqual(screen(s).slice(4, 7), ['35.1 | 0.070 | 281', 'LP SCORE 1H | VOL / TVL | FEE RATE', '79 | 0.13x | 0.20%']);
    await clean(badge);
    badge.close();
  });
});

describe('Splash', () => {
  const images = (state) => state.objs.filter((o) => o.kind === 'image').sort((a, b) => a.y - b.y);
  const start = async (options = {}, prepare = () => undefined) => open({ splash: true, ...options }, prepare);

  it('on launch: the Solume symbol with the wordmark under it, centred on the navy, and nothing else', async () => {
    const { badge } = await start();
    const s = await badge.state();
    assert.equal(s.bg, NAVY);
    assert.deepEqual(images(s).map((o) => [o.path, o.x, o.y, o.w, o.h]), [['art/logo.png', 112, 38, 96, 96], ['art/wordmark.png', 96, 150, 129, 30]]);
    assert.equal(s.objs.length, 2, 'the two pictures are all there is: no header, no text, no key hints');
    const [logo, word] = images(s);
    // Centred left to right (the wordmark's odd width leaves one pixel), the pair centred top to bottom.
    assert.equal(logo.x, 320 - logo.x - logo.w);
    assert.ok(Math.abs(word.x - (320 - word.x - word.w)) <= 1);
    assert.equal(logo.y, 218 - (word.y + word.h));
    assert.equal(word.y - (logo.y + logo.h), 16);
    assert.deepEqual(await layoutProblems(badge, s), []);
    badge.close();
  });

  it('the first Markets request goes out at once, under the splash: the one request, not one more', async () => {
    const { server, badge } = await start();
    assert.deepEqual(server.log.map((r) => [r.url, r.at]), [['https://solume.fun/api/badge/v1/markets?tf=1h&s=vol&o=0&n=8', 0]]);
    await badge.advance(SPLASH_MS - 1, 250);
    assert.equal(images(await badge.state()).length, 2, 'still the splash a millisecond before 1.5 s');
    await badge.advance(1, 1);
    const s = await badge.state();
    assert.equal(images(s).length, 0);
    // Markets, already filled from the answer that came during the splash.
    assert.deepEqual(screen(s).slice(0, 4), ['SOLUME | 1-5/5 | LIVE 13s', '1H | VOL | USD | REFRESH', 'ASSET | PRICE | 1H% | VOL | LP S | LP U', 'ALPHAx | $421.20 | -0.68% | $50.0k | 79 | ~41']);
    assert.equal(selected(s, 64), 1);
    assert.equal(server.count(), 1, 'showing the list asks for nothing again');
    // The refresh cycle runs from that first request: the next one 30 s after launch.
    await badge.advance(since(29_000));
    assert.equal(server.count(), 1);
    await badge.advance(1_000);
    assert.deepEqual(server.log.map((r) => r.at), [0, 30_000]);
    assert.ok((await badge.state()).timers <= 2);
    badge.close();
  });

  it('the settings kept on the badge decide that first request', async () => {
    const { server, badge } = await start({ storage: { settings: { tf: '6h', sort: 'lpu', cur: 'SOL' } } });
    assert.deepEqual(server.log.map((r) => r.url), ['https://solume.fun/api/badge/v1/markets?tf=6h&s=lpu&o=0&n=8']);
    await badge.advance(SPLASH_MS);
    assert.equal(screen(await badge.state())[1], '6H | LP USDC | SOL | REFRESH');
    assert.equal(server.count(), 1);
    badge.close();
  });

  it('a slow answer: Markets opens on its own loading state and fills in when the answer comes', async () => {
    const { server, badge } = await start({}, (s) => (s.override = () => undefined));
    await badge.advance(SPLASH_MS);
    let s = await badge.state();
    assert.equal(images(s).length, 0, 'the splash does not wait for the answer');
    assert.equal((await status(badge)).text, 'LOADING');
    assert.equal(screen(s)[3], 'Loading Solume markets...');
    assert.equal(server.count(), 1);
    server.override = null;
    await badge.advance(2_000);
    s = await badge.state();
    assert.equal(screen(s)[3], 'ALPHAx | $421.20 | -0.68% | $50.0k | 79 | ~41');
    assert.equal(server.count(), 1, 'the request made under the splash is the one that is answered');
    badge.close();
  });

  it('a failed request: Markets opens on its own error state and keeps trying', async () => {
    const { server, badge } = await start({}, (s) => (s.down = 'timeout'));
    await badge.advance(SPLASH_MS);
    const s = await badge.state();
    assert.deepEqual([(await status(badge)).text, screen(s).slice(3, 5)], ['TIMEOUT', ['Solume did not answer in time', 'Trying again in 9s']]);
    assert.equal(s.toasts.length, 0);
    server.down = null;
    await badge.advance(since(10_000));
    assert.equal(server.count(), 2);
    assert.equal((await status(badge)).text, 'LIVE 12s');
    badge.close();
    // No Wi-Fi at launch: the same, with the badge's word for it.
    const off = await start({ online: false });
    await off.badge.advance(SPLASH_MS);
    assert.deepEqual([(await status(off.badge)).text, screen(await off.badge.state())[3]], ['OFFLINE', 'No Wi-Fi: join a network in Settings']);
    off.badge.close();
  });

  it('keys do nothing during the splash, and it leaves by itself; CANCEL closes the app as on the first screen', async () => {
    const { server, badge } = await start();
    for (const k of ['up', 'down', 'left', 'right', 'select', 'select']) assert.equal(await badge.key(k), true, k);
    await badge.advance(700, 100);
    let s = await badge.state();
    assert.equal(images(s).length, 2, 'no key ends it early or opens anything under it');
    assert.equal(server.count(), 1);
    await badge.advance(800, 100);
    s = await badge.state();
    assert.deepEqual([images(s).length, selected(s, 64), screen(s)[0]], [0, 1, 'SOLUME | 1-5/5 | LIVE 13s']);
    badge.close();
    const leaving = await start();
    assert.equal(await leaving.badge.key('back'), false);
    assert.equal((await leaving.badge.state()).exited, true);
    leaving.badge.close();
  });

  it('shows once a launch: no screen brings it back, and CANCEL on Markets leaves the app, not to the splash', async () => {
    const { badge } = await start();
    await badge.advance(SPLASH_MS);
    const seen = [];
    const look = async () => seen.push(images(await badge.state()).length);
    await badge.key('select'); // asset
    await look();
    await badge.key('select'); // pool
    await look();
    await badge.key('select'); // QR
    await look();
    await badge.keys('back', 'back', 'back'); // Markets again
    await look();
    await toChip(badge, 1);
    await badge.key('select'); // timeframe menu
    await look();
    await badge.keys('down', 'select'); // 6H: the list is fetched again
    await badge.advance(40_000);
    await look();
    assert.deepEqual(seen, [0, 0, 0, 0, 0, 0]);
    const s = await badge.state();
    assert.ok(has(s, 'SOLUME'));
    assert.ok(s.timers <= 2, 'the splash left no timer behind');
    assert.equal(await badge.key('back'), false);
    assert.equal((await badge.state()).exited, true);
    badge.close();
  });

  it('without pictures (Solana OS before 0.5.9, or one that fails to load) the name alone, and the app starts all the same', async () => {
    for (const breakIt of ['ui.image = nil', 'ui.image = function() error("ui.image: the badge is low on memory") end', 'local real = ui.image; ui.image = function(x, y, path) if path == "art/wordmark.png" then error("ui.image: art/wordmark.png: bad image data") end return real(x, y, path) end']) {
      const server = solume();
      const badge = await launch({ serve: server.serve, boot: false });
      await badge.set(breakIt);
      await badge.boot();
      let s = await badge.state();
      assert.equal(images(s).length, 0, breakIt);
      assert.deepEqual(labels(s).map((l) => [l.text, l.size, l.x, l.w, l.align]), [['SOLUME', 32, 0, 320, 'center']], breakIt);
      assert.equal(s.bg, NAVY);
      assert.deepEqual(await layoutProblems(badge, s), []);
      assert.equal(server.count(), 1);
      await badge.advance(SPLASH_MS);
      s = await badge.state();
      assert.equal(screen(s)[0], 'SOLUME | 1-5/5 | LIVE 13s', breakIt);
      badge.close();
    }
  });

  it('starting costs little: only the splash and the list are loaded, well inside a callback\'s budget', async () => {
    const { badge } = await start();
    let s = await badge.state();
    assert.deepEqual(s.modules, ['lib.api', 'lib.app', 'lib.fmt', 'lib.kit', 'lib.markets', 'lib.splash', 'lib.theme']);
    assert.ok(s.peak <= 20_000, `main.lua ran ${s.peak} instructions`);
    await badge.advance(SPLASH_MS);
    await badge.key('select');
    s = await badge.state();
    assert.deepEqual(s.modules, ['lib.api', 'lib.app', 'lib.asset', 'lib.fmt', 'lib.kit', 'lib.markets', 'lib.splash', 'lib.theme']);
    assert.ok(s.peak <= 60_000, `peak ${s.peak} in ${s.peak_in}`);
    badge.close();
  });
});

describe('The app as a whole', () => {
  it('CANCEL goes back one screen at a time and leaves the app from the list; a held CANCEL does not run through', async () => {
    const { badge } = await open();
    await badge.key('select'); // asset
    await badge.key('select'); // pool
    await badge.key('select'); // QR
    assert.ok(has(await badge.state(), 'Meteora pool'));
    assert.equal(await badge.key('back'), true);
    assert.ok(has(await badge.state(), 'POOL QR'));
    // Held: the first event goes back once, its repeats are swallowed.
    assert.equal(await badge.key('back'), true);
    assert.equal(await badge.key('back', true), true);
    assert.equal(await badge.key('back', true), true);
    assert.ok(has(await badge.state(), 'GMGN QR'));
    assert.equal(await badge.key('back'), true);
    assert.ok(has(await badge.state(), 'SOLUME'));
    assert.equal(await badge.key('back', true), true); // still the held key: not an exit
    assert.equal((await badge.state()).exited, false);
    assert.equal(await badge.key('back'), false); // unhandled on the first screen: the badge closes the app
    const s = await badge.state();
    assert.equal(s.exited, true);
    assert.deepEqual(s.storage.settings, { tf: '1h', sort: 'vol', cur: 'USD' });
    badge.close();
  });

  it('an answer for a screen that was left, or for a page since changed, is dropped', async () => {
    const { server, badge } = await open({}, (s) => (s.markets.rows = marketRows(20)));
    server.override = (url) => (url.includes('/assets/') ? undefined : null);
    await badge.key('select');
    const waiting = (await badge.state()).waiting;
    assert.equal(waiting.length, 1);
    await badge.key('back');
    await badge.respond(waiting[0].id, { body: server.asset }); // arrives after the screen closed
    assert.ok(has(await badge.state(), 'A001'));
    // Page 2 is asked for, then page 3 before page 2 answers: one request at a time, and only page 3 is shown.
    server.override = () => undefined;
    await badge.key('right');
    await badge.advance(300, 50);
    const second = (await badge.state()).waiting;
    assert.equal(second.length, 1);
    await badge.key('right');
    await badge.advance(300, 50);
    assert.deepEqual((await badge.state()).waiting, second, 'page 3 waits for the answer on its way');
    const page = (o) => ({ body: { ...server.markets, o, total: 20, rows: server.markets.rows.slice(o, o + 8) } });
    await badge.respond(second[0].id, page(8));
    let s = await badge.state();
    assert.ok(!has(s, 'A009'), 'the answer for page 2 is not shown as page 3');
    assert.equal(s.waiting.length, 1);
    assert.match(s.waiting[0].url, /o=16/);
    await badge.respond(s.waiting[0].id, page(16));
    s = await badge.state();
    assert.ok(has(s, 'A017') && !has(s, 'A009'));
    badge.close();
  });

  it('stays inside the badge limits: instructions per callback, UI objects, timers, label text', async () => {
    const { badge } = await open({}, (s) => (s.markets.rows = marketRows(8).map((r) => ['POLYMARKET', r[1], 12345.67, -123.4567, 123456700, 100, 100, 1234567, 0, 5, 100, 5, 24])));
    await clean(badge);
    await badge.key('select');
    await badge.key('select');
    await badge.key('select');
    await badge.keys('back', 'left', 'left', 'select');
    await badge.advance(120_000);
    const s = await badge.state();
    // A callback may use 200 000 VM instructions. The stand-in's own UI code counts too, so the real margin is larger.
    assert.ok(s.peak <= 60_000, `peak ${s.peak} in ${s.peak_in}`);
    assert.ok(s.objs.length <= 128);
    assert.ok(s.text_total < 4096);
    assert.ok(s.timers <= 3);
    badge.close();
  });

  it('without ui.qr (Solana OS before 0.5.3) the link is written out instead', async () => {
    const { badge } = await open();
    await badge.set('ui.qr = nil');
    await badge.key('select');
    await badge.keys('up', 'up', 'select');
    const s = await badge.state();
    assert.equal(s.objs.filter((o) => o.kind === 'qr').length, 0);
    assert.ok(has(s, 'The QR code could not be drawn. The link:'));
    assert.equal(labels(s).filter((l) => l.y > 62 && l.y < 200).map((l) => l.text).join(''), `https://gmgn.ai/sol/token/${ALPHA}`);
    await clean(badge);
    badge.close();
  });

  it('whatever is pressed and whatever comes back, it neither stops nor breaks a limit', async () => {
    const keys = ['up', 'down', 'left', 'right', 'select', 'select', 'back', 'down', 'right'];
    for (const seed of [1, 2, 3, 4]) {
      let x = seed * 2654435761;
      const rand = (n) => {
        x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
        return x % n;
      };
      const server = solume();
      server.markets.rows = marketRows(27);
      const garbage = ['', '{', 'null', '[]', '{"v":1}', '{"v":1,"rows":"x","a":[1]}', '{"v":1,"a":{},"pools":[[1,2,3]],"rows":[[],[1],{}]}', '<html>', '{"error":{"code":"x"}}'];
      const mode = { n: 0 };
      const normal = server.serve;
      const serve = (url, headers, at) => {
        const m = mode.n;
        if (m === 1) return { error: ['offline', 'timeout', 'too fast', 'busy', 'denied'][rand(5)] };
        if (m === 2) return { status: [404, 429, 500, 503][rand(4)], body: { error: { code: 'x', message: 'y' } } };
        if (m === 3) return { body: garbage[rand(garbage.length)] };
        if (m === 4) return undefined;
        return normal(url, headers, at);
      };
      let badge = await launch({ serve });
      for (let step = 0; step < 220; step++) {
        if (rand(9) === 0) mode.n = rand(5);
        if (rand(4) === 0) await badge.advance([20, 250, 1000, 6000, 31_000][rand(5)], 1000);
        else await badge.key(keys[rand(keys.length)], rand(6) === 0);
        const s = await badge.state();
        // One request at a time per screen; a screen left with its request unanswered leaves it to time out. The badge
        // allows 16 waiting calls, and refuses the next with "busy".
        assert.ok(s.waiting.length <= 16, `seed ${seed} step ${step}: ${s.waiting.length} requests waiting`);
        assert.ok(s.timers <= 3, `seed ${seed} step ${step}: ${s.timers} timers`);
        if (step % 5 === 0) assert.deepEqual(await layoutProblems(badge, s), [], `seed ${seed} step ${step}\n${screen(s).join('\n')}`);
        if (s.exited) {
          badge.close();
          badge = await launch({ serve });
        }
      }
      // Never more than the 60 requests a minute a badge may make (the stand-in refuses the 61st with "too fast").
      const sent = await badge.sent();
      for (const r of sent) assert.ok(sent.filter((o) => o.at >= r.at && o.at < r.at + 60_000).length <= 30, `seed ${seed}: more than 30 requests in a minute`);
      badge.close();
    }
  });
});
