/**
 * Token → underlying mapping (read model), keyed by the EXACT Solana mint.
 *
 * A mapping is derived only from what the issuer / registry sources recorded for
 * that mint (issuer, asset type, underlying ticker, ISIN, exchange code): a ticker
 * alone never maps anything. v1 prices US-listed equities and ETFs only; private /
 * pre-IPO exposure, non-US listings, treasuries, bonds, funds and unresolved
 * commodities are explicit "no reference" mappings so the UI shows — and says why.
 */
import type { AssetType } from '../../shared/domain';
import type { UnderlyingType } from '../../shared/underlying';
import { safeJsonParse } from '../lib/util';

export interface MappableAsset {
  mint: string;
  symbol: string;
  name: string;
  issuer_id: string | null;
  asset_type: AssetType;
  underlying_symbol: string | null;
  underlying_name: string | null;
  isin: string | null;
  metadata_json: string | null;
}

export interface UnderlyingMapping {
  mint: string;
  type: UnderlyingType;
  /** Underlying ticker as the issuer reports it (null when nothing listed is tracked). */
  symbol: string | null;
  name: string | null;
  /** MIC of the listing venue when the issuer reports one; "US" when only the country is known; null when unmapped. */
  market: string | null;
  currency: 'USD' | null;
  /** Symbol sent to the market-data provider (Alpaca uses "BRK.B"-style class shares). */
  providerSymbol: string | null;
  /** CUSIP derived from a US ISIN the issuer published for the underlying (verification aid). */
  cusip: string | null;
  /** Which issuer facts established the mapping, e.g. "xstocks:mic=XNAS", "backpack:exchange=US". */
  provenance: string;
  /**
   * First trading date (YYYY-MM-DD, New York) of the CURRENT instrument under the provider symbol, when the ticker is
   * known to have been used by a different security before; provider data dated earlier must never be attached to this
   * underlying. Null when no reassignment is known.
   */
  listedFrom: string | null;
  /** True when v1 prices this underlying. */
  priced: boolean;
  /** Why not priced. */
  reason: 'private' | 'unsupported' | null;
}

const US_MICS = new Set(['XNAS', 'XNYS', 'ARCX', 'BATS', 'XASE']);
/** Alpaca-style US symbol: 1–6 letters/digits, optionally a class suffix ("BRK.B"). */
const PROVIDER_SYMBOL = /^[A-Z][A-Z0-9]{0,5}(\.[A-Z])?$/;
/** Underlying tickers of US-listed ETFs / trusts whose exposure is a physical commodity (the token explicitly represents the fund). */
const COMMODITY_ETF_TICKERS = new Set(['GLD', 'IAU', 'GLDM', 'SGOL', 'BAR', 'AAAU', 'OUNZ', 'IAUM', 'SLV', 'SIVR', 'PPLT', 'PALL', 'USO', 'BNO', 'UNG', 'CPER', 'DBC', 'PDBC', 'GSG', 'DBA', 'CORN', 'WEAT']);
/**
 * Issuers whose products are private / pre-IPO exposure (PreStocks, Tessera): never priced against a listed reference,
 * even when the company later lists. SpaceX is the worked example: Space Exploration Technologies Corp. trades on
 * Nasdaq as SPCX (confirmed against Alpaca's asset master), so the Backpack SPCX and xStocks SPCXx tokens — whose
 * issuers record a US listing for that mint — are priced against SPCX; the PreStocks SPACEX and Tessera tSpaceX tokens
 * represent private-market exposure, not the listed security, and stay unpriced.
 */
const PRIVATE_ISSUERS = new Set(['prestocks', 'tessera']);
/**
 * Provider symbols whose history does not belong to one instrument. Space Exploration Technologies Corp. listed on
 * Nasdaq on 12 June 2026; Nasdaq records that the ticker SPCX was used by a different security before, so bars,
 * corporate actions or stored history dated before that day are the predecessor's and are never associated with SpaceX.
 */
export const REFERENCE_LISTED_FROM: Readonly<Record<string, string>> = { SPCX: '2026-06-12' };

/** The instant (epoch ms) from which provider data under `symbol` belongs to the current instrument; null when the ticker was never reused. */
export function listingStartMs(symbol: string | null | undefined, toInstant: (date: string) => number): number | null {
  if (!symbol) return null;
  const from = REFERENCE_LISTED_FROM[symbol.toUpperCase()];
  return from === undefined ? null : toInstant(from);
}

/** True when provider data dated `date` (YYYY-MM-DD, New York) may be attributed to the current instrument behind `symbol`. */
export function withinListing(symbol: string | null | undefined, date: string | null | undefined): boolean {
  if (!symbol || !date) return true;
  const from = REFERENCE_LISTED_FROM[symbol.toUpperCase()];
  return from === undefined || date >= from;
}

interface IssuerMeta {
  exchange?: string | null;
  exchangeMic?: string | null;
  underlyingIsin?: string | null;
  instrumentType?: string | null;
  typeDetail?: string | null;
}

function cusipFromIsin(isin: string | null | undefined): string | null {
  if (!isin || !/^US[0-9A-Z]{9}[0-9]$/.test(isin)) return null;
  return isin.slice(2, 11);
}

const unmapped = (a: MappableAsset, type: UnderlyingType, reason: 'private' | 'unsupported', provenance: string): UnderlyingMapping => ({
  mint: a.mint,
  type,
  symbol: a.underlying_symbol,
  name: a.underlying_name,
  market: null,
  currency: null,
  providerSymbol: null,
  cusip: null,
  provenance,
  listedFrom: null,
  priced: false,
  reason,
});

/** Pure and deterministic: the same asset row always maps the same way. */
export function mapUnderlying(a: MappableAsset): UnderlyingMapping {
  const meta = safeJsonParse<IssuerMeta>(a.metadata_json, {});
  // 1. Private / pre-IPO exposure: never priced against a listed reference.
  if (a.asset_type === 'private_equity' || (a.issuer_id !== null && PRIVATE_ISSUERS.has(a.issuer_id)) || meta.instrumentType === 'private-company') {
    return unmapped(a, 'private', 'private', `${a.issuer_id ?? 'source'}:private`);
  }
  // 2. A listed underlying needs a ticker the issuer published for this mint.
  const ticker = (a.underlying_symbol ?? '').trim().toUpperCase();
  if (!ticker) return unmapped(a, 'none', 'unsupported', 'no-underlying-symbol');

  // 3. US listing established by the issuer's own record for the mint.
  let market: string | null = null;
  let provenance: string | null = null;
  let cusip: string | null = null;
  if (a.issuer_id === 'xstocks') {
    const mic = (meta.exchangeMic ?? '').toUpperCase();
    if (US_MICS.has(mic)) {
      market = mic;
      provenance = `xstocks:mic=${mic}`;
    } else if (mic) return unmapped(a, 'none', 'unsupported', `xstocks:mic=${mic} (non-US listing)`);
    cusip = cusipFromIsin(meta.underlyingIsin);
  } else if (a.issuer_id === 'backpack') {
    if ((meta.exchange ?? '').toUpperCase() === 'US') {
      market = 'US';
      provenance = 'backpack:exchange=US';
    } else if (meta.exchange) return unmapped(a, 'none', 'unsupported', `backpack:exchange=${meta.exchange} (non-US listing)`);
  } else if (a.issuer_id === 'ondo') {
    cusip = cusipFromIsin(a.isin);
    if (cusip) {
      market = 'US';
      provenance = `ondo:isin=${a.isin}`;
    } else if (a.isin) return unmapped(a, 'none', 'unsupported', `ondo:isin=${a.isin} (non-US listing)`);
  } else if (cusipFromIsin(a.isin)) {
    cusip = cusipFromIsin(a.isin);
    market = 'US';
    provenance = `${a.issuer_id ?? 'source'}:isin=${a.isin}`;
  }
  if (!market || !provenance) return unmapped(a, 'none', 'unsupported', `${a.issuer_id ?? 'source'}:no-us-listing-evidence`);
  if (!PROVIDER_SYMBOL.test(ticker)) return unmapped(a, 'none', 'unsupported', `${provenance} (ticker "${ticker}" is not a US symbol)`);

  // 4. Instrument type: equities and ETFs; commodities only when the token explicitly represents a US-listed commodity fund.
  let type: UnderlyingType;
  if (a.asset_type === 'stock') type = 'equity';
  else if (a.asset_type === 'etf') type = 'etf';
  else if (a.asset_type === 'commodity' && COMMODITY_ETF_TICKERS.has(ticker)) type = 'commodity';
  else if (a.asset_type === 'commodity') return unmapped(a, 'commodity', 'unsupported', `${provenance} (commodity not tied to a US-listed fund)`);
  else if (a.asset_type === 'fund') return unmapped(a, 'fund', 'unsupported', `${provenance} (funds are not priced in v1)`);
  else return unmapped(a, 'none', 'unsupported', `${provenance} (${a.asset_type} is not priced in v1)`);

  return {
    mint: a.mint,
    type,
    symbol: ticker,
    name: a.underlying_name,
    market,
    currency: 'USD',
    providerSymbol: ticker,
    cusip,
    provenance: type === 'commodity' ? `${provenance} (US-listed commodity fund ${ticker})` : provenance,
    listedFrom: REFERENCE_LISTED_FROM[ticker] ?? null,
    priced: true,
    reason: null,
  };
}

/** Mapping coverage counts for reporting. */
export function mappingCoverage(mappings: readonly UnderlyingMapping[]): { total: number; priced: number; private: number; unsupported: number } {
  return {
    total: mappings.length,
    priced: mappings.filter((m) => m.priced).length,
    private: mappings.filter((m) => m.reason === 'private').length,
    unsupported: mappings.filter((m) => m.reason === 'unsupported').length,
  };
}
