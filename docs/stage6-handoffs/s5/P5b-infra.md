P5b hand-off: S5 fixes for jobs, warehouse commands, inventory-sync returns, JIT and money CSS

All five findings are fixed. Each has a regression test, and each test fails when its fix is reverted. After every revert the file was restored and sha256sum matched the fixed copy. `npx tsc --noEmit -p .` is clean.

## R7-27: `jobs.last_error` stored raw errors, including SQL text and params
**What was wrong:** `runJobsOnce` saved `e.message` into `jobs.last_error` and passed it to `onDead`. When a query failed, Drizzle's message is «Failed query: <SQL>\nparams: <values>». That text was stored and shown on the shopify-sync page, which goes against §14.2.

**Fix:** in `app/modules/jobs/worker.server.ts` I added `jobErrorMessage(error)`, which applies the logger's own `redact()` rules:
- the safe first line of the message (a Drizzle query failure becomes "Database query failed");
- phone numbers and emails masked;
- the SQLSTATE or error code appended, e.g. "Database query failed [22P02]" or "throttled [THROTTLED]";
- a non-Error value is wrapped in an Error first.

The worker now stores this text and passes the same text to `onDead`.

Side effect, intended: stage-2 Shopify push and fulfillment jobs are also redacted now. That covers `jobs.last_error` shown on order-detail and the issue params written by `reportPushFailure` / `reportFulfillmentFailure`. The verifier had pointed out that gap. Shopify's own messages keep their first line.

**Regression test:** `tests/unit/job-last-error-redaction.test.ts` (4 tests). It runs a real query inside `runJobsOnce` that fails with a fictional address and phone as the parameter (22P02). It asserts that `last_error` contains none of: select, the column name, params, the parameter values, `::int`. It also checks that `onDead` receives the same text, and covers unit cases for `jobErrorMessage`.

**Mutation:** with the old line restored, 2 tests fail; one gets "failed query: select $1::int as amoun…".

## R8-31: `Promise.all` on the `withOperationLock` transaction
**Fix:** `operationIdOwners` in `app/modules/warehouse/commands.server.ts` now runs its two queries through `sequential([...])` from `app/lib/sequential.ts` instead of `Promise.all`.

**Regression test:** `tests/stage5/commands-tx-sequential-pg.test.ts`, PostgreSQL only (skipped on PGlite). It wraps `pg.Client.prototype.query` and records any call made while the same client is still running a query or has a queue. It then runs these confirmed commands: `receive_stock`, `mark_defective`, `material_receive`, `receive_production`. It expects no overlaps.

**Mutation:** with `Promise.all` restored, 4 overlaps are recorded (the `production_receipts` query in each command). With the fix there are none, so no other warehouse write path overlaps either.

## R10-43: stock reconciliation counted only RETURN refund lines as restocked
**Fix:** in `app/modules/inventory-sync/returns.server.ts` I added the exported constant `SHOPIFY_RESTOCKING_TYPES = ["RETURN","CANCEL","LEGACY_RESTOCK"]`. `restockedQty` now counts `restock_type in (...) and restocked is true`.
- NO_RESTOCK is still never counted.
- MIXED rows are still not counted, because they carry no per-type `restocked` flag; this stays deliberately conservative.
- The existing `least(consumedQty, …)` cap means a CANCEL before handover is never counted.
- The header comments are updated.

**Regression test:** `tests/stage5/inventory-sync-returns.test.ts`. N goes from 16 to 18. `refundInShopify` now accepts CANCEL and LEGACY_RESTOCK and sets restocked = (type ≠ NO_RESTOCK). Two new cases run the real stage-2 sync and finance sync paths:
- Shopify +1 after the refund: `timing` shows returnsPending 1 / uncertain; the reconcile observation is diff 1, returnsPending 1, uncertain.
- After the parcel is received: the conflict closes itself, then the next reconcile is a match, and on_hand is 12.

**Mutation:** with `["RETURN"]` only, both new cases fail with returnsPending 0. No existing test changed its expectations.

## R8-29: PostgreSQL JIT dominated the heavy finance queries
**Fix:** in `app/db/client.server.ts` the `Pool` is now created with `options: postgresStartupOptions()`. This passes `-c jit=off` as a connection startup parameter, so there is no extra query and no SET on connect. Two new exports: `POSTGRES_JIT_OFF_OPTION` and `postgresStartupOptions()`.
- An existing `PGOPTIONS` value is kept and goes in front.
- An `options` value inside `DATABASE_URL` overrides ours (that is how pg works). This is documented in the code.
- PGlite and `render.yaml` are untouched.

**Regression test:** `tests/unit/postgres-jit-off.test.ts`.
- A pure test of the options string.
- On PostgreSQL: a raw client without the option reports `jit=on` (local PG 16.15, `pg_jit_available` = t). Six parallel queries through `openPostgres` (separate connections) plus one transaction all report "off".

**Mutation:** without the option the pool reports `['on' ×6]`.

**Measurement:** I used a scratch test with the `perf-pg` seed (20 000 orders, 217 969 entries), measured three times each, then deleted it.

| Flow | JIT on | JIT off |
|---|---|---|
| `listOrderFinance`, 30 days (1 835 orders), UAH | 3710 / 3576 / 3647 ms | 292 / 278 / 300 ms |
| `listOrderFinance`, year in EUR | 14 063 / 14 812 / 15 000 ms | 9263 / 8432 / 9410 ms |
| Finance dashboard, year | 3304 / 3175 / 3258 ms | 2032 / 2045 / 2059 ms |

I then re-ran `tests/stage6/analytics/perf-pg.test.ts` on PostgreSQL: 2 passed. Month dashboard: 613 ms and 71 queries, still under the 80 budget. Year dashboard: 2317 ms. `buildReportData`: 1070 ms and 73 queries.

## R9-35: amounts broke mid-number
**Fix:** in `app/ui/styles.css`, `.ot-money__amount` now uses `white-space: nowrap` instead of `overflow-wrap: anywhere`, with a comment. The original-currency and rate sublines still wrap. In Intl output the number and the currency are already joined by a non-breaking space. Because the amounts no longer shrink, the wide orders table now scrolls inside `.ot-dt__scroll` instead of squeezing its columns or clipping the last one. `app/pages/finance-orders.tsx` needed no change.

**Regression test:** `tests/stage6/ui/money-nowrap-css.test.ts` (3 tests). It parses `styles.css` and checks:
- `.ot-money__amount` has `nowrap`;
- no rule targeting the amount allows `overflow-wrap: anywhere`, `break-all` or `white-space: normal`;
- `.ot-dt__scroll` has `overflow-x: auto` and there is no `table-layout: fixed`.

**Mutation:** with the old CSS, 2 tests fail.

**Browser check:** Playwright with google-chrome on a build from `flock … npm run build`, my own port 4188 and a demo data dir in the scratchpad. The server was killed and the dir removed afterwards. I used the reviewer's character-level line-break scan plus an overflow scan, owner role, uk and en.
- With the old rule injected: 35 mid-number breaks on `/demo/finance/orders` at 820, 1024 and 1280.
- With the fix, on `/demo/finance/orders`, `/demo/finance`, `/demo/finance/pnl`, `/demo/finance/shipping`, `/demo/finance/periods`, `/demo/returns` and an order detail with the finance card, at 320, 375, 820, 1024 and 1280 (uk; en at 320, 1024, 1280):
  - 0 breaks;
  - 0 amounts wrapping onto two lines;
  - 0 amounts overflowing their card;
  - no horizontal page scroll anywhere.
- The orders table at 1280 is 990 px visible out of 1402 px and scrolls inside its card. Mobile card layout is unchanged.
- Screenshots: `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/p5b-shots/`

**Not reproduced:** the reviewer's «гр⏎н» break in the `/demo/finance` KPI tiles at 1024. With the old rule injected, the current demo showed 0 breaks there; after the fix there are none either.

## Files
Modified:
- `app/modules/jobs/worker.server.ts`
- `app/modules/warehouse/commands.server.ts`
- `app/modules/inventory-sync/returns.server.ts`
- `app/db/client.server.ts` (`openPostgres` plus its options helper)
- `app/ui/styles.css`
- `tests/stage5/inventory-sync-returns.test.ts` (new cases; no expectations weakened)

Created:
- `tests/unit/job-last-error-redaction.test.ts`
- `tests/unit/postgres-jit-off.test.ts`
- `tests/stage5/commands-tx-sequential-pg.test.ts`
- `tests/stage6/ui/money-nowrap-css.test.ts`

Not modified: `app/pages/finance-orders.tsx`.

## Tests run
- **PGlite:** 25 files (my new tests plus `tests/unit/db-open-failure`, `tests/unit/sequential`, `tests/stage2/queue`, `tests/stage5/webhook-subscriptions`, `tests/pages/shopify-sync-job-labels`, `tests/stage5/commands`, `commands-receipts`, `commands-operation-lock`, `inventory-sync-returns`, `inventory-sync`, `inventory-sync-regressions`, `inventory-sync-scheduled`, and all of `tests/stage6/ui`). Result: 24 files passed, 1 skipped (PG-only); 229 tests passed, 5 skipped.
- **PostgreSQL (`TEST_DATABASE_URL`):** the 14 DB and unit files from that list. Result: 14 files, 142 tests passed.
- **PostgreSQL:** `tests/stage6/analytics/perf-pg.test.ts`, 2 passed.
- `npx tsc --noEmit -p .` is clean.
- The build succeeded, including other packages' in-progress files at that moment.

## Deviations for §21.5 «Відхилення кроку S5 (P5b — інфраструктура: завдання, команди складу, повернення у звірці, JIT, суми)»
- R7-27: `jobs.last_error` і текст для `onDead` — лише безпечна частина помилки за правилами логера (`redact`): перший рядок без параметрів (помилка запиту Drizzle → «Database query failed»), замасковані телефони/email, код SQLSTATE/код помилки в дужках (`jobErrorMessage`, app/modules/jobs/worker.server.ts). Діє для всіх завдань, зокрема передачі змін і виконань у Shopify етапу 2 (їх last_error бачить картка замовлення, а текст потрапляє в параметри проблем SHOPIFY_SYNC_FAILED / SHOPIFY_FULFILLMENT_FAILED). Текст SQL і значення параметрів більше ніколи не зберігаються.
- R10-43 (зміна правила §14.3 п. 6): «повернено на склад Shopify» для звірки — рядки повернень коштів з `restocked = true` видів RETURN, CANCEL і LEGACY_RESTOCK (`SHOPIFY_RESTOCKING_TYPES`, app/modules/inventory-sync/returns.server.ts), а не лише RETURN: Shopify поповнює «доступно» й при скасуванні ще не виконаної в Shopify позиції (застосунок уже передав, виконання в Shopify ще не створено) та для старих замовлень. NO_RESTOCK — ніколи; об'єднаний MIXED — не рахується (немає ознаки restocked для кожного виду; консервативно); межа «не більше списаних» лишається. Модуль «Повернення» (returns/rules.ts) класифікує повернення товару окремо (CANCEL там — не повернення покупця); це різні питання: склад Shopify vs повернення покупця.
- R8-29: з'єднання PostgreSQL застосунку стартують із `-c jit=off` (параметр `options` пулу, `postgresStartupOptions`; PGOPTIONS середовища зберігається; `options` у DATABASE_URL має перевагу). Вимір на 20 000 замовлень: список «Фінанси → Замовлення» за 30 днів ≈3,6 с → ≈0,29 с; рік у EUR ≈14,6 с → ≈9,0 с; панель за рік ≈3,2 с → ≈2,0 с. PGlite і render.yaml не змінено.
- R9-35: сума (`.ot-money__amount`) — `white-space: nowrap` (не розривається посеред числа); початкові суми й підказка курсу переносяться; широка таблиця «Фінанси → Замовлення» на ПК прокручується всередині картки (`.ot-dt__scroll`), колонки не стискаються.
- R8-31: перевірка operationId write-команд складу виконує запити по черзі (`sequential`) у транзакції `withOperationLock`.

## Known limitations
- The orders list for a whole year in a currency other than UAH still takes about 9 s on 20 000 orders even with JIT off. The cost is per-row FX subplans in `sqlConvertAmount` / `list.server.ts`, which is not my file. Pre-aggregating per (currency, fx_on) would be the next step. It is within the existing budgets.
- The production server's JIT setting is unknown. If `DATABASE_URL` carries its own `options`, those win. If production goes through pgbouncer, it would need `ignore_startup_parameters = options`; Render currently connects directly to PostgreSQL.
- At 1280 px the orders table is about 1400 px wide, so profit, margin and state need a horizontal scroll inside the card. A sticky first column or hiding columns below about 1100 px was not done; it is optional.
- The JIT and sequential checks are not covered on PGlite; they are PostgreSQL-only by nature.

## REQUESTS
1. Owner of `tests/stage6/analytics/perf-pg.test.ts`: add `listOrderFinance` timings with a budget: 30 days in UAH (about 0.3 s now) and a year in EUR (about 9 s now). The R8-29 reviewer asked for this.
2. Owner of `scripts/e2e-stage6.mjs`: optionally add the character-level money-break scan for `/demo/finance/orders` at 820, 1024 and 1280. The script is `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/pw/p5b-wrap.cjs`.
3. Docs owner: paste the §21.5 text above. Change §14.3 п. 6 from «`restock_type = RETURN` і `restocked = true`» to «`restocked = true` і вид RETURN / CANCEL / LEGACY_RESTOCK (NO_RESTOCK — ніколи, MIXED — консервативно ні)». Add a note on JIT under the performance section and in README deployment notes: the app disables JIT per connection, and `DATABASE_URL` options override it.
4. Owner of `order-finance/list.server.ts` (optional): pre-aggregate the cross-currency conversion per (currency, fx_on) for the year view in a non-UAH currency.

Unrelated to this package: `tests/stage5/seed-production-history.test.ts` shows as modified in the working tree; it was not changed by me.