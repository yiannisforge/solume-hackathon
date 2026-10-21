/**
 * Swap events emitted by the Raydium and Orca programs, decoded from
 * transaction logs ("Program data: <base64>", written by Anchor `emit!` /
 * `sol_log_data`). Layouts verified against the current official sources and
 * live mainnet logs (Oct 2026):
 *
 *   Raydium CLMM  SwapEvent (221 bytes)  raydium-io/raydium-clmm states/pool.rs
 *     disc(8) pool_state(32) sender(32) token_account_0(32) token_account_1(32)
 *     amount_0 u64 @136  transfer_fee_0 u64 @144  amount_1 u64 @152  transfer_fee_1 u64 @160
 *     zero_for_one bool @168  sqrt_price_x64 u128 @169  liquidity u128 @185  tick i32 @201
 *     trade_fee_0 u64 @205  trade_fee_1 u64 @213   (total fee: LP + protocol + fund)
 *
 *   Raydium CPMM  SwapEvent (170 bytes)  raydium-io/raydium-cp-swap states/events.rs
 *     disc(8) pool_id(32) input_vault_before u64 @40 output_vault_before u64 @48
 *     input_amount u64 @56 output_amount u64 @64 input_transfer_fee @72 output_transfer_fee @80
 *     base_input bool @88 input_mint(32) @89 output_mint(32) @121 trade_fee u64 @153
 *     creator_fee u64 @161 creator_fee_on_input bool @169
 *
 *   Orca Whirlpool  Traded (121 bytes)  orca-so/whirlpools programs/whirlpool/src/events.rs
 *     disc(8) whirlpool(32) a_to_b bool @40 pre_sqrt_price u128 @41 post_sqrt_price u128 @57
 *     input_amount u64 @73 output_amount u64 @81 input_transfer_fee @89 output_transfer_fee @97
 *     lp_fee u64 @105 protocol_fee u64 @113
 *
 * Raydium CLMM's pool account no longer maintains cumulative swap counters (the
 * former swap_in/out_amount fields are `padding5` in the current source and read
 * 0 / frozen on deployed pools), so events are the only on-chain volume source.
 */
import { base64ToBytes, bytesEqual } from '../lib/base58';

export const PROGRAM_IDS = {
  raydiumClmm: 'CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK',
  raydiumCpmm: 'CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C',
  orcaWhirlpool: 'whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc',
} as const;

/** sha256("event:<Name>")[0..8], verified in tests. */
export const DISCRIMINATORS = {
  SwapEvent: '40c6cde8260871e2',
  Traded: 'e1ca49af932ba096',
} as const;

export interface ClmmSwap {
  kind: 'raydium-clmm';
  amount0: bigint;
  amount1: bigint;
  zeroForOne: boolean;
  tradeFee0: bigint;
  tradeFee1: bigint;
}
export interface CpmmSwap {
  kind: 'raydium-cpmm';
  inputAmount: bigint;
  outputAmount: bigint;
  inputMint: Uint8Array;
  outputMint: Uint8Array;
  tradeFee: bigint;
  creatorFee: bigint;
  creatorFeeOnInput: boolean;
}
export interface OrcaTrade {
  kind: 'orca';
  aToB: boolean;
  inputAmount: bigint;
  outputAmount: bigint;
  lpFee: bigint;
  protocolFee: bigint;
}
export type SwapEventData = ClmmSwap | CpmmSwap | OrcaTrade;

const u64 = (b: Uint8Array, o: number): bigint => {
  let v = 0n;
  for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[o + i]!);
  return v;
};
const hex8 = (b: Uint8Array): string => {
  let s = '';
  for (let i = 0; i < 8; i++) s += b[i]!.toString(16).padStart(2, '0');
  return s;
};

/** Decode one event emitted by `program` if it belongs to `pool` (32 bytes). */
export function decodeEvent(program: string, data: Uint8Array, pool: Uint8Array): SwapEventData | null {
  if (data.length < 40 || !bytesEqual(data, 8, pool)) return null;
  const d = hex8(data);
  if (program === PROGRAM_IDS.raydiumClmm && d === DISCRIMINATORS.SwapEvent && data.length === 221) {
    return { kind: 'raydium-clmm', amount0: u64(data, 136), amount1: u64(data, 152), zeroForOne: data[168] === 1, tradeFee0: u64(data, 205), tradeFee1: u64(data, 213) };
  }
  if (program === PROGRAM_IDS.raydiumCpmm && d === DISCRIMINATORS.SwapEvent && data.length === 170) {
    return {
      kind: 'raydium-cpmm',
      inputAmount: u64(data, 56),
      outputAmount: u64(data, 64),
      inputMint: data.subarray(89, 121),
      outputMint: data.subarray(121, 153),
      tradeFee: u64(data, 153),
      creatorFee: u64(data, 161),
      creatorFeeOnInput: data[169] === 1,
    };
  }
  if (program === PROGRAM_IDS.orcaWhirlpool && d === DISCRIMINATORS.Traded && data.length === 121) {
    return { kind: 'orca', aToB: data[40] === 1, inputAmount: u64(data, 73), outputAmount: u64(data, 81), lpFee: u64(data, 105), protocolFee: u64(data, 113) };
  }
  return null;
}

export interface ParsedLogs {
  events: SwapEventData[];
  /** The runtime cut the logs short (> 10 KB); an event may be missing. */
  truncated: boolean;
}

const INVOKE = /^Program (\w+) invoke \[\d+\]$/;
const EXIT = /^Program (\w+) (success|failed)/;

/**
 * Swap events for `pool` in a transaction's logs. Each "Program data:" line is
 * attributed to the program currently executing (invoke stack), so an event is
 * only accepted from the program that defines it.
 */
export function parseLogs(logs: readonly string[], pool: Uint8Array): ParsedLogs {
  const stack: string[] = [];
  const events: SwapEventData[] = [];
  let truncated = false;
  for (const line of logs) {
    if (line.startsWith('Program data: ')) {
      const program = stack[stack.length - 1];
      if (!program) continue;
      let data: Uint8Array;
      try {
        data = base64ToBytes(line.slice(14));
      } catch {
        continue;
      }
      const ev = decodeEvent(program, data, pool);
      if (ev) events.push(ev);
      continue;
    }
    const inv = INVOKE.exec(line);
    if (inv) {
      stack.push(inv[1]!);
      continue;
    }
    if (EXIT.test(line)) {
      stack.pop();
      continue;
    }
    if (line.includes('Log truncated')) truncated = true;
  }
  return { events, truncated };
}
