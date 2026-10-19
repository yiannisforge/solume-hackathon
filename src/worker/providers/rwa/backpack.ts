/**
 * Backpack Securities — Backpack Exchange public REST API.
 * GET https://api.backpack.exchange/api/v1/assets
 *
 * The asset list contains every asset Backpack supports (crypto too). Tokenized
 * equities issued by Backpack Securities use exchange-suffixed symbols
 * ("TTWO.US", "0700.HK") and carry the exact Solana mint as the Solana token's
 * contractAddress. Crypto assets (SOL, USDC, BONK, ...) are not suffixed and are
 * ignored here: they are not Backpack-issued products.
 */
import { z } from 'zod';
import { classifyAssetType } from '../../services/classify';
import { clampString, isSolanaAddress } from '../../lib/util';
import type { DiscoveredRwaAsset, RwaSourceAdapter } from './types';
import { MINUTE } from './types';

const URL = 'https://api.backpack.exchange/api/v1/assets';
const EQUITY_SYMBOL = /^([A-Z0-9]{1,10}(?:\.[A-Z])?)\.(US|HK)$/;

const assetSchema = z.object({
  symbol: z.string(),
  displayName: z.string().nullish(),
  tokens: z
    .array(
      z.object({
        blockchain: z.string(),
        contractAddress: z.string().nullish(),
        depositEnabled: z.boolean().nullish(),
        withdrawEnabled: z.boolean().nullish(),
        displayName: z.string().nullish(),
      }),
    )
    .nullish(),
});

export function normalizeBackpackAsset(raw: unknown): DiscoveredRwaAsset | null {
  const parsed = assetSchema.safeParse(raw);
  if (!parsed.success) return null;
  const a = parsed.data;
  const m = EQUITY_SYMBOL.exec(a.symbol);
  if (!m) return null;
  const sol = (a.tokens ?? []).find((t) => t.blockchain.toLowerCase() === 'solana' && isSolanaAddress(t.contractAddress));
  if (!sol || !sol.contractAddress) return null;

  const ticker = m[1] ?? a.symbol;
  const exchange = m[2] ?? null;
  const display = clampString(a.displayName ?? sol.displayName, 120);
  // Backpack sometimes uses the raw symbol as the display name.
  const underlyingName = display && display !== a.symbol ? display : null;

  return {
    mint: sol.contractAddress,
    symbol: ticker,
    name: underlyingName ? `${underlyingName} - Backpack Securities` : `${ticker} - Backpack Securities`,
    issuerId: 'backpack',
    issuerName: 'Backpack Securities',
    assetType: classifyAssetType({ name: underlyingName ?? ticker, underlyingSymbol: ticker }),
    underlyingSymbol: ticker,
    underlyingName,
    isin: null,
    logoUrl: null,
    listingActive: sol.depositEnabled === true || sol.withdrawEnabled === true,
    marketHintUsd: null,
    sourceReference: `${URL}#${a.symbol}`,
    metadata: { backpackSymbol: a.symbol, exchange, depositEnabled: sol.depositEnabled ?? null, withdrawEnabled: sol.withdrawEnabled ?? null },
  };
}

export const backpackAdapter: RwaSourceAdapter = {
  id: 'rwa:backpack',
  label: 'Backpack Exchange assets API',
  sourceType: 'issuer_api',
  strength: 'first_party',
  corroborationWeight: 0,
  minSyncIntervalMs: 14 * MINUTE,
  disabledReason: () => null,

  async discoverAssets({ http }) {
    const json = await http.getJson(URL, { provider: 'rwa:backpack', timeoutMs: 25_000 });
    if (!Array.isArray(json)) throw new Error('Backpack assets: unexpected response shape');
    return json.map(normalizeBackpackAsset).filter((a): a is DiscoveredRwaAsset => a !== null);
  },
};
