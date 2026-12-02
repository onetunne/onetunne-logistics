# E1 hand-off — WP12b-2 part 2a: stage 6 end-to-end UI check

I made no git changes and contacted no external services. All data is fictional. `render.yaml` is untouched.

## Files

**Created**
- `/home/user/onetunne-logistics/scripts/e2e-stage6.mjs` (1786 lines)
  - Modelled on `e2e-stage5.mjs`: same structure, same env vars (`BASE_URL`, `SCREENSHOTS_DIR`, `E2E_SKIP_PHONES`, `E2E_SKIP_EN`, `E2E_TIMEOUT`), same demo reset (`POST /demo/settings intent=resetDemo`).
  - Writes `e2e-stage6-report.json` and exits with code 1 if any step fails.
  - Header comment is in Ukrainian.
  - Extra debug variable: `E2E_ONLY=owner,widths,phones,en,staff`.
  - Uses `fflate` (an existing exact dependency) to open the XLSX files.
- `/home/user/onetunne-logistics/tests/stage6/e2e-script.test.ts` (2 tests)
  - The existing stage-5 test only checks that the npm script and the file exist. This one checks the same for stage 6, plus `node --check`, the five env vars, the report name, and that no `/app/` route is used.
- `/home/user/onetunne-logistics/tests/stage6/demo/runtime-init-failure.test.ts` (2 tests). Regression test for the app fix below.

**Modified**
- `/home/user/onetunne-logistics/app/server/demo-runtime.server.ts`: the app fix.
- `/home/user/onetunne-logistics/docs/stage6-design.md`: appended subsection «Відхилення кроку S4 (E1 — WP12b-2, частина 2a …)» at the end of §21.5, after the E2 and D subsections. No other text changed.

## App fixes

**1. A failed demo seed leaked a PGlite instance on every retry.**
- **Defect:** in `getDemoRuntime → init`, if `seedDemoData` threw, the opened PGlite handle was never closed. `g.__otDemoRuntime` was reset, so the next request opened another PGlite.
- **What I observed:** with the built demo, every `/healthz` poll (each request) opened a new instance. RSS grew by about 225 MB/s up to 12 GB, then the kernel killed the process.
  - My trigger was the migration path inside `openPglite` (a run dir without `drizzle/`). The seed path has the same shape.
- **Fix:** wrap `seedDemoData` in try/catch, `await handle.close().catch(() => {})`, then rethrow the original error.
- **Regression test:** `tests/stage6/demo/runtime-init-failure.test.ts`. It mocks `openPglite`, `seedDemoData` and `getEnv`, then checks:
  - two failed calls give two opens and two closes, and the runtime stays undefined;
  - if `close` itself fails, the original seed error is still thrown.
- **Proof the test catches it:** with the try/catch removed temporarily, both tests fail. I restored the file and `sha256sum -c` passed.
- **Not fixed:** the same leak when migrations fail inside `openPglite`, because that file is not mine. See REQUESTS.

No other app defects showed up. Every E2E failure while iterating was a script bug (details under Results).

## How to run

1. Build: `flock /tmp/stage6-build.lock npm run build`
2. Start one demo:
   `DEMO_MODE=true DEMO_DATA_DIR=/tmp/<fresh>/db PORT=<port> NODE_ENV=production node server.mjs`
   Wait for `/healthz` to return 200.
3. Run the check:
   `BASE_URL=http://localhost:<port> SCREENSHOTS_DIR=/tmp/<dir> npm run test:e2e:stage6`
   It takes about 7 minutes. Screenshots, downloaded files and `e2e-stage6-report.json` go to `SCREENSHOTS_DIR`. Do not commit them.

**Note on how I ran it:** other engineers rebuild `build/` while tests run, which would remove client assets mid-run. So I served a private copy in `/tmp/e1-run`:
- `build/` copied under the flock, plus `server.mjs`, `package.json`, `workers/`, `drizzle/`, and a symlink to `node_modules`;
- `NODE_OPTIONS=--max-old-space-size=512`.

`drizzle/` and `workers/` must be in the current directory, because migrations and the XLSX worker resolve from `process.cwd()`.

## Results

**Final run**
- Fresh build containing the current tree (E2's changes and my fix), fresh data dir, one server, full run including phones and English.
- Command: `BASE_URL=http://localhost:3961 SCREENSHOTS_DIR=/tmp/e1-e2e npm run test:e2e:stage6`
- **47/47 steps passed, 1474 checks, 403 s, exit code 0.**
- Zero console, page, hydration or HTTP ≥ 400 issues. Zero i18n findings. Zero tap-target findings.
- Server peak RSS (VmHWM) over the whole run: 401 MB.
- The report is in `/tmp/e1-e2e/e2e-stage6-report.json`. I kept that directory (108 MB of screenshots) for inspection. The server is stopped and its data dirs are deleted.

| Role / viewport | Steps | Checks |
|---|---|---|
| owner 1280 (uk) | 28 | 650 |
| owner 1280 (en) | 1 | 155 |
| owner 1024×768 | 1 | 55 |
| owner 820×1180 | 1 | 55 |
| owner 320 | 1 | 107 |
| owner 375 | 3 | 113 |
| owner 390 | 1 | 107 |
| staff 1280 | 6 | 131 |
| staff 320 / 375 / 390 | 1 each | 33 each |
| global (console/HTTP monitor, tap targets) | 2 | 1 each |

**What the run covers**

*Monitors on every page:* console errors, page errors, hydration warnings, HTTP ≥ 400 (except the expected staff 403s), horizontal overflow (`scrollWidth > clientWidth`), `<title>` and `h1`, and a screenshot per step.

*Owner, home and dashboard*
- Home widget: `home-finance`, `home-turnover`, `home-profit` (fact and ≈ forecast), link to `/finance`.
- Dashboard: the 4 test IDs and tile markers.
  - At 1280 the 4 main tiles sit in one row; at 820, at most 2 per row; on phones, turnover and profit are full width.
  - Period switch through the form: today, last 7 days, this month, last month, week granularity, and a custom range (M2).
  - Currency switch to EUR via its link.
  - The profit tile reads «Прибуток після врахованих витрат» for an open month and «Чистий прибуток» for closed M2.

*Owner, P&L and analytics*
- P&L: `pnl-table` on desktop and `pnl-list` on phones. Expanding line M showed 60 rows, equal to the entries CSV.
- Analytics: all 8 tabs, plus tab navigation by click.

*Owner, order finance*
- Orders list plus five finance cards, picked from the orders CSV:
  - final: profit equals the CSV value;
  - preliminary: «≈ Прогноз» equals the CSV value;
  - incomplete: «Неможливо розрахувати»;
  - test order: «не входить у фінанси»;
  - no waybill.
- No missing component shows as 0,00, neither in the cards nor in the list.
- In the orders CSV, 0.00 appears only for actual or zero-confirmed states.

*Owner, invoice import*
- Owner sample downloaded as CSV and XLSX, both by link and by request, with attachment and no-store headers.
- XLSX keeps `2,0451E+13` as text.
- Wizard step 3, for both XLSX and CSV, shows every kind of row:
  - duplicate in file;
  - cancelled waybill;
  - corrupted Excel number;
  - negative «Кредит» row;
  - storage without a number;
  - unmatched waybill.
  The step-3 counters (matched, unmatched, without number, errors, duplicates) are all ≥ 1.
- CSV saved, then re-importing the same file is refused with «Цей файл уже імпортовано».

*Owner, expenses and months*
- Expenses:
  - An expense of 1 234,56 dated in M1 lowers M1 profit by exactly 123456 minor units, in both fact and ≈ forecast.
  - An expense dated in M2 is refused with «Місяць жовтень 2026 закрито…».
  - Voiding it with a reason restores the profit exactly.
- Months:
  - M2 shows «Закрито», «Чистий прибуток», and 5 final snapshots plus 1 manual.
  - M1's close button is disabled. Submitting the form anyway via `requestSubmit` gets a critical action banner from the server. The dashboard does not offer to close M1.
  - Reopening M2 with a reason and closing it again creates UAH v3 and EUR/USD/GBP/PLN v2, with «Збережено знімків: 5».

*Owner, rates, partners, returns*
- Rates:
  - A manual EUR rate with a reason; the result message gives the number of affected entries.
  - A currency exchange in M1 changes line P by exactly 9 500,00 − 200,00 × 49.0465 = −309,30, using the rate from the `fx_rates` export.
- Costs page.
- Partners: list, detail, a 10,00 EUR payout with confirmation, and a new partner named «=E2E+1 (demo)…» for the export-safety check.
- Returns: list, case detail, statistics.

*Owner, reports, export, settings*
- Reports: all 4 tabs work. A manual snapshot of M1 compares as `unchanged`. After a 77,00 expense it compares as `changed`, with «Змінено після формування» and a −77,00 change.
- Export, all 37 files (19 datasets; accounting is XLSX only):
  - status 200, `attachment` filename `finance-<ds>-<from>-<to>.<ext>`, `no-store`, not truncated;
  - CSV parses and has no unescaped `= + - @` cells. The partner name is exported as `'=…`;
  - XLSX has the zip magic and sheet XML, no formulas, money cells are numbers and text cells are text, and the formula-like name is a text cell;
  - `pnl.xlsx` totals equal `pnl.csv`;
  - accounting as CSV gets 400.
- All 37 export buttons also produce a browser download.
- Settings: a threshold change with a reason appears in the history.

**Independent recomputation** (M1 in UAH and in EUR before the scenario's changes, and M1 in UAH again after them)
- Reads the entries CSV for the period and for 365 days, the orders CSV for 365 days, and the P&L CSV.
- **Every entry's conversion** is recomputed from the rates in the file, rounding half away from zero. In the UAH run before changes, 522 entries matched with 0 mismatches.
- **Every P&L line A–Q, the memo lines, T, NR and GP** are recomputed for each of the five columns: final, preliminary, incomplete, period, total. The column comes from the order state in the orders CSV.
- **Profit:** PR fact and ≈ forecast are recomputed. The forecast is Σ(preliminary orders' CSV profit − Σ of all their entries). PR incomplete and PR total must be empty ("—", never 0.00).
- **Gross tile:** orders with actual revenue and actual COGS, plus batch adjustments not tied to an order.
- **Coverage:** "за N з M".
- **Final orders:** each one's CSV profit equals the sum of its entries.
- All of this is compared with:
  - the dashboard tiles (turnover, refunds, gross, profit fact and ≈, coverage text);
  - every cell of the P&L page table and its summary line;
  - the report tiles (turnover, net revenue, profit).
- Values in UAH before changes: turnover 68 640,90; net revenue 53 645,67; gross tile 55 592,33; fact −17 121,75; ≈ 31 910,14; 11 orders (1 final, 9 preliminary, 1 incomplete).
- Everything matched in all three recomputations.

**Staff**
- 403 for each of the 15 `/demo/finance*` documents. The pages show no amounts.
- 403 with no file and no finance data for the export, sample and `.data` resources.
- 403 for POST to expenses, periods, settings and reports.
- `/analytics` redirects to warehouse analytics.
- No finance widget, no Фінанси or analytics links.
- No finance block on the order card. The return case shows no amounts.
- Materials, production list, batch, warehouse item and movements show no cost or price.
- In the visible text and the full HTML (including loader data, excluding style markup) of 12 allowed pages there are no finance words. The only whitelisted text is «Колонки собівартості доступні лише власнику.».

**Phones** (320/375/390, owner and staff)
- Owner: 30–32 screens each, staff: 10.
- Import steps 1–3 work on a phone.
- The expense form is one column (field left edges within ±2 px) and submits.

**English:** 33 owner pages with no untranslated Ukrainian and no raw keys. Text marked «(демо)» and demo product/batch/collection names count as data.

**Iterations before the final run** (all fixes were to the script, none weakened an assertion)
- Run 1, owner only: 17/28. Fixed:
  - wrong selectors (coverage caption, card «Факт:» text);
  - waits on client-side navigation;
  - the import step 2 decimal-separator choice;
  - banner filter that included the permanent demo banners;
  - a too-broad XLSX column heuristic;
  - an export-button race.
- Run 2: 26/28. Fixed the M2 month-name format, and dropped one wrong assertion (expecting −77,00 only; the saved invoice also changes M1).
- Run 3, full: 44/46. Fixed by whitelisting demo data in English and the `.data` leak regex.
- Run 4: 47/47.
- Then I added harder checks: FX exchange, formula-safe export, layout, one-column form, a real server refusal for M1, exact result-message regexes, and import counters. One script tolerance (1 px) was fixed.
- Run 6: 47/47, 1470 checks. Run 7 (final): 47/47, 1474 checks.

**Vitest (PGlite)**
- `tests/stage6/demo`, `e2e-script.test.ts`, `stage2/diagnostics`, `stage5/demo-push-settings`: 11 files, 83/83 passed.
- Final: `e2e-script`, `runtime-init-failure`, `golden/coverage-matrix` (reads the design doc), `stage5/readiness-docs-scripts`: 4 files, 13/13 passed.
- `npx tsc --noEmit -p .`: clean.

**Not run**
- PostgreSQL: the fix has no locks or concurrency.
- The full suite (left to the lead).
- `npm run test:e2e:stage5`: E2 owns it.

## Deviations
All are in §21.5 «Відхилення кроку S4 (E1 …)».
1. **§20.6 items not automated** (left to package tests and the manual guide):
   - manual matching and resolving a discrepancy;
   - replacing an invoice version;
   - a specification over an invoice with only a total;
   - chargeback;
   - partner attribution by code;
   - a manual expense from a return-case card;
   - manual unit cost "to stock / to sold";
   - stock value on a date;
   - writing off a batch's unused costs.
2. **Import:** XLSX goes through steps 1–3 only; CSV gets the full save and re-import refusal. Saving both would post the same waybills twice. The owner picks the decimal separator at step 2.
3. **Recomputation scope:** it runs on open M1 using 365-day entries and orders files. Closed M2 (snapshots) is not recomputed this way.
4. **Tap targets:** ≥ 24×24 px, the same rule as the stage-5 E2E, not 44 px.
5. **English and staff word rules:**
   - «(демо)» text counts as data in the English check;
   - the staff finance-word match uses word boundaries ("оприбуткувати" is allowed) and has one whitelisted label.
6. **App fix** as described above.

## Known limitations
- The E2E checks the demo only. Nothing was checked against real Shopify, NBU, Nova Post or the main store.
- About 7 minutes per run with phones and English. Fixed amounts are not asserted because demo rates depend on the reset date. Expected values are either recomputed from the exported files or read from them.
- Observations, not failures:
  - The dashboard «Рентабельність періоду: — (прибуток відомий для -4 % виручки …)» shows a negative coverage share. In M1 the only final order has net revenue −1 907,23, from a chargeback alone.
  - The carrier charge on the test order #0989 lands in the «Витрати періоду» column, as §2.6 specifies for excluded orders.

## REQUESTS
1. **`app/db/client.server.ts`** (E2 or lead): in `openPglite`, close the client if `migrateDatabase` throws, e.g. `try { await migrateDatabase(...) } catch (e) { await client.close().catch(() => {}); throw e; }`. This is the leak I actually hit: each `/healthz` retry opened a new PGlite until the kernel killed the process. Add a test like `runtime-init-failure.test.ts`.
2. **WP8 owner** (`finance-analytics/pnl-part.ts` `coveragePercent`) **or E2** (dashboard i18n): minor UX. Consider clamping the period-margin coverage share at 0, or rewording it, when final orders' net revenue is negative.
3. **Lead / D:** add the stage 6 E2E command and this result (47/47, 1474 checks, 403 s) to §24 and `docs/stage6-testing.md`. List the §20.6 items above as manual or package-test coverage.

---
Примітка ведучого (крок S4b): REQUEST 1 (витік PGlite при збої міграцій у `openPglite`) виправлено — `s4b/F1.md`;
REQUEST 2 (від'ємна частка покриття на панелі) — `s4b/F3.md`; REQUEST 3 — `docs/stage6-testing.md` і §24 оновлено ведучим.
