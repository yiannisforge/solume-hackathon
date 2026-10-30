/**
 * One swap → one quote-side turnover figure (and its trading fee in quote
 * units). Solume only tracks pools of an exact RWA mint against canonical USDC
 * or WSOL, so every swap moves the quote token exactly once — into the pool or
 * out of it — and counting that leg counts the swap once (never both legs).
 */
import type { SwapEventData } from './events';

export type OnchainKind = 'raydium-clmm' | 'raydium-cpmm' | 'orca';

export interface TrackedPool {
  address: string;
  kind: OnchainKind;
  quote: 'USDC' | 'SOL';
  quoteMint: string;
  /** Token index of the quote in the pool account (CLMM/CPMM token_0/1; Orca A=0/B=1). */
  quoteIndex: 0 | 1;
  /** Quote token decimals (USDC 6, WSOL 9). */
  quoteDecimals: number;
  assetMint: string;
}

export interface QuoteTurnover {
  /** Quote token moved by the swap, raw units. */
  quoteRaw: number;
  /**
   * Fee basis in quote raw units. Raydium: the trade fee (LP + protocol + fund; the CPMM creator fee is a
   * separate bucket that never reaches LPs and is excluded). Orca: the exact `lp_fee` the Traded event emits.
   */
  feeQuoteRaw: number;
  /** feeQuoteRaw is already the LP-attributable amount (Orca lp_fee); otherwise the pool's LP share still applies. */
  lpExact: boolean;
}

/** Upper bound on a single swap (raw quote units ≈ $1bn of USDC) — anything above is a decoding error. */
const MAX_QUOTE_RAW = 1e15;

/** Convert an amount of the other (RWA) token into quote units at this swap's own rate. */
const atSwapRate = (amount: bigint, quote: bigint, other: bigint): number => (other > 0n ? (Number(amount) * Number(quote)) / Number(other) : 0);

export function quoteTurnover(ev: SwapEventData, pool: TrackedPool, quoteMintBytes?: Uint8Array): QuoteTurnover | null {
  let quote: bigint;
  let fee: number;
  switch (ev.kind) {
    case 'raydium-clmm': {
      // amount_0 / amount_1 are the real deltas of each token; fees are charged
      // in token_0 and/or token_1 depending on the pool's fee_on setting.
      quote = pool.quoteIndex === 1 ? ev.amount1 : ev.amount0;
      const other = pool.quoteIndex === 1 ? ev.amount0 : ev.amount1;
      const feeQuote = pool.quoteIndex === 1 ? ev.tradeFee1 : ev.tradeFee0;
      const feeOther = pool.quoteIndex === 1 ? ev.tradeFee0 : ev.tradeFee1;
      fee = Number(feeQuote) + atSwapRate(feeOther, quote, other);
      break;
    }
    case 'orca': {
      // a_to_b: token A in, token B out. Fees are charged in the input token; the Traded event already
      // splits them into lp_fee and protocol_fee, so the LP-attributable amount is taken as emitted.
      const quoteIsInput = (pool.quoteIndex === 0) === ev.aToB;
      quote = quoteIsInput ? ev.inputAmount : ev.outputAmount;
      const other = quoteIsInput ? ev.outputAmount : ev.inputAmount;
      fee = quoteIsInput ? Number(ev.lpFee) : atSwapRate(ev.lpFee, quote, other);
      break;
    }
    case 'raydium-cpmm': {
      if (!quoteMintBytes) return null;
      const same = (m: Uint8Array) => m.length === 32 && m.every((b, i) => b === quoteMintBytes[i]);
      const quoteIsInput = same(ev.inputMint);
      if (!quoteIsInput && !same(ev.outputMint)) return null;
      quote = quoteIsInput ? ev.inputAmount : ev.outputAmount;
      const other = quoteIsInput ? ev.outputAmount : ev.inputAmount;
      // The trade fee (LP + protocol + fund) is charged on the input token. The creator fee (input or output,
      // as flagged) is a separate bucket paid to the pool creator, never to LPs: it is not part of the basis.
      fee = quoteIsInput ? Number(ev.tradeFee) : atSwapRate(ev.tradeFee, quote, other);
      break;
    }
  }
  const quoteRaw = Number(quote);
  if (!Number.isFinite(quoteRaw) || quoteRaw < 0 || quoteRaw > MAX_QUOTE_RAW || !Number.isFinite(fee) || fee < 0 || fee > quoteRaw) return null;
  return { quoteRaw, feeQuoteRaw: fee, lpExact: ev.kind === 'orca' };
}
