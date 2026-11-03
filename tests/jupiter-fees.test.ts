import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { RateLimitedError } from '../src/worker/lib/http';
import { normalizeJupiterStats } from '../src/worker/providers/market/jupiter-tokens';
import { parseMintAccount, parseRpcText } from '../src/worker/providers/chain/token-fees';
import { inspectTransferFees } from '../src/worker/services/transfer-fees';
import { refreshTokenMarkets, tokenTier } from '../src/worker/services/token-markets';
import { syncRwaSources } from '../src/worker/services/source-sync';
import jupiterSearch from './fixtures/jupiter-search.json';
import rpcAccountsText from './fixtures/rpc-mint-accounts.json?raw';
import rpcEpochText from './fixtures/rpc-epoch-info.json?raw';
import { FakeTokenProvider, addr, count, resetDb, rwaAsset, staticSource, testContext } from './helpers';

const OPENAI = 'PreweJYECqtQwBtpxHL171nL2K6umo692gTm7Q3rpgF';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const TTWO = 'TTWofwAge91oFhZs7kpQdyrVRkmevgM88xijGvQFbKo';

type Accounts = { result: { value: unknown[] } };
const accounts = parseRpcText(rpcAccountsText) as Accounts;
const epoch = (JSON.parse(rpcEpochText) as { result: { epoch: number } }).result.epoch;
const openaiAccount = accounts.result.value[0] as never;

beforeEach(resetDb);

describe('13. Jupiter token mapping and batching', () => {
  it('maps a real Jupiter Tokens v2 response: price, change and buy+sell volume per window', () => {
    const raw = (jupiterSearch as Record<string, unknown>[]).find((t) => t['id'] === TTWO)!;
    const s = normalizeJupiterStats(raw, 1)!;
    const w = raw['stats1h'] as { buyVolume: number; sellVolume: number; priceChange: number };
    expect(s.mint).toBe(TTWO);
    expect(s.priceUsd).toBe(raw['usdPrice']);
    expect(s.volume['1h']).toBeCloseTo(w.buyVolume + w.sellVolume, 6);
    expect(s.priceChange['1h']).toBe(w.priceChange);
    for (const tf of ['5m', '6h', '24h'] as const) expect(s.volume[tf]).toBeGreaterThanOrEqual(0);
    // Token with sparse stats (no trades in a window) maps to 0 volume, not undefined.
    const quiet = (jupiterSearch as Record<string, unknown>[]).find((t) => t['symbol'] === 'TSLAon')!;
    expect(normalizeJupiterStats(quiet, 1)!.volume['5m']).toBe(0);
  });

  it('refreshes 250 assets in batches of at most 100 mints and schedules by activity', async () => {
    const mints = Array.from({ length: 250 }, (_, i) => addr(`asset-${i}`));
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', mints.map((m, i) => rwaAsset(m, `A${i}`)))] }));
    const tokens = new FakeTokenProvider();
    mints.forEach((m, i) => tokens.set(m, i % 2 === 0 ? { '1h': 10, '24h': 100 } : { '24h': 5 }));
    const stats = await refreshTokenMarkets(testContext({ tokens }), tokens, 10);
    expect(tokens.batches).toEqual([100, 100, 50]);
    expect(stats).toMatchObject({ calls: 3, updated: 250 });
    expect(await count('token_market_state')).toBe(250);
    expect(tokenTier({ volume: { '5m': 0, '15m': null, '30m': null, '1h': 10, '6h': 10, '24h': 10 } })).toBe('active');
    expect(tokenTier({ volume: { '5m': 0, '15m': null, '30m': null, '1h': 0, '6h': 0, '24h': 10 } })).toBe('quiet');
    // A second run right away refreshes nothing: everything is scheduled into the future.
    tokens.batches = [];
    await refreshTokenMarkets(testContext({ tokens }), tokens, 10);
    expect(tokens.batches).toEqual([]);
  });

  it('a shared-IP 429 after a refreshed batch keeps the source healthy; the rest stays due', async () => {
    const mints = Array.from({ length: 150 }, (_, i) => addr(`rl-${i}`));
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', mints.map((m, i) => rwaAsset(m, `R${i}`)))] }));
    const tokens = new FakeTokenProvider();
    mints.forEach((m) => tokens.set(m, { '1h': 10, '24h': 100 }));
    let call = 0;
    const inner = tokens.getTokenStats.bind(tokens);
    tokens.getTokenStats = async (batch: string[]) => {
      if (call++ === 1) throw new RateLimitedError('market:jupiter', 30_000);
      return inner(batch);
    };
    const stats = await refreshTokenMarkets(testContext({ tokens }), tokens, 10, { retryDelayMs: 0 });
    expect(stats).toMatchObject({ calls: 1, updated: 100, stopped: 'rate_limited' });
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'market:jupiter'`).first()).toMatchObject({ status: 'healthy' });
    const due = await env.DB.prepare(`SELECT COUNT(*) AS n FROM assets a LEFT JOIN token_market_state t ON t.mint = a.mint WHERE t.mint IS NULL`).first<{ n: number }>();
    expect(due!.n).toBe(50);

    // A tick that refreshes nothing because of a 429 is reported as degraded.
    call = 1;
    const second = await refreshTokenMarkets(testContext({ tokens }), tokens, 10, { retryDelayMs: 0 });
    expect(second).toMatchObject({ calls: 0, stopped: 'rate_limited' });
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'market:jupiter'`).first()).toMatchObject({ status: 'degraded' });

    // With the in-tick retry, a 429 on the first call is retried once and succeeds.
    call = 1;
    const third = await refreshTokenMarkets(testContext({ tokens }), tokens, 10, { retryDelayMs: 1 });
    expect(third).toMatchObject({ calls: 1, updated: 50, stopped: null });
    expect(await env.DB.prepare(`SELECT status FROM source_sync_state WHERE source_id = 'market:jupiter'`).first()).toMatchObject({ status: 'healthy' });
  });
});

describe('Token-2022 transfer-fee detection', () => {
  it('15. detects the non-zero fee on the real PreStocks OpenAI mint', () => {
    const f = parseMintAccount(OPENAI, openaiAccount, epoch)!;
    expect(f).toMatchObject({ tokenProgram: 'token-2022', hasTransferFee: true, currentFeeBps: 100, maxFee: 'unlimited', configAuthorityPresent: true, pendingFeeBps: null });
    expect(f.extensions).toContain('transferFeeConfig');
  });

  it('applies the older fee before the newer fee epoch and reports the pending change', () => {
    // On this mint the fee was 500 bps until epoch 1050, then 100 bps.
    const f = parseMintAccount(OPENAI, openaiAccount, 1049)!;
    expect(f).toMatchObject({ currentFeeBps: 500, pendingFeeBps: 100, pendingFeeEpoch: 1050 });
  });

  it('16. a legacy SPL token returns no transfer fee', () => {
    const usdc = parseMintAccount(USDC, accounts.result.value[1] as never, epoch)!;
    expect(usdc).toMatchObject({ tokenProgram: 'spl-token', hasTransferFee: false, currentFeeBps: 0, configAuthorityPresent: false });
    // Token-2022 without a fee extension (Backpack TTWO) also has no fee.
    expect(parseMintAccount(TTWO, accounts.result.value[2] as never, epoch)).toMatchObject({ tokenProgram: 'token-2022', hasTransferFee: false, currentFeeBps: 0 });
  });

  it('17. Token-2022 at 0% with a fee authority is surfaced as mutable', () => {
    const zeroed = structuredClone(openaiAccount) as { data: { parsed: { info: { extensions: { extension: string; state: Record<string, { transferFeeBasisPoints: number }> }[] } } } };
    const cfg = zeroed.data.parsed.info.extensions.find((e) => e.extension === 'transferFeeConfig')!.state;
    cfg['newerTransferFee']!.transferFeeBasisPoints = 0;
    cfg['olderTransferFee']!.transferFeeBasisPoints = 0;
    expect(parseMintAccount(OPENAI, zeroed as never, epoch)).toMatchObject({ hasTransferFee: true, currentFeeBps: 0, configAuthorityPresent: true });
  });

  it('keeps u64 fee amounts exact when parsing RPC JSON', () => {
    expect(rpcAccountsText).toContain('18446744073709551615');
    const f = parseMintAccount(OPENAI, openaiAccount, epoch)!;
    expect(f.maxFee).toBe('unlimited');
  });

  it('inspection writes fee fields for admitted assets through the RPC client', async () => {
    await syncRwaSources(testContext({ sources: [staticSource('rwa:issuer', 'first_party', [rwaAsset(OPENAI, 'OPENAI'), rwaAsset(TTWO, 'TTWO')])] }));
    const byMint = new Map([
      [OPENAI, accounts.result.value[0]],
      [TTWO, accounts.result.value[2]],
    ]);
    const ctx = testContext({
      fetchFn: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { method: string; params: [string[]] };
        if (body.method === 'getEpochInfo') return new Response(rpcEpochText);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { value: body.params[0].map((m) => byMint.get(m) ?? null) } }));
      },
    });
    const stats = await inspectTransferFees(ctx, { maxMints: 10 });
    expect(stats).toMatchObject({ checked: 2, feeBearing: 1 });
    const row = await env.DB.prepare(
      `SELECT token_program, has_transfer_fee, current_transfer_fee_bps, transfer_fee_config_authority_present, max_transfer_fee FROM assets WHERE mint = ?1`,
    )
      .bind(OPENAI)
      .first();
    expect(row).toMatchObject({ token_program: 'token-2022', has_transfer_fee: 1, current_transfer_fee_bps: 100, transfer_fee_config_authority_present: 1, max_transfer_fee: 'unlimited' });
    expect(await env.DB.prepare(`SELECT current_transfer_fee_bps FROM assets WHERE mint = ?1`).bind(TTWO).first()).toMatchObject({ current_transfer_fee_bps: 0 });
  });
});

describe('u64 parsing across RPC formatting styles', () => {
  it('quotes large integers whether or not the RPC puts spaces after colons', () => {
    const spaced = '{"result":{"value":[{"maximumFee": 18446744073709551615}]}}';
    expect(JSON.stringify(parseRpcText(spaced))).toContain('"18446744073709551615"');
  });
});
