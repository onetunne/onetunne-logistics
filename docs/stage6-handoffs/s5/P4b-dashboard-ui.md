P4b hand-off (S5): dashboard, P&L and analytics UI. All 4 findings are fixed, each with a regression test that fails without its fix. No new database queries; the dashboard still makes 71 queries on PostgreSQL (budget < 80).

## Findings

**R9-33 (major) — the «Порівняння» tab compared a period with itself**
- **What was wrong:** For the compare tab the loader used `compare: "none"`. The base then fell back to `period.compareRange ?? { ...period.range }`, i.e. the current period, so every Δ was 0. PeriodBar was also hidden on this tab.
- **Fix (`app/pages/analytics.tsx`):**
  - The loader now defaults to `compare: "previous"` for tab `compare` as well as `profit`.
  - Without a template, the base is `period.compareRange` and is never filled in with the current range.
  - `compareTab` takes `base: DateRange | null`. If the base is missing or equals the current range, it returns `noBase: true` with no rows and makes no queries.
  - The page shows an EmptyState: «Немає періоду порівняння» plus help to choose the previous period or the same period last year. It sits in a wrapper with `data-testid="analytics-compare-no-base"`.
  - When no template is chosen, PeriodBar is shown on the compare tab with `showCompare` (the «Порівняти з» select).
  - When a template is chosen, PeriodBar is hidden, because its ranges would not apply.
  - The template links gain a fourth link, «Свій період» (`analytics.compare.template.custom`). It goes back to PeriodBar mode with `compare=previous`.
  - The «Період … · порівняння …» caption is shown only when a base exists.
- **Tests:** R9-33 group in `tests/stage6/analytics/s5-p4b-ui.test.ts` (5 tests):
  - tab link Nov → base 02–31.10, turnover 650,00 vs 0,00, Δ 650,00;
  - `period=last30` → a different base;
  - `compare=none` → noBase/EmptyState (uk and en);
  - template `monthVsPrevious` → template ranges and no PeriodBar.
- **Mutation:** with the old loader default, fallback and missing guard restored, 4 tests fail.

**R9-34 (major) — the gross-profit figure was mixed with P&L totals**
- **What was wrong:** The compact P&L and the compare table used the tile gross profit (only orders with actual revenue and cost of goods, «за N з M») directly under the T/NR/F totals.
- **Fix:**
  - `PnlFigures` in `app/modules/finance-analytics/views.ts` gets a new field `grossProfitLine: { value, margin }`. Value = `totals.total.GP` (NR + F, §2.2); margin = `marginPercent(GP, NR)`.
  - The dashboard compact P&L (`app/pages/finance.tsx`) takes its GP row from `f.grossProfitLine.value`. The tile keeps the tile figure with its «за N з M».
  - Each compact list item now has `data-line={key}`.
  - The compare table takes «Валовий прибуток» and «Валова маржа» from `grossProfitLine`, and its caption adds `analytics.compare.grossLineNote` to say so.
- **Tests:** R9-34 group (2 tests), journal G14:
  - dashboard compact P&L GP = 450,00 (NR 650,00 + cost of goods −200,00), while the tile stays 300,00 «за 2 з 3»;
  - compare table: GP 450,00, margin 69.2.
- **Mutation:** with the tile value restored in both places, 2 tests fail.

**R9-36 (minor) — the «Чистий прибуток» row showed «—» in «Разом»**
- **Fix (`app/components/finance-analytics/pnl-table.tsx`):** the profit row's «Разом» cell (now with `data-col="total"`) shows:
  - the value itself, when `profitLabel === "net_profit"` (from `profitLabelFor`, §2.7) and the forecast is null or equal to the fact;
  - otherwise «Факт X / ≈ Y» (`financeDashboard.pnl.profitTotalSplit`).
  - It is never a bare «—». The «Без повних даних» cell of that row stays «—».
- **Tests:** R9-36 group (3 component tests, `PnlTable` rendered from `pnlRows` of a built part):
  - net_profit with fact = forecast → «600,00 грн»;
  - open month → «Факт 600,00 / ≈ 785,00»;
  - net_profit with a differing forecast → both numbers.
- **Mutation:** with the «—» cell restored, 3 tests fail.

**R9-37 (minor) — shipping showed «0,00 грн 0,0 %» when only forecasts existed**
- **Fix:**
  - `BreakdownItem` gets a new field `forecastOrders`, taken from `p.forecastByComponent[component]` (`dashboard.server.ts`).
  - On the dashboard, a cost row whose fact is 0,00 while a forecast or missing data exists now shows «—» with the «Немає даних» badge, no bar and no %.
  - Its label reads «Доставка — немає факту (N замовлень без рахунку перевізника)» (`noFactShipping`); other cost lines use `noFact`.
  - The ≈ row now says «≈ Доставка (прогноз для N замовлень, не у факті)» (`forecastRowCount`).
- **Tests:** R9-37 group (uk and en), journal with a preliminary order whose shipping is a forecast only:
  - breakdown item has actual 0.00, forecast 15.00, `forecastOrders` 1;
  - the `data-key="shipping"` row has `data-value=""`, contains no «0,00», shows the noFact label and the badge;
  - the ≈ row has `data-value="15.00"`.
- **Mutation:** with the old rule restored, 2 tests fail.
- **Count unit:** N counts orders, not shipments, because `forecastByComponent` is a per-order count. The UI text therefore says «замовлень», not «відправлень».

After all mutation runs the three files were restored from backup and match the saved sha256 sums (analytics.tsx, finance.tsx and pnl-table.tsx all OK).

## Files
- **Modified:**
  - /home/user/onetunne-logistics/app/pages/analytics.tsx
  - /home/user/onetunne-logistics/app/pages/finance.tsx
  - /home/user/onetunne-logistics/app/components/finance-analytics/pnl-table.tsx
  - /home/user/onetunne-logistics/app/modules/finance-analytics/views.ts
  - /home/user/onetunne-logistics/app/modules/finance-analytics/dashboard.server.ts
  - /home/user/onetunne-logistics/app/i18n/messages/finance-dashboard.ts
  - /home/user/onetunne-logistics/app/i18n/messages/analytics.ts
- **Created:** /home/user/onetunne-logistics/tests/stage6/analytics/s5-p4b-ui.test.ts
- **New i18n keys (uk and en):**
  - financeDashboard.breakdown.forecastRowCount, .noFact, .noFactShipping
  - financeDashboard.pnl.profitTotalSplit
  - analytics.compare.template.custom, .noBase, .noBaseHelp, .grossLineNote
- Not changed: `tests/stage6/reference/model/pnl.ts` (the model has no UI and its GP line is already NR + F), and `report-data.server.ts`.

## Tests run
- **PGlite**, `npx vitest run tests/stage6/analytics tests/i18n tests/stage6/ui tests/stage6/expenses/split-payment-db.test.ts --maxWorkers=1`: 27 files passed, 1 skipped (perf-pg needs PostgreSQL); 233 tests passed, 2 skipped.
- **PGlite**, the new file alone: 12/12. With `tests/stage6/reports/commands-ai.test.ts` (another consumer of `pnlFigures`): 20/20.
- **PostgreSQL** (`TEST_DATABASE_URL` set), `npx vitest run tests/stage6/analytics --maxWorkers=1`: 13 files and 116 tests passed, including perf-pg:

  | Page / service | Queries |
  |---|---|
  | dashboard thisMonth + previous | 71 |
  | dashboard thisYear + previous | 64 |
  | dashboard thisYear in EUR | 64 |
  | home widget | 9 |
  | buildReportData | 73 |

- **tsc** (`npx tsc --noEmit -p .`): nothing in my files. The only error is in another package's in-progress file: `tests/stage6/reports/fixtures/export-memory-child.ts(119,83)`, `ExportTable<Row>` is not assignable to `ExportTable<unknown>`.
- No build was needed.

## Deviations for §21.5 (ready to paste)
«Відхилення кроку S5 (P4b — панель, P&L, аналітика)»:
1. §2.6 «Звіт P&L … для „Без повних даних“ і „Разом“ — „—“»: рядок прибутку в стовпці «Разом» тепер показує значення, якщо назва — «Чистий прибуток» (§2.7, profitLabelFor) і «≈ Прогноз» дорівнює «Факту» (немає попередніх замовлень); інакше — «Факт X / ≈ Y». Стовпець «Без повних даних» рядка прибутку лишається «—». Причина (R9-36): «—» поряд із банером «показано чистий прибуток» читався як «немає даних», а першим числом рядка був прибуток остаточних замовлень.
2. §2.3 «Валовий прибуток» / §18.3 стислий P&L: у стислому P&L панелі й у таблиці вкладки «Порівняння» рядок «Валовий прибуток» — це рядок звіту P&L GP = NR + F (§2.2, «Разом» усіх стовпців), а «Валова маржа» в порівнянні — GP / NR цього ж рядка. Показник §2.3 (лише замовлення з фактичними виручкою й собівартістю + коригування партій, «за N з M») лишається на плитці «Валовий прибуток», у звітах і експорті. Причина (R9-34): поруч із підсумками T/NR/F показник з іншою базою давав валовий прибуток, більший за чисту виручку, і число, відмінне від повного звіту P&L.
3. §12.1/§12.2 «Порівняння»: без шаблону база — «Порівняти з» панелі періоду (типово «Попередній період»); «Без порівняння» або база, що збігається з періодом, — порожній стан «Немає періоду порівняння» з поясненням, ніколи не порівняння періоду з самим собою. Шаблони («Цей місяць vs минулий», «vs торік», «Рік до дати vs торік») мають власні діапазони — у цьому режимі панель періоду не показується; посилання «Свій період» повертає панель (R9-33).
4. §2.3 «Доставка: G (лише факт) + окремо ≈ прогноз для N відправлень без рахунку»: на панелі рядок витрати з фактом 0,00, коли є лише ≈ прогноз або «немає даних», показується «—» зі значком «Немає даних» і підписом «немає факту (N замовлень без рахунку перевізника)» (для інших складників — «… лише з прогнозом або без даних»); рядок «≈ … (прогноз для N замовлень, не у факті)». N — кількість замовлень (лічильник forecastByComponent), не відправлень (R9-37). У звіті P&L «Разом» рядка G лишається сумою фактів (0,00), а ≈ прогноз — у стовпці «Попередні» того самого рядка.

## Known limitations
- In the P&L table, a cost line with only a forecast (for example G) still shows 0,00 in «Разом». That is the sum of facts; ≈ is shown in the «Попередні» cell of the same row. I kept it so P&L lines still add up to GP and PR, and so the E2E column-by-column recomputation holds. The finding's main complaint was the dashboard, which is fixed.
- PeriodBar on the compare tab still offers «Без порівняння» because `COMPARE_MODES` is fixed in `app/components/finance/period-bar.tsx`, which is not my file. Choosing it shows the «Немає періоду порівняння» empty state instead of a table.
- Not checked at 320 px or with Playwright. The changed UI is longer text in an existing breakdown row and one more link in an existing wrapping row.

## REQUESTS
1. **E2E owner (scripts/e2e-stage6.mjs).** Nothing that exists breaks:
   - The PR «Разом» cell (`pr[4]`) is not checked.
   - The «analytics: every tab renders» step still finds `[data-testid="analytics-tab-compare"]`.
   - `dashboard-pnl` is only checked for visibility.

   Suggested new checks:
   - After the loop at line 917, inside the same step:
     `await go(p, "/demo/analytics?tab=compare&period=last30&currency=UAH"); ck(await p.locator('select[name="compare"]').count() === 1, "compare tab: «Порівняти з» select"); const cap = norm(await p.locator('[data-testid="analytics-tab-compare"]').innerText()); const mm2 = cap.match(/Період (\S+) · порівняння (\S+)/); ck(mm2 && mm2[1] !== mm2[2], `compare tab: base ≠ current («${mm2?.[0]}»)`); await go(p, "/demo/analytics?tab=compare&period=last30&compare=none&currency=UAH"); ck(await p.locator('[data-testid="analytics-compare-no-base"]').isVisible(), "compare=none → empty state");`
   - In the M1 recomputation step, after the tiles:
     `const gpLi = moneyText(norm(await p.locator('[data-testid="dashboard-pnl"] li[data-line="GP"] .ot-fa-pnl-list__value').innerText())); ck(gpLi === rc.T.final.GP + rc.T.preliminary.GP + rc.T.incomplete.GP + rc.T.period.GP, "compact P&L GP = NR + F")`. Adapt this to the `rc.T` shape; GP is `sumLines(A..F)`.
   - On the P&L for closed month M2:
     `ck(moneyText(norm(await p.locator('[data-testid="pnl-table"] tr[data-line="PR"] td[data-col="total"]').innerText())) === <M2 profitFact>, "closed M2: «Чистий прибуток» Разом = value")`.
     For an open month, the same cell's text starts with «Факт» (en: «Actual»).
   - Breakdown on `/demo/finance` (current period, where only forecasts exist): `[data-key="shipping"]` has `data-value=""` and contains «немає факту». No existing E2E line reads breakdown text.
2. **docs owner:** paste the §21.5 text above. If `docs/stage6-testing.md` describes the «Порівняння» tab, note the new default (previous period), the «Порівняти з» select, «Свій період» and the empty state for «Без порівняння».
3. **WP0-UI owner (optional):** a `compareModes` prop on PeriodBar would let the compare tab hide «Без порівняння».
4. **Reports package owner:** fix the type error in `tests/stage6/reports/fixtures/export-memory-child.ts:119`; it is the only `tsc` error.