import type { UnderlyingView } from '../../shared/underlying';
import { UNAVAILABLE_TEXT, US_SESSION_LABEL } from '../../shared/underlying';
import { useSecond } from '../hooks/useNow';
import { formatPct, formatPrice } from '../lib/format';
import { compactAge, etStamp, localClock } from '../lib/time';

/** Short wording for a withheld reference (the full explanation is in the tooltip). */
const SHORT_REASON: Record<NonNullable<UnderlyingView['unavailable']>, string> = {
  private: 'No listed underlying',
  unsupported: 'Not priced in v1',
  not_configured: 'Not configured',
  provider_unavailable: 'Provider unavailable',
  no_data: 'No underlying data',
  stale_quote: 'No current IEX quote',
  invalid_quote: 'Quote failed checks',
  not_listed: 'Not an active US listing',
  symbol_unverified: 'Symbol unverified',
  corporate_action: 'Corporate action: withheld',
  price_jump: 'Implausible move: withheld',
  no_token_price: 'No live token price',
};

const DIVERGENCE_WORD = { premium: 'PREMIUM', discount: 'DISCOUNT', parity: 'PARITY' } as const;

/**
 * Compact underlying-market section of an asset card: the labelled reference price, the
 * token / underlying divergence (observational, never a signal), the market session and
 * the source + timestamp. Reads as "—" with a reason when nothing defensible can be shown.
 */
export function UnderlyingBlock({ u, tokenLive }: { u: UnderlyingView; tokenLive: boolean }) {
  const now = useSecond();
  const ref = u.reference;
  const div = tokenLive ? u.divergence : null;
  const closeRef = ref?.isClose ?? false;
  const reasonCode = u.unavailable ?? (!tokenLive && ref ? 'no_token_price' : null);
  const reason = reasonCode ? UNAVAILABLE_TEXT[reasonCode] : null;
  const sessionText = sessionPhrase(u, now);
  const srcText = ref ? (closeRef ? `Last close · ${etStamp(ref.at)}` : `${ref.sourceLabel} · ${compactAge(ref.at, now)}`) : reasonCode ? SHORT_REASON[reasonCode] : '—';
  const title = [
    u.symbol ? `${u.symbol}${u.name ? ` — ${u.name}` : ''}` : null,
    ref ? `${ref.sourceLabel}: ${formatPrice(ref.price)} at ${new Date(ref.at).toISOString().slice(0, 19).replace('T', ' ')} UTC${ref.sessionDate ? ` (session ${ref.sessionDate})` : ''}` : null,
    ref && !closeRef ? 'IEX is a single US exchange, not the consolidated tape: treat this as a reference, not the official price.' : null,
    closeRef ? 'The exchange is not in a live session: this is the last close, carried over on purpose, not stale live data.' : null,
    div ? `${div.comparison}: ((token ${formatPrice(div.tokenPrice)} / reference ${formatPrice(ref!.price)}) − 1) × 100 = ${formatPct(div.pct)}. A premium is not a sell signal and a discount is not a buy signal.` : null,
    reason,
    u.provenance ? `Mapping: ${u.provenance}` : null,
  ]
    .filter(Boolean)
    .join('\n');
  const divClass = div ? (div.kind === 'premium' ? 'up' : div.kind === 'discount' ? 'down' : 'parity') : 'muted';
  return (
    <dl className={`card-under ${ref ? '' : 'is-empty'}`} title={title}>
      <div>
        <dt>{closeRef ? 'Underlying ref' : 'Underlying'}</dt>
        <dd className="num">{ref ? formatPrice(ref.price) : '—'}</dd>
      </div>
      <div>
        <dt>{closeRef ? 'Token / last close' : 'Token / underlying'}</dt>
        <dd className={`num ${divClass}`}>
          {div ? (
            <>
              {formatPct(div.pct)} <span className="under-kind">{DIVERGENCE_WORD[div.kind]}</span>
            </>
          ) : (
            '—'
          )}
        </dd>
      </div>
      <div>
        <dt>{u.session === 'overnight' ? 'US overnight' : (u.marketLabel ?? 'Market')}</dt>
        <dd className="under-session">{sessionText}</dd>
      </div>
      <div className="under-src">{srcText}</div>
    </dl>
  );
}

/** "OPEN · 10:13 ET" / "PRE-MARKET · 08:12 ET" / "ACTIVE · 22:13 ET" (overnight) / "CLOSED". */
function sessionPhrase(u: UnderlyingView, now: number): string {
  if (!u.session) return '—';
  if (u.session === 'closed') return 'CLOSED';
  const clock = `${localClock(now, 'America/New_York')} ET`;
  if (u.session === 'core') return `OPEN · ${clock}`;
  if (u.session === 'overnight') return `ACTIVE · ${clock}`;
  return `${US_SESSION_LABEL[u.session]} · ${clock}`;
}
