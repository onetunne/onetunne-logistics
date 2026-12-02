# Hand-off: area `bulk`, stage-7 final review fixes (findings 1–4)

All four findings are fixed in my files. Each has regression tests that fail before the fix and pass after; the mutation table below shows this. Three things are outside my files and go to the lead as REQUESTS: the `ot_bulk_candidates` link (R2), the catalog text and Sidekick instructions (R1, R3), and the docs (R4). Nothing is committed and git state is untouched. The `tests/_review-bulk-fix/` folder is deleted, the demo server is stopped and the scratch app copy is deleted.

## Files changed (only files I own)
- `app/modules/bulk-operations/status.server.ts`
  - `findOperation`: without an id it now takes the latest **confirmed** operation (`confirmed_at` not null), sorted by `confirmed_at` desc, then `id` desc. Lookup by id is unchanged.
  - New `confirmedOperationIdOfKind` (one query).
- `app/modules/bulk-operations/candidates.server.ts`: new pure helpers `waybillScopeFilter` and `waybillStatusFilterNeverReady`.
- `app/modules/bulk-operations/operations.server.ts`: `BulkPreview.readyOrders` is the full bound list (= items in `seq` order, at most 500, fields `{orderId, orderNumber, status}`), plus the `BulkPreviewOrder` type.
- `app/pages/bulk-operation.tsx`:
  - The loader uses `confirmedOperationIdOfKind` for `?operation=` and adds `waybillsPath`.
  - The preview action returns `readyOrders`.
  - New exported `ReadyOrdersList`: a `<details>` block, open when there are at most 20 orders; a DataTable with order link, status badge and a «Не включати» link.
  - New exported `searchWithExclude`.
  - FilterSummary shows a «Повернути #N» link for each excluded order.
  - Waybill hint banner and «Далі:» link on the summary card; «Створити накладні для перевірених» button in the inline progress card once the run is finished.
- `app/pages/operation-status.tsx`:
  - The loader adds `waybillsQuery` (only for `orders.revalidate` and only with waybill permissions).
  - Shows a «Створити накладні для перевірених» button when the operation is completed.
  - Shows «Перевірив (не підтверджено): …» for previewed or expired checks.
- `app/i18n/messages/bulk-operations.ts` (uk and en):
  - Changed: `bulkOp.filter.excluded` is now a label without `{list}`.
  - New: `bulkOp.exclude.{undo,undoLabel,link,linkLabel,limit}`, `bulkOp.hint.{statusNeverReady,allAwaitingWaybill,next,nextWaybills}`, `bulkOp.col.action`, `bulkOp.confirm.list`, `bulkOp.progress.previewedBy`.
- `scripts/e2e-stage7.mjs`: new checks, listed under Tests.
- New test files:
  - `tests/stage7/bulk/latest-status.test.ts` (7 tests)
  - `tests/stage7/bulk/ready-list.test.ts` (6 tests)
  - `tests/stage7/bulk/waybill-scope.test.ts` (4 tests)

## What was fixed

**1 and 3. "Latest" was an automatic preview, and its link was a dead end.**
- `getBulkOperationStatus` / `ot_operation_status` with no id, or with only `kind`, now return the newest confirmed operation. A check nobody confirmed (previewed, expired, or cancelled before confirmation) is never "latest"; it is still visible by id.
- If nothing was ever confirmed, the answer is `null` and the tool links to `/bulk/<kind>`. I deliberately did not fall back to the person's own preview.
- `/bulk/:kind?operation=<id>` shows progress only for a confirmed, visible operation of that kind. For a preview, the normal page renders: auto-check, confirm button and «Перевірити ще раз».
- This takes 1 query instead of the old 4 (`getBulkOperationStatus` + `toView`).
- `operation-status.server.ts` needs no change: its `?operation=<previewId>` link now opens a working page.

**2. "Waybills for paid orders" dead end.**
- `waybillScopeFilter` drops `status` when every status in it is already in the waybill default scope (paid / awaiting_review / needs_correction). Country, dates, priority, delay, category and numbers are kept.
- Where the waybill link now appears:
  - The re-check page offers it as «Далі: Створити накладні для перевірених».
  - The inline progress card shows a «Створити накладні для перевірених» button once the run is finished.
  - `/operations/:id` of a completed re-check shows the same button.
  - `/bulk/waybills.create` with a status filter that can never have ready orders (no `awaiting_review`, e.g. `status=paid`) shows an explanation plus a link without the status. This also covers old Sidekick answers, `ot_orders_find` links and the «Масові дії» buttons, which still carry the status as documented in §7.7.
- The explicit-filter semantics of `computeBulkCandidates` are unchanged, so preview, fingerprint and Sidekick numbers stay equal.
- The `ot_bulk_candidates` link itself still needs R2.

**4. The whole confirmed list is visible and orders can be excluded.**
- The confirm panel renders the preview's own bound list: every order, the same list the fingerprint covers.
- «Не включати» adds the order to `?exclude=` by GET on the same path. Other parameters, including the embedded-app ones, are kept; `operation` is dropped. A new check runs with a new fingerprint.
- At 50 excluded orders (`BULK_MAX_EXCLUDED`) the links disappear and a note explains why.
- «Повернути #N» in the filter summary removes an exclusion.
- D11 binding and the state machine are unchanged.

## Tests (exact counts)
- `npx tsc --noEmit -p .`: 0 errors.
- `tests/stage7/bulk`:
  - PGlite: 12 files passed + 1 skipped (PostgreSQL-only); 94 tests passed + 3 skipped.
  - PostgreSQL (`TEST_DATABASE_URL`): 13 files, 97 tests passed.
- Whole `tests/stage7`:
  - PGlite: 32 files passed + 2 skipped; 345 tests passed + 21 skipped.
  - PostgreSQL: 34 files, 366 tests passed.
- `tests/i18n` and `tests/ui`: 7 files, 48 tests passed.
- `npm run sidekick:tools -- --check`: up to date (8 files). I did not touch the catalog or extensions.
- Verifier repro tests for findings 1 and 3, copied verbatim into `tests/_review-bulk-fix/` and run against the fix: they pass on PGlite and PostgreSQL. Directory deleted.
- Verifier repro test for finding 2: still fails (0 vs 7) until R2 is applied, as expected.
- Verifier repro test for finding 4: its server-render assertion does not apply. The list comes from the preview action result, as the verifier's own fix plan asked, and `ready-list.test.ts` covers it by substituting `useFetcher`.
- E2E (`scripts/e2e-stage7.mjs`) on a fresh build with a private demo on port 3947: **21/21 steps, 360 checks, 0 page issues** (console, hydration, HTTP) and 0 tap findings. New checks:
  - `waybills.create?status=paid`: explanation shown, link without the status.
  - All 13 orders visible before confirming; «Не включати» gives a button with 12; «Повернути» gives 13 again.
  - Next-step button in the progress card and on `/operations/:id`.
  - `?operation=<unconfirmed check>` shows «Перевірити ще раз» and no progress card.
  - Phone 320: the whole list is shown, «Не включати» gives 5, no overflow, tap targets ≥ 24 px.
- Screenshots of the list: `<scratchpad>/review/bulk-fix/list-desk.png` and `<scratchpad>/review/bulk-fix/list-m320.png`.

## Mutation checks
Each row: revert only the fix, run the new test, restore. Every restore was verified with sha256sum.

| # | Mutation | File | Result |
|---|---|---|---|
| M1 | remove `isNotNull(confirmedAt)` for "latest" | status.server.ts | latest-status: 4 failed |
| M1b | sort by `createdAt` instead of `confirmedAt` | status.server.ts | latest-status: 1 failed ("newest confirmation wins") |
| M3 | loader back to `getBulkOperationStatus` for `?operation=` | bulk-operation.tsx | latest-status: 1 failed (preview showed as a progress card) |
| M2a | `waybillsPath` always null | bulk-operation.tsx | waybill-scope: 2 failed |
| M2b | `waybillsQuery` null | operation-status.tsx | waybill-scope: 1 failed |
| M2c | next-step button in the inline progress card hidden | bulk-operation.tsx | waybill-scope: 1 failed |
| M2d | `waybillScopeFilter` returns the filter unchanged | candidates.server.ts | waybill-scope: 3 failed |
| M4a | `readyOrders` limited to 10 in the service | operations.server.ts | ready-list: 4 failed |
| M4b | `<ReadyOrdersList>` removed from the confirm panel | bulk-operation.tsx | ready-list: 4 failed |
| M4c | «Не включати» column removed | bulk-operation.tsx | ready-list: 3 failed |
| M4d | action passes only 10 `readyOrders` | bulk-operation.tsx | ready-list: 4 failed |
| M4e | «Повернути» link keeps the exclusion | bulk-operation.tsx | ready-list: 1 failed |

Final sha256:
- status.server.ts `ac469a2a…07ce9`
- candidates.server.ts `cec39b5b…1cd567`
- operations.server.ts `41d8a10d…591950`
- bulk-operation.tsx `e23ea637…10c70c`
- operation-status.tsx `f5cf95db…77284c`

### Відхилення (для docs/stage7-design.md §18)
- 02.12.2026, фінальний огляд етапу 7 (виправлення «bulk», знахідки 1–4):
  1. «Остання масова операція» — це найновіша ПІДТВЕРДЖЕНА операція (`confirmed_at` не null; порядок `confirmed_at` ↓, `id` ↓). Так працюють `getBulkOperationStatus` і `ot_operation_status` без `operationId`, за видом або взагалі. Перевірки `previewed` / `expired` і скасовані до підтвердження доступні лише за id. Якщо підтвердженої операції немає — `null`, посилання веде на `/bulk/<вид>`. Причина: сторінка `/bulk/:kind` створює перевірку автоматично під час кожного відкриття, тому «остання» показувала її, а не операцію, яку запустила людина. Перевірено тестом `tests/stage7/bulk/latest-status.test.ts`.
  2. `?operation=<id>` на `/bulk/:kind` показує прогрес лише видимої ПІДТВЕРДЖЕНОЇ операції цього виду (`confirmedOperationIdOfKind`, один запит замість чотирьох). Для неперевіреної перевірки відкривається звичайна сторінка: автоперевірка, підтвердження, «Перевірити ще раз». На `/operations/:id` для неперевіреної перевірки написано «Перевірив (не підтверджено): …» замість «Запустив».
  3. Посилання на створення накладних будує `waybillScopeFilter` (`bulk-operations/candidates.server.ts`): той самий фільтр без статусів, які вже охоплює типовий набір `waybills.create` (paid / awaiting_review / needs_correction).
     - Сторінка перевірки пропонує «Створити накладні для перевірених» у підсумку, у картці прогресу після завершення і на `/operations/:id` завершеної перевірки.
     - Сторінка накладних із фільтром статусу без «Очікує перевірки» (напр. `status=paid`) пояснює, що готових не буде, і дає посилання без статусу.
     - Посилання показуються лише за наявності дозволів виду `waybills.create`.
     - Семантика явного фільтра `computeBulkCandidates` не змінилася: перегляд, відбиток і числа Sidekick ті самі. Кнопки «Масові дії» переносять статус, як і раніше (§7.7).
     - Перевірено тестом `tests/stage7/bulk/waybill-scope.test.ts`.
  4. Панель підтвердження показує ВЕСЬ прив'язаний список (`BulkPreview.readyOrders` — елементи перевірки в порядку `seq`, ≤ 500; без персональних даних: id, номер, статус).
     - Список — розкривний блок «Замовлення цього списку (N)», відкритий при N ≤ 20; DataTable (на 320 px — картки).
     - Біля кожного замовлення — «Не включати»: GET на той самий шлях із `?exclude=`; інші параметри зберігаються, `operation` прибирається; далі нова перевірка з новим відбитком.
     - Коли виключено 50 замовлень (`BULK_MAX_EXCLUDED`), «Не включати» зникає, а сторінка пояснює чому.
     - «Виключено вручну» в підсумку фільтра — посилання «Повернути #N».
     - Прив'язка підтвердження (D11) і автомат станів не змінилися.
     - Перевірено тестом `tests/stage7/bulk/ready-list.test.ts` і E2E: видно 13 із 13; «Не включати» → 12; «Повернути» → 13; 320 px.

## Known limitations
- The full list appears once the client-side check returns. During SSR, or without JS, the panel shows «Готуємо список…»; confirming always required JS. The list is the bound one (from the preview), not the loader's separate dry run.
- Until R2, `ot_bulk_candidates` still links to `/bulk/waybills.create?status=paid`. That page now explains the problem and links to the version without the status, so it is no longer a dead end, just one extra click.
- "Latest" is `null` when the person never confirmed anything (no fallback to a preview).
- M7-14 (volume of preview rows) is unchanged.

## REQUESTS for the lead (files I don't own)

**R1. `app/modules/commands/catalog.ts`, `ot_operation_status` description.** Then run `npm run sidekick:tools` and `npm run sidekick:tools -- --check`. Replacement (479 ASCII characters):
```
"Progress of a bulk operation: by id (any state), or the latest one a person confirmed (optionally of a kind; an " +
"unconfirmed check is never the latest): status (queued, running, completed, completed_with_errors, cancelled, " +
"failed; by id also previewed, expired), counts of done, skipped, failed and already existing items, skip reasons " +
"and sample order numbers. null: nothing confirmed yet. Staff see their own operations, the owner sees all. Link to " +
"the progress page. Read-only."
```

**R2. `app/modules/commands/queries/bulk-candidates.server.ts`, link only.** The numbers in the answer keep the explicit filter.
```ts
import { computeBulkCandidates, groupBlocked, waybillScopeFilter } from "~/modules/bulk-operations/candidates.server";
// …
const results: Output["results"] = [appLink(bulkPagePath(input.kind, input.kind === "waybills.create" ? waybillScopeFilter(filter) : filter, docs))];
```
The `orders.revalidate` link keeps `filter`. As the regression test, add the verifier's finding-2 repro verbatim as `tests/stage7/commands/paid-waybills-link.test.ts`, with imports changed to `../../helpers` and `../bulk/helpers`. It currently fails with 0 vs 7 and passes after the patch. Also add the assertion that the waybill link equals `app://app/bulk/waybills.create`. Existing link tests use only `country` filters, so they are unaffected.
- Optional, for consistency: the same `waybillScopeFilter` for the `noWaybill` link in `app/modules/commands/queries/orders.server.ts` (`ordersLinks`). The other fixer is editing that file now, so coordinate.

**R3. Sidekick guidance for finding 2.** `ot_bulk_candidates` is already at 507 of 512 characters, so put the text on the filter field instead:
- `catalog.ts` `BULK_FILTER_SHAPE.status.describe(...)` (188 characters): `"Order status codes (any of). For waybills for paid orders or orders waiting for a waybill, omit status: the default scope (paid, awaiting_review, needs_correction) keeps re-checked orders."`
- `extensions/ot-sidekick-data/instructions.md`, item 1: change the filter example to "(country, order numbers, dates)". Add: "For 'paid orders' or 'orders waiting for a waybill' pass no `status`: the default scope already covers paid, awaiting_review and needs_correction. Paid orders not checked yet are blocked with `blocked.status`; offer the returned `orders.revalidate` link first, then the waybill link again."
- Regenerate with `npm run sidekick:tools`.

**R4. Docs.**
- `docs/stage7-design.md`:
  - §5.1 row 6, input column: "operationId (будь-який стан) або kind / без входу — остання ПІДТВЕРДЖЕНА (неперевірена перевірка — лише за id)".
  - §5.2 row "для оплачених": "без фільтра статусу (типовий набір)".
  - §7.3: add a paragraph on the visible full list and «Не включати» / «Повернути».
  - §7.6: "остання" = newest confirmed; `?operation=` only for a confirmed operation.
  - Add the deviations block above to §18.
  - M7-18 and the §18 I-A item 6 wording ("людина бачить список перед підтвердженням") are now accurate; optionally add "увесь список (≤ 500) з «Не включати»".
- `docs/stage7-testing.md`:
  - 1.1: add the check `?status=paid` → explanation plus a link without the status.
  - 1.2 step 2: «Замовлення цього списку (13)» shows all 13; «Не включати» → button (12); «Повернути» → (13).
  - 1.2 step 4: «Створити накладні для перевірених» button.

**R5. Optional, not needed.** `operation-status.server.ts` needs no change for finding 3: the preview link now opens a working page.