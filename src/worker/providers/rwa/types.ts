/**
 * Tokenized-asset (RWA) source boundary. Each adapter turns one issuer API,
 * issuer dataset or independent registry into DiscoveredRwaAsset records keyed
 * by exact Solana mint.
 */
import type { AssetType } from '../../../shared/domain';
import type { HttpClient } from '../../lib/http';
import type { Logger } from '../../lib/log';

export type RwaSourceType = 'issuer_api' | 'issuer_dataset' | 'independent_registry';
export type RwaSourceStrength = 'first_party' | 'third_party';

export interface DiscoveredRwaAsset {
  mint: string;
  symbol: string;
  name: string;
  issuerId: string;
  issuerName: string;
  assetType: AssetType;
  underlyingSymbol: string | null;
  underlyingName: string | null;
  isin: string | null;
  logoUrl: string | null;
  /** False when the issuer reports the product as disabled / not transferable. */
  listingActive: boolean;
  /** Optional liquidity/market-cap hint (USD) used only to prioritise discovery. */
  marketHintUsd: number | null;
  /** Where at the source this mint is listed (URL or record id). */
  sourceReference: string;
  metadata: Record<string, unknown>;
}

export interface RwaSourceContext {
  http: HttpClient;
  log: Logger;
}

export interface RwaSourceAdapter {
  readonly id: string;
  readonly label: string;
  readonly sourceType: RwaSourceType;
  readonly strength: RwaSourceStrength;
  /** Contribution of a third-party source towards CORROBORATED (see verification.ts). */
  readonly corroborationWeight: number;
  /** Minimum time between successful syncs. */
  readonly minSyncIntervalMs: number;
  /** Returns a reason string when the adapter cannot run (e.g. missing optional key). */
  disabledReason(): string | null;
  discoverAssets(ctx: RwaSourceContext): Promise<DiscoveredRwaAsset[]>;
  /** Optional on-demand exact-mint lookup for brand-new candidates. */
  lookupMint?(mint: string, ctx: RwaSourceContext): Promise<DiscoveredRwaAsset | null>;
}

export const MINUTE = 60_000;
