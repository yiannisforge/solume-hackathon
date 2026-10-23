/**
 * Support ("buy me a coffee") helpers shared by the Worker and the browser.
 * Everything here handles PUBLIC values only: a receiving wallet address, the
 * canonical USDC mint and a Stripe hosted Payment Link. No key, no signing.
 *
 * Solana Pay transfer request (https://docs.solanapay.com/spec#specification-transfer-request):
 *   solana:<recipient>?amount=<decimal>&spl-token=<mint>&label=<text>&message=<text>
 * `amount` is optional: without it the wallet asks the supporter for one.
 */
import { USDC_MINT } from './eligibility';

/** Public metadata a wallet may show for the transfer request (no memo: it would cost wallet compatibility). */
export const SUPPORT_LABEL = 'Solume';
export const SUPPORT_MESSAGE = 'Support Solume';

export type SupportAsset = 'SOL' | 'USDC';

/** Decimals a wallet accepts for the amount of each asset. */
export const SUPPORT_DECIMALS: Record<SupportAsset, number> = { SOL: 9, USDC: 6 };

const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** A positive decimal amount with at most `decimals` fractional digits, normalised ("1.50" → "1.5"); null if not one. */
export function normalizeAmount(input: string, decimals: number): string | null {
  const s = input.trim().replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  if (frac.length > decimals) return null;
  const trimmedFrac = frac.replace(/0+$/, '');
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return null;
  return trimmedFrac ? `${Number(whole)}.${trimmedFrac}` : String(Number(whole));
}

/** The Solana Pay URL for a SOL or USDC transfer to `recipient` (amount optional). Null for an invalid recipient. */
export function solanaPayUrl(recipient: string, asset: SupportAsset, amount: string | null, label = SUPPORT_LABEL, message = SUPPORT_MESSAGE): string | null {
  if (!SOLANA_ADDRESS.test(recipient)) return null;
  const params = new URLSearchParams();
  if (amount) {
    const a = normalizeAmount(amount, SUPPORT_DECIMALS[asset]);
    if (a === null) return null;
    params.set('amount', a);
  }
  if (asset === 'USDC') params.set('spl-token', USDC_MINT);
  params.set('label', label);
  params.set('message', message);
  // Solana Pay expects percent-encoded spaces (%20), not "+".
  return `solana:${recipient}?${params.toString().replace(/\+/g, '%20')}`;
}

/** Only a Stripe hosted Payment Link is ever used as the card option. */
export function isStripePaymentLink(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https:\/\/(buy|donate)\.stripe\.com\/[A-Za-z0-9_-]+$/.test(url);
}
