/**
 * The policy pages: render, say what the implementation does, describe (never name) the operator while the site is
 * private and give the contact channels, and are reachable from the About and Support pages. robots.txt keeps
 * crawlers out of the API.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';
import { AboutPage } from '../src/frontend/pages/AboutPage';
import { LegalPage } from '../src/frontend/pages/LegalPage';
import { PrivacyPage } from '../src/frontend/pages/PrivacyPage';
import { SupportPage } from '../src/frontend/pages/SupportPage';
import { OPERATOR } from '../src/frontend/lib/operator';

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

  it('the operator is described, not named, while private: no placeholder, name, address or e-mail; the contact channels on both pages', () => {
    expect(OPERATOR.identityPublished).toBe(false);
    for (const html of [privacy, legal]) {
      expect(html).not.toMatch(/OPERATOR_|CONTACT_EMAIL|COMPANY_DETAILS|Forge|@[a-z0-9.-]+\.[a-z]{2,}/i);
      expect(html).toContain('independent analytics tool');
      expect(html).toContain('href="https://x.com/yiannisonchain"');
      expect(html).toContain('href="https://t.me/yiannisonchain"');
      expect(html).toContain('aria-label="Copy the Discord username .yiannis"');
    }
    expect(legal.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).toContain('contact the operator on');
    expect(privacy.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ')).toContain('Controller: the operator of Solume');
  });

  it('the About page carries the disclaimer verbatim, after the risk note', () => {
    const about = renderToStaticMarkup(createElement(AboutPage));
    const text = about.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    for (const s of [
      'Solume is an independent analytics tool providing market data and liquidity pool information for informational and educational purposes only.',
      'Nothing displayed on Solume constitutes financial or investment advice, a recommendation to trade, or a guarantee of returns. Cryptocurrency and liquidity provision involve significant risks, including potential loss of capital.',
      'Always conduct your own research. You are solely responsible for your investment decisions.',
    ]) {
      expect(text).toContain(s);
    }
    expect(about).toContain('<div class="about-note about-note-warn about-disclaimer" role="note" aria-label="Disclaimer">');
    expect(about.indexOf('about-disclaimer')).toBeGreaterThan(about.indexOf('Solume is an information service'));
    expect(about.indexOf('about-disclaimer')).toBeLessThan(about.indexOf('about-support'));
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
