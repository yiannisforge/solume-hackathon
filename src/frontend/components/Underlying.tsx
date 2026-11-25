import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import type { UnderlyingView } from '../../shared/underlying';
import { DIVERGENCE_TOOLTIP, RISK_TOOLTIP, UNAVAILABLE_TEXT, US_SESSION_LABEL, divergenceBasis, divergenceRisk } from '../../shared/underlying';
import { useSecond } from '../hooks/useNow';
import { formatPct, formatPrice } from '../lib/format';
import { useMoney } from '../lib/money';
import { compactAge, etStamp, localClock } from '../lib/time';
import { Icon } from './Icon';

/** Short wording for a withheld reference (the full explanation is in the tooltip). */
const SHORT_REASON: Record<NonNullable<UnderlyingView['unavailable']>, string> = {
  private: 'No listed underlying',
  unsupported: 'Underlying pricing not available',
  not_configured: 'Underlying reference unavailable',
  provider_unavailable: 'Provider unavailable',
  no_data: 'No underlying data',
  stale_quote: 'No current IEX quote',
  invalid_quote: 'Quote failed checks',
  not_listed: 'Not an active US listing',
  symbol_unverified: 'Symbol unverified',
  corporate_action: 'Corporate action: withheld',
  price_jump: 'Implausible move: withheld',
  no_token_price: 'No live token price',
  stale_token_price: 'Token price not current',
  unaligned_times: 'Prices from different moments',
};

const DIVERGENCE_WORD = { premium: 'PREMIUM', discount: 'DISCOUNT', parity: 'PARITY' } as const;

/**
 * Accessible explanation: a button (keyboard and touch operable) that reveals a tooltip panel on hover,
 * focus or tap; Escape or a tap elsewhere closes it. The trigger is either an info glyph or the badge itself.
 */
export function Tip({ text, label, ariaLabel, className = '' }: { text: string; label?: ReactNode; ariaLabel: string; className?: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <span ref={ref} className={`tip ${open ? 'is-open' : ''} ${className}`}>
      <button type="button" className={label ? 'tip-btn tip-badge' : 'tip-btn tip-glyph'} aria-label={label ? undefined : ariaLabel} aria-describedby={id} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {label ?? <Icon name="info" size={11} />}
      </button>
      <span role="tooltip" id={id} className="tip-panel">
        {text}
      </span>
    </span>
  );
}

/**
 * Compact underlying-market section of an asset card: the labelled reference price, the token /
 * underlying divergence (direction shown neutrally: premium is not good and discount is not bad), a
 * session-aware divergence-risk badge based on the ABSOLUTE gap, the market session and the source +
 * timestamp. Reads as "—" with a reason when nothing defensible can be shown. Observational only.
 */
export function UnderlyingBlock({ u, tokenLive, tokenStale = false }: { u: UnderlyingView; tokenLive: boolean; tokenStale?: boolean }) {
  const money = useMoney();
  const now = useSecond();
  const ref = u.reference;
  const div = tokenLive ? u.divergence : null;
  const closeRef = ref?.isClose ?? false;
  // The card's own clock can find the token snapshot overdue before the next answer says so (e.g. while refreshes fail).
  const reasonCode = u.unavailable ?? (!tokenLive && ref ? (tokenStale ? 'stale_token_price' : 'no_token_price') : null);
  const reason = reasonCode ? UNAVAILABLE_TEXT[reasonCode] : null;
  const sessionText = sessionPhrase(u, now);
  const srcText = ref ? (closeRef ? `Last close · ${etStamp(ref.at)}` : `${ref.sourceLabel} · ${compactAge(ref.at, now)}`) : reasonCode ? SHORT_REASON[reasonCode] : '—';
  const refTitle = [
    u.symbol ? `${u.symbol}${u.name ? ` — ${u.name}` : ''}` : null,
    ref ? `${ref.sourceLabel}: ${formatPrice(ref.price)}${money.currency === 'SOL' ? ` (${money.price(ref.price)})` : ''} at ${new Date(ref.at).toISOString().slice(0, 19).replace('T', ' ')} UTC${ref.sessionDate ? ` (session ${ref.sessionDate})` : ''}` : null,
    ref && !closeRef ? 'IEX / SIP values are references, not the official price.' : null,
    closeRef ? 'The exchange is not in a live session: this is the last close, carried over on purpose, not stale live data.' : null,
    reason,
    money.note,
    u.provenance ? `Mapping: ${u.provenance}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  // Live, 15-minute-delayed (shown, never graded) or the last close of a closed market (weekends included).
  const basis = div ? divergenceBasis(div) : closeRef ? 'close' : ref?.kind === 'delayed_sip_quote' ? 'delayed' : 'live';
  const risk = div ? divergenceRisk(div.pct, basis) : null;
  const comparison = basis === 'close' ? 'Token / last close' : basis === 'delayed' ? 'Token / delayed' : 'Token / underlying';
  return (
    <dl className={`card-under ${ref ? '' : 'is-empty'}`}>
      <div>
        <dt>{closeRef ? 'Underlying ref' : 'Underlying'}</dt>
        <dd className="num" title={refTitle}>
          {ref ? money.price(ref.price) : '—'}
        </dd>
        <dd className="under-src" title={refTitle}>
          {srcText}
        </dd>
      </div>
      <div className="under-div">
        <dt>
          {comparison}
          <Tip text={DIVERGENCE_TOOLTIP[basis]} ariaLabel={`About ${comparison}`} />
        </dt>
        <dd className={`num ${div ? 'neutral' : 'muted'}`} title={div ? `((token ${formatPrice(div.tokenPrice)} at ${utcStamp(div.tokenAt)} ÷ reference ${formatPrice(ref!.price)} at ${utcStamp(div.referenceAt ?? ref!.at)}) − 1) × 100 = ${formatPct(div.pct)}` : reason ?? undefined}>
          {div ? (
            <>
              {formatPct(div.pct)} <span className="under-kind">{DIVERGENCE_WORD[div.kind]}</span>
            </>
          ) : (
            '—'
          )}
        </dd>
        {risk && risk.label ? (
          <Tip className="risk-tip" text={risk.basis === 'close' ? RISK_TOOLTIP.close : RISK_TOOLTIP.live} ariaLabel={risk.label} label={<span className={`risk risk-${risk.level} tone-${risk.tone}`}>{risk.label}</span>} />
        ) : null}
      </div>
      <div className="under-market">
        <dt>{u.session === 'overnight' ? 'US overnight' : (u.marketLabel ?? 'Market')}</dt>
        <dd className="under-session">{sessionText}</dd>
      </div>
    </dl>
  );
}

const utcStamp = (ms: number) => `${new Date(ms).toISOString().slice(11, 19)} UTC`;

/** "OPEN · 10:13 ET" / "PRE-MARKET · 08:12 ET" / "ACTIVE · 22:13 ET" (overnight) / "CLOSED". */
function sessionPhrase(u: UnderlyingView, now: number): string {
  if (!u.session) return '—';
  if (u.session === 'closed') return 'CLOSED';
  const clock = `${localClock(now, 'America/New_York')} ET`;
  if (u.session === 'core') return `OPEN · ${clock}`;
  if (u.session === 'overnight') return `ACTIVE · ${clock}`;
  return `${US_SESSION_LABEL[u.session]} · ${clock}`;
}
