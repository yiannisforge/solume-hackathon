import { describe, expect, it } from 'vitest';
import { classifyAssetType, isQuoteOrStable, isStablecoin, looksLikeProtocolToken, normalizeIssuer } from '../src/worker/services/classify';
import { isAdmissible } from '../src/worker/services/source-sync';
import { addr } from './helpers';

describe('stablecoins & quote assets (req 9)', () => {
  it('recognises stablecoins by exact mint and symbol', () => {
    expect(isStablecoin({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' })).toBe(true); // USDC
    expect(isStablecoin({ mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' })).toBe(true); // USDT
    expect(isStablecoin({ mint: addr('x'), symbol: 'PYUSD' })).toBe(true);
    expect(isQuoteOrStable({ mint: 'So11111111111111111111111111111111111111112' })).toBe(true); // wSOL
  });

  it('does not treat treasury notes or stablecoin-yield funds as stablecoins', () => {
    expect(isStablecoin({ mint: 'A1KLoBrKBde8Ty9qtNQUtq3C2ortoC3u7twggz7sEto6', symbol: 'USDY' })).toBe(false);
    expect(isStablecoin({ mint: addr('cushy'), symbol: 'CUSHY' })).toBe(false);
  });

  it('a source listing a stablecoin does not admit it into the universe', () => {
    expect(isAdmissible({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', name: 'USD Coin' })).toBe(false);
    expect(isAdmissible({ mint: addr('usdg'), symbol: 'USDG', name: 'Global Dollar' })).toBe(false);
    expect(isAdmissible({ mint: addr('tsla'), symbol: 'TSLAx', name: 'Tesla xStock' })).toBe(true);
  });
});

describe('protocol governance tokens (req 10)', () => {
  it('governance / utility tokens are not tokenized assets even if metadata says RWA', () => {
    expect(looksLikeProtocolToken({ mint: addr('g'), name: 'RWA Protocol Governance Token' })).toBe(true);
    expect(isAdmissible({ mint: addr('g'), symbol: 'RWAG', name: 'Real World Asset DAO governance token' })).toBe(false);
    expect(looksLikeProtocolToken({ mint: 'GfR3nvMdrhHLkxPNb8FBaRAYQSWyUATArifXZsPSxwBy', name: 'Ondo' })).toBe(true);
  });
});

describe('asset type classification', () => {
  it.each([
    ['Take-Two Interactive Software', 'TTWO', null, 'stock'],
    ['SPDR S&P Oil & Gas Exploration & Production ETF', 'XOP', null, 'etf'],
    ['iShares 0-3 Month Treasury Bond ETF', 'SGOV', null, 'treasury'],
    ['Gold', 'GLD', null, 'commodity'],
    ['iShares Silver Trust', 'SLV', null, 'commodity'],
    ['Medical Properties Trust', 'MPT', null, 'stock'],
    ['Royal Gold', 'RGLD', null, 'stock'],
    ['Fundrise Innovation Fund, LLC', 'VCX', null, 'fund'],
    ['OpenAI PreStocks', null, null, 'private_equity'],
    ['Invesco Short Duration US Government Securities Fund', null, 'fund', 'treasury'],
    ['Tesla', 'TSLA', 'Stock', 'stock'],
    ['iShares Core S&P 500 ETF', 'IVV', 'ETF', 'etf'],
  ] as const)('%s -> %s', (name, underlying, hint, expected) => {
    expect(classifyAssetType({ name, underlyingSymbol: underlying, typeHint: hint })).toBe(expected);
  });
});

describe('issuer normalisation', () => {
  it('maps aliases to one issuer id', () => {
    expect(normalizeIssuer('xstocks-backed')?.id).toBe('xstocks');
    expect(normalizeIssuer('Kraken xStocks')?.id).toBe('xstocks');
    expect(normalizeIssuer('Backpack Securities')?.id).toBe('backpack');
    expect(normalizeIssuer('Some New Issuer')).toEqual({ id: 'some-new-issuer', name: 'Some New Issuer' });
  });
});
