/**
 * Underlying Market Intelligence v1 — vocabulary shared by the Worker and the frontend.
 *
 * A tokenized stock trades on Solana around the clock; its underlying trades on a
 * traditional exchange with sessions, holidays and closes. Solume shows the
 * underlying as a labelled REFERENCE (never "the official price"): during US
 * sessions a free IEX quote (one exchange, not the consolidated tape), during the
 * overnight session an indicative overnight quote where the account has it, and
 * while the market is closed the last close with its session date. Token /
 * underlying divergence is observational: a premium is not a sell signal and a
 * discount is not a buy signal; nothing here feeds the LP Score.
 */

export const UNDERLYING_TYPES = ['equity', 'etf', 'commodity', 'private', 'fund', 'none'] as const;
export type UnderlyingType = (typeof UNDERLYING_TYPES)[number];

/** US equity sessions as Solume distinguishes them (America/New_York, via the Alpaca calendar). */
export const US_SESSIONS = ['overnight', 'pre_market', 'core', 'after_hours', 'closed'] as const;
export type UsSession = (typeof US_SESSIONS)[number];

export const US_SESSION_LABEL: Record<UsSession, string> = {
  overnight: 'OVERNIGHT',
  pre_market: 'PRE-MARKET',
  core: 'CORE',
  after_hours: 'AFTER-HOURS',
  closed: 'CLOSED',
};

/** How the reference price was obtained. */
export type ReferenceKind = 'quote_mid' | 'trade' | 'minute_bar' | 'delayed_sip_quote' | 'overnight_quote' | 'last_close';
export type ReferenceFeed = 'iex' | 'delayed_sip' | 'overnight' | 'sip_daily' | 'iex_daily';

/** Reasons a reference or divergence is withheld (short codes; the UI explains them). */
export type UnderlyingUnavailable =
  | 'private'
  | 'unsupported'
  | 'not_configured'
  | 'provider_unavailable'
  | 'no_data'
  | 'stale_quote'
  | 'invalid_quote'
  | 'not_listed'
  | 'symbol_unverified'
  | 'corporate_action'
  | 'price_jump'
  | 'no_token_price';

export interface UnderlyingReferenceView {
  price: number;
  /** When the reference was observed (quote / trade / bar time; the session close for a last close). */
  at: number;
  kind: ReferenceKind;
  feed: ReferenceFeed;
  /** "IEX reference" | "SIP · 15 min delayed" | "Overnight indicative" | "Last close". */
  sourceLabel: string;
  /** Trading date (YYYY-MM-DD, America/New_York) the reference belongs to. */
  sessionDate: string | null;
  /** True for a close carried over while the market is not in a live session. */
  isClose: boolean;
}

export type DivergenceKind = 'premium' | 'discount' | 'parity';

export interface DivergenceView {
  /** ((tokenPrice / referencePrice) − 1) × 100. */
  pct: number;
  kind: DivergenceKind;
  /** "TOKEN / UNDERLYING" during a live session, "TOKEN / LAST CLOSE" against a carried-over close. */
  comparison: 'TOKEN / UNDERLYING' | 'TOKEN / LAST CLOSE';
  /** Token price used (live Jupiter headline) and when it was fetched. */
  tokenPrice: number;
  tokenAt: number;
}

export interface UnderlyingView {
  /** Underlying ticker (provider symbol) or null when nothing listed is tracked. */
  symbol: string | null;
  name: string | null;
  type: UnderlyingType;
  /** Market identifier code (MIC) when known: XNAS, XNYS, ARCX; "US" when the listing venue is not known. */
  market: string | null;
  /** "NASDAQ", "NYSE", "NYSE ARCA", "US". */
  marketLabel: string | null;
  currency: 'USD' | null;
  /** Current US session for a priced underlying; null when not priced. */
  session: UsSession | null;
  /** "NASDAQ · CORE", "US OVERNIGHT · ACTIVE", "NASDAQ · CLOSED". */
  sessionLabel: string | null;
  /** Trading date of the current / most recent US session (YYYY-MM-DD, America/New_York). */
  sessionDate: string | null;
  reference: UnderlyingReferenceView | null;
  divergence: DivergenceView | null;
  /** Why there is no reference / divergence; null when both are present. */
  unavailable: UnderlyingUnavailable | null;
  /** Where the mapping came from (issuer metadata), for transparency. */
  provenance: string | null;
}

/** The five markets of the status strip. */
export const TRACKED_MARKETS = ['XNYS', 'XLON', 'XETR', 'XJPX', 'XHKG'] as const;
export type TrackedMarketId = (typeof TRACKED_MARKETS)[number];

export type MarketPhase = 'open' | 'closed' | 'pre_market' | 'after_hours' | 'overnight' | 'lunch' | 'unknown';

export interface MarketStatusView {
  id: TrackedMarketId;
  city: string;
  exchange: string;
  timeZone: string;
  phase: MarketPhase;
  /** "OPEN", "CLOSED", "PRE-MARKET", "AFTER-HOURS", "OVERNIGHT", "LUNCH", "—". */
  phaseLabel: string;
  /** Holiday / early-close note for the current local date, when any. */
  note: string | null;
  /** When the phase next changes (epoch ms); null when unknown. */
  nextChangeAt: number | null;
  /** alpaca = Alpaca trading calendar; calendar = Solume's embedded exchange calendar. */
  source: 'alpaca' | 'calendar' | 'none';
}

export interface MarketStatusResponse {
  generatedAt: number;
  markets: MarketStatusView[];
  /** US session detail (the one that drives underlying references). */
  us: { session: UsSession; label: string; date: string; source: 'alpaca' | 'none' } | null;
}

// ---- Pure helpers -----------------------------------------------------------------

/** Token / underlying divergence in percent: ((token / underlying) − 1) × 100. */
export function divergencePct(tokenPrice: number, underlyingPrice: number): number | null {
  if (!Number.isFinite(tokenPrice) || !Number.isFinite(underlyingPrice) || tokenPrice <= 0 || underlyingPrice <= 0) return null;
  return (tokenPrice / underlyingPrice - 1) * 100;
}

/** Premium when the displayed value is positive, discount when negative, parity when it reads 0.00%. */
export function divergenceKind(pct: number): DivergenceKind {
  const rounded = Math.round(pct * 100) / 100;
  if (rounded > 0) return 'premium';
  if (rounded < 0) return 'discount';
  return 'parity';
}

export const MARKET_LABELS: Record<string, string> = {
  XNAS: 'NASDAQ',
  XNYS: 'NYSE',
  ARCX: 'NYSE ARCA',
  BATS: 'CBOE BZX',
  XASE: 'NYSE AMERICAN',
  US: 'US',
};

export function marketLabel(mic: string | null): string {
  return (mic && MARKET_LABELS[mic]) || MARKET_LABELS['US']!;
}

/** "NASDAQ · CORE" / "US OVERNIGHT · ACTIVE" / "NASDAQ · CLOSED". */
export function sessionLabel(session: UsSession, market: string | null): string {
  if (session === 'overnight') return 'US OVERNIGHT · ACTIVE';
  return `${marketLabel(market)} · ${US_SESSION_LABEL[session]}`;
}

export const REFERENCE_SOURCE_LABEL: Record<ReferenceKind, string> = {
  quote_mid: 'IEX reference',
  trade: 'IEX reference',
  minute_bar: 'IEX reference',
  delayed_sip_quote: 'SIP · 15 min delayed',
  overnight_quote: 'Overnight indicative',
  last_close: 'Last close',
};

/** Short, honest wording for a withheld reference. */
export const UNAVAILABLE_TEXT: Record<UnderlyingUnavailable, string> = {
  private: 'Private / pre-IPO: no listed underlying, so no reference price',
  unsupported: 'No supported underlying reference in v1 (US-listed equities and ETFs only)',
  not_configured: 'Underlying market data is not configured',
  provider_unavailable: 'Underlying market data provider unavailable',
  no_data: 'No underlying market data received for this symbol',
  stale_quote: 'No current underlying quote in this session (the last value is too old to show as live)',
  invalid_quote: 'The underlying quote failed Solume’s data-quality checks',
  not_listed: 'Symbol is not an active US-listed equity at the data provider',
  symbol_unverified: 'Could not verify that the provider symbol matches this asset’s underlying',
  corporate_action: 'Corporate action in effect (split): divergence withheld until a safe comparison is possible',
  price_jump: 'The underlying moved implausibly versus its previous close: divergence withheld pending verification',
  no_token_price: 'No live token price to compare',
};
