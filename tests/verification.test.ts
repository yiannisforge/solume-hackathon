import { describe, expect, it } from 'vitest';
import { assessCandidate } from '../src/worker/services/candidates';
import { CORROBORATION_THRESHOLD, resolveVerification, type EvidenceInput } from '../src/worker/services/verification';
import { addr } from './helpers';

const t = Date.now();
const ev = (sourceId: string, strength: EvidenceInput['strength'], evidenceType: string, weight?: number): EvidenceInput => ({
  sourceId,
  strength,
  evidenceType,
  observedAt: t,
  ...(weight !== undefined ? { weight } : {}),
});

describe('verification policy', () => {
  it('exact-mint listing by an issuer source => VERIFIED (req 7)', () => {
    const d = resolveVerification([ev('rwa:xstocks', 'first_party', 'exact_mint_listing')]);
    expect(d.status).toBe('verified');
    expect(d.primary?.sourceId).toBe('rwa:xstocks');
  });

  it('a single weight-1 independent registry is not enough; two are CORROBORATED (req 8)', () => {
    expect(resolveVerification([ev('rwa:rwa-sonar', 'third_party', 'exact_mint_listing', 1)]).status).toBe('candidate');
    const two = resolveVerification([
      ev('rwa:rwa-sonar', 'third_party', 'exact_mint_listing', 1),
      ev('rwa:jupiter-tags', 'third_party', 'exact_mint_listing', 1),
    ]);
    expect(two.status).toBe('corroborated');
    expect(two.thirdPartyWeight).toBe(CORROBORATION_THRESHOLD);
    // One registry curated strongly enough (weight 2) corroborates alone.
    expect(resolveVerification([ev('rwa:tokens-xyz', 'third_party', 'exact_mint_listing', 2)]).status).toBe('corroborated');
  });

  it('the same third-party source counted once, however many rows it produced', () => {
    const d = resolveVerification([
      ev('rwa:rwa-sonar', 'third_party', 'exact_mint_listing', 1),
      { ...ev('rwa:rwa-sonar', 'third_party', 'exact_mint_listing', 1), observedAt: t - 1000 },
    ]);
    expect(d.status).toBe('candidate');
    expect(d.thirdPartyWeight).toBe(1);
  });

  it('heuristic evidence alone can never verify or corroborate (req 15)', () => {
    const many = Array.from({ length: 10 }, (_, i) => ev(`heuristic:${i}`, 'heuristic', 'heuristic_match', 5));
    expect(resolveVerification(many).status).toBe('candidate');
    // Even a heuristic dressed up with a listing type but heuristic strength:
    expect(resolveVerification([ev('heuristic:x', 'heuristic', 'exact_mint_listing', 99)]).status).toBe('candidate');
  });

  it('an override cannot upgrade a mint without recorded evidence', () => {
    expect(resolveVerification([ev('heuristic:x', 'heuristic', 'heuristic_match')], 'verified').status).toBe('candidate');
    expect(resolveVerification([], 'corroborated').status).toBe('none');
    expect(resolveVerification([ev('ops', 'manual', 'manual_verification')]).status).toBe('verified');
  });

  it('manual rejection wins over everything', () => {
    const d = resolveVerification([ev('rwa:xstocks', 'first_party', 'exact_mint_listing'), ev('ops', 'manual', 'manual_rejection')]);
    expect(d.status).toBe('rejected');
    expect(resolveVerification([ev('rwa:xstocks', 'first_party', 'exact_mint_listing')], 'rejected').status).toBe('rejected');
  });
});

describe('candidate heuristics', () => {
  const ctx = { dexId: 'raydium', knownUnderlyings: new Set(['AAPL', 'TTWO', 'TSLA']) };

  it('a fake "AAPL" meme token is not even a candidate (req 6)', () => {
    const a = assessCandidate({ mint: addr('fake-aapl'), symbol: 'AAPL', name: 'Apple' }, { ...ctx, dexId: 'pump-fun' });
    expect(a.isCandidate).toBe(false);
  });

  it('a convincing-looking "AAPL xStock" impersonation becomes at most a CANDIDATE (req 6)', () => {
    const a = assessCandidate({ mint: addr('impersonator'), symbol: 'AAPLx', name: 'Apple xStock' }, ctx);
    expect(a.isCandidate).toBe(true);
    // The assessment produces heuristic evidence only, which the policy never promotes.
    const decision = resolveVerification([{ sourceId: 'heuristic:pool-screen', strength: 'heuristic', evidenceType: 'heuristic_match', observedAt: t }]);
    expect(decision.status).toBe('candidate');
  });

  it('"RWA" industry wording alone scores nothing; governance tokens are excluded (req 10)', () => {
    expect(assessCandidate({ mint: addr('rwa-meme'), symbol: 'RWAX', name: 'RWA Token' }, ctx).score).toBe(0);
    const gov = assessCandidate({ mint: addr('gov'), symbol: 'RWAG', name: 'Tokenized Treasury Protocol Governance Token' }, ctx);
    expect(gov.isCandidate).toBe(false);
    expect(gov.excludedReason).toMatch(/governance/);
  });

  it('stablecoins are never candidates (req 9)', () => {
    expect(assessCandidate({ mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', symbol: 'USDC', name: 'USD Coin' }, ctx).excludedReason).toMatch(/stablecoin/);
    expect(assessCandidate({ mint: addr('new-stable'), symbol: 'ZUSD', name: 'Zeta Stablecoin' }, ctx).isCandidate).toBe(false);
  });

  it('launchpad meme mints are filtered out', () => {
    const a = assessCandidate({ mint: `${addr('meme').slice(0, 40)}pump`, symbol: 'TSLA', name: 'Tesla Inu' }, { ...ctx, dexId: 'pump-fun' });
    expect(a.isCandidate).toBe(false);
    expect(a.score).toBeLessThan(0);
  });
});
