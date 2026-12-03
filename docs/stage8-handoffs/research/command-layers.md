<!-- Етап 8, S8-0: звіт дослідження наявного коду (агент, лише читання), 2026-12-02. Мова — англійська (технічна). -->

# Stage 8 map: existing command layers

Branch `claude/stage-8-telegram-bot`, working tree clean. I changed nothing. Bot code, Telegram tables, identity binding, confirmation drafts and notification sending do **not** exist yet. The only Telegram traces are enum values, `via` options, type stubs and a placeholder in the settings UI.

## 1. The four layers

### A. Stage 7: `executeCommand` (app/modules/commands/dispatch.server.ts:250)
- **Signature:** `executeCommand(ctx: ServiceContext, req: {channel: CommandChannel; name: string; input: unknown}, opts?: {startedAt?; journal?: boolean; inputSha256?})` returns `ExecuteCommandResult` (:150).
  - Success: `{ok:true, output, chars, trimmed, httpStatus:200}`.
  - Failure: `{ok:false, code: ToolErrorCode, httpStatus, issuePaths?}`.
  - Both also carry `tool, durationMs, responseChars, operationId, journaled`. The error body is `toolErrorBody` (:186).
- **Channel:** an explicit parameter. `COMMAND_CHANNELS = ["sidekick","telegram","whatsapp"]` (types.ts:18). `executableTool(channel, name)` (:201) runs only catalog tools that list the channel AND have `kind:"data"` AND `risk:"read"`. Anything else returns `unknown_tool`, so this layer is read-only by construction.
- **Permissions:** `accessRefusal` (:213).
  - `ownerOnly`: `requireFinance(ctx,"view")` runs first, else `owner_only`.
  - `permission:null`: the actor needs at least one permission.
  - `finance.*`: `canFinance`. Everything else: `can()`.
- **Preview/confirm/idempotency:** none. A test forbids `confirmed:` and write-service calls anywhere in app/modules/commands/** (tests/stage7/commands/dispatch.test.ts:69-79).
- **Journal:** `writeCommandJournal` (journal.server.ts:150) writes one `command_journal` row per result (schema.ts:2805-2836; drizzle/0014_stage7_sidekick.sql:59). CHECK constraints:
  - `channel IN ('sidekick','telegram','whatsapp')`: **telegram rows can be stored today.**
  - `tool ~ '^[a-z][a-z0-9_]{0,63}$'`, and `journalToolName` (:103) stores only exact catalog names, otherwise `unknown`.
  - `outcome IN JOURNAL_OUTCOMES` (types.ts:67): ok, invalid, forbidden, not_found, unknown_tool, too_large, origin_denied, unauthenticated, method_not_allowed, error. There is no preview or confirm state.
  - `actor_id` and `actor_role` are both null or both set (owner|staff). `input_sha256` is the SHA-256 of canonical JSON; `operation_id` is a uuid.
  - Retention is 180 days (`purgeCommandJournal` :161).
  - Finance tools also write audit_log `finance.command_*` with `via:"telegram"` (`financeVia`, queries/finance.server.ts:36).
- **Output limits:** strict zod output, `piiKeyViolations` (projections/budget.ts:87), and `fitToBudget` to 8 000 characters (`SIDEKICK_BUDGETS.responseMaxChars`, limits.ts:45). Lists are capped by `RESPONSE_LIST_LIMITS` (limits.ts:108); titles are capped at 80 characters.
- **Links:** `results` holds `{url:"app://app/<path>"}` or a `resource_link gid://onetunne/Shipment/<uuid>`. These are Sidekick-only formats and need translating for Telegram.
- **PII:** `DATA_CLASSES` (types.ts:38) has no personal class. No names, addresses, postal codes, phones, emails, notes, waybill numbers or tracking numbers.

### B. Stage 5: `runWarehouseCommand` (app/modules/warehouse/commands.server.ts:1428)
- **Signature:** `(ctx, name: string, rawInput: unknown, opts?: {confirmed?: boolean; via?: "telegram"|"command"})` returns `WarehouseCommandOutcome` (:1400). Statuses: `ok{data}`, `confirmation_required{input, preview}`, `refused{unknown_command|forbidden|invalid_input, permission?, issues?}`, `error{code, params}`.
- **Order of checks:** command exists, then `can(actor, permission)`, then zod. A write without `confirmed:true` returns a preview and changes nothing; otherwise it runs. Services check `requirePermission` again.
- **Confirmation:** a plain boolean. This layer has no TTL, no actor binding and no draft store. The server-side draft (id in the button, same staff member, expiry) is only a design in docs/telegram-warehouse-readiness.md §3.4.
- **Idempotency:** the caller supplies `operationId` (`newCommandOperationId()` :386, schema :368).
  - Keys: `manual:<id>`, `manual:<id>:<materialId>`, or `production_receipts.idempotency_key`.
  - A repeat returns `result:"replay"`. Reusing the id for a different operation returns `warehouse.error.operationReused`.
  - `withOperationLock` (:507) takes `pg_advisory_xact_lock(0x57434f50, hashtext(operationId))`; check and write happen in one transaction.
- **Audit:** writes only. audit_log `warehouse.command_executed/_refused/_failed`, entity "warehouse", details `{via, command, outcome|reason|code}` (:1437-1465). Reads and invalid input are not audited. Nothing goes to command_journal.
- **Output and helpers:** typed results (:131-345). `formatWarehouseCommandOutcome(outcome, locale)` (:1503) gives uk/en bot text; `warehouseCommandsFor(actor, locale)` (:1374) gives a bot menu.
- **PII:** no customer data and no costs; notes are masked.

### C. Stage 6: `runFinanceCommand` (app/modules/finance-reports/commands.server.ts:570)
- **Signature:** `(ctx, name, rawInput, opts?: {confirmed?; via?: "telegram"|"assistant"|"command"|"sidekick"}, registry = FINANCE_COMMANDS)` returns `FinanceCommandOutcome` (:542), with the same four statuses.
- **Permissions:** the first line, `requireFinance(ctx,"view")`, **throws** `ForbiddenError` for anyone who is not the owner (including staff with forged permissions). Then the per-command level check (`canFinance`), then zod.
- **Write branch:** no write commands exist. The registry would require a preview, `finance.manage` and an `operationId`, and would run under `lockFinanceOperation(tx, "command|<operationId>")`.
- **Audit:** every call, reads included. audit_log `finance.command_executed/_refused/_failed/_previewed {command, via}`, entity "finance_command", no amounts.
- **Helpers:** `formatFinanceCommandOutcome(outcome, locale)` (:660), `financeCommandsFor(actor, locale)` (:519), `newFinanceOperationId` (:558).
- **PII:** no customer data, partner codes only, no waybill numbers. Missing money is shown as "—", never 0.

### D. Stage 4: `runAssistantTool` (app/modules/assistant/tools.server.ts:799)
- **Signature:** `(ctx, name, rawInput, options?: {confirmed?; mode?}, registry = ASSISTANT_TOOLS)` returns `AiToolExecutionResult` (llm/types.ts:113). Refusal reasons: unknown_tool, invalid_input, forbidden, global_pause, order_paused, stale_confirmation.
- **Permissions:** `isToolAllowedFor` (:724; owner-only permissions require role owner), then `requirePermission`.
- **Confirmation:** `confirmationReason(tool, mode)` (:750).
  - read: never. critical/financial: always. write: always in manual, in semi only if flagged, never in auto.
  - `mode = stricterMode(options.mode ?? automation.mode, automation.mode)`.
  - Changes are refused when the global automation pause or the order's pause is on.
- **Binding:** cancel/reissue are bound to `waybillNumber` (`stale_confirmation`); address updates to `expectedVersion`. No TTL, no actor binding.
- **Audit:** changes only. `assistant.tool_executed/_refused/_failed` with **`via:"assistant"` hard-coded** (:813).
- **Outputs are not PII-safe:** `get_order` returns address and contacts when asked (marked `untrusted:true`); create/cancel/reissue return waybill numbers; `propose_address_change` returns before/after values.

## 2. Command lists

### Stage 7 catalog: telegram channel (`SIDEKICK_AND_TELEGRAM`, catalog.ts:530)
All 16 are data tools with risk read.

| Tool (catalog.ts line) | Permission | Owner only | Input | Output |
|---|---|---|---|---|
| `ot_orders_find` :555 | orders.view | no | status[], country, problem category/code, hasProblems, noWaybill, delay, placed from/to, priority, limit ≤ 20 | number, status, country, date, waybill state, problem codes |
| `ot_order_status` :610 | orders.view | no | orderNumber | items, problems (field names, no values), shipment state + tracking code, packing, available actions |
| `ot_problems_summary` :684 | problems.view | no | category, source, severity, country | groups with sample order numbers |
| `ot_bulk_candidates` :735 | orders.view | no | kind (5), filter, docs | dry run: ready/blocked by reason, missingPermissions, parts |
| `ot_shipments_overview` :786 | orders.view | no | country, carrier | 9 groups, lastTrackingCheckAt |
| `ot_operation_status` :820 | orders.view | no | operationId or kind | bulk operation progress |
| `ot_packing_queue` :865 | packing.perform | no | country | tab counts |
| `ot_stock` :906 | warehouse.view | no | mode summary/item/low/materials | stock without costs |
| `ot_production_status` :1004 | warehouse.view | no | batch or list | batch status |
| `ot_restock_recommendations` :1082 | warehouse.view | no | limit, model, color | recommendations |
| `ot_form_link` :1134 | warehouse.view (+ form permission) | no | form (6 kinds) | prefilled link only |
| `ot_finance_summary` :1184 | finance.view | **yes** | period, currency, compare | summary result unchanged |
| `ot_finance_order` :1210 | finance.view | **yes** | orderNumber | order profit |
| `ot_finance_breakdown` :1229 | finance.view | **yes** | dimension (5), period, productionPeriod | breakdown |
| `ot_finance_attention` :1267 | finance.view | **yes** | none | attention counts |
| `ot_help` :1286 | any active user | no | query, language, topic | up to 3 articles |

`ot_bulk_stage_filter` and `ot_shipment_stage_action` are Sidekick-only.

### Stage 5 warehouse commands (`WAREHOUSE_COMMAND_NAMES`, :85)
- **Read (warehouse.view):** `stock_summary`, `low_stock`, `item_stock`, `production_status`, `recommendations`.
- **Write (all need confirmation and `operationId`):**
  - `receive_stock`: warehouse.receive, calls `receiveStock`.
  - `mark_defective`: warehouse.receive, calls `markDefective`.
  - `start_packing`: packing.perform, calls `startPacking`.
  - `receive_production`: warehouse.receive, calls `receiveProduction`. `assistantRisk:"critical"` because a receipt is irreversible.
  - `material_receive`: warehouse.receive, calls `applyMaterialStock`.

### Stage 6 finance commands (`FINANCE_COMMAND_NAMES`, :50; all read, finance.view)
- **Commands:** `finance_summary`, `finance_order`, `finance_top` (products/countries/partners, top 10), `finance_shipping`, `finance_partners`, `finance_attention`.
- **Periods** (`financePeriodSchema` :108): presets today, yesterday, last7, last30, thisMonth, lastMonth, thisYear, lastYear, or `{from,to}` of at most 366 days. There is no calendar-week preset.
- **Metrics in the summary:** turnover, refunds, net revenue, profit fact and forecast (separate), profit label (`net_profit` only for a closed month), coverage, missing data, comparison.
- **Gross profit is not in the summary.** It exists in report data and report text.

### Stage 4 assistant tools
- **Read:** `find_orders`, `get_order`, `list_problems`, `propose_address_change`, the six finance tools, `finance_dataset`.
- **Write:** `revalidate_order` (orders.edit) and `update_order_address` (orders.edit, confirmation flagged).
- **Critical (always confirmed):** `create_waybill` (waybills.create), `cancel_waybill` (waybills.manage), `reissue_waybill` (waybills.manage + waybills.create).
- **Warehouse:** `warehouse_<command>` wrappers for all ten warehouse commands.

## 3. Notifications, LLM, knowledge base
- **Notifications** (app/integrations/notifications/types.ts): type only, no sending.
  - Categories: daily_report, critical_error, waybill_problem, delivery_delay, api_problem, low_stock, cost_overrun (`cost_overrun` is planned only, :54).
  - `audience` owner|staff and optional `requiredPermission`; `canReceiveNotification` (:60), `recipientsFor` (:67).
  - `Notifier {channel:"telegram"; send()}` (:71) is a type only.
  - `financeReportNotification(input, locale, link)` (finance-reports/notifications.ts:12) is owner-only with finance.view. Its body comes from `formatFinanceReportText` (report-text.ts:58), which covers day/week/month/year/custom and includes gross profit.
- **Daily report scheduling:** only snapshots exist. `finance.snapshot_scheduled` runs hourly and creates day/week/month snapshots after 06:00 Kyiv when `reports.scheduledSnapshots` is on (finance-reports/jobs.server.ts, internal). There is no job worker in demo. Low-stock source: the `stock_alerts` table.
- **LLM** (app/integrations/llm/types.ts): `LlmProvider {id, model, complete(LlmRequest)}` (:64), `AiToolDefinition`, risks read/write/critical/financial, modes manual/semi/auto, `AiBudget`. No implementation.
- **Knowledge base:** `KnowledgeBase.search()` plus `NullKnowledgeBase` (knowledge/types.ts:90/96). Curated articles live in app/modules/knowledge-base: 16 slugs in each of uk and en, audience all or owner. Search is `searchArticles(query, {language?, topic?, includeOwnerArticles, limit})` (search.ts:99); `CuratedKnowledgeBase` (:125).

## 4. Your feature list mapped to existing functions

**Orders**
- **List new and paid orders — EXISTS:** `ot_orders_find {status:["paid"], placedFrom}` (orders.view). There is no "new/unseen" status.
- **Search by order number — EXISTS:** `ot_order_status`. Search by name or phone is deliberately absent.
- **Line items and delivery data — PARTIAL:** `ot_order_status` gives items and states but no address, phone or tracking number. Only `get_order` with `includeAddress` exposes them, which conflicts with the no-PII-in-Telegram rule.
- **Edit address / postal code / phone — PARTIAL:** `updateOrderData(ctx, orderId, {expectedVersion, email?, contactPhone?, shipping})` (orders/workflow.server.ts:322, orders.edit) and `acceptSuggestion(ctx, issueId, candidate)` (:419); preview via `propose_address_change`. Missing: confirmation token and the PII decision.
- **Resync with Shopify — EXISTS:** `requestShopifyResync(ctx, orderId)` (shopify-sync/pending-lines.server.ts:77, orders.edit; returns "demo" in demo). Bulk kind `orders.resync`.
- **Problem orders — EXISTS:** `ot_problems_summary`; `ot_orders_find {hasProblems, problemCode, delay}`.

**Waybills**
- **Create one — EXISTS as a service:** `createWaybill(ctx, orderId, {source})` (shipments/waybill.server.ts:417, waybills.create). It is idempotent and works only from status awaiting_review. In production it returns `carrier_not_configured` unless `NOVA_POST_SHIPMENTS_ENABLED=true`.
- **Bulk-create all available — EXISTS:**
  - `previewBulkOperation(ctx, {kind:"waybills.create", filter, excludeOrderNumbers?})` (bulk-operations/operations.server.ts:209).
  - Then `confirmBulkOperation(ctx, {operationId, idsSha256, version, expectedKind?})` (:344). It is bound to the actor, expires after 15 minutes, moves previewed→queued by compare-and-set, takes at most 500 items and allows one active operation per kind. Requires orders.bulk + waybills.create.
  - Production uses the `bulk.operation` job; demo uses `pumpDemoOperation`. `cancelBulkOperation` (:369).
- **Reissue — EXISTS:** `reissueWaybill(ctx, shipmentId)` (shipments/reissue.server.ts:103, waybills.manage + waybills.create).
- **Cancel — EXISTS:** `cancelWaybill` / `cancelWaybillDetailed` (waybill.server.ts:992/893, waybills.manage).
- **Check addresses before creating — EXISTS:**
  - Read-only: `ot_problems_summary`, `ot_bulk_candidates`.
  - Writing: `validateOrderById(ctx, id, trigger)` (workflow.server.ts:235) applies automatic fixes, so it is not read-only.
- **Labels / invoices / customs as PDF — PARTIAL:**
  - `fetchCarrierDocument(ctx, orderId, shipmentId, "label"|"invoice"|"customs_declaration")` (shipments/documents.server.ts:32, orders.view) returns bytes. Nova Post supports all three kinds; the test carrier only labels; Nova Global none.
  - The app's own invoice (`loadOrderInvoice` :59) is HTML data only, no PDF.
  - Sending files to Telegram is missing, and these documents contain recipient PII.
- **Bulk document download — PARTIAL:**
  - `mergeCarrierLabels(ctx, orderIds ≤ 25)` (packing/documents.server.ts:281) produces one merged PDF.
  - `loadPrintBatch(ctx, ids ≤ 50, docs, locale)` (:81) returns HTML print data only.
- **Tracking — EXISTS:** `ot_shipments_overview`, `refreshShipmentTracking(ctx, shipmentId)` (tracking/tracking.server.ts:479, waybills.create), bulk refresh kind.
- **Duplicate-waybill protection — EXISTS in services:** unique indexes `shipments_one_active_per_order_uq` and `shipments_carrier_reference_uq` (schema.ts:650/653), plus results `already_exists` / `recovered` / `unknown`.

**Warehouse / production**
- **Stock — EXISTS:** `ot_stock`, `stock_summary`, `item_stock`.
- **Reservations — PARTIAL:** counts only via `ot_stock` / `item_stock`. `listItemReservations(db, stockItemId)` (warehouse/stock.server.ts:583) has no permission check.
- **Production batches — EXISTS:** `ot_production_status`.
- **Create a new production batch — PARTIAL:** `createBatch(ctx, BatchInput)` (production/batches.server.ts:321, production.manage) has **no idempotency key**; `ot_form_link` only returns a link.
- **Receive goods into stock — EXISTS:** `receive_stock`, `receive_production`, `material_receive`.
- **Packaging materials — EXISTS:** `ot_stock {mode:"materials"}`, `material_receive`.
- **Low-stock warnings — EXISTS for reading:** `low_stock` and `ot_stock` low/alerts. Sending is MISSING.

**Finance (owner only)**
- **Turnover for day / week / month — EXISTS:** `finance_summary` presets or a custom range. An ISO calendar week only via a custom range or report kind "week".
- **Net and gross profit — PARTIAL:** the summary gives the profit fact and forecast plus the label. Gross profit only via `buildLiveReport(ctx, {kind, period, currency})` (finance-reports/snapshots.server.ts:347) and `formatFinanceReportText`.
- **Profit of one order — EXISTS:** `finance_order`.
- **Shipping costs — EXISTS:** `finance_shipping`.
- **Production costs — EXISTS:** only through `ot_finance_breakdown` dimension production, fixed 30/90/365 days (`loadProductionStats` with the actor).
- **Most profitable products — EXISTS:** `finance_top` products.
- **Reports and document export — PARTIAL:**
  - Reports: `findReportSnapshot` / `listReportSnapshots` / `getReportSnapshot` / `saveManualSnapshot` (manage).
  - Export: `exportFinanceDataset(ctx, params, {locale})` (export.server.ts:178) returns a CSV/XLSX body (CSV ≤ 50 000 rows, XLSX ≤ 10 000; audit `finance.exported` has no `via`).
  - File delivery and scheduled sending are missing.

## 5. Traps
1. **F8 import rules.**
   - tests/stage6/core/access-scanner.test.ts:225-233 checks app/pages/**, app/routes/**, assistant/tools.server.ts, warehouse/commands.server.ts, finance-reports `*command(s).server.ts`, and app/modules/commands/**.
   - tests/stage7/commands/f8-scan.test.ts:83 checks modules/commands/** and modules/knowledge-base/**.
   - Forbidden: any name in `INTERNAL_POSTING_FUNCTIONS` (finance/core/contracts.ts:113, e.g. `postEntries`, `syncOrderFinance`, `loadFinanceSettings`); any import, even type-only, of `INTERNAL_ONLY_MODULES` (:236) or `INTERNAL_JOB_MODULES` (:281, including `finance-reports/jobs.server`) or of `~/modules/finance/jobs.server`; namespace, default, dynamic or `export *` imports of modules that define them; transitive re-exports.
   - **A new app/modules/telegram/** is in neither scanner today.** Add it to both surface lists. New webhook routes under app/routes are scanned automatically.
2. **Keep Telegram write code out of app/modules/commands.**
   - Writes there break dispatch.test.ts:69-79.
   - Catalog tests (tests/stage7/catalog-limits.test.ts:202-262) require at most 20 tools (18 used), every tool listing the sidekick channel, and data tools being read-only. So no write tools or telegram-only tools can go into the catalog.
3. **command_journal limits for writes.** It journals only catalog names (otherwise `unknown`) and has no preview/confirm outcomes. Changing those enums needs a migration (types.ts:4-6).
4. **Actor id format.**
   - Bulk confirm requires `op.actorId === ctx.actor.id`. Background processing rebuilds the actor via `resolveStoredActor` (bulk-operations/actor.server.ts:25), which accepts only `shopify:<sub>` or demo ids.
   - So build the Telegram actor with `resolveShopifyActorReadOnly(db, shopifyUserId, ownerIds)` (server/context.server.ts:129), not a new `telegram:` id.
   - `productionServiceContext()` (production-runtime.server.ts:84) uses `SYSTEM_ACTOR`, which has role owner and all permissions; replace the actor before any user request.
5. **`runFinanceCommand` throws** rather than returning "refused" for non-owners; the caller must catch it.
6. **`runAssistantTool` audit and confirmations.** It logs `via:"assistant"` with no option to change it. Its confirmations depend on the automation mode (auto skips confirmation for writes), and its outputs contain PII and waybill numbers.
7. **Calls with no permission check of their own:** `listStock`, `loadAlertSummary`, `listItemReservations`, `queryProblems`, `listMaterials` (keep `includeCosts:false` for staff). Check permissions before calling them.
8. **No idempotency in some services.** `createBatch` has no key, and a Telegram write needs its own one-time server confirmation token (stage7-design §12: bound to actor, command name, SHA-256 of input, expiry). Neither exists.
9. **The PII rule in CLAUDE.md (no real personal data in Telegram)** conflicts with "delivery data", "edit address/phone" and sending carrier PDFs, which contain recipient data. This needs the owner's decision.
10. **Message size and links.** The 8 000-character budget is Sidekick's. Telegram's message and button-data limits must be checked in the official Bot API docs, and `app://` links need converting.
