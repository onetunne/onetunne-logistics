P3a (order finance) hand-off: S5 fixes for R2-01 (major) and R4-13 (minor)

Both findings are fixed in the app and in the reference model. Each has regression tests, and I checked that the tests fail when the fix is reverted. `npx tsc --noEmit -p .` is clean. The only failing test I hit is the access-scanner, which flags a file owned by another package (REQUESTS 4).

## R2-01: test transactions were dropped even with «Враховувати тестові замовлення» on

**What was wrong**
- `includeTestOrders` only switched the order-level state. Every money rule still dropped transactions marked `OrderTransaction.test`:
  - the card's «Оплачено покупцем» (`card.server.ts`)
  - fee coverage, used by both WP4 and WP6 (`fee-coverage.ts`)
  - `feeEntries` / `fxAdjustmentEntries` (`plan.ts`)
  - `paymentDateOf` (`recognition.ts`)
  - the fee filter in `sync.server.ts`
  - the payment-date SQL in `list.server.ts`
  - the reference model had the same rule.
- On the test store (Bogus Gateway, every transaction is a test one) this caused:
  - the card showed a complete 0,00 paid, with no RC2 mismatch;
  - fees were «немає даних» (no data);
  - the revenue FX date fell back to `placed_at`;
  - WP6 treated a Bogus order whose Shopify fee was known as uncovered, which risked counting the same fee twice.

**The fix: one shared rule**
- New pure module `app/modules/order-finance/counted-transactions.ts`:
  - `testTransactionsCounted(orderTest, includeTestOrders)` is true only when the order is a test order AND the setting is on.
  - `transactionCounts(t, includeTest)` = SUCCESS and (not a test transaction, or `includeTest`). A test transaction in a regular order never counts.
  - `transactionExcludedAsTest(t, includeTest)` marks a SUCCESS transaction that was left out only because it is a test one.
  - `sqlCountedTransaction(alias, orderTestSql, includeTestOrders)` is the same rule in SQL.
- Callers:
  - `fee-coverage.ts`: `paymentFeeCoverage(…, includeTest = false)`; `uncoveredFeeGroups` fallback takes `includeTest`; `uncoveredFeeGateways(…, includeTest = false)`.
  - `recognition.ts`: `paymentDateOf(…, includeTest = false)`.
  - `plan.ts`: `PlanContext.includeTestTransactions?`, used by `feeEntries` and `fxAdjustmentEntries`.
  - `sync.server.ts`: computes the flag once and passes it to the payment date, the PlanContext, the open-state fee filter and `uncoveredFeeGroups`.
  - `list.server.ts`: the payment-date SQL uses `sqlCountedTransaction` with `o2.shopify_test`.
  - `expenses/allocation.server.ts` (WP6): `Candidate.test` (`orders.shopify_test`) is added, and `feeFactsOf(db, candidates, includeTestOrders)` applies the same rule to `uncoveredFeeGroups` and `paymentDateOf`.
- Card «Оплачено покупцем»:
  - `paid.received/refunded/net` are now `string | null`. They are null («—») when SUCCESS payments or refunds exist but none of them counts, so it is never shown as a complete 0,00 (F4).
  - New field `paid.excludedTest`: `"order"` (test order, setting off), `"transaction"` (test transaction in a regular order) or `null`.
  - `PaidLine` in `app/components/order-finance/finance-card.tsx` shows «—» and the explanation. Your file list says `app/components/finance/finance-card*.tsx`; that path does not exist. The real file is `app/components/order-finance/finance-card.tsx`, and I changed only `PaidLine` there.
  - New i18n keys in `finance-orders.ts`: `financeOrders.card.paidTestExcludedOrder` and `financeOrders.card.paidTestExcludedTransaction`.
  - A test order with the setting off still renders only the existing «тестове замовлення» banner; the null data with `excludedTest:"order"` is there for other consumers.
- Reference model:
  - `order-posting.ts`: added `refTransactionCounts` and `refIncludesTestTransactions`, used in `postOrder` (first payment, fees, closed-unrecognized fees). `feeParts`, `paymentCoverage`, `periodSumGateways` and `paidByCustomer` take `includeTest`; `paidByCustomer` returns null when every payment is excluded.
  - `order-card.ts`: `orderCard(…, includeTestTransactions)`.
  - `dynamics.ts`: `salesDynamics` and `paidNotShipped` take `includeTestOrders` and use the same rule. The default keeps the old behaviour.
  - The model's `reconcile` (RC checks) is unchanged.

**Regression tests**: `tests/stage6/order-finance/s5-test-transactions.test.ts` (11 tests)
- Pure rule tests, plus the app and model fee coverage, payment date and `paidByCustomer`.
- The reviewer's scenario: G2 69,50 EUR, test order, Bogus test SALE with a 2,10 fee, setting on.
  - The card shows 69,50 / нетто 69,50 and `excludedTest: null`.
  - Fees are actual (shopify) with a −2,10 fee entry.
  - Revenue `fx_on` = 05.10 (payment date), not 03.10.
  - Journal entries match `postOrder(…, {includeTestOrders: true})` exactly.
- No fee row, «bogus» rule at 2 %: fees become a forecast of −1,39, the same as the model.
- Setting off: `received/refunded/net` are null with `excludedTest "order"`; the model agrees.
- A regular order with a stray test transaction: only 69,50 counts, with `excludedTest "transaction"`, and entries match the model.
- WP6 «bogus» period sum: the covered test order is not a candidate, the uncovered one is (`allocatedOrders` = 1), and the SQL predicate counts correctly.
- UI render, uk and en: «Сплачено: —» with the explanation and never «0,00»; with the setting on it renders 69,50.

**Mutation proof** (each step: revert to HEAD with `git show`, run the tests, restore, `sha256sum -c` OK)
- All app files reverted: 7 of 9 tests in this file fail (11 tests in the final version).
- Only `allocation.server.ts` reverted: the WP6 test fails.
- Only `card.server.ts` reverted: 3 card tests fail.
- Only `finance-card.tsx` reverted: the UI «—» test fails.
- Only the model `order-posting.ts` reverted: 8 tests across both new files fail.

## R4-13: Recipient-paid waybills (reference model, and `st` from shop-paid waybills)

**What was wrong**
- The model counted the Recipient waybill as pending. For a mixed order it added the recipient's forecast to «≈ Прогноз» and reported the component as «частково».
- In the app, `components.ts` computed `st` against all active waybills. One uninvoiced Sender waybill plus one Recipient waybill was therefore «partial» instead of «forecast».

**The fix**
- `components.ts`: `st` now compares `pending` with shop-paid waybills only (`active.filter(w => !w.payerRecipient)`).
- Model `order-posting.ts`: `pending` = shop-paid waybills without an invoice (rule 10), and `st` uses the same shop-paid count.

**Regression tests**: `tests/stage6/order-finance/s5-recipient-waybills.test.ts` (4 tests)
- Pure: Sender + Recipient → «forecast», with only the −450,00 forecast counted. Invoiced Sender + Recipient → actual. Two Sender waybills, one invoiced → partial.
- Parity with the real `syncOrderFinance` vs `postOrder`:
  - The app allows one active shipment per order, so the Sender waybill is an external waybill (owner-table forecast 450,00) and the app shipment is the Recipient one (carrier forecast 200,00).
  - (a) Invoice 450,00 on the Sender waybill: both give actual (invoice) with no shipping forecast.
  - (b) No invoice: both give «forecast» with the single −450,00 UAH forecast; entries are equal.

**Mutation proof**
- App reverted: the pure test and parity case (b) fail.
- Model reverted: both parity cases fail. Case (a) passes against the old app, because the app was already right there.

## Files
- Created:
  - `app/modules/order-finance/counted-transactions.ts`
  - `tests/stage6/order-finance/s5-test-transactions.test.ts`
  - `tests/stage6/order-finance/s5-recipient-waybills.test.ts`
- Modified:
  - `app/modules/order-finance/{fee-coverage,recognition,plan,sync.server,card.server,list.server,components}.ts`
  - `app/modules/expenses/allocation.server.ts`
  - `app/components/order-finance/finance-card.tsx` (`PaidLine` only)
  - `app/i18n/messages/finance-orders.ts`
  - `tests/stage6/reference/model/{order-posting,order-card,dynamics}.ts`
- No existing test was changed or weakened, and no golden expectation needed changing.

## Tests run (`--maxWorkers=1`)
- PGlite:
  - `tests/stage6/order-finance` + `tests/stage6/reference`: 22 files, 281 passed, 4 skipped. This run had the 9-test version of `s5-test-transactions`; the final 11-test file was re-run alone and passes.
  - The two new files, final versions: 15 of 15 passed.
  - `tests/stage6/golden`, `tests/stage6/expenses`, `finance-sync/parent-link-wp4`, `analytics/parity-sales`: 23 files, 158 passed, 3 skipped.
  - `tests/i18n`, core `access-scanner`, `ui-contracts`, `i18n-format`: 53 passed, 1 failed. The failure is `access-scanner` "no unclassified export", which flags `app/modules/fx/rate-lock.server#lockClosedMonthRates`, another package's in-progress file, not mine.
- PostgreSQL (`TEST_DATABASE_URL` set):
  - Both new files, `concurrency-pg`, `golden-cases`, `review2-sync`, `expenses/split-payment-db` and `shipping-waybills-db`: 7 files, 56 of 56 passed.
- `npx tsc --noEmit -p .`: exit 0. No build was needed and the dashboard was not touched.

## Deviations from docs/stage6-design.md (for §21.5)
«Відхилення кроку S5 (P3a — фінанси замовлення, R2-01, R4-13)»:
- R2-01: тестові транзакції Shopify (`OrderTransaction.test`) рахуються за одним правилом `app/modules/order-finance/counted-transactions.ts`: транзакція рахується, коли вона SUCCESS і не тестова — або тестова в ТЕСТОВОМУ замовленні при увімкненому «Враховувати тестові замовлення» (§2.5 «як звичайні»; тестовий магазин — Bogus Gateway). Тестова транзакція у звичайному замовленні не рахується ніколи. Правило діє для «Оплачено покупцем» (§2.4), покриття комісій (§8.1, складник «Комісії» WP4 і кандидати суми періоду шлюзу WP6), записів комісій і коригувань курсу, дати оплати (D-25) і списку фінансів замовлень. Це уточнює §2.4 і §8.1, де сказано «не тестові». Якщо SUCCESS-платежі є, але жоден не рахується (усі тестові), «Оплачено покупцем» показує «—» з поясненням, а не 0,00 (F4). Еталонна модель використовує те саме правило.
- R4-13: стан складника «Доставка» рахується лише за накладними, за які платить магазин: накладна отримувача (Recipient, правило 10) не робить складник «частково», і її прогноз не рахується. Неоплачена накладна Sender разом із накладною Recipient дає «прогноз», а не «частково». Еталонну модель вирівняно (раніше Recipient вважалася неоплаченою).

## Known limitations
- That Shopify marks Bogus-gateway transactions `test: true` is not confirmed against the live API; there was no network access.
- R4-13 related edge case (b) is not changed: an invoice line matched to a waybill paid only by the Recipient is posted by WP4, but the component shows `not_applicable`. Frozen shipping snapshots are still written for Recipient waybills; they are not counted.
- The `list.server.ts` SQL change is covered only through the predicate test (`sqlCountedTransaction` on the database), not through a `listOrderFinance` forecast-FX case.
- RC2 (WP3 `reconcile.ts`) still counts all SUCCESS transactions including test ones, and the model's `reconcile` excludes them. Both are unchanged and outside my files; see REQUESTS 3.
- `partners/performance.server.ts` calls `paymentDateOf` without the flag, so the default (old behaviour) applies there.

## REQUESTS
1. WP8 / finance-reports owners: use `sqlCountedTransaction("t", sql\`o.shopify_test\`, settings.includeTestOrders)` from `~/modules/order-finance/counted-transactions` in place of `t.status = 'SUCCESS' and not t.test` in these places:
   - `app/modules/finance-analytics/pnl.server.ts` `sqlPaymentDate`;
   - `app/modules/finance-analytics/sales.server.ts` `loadPaidNotShipped` (the `exists`);
   - `app/modules/finance-reports/export-datasets.server.ts` `paymentDateSql`, around line 410.
   The model (`dynamics.ts`) already takes an `includeTestOrders` option for parity tests.
2. Partners owner: in `app/modules/partners/performance.server.ts`, pass `testTransactionsCounted(order.shopifyTest, settings.includeTestOrders)` as the third argument of `paymentDateOf`.
3. WP3 owner (`finance-sync/reconcile.ts`, RC2): decide whether RC2 should use `transactionCounts`. For a test order with the setting on the result is the same; it differs only for a test transaction in a regular order.
4. The owner of `app/modules/fx/rate-lock.server.ts`: `lockClosedMonthRates` needs classifying (F8 registry or audit). It currently fails `tests/stage6/core/access-scanner.test.ts`.
5. Docs owner: add the §21.5 text above. In `docs/stage6-testing.md` §2.4/§2.6, consider noting that with the setting on, Bogus test payments are counted (69,50) and fees come from Shopify fee rows or the «bogus» gateway rule.
