/**
 * External links built only from validated base58 addresses and fixed URL
 * patterns known to be valid. No link is ever taken from provider data.
 */
import type { ExternalLink } from '../../shared/api-types';
import { isSolanaAddress } from '../lib/util';

export function tokenLinks(mint: string): ExternalLink[] {
  if (!isSolanaAddress(mint)) return [];
  return [
    { label: 'Solscan', url: `https://solscan.io/token/${mint}` },
    { label: 'Solana Explorer', url: `https://explorer.solana.com/address/${mint}` },
    { label: 'GeckoTerminal', url: `https://www.geckoterminal.com/solana/tokens/${mint}` },
  ];
}

export function poolLinks(address: string, poolType: string | null): ExternalLink[] {
  if (!isSolanaAddress(address)) return [];
  const links: ExternalLink[] = [];
  if (poolType === 'DLMM') links.push({ label: 'Meteora', url: `https://app.meteora.ag/dlmm/${address}` });
  links.push({ label: 'GeckoTerminal', url: `https://www.geckoterminal.com/solana/pools/${address}` });
  links.push({ label: 'DEX Screener', url: `https://dexscreener.com/solana/${address}` });
  links.push({ label: 'Solscan', url: `https://solscan.io/account/${address}` });
  return links;
}
