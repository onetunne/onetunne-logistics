# Крок S2 — звіт виконавця (WP8)

WP8 HAND-OFF (Engineer 1, branch claude/stage-6-finance-analytics, no commits)

WP8 is complete. Every targeted test passes on PGlite and on PostgreSQL 16, except 4 tests owned by other packages that still expect the old WP8 stub (listed under REQUESTS). The PostgreSQL performance test passes with 20,000 orders and 217,969 entries. All 18 mutation checks were killed.

FILES
- New: app/modules/finance-analytics/{pnl-part.ts, metrics.ts, params.ts, views.ts} (pure); {rate-book, pnl, orders, sales, forecast, operations, dashboard}.server.ts; report-data.server.ts (replaces the WP0 stub).
- New: app/components/finance-analytics/{ui.tsx, pnl-table.tsx}.
- Pages: app/pages/finance.tsx, finance-pnl.tsx, analytics.tsx. app/pages/dashboard.tsx (widget; rebuilt from HEAD, about 61 lines changed).
- i18n (uk + en): app/i18n/messages/finance-dashboard.ts, analytics.ts.
- Tests: tests/stage6/analytics/{journal-fixture.ts, render.ts, golden-g14-g16, month-close-flow, parity-i5, parity-sales, forecast-g17, access-i11, pages, operations-db, comparisons-rankings, perf-pg}.test.ts. tests/pages/dashboard-stage5.test.ts updated.
- CROSS-PACKAGE FIX (WP5), app/modules/shipping-costs/stats.server.ts, one line before `const window = rateWindowOf(all, [currency]);`:
  `all.push({ currency: settings.shippingVariance.currency, fxOn: input.to });`
  - Why: the variance threshold is converted at `input.to`, which was outside the loaded rate window, so statistics in a currency other than the threshold's threw RangeError. This broke closing a month with an EUR snapshot.
  - Regression test: month-close-flow.test.ts; 5 of its tests fail without the fix.
- No changes to contracts.ts, schema or migrations. WP8 only reads; it writes no tables.

PUBLIC API
All services below call `requireFinance(ctx,"view")` first. `ctx` is `AnalyticsCtx = Pick<ServiceContext,"db"|"actor"|"mode"|"now">`.
- `loadPnlRange(ctx,{from,to,currency?,granularity?}) → PnlRange {total: PnlPart, months: PnlMonthSource[], buckets, profitLabel, monthStatuses, ratesUsed, staleRates, includesTestOrders}`. Closed months come from snapshots; open months are live.
- `loadLivePnlTotal(ctx,{from,to,currency}) → PnlPart`, live only.
- `loadPnlLineEntries(ctx,{from,to,currency,line}) → {entries ≤200, total, categories}`.
- `loadPeriodOrders(ctx,{from,to,currency}) → {groups, averageCheck, averageOrderProfit, countries, ratesUsed}`.
- `loadProductRanking(ctx,{from,to,currency,by?,top?,showIncomplete?,withAllocation?}) → {rows, others, hidden, unallocatedCosts, unconvertedOrders, labels, models, colors, collections, ratesUsed}`.
- `loadPartnerSummary(ctx,{from,to,currency})`.
- `loadSalesDynamics(ctx,{from,to,granularity,currency})`.
- `loadPaidNotShipped(ctx,{currency})`.
- `loadFinanceForecast(ctx,{currency,asOf}) → {inputs, result, window, unconverted}`.
- `loadLogistics(ctx,{from,to,currency})`.
- `loadAutomationStats(ctx,{from,to})`.
- `loadFinanceDashboard(ctx,{period: AnalyticsPeriod, currency?})`.
- `loadHomeFinanceWidget(ctx)`.
- `buildRateBook(ctx,target,pairs)`.
- `buildReportData: BuildReportData` (contracts signature) → `{data: ReportData, ratesUsed}`. The output is deterministic, and its rows use P&L lines plus machine rows prefixed `x:`.
- Pure helpers: `summarizePart`, `partToRows`/`partFromRows`, `withCounts`, `addParts`, `parseSnapshotData`, `analyticsPeriodOf`, `forecastNextMonth`, `productRanking`, `compareValues`, `deltaOf`.
- Internal (not exported): `livePnl`, `loadForecastRows`, `openDiscrepanciesOfPeriod`.

WHAT LATER PACKAGES MUST DO
- WP10 (reports and export):
  - Call `buildReportData` for report and snapshot data, and `loadPnlRange` / `loadPeriodOrders` / `loadProductRanking` for tables.
  - Show `limitations` codes: daily_rows_omitted, test_orders_included, fallback_rates, unconverted_entries, live_not_snapshot:<month>, orders_of_period_live, no_app_shipments, delivery_terms_app_shipments_only.
  - Settings: ROUND0_STUBS can drop finance and finance-pnl.
- WP11b: closing a month uses the real `buildReportData` through WP6 `closeMonth`; no extra call is needed.
- WP12b (E2E): stable data-testids are:
  - Finance page: dashboard-kpis, dashboard-kpis-secondary, dashboard-pnl, dashboard-attention, plus `data-marker` on each tile.
  - P&L page: pnl, pnl-table (desktop), pnl-list (mobile), pnl-profit-summary, section#entries.
  - Analytics: analytics-tab-<profit|products|countries|sales|returns|delivery|forecast|compare>, automation.
  - Home widget: home-finance, with KPI tiles home-turnover and home-profit.
  - Behaviour to assert: staff get 403 on /finance and /finance/pnl, /analytics redirects to /warehouse/analytics (403 without warehouse.view), and staff get `finance: null` on the home page.

DEVIATIONS (also appended to docs/stage6-design.md §21.5 «Відхилення кроку S2 (WP8)», with rows in §20.2 and §20.3)
1. Order counts for a live range spanning several months are distinct over the whole range. Closed months keep their snapshot counts, which are summed, as the model's rangeReport does.
2. Orders with any entry lacking a rate are excluded from averages, rankings, countries and partners, and counted separately.
3. "Не розподілено" for countries is the whole "period" column. Average shipping is shown as a positive cost.
4. Ranking by product is the sum of variant allocations. Averages are rounded to the currency's minor unit.
5. The line-level "cost known" check looks entries up through order_id. There is no index on order_line_item_id; this cut the yearly ranking from 69 s to 1.7 s.
6. Forecast:
   - "Entered for target" means entries from expenses whose service period covers the whole target month.
   - "Confirmed none" requires `none_this_month` in all 3 months.
   - History days count from the first recognised order.
   - For past-period reports, `asOf` is the day after the period ends.
7. Sales dynamics always use the payment date for rates. Test orders are included only with `includeTestOrders`.
8. ReportData daily rows are compact and only for periods of at most 366 days. `openDiscrepancies` covers the period; `unknownCostUnitsOnHand` is at period end.
9. Expanding a P&L line to entries always reads the journal live. The "Compare" tab shows "Немає даних" when both periods are empty.

TEST RESULTS
- PGlite, tests/stage6/analytics: 9 files passed, 1 skipped (the PG-only perf test); 88 tests passed, 2 skipped.
- PGlite, all of tests/stage6 + tests/pages: 1873 passed, 4 failed (see REQUESTS), 41 skipped. This run was before the final LINE_OK fix and the I5 generator extension; tests/stage6/analytics was re-run afterwards (88 passed).
- PostgreSQL 16, final run (analytics, dashboard, core, periods, shipping): 543 passed, 4 failed (the same 4).
- tsc: clean.
- Build: `flock <tmp> npm run build` succeeded.

PERFORMANCE (PostgreSQL 16 local, 20,000 orders, 217,969 entries)

| Measurement | Time | Queries |
|---|---|---|
| Dashboard, month | 657 ms | 46 |
| Dashboard, year | 4.3 s | 39 |
| Dashboard, year in EUR | 4.9 s | 39 |
| Home widget | 142 ms | 9 |
| P&L year by week | 1.9 s | 8 |
| Orders of period, year | 2.1 s | 5 |
| Ranking with allocation, year | 1.7 s | 9 |
| Sales dynamics, year by day | 141 ms | 3 |
| Forecast | 246 ms | 8 |
| buildReportData (one month) | 1.0 s | 73 |

The number of queries does not grow with the number of orders (no N+1).

MUTATION CHECKS (all killed)
"—" rule; 90 % threshold; forecasts of incomplete orders counted; allocation weights; snapshots ignored; WP5 fix removed; orders without a rate kept in averages; estimate counted as fact; distinct counts removed; LINE_OK line branch removed; forecast 80 %→75 %; forecast profit despite a missing category; entered-for-target ignored; `requireFinance` removed; widget served to staff; unconverted-orders counter zeroed.
The first "snapshot ignored" mutant was ineffective (snapshot parts were still used), so it was replaced with one that is killed.

VISUAL CHECK
- Built demo on a free port with a temporary data dir, Playwright chromium.
- 192 renders: widths 1280 / 1024 / 820 / 390 / 375 / 320, light and dark, uk and en, owner and staff.
- Owner: all 200, no horizontal page overflow, no JS errors, all SVG charts labelled.
- Staff: /finance and /finance/pnl → 403, analytics → warehouse analytics, no widget on the home page.
- Cyrillic on English pages is only demo product names (data).
- Server stopped and temp data deleted.

KNOWN LIMITATIONS
- On a phone, the "Profit" tab for 30 days is a long list of buckets; the week view is shorter.
- A yearly dashboard on 20,000 orders takes about 4.4 s.
- Nothing has been checked against a real Shopify store, NBU or Nova Post.

REQUESTS
1. tests/stage6/core/hooks-jobs.test.ts (~l.191) still expects `buildReportData` to be notImplemented. Update to the real behaviour.
2. tests/stage6/periods/periods-db.test.ts:
   - "closing with the WP8 stub buildReportData is refused (501)" now closes the month successfully.
   - As a result, the next test, "packaging total confirmation…", sees a closed 2026-09 and fails with `finance.error.monthClosed`. Reopen after closing, or use another month.
3. tests/stage6/periods/page.test.ts:119 expects notImplemented on the close action.
4. WP2: optional index on finance_entries.order_line_item_id / inventory_valuations.order_line_item_id (not needed now).
5. Not deleted (not mine): empty dirs tests/_verify_r5 and tests/_verify_r6.
