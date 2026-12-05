/**
 * Token-2022 transfer-fee inspection read directly from each mint account via a
 * free public Solana RPC (no indexer, no third-party "tax" labels).
 *
 *   getMultipleAccounts(mints ≤ 100, jsonParsed)  → owner program + extensions
 *   getEpochInfo                                   → which fee is in effect
 *
 * TransferFeeConfig holds an older and a newer fee; the newer one applies from
 * its `epoch` onward, so before that epoch it is a pending (future) fee.
 */
import type { HttpClient } from '../../lib/http';
import { isSolanaAddress } from '../../lib/util';

export const SPL_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb';
export const RPC_SOURCE_ID = 'rpc:solana';
const U64_MAX = '18446744073709551615';

export type TokenProgramKind = 'spl-token' | 'token-2022' | 'unknown';

export interface MintFeeInfo {
  mint: string;
  tokenProgram: TokenProgramKind;
  extensions: string[];
  hasTransferFee: boolean;
  currentFeeBps: number;
  /** Raw u64 in token base units, or "unlimited" when set to u64::MAX. */
  maxFee: string | null;
  pendingFeeBps: number | null;
  pendingFeeEpoch: number | null;
  configAuthorityPresent: boolean;
}

interface FeeLeg {
  epoch: number | string;
  maximumFee: number | string;
  transferFeeBasisPoints: number;
}

interface ParsedAccount {
  owner: string;
  data?: { parsed?: { info?: { extensions?: { extension: string; state?: Record<string, unknown> }[] } } } | unknown;
}

function maxFeeLabel(v: number | string): string {
  const s = String(v);
  // u64::MAX means "no cap"; also catch a value that lost precision as a JS number.
  return s === U64_MAX || Number(s) >= 1.8e19 ? 'unlimited' : s;
}

/** Interpret one mint account (jsonParsed) at `epoch`. Null if the account is missing. */
export function parseMintAccount(mint: string, account: ParsedAccount | null, epoch: number): MintFeeInfo | null {
  if (!account) return null;
  const tokenProgram: TokenProgramKind =
    account.owner === TOKEN_2022_PROGRAM ? 'token-2022' : account.owner === SPL_TOKEN_PROGRAM ? 'spl-token' : 'unknown';
  const info = (account.data as { parsed?: { info?: { extensions?: { extension: string; state?: Record<string, unknown> }[] } } })?.parsed?.info;
  const extensions = (info?.extensions ?? []).map((e) => e.extension);
  const cfg = (info?.extensions ?? []).find((e) => e.extension === 'transferFeeConfig')?.state as
    | { olderTransferFee: FeeLeg; newerTransferFee: FeeLeg; transferFeeConfigAuthority: string | null }
    | undefined;

  if (!cfg) {
    return { mint, tokenProgram, extensions, hasTransferFee: false, currentFeeBps: 0, maxFee: null, pendingFeeBps: null, pendingFeeEpoch: null, configAuthorityPresent: false };
  }
  const newerEpoch = Number(cfg.newerTransferFee.epoch);
  const newerApplies = epoch >= newerEpoch;
  const current = newerApplies ? cfg.newerTransferFee : cfg.olderTransferFee;
  const pending = !newerApplies && cfg.newerTransferFee.transferFeeBasisPoints !== cfg.olderTransferFee.transferFeeBasisPoints ? cfg.newerTransferFee : null;
  return {
    mint,
    tokenProgram,
    extensions,
    hasTransferFee: true,
    currentFeeBps: current.transferFeeBasisPoints,
    maxFee: maxFeeLabel(current.maximumFee),
    pendingFeeBps: pending ? pending.transferFeeBasisPoints : null,
    pendingFeeEpoch: pending ? newerEpoch : null,
    configAuthorityPresent: Boolean(cfg.transferFeeConfigAuthority),
  };
}

/** Keep u64 fee amounts exact: quote them before JSON.parse turns them into lossy numbers. */
export function parseRpcText(text: string): unknown {
  return JSON.parse(text.replace(/"(maximumFee|withheldAmount)"\s*:\s*(\d{16,})/g, '"$1":"$2"'));
}

export async function rpc(http: HttpClient, url: string, method: string, params: unknown[]): Promise<unknown> {
  const text = await http.getText(url, { provider: RPC_SOURCE_ID, jsonBody: { jsonrpc: '2.0', id: 1, method, params }, timeoutMs: 20_000, retries: 1 });
  if (!text) throw new Error(`${method}: empty response`);
  const json = parseRpcText(text) as { result?: unknown; error?: { message?: string } };
  if (json.error) throw new Error(`${method}: ${json.error.message ?? 'rpc error'}`);
  return json.result;
}

export async function fetchEpoch(http: HttpClient, rpcUrl: string): Promise<number> {
  return ((await rpc(http, rpcUrl, 'getEpochInfo', [])) as { epoch: number }).epoch;
}

/** One getMultipleAccounts call (callers keep `mints` within the endpoint's batch limit). */
export async function fetchMintFees(http: HttpClient, rpcUrl: string, mints: string[], epoch: number): Promise<MintFeeInfo[]> {
  const valid = mints.filter(isSolanaAddress).slice(0, 100);
  if (valid.length === 0) return [];
  const result = (await rpc(http, rpcUrl, 'getMultipleAccounts', [valid, { encoding: 'jsonParsed' }])) as { value: (ParsedAccount | null)[] };
  return valid.map((m, i) => parseMintAccount(m, result.value[i] ?? null, epoch)).filter((x): x is MintFeeInfo => x !== null);
}
