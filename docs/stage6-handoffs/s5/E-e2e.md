Engineer E (stage 6 E2E after S5): hand-off

I added the S5 checks to scripts/e2e-stage6.mjs and ran both E2E scripts on a fresh build and a fresh demo. Both passed with no failures: stage 6 49/49 steps, stage 5 67/67 steps. I found no app defects, so I changed no app files.

## Files
- **Modified:** /home/user/onetunne-logistics/scripts/e2e-stage6.mjs (+347/−8; sha256 7e5ffb18c38c…). Every removed line was replaced by an extended version: two helper signatures gained optional parameters (`createExpense` takes `currencyOther`, `importToCheck` takes `hooks`), the XLSX import call passes those hooks, two comments changed, one check message gained a diagnostic, and the widths step uses a wider period. No expectation was weakened.
- **Unchanged:** tests/stage6/e2e-script.test.ts (it still passes) and scripts/e2e-stage5.mjs. No S5 change moved any number the stage-5 script asserts, so it needed no update.
- **Created:** nothing in the repo. Logs and reports are in /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/e2e-s5/ (e2e6.log, e2e5.log, shots/e2e-stage6-report.json, shots5/e2e-stage5-report.json, server.log).

## New checks
Each one uses ck(), uk, the existing steps; English is checked where the step already covered it.
- **Dashboard step, «Структура витрат» for M1 (R9-37).**
  - No row shows a 0,00 fact.
  - Every row showing «—» says «… — немає факту (N …)», has the «Немає даних» badge and no amount.
  - The shipping row reads «Доставка — немає факту (9 замовлень без рахунку перевізника)», with data-value "".
  - There is a separate «≈ Доставка (прогноз для N замовлень, не у факті)» row.
- **Period-switch step, closed M2 P&L (R9-36):** the «Чистий прибуток» row's «Разом» cell shows the value itself (57 347,14 грн), equal to the dashboard tile. It is not «—» and not «Факт».
- **M1 recomputation step:**
  - Compact P&L `li[data-line="GP"]` = recomputed GP = NR + F (44 195,91). It differs from the tile figure (55 592,33, «за 10 з 11») (R9-34).
  - The dashboard «≈ Доставка» equals −(P&L CSV line G forecast) (R9-37).
  - The P&L CSV `state` column is recomputed independently from completeness for lines A–Q and PR. Lines with a forecast (G, I, J) are «partial», never «actual» (R9-38).
  - «Порівняння» for M1 (R9-33/R9-34):
    - the «Порівняти з» select defaults to «Попередній період»;
    - the caption base differs from the period (02–31.10 vs 01–30.11);
    - Оборот, Чиста виручка, Валовий прибуток, Прибуток (факт) and Прибуток (≈ прогноз) equal the recomputation;
    - Δ = period − base, and GP = NR + «Собівартість продажів»;
    - compare=none shows the empty state, with no table and no caption.
  - The open-month P&L PR «Разом» reads «Факт -17 121,75 / ≈ 31 910,14», matching the recomputation (R9-36).
- **Analytics step (R9-33):** the template «Цей місяць vs минулий» has its own ranges and no period bar. «Свій період» brings the bar back with «Порівняти з», and base ≠ period.
- **New step, R4-08 (P2's optional case, done with save):** «import: a «Разом:» row is a total, not a cost — 500,00 invoice posts 500,00 (not 1 000,00)».
  - The waybill is the oldest test waybill without a carrier fact, taken from the owner sample before the sample is downloaded, so the sample flow itself does not change (this run: TEST0000000987, order #0987).
  - The CSV is the waybill line at 500,00 plus `;Разом:;500,00;UAH`.
  - Step 3 shows «Зіставлено 1 · Не знайдено 0 · Без номера 0 (0)», «Підсумки за валютами 500,00 грн» and «Рядки «Разом» у файлі: 500,00 грн». There is no suspect card.
  - After saving:
    - invoice_lines has one matched charge, Σ posted = 500.00, and «Разом:» is stored as line_kind total;
    - the shipping export gives actual 500.00 from 1 line;
    - the orders export gives order shipping −500.00 (actual).
- **XLSX import step:**
  - Step 1 (R9-42/R4-11): carrier defaults to "test"; control currency defaults to «Як у рядках файлу».
  - Step 2 (R9-42/R4-08):
    - with no decimal separator, «Перевірити» is disabled and the reason «… коли буде обрано: десятковий роздільник.» is shown;
    - the totalLabels field includes Разом, Всього and До сплати;
    - «Правила типу витрати (13)» opens 13 editable rules;
    - after choosing the separator, the button is enabled and the reason disappears.
- **New step, R1-00:** «rates: closed month 10.2026 (existing rate locked, missing rate added with a reason) + «Курси, потрібні записам відкритих місяців»».
  - EUR on a closed-month date shows the warning banner «На цю дату вже діє курс», no void form and a required reason. Saving is refused with «Місяць жовтень 2026 закрито, а на 10.10.2026 уже діє курс EUR…».
  - CHF on the same date shows the info banner «На цю дату курсу немає. Його можна додати». The rate saves with «зачеплено 0 записів», shows as current and still has no void form. The M2 dashboard turnover and profit are unchanged.
  - A CHF expense dated today (no rate yet) makes the card «Курси, потрібні записам відкритих місяців» list «CHF 02.12.2026, 1 entry». «Ввести вручну» opens the form for CHF and that date. Saving converts 1 entry, and the row disappears.
- **Partners (R5-19):** in the «Нараховано (з коригуваннями)» column, every row with adjustments satisfies net = accrued + adjustments (12,24 = 34,34 − 22,10).
- **Export step (R6-21):** products.csv lists each variant exactly once, both for M1 and for the year. The year has 1 non-«actual» product.
- **Money-break scan (R9-35, P5b's reviewer scan):** on /demo/finance/orders over the full year, at 1280 (owner step) and at 1024 and 820 (widths step): 0 breaks.
- **English:**
  - new screens pnl-m2 and analytics-compare-none;
  - open-month PR «Total» reads «Actual -UAH 17,802.05 / ≈ UAH 30,726.24»;
  - closed-month PR «Total» is the value;
  - the compare caption has base ≠ period;
  - «No comparison period» shows for compare=none;
  - the partners column header is «Accrued (net of adjustments)»;
  - import step 1 shows «Same as the file lines» with the test carrier.

## Fixes
- **App:** none; no app defect was found.
- **Script fix 1, existing check «server refused closing M1» (a timing race, not an app bug):** the step read `.ot-banner--critical` right after requestSubmit. Playwright's `networkidle` state does not reset on client-side navigation, so the read could beat React Router's revalidation. My first owner-only debug run failed this way («»). Rerunning the same request by hand showed the server refuses correctly with «Закрити не можна: невиконаних блокувальних пунктів — 1». The step now waits for the banner, and the check itself is unchanged.
- **Script fix 2, my own new check:** after a CHF rate exists, CHF appears in the currency select, so the check now reads the saveRate form's hidden `currency` and `effectiveDate` fields.
- **Proof that the money-break check is not vacuous:** I cut the `midWordBreaks` function verbatim from the script and ran it on the live demo at 820, 1024 and 1280. With current CSS it finds 0 breaks each time. With the old rule injected (`.ot-money__amount{white-space:normal;overflow-wrap:anywhere}`) it finds 67 each time, e.g. «-73,1⏎3 грн» and «2 002,40 гр⏎н».

## Tests run
- **Build:** `flock /tmp/stage6-build.lock npm run build` at 06:26 UTC passed. It included engineer I1's uncommitted files (sha256 prefixes): finance-expenses.ts fa7264247814, pnl.server.ts 2eff7a70c32d, sales.server.ts 00d6a68365cc, export-datasets.server.ts 4c98395d8f54, performance.server.ts 89c15d14e500, finance-periods.tsx af3f1147fae9. They were unchanged when the run ended.
- **Server:** a fresh temp app dir plus a fresh DEMO_DATA_DIR on port 3942, with DEMO_MODE=true, NODE_ENV=production and NODE_OPTIONS=--max-old-space-size=192.
- **Stage 6 E2E:** 49/49 steps passed (previously 47; +2 new steps), 1545 checks, 0 failed, 391 s. Page issues (console, page error, hydration, HTTP ≥ 400) 0; i18n findings 0; tap findings 0.
- **Stage 5 E2E (same server, it resets demo data itself):** 67/67 steps passed, 581 checks, 0 failed, page issues 0.
- **Server VmHWM:** 419 920 kB after stage 6, 446 920 kB at the end after stage 5 (VmRSS 404 152 kB).
- **Server log:** no errors. There were 39 `costing.cost_state_out_of_sync` warnings, 13 for each of the 3 demo seeds. This is the known minor review finding (demo seeders, auto-resolved), not a regression.
- **Debug run before the final run (owner part only):** 29/31. The 2 failures were the two script issues fixed above.
- **Vitest:** `npx vitest run tests/stage6/e2e-script.test.ts tests/stage5/readiness-docs-scripts.test.ts --maxWorkers=1`: 2 files, 7 tests passed.
- `node --check scripts/e2e-stage6.mjs` passed.
- The server is stopped. The temp app and data dirs (app, data, app1, data1) are deleted.

## Deviations for docs/stage6-design.md §21.5 (Ukrainian, ready to paste)
«Відхилення кроку S5 (E — E2E етапу 6 після виправлень огляду):
1) scripts/e2e-stage6.mjs перевіряє виправлення S5 у демо: «Порівняння» (база ≠ період, «Без порівняння» → «Немає періоду порівняння», шаблони без панелі періоду, «Свій період»; рядки таблиці = незалежний перерахунок з CSV, Δ = період − база); стислий P&L GP = NR + F, а плитка — окремий показник «за N з M»; «Разом» рядка прибутку (закритий M2 — значення = плитка, відкритий — «Факт X / ≈ Y» = перерахунок); «Структура витрат» без «0,00» для витрат лише з прогнозом, «≈ Доставка» = −прогноз рядка G; стовпець state P&L CSV перераховано з повноти; майстер імпорту (тестовий перевізник і «Як у рядках файлу» типово, причина вимкненої «Перевірити», підписи підсумків, правила типу витрати); партнери «Нараховано (з коригуваннями)» = нараховано + коригування; товари в експорті без дублів (M1 і рік); суми на «Фінанси → Замовлення» не розриваються посеред числа при 1280/1024/820 (посимвольне сканування). Кроків E2E етапу 6 — 49 (було 47).
2) Новий крок R4-08 ЗБЕРІГАЄ вигаданий рахунок: найстаріша тестова накладна без факту зі зразка власника (до завантаження зразка, тож сценарій зразка не змінюється) на 500,00 + рядок «Разом:» 500,00 → проведено рівно 500,00 (рядок «Разом:» — line_kind total, накладна — факт 500,00, доставка замовлення −500,00). Числа M1 після сценарію тому містять і цей факт доставки (перерахунок «після змін» його враховує).
3) Новий крок R1-00 додає вигадані курси CHF: на дату закритого M2 (лише додати, причина, без анулювання; знімки M2 ті самі) і на сьогодні після витрати 10,00 CHF (картка «Курси, потрібні записам відкритих місяців» → «Ввести вручну» → рядок зникає). Позначка «закритий місяць» у картці в демо не відтворюється (потрібні записи відкритого місяця з датою курсу в закритому місяці без курсу, а демо-курси є на всі дати) — її покривають tests/stage6/fx/closed-month-rates.test.ts і page.test.ts. Ліміт XLSX 10 000 рядків у демо недосяжний (P4a) — не перевіряється.
4) Наявна перевірка «M1 закрити не можна» тепер чекає на критичний банер відмови: стан «networkidle» Playwright не скидається клієнтською навігацією React Router, тож читання банера могло випередити повторне завантаження даних (гонка в скрипті, не в застосунку).»

## Known limitations
- The new checks rely on the date-relative demo design. They are strict that before the invoice import M1 has orders with only a shipping forecast and no carrier invoice, and that the owner sample offers at least one test waybill without a fact (10 candidates this run).
- Not exercised in E2E (covered by the packages' unit and service tests):
  - the suspected-total card (label_not_sum, equals_sum, after_total);
  - the positive credit-note sign flip and the mixed-sign refusal;
  - the foreign-currency control-total warning;
  - the «закритий місяць» badge in the needed-rates card;
  - the XLSX over-limit message.
- The money-break scan covers only /demo/finance/orders at 1280, 1024 and 820, as requested. Phones are not scanned.
- English coverage of the partners column is the header only. The net = accrued + adjustments arithmetic runs in uk.
- The demo now ends with CHF manual rates and a 10,00 CHF expense in the current month. Stage 5 resets the demo at its start, so it is unaffected.

## REQUESTS
1. **Docs owner:** paste the §21.5 text above. In docs/stage6-testing.md and the CLAUDE.md «Етап 6» E2E note, the stage-6 E2E now has 49 steps, including the R4-08 «Разом:» import (saved) and the R1-00 rates step.
2. **Owner of scripts/e2e-stage5.mjs (note only, nothing failed):** `settle()` there uses the same `waitForLoadState("networkidle")`, which does not reset on client-side navigation. Any check that reads action banners right after a client-side form submit could race the same way.
3. **Optional (finance-rates.tsx owner, also raised by I1):** an `id` on the «Курси, потрібні записам відкритих місяців» card would give the periods-checklist link and E2E a stable anchor. The script currently finds the card by its title.