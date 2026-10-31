/**
 * The Helius key as the keyed endpoint of the on-chain RPC pool: exactly one secret is read (HELIUS_API_KEY_1), it
 * becomes one endpoint named "helius" with one credit budget, and no key material leaves the endpoint URL. No other
 * variable is read, whatever it is called. The values below are test placeholders.
 */
import { describe, expect, it } from 'vitest';
import { HELIUS_DEFAULTS, HELIUS_ENDPOINT, heliusConfig, heliusEndpoints, heliusUsage } from '../src/worker/onchain/helius';

const ENV = { HELIUS_API_KEY_1: 'test-key-alpha-0001', HELIUS_LANE: 'on' };
/** The same environment with similarly named variables set as well: none of them is a secret Solume reads. */
const SIMILAR = { HELIUS_API_KEY: 'test-key-bravo-0002', HELIUS_API_KEY_2: 'test-key-charlie-03', HELIUS_KEY: 'test-key-delta-0004' };
const CROWDED = { ...ENV, ...SIMILAR };

describe('Helius configuration: one key, one endpoint', () => {
  it('HELIUS_API_KEY_1 becomes the endpoint "helius" (HTTP only: the stream stays on its provider)', () => {
    const eps = heliusEndpoints(heliusConfig(ENV));
    expect(eps).toHaveLength(1);
    expect(eps[0]).toMatchObject({ name: 'helius', ws: null, http: `https://mainnet.helius-rpc.com/?api-key=${encodeURIComponent(ENV.HELIUS_API_KEY_1)}` });
    expect(HELIUS_ENDPOINT).toBe('helius');
    // The name never carries key material.
    expect(eps[0]!.name).not.toContain(ENV.HELIUS_API_KEY_1);
  });

  it('single-key restriction: only HELIUS_API_KEY_1 is read, and similarly named variables change nothing', () => {
    const one = heliusEndpoints(heliusConfig(ENV));
    expect(heliusEndpoints(heliusConfig(CROWDED))).toEqual(one);
    expect(heliusEndpoints(heliusConfig(CROWDED))).toHaveLength(1);
    for (const v of Object.values(SIMILAR)) expect(JSON.stringify(heliusConfig(CROWDED))).not.toContain(v);
    // Without HELIUS_API_KEY_1 there is no keyed endpoint at all, whatever else is set.
    expect(heliusConfig({ ...SIMILAR, HELIUS_LANE: 'on' }).key).toBeNull();
    expect(heliusEndpoints(heliusConfig({ ...SIMILAR, HELIUS_LANE: 'on' }))).toEqual([]);
    expect(heliusEndpoints(heliusConfig({ HELIUS_API_KEY_1: '   ', HELIUS_LANE: 'on' }))).toEqual([]);
    expect(heliusConfig({ HELIUS_API_KEY_1: '  padded  ', HELIUS_LANE: 'on' }).key).toBe('padded');
  });

  it('off unless HELIUS_LANE=on: no endpoint, the secret stays unused', () => {
    expect(heliusConfig({}).mode).toBe('off');
    expect(heliusEndpoints(heliusConfig({ ...ENV, HELIUS_LANE: 'off' }))).toEqual([]);
    expect(heliusEndpoints(heliusConfig({ ...ENV, HELIUS_LANE: 'probe' }))).toEqual([]);
  });

  it('the budget: defaults below the Free tier; one value each for the day, the month and the rate', () => {
    const d = heliusEndpoints(heliusConfig(ENV))[0]!;
    expect(d.credits).toEqual({ daily: HELIUS_DEFAULTS.dailyCredits, monthly: HELIUS_DEFAULTS.monthlyCredits });
    expect(HELIUS_DEFAULTS.monthlyCredits).toBeLessThan(1_000_000);
    expect(HELIUS_DEFAULTS.dailyCredits * 31).toBeLessThanOrEqual(HELIUS_DEFAULTS.monthlyCredits);
    // Pace: start at 2/s, never above 5/s (Free allows 10/s).
    expect(d).toMatchObject({ startIntervalMs: 500, minIntervalMs: 200 });
    expect(heliusEndpoints(heliusConfig({ ...ENV, HELIUS_KEY_MONTHLY_CREDITS: '500000', HELIUS_KEY_DAILY_CREDITS: '1000' }))[0]!.credits).toEqual({ daily: 1_000, monthly: 500_000 });
    // Anything that is not one positive number (a comma-separated list included) is the default.
    for (const v of ['1000,2000', 'x', '0', '-5', '']) expect(heliusEndpoints(heliusConfig({ ...ENV, HELIUS_KEY_DAILY_CREDITS: v }))[0]!.credits!.daily).toBe(HELIUS_DEFAULTS.dailyCredits);
    // The rate ceiling is capped below the documented 10/s whatever is configured.
    expect(heliusEndpoints(heliusConfig({ ...ENV, HELIUS_KEY_MAX_RPS: '50' }))[0]!.minIntervalMs).toBe(Math.round(1000 / 9));
  });

  it('stored credit usage carries over from the endpoint’s earlier name, so the rename cannot reset the guard', () => {
    const u = { day: '2026-12-06', dayUsed: 40, month: '2026-12', monthUsed: 900, tokens: 3, at: 1 };
    expect(heliusUsage({ 'helius-1': u })).toEqual({ 'helius-1': u, helius: u });
    // Its own record wins once there is one; a record under any other name is left as it is and never added to it.
    const own = { ...u, monthUsed: 950 };
    expect(heliusUsage({ helius: own, 'helius-1': u })!.helius).toBe(own);
    expect(heliusUsage({ publicnode: u, other: u })).toEqual({ publicnode: u, other: u });
    expect(heliusUsage(undefined)).toBeUndefined();
  });
});
