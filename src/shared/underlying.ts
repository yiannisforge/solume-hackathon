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
  | 'no_token_price'
  /** The token price is past its scheduled freshness: no current comparison is possible. */
  | 'stale_token_price'
  /** The token price and a live underlying reference were observed more than DIVERGENCE_MAX_GAP_MS apart. */
  | 'unaligned_times';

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

/**
 * What the token price is compared with: a live reference observed within DIVERGENCE_MAX_GAP_MS of the token price;
 * a delayed one (SIP, 15 minutes behind by construction: shown, never graded with live risk bands); or the last
 * close while the exchange is not in a live session (weekends and holidays included).
 */
export type DivergenceBasis = 'live' | 'delayed' | 'close';

export interface DivergenceView {
  /** ((tokenPrice / referencePrice) − 1) × 100. */
  pct: number;
  kind: DivergenceKind;
  /** "TOKEN / UNDERLYING" (live), "TOKEN / DELAYED UNDERLYING" (15-min delayed SIP), "TOKEN / LAST CLOSE" (closed market). */
  comparison: 'TOKEN / UNDERLYING' | 'TOKEN / DELAYED UNDERLYING' | 'TOKEN / LAST CLOSE';
  /** Absent in responses of earlier versions (read as live / close from `comparison`). */
  basis?: DivergenceBasis;
  /** Token price used (live headline) and when it was fetched. */
  tokenPrice: number;
  tokenAt: number;
  /** When the reference it was compared with was observed (same as reference.at). */
  referenceAt?: number;
}

/** A live comparison needs the token price and the reference observed at most this far apart. */
export const DIVERGENCE_MAX_GAP_MS = 5 * 60_000;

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
  unsupported: 'Underlying pricing not available: Solume prices US-listed equities and ETFs only',
  not_configured: 'Underlying reference unavailable: no market-data source is connected',
  provider_unavailable: 'Underlying market data provider unavailable',
  no_data: 'No underlying market data received for this symbol',
  stale_quote: 'No current underlying quote in this session (the last value is too old to show as live)',
  invalid_quote: 'The underlying quote failed Solume’s data-quality checks',
  not_listed: 'Symbol is not an active US-listed equity at the data provider',
  symbol_unverified: 'Could not verify that the provider symbol matches this asset’s underlying',
  corporate_action: 'Corporate action in effect (split): divergence withheld until a safe comparison is possible',
  price_jump: 'The underlying moved implausibly versus its previous close: divergence withheld pending verification',
  no_token_price: 'No live token price to compare',
  stale_token_price: 'The token price is not current (its scheduled refresh is overdue): no premium or discount is shown until it is',
  unaligned_times: 'The token price and the underlying reference were observed more than 5 minutes apart: comparing them would not describe one moment',
};

// ---- Divergence-risk classification (provisional heuristics) -----------------------------
//
// Observational only: nothing here feeds the LP Score, Vol/TVL, sorts or rankings. The thresholds are
// deliberately conservative STARTING heuristics, not statistically derived Solume thresholds; they are
// meant to be refined with the accumulated 5-minute research snapshots. Direction never matters: +X %
// and −X % carry the same severity. A gap against a live reference and a gap against a carried-over
// close are classified differently, because a closed market's last close is intentionally stale and
// a gap against it may simply be information released while the market was closed.

export type DivergenceRiskLevel = 'none' | 'noticeable' | 'elevated' | 'high' | 'extreme';
export type DivergenceRiskTone = 'muted' | 'amber' | 'orange' | 'red';

export interface DivergenceRisk {
  level: DivergenceRiskLevel;
  /** Badge text (null for level none). */
  label: string | null;
  tone: DivergenceRiskTone;
  /** live = a current reference for the session; delayed = a 15-minute-delayed reference (never graded); close = the last close while the market is closed. */
  basis: DivergenceBasis;
  /** Absolute divergence in percent. */
  magnitude: number;
}

/** Live / current reference: absolute divergence bands in percent (lower bound inclusive). */
export const LIVE_RISK_BANDS: { from: number; level: DivergenceRiskLevel; label: string | null; tone: DivergenceRiskTone }[] = [
  { from: 4, level: 'extreme', label: 'EXTREME DIVERGENCE', tone: 'red' },
  { from: 2, level: 'high', label: 'HIGH CONVERGENCE RISK', tone: 'orange' },
  { from: 1, level: 'elevated', label: 'ELEVATED CONVERGENCE RISK', tone: 'amber' },
  { from: 0.5, level: 'noticeable', label: 'NOTICEABLE DIVERGENCE', tone: 'muted' },
  { from: 0, level: 'none', label: null, tone: 'muted' },
];

/** Last-close reference: wider bands, and "repricing" rather than "convergence" wording (the underlying may gap). */
export const CLOSE_RISK_BANDS: { from: number; level: DivergenceRiskLevel; label: string | null; tone: DivergenceRiskTone }[] = [
  { from: 4, level: 'high', label: 'HIGH REPRICING RISK', tone: 'orange' },
  { from: 2, level: 'elevated', label: 'ELEVATED REPRICING RISK', tone: 'amber' },
  { from: 1, level: 'noticeable', label: 'NOTICEABLE DIVERGENCE', tone: 'muted' },
  { from: 0, level: 'none', label: null, tone: 'muted' },
];

/**
 * Classify a divergence by its ABSOLUTE size and the kind of reference it was measured against. A delayed reference is
 * never graded: a gap against a price 15 minutes old says nothing about current convergence risk.
 */
export function divergenceRisk(pct: number, basis: DivergenceBasis | boolean): DivergenceRisk {
  const b: DivergenceBasis = basis === true ? 'close' : basis === false ? 'live' : basis;
  const magnitude = Math.abs(pct);
  if (b === 'delayed') return { level: 'none', label: null, tone: 'muted', basis: b, magnitude };
  const bands = b === 'close' ? CLOSE_RISK_BANDS : LIVE_RISK_BANDS;
  const band = bands.find((x) => magnitude >= x.from) ?? bands[bands.length - 1]!;
  return { level: band.level, label: band.label, tone: band.tone, basis: b, magnitude };
}

/** The basis of a divergence (responses of earlier versions carry no `basis`). */
export function divergenceBasis(d: Pick<DivergenceView, 'basis' | 'comparison'>): DivergenceBasis {
  return d.basis ?? (d.comparison === 'TOKEN / LAST CLOSE' ? 'close' : d.comparison === 'TOKEN / DELAYED UNDERLYING' ? 'delayed' : 'live');
}

export const DIVERGENCE_TOOLTIP = {
  live: 'Premium means the token is trading above the underlying reference price. Discount means it is trading below. This does not predict which price will move — the token, the underlying, or both may adjust as prices converge.',
  delayed:
    'Premium means the token is trading above the underlying reference price. Discount means it is trading below. The reference here is a SIP quote delayed by 15 minutes, so the gap compares the current token price with the underlying as it was 15 minutes ago: shown for context, without a convergence-risk grade.',
  close:
    'Premium means the token is trading above the underlying reference price. Discount means it is trading below. This does not predict which price will move — the token, the underlying, or both may adjust as prices converge. When the underlying market is closed, the comparison uses its last available closing price. New information may cause the underlying itself to move when trading resumes.',
} as const;

export const RISK_TOOLTIP = {
  live: 'The token is trading materially away from its current underlying reference. Larger gaps may increase the risk of rapid repricing as arbitrage and price discovery bring the markets back into alignment. This does not predict the direction of the next move.',
  close:
    'The token is trading materially away from the underlying asset’s last close. Because the underlying market is closed, the gap may reflect new information, thin on-chain liquidity or temporary dislocation. The token, underlying, or both may move when broader price discovery resumes.',
} as const;
