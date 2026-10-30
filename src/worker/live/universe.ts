/**
 * LP score universe: every displayable eligible SOL/USDC pool of the scored DEX
 * families (Meteora DLMM / DAMM v2, Raydium, Orca — each ranked within its own
 * family) of every listed asset, from D1. The
 * live service keeps these pools live in the background while Solume is in use,
 * so LP Opportunity Scores are ranked against all of them rather than whatever
 * page, filter or asset is on screen.
 *
 * Displayable mirrors the pool list rule for pools without a live value
 * (liquidity ≥ $100 or 24 h volume > 0 in the last stored refresh); dust pools
 * never shown are not refreshed.
 */
import { dexFamily, isEligiblePool } from '../../shared/eligibility';
import { LP_UNIVERSE_FAMILIES, liveSourceFor, type LiveAssetRequest } from './core';

interface Row {
  address: string;
  dex_id: string;
  base_mint: string;
  quote_mint: string;
  rwa_mint: string | null;
  pool_created_at: number | null;
}

export async function loadLiveUniverse(db: D1Database, families: readonly string[] = LP_UNIVERSE_FAMILIES): Promise<LiveAssetRequest[]> {
  const res = await db
    .prepare(
      `SELECT p.address, p.dex_id, p.base_mint, p.quote_mint, p.rwa_mint, p.pool_created_at
         FROM pools p JOIN assets a ON a.mint = p.rwa_mint
         LEFT JOIN pool_market_state s ON s.network = p.network AND s.pool_address = p.address
        WHERE p.network = 'solana' AND p.eligible = 1 AND a.verification_status IN ('verified', 'corroborated')
          AND (COALESCE(s.liquidity_usd, 0) >= 100 OR COALESCE(s.volume_24h, 0) > 0)`,
    )
    .all<Row>();
  const byAsset = new Map<string, LiveAssetRequest>();
  for (const r of res.results ?? []) {
    const mint = r.rwa_mint;
    if (!mint || liveSourceFor(r.dex_id) === null || !families.includes(dexFamily(r.dex_id))) continue;
    if (!isEligiblePool({ baseMint: r.base_mint, quoteMint: r.quote_mint, dexId: r.dex_id }, mint)) continue;
    const a = byAsset.get(mint) ?? { mint, pools: [] };
    a.pools.push({ address: r.address, dexId: r.dex_id, baseMint: r.base_mint, quoteMint: r.quote_mint, poolCreatedAt: r.pool_created_at });
    byAsset.set(mint, a);
  }
  return [...byAsset.values()].sort((a, b) => a.mint.localeCompare(b.mint));
}
