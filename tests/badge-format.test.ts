/**
 * The badge app writes figures the way the site does. Its formatter (badge/app/lib/fmt.lua) is tested against
 * tests/fixtures/badge-format-vectors.json (badge/tests/fmt.test.mjs); this test keeps that file true to the site's own
 * formatters, so a change to how solume.fun writes a figure fails here until the vectors — and the badge — follow.
 *
 * Regenerate with `npm run badge:vectors`.
 */
import { describe, expect, it } from 'vitest';
import { formatTurnover } from '../src/frontend/components/LpScore';
import { changeClass, formatPct, formatPrice, formatUsdCompact } from '../src/frontend/lib/format';
import { SOL_SIGN, formatSolCompact, formatSolPrice } from '../src/frontend/lib/money';
import { LIVE_MAX_AGE_MS, POOL_STALE_MAX_MS, TIMEFRAMES, TIMEFRAME_LABEL_SHORT } from '../src/shared/domain';
import { formatFeePct } from '../src/shared/pools';
import vectors from './fixtures/badge-format-vectors.json';

/** The badge's fonts have no SOL sign and no long dash. */
const plain = (s: string) => s.replaceAll(SOL_SIGN, '').replaceAll('—', '--');

describe('badge format vectors', () => {
  const cases: [keyof typeof vectors, (v: number) => string][] = [
    ['usd_compact', formatUsdCompact],
    ['usd_price', formatPrice],
    ['sol_compact', formatSolCompact],
    ['sol_price', formatSolPrice],
    ['turnover', formatTurnover],
    ['fee_pct', formatFeePct],
  ];
  for (const [name, format] of cases) {
    it(`${name}: every vector is what the site writes`, () => {
      const rows = vectors[name] as [number, string][];
      expect(rows.length).toBeGreaterThan(10);
      for (const [input, text] of rows) {
        expect(Math.fround(input), `${name} input ${input} is a 32-bit float`).toBe(input);
        expect(plain(format(input)), `${name}(${input})`).toBe(text);
      }
    });
  }

  it('pct: the text and how it reads (up / down / flat)', () => {
    for (const [input, text, cls] of vectors.pct as [number, string, string][]) {
      expect(plain(formatPct(input)), `pct(${input})`).toBe(text);
      expect(changeClass(input), `class(${input})`).toBe(cls);
    }
  });

  it('the freshness limits and timeframes the app carries are the shared ones', () => {
    // badge/app/lib/api.lua: LIVE_MAX_S = 60, STALE_MAX_S = 900, six timeframes with these labels.
    expect([LIVE_MAX_AGE_MS / 1000, POOL_STALE_MAX_MS / 1000]).toEqual([60, 900]);
    expect(TIMEFRAMES).toEqual(['5m', '15m', '30m', '1h', '6h', '24h']);
    expect(TIMEFRAME_LABEL_SHORT).toEqual({ '5m': '5M', '15m': '15M', '30m': '30M', '1h': '1H', '6h': '6H', '24h': '24H' });
  });
});
