/**
 * External links built only from validated base58 addresses and fixed URL
 * patterns known to be valid. No link is ever taken from provider data.
 * Pool links (native DEX first) live in shared/pools.ts, used by the browser too.
 */
import type { ExternalLink } from '../../shared/api-types';
import { isSolanaAddress } from '../lib/util';

export function tokenLinks(mint: string): ExternalLink[] {
  if (!isSolanaAddress(mint)) return [];
  return [
    { label: 'Solscan', url: `https://solscan.io/token/${mint}` },
    { label: 'Solana Explorer', url: `https://explorer.solana.com/address/${mint}` },
    { label: 'GMGN', url: `https://gmgn.ai/sol/token/${mint}` },
  ];
}
