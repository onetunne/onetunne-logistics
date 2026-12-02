I1 hand-off (code integration of cross-package REQUESTS): S5, R2-01 completeness, P5b REQUEST 1, P3b REQUEST 3

All three tasks are done. Each behaviour fix has a regression test, and I proved each test fails without the fix: revert, run, restore, then `sha256sum -c` OK. tsc is clean, the PGlite and PostgreSQL suites pass, the build passes, and the finance dashboard query budget is unchanged. I touched only my own files. I ran no git commands that change the tree.

## Files

**Modified**
- `/home/user/onetunne-logistics/app/modules/finance-analytics/pnl.server.ts`
- `/home/user/onetunne-logistics/app/modules/finance-analytics/sales.server.ts`
- `/home/user/onetunne-logistics/app/modules/finance-reports/export-datasets.server.ts` (only `ordersTable`'s `paymentDateSql` and one import; P4a's earlier uncommitted changes in this file are untouched)
- `/home/user/onetunne-logistics/app/modules/partners/performance.server.ts`
- `/home/user/onetunne-logistics/app/pages/finance-periods.tsx`
- `/home/user/onetunne-logistics/app/i18n/messages/finance-expenses.ts` (2 keys, uk + en)
- `/home/user/onetunne-logistics/tests/stage6/analytics/perf-pg.test.ts` (1 new test plus header text; existing tests unchanged)

**Created**
- `/home/user/onetunne-logistics/tests/stage6/s5-integration/test-transactions-parity.test.ts` (12 tests)
- `/home/user/onetunne-logistics/tests/stage6/s5-integration/periods-rates-link.test.ts` (5 tests)

**Not modified:** `tests/stage6/reference/model/dynamics.ts`. It already takes `includeTestOrders`, so parity needed no change.

**Final sha256**
- `pnl.server.ts` 2eff7a70…67b9
- `sales.server.ts` 00d6a683…ba28
- `export-datasets.server.ts` 4c98395d…c73f
- `performance.server.ts` 89c15d14…03be
- `finance-periods.tsx` af3f1147…4c72
- `finance-expenses.ts` fa726424…f129
- `perf-pg.test.ts` 20570125…a346

## Fixes, regression tests and mutation proof

### 1. R2-01 completeness: one shared rule for test transactions in report SQL
I replaced every remaining `t.status = 'SUCCESS' and not t.test` that I own with P3a's shared rule from `app/modules/order-finance/counted-transactions.ts`. There is no second formula.

- **`pnl.server.ts`, `sqlPaymentDate(orderIdExpr, placedAtExpr, tests?)`**
  - New optional third argument `PaymentDateTestRule = { orderTest: SQL; includeTestOrders: boolean }`. The body now calls `sqlCountedTransaction("t", tests.orderTest, tests.includeTestOrders)`.
  - Without the third argument it behaves as before (non-test transactions only), so `orders.server.ts` (not mine) still compiles. See REQUESTS 1.
  - `livePnl` / `loadForecastRows` now take `{ policy, includeTestOrders }` via `liveFxOf(settings)`, from settings each service already loaded. That covers the forecast FX date in `loadPnlRange` and `loadLivePnlTotal`, so also `buildReportData` and the dashboard.
- **`sales.server.ts`**
  - `loadSalesDynamics` passes the rule to `sqlPaymentDate`.
  - `loadPaidNotShipped` passes it to both the payment-date column and the "paid" `exists`, which now uses `sqlCountedTransaction("t", sql\`o.shopify_test\`, includeTest)`.
- **`export-datasets.server.ts` `ordersTable`:** `paymentDateSql` is now `sqlPaymentDate(f2.order_id, o2.placed_at, {orderTest: o2.shopify_test, includeTestOrders: settings.includeTestOrders})`, using the settings already read there.
- **`performance.server.ts`:** selects `orders.shopifyTest`, reads settings once (the same call as before, now also used for `includeTestOrders`), and calls `paymentDateOf(txs, placedAt, testTransactionsCounted(o.shopifyTest, settings.includeTestOrders))`.

**Query budget (PostgreSQL perf seed of 20 000 orders and 217 969 entries, after the change):** unchanged.
- Dashboard «Цей місяць»: 71 queries, 655 ms.
- «Цей рік»: 64 queries, 2380 ms.
- Year in EUR: 64 queries, 2726 ms.
- `buildReportData` for October: 73 queries, 1067 ms.
- Others: home widget 9; P&L year by week 8; orders of period 5; product ranking 9; sales dynamics 3; forecast 8; periods page 19.

The setting is never read in a new round trip.

**Regression test:** `tests/stage6/s5-integration/test-transactions-parity.test.ts`, 12 tests, setting on and off.
- **Setup (G-style):**
  - Facts come from GoldenOrder; the journal comes from the real `syncOrderFinance`; the services are the real ones.
  - The expected values come from the independent model: `postOrder` → `journalFrom` → `pnlReport` / `orderCard`, plus `salesDynamics` / `paidNotShipped` with `includeTestOrders`.
  - EUR rate is 48,00 on 01.10 and 48,50 on 05.10. Orders are placed 03.10 and paid 05.10, so the two rules give different numbers.
- **Orders:**
  - T: test order, test Bogus SALE, no fee row, 2 % rule (fee forecast −1,39), with a partner.
  - R: regular order with a stray test SALE on 04.10 before the real SALE on 05.10, with a partner.
  - U: test order, open, paid by a test SALE.
  - V: regular order, open, with only a test transaction.
- **What is compared:**
  - P&L live UAH: fact, «≈ Прогноз», turnover, NR, orders, preliminary. A non-vacuity check confirms that the placed date would give a different forecast.
  - «Динаміка продажів»: buckets equal the model; 11 300,40 with the setting on.
  - «Оплачено, ще не відвантажено»: 1 order, 2 832,40 with the setting on; 0 with it off. V is never counted.
  - Export «Замовлення» profit: equals the model `orderCard`, the WP4 card and `listOrderFinance`.
  - «Ефективність партнера» `forecast.profitAfter`: equals the model card.

**Mutation proof**
- All four app files reverted: 5 tests fail (P&L, dynamics, paid-not-shipped, export, partner).
- Only `pnl.server.ts` reverted: 4 fail (P&L, dynamics, paid-not-shipped, export).
- Only `sales.server.ts` reverted: 2 fail.
- Only `export-datasets.server.ts` reverted: 1 fails (export).
- Only `performance.server.ts` reverted: 1 fails (partner).
- Over-inclusive mutation (orderTest forced to `true`, so test transactions would count in regular orders): 4 fail. The R and V guards work.

### 2. P5b REQUEST 1: `listOrderFinance` budgets in `perf-pg.test.ts`
- New test: 30 days in UAH (22.10–20.11) must take < 3 s, and a year in EUR < 30 s.
- Query counts must be equal for both ranges and ≤ 5.
- Non-vacuity checks: total > 1 500 / > 18 000, page full, currency EUR, profits present.
- **Measured with jit=off:** 30 days 356 ms with 4 queries; year in EUR 9278 ms with 4 queries. The test adds about 10 s to the suite.
- **Proof the budget bites:** with `TEST_DATABASE_URL` carrying `options=-c jit=on`, 30 days took 3428 ms (year 16 158 ms) and the test failed (`expected 3428 to be less than 3000`). It guards against the R8-29 regression.

### 3. P3b REQUEST 3: periods checklist link to the rates page
- **`finance-periods.tsx`:**
  - The loader returns `canManageRates: canFinance(ctx.actor, "manage")`, with no query.
  - In the checklist, under ■ `rates_for_display_currencies`, only when its status is `blocked` and `canManageRates`, the page shows: «Дати й валюти без курсу — у розділі «Курси, потрібні записам відкритих місяців»: Фінанси → Курси».
  - The link is `<a class="ot-link" href={useHref()("/finance/rates")} data-checklist-link="rates">`, so it is mount-aware: `/demo/finance/rates` or `/app/finance/rates`.
- **i18n** (`finance-expenses.ts`, uk + en): `financeExpenses.checklistLink.ratesHint` and `financeExpenses.checklistLink.rates`.
- **No anchor:** the «Курси, потрібні записам відкритих місяців» card in `app/pages/finance-rates.tsx` has no `id`, so the link goes to the rates page, not the section. See REQUESTS 4.

**Regression test:** `tests/stage6/s5-integration/periods-rates-link.test.ts`, 5 tests, real SSR in a /demo and an /app layout.
- uk and en: exactly one link, inside the rates `<li>`, with the right text; no raw keys; no Cyrillic in en.
- The /app mount gives `/app/finance/rates`.
- No link for a month without entries (item ok).
- An owner without `finance.manage` gets no link; staff and a forged staff actor get 403.
- The link disappears once all display-currency rates exist.

**Mutation proof**
- Page and i18n reverted: 2 tests fail.
- Only the `canManageRates` gate removed: 1 fails.
- Only the `blocked` condition removed: 2 fail.

## Tests run (exact counts)
- `npx tsc --noEmit -p .`: exit 0.
- **PGlite** (`--maxWorkers=2`): `tests/stage6/s5-integration`, `analytics`, `reports`, `partners`, `order-finance`, `periods`, `golden`, `reference`, `tests/stage6/core/access-scanner.test.ts`, `tests/i18n`.
  - 73 files passed, 6 skipped (PostgreSQL-only).
  - 707 tests passed, 21 skipped, 0 failed. The access-scanner passes.
- **PostgreSQL** (`TEST_DATABASE_URL`): `tests/stage6/s5-integration`, 2 files, 17/17 passed. `tests/stage6/analytics/perf-pg.test.ts`, 3/3 passed (numbers above).
- **Build:** `flock /tmp/stage6-build.lock npm run build` OK, including the demo DB template.

## Deviations for docs/stage6-design.md §21.5 (Ukrainian)
«Відхилення кроку S5 (I1 — інтеграція запитів пакетів: R2-01 повнота, бюджет списку замовлень, посилання на курси)»:
- R2-01 (повнота): дата оплати (D-25) і ознака «оплачено» у ЗВІТАХ рахуються за тим самим правилом транзакцій, що рахуються (app/modules/order-finance/counted-transactions.ts: `sqlCountedTransaction`, `testTransactionsCounted`), що й картка замовлення, WP4 і список «Фінанси → Замовлення»: тестова транзакція рахується лише в ТЕСТОВОМУ замовленні при увімкненому «Враховувати тестові замовлення», у звичайному — ніколи. Діє для: P&L і панелі / buildReportData (дата курсу прогнозів комісій і «Оцінки» виручки — `sqlPaymentDate` у finance-analytics/pnl.server.ts, тепер з правилом тестових транзакцій), «Динаміки продажів» (курс дати оплати), «Оплачено, ще не відвантажено» (ознака «оплачено» й курс дати оплати), експорту «Замовлення» (дата курсу прогнозу комісій — той самий `sqlPaymentDate`) і «Ефективності партнера» (`paymentDateOf(…, testTransactionsCounted(…))`). Налаштування береться з уже прочитаних сервісом налаштувань фінансів: кількість запитів панелі не змінилася (71 «Цей місяць», 64 «Цей рік», buildReportData 73). Без правила `sqlPaymentDate` рахує лише не тестові транзакції (як до S5). Тест: tests/stage6/s5-integration/test-transactions-parity.test.ts (застосунок = еталонна модель, налаштування увімкнено й вимкнено).
- RC2 (finance-sync/reconcile.ts) свідомо НЕ змінено: RC2 звіряє з netPaymentSet Shopify, а той рахує всі транзакції замовлення. Для тестового замовлення з увімкненим налаштуванням результат той самий, що й за спільним правилом. Відрізняється лише поодинока тестова транзакція у звичайному замовленні: RC2 її рахує, фінанси замовлення — ні.
- R8-29 (запит P5b): бюджет часу списку «Фінанси → Замовлення» на 20 000 замовлень (tests/stage6/analytics/perf-pg.test.ts): 30 днів у UAH — < 3 с (виміряно 0,36 с), рік у EUR — < 30 с (9,3 с), однакова кількість запитів (4) незалежно від обсягу. З примусово ввімкненим JIT 30 днів — 3,4 с, і тест падає (захист від регресу R8-29).
- R1-00 (запит P3b): «Фінанси → Місяці» — коли пункт ■ «Є курси для всіх валют показу» блокує закриття, під ним: «Дати й валюти без курсу — у розділі «Курси, потрібні записам відкритих місяців»: Фінанси → Курси». Посилання веде на сторінку курсів з урахуванням монтування (/demo/* або /app/*) і показується лише власнику, що може ввести курс (finance.manage). Картка на сторінці «Курси» поки без id, тож посилання веде на сторінку, а не на розділ. Тест: tests/stage6/s5-integration/periods-rates-link.test.ts.

## Known limitations
- `app/modules/finance-analytics/orders.server.ts` `forecastFx` still calls `sqlPaymentDate` without the rule. «Замовлення періоду», rankings and the comparison table use the old payment date for forecasts of test orders when the setting is on. Not my file; see REQUESTS 1.
- `app/modules/expenses/fee-rules.server.ts` `paymentBases` (`feeForecastVsActual`, «прогноз vs факт комісій») counts every SUCCESS SALE/CAPTURE with no test filter, both for the date and the base. That includes stray test transactions in regular orders. Not my file; see REQUESTS 2.
- The test helper `tests/stage6/golden/helpers.ts` `appJournal` derives the forecast payment date by dropping all test transactions. It disagrees with the app for test orders when the setting is on. My parity test therefore uses the model's own `postOrder` journal instead. No existing test is affected; see REQUESTS 3.
- The perf seed has no `order_transactions`, so the cost of the payment-date subselect is not measured at scale. The change only adds one predicate inside the existing subselect.
- The rates link points to the page, not to the «Курси, потрібні записам відкритих місяців» card.

## REQUESTS
1. **Owner of `app/modules/finance-analytics/orders.server.ts`:**
   - Add `o.shopify_test` to `selCte`, for example `o.shopify_test as shopify_test`.
   - Pass `settings.includeTestOrders` into `rateBookFor` / `forecastFx`. All three callers already load settings.
   - Call `sqlPaymentDate(sql\`sel.order_id\`, sql\`sel.placed_at\`, { orderTest: sql\`sel.shopify_test\`, includeTestOrders })`.
   - This adds no query.
2. **Owner of `app/modules/expenses/fee-rules.server.ts` (`paymentBases`):**
   - Select `test` and `orders.shopifyTest`.
   - Filter with `transactionCounts(t, testTransactionsCounted(order.shopifyTest, settings.includeTestOrders))` for both the date and the base. Settings are already loaded in `feeForecastVsActual`.
3. **Owner of `tests/stage6/golden/helpers.ts` (`appJournal`):** compute the forecast payment date with the shared rule (needs `orders.shopify_test` and an `includeTestOrders` option), so model-over-app-rows parity holds for test orders with the setting on.
4. **Owner of `app/pages/finance-rates.tsx`:**
   - Add `id="needed-rates"` to the `NeededRatesCard` `<Card>`.
   - Then the owner of `app/pages/finance-periods.tsx` changes `RATES_NEEDED_PATH` to `"/finance/rates#needed-rates"`. This is one line, and the SSR test's expected href changes with it.
5. **Docs owner:** paste the §21.5 text above. In the performance section, note the `listOrderFinance` budgets (30 days UAH < 3 s, year EUR < 30 s, 4 queries).
