import { useSecond } from '../hooks/useNow';
import { formatPrice } from '../lib/format';
import { SOL_SIGN, referenceState, useCurrency, useMoney, useSolReference, type DisplayCurrency } from '../lib/money';
import type { SolReferenceView } from '../../shared/api-types';
import { useTokenMarket } from '../lib/dexes';
import { hasSecondSource, referenceLabel } from '../lib/token-source';

const hms = (ms: number) => new Date(ms).toISOString().slice(11, 19);

/** The SOL/USD reference's tooltip: price, source, both times, freshness, what it is used for. Always in USD. */
export function solReferenceText(ref: SolReferenceView | null, now: number, chosen: DisplayCurrency, pendingSource = 'Jupiter'): string {
  if (!ref) return `SOL/USD reference: not available yet (${pendingSource}, refreshed about every minute by Solume's background jobs).${chosen === 'SOL' ? ' Figures are shown in USD until it is.' : ''}`;
  const state = referenceState(ref, now);
  // The reference names the source that priced wrapped SOL (its snapshot's own), with that source's update time when it has one.
  const from = referenceLabel(ref.source);
  return [
    `SOL/USD reference: ${formatPrice(ref.priceUsd)} — SOL's price from ${from}, fetched by Solume at ${hms(ref.at)} UTC${ref.sourceAt ? ` (${ref.source === 'market:coingecko' ? `the trade ${from} takes it from was at` : `${from} last updated it at`} ${hms(ref.sourceAt)} UTC)` : ''}.`,
    state === 'live' ? `Current until ${hms(ref.freshUntil)} UTC (refreshed about every minute).` : `Not current: its refresh is overdue (it was due by ${hms(ref.freshUntil)} UTC).${chosen === 'SOL' ? ' Figures are shown in USD until a current price arrives — never converted with an outdated rate.' : ''}`,
    `Always shown in USD. With SOL selected, each USD figure is shown as its SOL equivalent at this one price (${SOL_SIGN} = USD ÷ ${formatPrice(ref.priceUsd)}); highs, lows, volume, fees and trends are not historical SOL-denominated values, and price changes stay USD-based.`,
  ].join('\n');
}

/**
 * Toolbar group: the display-currency toggle (USD / SOL — a display choice only: it never filters pools or changes a
 * sort) and the SOL/USD reference price with the Solana mark, always in USD.
 */
export function CurrencyControl() {
  const { currency, setCurrency } = useCurrency();
  const money = useMoney();
  const ref = useSolReference();
  const now = useSecond();
  // SOL chosen: the figures' own state (the provider's), so the chip never disagrees with them for a second.
  const state = currency === 'SOL' ? (money.fallback ?? 'live') : referenceState(ref, now);
  const fallback = currency === 'SOL' && money.currency === 'USD';
  const tm = useTokenMarket();
  const text = solReferenceText(ref, now, currency, hasSecondSource(tm) ? `${tm.label} or ${tm.fallback!.label}` : undefined);
  return (
    <div className="filter-group filter-ccy" role="group" aria-label="Display currency">
      <span className="ctl-label" aria-hidden="true">
        Currency
      </span>
      <div className="tf-select ccy-select">
        {(['USD', 'SOL'] as const).map((c) => (
          <button
            key={c}
            type="button"
            className={`${c === currency ? 'active' : ''} ${c === 'SOL' && fallback ? 'is-fallback' : ''}`.trim() || undefined}
            aria-pressed={c === currency}
            aria-description={c === 'SOL' && fallback ? 'Selected, but amounts are shown in USD until the SOL price is current' : undefined}
            title={c === 'USD' ? 'Show amounts in US dollars (as measured)' : fallback ? `SOL selected, but the SOL/USD price is not current: amounts are shown in USD.\n\n${text}` : 'Show amounts as SOL equivalents at the current SOL/USD price (display only; percentages stay USD-based)'}
            onClick={() => setCurrency(c)}
          >
            {c === 'SOL' ? `${SOL_SIGN} SOL` : '$ USD'}
          </button>
        ))}
      </div>
      {/* A polite live region: the switch to (and back from) USD is announced, not only coloured. */}
      <span className={`sol-ref${fallback ? ' is-fallback' : state === 'live' ? '' : ' is-stale'}`} title={text} aria-live="polite">
        <img src="/icons/quote-sol.svg" alt="" width={14} height={14} decoding="async" />
        <span className="sol-ref-k">SOL</span>
        {fallback ? (
          <span className="sol-ref-fb">
            price {state === 'stale' ? 'stale' : 'unavailable'} · <strong>showing USD</strong>
          </span>
        ) : (
          <span className="sol-ref-v num">
            <span className="sr-only">price </span>
            {ref ? formatPrice(ref.priceUsd) : '—'}
            {state === 'stale' ? <span className="sr-only">, not current</span> : null}
          </span>
        )}
      </span>
    </div>
  );
}
