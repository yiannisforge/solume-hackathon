import { usePageMeta } from '../hooks/usePageMeta';
import { navigate } from '../hooks/useRouter';
import { SocialLinks } from '../components/SocialLinks';
import { OPERATOR } from '../lib/operator';

/** What Solume processes and why, stated from the implementation: no accounts, no cookies, no client-side storage. */
export function PrivacyPage() {
  usePageMeta('Privacy — Solume', 'What Solume processes when you use it: server logs, cookie-less analytics, third-party logo hosts and the tip options. No accounts, no cookies, no tracking.');
  return (
    <div className="page narrow">
      <article className="prose">
        <div className="page-head">
          <h1>Privacy</h1>
          <p className="muted small">Last updated {OPERATOR.updated}. Controller: the operator of Solume, an independent analytics tool.</p>
        </div>
        <div className="about-social">
          <span className="muted">Data-protection requests and questions: contact the operator on</span>
          <SocialLinks compact />
        </div>

        <h2>What Solume is</h2>
        <p>
          Solume is a free, read-only market-analytics website. It has no accounts, no sign-in, no wallet connection and no forms. Solume itself sets no
          cookies and stores nothing in your browser. Your browser talks only to Solume’s own server for market data; it never calls Jupiter, Meteora,
          Alpaca or a Solana RPC node directly.
        </p>

        <h2>What is processed</h2>
        <ul>
          <li>
            <strong>Server logs.</strong> Solume runs on Cloudflare. Each request to the site or its API is logged by Cloudflare with the usual request
            metadata (IP address, user agent, the address requested, time, response status). Solume’s own application code does not log IP addresses.
            These logs are used to keep the service running, to protect it from abuse (per-address request limits, counted by Cloudflare in
            one-minute windows) and to diagnose faults. They are retained by Cloudflare for its Workers Logs retention period (up to 7 days on
            Solume’s plan) and then deleted. Legal basis: legitimate interests (security and operation of the service).
          </li>
          <li>
            <strong>Security cookies.</strong> Cloudflare, which protects the site, may set a short-lived, strictly necessary security cookie when its
            bot protection is active or after you complete a check (for example <code>__cf_bm</code> or <code>cf_clearance</code>). It is used only
            to tell people from automated traffic; Solume does not read it. Legal basis: legitimate interests (security of the service).
          </li>
          <li>
            <strong>Visitor analytics.</strong> Solume uses Cloudflare Web Analytics to see how many people use it, which pages they view, where traffic
            comes from (referrer), country, browser and device type, and page performance. According to Cloudflare, this measurement is privacy-first:
            it uses no cookies, no local storage and no fingerprinting, and does not track you across sites. Solume sees aggregated figures only.
            Legal basis: legitimate interests (understanding use of a free service). This describes the implementation as deployed; if Web Analytics
            is not enabled on the Cloudflare account, no analytics are collected at all.
          </li>
          <li>
            <strong>Token logos.</strong> Each asset’s logo is loaded by your browser from the issuer’s or Jupiter’s image host. That host receives
            your IP address and user agent, as with any image on the web; Solume sends no referrer. No other third-party resource is loaded.
          </li>
          <li>
            <strong>Tips.</strong> Card tips go to Stripe’s hosted checkout on Stripe’s own site under Stripe’s privacy policy; Solume never sees card
            details and receives no personal data from Stripe beyond what Stripe’s dashboard shows the account holder. Crypto tips are transfers on the
            public Solana blockchain, which is permanently public by nature; Solume does not link them to any visitor.
          </li>
        </ul>

        <h2>What is not processed</h2>
        <p>
          No names, e-mail addresses, wallet addresses or account data are collected. There is no advertising, no advertising identifiers and no sale
          or sharing of personal data.
        </p>

        <h2>Who the data is shared with</h2>
        <p>
          Cloudflare, Inc. hosts the site and processes the request logs and analytics on the operator’s behalf. Stripe, Inc. processes card tips as an
          independent controller. The third-party logo hosts named above receive the standard image request. No one else receives personal data.
        </p>

        <h2>Your rights</h2>
        <p>
          Under the UK GDPR you can ask what personal data is held about you, ask for it to be corrected or erased, object to processing based on
          legitimate interests, and complain to the Information Commissioner’s Office (ico.org.uk). Because Solume holds no account data, in practice the
          only personal data it could hold about you is a transient request log. Contact the operator through the channels at the top of this page.
        </p>

        <h2>Changes</h2>
        <p>This page describes the implementation and is updated when it changes. The date at the top is the date of the last change.</p>

        <p className="about-support">
          <a
            href="/legal"
            onClick={(e) => {
              e.preventDefault();
              navigate('/legal');
            }}
          >
            Terms of use and risk disclosures
          </a>
        </p>
      </article>
    </div>
  );
}
