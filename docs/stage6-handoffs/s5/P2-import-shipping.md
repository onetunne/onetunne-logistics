P2 hand-off (S5): invoice import and shipping statistics. All eight findings are fixed. Each fix has a regression test, and every test fails when its fix is reverted. R4-17 part 2 (the O(n²) plan loop) is deliberately not done; see Known limitations.

## Findings

### R4-08 (critical): total rows with an inexact label were posted as cost
- **What was wrong:** a row counted as a total only on an exact match against six labels. «Разом:» and «Всього до сплати» became `no_number` lines and were posted as `shipping_unallocated`, so a 500 invoice posted 1 000.
- **Fix:**
  - **Label matching** (`profile.ts`, new `totalLabelMatch` and `normalizeTotalLabel`):
    - "exact" means the label matches after removing punctuation at the edges («Разом:», «ВСЬОГО.»).
    - "prefix" means a label followed by a non-letter, non-digit character («Разом з ПДВ», «Всього до сплати», «Total amount»). «Разомпослуга» and «Totality» do not match.
    - `DEFAULT_TOTAL_LABELS` extended with Загалом, Проміжний підсумок, До сплати, Subtotal, Grand total, Всего.
  - **Guard** (`rows.ts` `mapRows`): an exact-label cell is a total, as before. A row without a waybill number (empty, or text without digits) is classified per currency:
    - prefix label and amount = Σ of preceding lines, Σ since the previous total, or Σ of all other lines → automatic total;
    - prefix label, amount differs → suspect `label_not_sum`;
    - no label, amount = such a sum → suspect `equals_sum`;
    - located after a total (for example «ПДВ» in the footer) → suspect `after_total`.
  - **Owner decision:** suspects are never posted silently.
    - `checkImport` returns `suspectedTotals` and `summary.suspectedTotals`.
    - `saveImport` refuses with `suspected_total_unconfirmed` until the owner decides per row (`totalDecisions`, key `<sheet>:<row>`, checked by `validateTotalDecisions`). «Це підсумок» stores the row as line_kind total; «Це витрата» posts it as an ordinary no-number cost.
    - Decisions are recorded in `carrier_invoices.totals.suspectedTotals` (row, reason, decision; no amounts).
  - **Wizard:**
    - Step 2 now exposes `totalLabels` (comma-separated text field) and a `chargeTypeRules` editor (collapsible `Disclosure`; match / text / type / remove / add), as §7.3 requires.
    - Step 3 has a card «Схоже на рядок підсумку — потрібне ваше рішення» with «Це підсумок — не проводити» and «Це витрата — проводити» buttons, which recheck. Save is blocked while any row is undecided.
- **Regression tests:**
  - `tests/stage6/import/s5-review-rows.test.ts`: label matching; the reviewer scenario posts 500, not 1 500; prefix-and-sum is a total, prefix-not-sum is a suspect; equals_sum and after_total; decisions; a numbered «Total care» row and a storage row before «Разом» stay costs.
  - `tests/stage6/import/s5-review-services.test.ts` (real services and WP4): «Разом:» plus «Всього до сплати» give exactly `shipping_cost −500.00`, with both rows stored as total; an unlabelled equal-sum row is refused until decided, «total» posts 500, «charge» posts unallocated; malformed decisions are dropped.
  - `tests/stage6/shipping/s5-review-pages.test.ts`: decisions travel from the wizard action form to the service.
- **Mutation proof:**
  - M1a (old exact-only matching): 4 tests fail across rows and services.
  - M1b (guard disabled): 6 tests fail across rows, services and pages.

### R4-09 (critical): a credit note with positive amounts was posted as extra cost
- **Decision:** §7.3 says «Кредит-нота проводить свої рядки як `credit`», regardless of sign.
  - If every non-total line in a credit note is positive, each line becomes a credit: amount, VAT and net are negated, and `lineKind` is credit. The charge type is what profile rules give for a negative amount (default `credit`; a rule-typed row such as «мит…» stays `customs_duty`). `summary.signFlipped` drives a step-3 info banner.
  - If a credit note mixes signs, the sign is ambiguous. Each positive line gets the row error `credit_note_mixed_sign` and the save is blocked; nothing is guessed. Blindly negating mixed lines could misstate a genuine charge, which the verifier also warned about.
  - Invoices and specifications are unchanged.
- **Reference model** (`tests/stage6/reference/model/invoice-import.ts`): same rule (flip when all positive; refusal `credit_note_mixed_sign` when mixed).
- **Regression tests:**
  - rows test: positive credit note becomes credits with the rule type kept; the same file as an invoice stays positive; mixed signs give errors.
  - services test: invoice 520 then credit note +52 leaves the order with `shipping_cost` −520.00 (2026-10-05) and +52.00 (2026-11-05, the R2 date), net 468.00; the stored line is [credit, credit, −52.00]; a mixed credit note is refused with `row_errors`.
- **Mutation proof:** M2 (credit-note block disabled): 4 tests fail.

### R4-10 (major): per-country «Різниця» compared different waybill sets
- **Fix** (`stats.ts`):
  - `CountryStats.difference` is now the average of (actual − forecast) over waybills that have both a forecast and an actual, exactly as `forecastVsActual`.
  - New field `comparable` holds their count. With no comparable waybill the difference is null, not 0.
  - `averageForecast` still averages all waybills with a forecast, as §7.7 describes. The page has an explanatory note and shows the difference as «{amount} ({n})».
- **Recipient-paid exclusion** (`stats.server.ts`): a waybill with estimate payer Recipient, or an order marked «Платить отримувач» / «Без витрат на доставку», gets no forecast. The query count is unchanged: the payer comes through a left join on the shipments query, and the overrides through the existing order query. The dashboard uses 64 queries, under the budget of 80.
- **Reference model** (`tests/stage6/reference/model/shipping.ts`): same `comparable` and `difference`. The parity assertions in `golden-g15.test.ts` (G15 and I5, 1 000 random sets) now include `comparable`, `difference` and `creditOnly`.
- **Regression tests** (`tests/stage6/shipping/s5-review-stats.test.ts`):
  - pure function: reviewer case A (forecast 400, actual 600) and B (forecast 800, not invoiced) gives difference 200.00 over 1 waybill (was 0.00), matching the model; a null case.
  - real flows: of four DE waybills, one is Recipient-paid and one has the owner mark, so `averageForecast` is 600.00 instead of 725.00, with difference 200.00.
- **Mutation proof:**
  - M5a (old difference formula): 4 tests fail.
  - M5b (no Recipient exclusion): the DB test fails.

### R4-11 (minor): control total compared without regard to currency
- **Fix** (`plan.server.ts`): «Сума за рахунком» is reconciled against the sum of lines in its own currency.
  - New type `ControlCheck` has `foreign` (sums of lines in other currencies) and helper `controlDiffers`.
  - A non-zero mismatch, or any foreign lines, opens `invoice_total_mismatch` and requires confirmation; the refusal params use mismatch `?? "0.00"`. This also applies when the posting document is an existing specification (sums by currency from the database).
  - In the wizard, the control currency now defaults to «Як у рядках файлу» (an empty value means the lines' currency). A warning banner explains foreign-currency lines.
- **Reference model:** compares per currency; `foreign` is an optional key, so the existing `toEqual` in `reference-golden` still holds.
- **Regression test:** services test, 100 UAH lines against a 100 EUR control gives `{lines "0.00", mismatch "100.00", foreign {UAH "100.00"}}`, `controlMismatch` true, and save refused `total_mismatch_unconfirmed`. An empty control currency matches.
- **Mutation proof:** M4 (old cross-currency sum): 1 test fails.

### R4-12 (minor): net amounts posted as full cost without VAT
- **Fix** (`rows.ts`): with «Суми у файлі з ПДВ» unchecked, a cost line without a VAT value (no VAT column, or an empty cell) gets the row error `vat_required` and the save is blocked. Rows that end up as totals are not affected. Step 2 shows a warning when the box is unchecked and no VAT column is mapped.
- **Sample profile:** `DEMO_SAMPLE_PROFILE.amountsIncludeVat` changed from false to true. Its «Сума» column is the amount payable and there is no VAT column; posted amounts are unchanged for a non-VAT payer. Its lines now store `amountExclVat` null instead of a copy of the amount. The demo invoice seed inherits this profile, and its test passes.
- **Regression tests:** rows test (no VAT column; empty cell is an error, a filled cell gives gross) and services test (save refused `row_errors`).
- **Mutation proof:** M3: 3 tests fail.

### R4-14 (minor): matchInvoiceLine wrote before taking FINO
- **Fix** (`invoices.server.ts`): resolve the order, then `lockFinanceOrders(orderIds)`, then the shipment / external-waybill lookups and `recordExternalWaybills`.
- **Regression test** (`tests/stage6/import/s5-lock-order-pg.test.ts`, PostgreSQL only): T2 holds FINO(O) and later inserts (O, number) as the finance sync does; T1 manually matches the same number to O concurrently. Both must succeed, leaving exactly one external waybill row with the line linked to it.
- **Mutation proof:** M7 (lock moved back after the insert): fails with the deadlock abort (`pg_advisory_xact_lock … Failed query`).

### R4-17 (minor, credit-only part): credit-only waybill counted as actual
- **Fix** (`stats.ts` and the model): a waybill is "actual" only if it has at least one positive delivery, additional_service, insurance or other line. Credits still net against a real charge. Credit-only waybills go to a new `stats.creditOnly {waybills, amount}`; the page shows them as a note under «Інші витрати на доставку».
- **Regression tests:** credit −50 alone is excluded from `withActual` and the average and counted in `creditOnly`, matching the model; a charge plus credit is still one actual waybill at 450.00; a DB flow with a PL credit-only waybill.
- **Mutation proof:** M6: 3 tests fail, including I5 parity against the model on 1 000 random sets.

### R9-42 (minor): demo default carrier; disabled «Перевірити» gave no reason
- **Fix:**
  - `carriers.ts` `defaultImportCarrier(mode)` returns "test" in demo and "nova_post" in production. The loader passes it as `defaultCarrier`, and step 1 preselects it.
  - Step 2 shows «"Перевірити" стане доступною, коли буде обрано: {items}.», listing what is missing: waybill column, amount column, decimal separator, currency.
- **Regression test:** `s5-review-pages.test.ts` checks the loader in demo and production, and that the SSR render has the test carrier and «Як у рядках файлу» selected (uk/en).
- **Mutation proof:** M8: 2 tests fail.

All mutations were applied by a script that restored each file and checked its SHA-256: rows.ts 9714c0d566e0, profile.ts 9ef241262afc, plan.server.ts 5bbc4d3e4806, stats.ts 2ce1b631e482, stats.server.ts 6b1f3906fde8, carriers.ts 2b1b231072fd, invoices.server.ts 82a3feef863c.

**Existing test changed:** `tests/stage6/shipping/golden-g15.test.ts`. The model's `byCountry` gained `comparable` and `difference`, and the stats gained `creditOnly`, so the parity assertions now compare those fields too. This strengthens the test; nothing was weakened.

## Files
**Modified:**
- /home/user/onetunne-logistics/app/modules/finance-import/rows.ts
- /home/user/onetunne-logistics/app/modules/finance-import/profile.ts
- /home/user/onetunne-logistics/app/modules/finance-import/plan.server.ts
- /home/user/onetunne-logistics/app/modules/finance-import/import.server.ts
- /home/user/onetunne-logistics/app/modules/finance-import/invoices.server.ts
- /home/user/onetunne-logistics/app/modules/finance-import/carriers.ts
- /home/user/onetunne-logistics/app/modules/finance-import/sample.server.ts
- /home/user/onetunne-logistics/app/modules/shipping-costs/stats.ts
- /home/user/onetunne-logistics/app/modules/shipping-costs/stats.server.ts
- /home/user/onetunne-logistics/app/pages/finance-shipping-import.tsx
- /home/user/onetunne-logistics/app/pages/finance-shipping.tsx
- /home/user/onetunne-logistics/app/i18n/messages/finance-shipping.ts (new keys uk + en)
- /home/user/onetunne-logistics/tests/stage6/reference/model/invoice-import.ts
- /home/user/onetunne-logistics/tests/stage6/reference/model/shipping.ts
- /home/user/onetunne-logistics/tests/stage6/shipping/golden-g15.test.ts

**Created:**
- /home/user/onetunne-logistics/tests/stage6/import/s5-review-rows.test.ts (11 tests)
- /home/user/onetunne-logistics/tests/stage6/import/s5-review-services.test.ts (8)
- /home/user/onetunne-logistics/tests/stage6/import/s5-lock-order-pg.test.ts (1, PostgreSQL only)
- /home/user/onetunne-logistics/tests/stage6/shipping/s5-review-stats.test.ts (5)
- /home/user/onetunne-logistics/tests/stage6/shipping/s5-review-pages.test.ts (3)

## Tests run
- **PGlite:** `tests/stage6/import`, `tests/stage6/shipping`, `tests/stage6/reference`, `tests/stage6/demo/invoice-import.test.ts`, `tests/stage6/core/{access-scanner,settings-routes,shipping-routes-data}.test.ts`, `tests/stage6/reports/export-datasets.test.ts`, `tests/i18n`: 27 files passed, 2 skipped (PostgreSQL-only); 314 tests passed, 5 skipped.
- **PGlite, other packages' consumers:** `tests/stage6/analytics/operations-db.test.ts`, `tests/stage6/analytics/access-i11.test.ts`, `tests/stage6/golden/golden-g11.test.ts`: 3 files, 17 passed.
- **After the final UI change (switch to Disclosure):** `shipping/pages`, `s5-review-pages`, `tests/i18n`: 7 files, 42 passed.
- **PostgreSQL** (TEST_DATABASE_URL): `tests/stage6/import`, `tests/stage6/shipping`, `tests/stage6/analytics/perf-pg.test.ts`: 16 files, 122 passed. Dashboard thisYear uses 64 queries (budget is under 80); buildReportData uses 73.
- `npx tsc --noEmit -p .` is clean. One mid-run pass showed an error in `app/pages/production.tsx` (another package's in-progress file) and once a missing `tests/_p1_scratch` file from another engineer; the final run was clean.
- `flock /tmp/stage6-build.lock npm run build` passes.
- Steps 2 and 3 of the wizard (suspect card, rules editor) were not checked in a real browser or at 320 px. Only the SSR render of step 1 and the action/service flow are tested.

## Deviations for §21.5 («Відхилення кроку S5 (P2 — імпорт рахунків і статистика доставки)»)
- R4-08: рядки підсумків — не лише точний збіг підпису. Підпис порівнюється без розділових знаків по краях («Разом:» = «Разом»). Рядок без номера накладної, чий підпис починається з підпису підсумку («Разом з ПДВ», «Всього до сплати»), стає підсумком (`line_kind = total`), якщо його сума дорівнює Σ попередніх рядків, Σ від попереднього підсумку або Σ усіх інших рядків тієї самої валюти. Інакше рядок ПІДОЗРІЛИЙ: підпис без збігу суми (`label_not_sum`), сума = Σ без підпису (`equals_sum`) або рядок після підсумку (`after_total`, напр. «ПДВ» у підвалі). Підозрілий рядок не проводиться мовчки: збереження заблоковано (`suspected_total_unconfirmed`), доки власник не обере «Це підсумок» або «Це витрата» (рішення — у `carrier_invoices.totals.suspectedTotals`). Типові підписи доповнено (Загалом, Проміжний підсумок, До сплати, Subtotal, Grand total, Всего). Крок 2 майстра тепер показує підписи підсумків і правила типу витрати (§7.3).
- R4-09: кредит-нота, усі суми якої у файлі додатні, проводить кожен рядок як кредит: сума зі знаком «−», тип за правилами профілю як для від'ємної суми, типово `credit`; дата — R2. Кредит-нота з додатними й від'ємними сумами — помилка рядка `credit_note_mixed_sign`, збереження заблоковано: знак не вгадується. Те саме правило — в еталонній моделі (відмова `credit_note_mixed_sign`).
- R4-11: «Сума за рахунком» звіряється з Σ рядків СВОЄЇ валюти. Рядки інших валют (`controlTotal.foreign`) — теж `invoice_total_mismatch` із підтвердженням. Валюта суми за рахунком у майстрі типово «Як у рядках файлу».
- R4-12: «Суми у файлі з ПДВ» вимкнено, а ПДВ рядка немає (колонки чи значення) — помилка рядка `vat_required`. Профіль вигаданого демо-зразка тепер «суми з ПДВ» (колонки ПДВ у ньому немає; проведені суми ті самі).
- R4-10 (§7.7): «різниця» за країною — середнє (факт − прогноз) ЛИШЕ за накладними з І прогнозом, І фактом (`comparable`), як «Прогноз vs факт»; немає таких — «—», не 0. «≈ Прогноз» за країною — за накладними з прогнозом. Накладні, за які платить отримувач (платник Recipient у розрахунку перевізника або позначка «Платить отримувач» / «Без витрат на доставку»), прогнозу в статистиці не мають. Поле експорту `average_actual_minus_forecast` має це саме нове значення.
- R4-17 (§7.7): накладна фактична лише з ≥ 1 додатним нарахуванням delivery / additional_service / insurance / other. Накладна лише з кредитами — окремий лічильник «Накладні лише з кредитом» (`creditOnly`), не від'ємна вартість відправлення.
- R4-14 (§17.8): `matchInvoiceLine` бере FINO замовлень до запису зовнішнього номера.
- R9-42: у демо перевізник майстра за замовчуванням — тестовий (зразок містить лише його TEST-номери). Біля вимкненої «Перевірити» показано, чого бракує.

## Known limitations
- The total-row heuristics depend on the format. Real Nova Post files are still unverified (D-9). A genuine no-number cost that equals the sum of the other lines (for example one 35 delivery and one 35 storage line), or that appears after a total, now needs one owner click. This is safe, but slightly noisy.
- R4-17 part 2 (O(n²) loops in `buildImportPlan`) was not addressed, as the task limited this finding to its credit-only part. It only matters near the 50 000-row limit.
- Decisions on suspected totals are keyed by `<sheet>:<row>` and reset when a new file is inspected. Editing the file between check and save is already caught by the SHA-256 check.
- Credit-only waybills appear only as a page note. Analytics and reports do not show `creditOnly`.
- If an old saved profile has `amountsIncludeVat = false` without a VAT column, its imports now fail with `vat_required` until the owner maps VAT or ticks «з ПДВ». This is intended.

## REQUESTS
1. **`scripts/e2e-stage6.mjs`:** no change is required; the sample flow is unchanged. The sample's storage row comes before «Разом» and no line equals the sum, so no suspect appears. Expectations it may add or rely on:
   - Step 1: `select[name=carrierCode]` now defaults to "test" in demo; the existing `selectOption("test")` stays harmless. `select[name=controlCurrency]` now starts with the option value "" «Як у рядках файлу» / «Same as the file lines».
   - Step 2: with no decimal separator chosen, the page shows «"Перевірити" стане доступною, коли буде обрано: десятковий роздільник.» New fields: `input[name=totalLabels]` (defaults to «Разом, Всього, Усього, Загалом, Підсумок, Проміжний підсумок, До сплати, Total, Subtotal, Grand total, Итого, Всего») and a collapsible «Правила типу витрати (13)».
   - Step 3, only when applicable: a card «Схоже на рядок підсумку — потрібне ваше рішення» with buttons «Це підсумок — не проводити» and «Це витрата — проводити»; the banner «Кредит-нота: суми у файлі додатні — N рядк. проведено як кредит…»; a control warning «…а в рядках є й інші валюти (…)».
   - Optional new E2E case: CSV `Номер ЕН;Послуга;Сума;Валюта` with a TEST line of 500,00 plus `;Разом:;500,00;UAH` should show «Без номера 0» and total 500,00.
2. **docs/stage6-design.md:** paste the §21.5 text above, and if the doc owner agrees, update §7.3 (labels, suspects, credit-note sign, per-currency control, VAT) and §7.7 (difference, Recipient, creditOnly).
3. **docs/finance-readiness.md or the export docs** (owner of `export-datasets`): if the column `average_actual_minus_forecast` is described there, note that it now averages only waybills with both a forecast and an actual.
4. **`tests/stage6/reference/golden/shipping.ts`** (not mine): G15_EXPECTED could add `comparable` / `difference` per country. Parity with the model is already asserted in `golden-g15`.
