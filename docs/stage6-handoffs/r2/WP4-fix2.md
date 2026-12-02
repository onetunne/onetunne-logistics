WP4 REVIEW ROUND 2: OUTCOMES AND UPDATED HAND-OFF (stage 6, branch claude/stage-6-finance-analytics, no git commands that change the tree were run)

# A. Outcome of each finding

I checked each finding against the code and the design. All 11 are real and all are fixed. Every fix has a regression test, and every regression test was mutation-checked.

1. **Moving only a chargeback's decision date left the entries at the old date and rate (major): FIXED.**
   - Cause: in `diff.ts`, `sameFact` dropped the version from `cb:` keys and never compared dates.
   - Fix: `cb:` keys now also compare `original_on` (against `d.originalOn ?? d.recognizedOn`) and `fx_on`. A date move is now a reversal plus a new entry (F2). A new version with the same amounts and dates still changes nothing.
   - Other "plain" families are deliberately unchanged. For example, `fee:` legitimately changes its `fx_on` between the recognition sync and later syncs, so comparing dates there would cause churn.
   - Pure tests (review2-pure):
     - a move between two open months;
     - a change of `fx_on` only, where the decision comes before recognition so `recognized_on = max(...)` stays the same;
     - an entry in a closed month (compared by `original_on`);
     - `sale:` is not sensitive to the late-completion flag.
   - DB tests (review2-sync), using the real `saveOrderChargeback`:
     - 12.11 → 03.12: the entries are reversed and reposted at 03.12, and saving again with the same date posts nothing;
     - 12.11 → 20.11: `fx_on` moves to 20.11.

2. **Fees were treated as known per order instead of per payment (major): FIXED.** §8.1 says "empty fees = no data".
   - **Rule.** For each SUCCESS, non-test SALE or CAPTURE with a non-zero amount, the payment is "covered" when it has a fee row in a supported currency.
     - Fee rows count only if they belong to a SUCCESS, non-test transaction and are not of dispute type.
     - A CAPTURE also counts as covered when its parent AUTHORIZATION (`order_transactions.parent_transaction_id`) has fee rows. I added this because the design says it is undocumented which transaction kind carries the fee.
   - **Payments without fee rows** use the gateway rule on those payments only. `feeRuleOutcome` takes the new `only` set. If any such payment has no gateway, the result is `none`.
   - **Combining the parts:**
     - every payment known, or the remainder covered by a `no_fees` rule or by the owner's «Шлюз без комісії» → `actual (shopify)`;
     - known part plus a rule forecast for the rest → `partial` with `hasForecast` (basis `fee_rule`, forecast only for the unknown payments) → preliminary;
     - known part with no rule for the rest → `partial` without forecast → incomplete;
     - open order → forecast made of Shopify rows plus rule rows, or `missing` when the rest has no rule;
     - mixed with `awaiting_reallocation` → `missing`.
   - New `FeesInput` fields: `knownFees?`, `uncoveredPayments?`, `pendingManual?`. Defaults keep the old behaviour.
   - **Reference model (X6):** it now has the same per-payment rule and `RefTransactionFact.parentId`.
   - **Tests:**
     - review2-pure: 5 tests.
     - review2-sync, with model parity:
       - Shopify Payments 79,00 (fee 2,50) + PayPal 50,00 with no fees and a 3 % rule → partial, forecast −1,50, preliminary;
       - the same without a rule → incomplete;
       - two CAPTUREs, one with empty fees → −1,50;
       - a `no_fees` rule → actual, final;
       - AUTHORIZATION fee + CAPTURE: without the parent link → forecast, with the link → actual and final.
     - reference-rules: 1 test.

3. **Open orders showed manual or allocated components as «Факт» with no entries (minor): FIXED.**
   - **Manual expense on an open order** (shipping, fees, packaging) → `forecast`, basis `manual`.
     - Its forecast row is the known pending amount. `facts.server` now loads `manualExpenseAmounts` per category and currency, using BigInt.
     - If no amount can be posted (unsupported currency), the component is `missing`.
   - **Covered by a period-sum share** → `forecast`, basis `allocated`, `hasForecast: false`.
     - The rows stay as allocation weights (§10.3), so recalculation is not disturbed, and they are not counted.
     - I did not replace the weights with the share amount: that would change the weights of open orders and shift the shares on the next recalculation.
   - **Open order with valued packaging plus a manual packaging expense** → forecast of both.
   - Tests:
     - review2-pure: 4 tests, including an exhaustive loop asserting that no open-order combination is `actual`.
     - review2-sync: `createExpense` for 300 UAH shipping on an open order → forecast (manual), row −300,00, no entries; after handover → actual (manual) with an entry of −300,00.
     - review2-sync: a 7,00 EUR PayPal sum spread over three open orders → forecast (allocated), not counted, the weight row kept; after handover → actual (allocated) −3,50 / −2,33 / −1,17, with the shares unchanged.

4. **The list showed «—» for a confirmed zero, and «немає даних» when the only problem was a missing rate (minor): FIXED.**
   - **(a) Known zero.**
     - List: a column whose component is `actual` or `zero_confirmed` on a recognized order with no entries shows 0.00. For net revenue this applies when revenue is actual or partial.
     - Card: the same rows (fees, cogs, packaging, shipping, duties, partner) are a known 0,00.
   - **(b) Missing rate.** New `profitKind: "no_rate"` for final or preliminary orders whose profit is hidden only because some entries or forecasts have no rate. The page shows «— без курсу: N записів» (new key `financeOrders.list.profitNoRate` with plurals).
   - Tests (review2-ui):
     - G8b with the owner mark → fees zero_confirmed, the list shows "0.00" and the card 0,00;
     - G1 with its only invoice line dated 20.12 → `{profitKind: "no_rate", unconverted: 1, unconvertedColumns: ["shipping"]}`, and the rendered list contains «без курсу: 1 запис».

5. **The «Підтвердити суми замовлення» form was hidden when there was no estimate (minor): FIXED.**
   - The new exported `canConfirmAmounts(card)` shows the form when the order is recognized or open and revenue is `missing`, with or without an estimate, or when amounts are already confirmed.
   - «Товари» is pre-filled from the estimate in shop currency (exported `estimateProducts`).
   - Tests, rendered with SSR: subtotal 0 with no sales → the form is rendered; subtotal 117,00 → `products` value 117.00; revenue actual → no form.

6. **Missing components had no action link (§18.4) (minor): FIXED.**
   - The new exported `missingActionOf(component, view, {href, t, canManage})` returns links for required components that are `missing` or `partial` (not reconciliation mismatch):
     - cogs `no_cost` → «Ввести собівартість» (finance/costs);
     - shipping or duties `no_invoice` → «Імпортувати рахунок» (finance/shipping/import);
     - shipping `no_waybill` → «Вказати номер накладної» (anchor `#order-finance-external-waybill` on the external-waybill form; only when the owner can manage);
     - fees `no_fee_data` → the fee-rules link.
   - The links appear both in the component row and in the «Неможливо розрахувати» list.
   - Tests (review2-ui): G8 shows the costs and fee-rules links; an order with no waybill shows the anchor and the form id; a waybill with no forecast and no invoice shows the import link.

7. **The first document could be one replaced before recognition (minor): FIXED.**
   - `InvoiceLineFact.posted` is new. `facts.server` marks lines that already had an `inv:` entry for this order, including reversed ones.
   - The first-document lookup now considers only lines that are active or posted.
   - Tests:
     - review2-pure: replaced and never posted → v2 is R3; posted → v2 is R2.
     - review2-sync, with model parity including late completion: v1 replaced 30.10, recognition 31.10, v2 imported 05.11 → −530,00 at 31.10, fx 02.11, lc = true.

8. **The «≈» mark was missing on the forecast margin (F5) (minor): FIXED.**
   - List: the new `MarginCell` shows «≈ 57,3 %» for forecast rows and a plain value for final ones.
   - Card: the margin is «≈ 57,3 %» when the profit is a forecast, so the card reads «рентабельність ≈ 57,3 %».
   - Deviation from the suggested fix: the «≈» is added in code, like MoneyValue does, and not in the i18n string. Otherwise an unknown margin would read «≈ —».
   - Test (review2-ui): G1 on 08.11 shows «≈ 57,3 %» in both list and card; after it becomes final, no «≈».

9. **Switching includeTestOrders kept an `inv:` entry with a stale late-completion flag (minor): FIXED.**
   - `ActiveEntry.isLateCompletion` is new and loaded by `loadManagedEntries`. For `inv:` only, `sameFact` compares it. The flag is deterministic there, so this causes no churn.
   - Tests:
     - review2-pure: 1 test.
     - review2-sync: a test order excluded (R5, lc = false) → enabled plus `resyncTestOrders` → −540,00 at 05.10, fx 05.10, lc = true, matching the model with `includeTestOrders: true`; disabled again → lc = false.

10. **Reference model: late first sales were not flagged as late completion (minor): FIXED in the model (X6).**
    - A pre-recognition sale is R3-flagged when no sale was known at recognition and it belongs to the first batch that became known.
    - Tests: reference-rules (late vs on time) and review2-sync (G1b known on 10.10: app = model with lc = true).

11. **Reference model: share `fx_on` differed from the app (minor): FIXED in the model (X6).**
    - `feeAllocations[].expenseDate` is new; the share's `fx_on` is that date. This matches WP6 `expenseReferenceDate`, as decided in WP6 round 1.
    - Tests:
      - reference-rules: 1 test.
      - allocation-i13 G13: new parity check of the full tuple (amount, currency, recognized_on, fx_on, lc). Card UAH equals the model's `sumConverted`: −171,15 / −113,94 / −57,21.

**Mutation checks:**
- Location: `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp4r3-mut/`. The lists are `muts.json` and `muts2.json`. Results are in `run2.log`. The first pass for R1 / R1b / R9 is in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/tasks/bmg3koeg6.output`.
- 32 mutations were applied one at a time and restored. Each one makes at least one test fail:
  - R1, R1b, R9, R9b: diff.ts and loading the flag;
  - R7, R7b: first-document filter and the posted flag;
  - R2, R2b–R2e, R2g, R2m: per-payment fees in app and model, including the parent link;
  - R3–R3e: open-order manual and allocated handling, and the pending amounts;
  - R4a, R4a2, R4b, R4b2: list and card known zero, and no_rate;
  - R5, R5b: confirm form;
  - R6–R6d: action links;
  - R8, R8b: «≈» on the margin;
  - R10, R11: model.
- R1b (only the `fx_on` comparison removed) survived the first pass. I added the pure test where only `fx_on` changes, and it fails in the second pass.
- The sha256 of the restored files was verified.

# B. Complete updated hand-off

## Files

Owned files, created or changed:
- **app/modules/order-finance/**
  - pure: recognition.ts, plan.ts, diff.ts, components.ts, overrides.ts, card.ts, list-types.ts, list-params.ts
  - INTERNAL: facts.server.ts, forecast.server.ts, sync.server.ts
  - services: card.server.ts, list.server.ts, actions.server.ts, form-actions.server.ts
- app/components/order-finance/finance-card.tsx
- app/pages/finance-orders.tsx and app/pages/order-detail.tsx
- app/i18n/messages/finance-orders.ts
- tests/pages/order-detail.test.ts
- **tests/stage6/order-finance/**
  - golden-helpers.ts, golden-g1, golden-cases, pure, services-pages, expense-refresh, concurrency-pg, review-pure, review-sync, review-services, allocation-i13 (one new G13 parity test added)
  - **NEW this round:** review2-pure.test.ts, review2-sync.test.ts, review2-ui.test.ts (server-side render of the card and list)

Changed in other packages: see CROSS-PACKAGE FIXES.

## Public API

### INTERNAL: no actor check, never returns money

**sync.server.ts**
- `syncOrderFinance(tx, actor, orderId, opts?: {now?: Date}): Promise<void>` (satisfies the core `SyncOrderFinance`).
- `syncOrderFinanceAt(tx, actor, orderId, opts = {}): Promise<void>`. A non-UUID orderId is a no-op.
- `syncOrderFinanceMany(tx, actor, orderIds: readonly string[], opts = {}): Promise<number>`. It takes FINO of all orders as one ordered set, then syncs each in id order.
- `rebuildOrderFinanceForDemo(tx, ctx: {mode}, actor, opts?): Promise<number>`. Demo and Vitest only.
- `COMPONENT_CATEGORIES`.

**facts.server.ts**
- `loadOrderFinanceFacts`. Its result now also has:
  - `manualExpenseAmounts: Map<category, Money[]>`;
  - `invoiceLines[].posted`;
  - `transactions[].shopifyId` / `parentShopifyId`.
- `loadManagedEntries`: rows now include `isLateCompletion`.
- `loadOrderEntryTotals`, `ORDER_FINANCE_SOURCE_TYPES`.

**forecast.server.ts** (unchanged)
- `countryAverageForecast` (positive cost, null when there are too few samples or the average is ≤ 0).
- `ownerTableForecast`, `shippingForecastChain`, `freezeShippingSnapshots`, `unitForecastOf`, `kitPackagingForecast`, `loadSnapshotKeys`, `SHIPMENT_COST_CHARGE_TYPES`.

### SERVICES: requireFinance is the first line

- `loadOrderFinanceCard(ctx, orderId, {currency?})` (view)
  - Rows of settled components with no entries are a known zero `{converted:"0.00", entries:0}`.
  - `paid.reconciliationMismatch` as before.
- `loadOrderFinancePanel(ctx, orderId, {currency?})` (view).
- `listOrderFinance(ctx, filter)` (view)
  - `profitKind` is now `"fact" | "forecast" | "no_rate" | "hidden" | "not_applicable"`. `no_rate` is final or preliminary with profit hidden only because of missing rates; its count is in `unconverted`.
  - Columns of settled components with no entries are "0.00".
  - `unconvertedColumns` as before.
- **manage** (CAS on order_finance.version), unchanged:
  - `setOrderFinanceFlag`, `confirmOrderAmounts`, `clearConfirmedAmounts`.
  - `saveOrderChargeback`: a date move now reposts the entries.
  - `addOrderExternalWaybill`, `recalculateOrderFinance`, `resyncTestOrders`.
- form-actions: `isOrderFinanceIntent`, `handleOrderFinanceAction` (intents unchanged).

### UI exports (finance-card.tsx)
- `OrderFinanceCard`
- NEW `canConfirmAmounts(card)`, `estimateProducts(card)`
- NEW `missingActionOf(component, view, {href, t, canManage})`
- NEW `EXTERNAL_WAYBILL_ANCHOR`
- NEW type `MissingAction`

### Pure modules
- components.ts
  - `isForecastCounted(component, value)`.
  - `FeesInput`: NEW `knownFees?`, `uncoveredPayments?`, `pendingManual?`.
  - `ShippingInput.pendingManual?`, `PackagingInput.pendingManual?` (NEW).
  - Unchanged: `FeesInput.reconciliationPartial?`, `PackagingInput.pendingValued?`, `WaybillForecastInput.invoiced?`.
- plan.ts
  - `InvoiceLineFact.posted?` (NEW).
  - `TransactionFact.shopifyId?` / `parentShopifyId?` (NEW).
  - `PlanContext.revenueLate?`.
- diff.ts: `ActiveEntry.isLateCompletion?` (NEW). Identity rules: `cb:` is date-sensitive; `inv:` is sensitive to the late-completion flag.
- card.ts, list-params.ts, overrides.ts are unchanged.

## Data written (unchanged tables and keys)
- order_finance, order_finance_forecasts (non-partner rows, profit sign: costs negative), shipping_forecast_snapshots (insert only).
- finance_entries with keys:
  - `sale:<id>:net|tax|disc`, `fee:<id>`, `fxadj:<id>`
  - `cb:<id>:loss|tax|fee:v<n>`, `inv:<lineId>:m<n>`
  - `confirm:<orderId>:v<n>:products|shipping`, `stdcogs:<lineId>:v1`
  - WP2's `cogs:` / `val:` / `valc:`
- order_disputes, finance_change_log, discrepancies (chargeback_refund_overlap, chargeback_fee_overlap), audit codes as before.
- Order of writes in the sync: forecasts first, then the covering check, and the enqueue is the LAST write.
- NEW forecast bases written:
  - `manual` for an open order with a manual expense;
  - fee rows mixing `shopify` and `fee_rule` for a partly known open order;
  - weight rows kept for `forecast` / `allocated` open components.

## What downstream must call and when
- **Multi-order callers:** use `syncOrderFinanceMany`, or `lockFinanceOrders` before the loop. Never take a new FINO after an order's sync.
- **WP5:** after writing or rematching carrier_invoice_lines, call `syncOrderFinance` per order, or `syncOrderFinanceMany`. WP4 posts the `inv:` entries.
  - A document replaced or voided while the order is still open never counts as the waybill's first document.
- **WP3:** store `order_transactions.parent_transaction_id` for CAPTURE → AUTHORIZATION. Fee rows on an authorization cover its captures.
- **WP6:**
  - `syncExpenseEntries` refreshes order_finance of all of the expense's orders. Allocation weights are |forecast|.
  - For open orders, allocated or manual components are `forecast` (weights are kept).
- **WP8 / WP12b:**
  - Count a forecast row only if `isForecastCounted`.
  - Forecast fx date: fees and revenue use the D-25 revenue date, the rest use recognized_on, and open orders use today.
  - Entries of excluded and closed_unrecognized orders are period costs.
  - Add `isLateCompletion` to the WP12b parity tuple; the model now sets it like the app.
  - The model's `feeAllocations` take `expenseDate`.
- **WP10:** after an includeTestOrders change, call `resyncTestOrders(ctx)`.
- **WP11:** call rebuildValuationForDemo, then `rebuildOrderFinanceForDemo`.
- **Owner flows** pass `{ now: ctx.now() }`.

## i18n
- 239 keys per locale (uk + en); the completeness test passes.
- New this round: `financeOrders.list.profitNoRate` (plurals), `financeOrders.card.action.enterCost`, `financeOrders.card.action.importInvoice`, `financeOrders.card.action.addWaybill`.
- The fee-rules link reuses `financeOrders.actions.feeRulesLink`.

## Deviations
1. Recognition picks evidence by priority: handover → consume → placed_fallback.
2. Component reasons follow core MISSING_REASONS.
3. The chargeback fee is dated by decided_on (R2). A manual fee is skipped while a Shopify dispute fee exists, unless the discrepancy was resolved kept_both.
4. Digital lines are not in COGS required-ness.
5. Forecast rows are kept as allocation weights for allocated or awaiting components and are never counted. They are written before the covering check.
6. WP4 posts the invoice-line entries.
7. Excluded test orders keep their real costs with order_id (R5).
8. A non-UUID orderId is a no-op.
9. The order flag `packaging_accounted_in_total` requires a packaging total for the recognition month.
10. For open orders, valued packaging, invoiced shipping and manual expenses are forecasts (basis valuation / invoice / manual). Allocated components are `forecast` (basis allocated, `hasForecast: false`, rows are weights).
11. RC2 or a changed fee turns a settled fees value into partial.
12. The first document is tracked per waybill separately for delivery and duty, and only among active or posted lines (NEW).
13. A known 0,00 is shown when revenue is actual (shipping-paid, products), and NEW for any settled component with no entries.
14. NEW: fees are known per payment (§8.1). A CAPTURE counts as covered when its parent AUTHORIZATION has fees. A payment without fee rows uses its gateway rule, or the order is partial.
15. NEW: the «≈» before the forecast margin is added in code, not in the i18n string.
16. NEW: `cb:` identity includes original_on and fx_on; `inv:` identity includes is_late_completion.

## CORE REQUESTS
1. **F8 registry (contracts.ts), as last round:**
   - Add to `INTERNAL_POSTING_FUNCTIONS`:
     - sync.server: syncOrderFinanceAt, syncOrderFinanceMany, rebuildOrderFinanceForDemo
     - facts.server: loadOrderFinanceFacts, loadManagedEntries, loadOrderEntryTotals
     - forecast.server: countryAverageForecast, shippingForecastChain, freezeShippingSnapshots, kitPackagingForecast, unitForecastOf
   - Add `~/modules/order-finance/facts.server` and `~/modules/order-finance/forecast.server` to `INTERNAL_ONLY_MODULES`.
   - No new internal exports this round.
2. **tests/stage6/core/hooks-jobs.test.ts "still-stub modules":** WP4 is no longer a stub. Move its assertion to the implemented-hooks test.
3. **Optional:** change the contract type to `(tx, actor, orderId, opts?: {now?: Date})`.
4. **docs/stage6-design.md:**
   - Record deviations 7 and 9–16 in §21.5.
   - In §10.3 and §17.8, document that multi-order callers lock all FINO up front, and that weights are |forecast|.
   - In §7.1, state that country_average is a positive cost.
   - In §8.1, state that coverage is per payment, including the AUTHORIZATION → CAPTURE rule.
5. **Follow-up for WP6 (not edited):**
   - `allocationCandidates` treats an order as "already actual" when ANY entry of the category exists. A split-payment order (Shopify Payments fee entry + PayPal without fees) is therefore never a candidate for a PayPal period sum. Its PayPal rule forecast still counts in «≈ Прогноз» while the sum goes to other orders. That is double counting only in the preliminary total, and only in the split case.
   - Suggested fix: for the gateway dimension, require an existing `payment_fees` entry of the same gateway (`details.gateway`) before excluding an order.

## CROSS-PACKAGE FIXES
- **X1–X5:** as in the last round, unchanged this round:
  - X1: expenses/posting.server.ts syncs all of an expense's orders.
  - X2: partners.server.ts resync passes `now` and pre-locks.
  - X3: pre-lock in costing valuation/backfill, fee-rules, periods.
  - X4: allocation weights = |amount|.
  - X5: model excluded-branch / first document / duty fixes.
- **X6 (NEW): WP12a reference model**
  - Changes in tests/stage6/reference/model/order-posting.ts:
    - fees are known per payment, with `RefTransactionFact.parentId` (finding 2);
    - the first batch of late-known pre-recognition sales gets `isLateCompletion` (finding 10);
    - the share's `fx_on` is `feeAllocations[].expenseDate` when given (finding 11).
  - tests/stage6/reference/reference-rules.test.ts: a new describe with 3 tests.
  - Parity is also checked in review2-sync and allocation-i13.
  - Mutations R10, R11, R2m and R2g fail.

## TESTS OF OTHER PACKAGES that now fail (not edited)
- **PGlite: the same 17 tests as last round.** The names diff to nothing. They are fixtures that real WP4 overrides:
  - costing/hook-db, costing/review-db G18
  - partners/attribution-db
  - returns/sync-db, returns/stats-amounts-db
  - expenses/expenses-db R5, expenses/coverage-db ×2
  - expenses/allocation-db ×3, expenses/invariant-i16 ×3, expenses/reallocation-job ×3
- **PostgreSQL: those 18 plus 1 that fails intermittently.** The extra one is the PG concurrency test "an order sync deduped against a queued job holds it until commit" in expenses/reallocation-job.test.ts.
  - On its own it passes 2/2. With the whole file it failed in 2 of 3 runs.
  - Cause: the same class of artifact. The file hand-inserts order_finance and forecast rows; real WP4 (via X1) recomputes them and can queue another job.
- **Ready fix (unchanged), now verified for this file too:** add to each listed WP6 file
  `vi.mock("~/modules/order-finance/sync.server", () => ({ syncOrderFinance: async () => undefined, syncOrderFinanceAt: async () => undefined, syncOrderFinanceMany: async () => 0 }))`
  - On a scratch copy of reallocation-job.test.ts (deleted afterwards), all 7 tests passed in 3/3 runs on PostgreSQL.

# C. Check results (final code, all run)
- `npx tsc --noEmit -p .`: exit 0, no output.
- **Package tests:**
  - tests/stage6/order-finance on PGlite: 13 files, 12 passed and 1 skipped; 127 tests passed, 4 PG-only skipped.
  - The same folder on PostgreSQL: 13 files, 131 tests passed.
  - tests/stage6/order-finance + tests/pages/order-detail + tests/i18n + tests/stage6/reference on PGlite: 22 files passed, 1 skipped; 304 tests passed, 4 skipped.
- **Full vitest, PGlite:**
  - Test Files: 10 failed | 236 passed | 7 skipped (253).
  - Tests: 17 failed | 3069 passed | 44 skipped (3130).
  - The failures are exactly the 17 listed above.
- **Full vitest, PostgreSQL** (`TEST_DATABASE_URL=$TEST_DATABASE_URL`):
  - Test Files: 11 failed | 242 passed (253).
  - Tests: 19 failed | 3111 passed (3130).
  - The failures are the 18 known ones plus the intermittent one above. No WP4 test fails.
- `flock /tmp/stage6-build.lock npm run build`: exit 0, "Demo DB template ready: build/demo-db-template". Only the existing React Router future-flag and chunk-size warnings appeared.
- **Logs and scratch files:**
  - Logs are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/`: wp4r3-lite-1.log, wp4r3-pg-1.log, wp4r3-of-lite.log, wp4r3-of-pg.log, wp4r3-pkg-lite.log, wp4r3-build.log, wp4r3-tsc.log.
  - The scratch test `tests/_verify_wp4r3_realloc.test.ts` was deleted. The empty `tests/_verify_r5` and `tests/_verify_r6` directories are not mine.