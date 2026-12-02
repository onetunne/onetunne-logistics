## I-A hand-off: bulk operations integration (Sidekick wiring, stale banner, `?intent=`, N+1, shared exports, entry buttons, E2E)

All 7 tasks are done:
- `npx tsc --noEmit -p .` reports **0 errors** for the whole project (checked at the end; I-B's earlier in-progress errors are gone).
- `flock /tmp/stage6-build.lock npm run build` succeeds.
- The full stage-7 E2E ran on a private demo: **20/20 steps, 331 checks, 0 page issues, 0 observations**.
- One regression failure is unrelated to my files: `tests/pages/products.test.ts` failed once on PostgreSQL under load and passes when re-run alone (details under Tests run).
- No git command changed the tree. I touched only the files I own. I did not edit `app/modules/commands/**` or `app/hooks/**`.

### Files
**Created**
- `app/modules/bulk-operations/intent-param.ts`
  - `intentFromParam(raw, kind)` and `INTENT_PARAM_MAX_CHARS = 4096`.
- `app/modules/bulk-operations/entry-links.server.ts`
  - `BULK_ENTRY_KINDS`, `bulkEntryLinks`.
  - `ordersPageBulkFilter`, `problemsPageBulkFilter`, `pickingPageBulkFilter`.
- New tests in `tests/stage7/bulk/`:
  - `candidates-batch.test.ts`
  - `intent-param.test.ts`
  - `entry-links.test.ts`
  - `page-sidekick.test.ts` (uses S7-4's `tests/stage7/client/hook-runtime.ts`)

**Modified (my packages)**
- `app/pages/bulk-operation.tsx`
- `app/modules/bulk-operations/candidates.server.ts`
- `app/modules/bulk-operations/actor.server.ts`
- `app/i18n/messages/bulk-operations.ts`: added `bulkOp.sidekick.*` and `bulkOp.entry.*` in uk and en.
- `scripts/e2e-stage7.mjs`
- `tests/stage7/bulk/codes-actor.test.ts`
- `tests/stage7/bulk/pages.test.ts`: the context mock now spreads `importOriginal`, plus new tests.
- `tests/stage7/bulk/operations.test.ts`: now strict-parses only `output.shape.operation`, because I-B renamed `links` to `results`.

**Exact edits in shared files**
- `app/modules/shipments/waybill.server.ts`
  - `function missingShipperFields(settings: AllSettings)` became `export function missingShipperFields(settings: Pick<AllSettings, "shipper">)`, plus one doc line. Body unchanged.
- `app/modules/tracking/tracking.server.ts`
  - `function trackable(` became `export function trackable(`, plus one doc line. Body unchanged.
- `app/server/context.server.ts`
  - Added the import `import type { DbOrTx } from "~/db/client.server";`.
  - Appended `export async function resolveShopifyActorReadOnly(db: DbOrTx, userId, ownerIds)`. It follows the same rules as `resolveShopifyActor`, but has no insert into `staff_members` and no `last_seen_at` update. A missing row gives the default "Staff".
  - Existing functions are untouched.
- `app/pages/orders.tsx`, `problems.tsx`, `waybills.tsx`, `picking.tsx`, each with three changes:
  - the import from `entry-links.server`;
  - `bulkLinks: bulkEntryLinks(ctx.actor, BULK_ENTRY_KINDS.<page>, <page>PageBulkFilter(filters) | null)` in the loader return;
  - a `<nav aria-label="Масові дії">` block with wrapping `Stack` + `Button size="sm"` links to `href("bulk/<kind>") + search`, placed after `ActionBanner` (on Waybills, as the first child).

### What was implemented
1. **Sidekick wiring on `/bulk/:kind`**
   - The page calls `useSidekickIntent()` and `useBulkStageFilterTool({ kind, operationStarted: Boolean(progressId), readyCount })`.
   - The confirm fetcher moved up from `ConfirmPanel` into the page component, which computes `progressId = confirmedId ?? ?operation=`.
   - An effect calls `intent.complete({ operationId })` only after a successful confirm, and only while `phase === "pending"`. An operation opened through `?operation=` alone does not answer the intent.
   - A Sidekick banner shows "Закрити без змін" (`intent.close()`) while the intent is pending, and an answered/failed note afterwards. It is never shown in demo or without an intent.
   - Server checks are unchanged.
   - I also fixed a pre-existing hooks-order bug: `DocumentsView` called `useState` after an early return.
2. **Stale busy banner**
   - `BusyBanner` hides itself when `data.active.operationId === progressId`.
   - When the inline progress reaches a terminal status, an effect with deps `[terminal, operationId]` calls `revalidate()` once.
   - While progress is shown, no new preview row is auto-created (`canPreview` now also requires `!progressId`).
3. **`?intent=`**
   - Docs I relied on (read 02.12.2026):
     - build-app-actions.md, "Read the incoming intent": *"The same payload is also appended to the landing URL as an `?intent=<URL-encoded JSON>` query parameter on the initial page load. Use it only when server-side rendering…"*. The payload has `action`, `type`, `value`, `data`.
     - Intents API (`app-home/apis/user-interface-and-interactions/intents-api.md`), section `request`: *"Fields declared with `mapTo: 'query_param'` arrive as separate query parameters on the launch URL (not inside the `intent=` JSON)"*, and *"The URL `intent=` JSON may include additional internal fields… don't rely on them"*.
   - All our intent filter fields are `mapTo: "query_param"`. So filters are **not** read from `data`; they come only through `bulkFilterFromQuery`, and an invalid filter is never widened to all orders.
   - Parsing rules:
     - trimmed value ≤ 4096 characters;
     - `JSON.parse` in try/catch;
     - strict zod object `{ action, type }`, extra keys stripped;
     - mapped to the catalog intent whose `url === /app/bulk/<kind>`, then `INTENT_DOCUMENTS`;
     - anything unknown is ignored.
   - The id form (`?intent=invoice_create`) still works, but now only for an intent of this page. `docs=` still takes priority.
4. **N+1 (S7-1 REQUEST 2)**
   - New `loadLineItemsByOrder(db, ids)`: one `inArray` join query per chunk of `CANDIDATE_ID_CHUNK = 1000` ids. The mapping is the same as `loadLineItems` (`effectiveVariant`, product title and image), ordered by `(orderId, position, id)`.
   - `validateMany` reads country rules, options and items only when there is something to validate. The reads run sequentially, not `Promise.all`, so this also works inside a transaction.
   - `waybills.create` uses a pure `precheck` in `createWaybill`'s order, then one batched validation.
   - Public signatures are unchanged: `computeBulkCandidates`, `groupBlocked`, `bulkFilterConditions`, `delayCondition`, `getBulkOperationStatus`.
   - **Query counts on PostgreSQL** (`computeBulkCandidates` = `ot_bulk_candidates`, filter `{}`):

     | State | waybills.create | orders.revalidate |
     |---|---|---|
     | fresh demo (0 ready waybills / 13 ready re-checks) | 3 q, 3 ms | 5 q, 6 ms |
     | validated demo (7 / 13 ready) | 6 q, 9 ms | 5 q, 8 ms |
     | +150 cloned ready (157 / 163 ready) | 6 q, 25 ms | 5 q, 20 ms |
     | 1 018 orders, 2 chunks | 8 q, 115 ms | 7 q, 122 ms |

   - S7-1's `budget-pg.test.ts`, run through `executeCommand` on the finance demo plus 500 fictional orders:
     - heavy `ot_bulk_candidates` (waybills.create): **6 queries**, max 23 ms (was 58);
     - `orders.revalidate` with 150 ready: **5 queries**, 62 ms (was 154 queries, 275 ms);
     - resync, refresh_tracking and documents.print: 2 queries each.
   - Formula: ≤ 6 for up to 1000 scanned orders, +2 per extra 1000, so at most 14 at `BULK_SCAN_LIMIT` (5 000).
5. **Shared rules instead of local copies**
   - `candidates.server.ts` uses the exported `missingShipperFields` and `trackable`.
   - `actor.server.ts` uses `resolveShopifyActorReadOnly` and `DEMO_ACTORS`, both looked up by id, through a **dynamic** `import("~/server/context.server")`. A static import would create a module cycle: context.server → production-runtime → job handlers → bulk jobs → actor.
   - The build prints a warning that context.server is "dynamically imported … but also statically imported". It is harmless and the same kind as existing warnings for `env.server` and `schema`.
   - The demo mirror test now checks the id lookup (distinct ids, demo mode only, prototype-like ids → null).
   - A new parity test shows `resolveShopifyActorReadOnly` gives the same role and permissions as `resolveShopifyActor` for owner, limited staff, inactive staff, co-owner and an unknown user, with zero inserts and `last_seen_at` unchanged.
6. **Entry buttons**
   - Kinds per page: Orders → waybills.create, orders.revalidate, orders.resync; Problems → orders.revalidate; Waybills → waybills.create, shipments.refresh_tracking; Picking → documents.print.
   - Flags are computed in the loader using `BULK_KIND_PERMISSIONS`, so a person without a kind's permissions gets no link for it.
   - A page filter is carried only when every active filter maps exactly. Otherwise the link has no filter:
     - Orders: status, country (search or "with problems" → no filter).
     - Problems, open tab: category, country (resolved tab, severity, source, suggestion or search → no filter).
     - Picking: status tab, priority, country (needs_waybill, model, colour, worker or search → no filter).
     - Waybills: never filtered.
   - The group wraps at 320 px: checked in E2E at 320 and 390 for owner and staff, no button outside the screen, buttons ≥ 24 px.
7. **E2E** (`scripts/e2e-stage7.mjs`, passes `node --check`)
   - The stale-banner observation is now an assertion: no busy banner during or after the person's own operation, and the check counts refresh to "Готові 0" after completion.
   - New step for the entry buttons on all 4 pages: filter carried for status, search not carried, click leads to the bulk page; staff sees them; English "Bulk actions".
   - `documents.print` with JSON intents: invoice only; packing slip + labels; JSON `data` does not become a filter; broken JSON is ignored.
   - 320/390 wrap checks for the entry group.

### Tests run (exact counts)
- **`tests/stage7/bulk`**:
  - PGlite: 10 files, **77 passed, 3 skipped** (the PG-only concurrency file).
  - PostgreSQL: **80/80**.
  - By file: candidates-batch 5, codes-actor 6, entry-links 9, filter 5, intent-param 5, jobs-documents 5, operations 24, page-sidekick 8, pages 10, pg-concurrency 3.
- **bulk + `tests/stage7/client`**: PGlite **160 passed, 3 skipped** (17 files); PostgreSQL **163/163**.
- **S7-1 tests** after my change: `commands/queries.test.ts` + `commands/bulk-scan.test.ts` 21/21 (PGlite); `commands/budget-pg.test.ts` 17/17 (PostgreSQL).
- **Regression, PGlite**: stage2, stage3 (includes `tracking.test.ts`), shipments, stage4, pages, i18n, stage7/client, stage7/extensions: 76 files, **908 passed**.
- **Regression, PostgreSQL**: stage2, stage3, shipments, stage4, pages, i18n, stage7/client, stage7/bulk, integration: 89 files, **996 passed, 1 failed**.
  - The failure is `tests/pages/products.test.ts › order detail customs editor … editable`, in the order-detail customs editor, which I did not touch.
  - Re-run alone it passes: PostgreSQL 11/11, PGlite 11/11. It looks flaky under load.
- **E2E** on a private demo: scratch copy of `build/`, `drizzle/` and `workers/`; new data directory; port 3941; `NODE_OPTIONS=--max-old-space-size=192`; after the flock build.
  - **20/20 steps, 331 checks, 73 s**, 0 console/page/hydration/HTTP issues, 0 observations, 0 small tap targets.
  - My first run was 19/20: my new click check read the h1 before the client navigation had rendered. I made the check wait for the heading and re-ran.
  - Server stopped, scratch app and data deleted.
- **Mutation checks**: 14 run. Each was restored and `sha256sum -c` passed for all 5 mutated files.

  | # | Mutation | Result |
  |---|---|---|
  | M1 | stored actor uses the registering resolver | red: codes-actor |
  | M2 | busy-banner guard removed | red: page-sidekick + pages SSR |
  | M3 | intent completion removed | red |
  | M3b | completion on `?operation=` | first survived; I added a test, now red |
  | M4 | revalidate once-guard removed | survived: the guard was redundant with the effect deps, so I removed it |
  | M4b | no revalidate on terminal | red |
  | M5 | auto-preview while progress is shown | red |
  | M6 | intent of another page accepted | red: intent-param + pages loader |
  | M7 | size limit removed | red |
  | M8 | entry-link permission filter removed | red |
  | M9 | search carried as a filter | red |
  | M10 | batch line-item order reversed | red: parity |
  | M11 | items not passed to validation | red |
  | M12 | `effectiveVariant` dropped | red |

### Відхилення (для docs/stage7-design.md §18)
- 02.12.2026, I-A (інтеграція масових операцій):
  1. `?intent=` на /bulk/:kind: JSON Shopify `{action,type,value,data}` (build-app-actions.md «Read the incoming intent»; Intents API, розділ `request`) — беруться лише `type`+`action` → намір каталогу ЦІЄЇ сторінки (url `/app/bulk/<вид>`); інакше намір ігнорується. Поля фільтра з `data` не читаються: у схемах намірів вони `mapTo: "query_param"`, а за документацією такі поля приходять окремими параметрами запиту, не в `intent=`. Межа 4096 символів, JSON.parse у try/catch, сувора схема. Коротка форма `?intent=<id>` лишається, але тепер теж лише для наміру цієї сторінки.
  2. Банер «зайнято» не показується для власної операції, прогрес якої на сторінці (підтверджена тут або `?operation=`); кінцевий стан прогресу → один `revalidate()` loader; поки прогрес на сторінці, нова перевірка (рядок `previewed`) автоматично не створюється.
  3. Намір Sidekick на /bulk/:kind: `response.ok({operationId})` — автоматично після успішного підтвердження людиною й лише поки намір чекає (`?operation=` сам по собі не відповідає); «Закрити без змін» → `response.closed()`. documents.print операції не має — лише «Закрити без змін». `ot_bulk_stage_filter` реєструється на сторінці; після підтвердження — `operation_started`.
  4. computeBulkCandidates: позиції — `loadLineItemsByOrder` (частини ≤ 1000 id, те саме відображення, що loadLineItems; порядок у замовленні — position, далі id); правила країн і параметри перевірки читаються лише коли є що перевіряти; послідовно, без Promise.all (db може бути транзакцією). Запитів: ≤ 6 до 1000 замовлень, +2 на кожну наступну тисячу (≤ 14 при BULK_SCAN_LIMIT).
  5. Спільні правила: `missingShipperFields` (тепер приймає `Pick<AllSettings,"shipper">`) і `trackable` експортовано без зміни поведінки; `resolveShopifyActorReadOnly` — у context.server.ts; bulk-operations/actor.server.ts імпортує context.server динамічно (статичний імпорт — цикл модулів); демо-актор — DEMO_ACTORS за id (локального дзеркала більше немає).
  6. Кнопки «Масові дії» — група посилань у вмісті сторінок «Замовлення», «Проблеми», «Накладні», «Комплектація» (не в діях заголовка: на телефоні вони розтягуються на всю ширину). Розмітку повторено на 4 сторінках, бо спільний компонент у app/components — поза пакетом. Фільтр переноситься лише при точному відповіднику кожного активного фільтра. Країна в масовій дії порівнюється без регістру й пробілів (`upper(trim)`), у списках сторінок — точним збігом коду: для записів із малими літерами набір масової дії ширший (людина бачить список перед підтвердженням).
  7. DocumentsView: `useState` перенесено перед раннім `return` (порушення правил хуків при зміні фільтра на недійсний).

### Known limitations
- **Nothing was checked with real Shopify, App Bridge or Sidekick.**
  - The `?intent=` JSON shape and the `response.ok` / `closed` flow follow the docs only.
  - Whether `intents.request.value` is filled after a full-page `admin.app.intent.link` navigation is still unknown (as S7-4 noted).
- **No DOM test library.** The intent, banner and revalidate wiring is tested with S7-4's shallow fake hooks runtime plus SSR.
- **Country matching differs slightly** between list pages and bulk pages (deviation 6).
- **Build warning:** the dynamic-import notice for `context.server` (harmless).
- **Flaky test:** `tests/pages/products.test.ts` is flaky on PostgreSQL under heavy parallel load. It is not related to this package.

### REQUESTS
1. **I-B / lead, `app/modules/commands/catalog.ts`:** set `ot_bulk_candidates.queryBudget` to 6 (measured; +2 per extra 1 000 scanned orders, ≤ 14 at 5 000). Remove the `ot_bulk_candidates` entry (58) from `MEASURED_OVER_BUDGET` in `tests/stage7/commands/budget-pg.test.ts`.
2. **Lead, optional:** create `app/components/bulk-entry-links.tsx` to replace the 4 identical nav blocks (about 18 lines each) in orders, problems, waybills and picking. It is outside my ownership.
3. **Lead, docs:**
   - paste the deviations above into §18;
   - in §15, record the shared-file edits listed under Files;
   - in `docs/stage7-testing.md`, add dev-store checks:
     - a real intent to `/app/bulk/documents.print` selects the documents of its type;
     - after "Створити накладні (N)" inside an intent, Sidekick receives `{operationId}` and closes;
     - "Закрити без змін" closes without changes;
     - the "Масові дії" buttons on the 4 pages work;
   - remove S7-5's "stale busy banner" observation from the docs; it is now an E2E assertion.
4. **Still open from S7-3:** REQUEST 5 (shared `downloadLabels` instead of `openLabelsPdf`) was not part of this package and is not done.
5. **Lead:** look at the PostgreSQL flake in `tests/pages/products.test.ts` (order detail customs editor, `editable`); it fails only under load.