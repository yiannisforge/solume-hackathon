/**
 * The policy pages: render, say what the implementation does, name the operator placeholders (to be replaced before
 * launch), and are reachable from the About and Support pages. robots.txt keeps crawlers out of the API.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { LegalPage } from '../src/frontend/pages/LegalPage';
import { PrivacyPage } from '../src/frontend/pages/PrivacyPage';
import { SupportPage } from '../src/frontend/pages/SupportPage';
import { OPERATOR, PLACEHOLDERS } from '../src/frontend/lib/operator';

const privacy = renderToStaticMarkup(createElement(PrivacyPage));
const legal = renderToStaticMarkup(createElement(LegalPage));

describe('policy pages', () => {
  it('privacy describes the implementation: no cookies or storage, server logs, cookie-less analytics, logo hosts, Stripe, rights', () => {
    for (const s of ['sets no cookies and\n          stores nothing in your browser', 'Server logs', 'Visitor analytics', 'Cloudflare Web Analytics', 'Token logos', 'Tips', 'Your rights', 'ico.org.uk']) {
      expect(privacy.replace(/\s+/g, ' ')).toContain(s.replace(/\s+/g, ' '));
    }
    expect(privacy).not.toMatch(/Google Analytics|gtag|fingerprint(?!ing, and does not)/);
  });

  it('legal states what Solume is not, the risks, the UK availability note, the tips terms and the governing law', () => {
    const text = legal.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const s of ['does not execute trades, connect to wallets, hold or transfer anyone’s funds, open accounts, or give personalised financial advice', 'not authorised or regulated by the Financial Conduct Authority', 'Tokenised stocks are not the shares they track', 'not offered to retail investors in the United Kingdom', 'Financial Services Compensation Scheme', 'impermanent loss', 'Data can be delayed, incomplete or wrong', 'Tips are voluntary gifts', 'not refundable', 'law of England and Wales', 'a high score or ratio is no guide to future results']) {
      expect(text).toContain(s);
    }
  });

  it('operator details are placeholders until confirmed (bundle-check --strict refuses a build that still has them)', () => {
    for (const p of PLACEHOLDERS) expect(Object.values(OPERATOR)).toContain(p);
    expect(privacy).toContain('OPERATOR_NAME');
    expect(legal).toContain('CONTACT_EMAIL');
  });

  it('About and Support link to both pages; robots.txt disallows the API', () => {
    for (const html of [renderToStaticMarkup(createElement(AboutPage)), renderToStaticMarkup(createElement(SupportPage))]) {
      expect(html).toContain('href="/legal"');
      expect(html).toContain('href="/privacy"');
    }
    const robots = (env as unknown as { TEST_ROBOTS: string }).TEST_ROBOTS;
    expect(robots).toMatch(/User-agent: \*/);
    expect(robots).toMatch(/Disallow: \/api\//);
  });
});
