import type { MarketActivityResponse } from '../../shared/api-types';
import { TIMEFRAME_LABEL_SHORT, type Timeframe } from '../../shared/domain';
import type { TypeActivity } from '../../shared/market-activity';
import { useApi } from '../hooks/useApi';
import {
  ATTRIBUTION_TEXT,
  LATE_TAG_TEXT,
  LIMITED_TEXT,
  LIQUIDITY_TEXT,
  NO_POOLS_TEXT,
  pendingText,
  SCOPE_LABEL,
  STALE_TEXT,
  freshnessText,
  partialText,
  WARMING_TEXT,
  coverageText,
  searchedText,
  foldDexes,
  movementReading,
  otherVenues,
  poolsText,
  ppText,
  ratioText,
  shareText,
  trendText,
} from '../lib/activity-text';
import { safeHref } from '../lib/format';
import { useMoney } from '../lib/money';
import { ErrorBanner } from './common';
import { Icon } from './Icon';

/** Refreshed every 15 s while open (the server refreshes an opened asset's pools every 30 s; a request never calls CoinGecko). */
const POLL_MS = 15_000;

const count = (n: number) => n.toLocaleString('en-US');

/** A share as a bar (0–100 %). An inline SVG with presentation attributes only: within the site's strict style-src policy. */
function ShareMeter({ share }: { share: number | null }) {
  const v = share === null || !Number.isFinite(share) ? 0 : Math.round(Math.max(0, Math.min(100, share * 100)) * 10) / 10;
  return (
    <svg className="mact-meter" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <rect className="mact-meter-track" x="0" y="0" width="100" height="4" rx="2" />
      <rect className="mact-meter-fill" x="0" y="0" width={v} height="4" rx="2" />
    </svg>
  );
}

/** The required attribution, linked to the URL the response carries (plain text if that is not an https link). */
function Attribution({ url }: { url: string }) {
  const href = safeHref(url);
  return href ? (
    <a className="mact-attribution" href={href} target="_blank" rel="noopener noreferrer">
      {ATTRIBUTION_TEXT}
    </a>
  ) : (
    <span className="mact-attribution">{ATTRIBUTION_TEXT}</span>
  );
}

/**
 * Market Intelligence (the card's panel; internally "market activity") as received: where the asset trades across the pools CoinGecko indexes for it. The DLMM share
 * movement first (last hour against the 23 hours before it, whatever timeframe is selected), then the selected
 * timeframe by DEX, Meteora by pool type and buying against selling, then how complete and how fresh the figures are.
 * Every amount goes through the display currency; nothing here is flipped or recomputed except the "Other" fold.
 */
export function MarketActivityView({ data, busy = false, failing = false }: { data: MarketActivityResponse; /** A newer answer (another timeframe) is on its way. */ busy?: boolean; /** The last refresh failed: these are the last figures received. */ failing?: boolean }) {
  const money = useMoney();
  if (data.status === 'off') return null;
  const a = data.activity;
  if (data.status === 'pending' || data.status === 'no_pools' || !a) {
    return (
      <div className="mact">
        <div className="mact-panel is-empty">
          <p className="mact-state" role="status">
            {data.status === 'no_pools' ? NO_POOLS_TEXT : pendingText(data.collection, data.generatedAt)}
          </p>
          <p className="mact-foot">
            <span>{SCOPE_LABEL} only</span>
            <Attribution url={data.attribution.url} />
          </p>
        </div>
      </div>
    );
  }
  const tf = TIMEFRAME_LABEL_SHORT[a.timeframe];
  const symbol = data.symbol;
  const m = a.movement;
  const reading = movementReading(m, money.compact);
  const others = otherVenues(m);
  const trend = trendText(m.dlmmVolumeTrend);
  const rows = foldDexes(a.dexes);
  const partial = partialText(a.freshness, tf, money.compact);
  const sided = a.totals.buyUsd + a.totals.sellUsd;
  const types: { key: string; label: string; t: TypeActivity; combined?: boolean }[] = [
    { key: 'dlmm', label: 'DLMM', t: a.meteora.dlmm },
    { key: 'dlmm-pro', label: 'DLMM Pro', t: a.meteora.dlmmPro },
    { key: 'damm-v2', label: 'DAMM v2', t: a.meteora.dammV2 },
  ].filter((x) => x.t.pools > 0);
  // Combined DLMM is the figure the share movement follows: always shown, even without a DLMM pool.
  types.push({ key: 'combined', label: 'Combined DLMM', t: a.meteora.dlmmCombined, combined: true });

  return (
    <div className="mact">
      <section className={`mact-panel${busy ? ' is-busy' : ''}`} aria-label={`${symbol} market intelligence`} aria-busy={busy || undefined}>
        <header className="mact-head">
          <span className="flag mact-scope">{SCOPE_LABEL} only</span>
          <span className="mact-head-note">Pools CoinGecko does not index are not counted.</span>
        </header>
        {data.stale ? (
          <p className="mact-alert mact-stale" role="status">
            <Icon name="warn" size={12} />
            <span>{STALE_TEXT}</span>
          </p>
        ) : null}
        {!data.stale && partial ? (
          <p className="mact-alert mact-limited" role="status">
            <Icon name="clock" size={12} />
            <span>{partial}</span>
          </p>
        ) : null}
        {data.limited && !data.stale && !partial ? (
          <p className="mact-alert mact-limited" role="status">
            <Icon name="clock" size={12} />
            <span>{LIMITED_TEXT}</span>
          </p>
        ) : null}
        {failing ? (
          <p className="mact-alert" role="status">
            <Icon name="warn" size={12} />
            <span>The last refresh failed: these are the last figures received.</span>
          </p>
        ) : null}
        {data.status === 'warming' ? (
          <p className="mact-alert mact-warming" role="status">
            <Icon name="clock" size={12} />
            <span>{WARMING_TEXT}</span>
          </p>
        ) : null}

        {/* a. The headline: combined DLMM share, last hour against the 23 hours before it. */}
        <section className="mact-block mact-move" aria-label="DLMM market share movement">
          <h4 className="mact-cap">
            DLMM market share movement
            <span className={`badge mact-tag tone-${reading.tone}`}>{reading.tag}</span>
          </h4>
          <p className="mact-reading">{reading.text}</p>
          <div className="mact-move-body">
            <dl className="mact-bars" aria-label="DLMM share of covered volume, last hour against the 23 hours before it">
              <div>
                <dt>Last hour</dt>
                <dd>
                  <ShareMeter share={m.lastHour.share} />
                  <span className="num">{m.lastHour.share === null ? 'no trades' : shareText(m.lastHour.share, 2)}</span>
                </dd>
              </div>
              <div>
                <dt>The 23 hours before it</dt>
                <dd>
                  <ShareMeter share={m.prior23h.share} />
                  <span className="num">{m.prior23h.share === null ? 'no trades' : shareText(m.prior23h.share, 2)}</span>
                </dd>
              </div>
            </dl>
            <dl className="mact-stats">
              <div>
                <dt>Change in share</dt>
                <dd className="num">{ppText(m.changePp)}</dd>
              </div>
              <div>
                <dt>DLMM volume · last hour</dt>
                <dd className="num" title={money.note ?? undefined}>
                  {money.compact(m.lastHour.dlmmUsd)}
                </dd>
              </div>
              <div>
                <dt>DLMM hourly average · 23 hours before it</dt>
                <dd className="num" title={money.note ?? undefined}>
                  {money.compact(m.prior23h.dlmmHourlyUsd)}
                </dd>
              </div>
              <div>
                <dt>Last hour ÷ average</dt>
                <dd className="num">
                  {ratioText(m.dlmmVolumeRatio)}
                  {trend ? <span className="mact-sub"> {trend}</span> : null}
                </dd>
              </div>
              <div title={`The covered venues other than DLMM traded ${money.compact(others.lastUsd)} in the last hour against an hourly average of ${money.compact(others.hourlyUsd)} over the 23 hours before it.`}>
                <dt>Other venues · last hour ÷ average</dt>
                <dd className="num">{ratioText(others.ratio)}</dd>
              </div>
            </dl>
          </div>
          <p className="mact-note">
            DLMM here is Meteora DLMM and DLMM Pro combined. Each share is DLMM’s part of the volume in {SCOPE_LABEL}: the last hour against the 23 hours before it, over the same {poolsText(m.pools)}
            {m.excluded > 0 ? ` (${poolsText(m.excluded)} left out of both periods: a figure was missing or inconsistent)` : ''}. The share and the dollar volume are separate readings, and neither depends on the selected timeframe.
          </p>
        </section>

        {/* b. The selected timeframe by DEX. */}
        <section className="mact-block mact-tf" aria-label={`${tf} activity by DEX`}>
          <h4 className="mact-cap">
            By DEX · {tf}
            <span className="mact-cap-sub">
              covered volume {money.compact(a.totals.volume)} · {count(a.tradedPools)} of {poolsText(a.pools)} traded
            </span>
          </h4>
          <div className="mact-table mact-dexes" role="table" aria-label={`${tf} volume, liquidity and trades by DEX`}>
            <div className="mact-row mact-row-head" role="row">
              <span role="columnheader">DEX</span>
              <span role="columnheader" className="num">
                {tf} volume
              </span>
              <span role="columnheader">Share of covered volume</span>
              <span role="columnheader" className="num" title={LIQUIDITY_TEXT}>
                Liquidity
              </span>
              <span role="columnheader" className="num" title={LIQUIDITY_TEXT}>
                Liquidity share
              </span>
              <span role="columnheader" className="num" title={`Transactions buying / selling ${symbol} in the last ${tf}`}>
                Buys / sells
              </span>
            </div>
            {rows.map((r) => (
              <div key={r.key} className={`mact-row${r.folded > 0 ? ' is-other' : ''}`} role="row">
                <span role="rowheader" className="mact-name">
                  {r.label}
                  {r.lateVolume ? (
                    <span className="flag mact-late" title={LATE_TAG_TEXT}>
                      late
                    </span>
                  ) : null}
                  <span className="mact-sub">{poolsText(r.pools)}</span>
                </span>
                <span role="cell" className="num" data-label="Volume">
                  {money.compact(r.volume)}
                </span>
                <span role="cell" className="mact-share" data-label="Share">
                  <ShareMeter share={r.share} />
                  <span className="num">{shareText(r.share)}</span>
                </span>
                <span role="cell" className="num" data-label="Liquidity">
                  {money.compact(r.liquidityUsd)}
                </span>
                <span role="cell" className="num" data-label="Liq. share">
                  {shareText(r.liquidityShare)}
                </span>
                <span role="cell" className="num" data-label="Buys / sells" title={`Buying ${symbol}: ${count(r.buys)} transactions, ${money.compact(r.buyUsd)}. Selling ${symbol}: ${count(r.sells)} transactions, ${money.compact(r.sellUsd)}.`}>
                  {count(r.buys)} / {count(r.sells)}
                </span>
              </div>
            ))}
          </div>
          <p className="mact-note">
            {LIQUIDITY_TEXT}
            {a.missingWindow > 0 ? ` ${poolsText(a.missingWindow)} without a ${tf} figure from CoinGecko ${a.missingWindow === 1 ? 'is' : 'are'} left out of the ${tf} figures.` : ''}
          </p>
        </section>

        <div className="mact-pair">
          {/* c. Meteora by pool type. */}
          <section className="mact-block mact-tf" aria-label={`${tf} Meteora breakdown`}>
            <h4 className="mact-cap">Meteora breakdown · {tf}</h4>
            <div className="mact-table mact-types" role="table" aria-label={`${tf} Meteora volume by pool type`}>
              <div className="mact-row mact-row-head" role="row">
                <span role="columnheader">Pool type</span>
                <span role="columnheader" className="num">
                  {tf} volume
                </span>
                <span role="columnheader">Share of covered volume</span>
              </div>
              {types.map((x) => (
                <div key={x.key} className={`mact-row${x.combined ? ' is-combined' : ''}`} role="row">
                  <span role="rowheader" className="mact-name">
                    {x.label}
                    {x.t.lateVolume ? (
                      <span className="flag mact-late" title={LATE_TAG_TEXT}>
                        late
                      </span>
                    ) : null}
                    <span className="mact-sub">{x.combined ? `DLMM + DLMM Pro · ${x.t.pools > 0 ? poolsText(x.t.pools) : 'no pools'}` : poolsText(x.t.pools)}</span>
                  </span>
                  <span role="cell" className="num" data-label="Volume">
                    {money.compact(x.t.volume)}
                  </span>
                  <span role="cell" className="mact-share" data-label="Share">
                    <ShareMeter share={x.t.share} />
                    <span className="num">{shareText(x.t.share)}</span>
                  </span>
                </div>
              ))}
            </div>
          </section>

          {/* d. Buying against selling the asset (already oriented to the asset by the server). */}
          <section className="mact-block mact-tf" aria-label={`${tf} buy and sell activity`}>
            <h4 className="mact-cap">Buy / sell activity · {tf}</h4>
            <div className="mact-table mact-sides" role="table" aria-label={`${tf} transactions and volume buying and selling ${symbol}`}>
              <div className="mact-row mact-row-head" role="row">
                <span role="columnheader">Side</span>
                <span role="columnheader" className="num">
                  Transactions
                </span>
                <span role="columnheader" className="num">
                  {tf} volume
                </span>
                <span role="columnheader">Share of buy + sell volume</span>
              </div>
              {(
                [
                  ['buy', `Buying ${symbol}`, a.totals.buys, a.totals.buyUsd],
                  ['sell', `Selling ${symbol}`, a.totals.sells, a.totals.sellUsd],
                ] as const
              ).map(([key, label, txns, usd]) => (
                <div key={key} className="mact-row" role="row">
                  <span role="rowheader" className="mact-name">
                    {label}
                  </span>
                  <span role="cell" className="num" data-label="Transactions">
                    {count(txns)}
                  </span>
                  <span role="cell" className="num" data-label="Volume">
                    {money.compact(usd)}
                  </span>
                  <span role="cell" className="mact-share" data-label="Share">
                    <ShareMeter share={sided > 0 ? usd / sided : null} />
                    <span className="num">{shareText(sided > 0 ? usd / sided : null)}</span>
                  </span>
                </div>
              ))}
            </div>
            <p className="mact-note">Counted from {symbol}’s side in every covered pool, including pools where {symbol} is the quote token.</p>
          </section>
        </div>

        {/* e. How complete, how fresh, what scope, whose data. */}
        <footer className="mact-foot">
          {data.coverage ? <span title={`${poolsText(data.coverage.discoveredPools)} of this token were seen trading when CoinGecko was last searched; the largest by 24h volume are tracked. A completeness check, not a market figure.`}>{coverageText(data.coverage)}</span> : null}
          {data.coverage && searchedText(data.coverage.discoveredAt, data.generatedAt) ? <span>{searchedText(data.coverage.discoveredAt, data.generatedAt)}</span> : null}
          {a.asOf ? (
            <span className={data.stale || partial ? 'mact-fresh is-late' : 'mact-fresh'} title="A pool that traded recently is read every 2.5 minutes (every 30 seconds while this panel is open); a pool with no recent trades every 20 minutes.">
              {freshnessText(a.freshness, a.asOf.oldest, data.generatedAt, tf, data.stale)}
            </span>
          ) : null}
          <span>
            Scope: {SCOPE_LABEL} of {symbol} only; none of this enters the LP Score or the pool rows.
          </span>
          <Attribution url={data.attribution.url} />
        </footer>
      </section>
    </div>
  );
}

/** The panel behind the card's "Market Intelligence" button: fetched when opened, refreshed every 15 s while open. */
export function MarketActivityPanel({ mint, timeframe }: { mint: string; timeframe: Timeframe }) {
  const res = useApi<MarketActivityResponse>(`/api/assets/${mint}/activity`, { timeframe }, POLL_MS);
  const data = res.data && res.data.mint === mint ? res.data : null;
  if (res.error && !data) {
    return (
      <div className="mact">
        <ErrorBanner message={res.error} onRetry={res.reload} />
      </div>
    );
  }
  if (!data) {
    return (
      <div className="mact">
        <div className="skeleton block small" />
      </div>
    );
  }
  // After a timeframe change the previous answer stays (labelled with its own timeframe, dimmed) until the new one arrives.
  return <MarketActivityView data={data} busy={data.timeframe !== timeframe} failing={res.failing} />;
}
