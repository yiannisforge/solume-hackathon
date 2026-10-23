/** Support ("buy me a coffee"): Solana Pay URLs, amounts, the public config endpoint and the page's states. */
import { env } from 'cloudflare:workers';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { SupportConfigResponse } from '../src/shared/api-types';
import { USDC_MINT } from '../src/shared/eligibility';
import { SUPPORT_LABEL, SUPPORT_MESSAGE, isStripePaymentLink, normalizeAmount, solanaPayUrl } from '../src/shared/support';
import { QrSvg } from '../src/frontend/pages/SupportPage';
import { addr, liveCore, testApp } from './helpers';

const WALLET = addr('support-wallet');

describe('Solana Pay transfer requests', () => {
  it('SOL: solana:<address>?amount=&label=&message=; USDC adds the canonical USDC mint as spl-token', () => {
    const sol = solanaPayUrl(WALLET, 'SOL', '0.05')!;
    expect(sol.startsWith(`solana:${WALLET}?`)).toBe(true);
    const p = new URLSearchParams(sol.slice(sol.indexOf('?') + 1));
    expect(p.get('amount')).toBe('0.05');
    expect(p.get('spl-token')).toBeNull();
    expect(p.get('label')).toBe(SUPPORT_LABEL);
    expect(sol).toContain('label=Solume&message=Support%20Solume'); // public metadata; percent-encoded spaces, never "+"; no memo
    const usdc = solanaPayUrl(WALLET, 'USDC', '5')!;
    expect(new URLSearchParams(usdc.slice(usdc.indexOf('?') + 1)).get('spl-token')).toBe(USDC_MINT);
    expect(USDC_MINT).toBe('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
    // The supporter may leave the amount to the wallet.
    expect(solanaPayUrl(WALLET, 'SOL', null)).not.toContain('amount=');
    // Never a URL for an invalid recipient or amount.
    expect(solanaPayUrl('not-an-address', 'SOL', '1')).toBeNull();
    expect(solanaPayUrl(WALLET, 'SOL', '-1')).toBeNull();
    expect(solanaPayUrl(WALLET, 'USDC', '1.1234567')).toBeNull(); // USDC has 6 decimals
    expect(solanaPayUrl(WALLET, 'SOL', '1.123456789')).toContain('amount=1.123456789');
  });

  it('amounts: positive decimals within the asset’s precision, normalised', () => {
    expect(normalizeAmount('1.50', 9)).toBe('1.5');
    expect(normalizeAmount('0.050', 9)).toBe('0.05');
    expect(normalizeAmount('5', 6)).toBe('5');
    expect(normalizeAmount('5,5', 6)).toBe('5.5');
    expect(normalizeAmount('0', 6)).toBeNull();
    expect(normalizeAmount('abc', 6)).toBeNull();
    expect(normalizeAmount('1e3', 6)).toBeNull();
    expect(normalizeAmount('', 6)).toBeNull();
  });

  it('only a Stripe hosted Payment Link is accepted as the card option', () => {
    expect(isStripePaymentLink('https://buy.stripe.com/test_abc123')).toBe(true);
    expect(isStripePaymentLink('https://donate.stripe.com/abc')).toBe(true);
    expect(isStripePaymentLink('https://buy.stripe.com.evil.example/x')).toBe(false);
    expect(isStripePaymentLink('http://buy.stripe.com/x')).toBe(false);
    expect(isStripePaymentLink(null)).toBe(false);
  });

  it('GET /api/support serves the public configuration, or nulls when it is not configured (graceful state)', async () => {
    const core = liveCore();
    // Production vars now carry the public values, so the unconfigured case is forced explicitly.
    const unset = await testApp(core, { SUPPORT_STRIPE_URL: '', SUPPORT_SOLANA_ADDRESS: '' })<SupportConfigResponse>('/api/support');
    expect(unset).toEqual({ stripeUrl: null, solanaAddress: null, usdcMint: USDC_MINT, label: SUPPORT_LABEL, message: SUPPORT_MESSAGE });
    const set = await testApp(core, { SUPPORT_STRIPE_URL: 'https://buy.stripe.com/abc', SUPPORT_SOLANA_ADDRESS: WALLET })<SupportConfigResponse>('/api/support');
    expect(set).toMatchObject({ stripeUrl: 'https://buy.stripe.com/abc', solanaAddress: WALLET });
    // Anything that is not a Stripe Payment Link or a Solana address is dropped, not served.
    const bad = await testApp(core, { SUPPORT_STRIPE_URL: 'https://example.com/pay', SUPPORT_SOLANA_ADDRESS: 'xyz' })<SupportConfigResponse>('/api/support');
    expect(bad).toMatchObject({ stripeUrl: null, solanaAddress: null });
    expect(env.DB).toBeDefined();
  });

  it('the QR code is inline SVG of the Solana Pay URL (no external image)', () => {
    const svg = renderToStaticMarkup(createElement(QrSvg, { value: solanaPayUrl(WALLET, 'USDC', '5')! }));
    expect(svg).toMatch(/^<svg class="qr"/);
    expect(svg).toContain('aria-label="QR code"');
    expect(svg).toMatch(/<path d="M\d+ \d+h1v1h-1z/);
    expect(svg).not.toMatch(/http|src=/);
  });
});
