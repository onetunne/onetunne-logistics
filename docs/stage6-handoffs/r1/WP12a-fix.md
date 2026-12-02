## WP12a review: all three findings are real and fixed

Each fix has regression tests. Since the first report I only edited files under `tests/stage6/reference/**`, made no CORE REQUESTS, and ran no git commands.

`tsc` exits 0 and my 4 test files pass (115 of 115). The full PGlite run has 7 failures, all in WP0's `tests/stage6/core` tests; none is in my package.

### Outcome per finding

**1. G9: (в), (и) and (к) were literal-against-literal — FIXED.**
- **New pure model of the carrier-invoice register:** `model/invoice-import.ts`. It covers:
  - the duplicate checks in §7.6 levels (а), (б) and (г);
  - "exactly one document posts per invoice number", in priority order: specification lines, then invoice lines, then the invoice total;
  - unmatched lines and lines with no number become `shipping_unallocated` (R4);
  - an invoice with only a total posts one `shipping_unallocated` entry;
  - a higher-priority document or a new version reverses the earlier entries through `reverseEntry`;
  - `control_total` and `invoice_total_mismatch`, plus the other discrepancy checks;
  - the step-3 summary;
  - later manual matching (`matchImportLine`, with match version +1).
- **`postOrder` now handles lines from replaced documents:**
  - `RefInvoiceLineFact` has new fields `reversedAt` and `matchVersion`.
  - A line replaced after recognition gives its entry plus a reversal (date and rate of the original).
  - A line replaced before recognition is never posted.
  - New versions are R2.
  - The shipping component counts only active lines.
- **G9 (в), (и) and (к) now run through `saveImport`.** New golden documents:
  - `G9_DOC_FILE` (rows (а)–(л) and «Разом»);
  - `_AGAIN` (same bytes) and `_V2` (same number and kind, different bytes);
  - `G9_DOC_CREDIT` for (з);
  - `G9_DOC_DUPLICATE` for (г);
  - `G9_DOC_1234_TOTAL` → `G9_DOC_1234_SPEC`;
  - `G9_DOC_1235`.
- **New `G9_EXPECTED` keys:**
  - `file`: the full summary including `noNumber {count: 1, amount: "40.00"}`, the discrepancy types, the 4 unallocated entries and the order lines;
  - `duplicateFile`, `sameBytes`, `sameNumberOtherBytes`;
  - `replacement`: only the new version's entries stay active; order o-a goes through `postOrder`;
  - `totalThenSpec`: −2 000,00 → reversal +2 000,00, then spec lines 1 990,00, mismatch 10,00, and the step-3 replacement line;
  - `similar`.
- **New rule tests:**
  - a late unallocated entry in a closed month;
  - «Разом» rows and zero rows are never posted, and customs duty with no order becomes `duties_paid`;
  - level (а) beats (б), and invoice-number normalisation includes NBSP;
  - a reversal in a closed month is a late entry with the original's `fx_on`;
  - a line replaced before recognition is never posted.

**2. G5: `production_cancelled` and `owner_standard` labels were missing — FIXED.**
- `RefExpense` has new fields `productionBatchId` and `batchNumber`; new function `postBatchWriteOff`.
- Batch entries carry `details = {kind: "production_cancelled", productionBatchId, batchNumber}` (R6).
- `inventory_loss` without a batch is refused, and a batch row can only be `inventory_loss` (§6.7 / §10.1). The error is `{ok: false, error: "categoryNotAllowed", category}`.
- The `cogs` component basis is now `owner_standard` when units are valued from `stdcogs`, otherwise `valuation`.
- `OrderCard.cogs.basis` is new, and `RefOrderMeta.components` now includes `basis`.
- Golden data:
  - `G5_CANCELLED_BATCH` now has id, batch, number, `enteredAt` and `expectedDetails`;
  - new `G5_NO_WRITEOFF_ORDER` and `G5_MIXED_BASIS_ORDER` (in `orders.ts`);
  - `G5_NO_WRITEOFF` now has `state`, `basis` and `entryBasis`.

**3. G11: no snapshot rule — FIXED.**
- **New `model/snapshots.ts`:**
  - `closeMonth` returns blockers (`month_not_past`, `order_not_final`, `missing_rate` per display currency). Otherwise it returns a closure plus one final snapshot per display currency (P&L report plus day rows), with version +1 after a reopen.
  - `monthReport`: a closed month returns its snapshot; a currency with no snapshot is computed live with `liveNotSnapshot: true`; an open month is live.
  - `rangeReport`: closed months use their snapshot day rows, open months use live rows, and the sum is exact (I15, partial months included).
- `PnlResult.raw = {factValue, forecastValue, prelimForecast}` is new: these are the additive values before the "—" rule.
- **Golden data:**
  - `G11_SERVICES_EXPENSE` (services 300,00 UAH on 10.10);
  - `G11_RATES_LATER` (EUR 10.10 received after closing; made-up USD rates);
  - `G11_EXPECTED.snapshots` (UAH 3582.11; EUR 73.87, live would be 73.89) and `addedCurrency` (USD live, flag set, 86.33);
  - `november` (EUR −40.50, UAH −1968.30), `octNovEur` 33.37, and `reopen` (version 2 = 73.89, version 1 kept).
  - All derived values were computed independently with Python Decimal and match.
- **New property test:** "I15 with closed months from snapshots", 40 seeded journals with rates changed after closing. It also asserts that live and snapshot actually differ in some cases.

---

## Complete updated hand-off for WP12a

### Files (all under `tests/stage6/reference/`)
- **Model** (`model/`): `money.ts`, `dates.ts`, `fx.ts`, `categories.ts`, `journal.ts`, `order-posting.ts`, `pnl.ts`, `order-card.ts`, `shipping.ts`, `invoice-import.ts` (new), `snapshots.ts` (new), `rankings.ts`, `forecast.ts`, `costing.ts`, `partners.ts`, `dynamics.ts`, `scenario.ts`, `index.ts` (re-exports everything and documents how app rows map to the model; now three levels).
- **Golden** (`golden/`):
  - `rates.ts` (+ `G11_RATES_LATER`)
  - `orders.ts` (+ `G5_NO_WRITEOFF_ORDER`, `G5_MIXED_BASIS_ORDER`)
  - `journals.ts`
  - `shipping.ts` (G9 import documents, `G9_CANDIDATES` with `waybillId` / `forecast` / `weightGrams`, `G9_ORDER_INFO`, `G9_ORDER_A`, extended `G9_EXPECTED`)
  - `costing.ts`
  - `misc.ts` (+ `G11_SERVICES_EXPENSE`, extended `G11_EXPECTED`)
  - `index.ts` (`ORDER_EXPECTED`, `GOLDEN_CASE_IDS`)
- **Tests:**
  - `reference-golden.test.ts`: 64
  - `reference-rules.test.ts`: 36
  - `reference-properties.test.ts`: 10
  - `reference-independence.test.ts`: 5 (no imports from `app/` or `~/`; no email or phone numbers in golden data; 44 categories)

### Public API (everything is pure)
Nothing is a `requireFinance` service or an internal posting function. Nothing touches the DB or an actor. No tables or idempotency keys are written. Model keys only follow the §14.5 format for readability.
- **money:**
  - `cents(s): bigint`, `str(c): string`, `abs`, `sum`, `divRound(n, d)`, `mulDiv(a, num, den)`
  - `allocate(total, weights[]): bigint[]`
  - `percent1(num, den): string|null`, `ratio(num, den, digits = 2)`
  - `Rational`, `rational`, `rAdd`, `rMul`, `rSub`, `parseDecimal`, `rGreater`
- **dates:** `kyivDate`, `instantMs`, `addDays`, `daysBetween`, `eachDay`, `monthOf`, `monthStart`, `monthEnd`, `addMonths`, `monthsBetween`, `isoWeek`, `bucketKey(date, "day"|"week"|"month"|"year")`
- **fx:**
  - `digitsOf(c): 0|2`, `isValidAmountFor`
  - `rateFor(rates, currency, date, {mode?, fallbackDays? = 7}): RateHit|null`
  - `convert(aCents, from, to, fxOn, ctx): bigint|null`
  - `sumConverted(items, target, ctx)`, `fxConversionDifference(sold, received, date, ctx): string|null`, `impliedRatio`
- **journal:**
  - `RefEntry`, `RefMonthClosure`, `isMonthClosedAt`, `postingDates`, `reverseEntry(e, postedAt, closures)`, `activeEntries`, `appendIdempotent`, `assertUniqueKeys`
  - `allocateDaily(amount, from, to)`
  - `postExpense(RefExpense, closures): {ok: true, entries} | {ok: false, error: "monthClosed", month} | {ok: false, error: "categoryNotAllowed", category}`
  - `RefExpense.productionBatchId?`, `RefExpense.batchNumber?`
  - `postBatchWriteOff({id, productionBatchId, batchNumber, amount, currency, date, enteredAt}, closures): ExpenseResult`
  - `manualEntryAllowed`, `allocatePeriodSum`, `fxConversionEntry`
  - `profitLabel(from, to, closures, at): "net_profit"|"profit_after_costs"`
- **order-posting:**
  - `postOrder(RefOrderFacts, asOf, {rateDatePolicy?, includeTestOrders?, closures?, partnerHoldDays?}): {order, entries, forecasts}`
  - `RefInvoiceLineFact` now has `matchVersion?` (key `inv:<id>:m<n>`) and `reversedAt?`
  - `profitStateOf`, `reconcile(...): string[]`, `paidByCustomer(transactions)`
- **invoice-import (new):**
  - `emptyImportLedger()`, `normalizeInvoiceNumber(raw)`
  - `saveImport(ledger, doc: RefCarrierDocument, ctx: ImportContext, opts?: {replace?: {reason}, confirmSeparate?: {reason}}): ImportResult`
    - success: `{ok: true, ledger, document, summary, discrepancies}`
    - refusal: `{ok: false, error: "invoice_number_required"|"same_file"|"same_number_kind"|"reason_required"|"similar_document", existingDocumentId, summary}`
  - `previewImport(...)` → `{refusal, summary}` (step 3, writes nothing)
  - `matchImportLine(ledger, lineId, {orderId, waybillId}, at, closures?)`
  - `activeOrderLines(ledger, orderId?)`, `orderInvoiceLines(ledger, orderId)` (this is the `postOrder.invoiceLines` input, reversed lines included)
  - `ImportContext = {candidates, orders?: Record<orderId, {shippingPaid?, manualShipping?, manualDuties?}>, closures?, fx?, variance?, production?}`
  - `ImportSummary = {lines, matched, unmatched, ambiguous, errors, duplicates, discrepancies, noNumber: {count, amount}, totalRows, totalsByCurrency, posting, controlTotal: {amount, lines, mismatch}|null, replaces: {documentId, reversedCost, newCost, lines}|null}`
- **snapshots (new):**
  - `dayRows(j, from, to, currency, ctx)`
  - `closeMonth(j, {month, closedAt, displayCurrencies, ctx, allConfirmedWithTaxes, previous?}): {ok: true, closure, snapshots} | {ok: false, blockers}`
  - `monthReport(month, currency, {journal, ctx, snapshots, closures, at}): {source: "snapshot"|"live", liveNotSnapshot, version, report}`
  - `rangeReport(from, to, currency, sources): {parts, columns, profit: {fact, forecast}, raw}`
- **pnl:**
  - `pnlReport(j, {from, to, currency, ctx}): PnlResult`. Columns are final / preliminary / incomplete / period / total. It also returns:
    - profit fact and forecast with coverage (+ new `raw`);
    - gross profit and margin;
    - order margin, and period margin (90 % threshold with coverage %);
    - "not counted", the estimate row, completeness, and unconverted entries.
  - `orderProfit`, `averageCheck`, `averageOrderProfit`, `profitByStates`, `compareValues`, `Converter`, `columnOf`
  - `RefOrderMeta.components[c] = {state, basis?}`
- **order-card:** `orderCard(j, orderId, currency, ctx, transactions?)`; `cogs` now includes `basis`.
- **shipping:**
  - `normalizeWaybill`
  - `matchWaybill(raw, carrier, candidates): {code, norm, orderId, candidate}` (`candidate` is new)
  - `MatchCandidate` has new optional `waybillId`, `forecast`, `weightGrams`
  - `amountVsForecast`, `weightMismatch`, `shippingLoss`, `duplicatesInFile`, `similarDocument`, `invoiceTotalMismatch`, `manualCostExists`, `countryAverage`, `chooseFrozenForecast`, `shippingStats`, `paidVsActual`
- **rankings:** `productRanking`, `countryRanking`, `modelColorRanking`, `modelStockCost`, `soldUnitCost`, `partnerPerformance`, `orderShippingSummary`
- **forecast:** `forecast(ForecastInputs)`, `forecastInputsFromJournal(j, today, currency, ctx, {firstDataOn?, confirmedNone?})`, `variableRatio`
- **costing:** `runCosting(CostMovement[], {currency?, ctx?, itemKind?, orderStandards?})`, `stockValueAt`, `batchLineTargets`, `splitTargetByReceipts`, `effectTotals`
- **partners:** `partnerBase`, `commissionFor`, `partnerEventsFrom`, `partnerLedger`, `partnerPayback`
- **dynamics:** `salesDynamics`, `returnRate`, `paidNotShipped`
- **scenario:** `journalFrom(postings, extraEntries?)`, `postOrders`

### What downstream must do
- **WP12b:**
  - Import `tests/stage6/reference/golden` for the inputs and expected values of G1–G19 and recreate those facts in the app.
  - For I5, map `finance_entries`, `order_finance` and `order_finance_forecasts` to `RefEntry` / `RefOrderMeta` / `RefForecast` (the mapping is in `model/index.ts`). Compare entries by the tuple (orderId, category, amount, currency, recognizedOn, fxOn).
  - For G9, feed each `G9_DOC_*` document through the app's import (WP5) in the order the tests use, and compare `carrier_invoices` / `finance_discrepancies` / `finance_entries` with `saveImport`'s ledger plus `postOrder` on `orderInvoiceLines`. After a replacement, compare active entries (`activeEntries`).
  - For G11, compare WP8's snapshots, `monthReport` and range aggregator with `closeMonth` / `monthReport` / `rangeReport`.
  - The generators in `reference-properties.test.ts` (`rng` and the others) can be reused.
- **WP4, WP5, WP8, WP10:** nothing to call. The interpretations below are the expected behaviour WP12b will check.

### i18n
None. The package has no user-visible text.

### Interpretations where the design is ambiguous
Items 1–13 are unchanged from my first report; 14–24 are new. WP4, WP5 and WP8 should match these or raise them with the lead.
1. Profit "Факт" is "—" (null) when the period has orders but none is final. "≈ Прогноз" is null when none is final or preliminary.
2. "за N з M" counts orders that have profit-affecting entries in the period; memo entries do not count.
3. Period margin = profit ÷ NR of the same set of orders, shown only when that set covers ≥ 90 % of all recognized NR; coverage is a whole-number %.
4. Gross profit fact covers orders whose revenue and COGS are settled, plus the period `cogs_adjustment`. The margin excludes that adjustment.
5. Average check and average order profit use "orders of the period".
6. The "Оцінка" (`order_snapshot`) estimate is a separate row; the order stays `incomplete`.
7. Shipping invoice dates:
   - the first document of a waybill is R1, or R3 for a late completion;
   - credits, `return_delivery` / `redirect`, later documents and new versions are R2;
   - the first document stays "first" after it is replaced.
8. Forecasts convert at the recognition date, except revenue and fee forecasts, which use the revenue fx date.
9. §12.3 forecast:
   - each category is rounded once, and profit = revenue − Σ categories;
   - fixed groups are advertising, platform, taxes, salaries, services, and other;
   - G17(b) assumes taxes, salaries and other are confirmed zero.
10. Costing engine:
    - returned units of a sale that had no cost complete their own layer;
    - a valued return closes a deficit first;
    - a surplus with an empty pool closes a deficit by quantity;
    - a material's share of a batch revaluation goes to `inventory_loss`;
    - completion of `fx_pending` layers is not modelled.
11. Partner payouts cover orders first-in-first-out by `hold_until`, including orders still in hold, so the balance can go negative.
12. An order-card line with no entries returns `converted: null`.
13. Values I added that are not in §20.1 are marked "вигаданий" / "похідне" in the golden files.
14. Import row codes:
    - `matched`, `shipment_not_handed_over` and `order_not_recognized` post to the order; the last two also get a discrepancy, and `postOrder` gives R5 for an order cancelled before handover;
    - `shipment_cancelled`, `unmatched_waybill`, `invalid_number`, `ambiguous_match`, `carrier_mismatch` and no-number rows go to `shipping_unallocated` (`customs_duty` with no order → `duties_paid` with null order) until matched manually or «Прийняти як витрату замовлення».
15. Both rows of an in-file duplicate are posted until the owner decides.
16. Unallocated and total-only entries are system facts: dated in a month closed at import time → late entry.
17. `amount_vs_forecast` is per waybill over all active order lines of the §7.7 cost types. `shipping_loss` is per order over the shipping-cost types (delivery, additional_service, storage, insurance, other, credit). Both compare in UAH; the check is skipped when a rate or the paid amount is missing.
18. `invoice_total_mismatch` = `control_total` − Σ lines of the posting document, assuming the lines are in the total's currency.
19. A replaced line is reversed with the original's date and rate. If it was replaced before recognition, it is never posted.
20. COGS basis:
    - `owner_standard` if any valued unit comes from `stdcogs` (mixed order too);
    - otherwise `valuation`.
21. `inventory_loss` can be entered only through `postBatchWriteOff` / `productionBatchId`. A batch row can only be `inventory_loss`.
22. Month close:
    - blockers modelled: month not past, a recognized order not final, an entry with no rate for some display currency (a fallback rate within 7 days counts as a rate);
    - the confirmation checklist is the single flag `allConfirmedWithTaxes`;
    - after a reopen, the latest snapshot version taken at or before the viewing moment is used.
23. The range "—" rule is applied to the aggregated day coverage.
24. A rate obtained after closing never changes the snapshot (G11: EUR 73.87 snapshot vs 73.89 live).

### CORE REQUESTS
None.

### Check results
- **`npx tsc --noEmit -p .`:** exit 0, re-run after the last edit.
- **My tests** (`npx vitest run tests/stage6/reference`): 4 files, 115 of 115 passed.
- **Full `npx vitest run` on PGlite, run twice:** 234 files — 224 passed, 4 failed, 6 skipped; 2957 tests — 2912 passed, 7 failed, 38 skipped. The same 7 failures appear in both runs, all in WP0's `tests/stage6/core` files, none in `tests/stage6/reference`:
  - `demo-reset.test.ts` (2)
  - `hooks-jobs.test.ts` (2; stubs no longer no-ops, e.g. `completeFxPendingLayers`)
  - `services.test.ts` (1)
  - `settings-routes.test.ts` (2)
- **PostgreSQL run and build:** not run. The package is not PG-marked and owns no pages or routes.

Logs:
- /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp12a-review-full-pglite.log
- /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp12a-review-full-pglite-2.log