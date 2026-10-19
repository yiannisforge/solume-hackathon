/**
 * Verification policy: turns the evidence recorded for an exact mint into a
 * status. This is the single place where identity decisions are made.
 *
 *   VERIFIED      ≥1 first-party exact-mint listing (issuer API / issuer dataset),
 *                 or an explicit manual verification.
 *   CORROBORATED  no first-party evidence, but independent third-party registries
 *                 list the exact mint with combined weight ≥ CORROBORATION_THRESHOLD.
 *   CANDIDATE     only heuristic evidence or insufficient third-party weight.
 *   REJECTED      manual rejection (or a rejection override).
 *
 * Heuristic evidence is deliberately excluded from every promotion rule:
 * a token's name, symbol or description can never make it VERIFIED or
 * CORROBORATED, however convincing it looks.
 */
import type { VerificationStatus } from '../../shared/domain';

export const CORROBORATION_THRESHOLD = 2;

export type EvidenceStrength = 'first_party' | 'third_party' | 'heuristic' | 'manual';
export type EvidenceKind = 'exact_mint_listing' | 'heuristic_match' | 'manual_verification' | 'manual_rejection';

export interface EvidenceInput {
  sourceId: string;
  strength: EvidenceStrength;
  evidenceType: EvidenceKind | string;
  observedAt: number;
  /** Weight of a third-party source towards corroboration. */
  weight?: number;
}

export interface VerificationDecision {
  status: VerificationStatus | 'none';
  /** Strongest evidence supporting the decision. */
  primary: EvidenceInput | null;
  thirdPartyWeight: number;
  reason: string;
}

export function resolveVerification(
  evidence: readonly EvidenceInput[],
  override: 'verified' | 'corroborated' | 'rejected' | null = null,
): VerificationDecision {
  const rejection = evidence.find((e) => e.evidenceType === 'manual_rejection');
  if (override === 'rejected' || rejection) {
    return { status: 'rejected', primary: rejection ?? null, thirdPartyWeight: 0, reason: 'manually rejected' };
  }

  const manual = evidence.find((e) => e.evidenceType === 'manual_verification' && e.strength === 'manual');
  if (manual) {
    return { status: 'verified', primary: manual, thirdPartyWeight: 0, reason: 'manually verified with recorded evidence' };
  }

  const listings = evidence.filter((e) => e.evidenceType === 'exact_mint_listing');
  const firstParty = listings
    .filter((e) => e.strength === 'first_party')
    .sort((a, b) => b.observedAt - a.observedAt)[0];
  if (firstParty) {
    return { status: 'verified', primary: firstParty, thirdPartyWeight: 0, reason: `exact mint listed by issuer source ${firstParty.sourceId}` };
  }

  // Count each third-party source once, whatever number of rows it produced.
  const weights = new Map<string, number>();
  for (const e of listings) {
    if (e.strength !== 'third_party') continue;
    weights.set(e.sourceId, Math.max(weights.get(e.sourceId) ?? 0, e.weight ?? 1));
  }
  const thirdPartyWeight = [...weights.values()].reduce((s, w) => s + w, 0);
  const strongestThird = listings.filter((e) => e.strength === 'third_party').sort((a, b) => (b.weight ?? 1) - (a.weight ?? 1))[0] ?? null;

  if (thirdPartyWeight >= CORROBORATION_THRESHOLD) {
    // An override can only downgrade (handled above) or confirm, never invent evidence.
    return {
      status: 'corroborated',
      primary: strongestThird,
      thirdPartyWeight,
      reason: `exact mint listed by independent sources: ${[...weights.keys()].join(', ')}`,
    };
  }

  // A 'verified'/'corroborated' override without a manual_verification evidence
  // row is ignored on purpose: status upgrades always require recorded evidence.

  if (thirdPartyWeight > 0) {
    return {
      status: 'candidate',
      primary: strongestThird,
      thirdPartyWeight,
      reason: `independent listing weight ${thirdPartyWeight} below threshold ${CORROBORATION_THRESHOLD}`,
    };
  }

  const heuristic = evidence.filter((e) => e.strength === 'heuristic').sort((a, b) => b.observedAt - a.observedAt)[0];
  if (heuristic) {
    return { status: 'candidate', primary: heuristic, thirdPartyWeight: 0, reason: 'heuristic signals only' };
  }

  return { status: 'none', primary: null, thirdPartyWeight: 0, reason: 'no evidence' };
}
