/**
 * Instrument classification: asset-type inference and universe exclusions
 * (stablecoins, quote/base currencies, protocol governance tokens).
 *
 * Classification describes WHAT an already-identified product is. It never
 * decides WHETHER a mint is genuine — identity comes only from exact-mint
 * evidence (see verification.ts).
 */
import type { AssetType } from '../../shared/domain';

// ---- Stablecoins & network quote assets ------------------------------------

/** Well-known Solana stablecoin / quote mints. Never investment assets. */
export const STABLECOIN_MINTS: ReadonlySet<string> = new Set([
  'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
  'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', // USDT
  '2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH', // USDG
  '2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo', // PYUSD
  'USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA', // USDS
  'USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB', // USD1
  '9zNQRsGLjNKwCUU5Gq5LR8beUCPzQMVMqKAi3SSZh54u', // FDUSD
  'HzwqbKZw8HxMN6bF2yFZNrht3c2iXXzpKcFu7uBEDKtr', // EURC
  'DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT', // USDe
  'Eh6XEPhSwoLv5wFApukmnaVSHQ6sAnoD9BmgmwQoN2sN', // sUSDe
  'ZPFtoCe7WWqG4N3ZFRccS8T9SMBeHsd1Vmgv2i7ondo', // USDon (Ondo swap currency)
  'USDH1SM1ojwWUga67PGrgFWUHibbjqMvuMaDkRJTgkX', // USDH
  '7kbnvuGBxxj8AG9qp8Scn56muWGaRaFqxg1FsRp3PaFT', // UXD
]);

/** Native / wrapped network assets that commonly act as the quote side. */
export const NETWORK_QUOTE_MINTS: ReadonlySet<string> = new Set([
  'So11111111111111111111111111111111111111112', // wSOL
  '11111111111111111111111111111111', // system program placeholder
]);

const STABLE_SYMBOL = /^(usdc|usdt|usdg|pyusd|usds|usd1|fdusd|eurc|usde|susde|usdh|uxd|usdon|dai|tusd|usdp|frax|usdc\.e|usdt\.e|usd\*)$/i;
const STABLE_NAME = /\b(stable ?coin|usd coin|tether usd|dollar token|paypal usd|global dollar)\b/i;

/**
 * True for payment stablecoins, by exact mint or unambiguous stablecoin symbol.
 * Yield-bearing treasury notes (e.g. USDY) and funds that hold stablecoins are
 * tokenized investment products and are not matched here.
 */
export function isStablecoin(t: { mint: string; symbol?: string | null }): boolean {
  if (STABLECOIN_MINTS.has(t.mint)) return true;
  return Boolean(t.symbol && STABLE_SYMBOL.test(t.symbol.trim()));
}

/** Looser name check, used only to keep unknown stablecoins out of the candidate queue. */
export function nameSuggestsStablecoin(name: string | null | undefined): boolean {
  return Boolean(name && STABLE_NAME.test(name) && !/\b(fund|yield|treasury)\b/i.test(name));
}

export function isQuoteOrStable(t: { mint: string; symbol?: string | null }): boolean {
  return NETWORK_QUOTE_MINTS.has(t.mint) || isStablecoin(t);
}

// ---- Protocol / governance tokens ------------------------------------------

/** Governance tokens of RWA protocols: in the RWA industry, but not tokenized assets. */
export const KNOWN_PROTOCOL_TOKEN_MINTS: ReadonlySet<string> = new Set([
  'GfR3nvMdrhHLkxPNb8FBaRAYQSWyUATArifXZsPSxwBy', // ONDO (bridged)
]);

const GOVERNANCE_TERMS = /\b(governance|dao|protocol token|utility token|staking token|meme ?coin|community token|ecosystem token)\b/i;

export function looksLikeProtocolToken(t: { mint: string; name?: string | null; description?: string | null }): boolean {
  if (KNOWN_PROTOCOL_TOKEN_MINTS.has(t.mint)) return true;
  return GOVERNANCE_TERMS.test(`${t.name ?? ''} ${t.description ?? ''}`);
}

// ---- Asset type inference ----------------------------------------------------

/** Underlying tickers of ETFs/trusts whose exposure is a physical commodity. */
const COMMODITY_FUND_TICKERS = new Set([
  'GLD', 'IAU', 'GLDM', 'SGOL', 'BAR', 'AAAU', 'OUNZ', 'FGDL', 'IAUM',
  'SLV', 'SIVR', 'PSLV', 'PPLT', 'PALL', 'USO', 'BNO', 'UNG', 'CPER', 'DBC', 'PDBC', 'GSG', 'DBA', 'CORN', 'WEAT',
]);

const TREASURY_TERMS = /\b(treasur(y|ies)|t-?bills?|government securities|gov(ernmen)?t bond fund|0-3 month|short[- ]term us gov)/i;
const GOV_BOND_TERMS = /\b(sovereign|gilt|bund|municipal|govt bond|government bond)\b/i;
const CORP_BOND_TERMS = /\b(corporate bond|investment grade|high yield|aggregate bond|clo\b|credit etf)/i;
const PRIVATE_CREDIT_TERMS = /\b(private credit|structured credit|asset[- ]backed|receivables|trade finance|invoice)/i;
const PRIVATE_EQUITY_TERMS = /\b(pre-?ipo|prestocks?|private (equity|company|markets?)|spv)\b/i;
const ETF_TERMS = /\b(etf|etn|exchange[- ]traded|index fund|select sector spdr|ishares|vanguard|spdr|invesco qqq|proshares|direxion|graniteshares|global x|roundhill|leverage shares|wisdomtree|schwab u\.s\.)\b/i;
const FUND_TERMS = /\bfund\b/i;
/** "Trust" names a fund only with a fund sponsor or a commodity ("iShares Silver Trust"); otherwise it is usually a company (REITs, banks). */
const TRUST_FUND_TERMS = /\b(ishares|spdr|grayscale|sprott|abrdn|wisdomtree|invesco)\b.*\btrust\b|\b(gold|silver|platinum|palladium|bitcoin|ether(eum)?|oil|commodity) trust\b/i;
const METAL_TERMS = /\b(gold|silver|platinum|palladium)\b/i;

export interface ClassifyInput {
  name: string;
  symbol?: string | null;
  underlyingSymbol?: string | null;
  /** Issuer- or registry-supplied type label, if any (e.g. "Stock", "ETF", "fund"). */
  typeHint?: string | null;
}

function fromHint(hint: string): AssetType | null {
  const h = hint.trim().toLowerCase();
  if (/^(stock|equity|equities|common stock|stocks|adr)$/.test(h)) return 'stock';
  if (/^(etf|etfs|etf\/indices|index|indices)$/.test(h)) return 'etf';
  if (/(pre-?ipo|private equity|pe\/vc|venture)/.test(h)) return 'private_equity';
  if (/(commodit|precious metal|gold)/.test(h)) return 'commodity';
  if (/(treasur|t-?bill)/.test(h)) return 'treasury';
  if (/(government|sovereign)/.test(h)) return 'government_bond';
  if (/corporate/.test(h)) return 'corporate_bond';
  if (/(private credit|structured credit|asset backed|asset-backed)/.test(h)) return 'private_credit';
  if (/^(fund|funds|mutual fund|money market)$/.test(h)) return 'fund';
  return null;
}

export function classifyAssetType(input: ClassifyInput): AssetType {
  const name = input.name;
  const underlying = (input.underlyingSymbol ?? '').toUpperCase();
  const hinted = input.typeHint ? fromHint(input.typeHint) : null;

  if (PRIVATE_EQUITY_TERMS.test(name)) return 'private_equity';

  const isEtfLike = ETF_TERMS.test(name) || hinted === 'etf';
  if (COMMODITY_FUND_TICKERS.has(underlying)) return 'commodity';
  if (isEtfLike || hinted === 'fund' || hinted === 'treasury') {
    if (TREASURY_TERMS.test(name)) return 'treasury';
    if (CORP_BOND_TERMS.test(name)) return 'corporate_bond';
  }
  if (hinted && hinted !== 'stock' && hinted !== 'etf' && hinted !== 'fund') return hinted;
  if (isEtfLike) return 'etf';
  if (TREASURY_TERMS.test(name)) return 'treasury';
  if (GOV_BOND_TERMS.test(name)) return 'government_bond';
  if (CORP_BOND_TERMS.test(name)) return 'corporate_bond';
  if (PRIVATE_CREDIT_TERMS.test(name)) return 'private_credit';
  if (hinted === 'fund') return 'fund';
  if (FUND_TERMS.test(name) || TRUST_FUND_TERMS.test(name)) {
    // e.g. "iShares Silver Trust", "United States Oil Fund"
    return METAL_TERMS.test(name) || /\boil\b/i.test(name) ? 'commodity' : 'fund';
  }
  return hinted ?? 'stock';
}

// ---- Issuer normalisation ----------------------------------------------------

export interface IssuerRef {
  id: string;
  name: string;
}

const ISSUER_ALIASES: Record<string, IssuerRef> = {
  xstocks: { id: 'xstocks', name: 'xStocks' },
  'xstocks-backed': { id: 'xstocks', name: 'xStocks' },
  backed: { id: 'xstocks', name: 'xStocks' },
  'kraken xstocks': { id: 'xstocks', name: 'xStocks' },
  backpack: { id: 'backpack', name: 'Backpack Securities' },
  'backpack securities': { id: 'backpack', name: 'Backpack Securities' },
  ondo: { id: 'ondo', name: 'Ondo Global Markets' },
  'ondo global markets': { id: 'ondo', name: 'Ondo Global Markets' },
  'ondo finance': { id: 'ondo', name: 'Ondo Global Markets' },
  prestocks: { id: 'prestocks', name: 'PreStocks' },
  superstate: { id: 'superstate', name: 'Superstate' },
  securitize: { id: 'securitize', name: 'Securitize' },
  'securitize stocks': { id: 'securitize', name: 'Securitize' },
  tessera: { id: 'tessera', name: 'Tessera' },
  shift: { id: 'shift', name: 'Shift' },
  bullish: { id: 'bullish', name: 'Bullish' },
};

export function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

export function normalizeIssuer(raw: string | null | undefined): IssuerRef | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (key === '') return null;
  const alias = ISSUER_ALIASES[key] ?? ISSUER_ALIASES[slugify(raw)];
  if (alias) return alias;
  return { id: slugify(raw), name: raw.trim().slice(0, 80) };
}
