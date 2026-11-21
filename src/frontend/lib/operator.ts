/**
 * Who operates Solume, as shown on the Privacy and Legal pages. The values in CAPITALS are placeholders to be
 * replaced before the public launch (scripts/bundle-check.mjs --strict refuses a build that still carries them).
 */
export const OPERATOR = {
  /** The person or company responsible for the site (data controller). */
  name: 'OPERATOR_NAME',
  /** Geographic address (E-Commerce Regulations 2002 reg. 6; company address if a company). */
  address: 'OPERATOR_ADDRESS',
  /** A monitored e-mail address for questions, data-protection requests and complaints. */
  email: 'CONTACT_EMAIL',
  /** Company name, number, place of registration and registered office — or an empty string for an individual. */
  company: 'COMPANY_DETAILS',
  /** Date the policies below were last changed. */
  updated: '21 November 2026',
} as const;

export const PLACEHOLDERS = ['OPERATOR_NAME', 'OPERATOR_ADDRESS', 'CONTACT_EMAIL', 'COMPANY_DETAILS'] as const;
