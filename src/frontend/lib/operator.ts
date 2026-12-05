/**
 * How the Privacy and Terms pages describe the operator. The operator's legal identity is deliberately not published:
 * the pages describe Solume as an independent analytics tool and point to the X, Telegram and Discord channels of the
 * Support page for contact. Nothing here is a placeholder.
 *
 * Solume has been public since 22 November 2026 with the identity unpublished. Stating the legal operator (name,
 * geographic address, a monitored e-mail address and, for a company, its registration details) on both pages is an
 * open item, listed in README "Open items since the public launch". To publish it: add the fields here, render them
 * on the pages and set `identityPublished` to true; `npm run check:release` fails while it is false.
 */
export const OPERATOR = {
  /** True once the legal operator's details are confirmed and rendered on the Privacy and Terms pages. */
  identityPublished: false,
  /** Date the policies were last changed. */
  updated: '22 November 2026',
} as const;
