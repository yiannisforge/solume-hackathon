# Desktop and mobile audit, first-time visitor and judge view

11 December 2026, preview at version `b1149b01` (commit `b231bf3`). Headless Chromium, 1440x900 desktop and an
iPhone 14 profile (390 px wide). Observation only: nothing here has been changed. Token logos could not be judged
(their hosts are not reachable from the audit machine; the initials fallback rendered correctly).

## What works

- First paint in under a second; skeleton cards while the list loads; first real card in 1.1-2.4 s.
- "Powered by CoinGecko API" is the first source named, and Market Intelligence carries the CoinGecko mark.
- Live indicator, market-hours tile and world clocks make the page feel alive without interaction.
- Filters, sort, quote and currency controls all open and respond; no page errors, no horizontal page overflow.
- The About page is thorough and honest about sources, coverage and limits.

## Findings, by impact

### High

1. **The first card is the weakest one.** With the default sort (1H token volume) the top asset was PST: $2.19m
   token volume, but pool volume $0, liquidity $1,262, LP Score 0, "Underlying pricing not available", three dashes
   in the header. A judge's first impression is an almost empty card, and the headline "1H token volume $6.03m" is
   more than a third PST. The second card (ANT) shows everything the product does.
2. **Nothing on the main page says what the product tells me.** The hero line is generic ("Explore tokenised
   stocks, live liquidity and market data on Meteora"). The two ideas that make Solume distinctive, premium or
   discount against the real stock and the LP Score, are not named above the list, and LP Score is explained only
   in About. Labels such as SAMPLED, THIN, DLMM and "TOKEN / DELAYED 0.00% PARITY" appear with no first-use hint.
3. **Mobile: fixed bars cover about 30 % of the screen and are see-through.** The three-row control bar stays
   pinned (about 145 of 664 px) and the floating navigation another 55 px; card text scrolls visibly behind both
   and collides with their labels. The same bleed-through shows on desktop when the control bar is pinned.
4. **Mobile: the first asset starts below the first screen.** Hero, source logos, four stat tiles, three control
   rows and the clock ticker come first (about 575 px before the first card).
5. **Market Intelligence opens out of sight on desktop.** On a 900 px screen, pressing the button on the second
   card expands the panel below the fold with no scroll or movement; it looks as if nothing happened. This is the
   CoinGecko-specific feature a judge is most likely to try.

### Medium

6. **Mobile layout bug.** In a pool row marked THIN, the LP Score value "0" overlaps the "VOL/TVL" label.
7. **Mobile: the verification table is cut off on the right** (the reference column runs off the card).
8. **Search with no match leaves a blank page.** Stat tiles drop to "ASSETS 0" and no message appears in view.
9. **"via Jupiter" on the price of prominent assets.** About a third to a half of assets are Jupiter-priced at
   any time (ANT was, on mobile). In a CoinGecko-judged event the reason is worth one visible phrase, not only a
   tooltip.
10. **Small text and targets on mobile.** Most text is 10-13 px, and about 360 of 400 links and buttons are under
    32 px in one dimension (the link icons in every pool row especially).
11. **List latency.** 1.6 s median per list answer; fine on first load because of the skeleton, noticeable on every
    timeframe, sort or filter change. See the performance entry in COINGECKO_BUDGET_REVIEW.md section 10.

### Low

12. **54-71 buttons have no accessible name** (icon-only buttons in pool rows).
13. **Support ("buy me a coffee") sits in the main navigation** next to Markets and About; for judging week a
    "How it works" or demo link would use that slot better.
14. **Stat tile wording.** "ASSETS 122 / all tracked pools" and "LIVE NOW 122 of 122 assets refreshed" say nearly
    the same thing; one could carry tracked pools or liquidity instead.
15. **The world-clock ticker on mobile** scrolls with the first city label cut off at the left edge.

## Suggested order (not started; each needs approval)

1. Default view that leads with assets that have pool activity (1, 4).
2. One line of plain explanation and first-use hints for the key terms (2).
3. Opaque, shorter pinned bars on mobile; scroll the opened panel into view (3, 5).
4. The two mobile layout bugs and the empty search state (6, 7, 8).
5. Visible reason for Jupiter pricing; larger targets; accessible names (9, 10, 12).
