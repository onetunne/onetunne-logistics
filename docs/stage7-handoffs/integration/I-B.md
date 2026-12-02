## I-B hand-off: command-layer integration (link shape, form prefill, catalog fixes, via "sidekick")

All five tasks are done.
- `npx tsc --noEmit -p .`: 0 errors across the whole project, including I-A's in-progress files.
- `flock /tmp/stage6-build.lock npm run build`: OK.
- `npm run sidekick:tools -- --check`: "up to date (8 files)".
- No git command changed the tree. I touched only files I own, plus the one-line `via` union in `finance-reports/commands.server.ts` that the task allowed.

The biggest change is the link format. Every data tool now returns its links in a `results` array instead of `links`, shaped exactly as `build-app-data.md` documents (details under "What was implemented").

### Files
**Created**
- `app/lib/form-prefill.ts`
- `tests/stage7/commands/bulk-scan.test.ts`

**Modified, command layer**
- `app/modules/commands/catalog.ts`
- `app/modules/commands/dispatch.server.ts`
- `app/modules/commands/projections/budget.ts`
- `app/modules/commands/projections/links.ts`
- `app/modules/commands/queries/`: `bulk-candidates`, `finance`, `form-links`, `help`, `operation-status`, `order-status`, `orders`, `packing`, `problems`, `shipments`, `warehouse` (all `.server.ts`)

**Modified, other owned files**
- `app/hooks/use-form-prefill.ts`
- `extensions/ot-sidekick-data/instructions.md` (hand-edited: two bullets and point 7)
- `extensions/ot-sidekick-data/tools.json` (regenerated; only the `ot_bulk_candidates` description changed)
- `docs/sidekick-readiness.md`

**Modified tests**
- `tests/stage7/catalog-limits.test.ts`
- `tests/stage7/commands/{queries,finance,pii-size,budget-pg}.test.ts`
- `tests/stage7/knowledge/knowledge-base.test.ts`
- `tests/stage7/client/form-prefill.test.ts`

**Shared file, exact edit:** `app/modules/finance-reports/commands.server.ts`, in `RunFinanceCommandOptions`:
```ts
-  /** Канал для журналу. */
-  via?: "telegram" | "assistant" | "command";
+  /** Канал для журналу ("sidekick" — інструменти Sidekick командного шару, етап 7). */
+  via?: "telegram" | "assistant" | "command" | "sidekick";
```
The knowledge base is unchanged. Articles keep their internal `links: {path, name}`; the `name` is simply no longer sent out.

### What was implemented
**1. Link shape (S7-5 REQUEST 4).** What I relied on in build-app-data.md, read 02.12.2026:
- "Your tool should return a `results` array containing one or more resource link objects."
- For resource links, `type` ("Must be "resource_link""), `uri`, `name` and `mimeType` are all "Required: Yes". `mimeType` "Must match the `type` declared in your app's intent configuration".
- For embedded app links: "use a `url` field (not `uri`), and the resource-link `type`, `name`, and `mimeType` fields don't apply". The example is `{ results: [ { url: 'app://email/123' } ] }`.
- `_meta` is optional.

The admin-extensions doc separately says "Use the `app:` protocol … Shopify will handle constructing the base URL".

What changed:
- **Container key.** `links` is now `results` in every data-tool output. Error bodies are unchanged.
- **Page links.** `appPageLinkSchema` is a strict `{ url }` matching `^app://app(/…)?$`, built by `appLinkUrl(path)`. This replaces `appLinkUri`; the old form was `app:/app…`. The `/app` stays because our routes live under it and `application_url` is the server root.
- **Resource links.** `resourceLinkSchema` is a strict `{type, uri, name, mimeType}` with all four fields required and no `_meta`.
  - The `uri` must be `gid://onetunne/<type>/<lowercase uuid>`, where the type comes from `RESOURCE_LINK_TYPES = { Shipment: "application/shipment" }`.
  - A refine check rejects a `mimeType` that doesn't match the gid type.
  - `results` is `z.union([page, resource])`, at most 4 items.
- **Where resource links appear.** Only `ot_order_status` returns one, via `shipmentLink(id, orderNumber)`: name "Waybill of order #1850", `mimeType` `application/shipment`.
- **Removed:**
  - the `BulkOperation` gid (there is no intent, so no valid `mimeType`);
  - the `mimeType` on page links to `/bulk/...` (create intents have no `value`).
- **Budget trimming.** `fitToBudget` never trims `results` (`LINKS_KEY`), even when a `truncated` flag sits next to it.
- **Extension text.** `instructions.md` describes both link shapes.

**2. Form prefill (S7-4 REQUEST 3).**
- `FORM_PREFILL_KEYS`, `ITEM_PREFILL_FORMS`, `parseItemFormPrefill` and `itemFormPrefillSearch` moved to `app/lib/form-prefill.ts`, along with two new helpers, `isPrefillQuantity` and `isItemPrefillForm`. The hook file re-exports them; a test checks they are the same functions.
- `findVariant` now also selects `product_id`.
- Links built by `ot_form_link`:

| Form | Link | `prefilled` |
|---|---|---|
| receive_stock / mark_defective, with quantity | `app://app/warehouse/items/<id>?op=<form>&qty=N` | true |
| same, no quantity | `…?op=<form>` | false |
| production_batch, with quantity | `app://app/production/new?product=<pid>&qty.<vid>=N` (`productionPrefill`) | true |
| production_batch, no quantity | `…/production/new?product=<pid>` | false |
| stock_count, material_receive, production_receipt | plain page link | false |

- `prefilled` is worked out from the generated URL itself, so it is true only when the link really carries the quantity.

**3. Catalog.**
- `ot_packing_queue.queryBudget` is now 10.
- `ot_bulk_candidates`:
  - source is now only `app/modules/bulk-operations/candidates.server.ts#computeBulkCandidates`; `queryBudget` stays at 12 for you to set;
  - new output field `scanTruncated`, passed straight through from `computeBulkCandidates`;
  - the description (507 of 512 chars) and `instructions.md` mention the 5000 limit, and a test ties both to `BULK_SCAN_LIMIT`.
- The `finance_partners` result now has `total` and `truncated`, filled by the new `capPartners()` in `queries/finance.server.ts`. Partner rows are unchanged; the list is cut at 30.
- The PII key guard is still green, and the worst-case response is now 4 128 chars.

**4. `via: "sidekick"`.**
- Handlers now receive `HandlerCall { channel }`.
- `financeVia(channel)` maps sidekick → "sidekick", telegram → "telegram", anything else → "command".
- A test checks that each command-layer finance call writes exactly one `finance.command_executed` row with details `{command, via: channel}`.

**5. Docs.** `docs/sidekick-readiness.md` has a new links subsection with the doc quotes, and updated rows for `ot_order_status`, `ot_bulk_candidates`, `ot_packing_queue`, `ot_form_link`, `ot_finance_summary` and `ot_finance_breakdown`.

### Tests run
Suite: `tests/stage7/{commands,knowledge,extensions,client}`, `catalog-limits`, `tests/stage6/core/access-scanner.test.ts`, `tests/stage6/reports`.

| Run | Files | Tests | Failed |
|---|---|---|---|
| Suite on PGlite | 31 (29 passed, 2 PostgreSQL-only skipped) | 290 passed, 20 skipped | 0 |
| Suite on PostgreSQL (`TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)`) | 31 | 310 passed | 0 |
| All of `tests/stage7` on PGlite, including I-A's in-progress bulk files | 31 (29 passed, 2 skipped) | 325 passed, 21 skipped | 0 |
| `tests/stage7/extensions` alone | 1 | 23 passed | 0 |

Before my changes the owned stage-7 set was 186 passed and 17 skipped.

**Query budget on PostgreSQL**, with I-A's current `candidates.server.ts`:
- `ot_packing_queue`: 10 queries against a budget of 10.
- `ot_bulk_candidates`, heavy input: 6 queries, 14 ms.
- `ot_bulk_candidates` scaling (243 matched):

| Kind | Ready orders | Queries | Time |
|---|---|---|---|
| waybills.create | 7 | 6 | 17 ms |
| orders.revalidate | 150 | 5 | 27 ms |
| orders.resync | 0 | 2 | 6 ms |
| shipments.refresh_tracking | 0 | 2 | 6 ms |
| documents.print | 93 | 2 | 6 ms |

**Mutation checks:** 7 mutations. Each was applied, run until red, restored, and confirmed with `sha256sum -c` OK.

| # | Mutation | Turned red |
|---|---|---|
| M1 | resource-link `mimeType` pairing refine disabled | catalog-limits, 1 test |
| M2 | `fitToBudget` allowed to trim `results` | pii-size, 1 test |
| M3 | finance `via` hard-coded to "assistant" | finance.test, 1 test |
| M4 | `prefilled` always true | queries and client/form-prefill, 2 tests |
| M4b | production link drops the quantity | queries and client/form-prefill, 2 tests |
| M5 | `scanTruncated` hard-coded false | bulk-scan, 1 test |
| M6 | `capPartners` total/truncated wrong | finance.test, 1 test |

### Deviations (for docs/stage7-design.md §18)
- 02.12.2026, I-B (інтеграційний раунд, командний шар):
  1. Посилання у відповідях інструментів даних — масив `results` (а не `links`) у формі документації Shopify build-app-data.md: сторінка застосунку — `{ url: "app://app/<шлях>" }` (лише `url`, без type/name/mimeType; `appLinkUrl` замість `appLinkUri`, форма `app://app…` за прикладом `app://email/123`); посилання-ресурс — лише накладна `{ type: "resource_link", uri: "gid://onetunne/Shipment/<uuid>", name, mimeType: "application/shipment" }`, усі чотири поля обов'язкові, mimeType має відповідати типу gid (`RESOURCE_LINK_TYPES`), без `_meta`. Прибрано gid `BulkOperation` з `ot_operation_status` (у операції немає наміру) і mimeType на посиланнях-сторінках `/bulk/…` (наміри створення не мають `value`; Sidekick пропонує їх за інструкцією розширення). Підписи сторінок (`name`) більше не передаються. Межа розміру ніколи не вкорочує `results`. Перевірено тестами catalog-limits, queries, finance, knowledge, pii-size.
  2. `ot_form_link` заповнює форми: надходження / брак — `/warehouse/items/<id>?op=<форма>&qty=N` (`itemFormPrefillSearch`); нова партія — `productionPrefill` (`?product=<id>&qty.<variantId>=N`), без кількості — лише `?product=<id>`; інвентаризація, матеріали, надходження з партії — без заповнення. `prefilled: true` — лише коли адреса несе кількість. Чисті правила перенесено в `app/lib/form-prefill.ts` (хук `app/hooks/use-form-prefill.ts` їх реекспортує). Нічого не надсилається (тести: точні адреси, рендер картки позиції, loader нової партії, лічильники рухів і партій без змін).
  3. `ot_bulk_candidates`: нове поле `scanTruncated` (фільтр охопив понад `BULK_SCAN_LIMIT` = 5 000 замовлень — Sidekick просить звузити фільтр); джерело в каталозі — лише `computeBulkCandidates`; `queryBudget` не змінено (виміряно 6 запитів на PostgreSQL з поточним кодом I-A).
  4. `finance_partners` у `ot_finance_breakdown`: у `result` додано `total` (скільки рядків повернула команда) і `truncated`; рядки — без змін, не більше 30 (`capPartners`). Тож `result` партнерів більше не тотожний `runFinanceCommand(...).data` (відрізняється лише цими двома полями й обрізанням).
  5. Аудит фінансових команд із командного шару — `via` = канал: "sidekick" (Sidekick), "telegram" (Telegram), інше — "command" (`financeVia`); обробники отримують канал (`HandlerCall`).
  6. `ot_packing_queue.queryBudget` = 10 (виміряно S7-1: лічильники вкладок — з `listPackingQueue`).

### Open points for §17 (dev-store check)
- (a) Does `app://app/<path>` open `/app/<path>`, or does Shopify add or drop the `/app` prefix? If it is wrong, only `appLinkUrl()` needs changing.
- (b) Does Sidekick read the data fields that sit next to `results`? Our responses are hybrid: data plus `results`. Are `{url}` links shown as clickable?
- (c) Does a `resource_link` with our own namespace `gid://onetunne/Shipment/<uuid>` and `mimeType: application/shipment` offer the `shipment_edit` intent and substitute the uuid?

### Known limitations
- Nothing has been checked against a real Sidekick or Shopify; see the open points above.
- Page links no longer carry a human label, because the documented shape has only `url`. Sidekick has to infer meaning from the path and `instructions.md`.
- Telegram (stage 8) will need to turn `app://app/<path>` into a real URL; these links only work inside Shopify.
- **Long order numbers break the bulk links.** A bulk filter with 20 very long order numbers (about 12+ characters each) gives a page URL over 520 characters. The tool then fails with `error` instead of returning a link. With normal shop numbers like `#1850` the longest link is 436 characters. This limit existed before my change; I did not silently drop the filter.
- The partners cut can't be exercised with demo data (fewer than 30 partners), so it is covered by a unit test of `capPartners`.
- `scanTruncated` is tested with a mocked preview; I did not seed 5 000+ orders.
- A removed variant on a production-batch link is not specifically tested. If the form grid hides it, the quantity is ignored while `prefilled` still says true.

### REQUESTS
1. **Lead, `docs/stage7-design.md`:**
   - §6, last paragraph: replace the link description with the new shape (`results`, `{url: "app://app/…"}`, resource link with a required `mimeType`).
   - §17 item 2: replace with open points (a), (b) and (c).
   - §5.1: `ot_bulk_candidates` source and `scanTruncated`; `ot_packing_queue` budget 10; `finance_partners` `total`/`truncated`.
   - §18: paste the deviations above.
2. **Lead, `docs/stage7-testing.md`** (line 221 and step 2.12): change "формат `app:`" to `app://app/<шлях>` (field `url`). Add two checks: a link from `ot_orders_find` opens the filtered list, and "edit this waybill" from `ot_order_status` opens `/app/sidekick/shipment/<uuid>`.
3. **Lead, after I-A's final measurement:**
   - set `ot_bulk_candidates.queryBudget` in `catalog.ts` (measured 6 now; I suggest 8);
   - delete the `ot_bulk_candidates` entry in `MEASURED_OVER_BUDGET` in `tests/stage7/commands/budget-pg.test.ts`;
   - update the budget cell in `docs/sidekick-readiness.md`.
4. **Lead, `CLAUDE.md` stage-7 section:** add that tool links are `results` in the documented Sidekick shapes (app page `{url}`, shipment `resource_link` with `mimeType`), and that the prefill rules live in `app/lib/form-prefill.ts`.
5. **For information only:** I-A already rewrote `tests/stage7/bulk/operations.test.ts` line 262 so it no longer depends on the link key name. No action needed.
