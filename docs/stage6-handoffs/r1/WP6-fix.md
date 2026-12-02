WP6 REVIEW ROUND (stage 6): 14 of the 15 findings were real and are fixed with regression tests. Finding 6 was partly wrong (detail in its entry). Nothing is committed; I ran only read-only git. I edited only WP6-owned files.

# Per-finding outcome

1. **Gateway-less or carrier-less sum defaulted to covers_forecast and was spread over the whole month (major): FIXED.**
   - `rules.ts`: new `coverageApplies` / `coverageNotApplicableReason`. The "replaces / separate" choice now applies only to a **positive** sum of payment_fees or platform_fees **with a gateway**, shipping_cost **with a carrier**, or packaging (which has no dimension).
   - Otherwise the sum is a plain period entry:
     - `normalize` ignores the form's default "covers";
     - an explicit covers/separate through `shapeError` gets `coverageNeedsDimension`;
     - the result carries `coverageNote: "no_dimension"` and the page shows `financeExpenses.result.noDimension`.
   - `allocationCandidates` and `computeAllocation` refuse such rows through `isAllocatableRow`.
   - Tests: `coverage-db.test.ts` (39,00 Shopify plan bill and 5,00 courier fee: no shares, orders not covered, a later PayPal statement is still allocated); `rules.test.ts`; `page.test.ts`.

2. **Manual chargeback_fees used R1 and was marked late completion (major): FIXED.**
   - New `POST_RECOGNITION_EVENT_CATEGORIES` = return categories + chargeback_fees, so recognized_on = max(fee date, recognition date) (R2).
   - chargeback_fees is removed from `COMPONENT_CATEGORIES`, so it no longer gets the late-completion flag.
   - Test G10 in `expenses-db.test.ts`: an order recognized 05.10 and a fee dated 12.11 gives recognized_on 12.11, fx_on 12.11, not late.

3. **Unposted source facts were ignored, so costs could be counted twice (major): FIXED.**
   - `allocationCandidates` now excludes orders that already have a source fact:
     - fees: an `order_transaction_fees` row;
     - packaging: an `inventory_valuations` outflow with `details.movementType = material_consume`;
     - shipping: a `carrier_invoice_lines` row with match_status matched or manual, line_kind charge, and charge_type other than customs_duty, return_delivery or redirect.
   - A fact that arrives after the allocation now shows up as a stale allocation, and recalculation drops the order.
   - Tests in `coverage-db.test.ts` for all three fact types, plus an unmatched invoice line that still allows a share.

4. **A credit was allocated and blocked the real sum (major): FIXED.**
   - A negative amount never covers forecasts: it gets `coverageNote: "credit"` and posts as a + period entry. An explicit "covers" gets `coverageCredit`.
   - "Covered by another sum" now requires `fo.covers_forecast and fo.amount > 0`.
   - Test: −1,00 posts as a +1,00 period entry; the later 7,00 is still allocated 3,50 / 2,33 / 1,17 (G13).

5. **I16 held only at save time (major): FIXED, through a predicate for WP4.**
   - New internal function `coveringStatusForOrder(db, orderId, opts?)` in `allocation.server.ts`. It returns per component:
     - `allocated` when the order has a share in the current version;
     - `awaiting_reallocation` when the order falls in an active covering sum's dimension and window, and a recalculation would give it a share, but it has none yet. This covers orders placed later, imported by backfill, or re-included.
   - WP4 must not count that forecast (contract below). The stale warning and "Перерахувати розподіл" then fix the allocation.
   - Tests: the I16 random-set test is extended with 8 late orders × 3 seeds (late order is awaiting, then allocated after recalculation; existing orders are never awaiting); `coverage-db.test.ts` covers late, no-forecast, other-gateway, other-month and voided cases.
   - I did not add automatic reallocation. It would have to lock other orders' FINO while WP4 holds FINO(X), which is out of order, and the job registry is frozen (see CORE REQUESTS).

6. **replaceExpense lock order (minor): FIXED; one claim REJECTED.**
   - Real part: replaceExpense took FINO in two separately sorted batches, which can deadlock. It now plans the new allocation read-only, ignoring the replaced row's still-unreversed entries through `ignoreExpenseId`. It then locks old orders ∪ new orders in one `lockFinanceOrders` call before any posting, using the new helper `expenseOrderIds`.
   - Rejected part: "FIOP before FINO is against §17.8" is wrong. In §17.8 and F10 the order is замовлення (stage-5 order lock) → операція (FIOP) → … → фінанси замовлення (FINO), so FIOP before FINO is the prescribed order.
   - Tests:
     - new PG test in `periods/concurrency-pg.test.ts`, 3 rounds of the reviewer's HI/LO scenario. I checked it catches the bug: with the union lock removed it fails with 40P01; with it, it passes.
     - PGlite test: replacing an order-linked fee with a period sum still covers that order.

7. **Share fx_on (minor): FIXED.** A share now uses fx_on = the sum's document date (`expenseReferenceDate`: expense date, or period end); recognized_on stays the order's recognition date. Test: EUR sum dated 30.11, rates 50 and 40, order recognized 02.12 → fx_on 30.11, and Σ of the shares in UAH = −150,00.

8. **feeForecastVsActual counted reversed entries and compared different order sets (minor): FIXED (reworked).**
   - Actual fees = active entries only (not a reversal and not reversed).
   - Forecast = the gateway rule (`feeForecast` + `loadFeeRules`) on the payment date (first SUCCESS SALE/CAPTURE, otherwise the placement date). The base is the sum of SALE/CAPTURE amounts; in demo mode without transactions, the order total.
   - Both columns cover the same set: single-gateway orders that have an actual fee.
   - New row shape (below). Tests: same-orders comparison, the void case (actual null, not 0,00), and no-rule.

9. **Packaging warning counted reversed originals (minor): FIXED.** It now uses `confirmItemEntries(db, month, "packaging_total_accounted")`, the same active-entry predicate as the checklist. Test: the warning disappears after a void.

10 and 12. **Confirmations were never rechecked (minor and major, duplicates): FIXED.**
   - `evaluateChecklist` rechecks each stored ☐ value with `confirmationError(item, value, entries + expenses)` on every evaluation.
   - A confirmation that no longer matches becomes status `stale`, with `staleReason`, and counts in `staleConfirmations`. Then `allConfirmed` is false, so closing gives `netProfitEligible` false and the profitLabel "profit_after_recorded_costs".
   - The closing log records "stale" for such items.
   - `isPackagingAccountedInTotal` now also requires that an active packaging total exists.
   - The periods page shows the stale badge, an explanation and a warning banner (uk and en).
   - Tests: pure tests in `checklist.test.ts`; DB tests in `periods-db.test.ts` (void after "entered" → closed without Net profit; an expense added after "none_this_month" → stale; a voided packaging total → stale and predicate false); page test in uk and en.

11. **"Entered" counted only entries recognized in the month (minor): FIXED.**
    - New `confirmItemExpenses`: active period expenses (no order) dated in the month, either by date or by a service period that overlaps it.
    - Both "entered" and "none_this_month" use entries + expenses. For packaging the item stays entries-only.
    - Test: a sum dated 31.03 whose share lands in April lets March be confirmed "entered" and refuses "none_this_month".

13. **WP7 partnerId link was ignored (minor): FIXED.** The loader reads `partnerId` and accepts it only if it is a UUID that appears in `partnerOptions`; the result goes to `prefill.partnerId` and the partner Select. Page test: the partner is selected, unknown or invalid ids are ignored, and the save works.

14. **Most services had no access test (minor): FIXED.**
    - New `tests/stage6/expenses/access-services.test.ts`. It calls all 20 exported services, with real ids, as STAFF and as FORGED, expects ForbiddenError, and checks that nothing changed.
    - It also checks that the table covers every exported non-internal function.
    - I checked it catches the bug: removing `requireFinance` from `voidExpense` makes it fail.

15. **Comparison showed partial sums as full (minor): FIXED (with 8).**
    - An order counts as `compared` only when all of its values were converted.
    - Unconverted values are kept out of the sums and returned as `{kind, currency, amount, entries}`, with `ordersUnconverted`.
    - The «Без курсу» column is always visible, including on phones, and shows "Факт: 2,90 € (1 знач.)".
    - Test: one EUR fee with no rate gives compared 1 of 2 and lists the EUR forecast and actual values.

# COMPLETE UPDATED HAND-OFF (WP6)

## Files (all WP6-owned)
- `app/modules/expenses/`: rules.ts, fee-rules.ts, display.ts (pure); allocation.server.ts, posting.server.ts (internal); expenses.server.ts, fee-rules.server.ts (services).
- `app/modules/finance/periods/`: checklist.ts (pure), periods.server.ts.
- `app/pages/finance-expenses.tsx`, `app/pages/finance-periods.tsx`.
- `app/i18n/messages/finance-expenses.ts` (all keys `financeExpenses.*`, uk + en).
- Tests:
  - `tests/stage6/expenses/`: helpers, rules, expenses-db, allocation-db, coverage-db (NEW), access-services (NEW), fee-rules, invariant-i16, page.
  - `tests/stage6/periods/`: checklist, periods-db, page, concurrency-pg (PG-only).

## Services (each calls requireFinance first; manage or view + role owner)
`Ctx = Pick<ServiceContext, "db"|"actor"|"mode"|"now">`

**expenses.server.ts**
- `createExpense(ctx, ExpenseInput): Promise<ExpenseSaveResult>`
- `replaceExpense(ctx, ExpenseInput & {expenseId, expectedVersion?, reason}): Promise<ExpenseSaveResult & {replacedId}>`
- `voidExpense(ctx, {expenseId, reason, expectedVersion?}): Promise<{voided, reversed}>`
- `recalculateAllocation(ctx, {expenseId, expectedVersion?}): Promise<{changed, version, allocatedOrders, posted, reversed, awaiting}>`
- `listExpenses(ctx, {month?, category?, status?, limit?, offset?})`
- `getExpense(ctx, id)`
- `coverageWarnings(ctx, month): Promise<{stale[], periodTotals[], packaging|null}>`
- `orderForExpenseForm(ctx, ref)`, `partnerOptions(ctx)`, `carrierCodeOptions(ctx)`
- Types:
  - `ExpenseInput` = {operationId, category, amount, currency, dateMode, expenseDate?, periodFrom?, periodTo?, description?, channel?, gateway?, carrierCode?, partnerId?, order?, returnId?, document?, coverage?, separateReason?}
  - `ExpenseSaveResult = {id, duplicate, version, coverageNote: "no_dimension"|"credit"|null, allocatedOrders: number|null, weightBasis, posted, reversed, awaiting}` (`coverageNote` is NEW).
- Helper without an actor (returns id and number only): `resolveOrderRef(db, ref)`.

**fee-rules.server.ts**
- `saveFeeRule(ctx, {gateway, kind, percent, fixedAmount?, fixedCurrency?, noFees, appliesFrom, reason?}): {id, duplicate, closedRuleId, resynced}`
- `endFeeRule(ctx, {ruleId, appliesTo, reason?}): {ended, resynced}`
- `listFeeRules(ctx)`, `listSeenGateways(ctx)`
- `feeForecastVsActual(ctx, {months?, reportingCurrency?}): {reportingCurrency, months, rows: GatewayMonthComparison[]}`
  - CHANGED row shape: `{gateway, month, orders, ordersWithActual, compared, noRule, ordersUnconverted, forecast: string|null, actual: string|null, unconverted: Array<{kind: "forecast"|"actual", currency, amount, entries}>}`.

**periods.server.ts**
- `getMonthOverview(ctx, month)`, `listFinanceMonths(ctx, {count?})`
- `confirmMonthItems(ctx, {month, values, expectedVersion?, reason?}): {version, changed, resynced}`
- `closeMonth(ctx, {month, expectedVersion?}, deps?: {buildReportData?}): {month, version, netProfitEligible, snapshots}`
- `reopenMonth(ctx, {month, reason, expectedVersion?})`
- The checklist result now has `staleConfirmations`, status `"stale"` and `staleReason`; `allConfirmed` excludes stale items.

## Internal functions (no actor check; never imported by pages; no money returned by posting)
**posting.server.ts**
- `syncExpenseEntries(tx, actor, expenseId, {now?}): {posted, reversed, awaiting}`
  - The caller holds FIOP `expense|<id>`. The function takes FINO of the expense's orders in one sorted batch.
- `syncOrderExpenseEntries(tx, actor, orderId, {now?}): {posted, reversed, awaiting}`
  - For WP4. Takes no locks of its own; the caller holds FINO.
- `expenseOrderIds(db, row, allocations?)` (NEW): the order set that `syncExpenseEntries` would lock.
- `desiredExpenseEntries`, `loadOrderPostingStates`, `expenseReferenceDate`.

**allocation.server.ts**
- `allocationCandidates(db, row, {includeTestOrders, onlyOrderId?, ignoreExpenseId?})`
- `computeAllocation(db, row, {mode, includeTestOrders, ignoreExpenseId?})`
- `isAllocatableRow(row)` (NEW)
- `currentAllocations`, `sameAllocation`
- **`coveringStatusForOrder(db, orderId, {mode?, includeTestOrders?}?): Promise<Array<{component, category, expenseId, expenseVersion, state: "allocated"|"awaiting_reallocation"}>>`** (NEW, for WP4). Without options, mode and includeTestOrders come from the database and the settings.

**fee-rules.server.ts**: `loadFeeRules(db, {gateways?})`.

**periods.server.ts**
- `isPackagingAccountedInTotal(db, monthOrDate)`: now also requires an active packaging total.
- `confirmItemEntries`, `confirmItemExpenses` (NEW), `computeChecklistFacts`, `loadPeriodRow`, `storedChecklist`, `displayCurrenciesOf`.

**Pure functions**
- `rules.ts`: NEW `coverageApplies`, `coverageNotApplicableReason`, `POST_RECOGNITION_EVENT_CATEGORIES`. `defaultCoversForecast` now takes a `CoverageInput` object.
- `fee-rules.ts`: `feeForecast` and the other helpers, unchanged.
- `checklist.ts`: `evaluateChecklist` rechecks confirmations; `confirmationError(item, value, records)`.

## Tables and keys written (unchanged)
- Tables: finance_expenses, finance_expense_allocations, finance_fee_rules, finance_periods, finance_report_snapshots (through saveReportSnapshot), finance_entries (repostEntries / reverseEntries), finance_change_log (expense, expense_allocation, fee_rule, period), audit_log (ids and counts only).
- Keys:
  - `exp:<id>:v<n>`, and `exp:<id>:v<n>:<yyyy-mm-dd>` for each day of a service period;
  - `alloc:<expenseId>:<orderId>:v<n>` (source_type allocation, source_id = expenseId);
  - generations through repostEntries.
- `finance_expenses.version` is the posting version.
- Locks: FIOP operationId, FIOP `expense|<id>`, `feerule|default|<gw>|<kind>`, `period|default|<month>`, FIPE exclusive for close and reopen. A replace takes FINO of old ∪ new orders in one ordered call.

## Signs and dates
- Expense posts as −amount; a credit posts as +; other_income posts as +.
- Order-linked expenses:
  - R1 recognition date, with late completion only for component categories;
  - returns and **chargeback_fees** use R2: max(date, recognition date);
  - cancelled before shipping or excluded: R5, the expense date;
  - open order: waits for recognition.
- fx_on is the expense date.
- Share: recognized_on = the order's recognition date; **fx_on = the sum's document date** (CHANGED).

## What downstream packages must call
**WP4 (syncOrderFinance, under FINO)**
- Call `syncOrderExpenseEntries(tx, actor, orderId)` on every sync. Never reverse entries with source_type expense or allocation yourself.
- Call `coveringStatusForOrder(tx, orderId)` for the fees, shipping_cost and packaging components:
  - `allocated`: the component is actual with basis `allocated` (the share may be 0); drop the forecast.
  - `awaiting_reallocation`: drop the forecast from «≈ Прогноз» (I16). Mark the component `missing`:
    - reason `awaiting_reallocation` once the CORE request below is accepted;
    - until then use no_fee_data (fees), no_invoice (shipping) or no_cost (packaging).
    - The order is then not final, so closing the month stays blocked until "Перерахувати розподіл".
- Fee forecast: `feeForecast(await loadFeeRules(tx, {gateways}), {gateway, date: payment date, base})`. `zero_confirmed` maps to zero_confirmed (fee_rule_no_fees); `none` maps to missing / no_fee_data.
- Packaging: when `isPackagingAccountedInTotal(tx, recognizedOn)` is true and the order was not packed in the app, packaging is not_applicable with reason `packaging_accounted_in_total`. Saving that confirmation resyncs the month's recognized orders. If the total is later voided, the predicate becomes false and the item shows as stale. The owner unsets it, which resyncs.

**WP8**: `closeMonth` calls `buildReportData({...ctx, db: tx}, {kind: "month", period, reportingCurrency})` once per display currency, inside the close transaction under FIPE exclusive. Do not open your own transaction or take FIPE. Until WP8 ships, closing a month returns 501.

**WP9 link**: `/finance/expenses?add=expense&category=return_shipping_cost|return_handling&order=<number|uuid>&returnId=<uuid>#expense-form`.

**WP7 link (now honoured)**: `/finance/expenses?add=expense&category=partner_fixed_fee&partnerId=<uuid>#expense-form`.

**WP10 / WP11**: closed-month snapshots are kind "month", source "close", is_final; `finance_periods.snapshot_id` points to the snapshot in the reporting currency. Commands and AI tools go through the services above.

## i18n
Added in uk and en:
- `checklistStatus.stale`
- `checklistCount.entriesAndExpenses`, `.staleEntered`, `.staleNone`
- `periods.staleConfirmations`
- `result.noDimension`, `result.credit`
- `error.coverageNeedsDimension`, `error.coverageCredit`
- `comparison.noRule`, `comparison.unconvertedRow`, `comparison.unconvertedOrders`

Updated: `field.coverageHelp`, `hint.platform_fees`, `comparison.description`, `comparison.coverage`. The completeness test passes.

## Deviations (additions to round 1; the earlier deviations stand, with these changes)
1. **Old deviation 4 is withdrawn.** A gateway-less or carrier-less fee or shipping sum, and any credit, is a plain period expense and never covers.
2. "Component already actual" also counts unposted source facts (TransactionFee, material_consume, matched invoice line).
3. I16 after a save is enforced through WP4's predicate (`awaiting_reallocation`), not by automatic reallocation.
4. Share fx_on = the sum's document date.
5. A confirmation is rechecked on every checklist evaluation; one that contradicts the ledger is `stale` and denies «Чистий прибуток». "Entered" also counts period expenses dated in the month.
6. The fee comparison covers single-gateway orders with an actual fee, against the rule forecast on the payment date. Multi-gateway orders are counted but not compared.

## CORE REQUESTS (exact changes to frozen files)
1. `app/modules/finance/core/contracts.ts`:
   - add to `INTERNAL_POSTING_FUNCTIONS`: `syncExpenseEntries: "~/modules/expenses/posting.server"` and `syncOrderExpenseEntries: "~/modules/expenses/posting.server"`;
   - add to `INTERNAL_ONLY_MODULES`: `"~/modules/expenses/posting.server"` and `"~/modules/expenses/allocation.server"`.
2. `tests/stage6/core/settings-routes.test.ts` "owner → 200": accept implemented pages (200 / non-403) instead of requiring `{demo:true}` and `notImplemented`. It still fails for finance-expenses, finance-periods, finance-costs and finance-rates.
3. `app/domain/finance.ts`: add `"awaiting_reallocation"` to `MISSING_REASONS`, with uk/en labels in `app/i18n/messages/finance.ts`, so WP4 can name the I16 state.
4. Optional: a finance job (`finance/jobs.ts`) `expense_reallocate`, which WP4 would enqueue on `awaiting_reallocation`. It would run the reallocation in its own transaction.
5. Optional, §14.5: list the `alloc:<expenseId>:<orderId>:v<n>` key (source_type allocation, source_id = expenseId) and note that `finance_expenses.version` is the posting version.

# Check results (after the last source change)
- `npx tsc --noEmit -p .`: exit 0, no output.
- WP6 package tests on PGlite: 12 files (11 passed, 1 skipped as PG-only); 108 tests (104 passed, 4 skipped).
- WP6 package tests on PostgreSQL 16: 12/12 files, 108/108 tests passed.
- Full `npx vitest run` on PGlite: 232 files (4 failed, 222 passed, 6 skipped); 2910 tests (7 failed, 2865 passed, 38 skipped).
- Full suite on PostgreSQL 16: 232 files (4 failed, 228 passed); 2910 tests (7 failed, 2903 passed).
- The same 7 tests fail in both runs, all in WP0-owned `tests/stage6/core`, none caused by WP6:
  - demo-reset ×2 (finance_change_log has 9 rows after reset; valuations);
  - hooks-jobs ×2 (WP1/WP2 job modules are no longer stubs);
  - services (discrepancy count 10 instead of 1);
  - settings-routes "owner → 200" (stub expectation; CORE REQUEST 2);
  - settings-routes "returns" (WP9 page loader).
- An earlier full PGlite run showed 2 extra coverage-db failures. That run overlapped my own mid-run edits and mutation checks. Re-runs after the final change: 0 WP6 failures.
- `flock /tmp/stage6-build.lock npm run build`: exit 0, "Demo DB template ready: build/demo-db-template".
- Mutation checks, each restored and verified with `sha256sum -c`:
  - removing `requireFinance` from `voidExpense` → access test fails;
  - removing the source-fact filter → 2 coverage tests fail;
  - disabling the credit rule → 2 tests fail;
  - removing the union FINO lock → PG test fails with 40P01.
