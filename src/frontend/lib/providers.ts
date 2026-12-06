import { dexFamilyName } from '../../shared/eligibility';
import type { TrackedFamily } from '../../shared/venues';
import type { IntegrationsView, TokenMarketView } from './dexes';
import { ATTRIBUTION_TEXT, COINGECKO_API_URL } from './token-source';

/*
 * The data providers behind the page, for the "Powered by" strip beside the Markets heading. Pure: the list is derived
 * from what the server says is switched on (GET /api/config), so a provider is credited only while Solume is actually
 * reading from it — CoinGecko as the token-price source or for Market Intelligence, Jupiter as the token-market source
 * or its fallback, Alpaca while the underlying layer is configured, each DEX while it is enabled, Helius while its key
 * serves on-chain reads. Solana is the network itself and is always there.
 *
 * Every logo is the provider's own file from its brand kit, self-hosted under /icons and unmodified (nothing is
 * hot-linked): CoinGecko's "CoinGecko API" lockup for dark backgrounds, shown at its minimum width of 120 px or more and
 * linked to its API page as its attribution guide asks; the other providers' marks at 30 px (Alpaca's minimum height),
 * in the variant each kit gives for a dark background.
 */

export type ProviderId = 'coingecko' | 'jupiter' | 'gmgn' | 'alpaca' | TrackedFamily | 'helius' | 'solana';

export interface ProviderCredit {
  id: ProviderId;
  name: string;
  /** The provider's own site (CoinGecko: its API page, as its attribution terms ask). */
  href: string;
  logo: string;
  /** The logo's displayed size in CSS pixels (its own aspect ratio). */
  w: number;
  h: number;
  /** The logo carries the provider's name (a lockup): no name is written beside it. */
  lockup?: boolean;
  /** What Solume takes from it, as one short phrase for the tooltip and the accessible name. */
  role: string;
  /** The link's accessible name where the provider's terms prescribe the wording (CoinGecko). */
  attribution?: string;
}

export interface ProviderInputs {
  tokenMarket: TokenMarketView;
  marketActivity: boolean;
  dexes: readonly TrackedFamily[];
  integrations: IntegrationsView;
}

const MARK = { w: 30, h: 30 } as const;
const DEX_LOGO: Record<TrackedFamily, string> = { meteora: '/icons/meteora-symbol.svg', raydium: '/icons/raydium.png', orca: '/icons/orca.png' };
const DEX_SITE: Record<TrackedFamily, string> = { meteora: 'https://www.meteora.ag/', raydium: 'https://raydium.io/', orca: 'https://www.orca.so/' };

/** The providers in use, in display order: token-market sources, the underlying market, the DEXes, then infrastructure. */
export function activeProviders({ tokenMarket: tm, marketActivity, dexes, integrations }: ProviderInputs): ProviderCredit[] {
  const out: ProviderCredit[] = [];
  const uses = (id: string) => tm.provider === id || tm.fallback?.provider === id;
  const prices = tm.provider === 'coingecko';
  if (prices || marketActivity) {
    const role = prices ? (marketActivity ? 'on-chain token prices and the pool data behind Market Intelligence' : 'on-chain token prices and covered-pool volume') : 'the on-chain pool data behind Market Intelligence';
    out.push({ id: 'coingecko', name: 'CoinGecko API', href: COINGECKO_API_URL, logo: '/icons/coingecko-api.svg', w: 132, h: 24, lockup: true, role, attribution: ATTRIBUTION_TEXT });
  }
  if (uses('jupiter')) out.push({ id: 'jupiter', name: 'Jupiter', href: 'https://jup.ag/', logo: '/icons/jupiter.svg', ...MARK, role: tm.provider === 'jupiter' ? 'token prices, volume and price change' : 'token volume, and the price of assets the primary source cannot price' });
  if (uses('gmgn')) out.push({ id: 'gmgn', name: 'GMGN', href: 'https://gmgn.ai/', logo: '/icons/gmgn.svg', ...MARK, role: 'token prices, volume and price change' });
  if (integrations.underlying) out.push({ id: 'alpaca', name: 'Alpaca', href: 'https://alpaca.markets/', logo: '/icons/alpaca.svg', ...MARK, role: 'US stock reference prices, market sessions and the trading calendar' });
  for (const f of dexes) out.push({ id: f, name: dexFamilyName(f), href: DEX_SITE[f], logo: DEX_LOGO[f], ...MARK, role: 'pool volume, LP fees and liquidity' });
  if (integrations.helius) out.push({ id: 'helius', name: 'Helius', href: 'https://www.helius.dev/', logo: '/icons/helius.svg', ...MARK, role: 'Solana RPC for on-chain token data' });
  out.push({ id: 'solana', name: 'Solana', href: 'https://solana.com/', logo: '/icons/solana.svg', w: 30, h: 26, role: 'the network every asset and pool here lives on' });
  return out;
}
