# Раунд 3 — WP5: звіт виконавця (англ.)

Стан: реалізацію завершено; **незалежного огляду ще не було** (раунд призупинено власником 2026-12-01 перед оглядами).
Тимчасові файли виконавця (`<scratchpad>`) у репозиторій не входять.

# WP5 final report: shipping costs, carrier invoice import, statistics (stage 6, round 3)

**Scope and limits.** This covers branch `claude/stage-6-finance-analytics` in /home/user/onetunne-logistics. No commits were made and no git command changed the tree. Nothing external was called: no Shopify, NBU or Nova Post requests, no real database (only PGlite and the local test PostgreSQL), and no real waybills were created. **There are no real Nova Post invoice or specification samples.** The column profiles come only from the §7.3 header dictionary and are versioned. The format has NOT been checked against real files, and the pages say so.

**Main outcome.**
- WP5 is fully implemented.
- tsc reports 0 errors and the build passes.
- Full suite: PGlite 3209 passed / 49 skipped; PostgreSQL 3258 passed (exact counts in section 10).
- The Worker works on the built server.
- Rules 3 and 10 are kept as current behaviour, documented and pinned by tests. The real fixes belong to WP6/WP4 and are listed under CORE REQUESTS.
- There are no cross-package fixes.

## 1. Files

### New files
- **app/modules/finance-import/**
  - Pure modules: `carriers.ts`, `classify.ts`, `discrepancy-actions.ts`, `file-kind.ts`, `limits.ts`, `money-utils.ts`, `profile.ts`, `rows.ts`, `types.ts`, `values.ts`.
  - Server modules: `import.server.ts`, `invoices.server.ts`, `parse.server.ts`, `plan.server.ts`, `posting.server.ts`, `profiles.server.ts`, `sample.server.ts`, `upload.server.ts`, `xlsx.server.ts`, `zip-guard.server.ts`.
- **app/modules/shipping-costs/**: `estimates.ts`, `estimates.server.ts`, `stats.ts`, `stats.server.ts`.
- **workers/xlsx-parse.mjs**: parses XLSX and CSV in a Worker. It is loaded from `path.join(process.cwd(),'workers/xlsx-parse.mjs')`, with a 15 s timeout that terminates the Worker and a 256 MB resource limit.
- **tests/stage6/import/**:
  - `helpers.ts`, `hostile-files.ts`
  - `golden-g9.test.ts`, `parse-security.test.ts`, `values-rows.test.ts`
  - `services-db.test.ts`, `concurrency-pg.test.ts`, `shipping-source-rules-db.test.ts`
- **tests/stage6/shipping/**: `estimates-db.test.ts`, `golden-g15.test.ts`, `pages.test.ts`.

### Changed files
**Pages** (the former WP0 stubs are now implemented):
- `app/pages/finance-shipping.tsx`
- `app/pages/finance-shipping-import.tsx`
- `app/pages/finance-shipping-invoice.tsx`
- `app/pages/finance-shipping-sample.tsx`

**i18n:** `app/i18n/messages/finance-shipping.ts`.

**Stage 3 (additive only):**
- `app/integrations/carriers/types.ts`: adds `CarrierReportedCost` and `CreatedShipment.reportedCost?`.
- `app/integrations/carriers/nova-post/mapping.ts`: adds `cost` to the created response and `reportedCostFromCreated`.
- `app/integrations/carriers/nova-post/adapter.server.ts`: attaches `reportedCost`.
- `app/integrations/carriers/test-carrier.ts`: adds `TEST_CARRIER_COST_CURRENCY` and `testCarrierReportedCost`. The cost is remembered per reference and also returned by `findShipmentByReference`.
- `app/modules/shipments/waybill.server.ts`: `markCreated` calls `recordCarrierEstimate`.

**Stage 3 tests (assertions added only):**
- `tests/stage3/nova-post-adapter.test.ts`: the 201 → created expectation gains `reportedCost` (the fixture has `cost: 410`); new garbage-cost test.
- `tests/stage3/nova-post-mapping.test.ts`: two new tests.

**Docs:** `docs/stage6-design.md`, appended only:
- «Відхилення раунду 3 (WP5)» at the end of §21.5;
- test rows in §20.2 and §20.3.

## 2. Public API

### Services that call `requireFinance` first
Pages may import these.

**Statistics** (`app/modules/shipping-costs/stats.server.ts`):
- `loadShippingStatistics(ctx: Pick<ServiceContext,"db"|"actor"|"mode">, input: {from: string; to: string; currency?: string|null}): Promise<ShippingStatsPage>` (view)
  - `ShippingStatsPage` fields: `period`, `stats: ShippingStatistics`, `perOrder{recognizedOrders, ordersWithActual, average|null, withoutWaybill}`, `paidVsActual{orders, paid, actual, difference}|null`, `unallocated{amount, entries}`, `openLossDiscrepancies`, `limitations{noAppShipments, mode}`, `unconverted`.

**Import wizard** (`app/modules/finance-import/import.server.ts`; manage):
- `inspectImport(ctx, {upload: UploadInput; carrierCode: string; sheetIndex?: number; headerRow?: number; parse?: ParseUploadOptions}): Promise<InspectResult | {ok:false; refusal: ImportRefusalView}>`
  - `InspectResult` includes `headerCells: string[]`, which is the full normalized header used for the profile signature.
- `checkImport(ctx, input: CheckImportInput): Promise<CheckResult | {ok:false; refusal}>`
  - `CheckImportInput` = `{upload, meta: RawImportMeta, mapping: RawMapping{sheetIndex, headerRow, profile}, replace?: {reason}|null, confirmSeparate?: {reason}|null, replaceInvoiceId?: string|null, parse?}`.
  - `CheckResult` = `{ok:true, sha256, refusal|null, invoiceNumber, summary, replaces, postingBy, discrepancyTypes, manualConflicts, controlMismatch, rows, rowErrors, forecastVsActual}`.
- `saveImport(ctx, input: SaveImportInput): Promise<SaveImportResult>`
  - `SaveImportInput` = `CheckImportInput` plus `{operationId: uuid; expectedSha256: string; confirmTotalMismatch?: boolean; replaceManual?: boolean}`.
  - `SaveImportResult` is one of:
    - `{status:"saved"; invoiceId; version; lines; matched; discrepancies; posting; manualReplaced; manualKept}`
    - `{status:"duplicate"; invoiceId}`
    - `{status:"refused"; refusal}`
  - The refusal code maps to the i18n key `financeShipping.refusal.<code>`.

**Invoices** (`app/modules/finance-import/invoices.server.ts`):
- `listCarrierInvoices(ctx, {status?: "active"|"all"; limit?}): Promise<InvoiceListItem[]>` (view)
- `getCarrierInvoice(ctx, invoiceId, {q?, status?}): Promise<InvoiceDetail>` (view; throws `NotFoundError`)
- `orderWaybillOptions(ctx, orderRef)` (view; returns no money)
- `matchInvoiceLine(ctx, {lineId, order, waybill?: "shipment:<id>"|"external:<id>"|null, expectedMatchVersion, reason?}): Promise<{matchVersion; orderId}>` (manage)
- `ignoreInvoiceLine(ctx, {lineId, reason, expectedMatchVersion, resolution?: "not_ours"|"marked_duplicate"}): Promise<{matchVersion}>` (manage)
- `actOnInvoiceDiscrepancy(ctx, {discrepancyId, action: DiscrepancyAction, note?, expectedVersion?}): Promise<{done:true}>` (manage)
  - Only actions returned by `discrepancyActionsFor(type, status, hasLine)` are allowed; anything else gives `financeShipping.error.actionInvalid`.
- `voidCarrierInvoice(ctx, {invoiceId, reason, expectedVersion?}): Promise<{voided; nextPostingId}>` (manage)

**Profiles** (`app/modules/finance-import/profiles.server.ts`):
- `listImportProfiles(ctx, carrier?)` (view)
- `saveImportProfile(ctx, {carrierCode, name, headerCells, sheet, headerRow, config}): Promise<{id; version}>` (manage)

**Demo sample** (`app/modules/finance-import/sample.server.ts`; view; demo only, otherwise `NotFoundError`):
- `loadDemoSampleLines`
- `buildDemoSample(ctx, "csv"|"xlsx"): Promise<{body; contentType; fileName}>`

**Upload and parsing (no money returned):**
- `readLimitedForm(request, limit?)` (`upload.server.ts`): returns 413 on Content-Length and also counts the actual bytes read.
- `formFileBytes` (`upload.server.ts`)
- `parseUpload` (`parse.server.ts`)

### Internal functions (F8)
These do not check the actor and return no money. No page or route imports them (checked with grep).
- `recordCarrierEstimate(tx: Tx, input: {shipmentId, carrierCode, reportedCost, chargeableWeightGrams, mode, capturedAt}): Promise<{written: boolean}>` (`shipping-costs/estimates.server.ts`)
  - Runs in a savepoint and never throws.
- In `finance-import/posting.server.ts`:
  - `postDocumentPeriodEntries(tx, actor, invoiceId, {now, vatPayer}): Promise<{inserted; reposted}>`
  - `unpostDocumentPeriodEntries(tx, actor, invoiceId, {now, reasonCode, lineIds?}): Promise<{reversed}>`
  - `activePeriodEntryIds`, `orderIdsOfInvoices`, `invoiceTotalKey`
- `autoResolveForInvoice(tx, ctx, invoiceId): Promise<number>` (`import.server.ts`)
- **Exception — returns money:** `buildImportPlan(db, BuildPlanInput): Promise<ImportPlan>` and `loadCandidates` (`plan.server.ts`) are internal readers that return money. They are called only from manage services. See CORE REQUEST 1.
- `findProfileBySignature(db, carrier, signature)` (`profiles.server.ts`) returns no money.

### Pure functions
- **Statistics** (`shipping-costs/stats.ts`):
  - `computeShippingStatistics(waybills: readonly StatWaybillInput[], opts: {currency; rate: ScaledRate; variance: {percent; minMinor}; paidByOrder?; countryOfOrder?}): ShippingStatistics`
  - `divRound`, `percent1`
- **Estimates** (`shipping-costs/estimates.ts`): `validReportedCost`, `estimateSourceFor`.
- **Discrepancy actions** (`finance-import/discrepancy-actions.ts`): `discrepancyActionsFor`, `isShippingDiscrepancy`, `SHIPPING_DISCREPANCY_CODES`, `DISCREPANCY_ACTIONS`.
- **Profiles** (`finance-import/profile.ts`): `COLUMN_TARGETS`, `carrierImportProfileSchema`, `suggestColumns`, `findHeaderCandidates`.
- **Values** (`finance-import/values.ts`): amount, date and waybill-number parsers.
- **Matching** (`finance-import/classify.ts`).
- **Stage 3 mapping:**
  - `reportedCostFromCreated(response, {tariffCurrency, deliveryType?, payerType?}): CarrierReportedCost|null`
  - `testCarrierReportedCost(grams): CarrierReportedCost|null`

## 3. Data written
**Shipment estimates.**
- `shipment_cost_estimates`: kind `carrier_reported`, unique on `(shipment_id, kind)`, written with ON CONFLICT DO NOTHING.
- `shipments.service_code`: written only when it is still null.

**Carrier documents and lines.**
- `carrier_invoices`: version, `replaces_id`, `parent_invoice_id`, posting, status `active` / `replaced` / `voided`.
- `invoice_number_norm`: credit notes are stored as `CN:<n>`.
- `carrier_invoice_lines`: unique on `(invoice_id, sheet, row_number)`.
  - `match_status` is `matched`, `manual`, `unmatched`, `ambiguous`, `invalid` or `ignored`.
  - `match_version` drives the entry keys.
  - «Разом» rows are stored with `line_kind = total`.

**Finance entries.**
- Order lines get `inv:<lineId>:m<n>`, posted by WP4 `syncOrderFinanceMany` after each write.
- Lines without an order become `shipping_unallocated` (customs duty becomes `duties_paid`), dated by service date or invoice date. They use `repostEntries` with the key `financeKeys.invoiceLine(lineId, matchVersion)`.
- An invoice with only a total gets the key `inv:<invoiceId>:m1:total`.
- Reversals go through `reverseEntries`.

**Other tables.**
- `finance_discrepancies`: `details.invoiceId`, keyed by `discrepancyKey`.
- `finance_change_log`: `carrier_invoice` (create / replace / void), `invoice_line_match` (match / unmatch), `import_profile`.
- `audit_log`: `finance.invoice_imported`, `invoice_replaced`, `invoice_voided`, `invoice_line_matched`, `invoice_line_ignored` (no amounts).
- `order_external_waybills`: source `manual`, written by manual matching.
- `carrier_import_profiles`: versioned; the previous version is deactivated.
- Manual expenses: «Замінити ручну» voids them through WP6 `voidExpense`.

**Locks.** FIMP on `(carrier, account, base number)` → FIOP on the expense → `lockFinanceOrders` on the whole set before the first sync.

## 4. What downstream packages must call
**WP8 (logistics analytics).**
- Use `loadShippingStatistics(ctx, {from, to, currency})`. The unit is the waybill; the period is by order recognition date.
- Or use the pure `computeShippingStatistics` over its own inputs.
- I5 parity with the model `shippingStats` over 1000 random sets is in `tests/stage6/shipping/golden-g15.test.ts`.
- A forecast counts only from `shipping_forecast_snapshots`. «Прогноз vs факт» uses frozen forecasts only.

**WP11 (demo invoice fixture).** In `seedDemoFinance`:
- Call `checkImport` then `saveImport` with an owner actor in demo mode.
- `upload: {kind:"text", text: <CSV from app/db/seed/fixtures/demo-carrier-invoice-1.ts>}`
- `mapping: {sheetIndex:0, headerRow:3, profile: DEMO_SAMPLE_PROFILE}` if the fixture uses the sample layout: a title row, an empty row, then the header `Номер ЕН;Дата послуги;Послуга;Вага, кг;Сума;Валюта`, `;` separator, decimal comma, a «Разом» row.
- Carrier `test` (demo) or `nova_post`; `operationId` must be a deterministic UUID; `expectedSha256` comes from `checkImport`.
- The Worker is needed; it works under Vitest and on the built server.
- `buildDemoSample` shows the exact format.

**WP12b.**
- G9 (а)–(л) and G15 already run through the real services against the WP12a model (`golden-g9.test.ts`, `golden-g15.test.ts`).
- Reusable helpers are in `tests/stage6/import/helpers.ts`: `createShipOrder`, `importDocument`, `csvOfDocument`, `TEST_PROFILE`, `ctxAt`, `activeEntriesWhere`.

## 5. i18n
Module `app/i18n/messages/finance-shipping.ts`, uk and en, 300 keys each. The completeness test passes.

| Family | Keys |
|---|---|
| `page.*` | 8 |
| `kpi.*` | 12 |
| `section.*` | 8 |
| `col.*` | 22 |
| `fva.*` | 5 |
| `invoices.*` | 1 |
| `posting`, `notPosting` | 2 |
| `discrepancies.*` | 2 |
| `basis.*` | 3 |
| `carrier.*` | 2 |
| `kind.*` | 3 |
| `invoiceStatus.*` | 3 |
| `chargeType.*` | 9 |
| `import.*` | 93 |
| `target.*` | 12 |
| `code.*` | 12 |
| `rowError.*` | 8 |
| `refusal.*` (includes `same_number_kind.<kind>`) | 32 |
| `error.*` | 14 |
| `invoice.*` (includes `invoice.notFound`) | 33 |
| `action.*` | 11 |
| `result.*` | 5 |

Shared labels come from `financeLabelKeys`.

## 6. Decisions on CI2-fix2 §B rules 3 and 10

**Rule 3 (orders with several waybills or carriers).**
- Decision: keep ONE predicate for WP4 and WP6. Any matched charge line of an active, posting document counts as fact.
- After an invoice line for one waybill:
  - the share goes stale (`awaiting_reallocation`);
  - reallocation moves the whole sum to the other candidates;
  - the order becomes `partial`: «Факт» shows only the invoice line, and the uninvoiced waybill appears as «≈».
- Accepted limitation:
  - If a period sum of the same month covers that uninvoiced waybill, its cost is counted twice in «≈ Прогноз», but never in «Факт».
  - The order stays not final until the waybill gets an invoice line or a manual cost.
- Test: `shipping-source-rules-db.test.ts`. The fix belongs to WP6/WP4 (CORE REQUEST 3).

**Rule 10 (owner marks).**
- Decision: the mark wins and the component is `not_applicable`.
- With no forecast the weight is 0, so under forecast weights the order gets no share. The test checks this and that the shares sum exactly to the period sum.
- Remaining case: a mark set after allocation, or revenue weights when all weights are 0. The share stays until the next reallocation, and the sum stays exact.
- Excluding these orders from candidates is CORE REQUEST 4.

## 7. Deviations from the design (recorded in §21.5)
1. **No real samples.** Profiles come from the dictionary only. The demo sample is fictional, demo only (404 in production), and says so in its first line.
2. **Credit notes have their own number group `CN:<n>`.** Otherwise the partial unique index «one posting document per number» would not let a credit note post alongside the invoice. Parent links and the similarity check use the base number.
3. **Total-only key is `inv:<invoiceId>:m1:total`.** It reuses `financeKeys.invoiceLine` with the part `total`.
4. **Unallocated lines are posted by WP5.**
   - The amount is excluding VAT for a VAT payer, as in WP4.
   - Order lines are posted only by WP4.
   - «Разом» rows are stored for reconciliation only.
5. **Recorded as resolved discrepancies.**
   - Save is refused when there are row parse errors (`row_errors`).
   - A mismatch with the invoice total is saved only with explicit confirmation; `invoice_total_mismatch` is recorded as resolved «confirmed».
   - «Підтвердити як окремий» records `similar_document` as resolved with the reason.
6. **«Замінити ручну» runs inside the save transaction.** If voiding the manual expense fails, `manual_cost_exists` stays open.
7. **CSV is also parsed in the Worker.** The file is never stored; step 4 checks the SHA-256 (`file_changed`).
8. **Discrepancy actions come only from the §7.5 table.**
   - Not-found invoice page: an unknown invoice shows «Документ не знайдено» (200, `detail: null`) instead of a 404. Reason: the core route test calls the page with a dummy UUID.
   - Unallocated KPI: with no imported document it shows «Немає даних» instead of 0,00.
9. **Stage 3 changes are additive only.** A garbage estimate never fails or duplicates a waybill (`estimates-db` and stage-3 tests).
10. Rules 3 and 10 are documented as in section 6.

## 8. CORE REQUESTS
1. **F8 registry** in `app/modules/finance/core/contracts.ts`.
   - Add to `INTERNAL_POSTING_FUNCTIONS`:
     - `recordCarrierEstimate: "~/modules/shipping-costs/estimates.server"`
     - `postDocumentPeriodEntries: "~/modules/finance-import/posting.server"`
     - `unpostDocumentPeriodEntries: "~/modules/finance-import/posting.server"`
     - `autoResolveForInvoice: "~/modules/finance-import/import.server"`
   - Add to `INTERNAL_ONLY_MODULES`:
     - `"~/modules/shipping-costs/estimates.server"`
     - `"~/modules/finance-import/posting.server"`
     - `"~/modules/finance-import/plan.server"` (`buildImportPlan` and `loadCandidates` are internal readers without `requireFinance`)
   - Optionally note `findProfileBySignature` (returns no money).
2. **Optional:** `financeKeys.invoiceTotal(invoiceId)` producing `inv:<invoiceId>:m1:total`.
3. **Rule 3, for WP6 and WP4.**
   - In `allocation.server.ts`, make an order a candidate of carrier X's sum when it has at least one uninvoiced waybill of carrier X. Uninvoiced means a created shipment or external number with no active posting matched charge line.
   - Apply the same-category entry exclusion per carrier.
   - In WP4 `shippingComponent`, when `covering === "allocated"`, use only uninvoiced waybills as weights.
   - Add a regression test.
4. **Rule 10, for WP6.** In `allocationCandidates`, for shipping categories, also require:
   - no `recipient_pays` / `no_shipping_cost` override;
   - at least one shippable line;
   - optionally, not every waybill has payer Recipient.

   WP4 then gets `stale_share` and reallocation for free.
5. **Optional, `tests/stage6/core/settings-routes.test.ts`.** Move `finance-shipping`, `finance-shipping-import` and `finance-shipping-invoice` from `ROUND0_STUBS` to the "done" list.

## 9. CROSS-PACKAGE FIXES
None.

## 10. Check results
| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | 0 errors |
| WP5 package tests (`tests/stage6/import` + `tests/stage6/shipping`), PGlite | 8 files passed, 1 skipped (PG-only); 82 tests passed, 4 skipped |
| WP5 package tests, PostgreSQL | 9 files, 86 tests passed |
| Package tests + `tests/stage3/nova-post-*`, `tests/carriers`, `tests/i18n`, `tests/stage6/core` (PGlite) | 34 files passed, 2 skipped; 629 passed, 9 skipped |
| Full `npx vitest run`, PGlite | 262 files passed, 8 skipped (270); 3209 tests passed, 49 skipped (3258) |
| Full suite, PostgreSQL | 270 files, 3258 tests, all passed |
| `flock /tmp/stage6-build.lock npm run build` | passed; `demo-db-template` ready |

**Run order.** The PGlite full run started before the last client-only wizard edit (passing the replace / confirm-separate flags explicitly on recheck) and before the docs edit. The PostgreSQL full run, tsc, build, package tests and the built-server check all ran after those edits.

**Per-file test counts** (86 total): parse-security 17, values-rows 15, golden-g9 10, estimates-db 6, golden-g15 4, services-db 16, concurrency-pg 4, shipping-source-rules 3, pages 11.

**Built-server check.** Run as `DEMO_MODE=true PORT=3157 DEMO_DATA_DIR=<scratch> node server.mjs` against the build; the server was then stopped and the scratch data deleted. Requests went through the real `/demo/finance/shipping/import.data` route.
| Request | Result |
|---|---|
| Sample XLSX inspected in the Worker | 200, `fileKind` xlsx, `headerRow` 3 |
| Foreign Origin | 400 |
| 11 MB upload | 413 `file_too_large` |
| Sample CSV check, then save | saved: 4 lines, 2 matched, 3 discrepancies |

**Hostile files.** The event-loop lag limit is 250 ms.

**Leftovers.** No `tests/_verify_*` files of mine remain. `tests/_verify_r5` and `tests/_verify_r6` are empty directories from earlier rounds (Nov 27) and were left untouched.

