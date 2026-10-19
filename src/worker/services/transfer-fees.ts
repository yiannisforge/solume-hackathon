/**
 * Periodic Token-2022 transfer-fee inspection for admitted assets. Fee
 * configuration changes rarely, so:
 *   - never-checked mints go first (busiest first),
 *   - assets that trade or have eligible pools are re-checked every 6 hours,
 *   - dormant assets weekly.
 * Calls go to free RPC endpoints in order, each with its own batch limit
 * (PublicNode's free endpoint accepts 10 accounts per getMultipleAccounts).
 */
import { recordFailure, recordSuccess } from '../db/sync-state';
import { runBatched } from '../db/events';
import { errorMessage } from '../lib/log';
import { chunk, sleep } from '../lib/util';
import { fetchEpoch, fetchMintFees, RPC_SOURCE_ID, type MintFeeInfo } from '../providers/chain/token-fees';
import type { JobContext } from '../jobs/context';

export const TRANSFER_FEE_RECHECK_MS = { active: 6 * 3_600_000, dormant: 7 * 24 * 3_600_000 };
const LABEL = 'Solana RPC (Token-2022 fees)';

export function feeUpdateStatement(db: D1Database, f: MintFeeInfo, now: number): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE assets SET token_program = ?2, has_transfer_fee = ?3, current_transfer_fee_bps = ?4, max_transfer_fee = ?5,
         pending_transfer_fee_bps = ?6, pending_transfer_fee_epoch = ?7, transfer_fee_config_authority_present = ?8,
         token_extensions = ?9, transfer_fee_last_checked = ?10
       WHERE mint = ?1`,
    )
    .bind(
      f.mint,
      f.tokenProgram,
      f.hasTransferFee ? 1 : 0,
      f.currentFeeBps,
      f.maxFee,
      f.pendingFeeBps,
      f.pendingFeeEpoch,
      f.configAuthorityPresent ? 1 : 0,
      JSON.stringify(f.extensions),
      now,
    );
}

export async function inspectTransferFees(ctx: JobContext, opts: { maxMints: number } = { maxMints: 400 }) {
  const { db, config } = ctx;
  const now = ctx.now();
  const stats = { checked: 0, feeBearing: 0, calls: 0, endpoint: null as string | null, error: null as string | null };
  const { results } = await db
    .prepare(
      `SELECT a.mint FROM assets a
       LEFT JOIN token_market_state t ON t.mint = a.mint
       LEFT JOIN asset_market_summary s ON s.mint = a.mint
       WHERE a.verification_status IN ('verified','corroborated')
         AND (a.transfer_fee_last_checked IS NULL
              OR ((COALESCE(t.volume_24h, 0) > 0 OR COALESCE(s.pool_count, 0) > 0) AND a.transfer_fee_last_checked < ?1)
              OR a.transfer_fee_last_checked < ?2)
       ORDER BY (a.transfer_fee_last_checked IS NULL) DESC, COALESCE(t.volume_24h, 0) DESC
       LIMIT ?3`,
    )
    .bind(now - TRANSFER_FEE_RECHECK_MS.active, now - TRANSFER_FEE_RECHECK_MS.dormant, opts.maxMints)
    .all<{ mint: string }>();
  if (results.length === 0) return stats;
  const mints = results.map((r) => r.mint);
  const checked = new Set<string>();

  for (const endpoint of config.solanaRpcEndpoints) {
    const remaining = mints.filter((m) => !checked.has(m));
    if (remaining.length === 0) break;
    try {
      const epoch = await fetchEpoch(ctx.http, endpoint.url);
      for (const part of chunk(remaining, endpoint.batchSize)) {
        const infos = await fetchMintFees(ctx.http, endpoint.url, part, epoch);
        stats.calls++;
        await runBatched(db, infos.map((f) => feeUpdateStatement(db, f, now)));
        for (const f of infos) checked.add(f.mint);
        stats.checked += infos.length;
        stats.feeBearing += infos.filter((f) => f.currentFeeBps > 0).length;
        stats.endpoint = new URL(endpoint.url).host;
        await sleep(150); // be gentle with free public endpoints
      }
    } catch (err) {
      stats.error = `${new URL(endpoint.url).host}: ${errorMessage(err)}`;
      ctx.log.warn('transfer_fees.endpoint_failed', { endpoint: new URL(endpoint.url).host, error: errorMessage(err) });
    }
  }

  if (stats.checked === 0 && stats.error) await recordFailure(db, RPC_SOURCE_ID, 'rwa_source', LABEL, now, stats.error);
  else await recordSuccess(db, RPC_SOURCE_ID, 'rwa_source', LABEL, now, { ...stats }, stats.error ? 'degraded' : 'healthy');
  ctx.log.info('transfer_fees.inspected', { ...stats });
  return stats;
}

