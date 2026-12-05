/**
 * Display currency (USD / SOL) and the one shared SOL/USD reference every converted figure uses.
 *
 * Everything Solume measures, stores and ranks stays in USD. SOL mode is a DISPLAY conversion only:
 *   SOL figure = USD figure ÷ the current SOL/USD reference price (Jupiter, the same token-market source as every price).
 * Historical figures (highs / lows, volume, fees, trends) are SOL EQUIVALENTS of their USD values at the CURRENT
 * reference — not what they were worth in SOL at the time. Percentages (price change, premium, fee rates, Vol/TVL) are
 * ratios and stay as they are (price changes are USD-based). Sorting and filtering never look at the display currency.
 *
 * One reference snapshot at a time: the newest the page has received (every Markets response carries it). When it is
 * missing, invalid or past its freshness, nothing is converted — the page shows USD and says why — so a figure is
 * never converted with an outdated rate, and USD and SOL are never mixed.
 */
import { createContext, createElement, useContext, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import type { SolReferenceView } from '../../shared/api-types';
import { clockNow } from './clock';
import { formatPrice, formatUsdCompact } from './format';
import { referenceLabel } from './token-source';

export type DisplayCurrency = 'USD' | 'SOL';
export const CURRENCY_STORAGE_KEY = 'solume:display-currency';
/** The SOL sign used for every converted figure. */
export const SOL_SIGN = '◎';

// ---- Preference (localStorage; USD by default; any storage failure falls back to USD) ------------------------------

export function readCurrencyPreference(storage: Pick<Storage, 'getItem'> | null = safeStorage()): DisplayCurrency {
  try {
    return storage?.getItem(CURRENCY_STORAGE_KEY) === 'SOL' ? 'SOL' : 'USD';
  } catch {
    return 'USD';
  }
}

export function writeCurrencyPreference(c: DisplayCurrency, storage: Pick<Storage, 'setItem'> | null = safeStorage()): void {
  try {
    storage?.setItem(CURRENCY_STORAGE_KEY, c);
  } catch {
    // private mode / blocked storage: the choice simply lasts for this page view
  }
}

function safeStorage(): Storage | null {
  try {
    return typeof window !== 'undefined' ? window.localStorage : null;
  } catch {
    return null;
  }
}

// ---- The shared SOL reference (the newest the page has received) -----------------------------------------------------

let reference: SolReferenceView | null = null;
let version = 0;
const listeners = new Set<() => void>();

/** Record the SOL reference of a response: kept only if it is newer than the one held (one snapshot for the page). */
export function noteSolReference(r: SolReferenceView | null | undefined): void {
  if (!r || !validPrice(r.priceUsd)) return;
  if (reference && reference.at >= r.at && reference.freshUntil >= r.freshUntil) return;
  reference = r;
  version++;
  listeners.forEach((l) => l());
}

export function useSolReference(): SolReferenceView | null {
  useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => version,
    () => version,
  );
  return reference;
}

/** Tests only. */
export function resetSolReference(): void {
  reference = null;
  version++;
}

const validPrice = (p: unknown): p is number => typeof p === 'number' && Number.isFinite(p) && p > 0;

/** Can this reference convert figures now? A missing, invalid or overdue price cannot (USD is shown instead). */
export function referenceState(r: SolReferenceView | null, now: number): 'live' | 'stale' | 'missing' {
  if (!r || !validPrice(r.priceUsd)) return 'missing';
  return r.freshUntil >= now ? 'live' : 'stale';
}

// ---- Formatting ------------------------------------------------------------------------------------------------------

/** Compact amounts in SOL: ◎0.0042 / ◎12.3 / ◎4,210 / ◎12.4k / ◎1.25m — a genuine non-zero never reads as zero. */
export function formatSolCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs === 0) return `${SOL_SIGN}0`;
  if (abs < 0.0001) return `<${SOL_SIGN}0.0001`;
  if (abs < 1) return `${sign}${SOL_SIGN}${sig(abs, 2)}`;
  if (abs < 100) return `${sign}${SOL_SIGN}${abs.toFixed(abs < 10 ? 2 : 1)}`;
  if (abs < 10_000) return `${sign}${SOL_SIGN}${Math.round(abs).toLocaleString('en-US')}`;
  if (abs < 1_000_000) return `${sign}${SOL_SIGN}${(abs / 1_000).toFixed(abs < 100_000 ? 1 : 0)}k`;
  return `${sign}${SOL_SIGN}${(abs / 1_000_000).toFixed(2)}m`;
}

/** Prices in SOL with adaptive precision (4 significant figures below 1, 2–4 decimals above): never a misleading 0. */
export function formatSolPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return `${SOL_SIGN}0`;
  if (v >= 1_000) return `${SOL_SIGN}${v.toLocaleString('en-US', { maximumFractionDigits: 1 })}`;
  // Fixed decimals by magnitude (five significant figures), so a high and a low line up: ◎1.2948 / ◎1.2780.
  const d = v < 10 ? 4 : v < 100 ? 3 : 2;
  if (v >= 1) return `${SOL_SIGN}${v.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d })}`;
  return `${SOL_SIGN}${sig(v, 4)}`;
}

/** n significant figures, plain notation (0.000123 rather than 1.23e-4), trailing zeros kept to n figures. */
function sig(v: number, n: number): string {
  const digits = Math.max(0, n - 1 - Math.floor(Math.log10(Math.abs(v))));
  return v.toFixed(Math.min(digits, 12));
}

// ---- The money formatter every component uses ------------------------------------------------------------------------

export interface Money {
  /** The currency figures are shown in NOW (USD whenever SOL cannot be converted). */
  currency: DisplayCurrency;
  /** The currency the reader chose (may be SOL while figures fall back to USD). */
  chosen: DisplayCurrency;
  /** SOL/USD rate used for every conversion (null in USD). */
  rate: number | null;
  reference: SolReferenceView | null;
  /** Why SOL was chosen but USD is shown ('stale' | 'missing'), else null. */
  fallback: 'stale' | 'missing' | null;
  compact(usd: number | null | undefined): string;
  price(usd: number | null | undefined): string;
  /** "USD" | "SOL" for labels. */
  label: string;
  /** The tooltip note for converted figures (null in USD). */
  note: string | null;
}

export function makeMoney(chosen: DisplayCurrency, ref: SolReferenceView | null, now: number): Money {
  const usdCompact = formatUsdCompact;
  const usdPrice = formatPrice;
  const state = referenceState(ref, now);
  if (chosen === 'USD' || state !== 'live') {
    const fallback = chosen === 'SOL' && state !== 'live' ? state : null;
    const note = fallback
      ? `Shown in USD: SOL is selected, but the SOL/USD price is ${fallback === 'stale' ? `not current (last fetched ${hms(ref!.at)} UTC)` : 'not available yet'}. Figures switch to SOL by themselves once a current price arrives — never converted with an outdated rate.`
      : null;
    return { currency: 'USD', chosen, rate: null, reference: ref, fallback, compact: usdCompact, price: usdPrice, label: 'USD', note };
  }
  const rate = ref!.priceUsd;
  const conv = (usd: number | null | undefined) => (usd === null || usd === undefined || !Number.isFinite(usd) ? usd : usd / rate);
  return {
    currency: 'SOL',
    chosen,
    rate,
    reference: ref,
    fallback: null,
    compact: (usd) => formatSolCompact(conv(usd)),
    price: (usd) => formatSolPrice(conv(usd)),
    label: 'SOL',
    note: `${SOL_SIGN} = SOL equivalent of the USD figure at the current SOL/USD reference ${usdPrice(rate)} (${referenceLabel(ref!.source)}, ${hms(ref!.at)} UTC) — not a historical SOL-denominated value. Percentages stay USD-based.`,
  };
}

const hms = (ms: number) => new Date(ms).toISOString().slice(11, 19);

// ---- Context ---------------------------------------------------------------------------------------------------------

interface CurrencyState {
  currency: DisplayCurrency;
  setCurrency: (c: DisplayCurrency) => void;
  money: Money;
}

const CurrencyContext = createContext<CurrencyState | null>(null);

/**
 * Provides the reader's display currency (persisted) and the Money formatter built from the shared SOL reference. The
 * formatter is rebuilt when the choice or the reference changes, and when the reference's freshness ends — switching
 * re-renders every figure at once, from data already on the page (no request).
 */
export function CurrencyProvider({ children, initial }: { children: ReactNode; /** Tests / static renders: the choice to start with (default: the stored preference). */ initial?: DisplayCurrency }) {
  const [currency, setCurrencyState] = useState<DisplayCurrency>(() => initial ?? readCurrencyPreference());
  const ref = useSolReference();
  const [tick, setTick] = useState(0);
  // Re-evaluate exactly when the reference goes stale (then figures fall back to USD, said in the toolbar). Re-armed on
  // every tick: if the server-clock correction moved and the timer fired early, it waits out the remainder.
  useEffect(() => {
    if (!ref) return;
    const wait = ref.freshUntil - clockNow() + 1;
    if (wait <= 0) return;
    const id = window.setTimeout(() => setTick((n) => n + 1), Math.min(wait, 2 ** 31 - 1));
    return () => window.clearTimeout(id);
  }, [ref, tick]);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `tick` re-evaluates freshness when the reference expires
  const money = useMemo(() => makeMoney(currency, ref, clockNow()), [currency, ref, tick]);
  const value = useMemo<CurrencyState>(
    () => ({
      currency,
      setCurrency: (c) => {
        writeCurrencyPreference(c);
        setCurrencyState(c);
      },
      money,
    }),
    [currency, money],
  );
  return createElement(CurrencyContext.Provider, { value }, children);
}

const USD_STATE: Omit<CurrencyState, 'money'> = { currency: 'USD', setCurrency: () => undefined };

/** Plain USD (outside a provider: tests, static renders, and every default parameter). */
export const USD_MONEY: Money = makeMoney('USD', null, 0);

/** The Money formatter for the current render. */
export function useMoney(): Money {
  return useContext(CurrencyContext)?.money ?? USD_MONEY;
}

export function useCurrency(): Omit<CurrencyState, 'money'> {
  return useContext(CurrencyContext) ?? USD_STATE;
}
