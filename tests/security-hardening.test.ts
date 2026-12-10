/** Rate-limit keys per client network, generic error text on every deployed environment, keys kept out of logs. */
import { describe, expect, it } from 'vitest';
import { clientNetwork } from '../src/worker/lib/client-network';
import { redactText } from '../src/worker/lib/http';
import { createRpcClient } from '../src/worker/onchain/rpc';
import { silentLogger } from '../src/worker/lib/log';

describe('clientNetwork', () => {
  it('counts an IPv6 client by its /64, however the address is written', () => {
    const a = clientNetwork('2001:db8:12:3400:1111:2222:3333:4444');
    expect(a).toBe('2001:db8:12:3400::/64');
    expect(clientNetwork('2001:DB8:12:3400::9')).toBe(a);
    expect(clientNetwork('2001:0db8:0012:3400:ffff:ffff:ffff:ffff')).toBe(a);
    // A prefix with zero groups, compressed: the host part never leaks into the key.
    expect(clientNetwork('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientNetwork('2001:db8::ffff:1:2:3')).toBe('2001:db8:0:0::/64');
    expect(clientNetwork('2001:db8:0:1::5')).toBe('2001:db8:0:1::/64');
  });
  it('keeps an IPv4 address whole, also in IPv6 notation; no address is one shared key', () => {
    expect(clientNetwork('203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork(undefined)).toBe('unknown');
    expect(clientNetwork('  ')).toBe('unknown');
  });
});

describe('keys never reach logs or error text', () => {
  it('strips the query of a URL quoted in an error', () => {
    expect(redactText('fetch failed: https://rpc.example/v1?api-key=SECRET123 refused')).toBe('fetch failed: https://rpc.example/v1?… refused');
  });
  it('an RPC endpoint whose key is in the URL path is named by host only', async () => {
    const url = 'https://rpc.example/v2/SECRETKEYINPATH';
    const rpc = createRpcClient(null, [{ name: 'own', http: url, ws: null }], silentLogger, () => 1_000_000, {
      fetchFn: async () => { throw new Error(`connect ECONNREFUSED ${url}`); },
      sleep: async () => {},
      maxWaitMs: 0,
    });
    await expect(rpc.call!('getSlot', [])).rejects.toThrow();
    const text = JSON.stringify(rpc.stats!());
    expect(text).not.toContain('SECRETKEYINPATH');
    expect(text).toContain('https://rpc.example/…');
  });
});
