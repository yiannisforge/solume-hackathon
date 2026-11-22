/**
 * How the Privacy and Terms pages describe the operator. While Solume runs privately (behind Cloudflare Access) the
 * operator's legal identity is deliberately not published: the pages describe Solume as an independent analytics tool
 * and point to the X, Telegram and Discord channels of the Support page for contact. Nothing here is a placeholder.
 *
 * Before a public launch the legal operator (name, geographic address, a monitored e-mail address and, for a company,
 * its registration details) must be stated on both pages: add the fields here, render them on the pages, set
 * `identityPublished` to true and run `npm run check:release`, which refuses a public-launch build while it is false.
 * The outstanding items are listed in README "Before a public launch".
 */
export const OPERATOR = {
  /** True once the legal operator's details are confirmed and rendered on the Privacy and Terms pages. */
  identityPublished: false,
  /** Date the policies were last changed. */
  updated: '22 November 2026',
} as const;
