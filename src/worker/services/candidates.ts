/**
 * Candidate heuristics for mints first seen in market activity.
 *
 * These signals can only put a mint into the CANDIDATE queue for review. They
 * are never evidence of identity: names, symbols and vanity addresses are all
 * trivially forgeable. See verification.ts — heuristic evidence cannot produce
 * VERIFIED or CORROBORATED.
 */
import { isQuoteOrStable, looksLikeProtocolToken, nameSuggestsStablecoin } from './classify';

export interface CandidateSignal {
  code: string;
  weight: number;
  detail: string;
}

export interface CandidateAssessment {
  isCandidate: boolean;
  score: number;
  signals: CandidateSignal[];
  excludedReason: string | null;
}

export interface CandidateContext {
  dexId: string;
  /** Underlying tickers of admitted assets (e.g. "AAPL", "TTWO"). */
  knownUnderlyings: ReadonlySet<string>;
}

export const CANDIDATE_MIN_SCORE = 3;

/** Bonding-curve launchpads where virtually every new mint is a meme coin. */
const LAUNCHPAD_DEXES = new Set([
  'pump-fun', 'pumpswap', 'meteora-dbc', 'raydium-launchlab', 'boop-fun', 'letsbonk-fun', 'moonit', 'moonshot',
  'bags-fm', 'heaven', 'daos-fun', 'virtuals-solana', 'zora', 'clanker-solana', 'printr-v2', 'memefun',
  'token-mill', 'wavebreak', 'easya-kickstart', 'stonkfun',
]);

const ISSUER_PATTERNS: [RegExp, string][] = [
  [/\bxstocks?\b/i, 'xStocks naming'],
  [/backpack securities/i, 'Backpack Securities naming'],
  [/\(ondo tokenized\)|\bondo\b.*\btokenized\b/i, 'Ondo tokenized naming'],
  [/\bprestocks?\b/i, 'PreStocks naming'],
  [/\b(securitize|superstate|backed finance|tessera|dinari|robinhood)\b/i, 'tokenized-securities issuer named'],
];

const PRODUCT_TERMS: [RegExp, string][] = [
  [/\btokeni[sz]ed (stock|equity|share|etf|fund|treasur|bond|gold|silver|note)/i, 'tokenized product wording'],
  [/\b(etf|etn|index fund)\b/i, 'ETF wording'],
  [/\b(treasur(y|ies)|t-?bills?|government bond|corporate bond)\b/i, 'fixed-income wording'],
  [/\b(pre-?ipo|private equity|spv exposure)\b/i, 'private-equity wording'],
  [/\b(common stock|class [ab] (common )?shares?|ordinary shares?)\b/i, 'equity share-class wording'],
];

const MEME_TERMS = /\b(inu|doge|pepe|elon|moon|wif|cat|frog|meme|trump|bonk|pump|chad|wojak|ai agent)\b/i;

export function assessCandidate(token: { mint: string; symbol: string | null; name: string | null }, ctx: CandidateContext): CandidateAssessment {
  const signals: CandidateSignal[] = [];
  const name = token.name ?? '';
  const symbol = (token.symbol ?? '').trim();
  const text = `${name} ${symbol}`;

  if (isQuoteOrStable(token) || nameSuggestsStablecoin(name)) {
    return { isCandidate: false, score: 0, signals, excludedReason: 'stablecoin or quote asset' };
  }
  if (looksLikeProtocolToken({ mint: token.mint, name })) {
    return { isCandidate: false, score: 0, signals, excludedReason: 'protocol / governance token' };
  }

  for (const [re, detail] of ISSUER_PATTERNS) {
    if (re.test(text)) {
      signals.push({ code: 'issuer_naming', weight: 3, detail });
      break;
    }
  }
  for (const [re, detail] of PRODUCT_TERMS) {
    if (re.test(name)) {
      signals.push({ code: 'product_terms', weight: 2, detail });
      break;
    }
  }
  // Symbol shaped like a ticker already in the universe ("AAPL", "TSLAx", "NVDAon").
  const tickerCore = symbol.replace(/(x|on)$/, '').toUpperCase();
  if (tickerCore.length >= 1 && ctx.knownUnderlyings.has(tickerCore)) {
    signals.push({ code: 'ticker_match', weight: 1, detail: `symbol resembles listed ticker ${tickerCore}` });
  }
  // Vanity-address fingerprints used by known issuers (forgeable: weak hint only).
  if (/^Xs/.test(token.mint) || /ondo$/.test(token.mint) || /^Pre/.test(token.mint)) {
    signals.push({ code: 'address_fingerprint', weight: 1, detail: 'address pattern resembles a known issuer' });
  }

  // Negative signals
  if (LAUNCHPAD_DEXES.has(ctx.dexId)) signals.push({ code: 'launchpad_dex', weight: -3, detail: `first pool on launchpad ${ctx.dexId}` });
  if (/(pump|bonk|moon)$/i.test(token.mint)) signals.push({ code: 'launchpad_address', weight: -3, detail: 'launchpad vanity address' });
  if (MEME_TERMS.test(text)) signals.push({ code: 'meme_terms', weight: -2, detail: 'meme wording' });
  // "RWA" alone is industry wording, not product evidence: it scores nothing.

  const score = signals.reduce((s, x) => s + x.weight, 0);
  return { isCandidate: score >= CANDIDATE_MIN_SCORE, score, signals, excludedReason: null };
}
