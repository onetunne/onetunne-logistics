P4a hand-off (S5): reports, export, snapshots and settings form. All six findings are fixed, each with a regression test and a mutation check. tsc is clean. Targeted suites pass on PGlite and on PostgreSQL. I did not run the full suite, the build or the E2E.

## Findings

### R6-21 (critical): products export and AI dataset listed every incomplete product twice
- **What was wrong:** with `showIncomplete: true`, `productRanking` already puts incomplete rows in `rows`/`others`. `hidden` is only the list of incomplete products, meant for the page. `productsTable` exported `[...rows, ...hidden, ...others]` and `buildFinanceAnalystDataset` exported `[...rows, ...hidden]`, so each incomplete product appeared twice. The existing test built its expected value with the same concatenation, and the demo period has no incomplete products, so it passed without checking anything.
- **Fix:**
  - `app/modules/finance-reports/export-datasets.server.ts` (productsTable) now exports `[...r.rows, ...others]`.
  - `app/modules/finance-reports/analyst.server.ts` now uses `products: ranking.rows`.
  - `tests/stage6/reports/export-datasets.test.ts` was changed because it encoded the bug. It now expects `rows + others` and asserts that variant keys are distinct.
- **Regression test:** NEW `tests/stage6/reports/products-no-duplicates.test.ts`, on the G16 golden data where P3 has no COGS.
  - CSV and XLSX: 3 distinct variants, Σ net revenue = 1 500.00, Σ gross profit = 1 050.00, P3 has state `partial`.
  - AI dataset `products[]`: 3 distinct SKUs with the same sums.
- **Mutation proof:** with the concatenation restored, all 3 tests fail ("expected 3 to be 4"). Files restored and checked with sha256sum.

### R6-22 (major): XLSX of up to 50 000 rows ran out of memory under a 192 MB heap
- **Measured on the real export path** (PostgreSQL seeded with 50 000 finance entries, Node 22, `--max-old-space-size=192`). The built server alone uses about 46–48 MB of heap, about the same as the tsx baseline.
  - Before the fix: `entries` XLSX for the full year → V8 OOM (FATAL). `accounting` XLSX → V8 OOM.
  - Finding the real limits by lowering the heap: XLSX 10k needs more than 80 and at most 96 MB of heap; XLSX 20k needs more than 128 and at most 144 MB; CSV 50k needs more than 112 and at most 128 MB.
  - Three concurrent 50k CSV exports without serialisation → OOM. With the export queue below they survive.
  - After the fix, full-year `entries` and `accounting` XLSX are refused in 100–380 ms with heap ≤ 68 MB. A 9 879-row XLSX builds fine. CSV 50k builds fine.
- **Fix:**
  - `export-contract.ts`: new `FINANCE_EXPORT_XLSX_MAX_ROWS = 10_000` (total rows in the whole workbook) and `exportRowLimit(format)`. `FINANCE_EXPORT_MAX_ROWS = 50_000` stays for CSV, which is safe per the numbers above.
  - `export-datasets.server.ts`: `DatasetRequest.maxRows`. Every `limit`/`truncate` call uses `lim(req)`, so an XLSX request reads at most 10 001 rows per table.
  - `export.server.ts`: if an XLSX would have more than 10 000 rows or any table is cut, it throws `DomainError("financeReports.export.error.xlsxTooLarge", 400, {max, csvMax})`. No file is built and no audit row is written. The route returns 400 with `X-Export-Error` and the page shows the message with its parameters.
  - `export.server.ts`: new `withExportSlot`, an in-process queue so only one export runs at a time.
  - i18n (uk/en): the `xlsxTooLarge` message tells the owner to use CSV or a shorter period, and for the accounting workbook to export its datasets separately as CSV. The help text now states both limits.
- **Regression tests:**
  - NEW `tests/stage6/reports/export-memory.test.ts` with child process `tests/stage6/reports/fixtures/export-memory-child.ts`. The child holds 64 MB of ballast (app heap plus margin) and builds a 33-column `entries`-shaped table.
    - XLSX at the limit builds under a 192 MB heap.
    - XLSX at the limit still builds under 128 MB, which checks headroom.
    - CSV with 50 000 rows builds under 192 MB.
  - `tests/stage6/reports/export-limit.test.ts` was changed: the old test expected a truncated 50k XLSX, which is exactly the case that crashed. It now checks:
    - XLSX over the limit is refused and nothing is audited;
    - `accounting` is refused the same way;
    - exactly 10 000 rows give a full workbook, one more is refused, and CSV of the same period returns all 10 001 rows;
    - the route outcome maps to the `xlsxTooLarge` key;
    - the queue runs one export at a time and keeps going after a failure.
- **Mutation proof:**
  - Limit set back to 50 000: both XLSX memory tests fail (child process V8 OOM).
  - Check, `maxRows` and queue removed: 3 export-limit tests fail.
  - Restored and checked with sha256sum.
- The measurement scripts were deleted from the repo (copies are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/mem/`). The temporary database was dropped.

### R6-23 (minor): «Змінено після формування» fired for a running period
- **What was wrong:** for a period that had not ended, `buildReportData` computes the forecast and stock value as of today, so the next day's live data differs even when nothing was posted.
- **Fix in `snapshots.server.ts`:**
  - `periodRunningAt(periodTo, generatedAt)` decides whether the period was still running when the snapshot was formed.
  - `withoutAsOfToday` removes the `forecast` block, `metrics.inventoryValue*`, `inventoryUnitsWithoutCost` and `completeness.unknownCostUnitsOnHand`.
  - For running periods only, the comparison and `sections` use the stripped data. Results carry `asOfToday: true` and the page explains that these parts are not compared.
  - Past periods and closed months behave as before: `final_closed` and `superseded` are unchanged, and everything is compared. `report-data.server.ts` was not changed.
- **Regression test** in `tests/stage6/reports/snapshots.test.ts` (R6-23 case): the current month is saved today. The test first checks that tomorrow's live sha and `forecast.asOf` really differ, then:
  - the comparison tomorrow is `unchanged` with `asOfToday`;
  - after a new expense it is `changed`, with no `forecast` in the sections and Δ profit = −77.70;
  - past-month comparisons have no `asOfToday` flag.
- **Mutation proof:** with `running = false` the test fails ("expected status 'changed' …").

### R9-38 (minor): P&L export marked every non-PR line «actual»
- **Fix:** exported `pnlLineState(row, coverage)` in `export-datasets.server.ts`, used by the `pnl` export and by the AI dataset `pnl[].state`.
  - PR is unchanged.
  - Other lines: no value → `forecast` or `missing`.
  - A non-zero forecast, or preliminary/incomplete orders in the period together with order amounts in the line → `partial`.
  - Only final orders and period costs → `actual`.
- **Regression test:** NEW `tests/stage6/reports/pnl-export-state.test.ts`.
  - G14: line G (forecast −15.00), A, F and PR are `partial`; no line with a forecast is `actual`; AI states equal CSV states.
  - A journal with only final orders: every line is `actual`.
  - Pure rule cases.
- **Mutation proof:** with the old hard-coded rule the G14 test fails.

### R9-41 (minor): discrepancy counts differed between dashboard and report
- **Decision:** I labelled the scope rather than changing the report's count. The report counts discrepancies of its period on purpose, so snapshots of past periods stay deterministic.
- **Fix:** `finance-reports.tsx` shows `financeReports.report.discrepancyScope` under the completeness banner when the count is above 0: «Відкриті розбіжності за період: {n} — лише ті, що стосуються замовлень цього періоду (панель «Фінанси» показує всі відкриті).» English text is included.
- **Regression test** in `tests/stage6/reports/pages.test.ts` (R9-41 case): the current month's report in uk and en has more than 0 open discrepancies and renders the label.
- **Mutation proof:** with the note removed the test fails.

### R9-40 (minor): settings accepted country «xx»; negative amount got the wrong message
- **Fix:**
  - NEW `app/modules/finance-reports/countries.server.ts`: `isIsoCountryCode` uses libphonenumber `isSupportedCountry` (the list the validation module uses) plus AQ, BV, GS, HM, PN, TF, UM. It rejects XX, ZZ, EU, UN and UK. It is server-only so the client bundle stays light.
  - `settings-form.ts`:
    - new `settingsFormErrors(parsed, isCountry)`: a two-letter code that is not an ISO country → `countryUnknown`; a negative amount (byCountry, shippingVariance.minAmount, lossMinAmount) → `amountNegative`;
    - the parse result now carries `byCountryFormIndex`;
    - `settingsFieldErrors(errors, index)` maps array rows back to form rows. This fixes a pre-existing shift: errors landed on the wrong row when an empty form row came before them.
  - `finance-settings.tsx` action: checks run before any side effect, including the НБУ switch, and the index map is passed to the error mapping.
  - New uk/en texts for both errors.
- **Regression tests:**
  - `tests/stage6/reports/pages.test.ts` (R9-40 case): «xx», «-5» and «-1,00» give exact field errors on the correct form rows and the settings version is unchanged; a schema error after an empty row lands on its own form row; «aq» is accepted, then restored.
  - NEW `tests/stage6/settings/settings-form-validation.test.ts` (pure).
- **Mutation proof:** with the pre-check and index map removed the page test fails.
- **Not done:** default amounts in the settings form are still shown with a dot («610.00») in the Ukrainian UI. Input with a comma is accepted. I left this out because it is outside the R9-40 note and the page edit was meant for error texts only.

## Files
**Modified:**
- app/modules/finance-reports/export-datasets.server.ts
- app/modules/finance-reports/analyst.server.ts
- app/modules/finance-reports/export-contract.ts
- app/modules/finance-reports/export.server.ts
- app/modules/finance-reports/snapshots.server.ts
- app/modules/finance-reports/settings-form.ts
- app/pages/finance-reports.tsx
- app/pages/finance-settings.tsx
- app/i18n/messages/finance-reports.ts
- tests/stage6/reports/export-datasets.test.ts
- tests/stage6/reports/export-limit.test.ts
- tests/stage6/reports/snapshots.test.ts
- tests/stage6/reports/pages.test.ts

**Created:**
- app/modules/finance-reports/countries.server.ts
- tests/stage6/reports/products-no-duplicates.test.ts
- tests/stage6/reports/export-memory.test.ts
- tests/stage6/reports/fixtures/export-memory-child.ts
- tests/stage6/reports/pnl-export-state.test.ts
- tests/stage6/settings/settings-form-validation.test.ts

**Not changed:** `app/modules/finance-analytics/report-data.server.ts`, `docs/finance-readiness.md` (no dataset or field changes), `tests/stage6/reference/model/snapshots.ts` (it has no comparison rule).

## Tests run
- `npx tsc --noEmit -p .`: clean.
- PGlite, `npx vitest run tests/stage6/reports tests/stage6/settings tests/i18n --maxWorkers=1`: 20 files (19 passed, 1 skipped — the PostgreSQL-only race test), 118 tests passed, 3 skipped.
- PostgreSQL, `TEST_DATABASE_URL=… npx vitest run tests/stage6/reports tests/stage6/settings --maxWorkers=1`: 15 files, 93 tests passed.

## §21.5 «Відхилення кроку S5 (P4a — звіти, експорт, знімки, форма налаштувань)»
- **R6-22.** Ліміт експорту XLSX — FINANCE_EXPORT_XLSX_MAX_ROWS = 10 000 рядків на всю книгу (§13.2 передбачав 50 000 на аркуш). Причина: книга write-excel-file будується в пам'яті процесу сервера. Заміри на PostgreSQL з 50 000 записів журналу, Node 22, `--max-old-space-size=192`: `entries` XLSX 50 000 → V8 OOM (процес падає); 20 000 → потрібно понад 128 МБ купи; 10 000 → не більше 96 МБ разом із ≈ 48 МБ самого застосунку. Більше рядків → XLSX не будується: відмова `financeReports.export.error.xlsxTooLarge` з порадою завантажити CSV або взяти коротший період (книгу для бухгалтерії — коротший період або окремі набори в CSV). Набір для XLSX читається лише до 10 001 рядка на таблицю. CSV лишає 50 000 рядків (виміряно: не більше 128 МБ). Експорти в процесі виконуються по одному (черга withExportSlot): три одночасні CSV на 50 000 рядків без черги клали процес. Тест пам'яті — tests/stage6/reports/export-memory.test.ts (окремий процес Node, 192 МБ).
- **R6-23.** «Змінено після формування» для періоду, що ще тривав під час формування знімка (кінець періоду ≥ дня формування за Києвом), НЕ порівнює частини «станом на сьогодні»: блок прогнозу §12.3, вартість запасів (metrics.inventoryValue*, inventoryUnitsWithoutCost) і completeness.unknownCostUnitsOnHand. Результат має позначку asOfToday, сторінка пише, що ці частини не порівнюються. Минулі періоди й закриті місяці порівнюються повністю, як і раніше. data_sha256 знімка не змінено.
- **R9-38.** Стовпець `state` набору `pnl` (і `pnl[].state` набору для ШІ) — з повноти: рядок з прогнозом ≠ 0 або із сумами замовлень, коли в періоді є попередні чи неповні замовлення → `partial`; немає значення → `forecast` / `missing`; лише факти повних замовлень і витрати періоду → `actual`.
- **R9-41.** Звіт рахує відкриті розбіжності лише за період (інакше знімки минулих періодів не були б детермінованими); панель «Фінанси» рахує всі відкриті. Звіт підписує своє число: «Відкриті розбіжності за період: N — лише ті, що стосуються замовлень цього періоду».
- **R9-40.** Код країни в таблиці прогнозу доставки перевіряється за списком ISO 3166-1 (libphonenumber, як у перевірці даних замовлень, плюс AQ, BV, GS, HM, PN, TF, UM). Від'ємна сума має окреме повідомлення. Помилки показуються на рядку форми, а не на індексі масиву.

## Known limitations
- The XLSX limit counts rows, not cells. The narrow tables are well within budget; wide tables were measured only for the 33-column `entries` layout.
- The export queue is per process. A long export delays other exports, and memory used by other requests or the job worker is not limited.
- R6-22 cuts XLSX off more often than before. For example, a year of `accounting` for a shop with more than about 10 000 entries can no longer be exported as XLSX and needs a shorter period or CSV.
- The scale measurements did not include orders in the seeded data, so order numbers on entries were empty. That is about 2–3 MB per 50 000 rows, which does not change the conclusion.
- Default amounts in the settings form are still shown with a dot in the Ukrainian UI (see R9-40).
- E2E (`scripts/e2e-stage6.mjs`) was not run. The demo datasets are far below 10 000 rows, and the XLSX of every dataset on the demo still passes in `export-datasets.test.ts`.

## REQUESTS
1. **Owner of `app/components/finance/completeness-banner.tsx` (WP0-UI):** optionally add a `discrepancyScope: "period" | "all"` prop (or a label key) so the «Що заповнити» item itself reads «… за період» in reports. The report page could then drop its separate note.
2. **Owner of docs (S6):** paste the §21.5 text above. §13.2 should mention the XLSX limit of 10 000 rows per workbook. `docs/stage6-testing.md` may need a note that XLSX over 10 000 rows is refused with a message.
3. **Optional (dashboard owner):** if both pages should show the same number, the dashboard could also show the period count. I did not touch `dashboard.server.ts`.
