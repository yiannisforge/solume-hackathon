/**
 * Ondo — official issuer datasets.
 *
 * 1. Ondo Global Markets (tokenized stocks & ETFs): the official token CSV linked
 *    from Ondo's machine-readable docs page https://docs.ondo.finance/addresses.md
 *    ("Solana Deployed Address" column). The CSV link is re-resolved from that
 *    page on every sync so a moved file is picked up automatically.
 * 2. Ondo fund tokens (OUSG, USDY): Solana token rows in the same addresses.md.
 *
 * Ondo also has a keyed GM API (api.gm.ondo.finance) that requires partner
 * onboarding; it is not used.
 */
import { parseCsvObjects } from '../../lib/csv';
import { clampString, isSolanaAddress } from '../../lib/util';
import { classifyAssetType, isStablecoin } from '../../services/classify';
import type { AssetType } from '../../../shared/domain';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

export const ONDO_ADDRESSES_URL = 'https://docs.ondo.finance/addresses.md';
/** Last known location, used only if the docs page cannot be parsed. */
const FALLBACK_CSV_URL =
  'https://www.dropbox.com/scl/fi/qjfxyg748mx0dwi6up86d/EXTERNAL-Ondo-GM-Tokens-Ondo-GM-Tokens.csv?rlkey=n3no1w78wrah3umsl0nr9s77i&dl=1';

/** Fund products documented as Solana tokens in addresses.md, and their type. */
const DOCUMENTED_FUND_TOKENS: Record<string, { type: AssetType; name: string }> = {
  OUSG: { type: 'treasury', name: 'Ondo Short-Term US Government Bond Fund' },
  USDY: { type: 'treasury', name: 'Ondo US Dollar Yield' },
};

export function findCsvLink(markdown: string): string | null {
  const m = /\((https:\/\/www\.dropbox\.com\/[^)\s]*Ondo-GM-Tokens[^)\s]*\.csv[^)\s]*)\)/i.exec(markdown);
  if (!m?.[1]) return null;
  const url = new URL(m[1].replace(/\\&/g, '&'));
  url.searchParams.set('dl', '1');
  url.searchParams.delete('st');
  url.searchParams.delete('e');
  return url.toString();
}

/** Extract `| SYMBOL | [`mint`](...) |` rows from "### Solana" sections. */
export function parseSolanaTokenRows(markdown: string): { symbol: string; mint: string }[] {
  const out: { symbol: string; mint: string }[] = [];
  const sections = markdown.split(/^#{2,3} /m);
  for (const section of sections) {
    if (!/^Solana\s*$/m.test(section.split('\n')[0] ?? '')) continue;
    for (const line of section.split('\n')) {
      const m = /^\|\s*([A-Za-z0-9]+)\s*\|\s*\[`([1-9A-HJ-NP-Za-km-z]{32,44})`\]/.exec(line.trim());
      if (m?.[1] && m[2]) out.push({ symbol: m[1], mint: m[2] });
    }
  }
  return out;
}

export function normalizeOndoCsvRow(row: Record<string, string>, csvUrl: string): DiscoveredRwaAsset | null {
  const mint = row['Solana Deployed Address'] ?? '';
  if (!isSolanaAddress(mint)) return null;
  const symbol = clampString(row['Symbol'], 40);
  const name = clampString(row['Name'], 120);
  if (!symbol || !name) return null;
  const type = row['Type'] ?? '';
  if (/currency|stablecoin/i.test(type) || isStablecoin({ mint, symbol })) return null;

  const ticker = clampString(row['Stock Ticker'], 20);
  const underlyingName = clampString(row['Stock Name'], 120) ?? name.replace(/\s*\(Ondo Tokenized\)\s*$/i, '');
  return {
    mint,
    symbol,
    name,
    issuerId: 'ondo',
    issuerName: 'Ondo Global Markets',
    assetType: classifyAssetType({ name: underlyingName, underlyingSymbol: ticker, typeHint: type }),
    underlyingSymbol: ticker && ticker !== '-' ? ticker : null,
    underlyingName,
    isin: clampString(row['ISIN'], 20),
    logoUrl: (row['Link to image (png)'] ?? '').startsWith('https://') ? (row['Link to image (png)'] ?? null) : null,
    listingActive: true,
    marketHintUsd: null,
    sourceReference: csvUrl,
    metadata: { typeDetail: row['Type Detail'] || null, sector: row['Sector / Taxonomy'] || null, coingeckoId: row['CoinGecko API ID'] || null },
  };
}

export const ondoAdapter: RwaSourceAdapter = {
  id: 'rwa:ondo',
  label: 'Ondo official addresses + Global Markets token list',
  sourceType: 'issuer_dataset',
  strength: 'first_party',
  corroborationWeight: 0,
  minSyncIntervalMs: 55 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http, log }) {
    const markdown = await http.getText(ONDO_ADDRESSES_URL, { provider: 'rwa:ondo', timeoutMs: 20_000 });
    if (!markdown) throw new Error('Ondo addresses page unavailable');

    const out: DiscoveredRwaAsset[] = [];
    for (const row of parseSolanaTokenRows(markdown)) {
      const fund = DOCUMENTED_FUND_TOKENS[row.symbol];
      if (!fund) continue;
      out.push({
        mint: row.mint,
        symbol: row.symbol,
        name: fund.name,
        issuerId: 'ondo',
        issuerName: 'Ondo Finance',
        assetType: fund.type,
        underlyingSymbol: null,
        underlyingName: fund.name,
        isin: null,
        logoUrl: null,
        listingActive: true,
        marketHintUsd: null,
        sourceReference: ONDO_ADDRESSES_URL,
        metadata: { documentedIn: 'addresses.md' },
      });
    }

    let csvUrl = findCsvLink(markdown);
    if (!csvUrl) {
      log.warn('ondo.csv_link_missing', { fallback: true });
      csvUrl = FALLBACK_CSV_URL;
    }
    const csv = await http.getText(csvUrl, { provider: 'rwa:ondo', timeoutMs: 25_000, headers: { accept: 'text/csv,*/*' } });
    if (!csv || !csv.includes('Solana Deployed Address')) throw new Error('Ondo token CSV unavailable or changed format');
    for (const row of parseCsvObjects(csv)) {
      const asset = normalizeOndoCsvRow(row, csvUrl);
      if (asset) out.push(asset);
    }
    return out;
  },
};
