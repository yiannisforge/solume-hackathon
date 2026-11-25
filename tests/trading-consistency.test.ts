/**
 * Trading consistency in the LP Score tooltip: how many of the period's 5-minute intervals had trades, from the same
 * Meteora history (no extra request) and the same published snapshot as the score; never a scoring input; missing
 * history is unknown, never "no trading"; the period is named (5M = last hour as context, 24H = last 6 hours).
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { activityText, lpTitle } from '../src/frontend/components/LpScore';
import { scoreUniverse, type LpInput, type LpScore } from '../src/shared/lp-score';
import { windowsFromHistory } from '../src/worker/providers/pools/meteora-pools';
import { ingestPools } from '../src/worker/services/pool-ingest';
import { syncRwaSources } from '../src/worker/services/source-sync';
import { recomputeSummaries } from '../src/worker/services/summaries';
import { USDC, addr, dexApis, liveCore, market, meteoraPoolJson, pool, resetDb, rwaAsset, staticSource, testContext } from './helpers';

beforeEach(resetDb);

const B = 300;

describe('counting traded intervals from the history buckets', () => {
  it('known = intervals with history (Meteora serves explicit zeros); a missing interval is unknown, never idle', () => {
    const now = Date.UTC(2026, 10, 25, 12, 2) ;
    const E = Math.floor(now / 1000 / B) * B;
    // The last 12 complete buckets: traded in 1, 2, 4, 7; zero in the others; bucket 10 missing from the answer.
    const buckets = Array.from({ length: 73 }, (_, i) => E - (72 - i) * B)
      .filter((ts) => ts !== E - 10 * B)
      .map((ts) => ({ timestamp: ts, volume: [1, 2, 4, 7].includes((E - ts) / B) ? 500 : 0, fees: 0.5 }));
    const w = windowsFromHistory(buckets, now);
    expect(w.activity!.end).toBe(E);
    expect(w.activity!.counts[3]).toEqual({ known: 3, active: 2 });
    expect(w.activity!.counts[12]).toEqual({ known: 11, active: 4 }); // bucket 10: unknown, not counted as idle
    expect(w.activity!.counts[72]).toEqual({ known: 71, active: 4 });
  });

  it('the tooltip names the period: 5M = the last hour as context, 24H = the last 6 hours; unknown intervals are said', () => {
    const end = Date.UTC(2026, 10, 25, 14, 0) / 1000;
    const a = (intervals: number, known: number, active: number) => ({ activity: { intervals, known, active, start: end - intervals * B, end } });
    expect(activityText(a(12, 12, 9), '5m')).toBe('Trading consistency (not part of the score): traded in 9 of the 12 five-minute intervals in the last hour (13:00–14:00 UTC), as context for the 5M score.');
    expect(activityText(a(72, 72, 61), '24h')).toBe("Trading consistency (not part of the score): traded in 61 of the 72 five-minute intervals in the last 6 hours (08:00–14:00 UTC) — Meteora's history covers 6 hours, not the whole 24H window.");
    expect(activityText(a(6, 5, 4), '30m')).toBe('Trading consistency (not part of the score): traded in 4 of 5 known of 6 five-minute intervals in 13:30–14:00 UTC. 1 interval has no history and is not counted.');
    expect(activityText({ activity: null }, '1h')).toBeNull(); // other DEXes, restored rankings: no line
  });

  it('never a scoring input: the same pools with and without the line score identically', () => {
    const mk = (i: number, activity: LpInput['activity']): LpInput => ({ address: `p${i}`, assetMint: `m${i}`, dexId: 'meteora', volumeUsd: 1_000 * (i + 1), lpFees: { usd: i + 1, source: 'native', estimated: false }, liquidityUsd: 10_000 + i * 777, quote: 'USDC', activity });
    const plain = scoreUniverse(Array.from({ length: 25 }, (_, i) => mk(i, null)), 'meteora', 20);
    const withLine = scoreUniverse(Array.from({ length: 25 }, (_, i) => mk(i, { intervals: 12, known: 12, active: i % 12, start: 0, end: 3_600 })), 'meteora', 20);
    for (let i = 0; i < 25; i++) expect(withLine.get(`p${i}`)!.score).toBe(plain.get(`p${i}`)!.score);
  });
});

describe('published with the score, from the same snapshot', () => {
  it('each timeframe’s score carries the line for its own period, ending at the bucket its row shows', async () => {
    const NV = addr('tc-nv');
    const P = addr('tc-p');
    const ctx = testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(NV, 'NVx')])] });
    await syncRwaSources(ctx);
    await ingestPools(ctx, [pool(P, { mint: NV, symbol: 'NVx' }, { mint: USDC, symbol: 'USDC' }, 'meteora', market({ '24h': 50_000 }, { liquidityUsd: 50_000 }))], { via: 'reconciliation', backfill: () => true });
    await recomputeSummaries(ctx, [NV]);
    const t = Math.floor(Date.now() / (B * 1000)) * B * 1000 + 120_000;
    const E = Math.floor(t / 1000 / B) * B;
    // Every other bucket traded over the last 6 hours.
    const history = Array.from({ length: 73 }, (_, i) => E - (72 - i) * B).map((ts) => ({ timestamp: ts, volume: ((E - ts) / B) % 2 === 1 ? 400 : 0, fees: 0.4, protocol_fees: 0.04 }));
    const fetchFn = dexApis({ dlmm: { [NV]: [meteoraPoolJson({ address: P, x: NV, xSymbol: 'NVx', y: USDC, ySymbol: 'USDC', volume: { '1h': 2_400, '24h': 50_000 }, tvl: 50_000 })] }, history: { [P]: history } });
    const core = liveCore({ fetchFn, now: () => t });
    await core.runCentralJobs(['meteora']);
    const row = core.snapshot({ tf: '5m', tokens: [], assets: [{ mint: NV, pools: [{ address: P, dexId: 'meteora', baseMint: NV, quoteMint: USDC, poolCreatedAt: null }] }], mode: 'visible' }).pools[P]!;
    const scoreOf = (tf: '5m' | '15m' | '1h' | '6h' | '24h'): LpScore => core.lpUniverse(tf, t).scores.get(P)!;
    expect(scoreOf('5m').activity).toEqual({ intervals: 12, known: 12, active: 6, start: E - 12 * B, end: E });
    expect(scoreOf('15m').activity).toMatchObject({ intervals: 3, active: 2 });
    expect(scoreOf('1h').activity).toMatchObject({ intervals: 12, active: 6 });
    expect(scoreOf('6h').activity).toMatchObject({ intervals: 72, active: 36 });
    expect(scoreOf('24h').activity).toMatchObject({ intervals: 72, active: 36, start: E - 72 * B });
    // The same bucket the row's 5M figure measures.
    expect(scoreOf('5m').activity!.end).toBe(row.windows!['5m']!.end);
    expect(lpTitle(scoreOf('24h'), '24h')).toContain('last 6 hours');
  });
});
