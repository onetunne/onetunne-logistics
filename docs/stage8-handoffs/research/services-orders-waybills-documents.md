<!-- Етап 8, S8-0: звіт дослідження наявного коду (агент, лише читання), 2026-12-02. Мова — англійська (технічна). -->

## Stage 8 service map

I only read files. Nothing was edited or run. Branch `claude/stage-8-telegram-bot`, working tree clean.

### 0. How the services are called
- **Context.** Every service takes `ServiceContext {mode, db, actor, carriers, shopify, now}` (app/server/types.ts:11).
  - `getRequestContext` (app/server/context.server.ts:39) works only for HTTP requests on `/demo` or `/app`.
  - The bot has to build its own context, the way Sidekick does in `getSidekickContext` (server/sidekick-context.server.ts:184).
  - Demo: `getDemoRuntime()` (demo-runtime.server.ts:86) plus `new DemoShopifyGateway()`.
  - Production: `getProductionRuntime()` (production-runtime.server.ts:156), using `runtime.carriers` and `runtime.shopify`.
- **Actors.**
  - `resolveShopifyActor(db, sub, ownerIds)` (context.server.ts:93) inserts a staff row; `resolveShopifyActorReadOnly` (:129) does not.
  - Demo actors: `DEMO_ACTORS` (:16), ids `demo-owner` / `demo-staff`.
  - `staff_members` has only `shopify_user_id`. **There is no column or table linking a Telegram user** (stage7-design.md §12 lists it as planned).
- **Errors** (app/lib/errors.ts and domain/permissions.ts):
  - `ForbiddenError(permission)`
  - `DomainError(code, status, params)`
  - `NotFoundError` gives `error.notFound`; `ConflictError` gives `error.conflict` (409).
  - `toActionError` (server/http.server.ts:9) turns these into i18n keys.
  - Server-side text: `makeT(locale)` / `translate()` (app/i18n/index.ts) and `localizeParams` (i18n/localize.ts).
- **Repository functions (`db`-only) check no permission.** The caller must call `requirePermission(actor, "orders.view" | "problems.view")`, as the loaders do.

### A. Orders
- **Statuses.** `ORDER_STATUSES` (domain/order-status.ts:6): paid, awaiting_review, needs_correction, waybill_created, awaiting_picking, packed, handed_to_carrier, in_transit, customs, delivered, delivery_problem, returned, cancelled.
  - **There is no "new" status.** Unpaid Shopify orders are never imported (`skipped_unpaid`, shopify-sync/sync.server.ts:648).
  - Related exports: `ORDER_TRANSITIONS`, `SHIPPED_STATUSES`, `EDITABLE_STATUSES`, `isShipped`.
  - Labels are not in `domain`. They are i18n keys `status.<code>` (i18n/messages/common.ts:34 uk, :147 en) and `shipmentStatus.*` (:49).
- **List and search** — orders.tsx loader (:107), permission `orders.view`:
  - `listOrders(db, {status, q, country, withProblems, page, pageSize≤100})` (modules/orders/repository.server.ts:225) returns rows of `{id, orderNumber, status, placedAt, customerName, countryCode, city, total, currency, itemCount, openIssueCount, openErrorCount, waybillNumber, automationPaused, source}` plus `total`.
  - Counters: `countOrdersByStatus` (:305), `countOpenIssues` (:343).
  - Tabs (`TAB_STATUSES`, orders.tsx:62): paid, needs_correction, awaiting_review, waybill_created, cancelled, plus problems.
  - **Caution:** `q` searches with ILIKE across order number, first name, last name, city and email (:239-243), so it searches personal data.
  - **No exported exact lookup by order number exists.** Private copies are at assistant/tools.server.ts:188 and commands/queries/order-status.server.ts:46.
  - Order numbers are stored as `#1001`; `normalizeOrderNumber` (commands/catalog.ts:128) adds the `#`.
- **Order detail** — order-detail.tsx loader (:193), `orders.view`:
  - `loadOrderAggregate(db, id, {forUpdate?})` (repository:100) returns `{order, items: LineItemWithVariant[], openIssues, shipments}` (all shipments, newest first).
  - `loadOrderHistory` (:118) returns `order_changes`, `shipment_events` and resolved issues.
  - Address helpers: `shippingAddressOf` (:42), `SHIPPING_COLUMN` (:58).
  - Current waybill = `findActiveShipment` (shipments/waybill.server.ts:169), status in creating / created / unknown.
  - Flags the loader computes:
    - `editable` (= `VALIDATABLE_STATUSES` paid / awaiting_review / needs_correction, orders/workflow.server.ts:41)
    - `shopifyLinesPending`, `fulfilledInShopify`, `missingShipperFields`, `reissuable`
    - `documents` (`availableDocumentKinds`)
    - finance block, owner only.
- **Editing address / postal code / phone** — intent `updateOrder` (order-detail.tsx:633) calls `updateOrderData(ctx, orderId, patch)` (workflow.server.ts:322).
  - **Input** (`orderDataPatchSchema`, :281):
    - `expectedVersion` — required, equals `orders.version`
    - `reason?` — up to 300 characters
    - `email?`, `contactPhone?` (`orders.contact_phone`)
    - `shipping.{firstName, lastName, company, address1, address2, city, province, postalCode, countryCode, phone}` — `phone` is `orders.ship_phone`
    - A missing key means unchanged; `""` means set to null.
  - **Permission** `orders.edit`. Everything runs in one transaction with the order row locked FOR NO KEY UPDATE.
  - **Refusals:**
    - version mismatch → `error.conflict`
    - status not in `VALIDATABLE_STATUSES` → `order.notEditable {status}`
    - `assertNoPendingShipment` (:72): creating → `waybill.inProgress`; unknown → `waybill.resolveFirst`; created → `order.notEditable`
  - **What it writes:**
    - `order_changes` rows (source `manual`, old and new value, reason, actor)
    - order version bump
    - audit `order.data_corrected` (field names only)
  - **Validation** runs in the same transaction: `validateOrderInTx(…, "after_edit")` (:105). It applies auto-fixes with history, syncs issues, resolves `CARRIER_REJECTED`, and sets status to awaiting_review or needs_correction.
  - **After commit,** `syncOrderToShopify` (:374) runs:
    - skipped (`invalid_data`) if contact/shipping fields still have open errors
    - demo → `skipped demo_mode`
    - production → push job queued
    - Return value: `{changedFields, sync, validation}`.
  - **Order that already has a waybill:** cancel it first (`cancelWaybillDetailed`), which sets the order back to awaiting_review, then edit.
  - **Shopify conflicts:**
    - Incoming Shopify contact changes are applied only when the order is in a validatable status, has no active shipment, and has no queued or running `shopify.push_order` job (`hasPendingPush`, sync.server.ts:507). That pending job is what "unsynced confirmed changes" means.
    - Otherwise the sync opens `SHOPIFY_ORDER_CHANGED` (warning, `params.fields`; :733-779).
    - Line-item changes while a waybill exists set `shopify_lines_pending_at`, which blocks create, reissue and handover.
    - `updateOrderData` itself checks none of this.
    - Related functions: `loadShopifyPushState` (:1325), `resendOrderToShopify` (:1377, `orders.edit`).
  - **Other intents on the page:**
    - `validateOrderById(ctx, id, trigger)` (:235, `orders.edit`; refuses with `order.notValidatable`)
    - `acceptSuggestion` (:419)
    - `dismissIssue` (:471; errors can be dismissed only if listed in `MANUALLY_CLOSABLE_ISSUE_CODES`)
    - `setOrderAutomationPaused` (:498)
    - `cancelOrder` (waybill.server.ts:997, `orders.cancel`)
- **Re-sync one order from Shopify** — `requestShopifyResync(ctx, orderId)` (shopify-sync/pending-lines.server.ts:77), `orders.edit`.
  - Demo: returns `"demo"`, queues nothing, writes an audit row.
  - Production: queues `shopify.sync_order` (dedupe by order gid) and returns `"queued"`, `"not_shopify"` or `"no_shop"`. It only reads from Shopify.
- **Problems** — problems.tsx loader (:210), `problems.view`:
  - `queryProblems(db, {tab, category, severity, country, source, hasSuggestion, q (order number), page})` (problems/problems.server.ts:179) returns problems grouped by order.
  - Also `listIssues` (repository:320) and `dismissWarnings` (:301, `orders.edit`, up to 100 orders).
  - Categories (problems/categories.ts:10): address, phone, contact, customs, carrier, shopify, delivery, warehouse, other.
  - Sources (`problemSource` :52): validation, carrier, shopify, tracking, warehouse.
  - Codes: `ISSUE_CODES` (validation/types.ts:11-72), mapped to categories in validation/categories.ts.

### B. Waybills
- **Create one** — `createWaybill(ctx, orderId, {source?: "manual"|"bulk"|"automation"|"reissue"})` (waybill.server.ts:417), permission `waybills.create`.
  - Result type `CreateWaybillResult` (:86): created | already_exists | recovered | blocked{reason, params} | rejected{message} | not_created{message} | unknown.
  - **Checks, in order** (inside a transaction, order row locked):
    1. created → `already_exists`; unknown, or creating older than 2 min → reconcile; creating → blocked `in_progress`
    2. `no_carrier`
    3. adapter has no `createShipment` capability → `carrier_not_configured`
    4. status is not awaiting_review → `status` (paid orders must be validated first)
    5. `shopify_lines_pending`
    6. `fulfilled_in_shopify`
    7. `automation_paused` (automation source only)
    8. `shipper_incomplete` (`params.fields`; `REQUIRED_SHIPPER_FIELDS`, settings/schema.ts:427)
    9. fresh validation; if it is still blocking or applied auto-fixes → blocked `validation` (`params.revalidated=1` means callers retry once)
  - **Then:**
    - It inserts a `creating` shipment, or reuses the last `failed` row with the same reference and attempts+1.
    - Reference from `referenceFor` (:101) is `OT-<order>-<generation>-<8hex>`.
    - Audit `waybill.create_requested`.
    - The carrier call happens after commit with a 15 s timeout (`CARRIER_TIMEOUT_MS`).
  - **Duplicate guards:** partial unique index `shipments_one_active_per_order_uq` (db/schema.ts:650) and `shipments_carrier_reference_uq`.
  - **Success** — `markCreated` (:564): compare-and-set to created, order → waybill_created, CARRIER_* issues resolved.
  - **Failure** — `handleCreateFailure` (:639):
    - rejected / unavailable / not_configured / auth / not_supported mean definitely not created → `failed` plus `CARRIER_REJECTED` (order → needs_correction) or `CARRIER_UNAVAILABLE`.
    - Anything else → `unknown`, then `reconcileShipmentInternal` (:699) looks up by reference.
    - If that cannot settle it: manual review, `CARRIER_RESULT_UNKNOWN`, and the order's automation is paused.
  - **Manual resolution:**
    - `reconcileShipment` (:771, `waybills.create`)
    - `linkWaybillManually(ctx, orderId, number)` (:780, `waybills.manage`)
    - `confirmNotCreated` (:849, `waybills.manage`)
  - **Demo:**
    - Only `TestCarrierAdapter` is registered (mode "test", reference lookup authoritative, no tracking, label documents only).
    - Failures can be simulated through the `testCarrier.simulation` setting: reject, unavailable, timeout_before_create, fail_after_create.
  - **Production:**
    - The default carrier is the Nova Global stub (no capabilities) unless `NOVA_POSHTA_API_KEY` is set; then `NovaPostAdapter` is the default.
    - Its `createShipment` capability equals `NOVA_POST_SHIPMENTS_ENABLED`. When that is false, the result is blocked `carrier_not_configured` with no network call.
    - Nova Post lookup by reference is not authoritative, so an unknown outcome ends in manual review.
  - **Old synchronous bulk** on the orders page: `createWaybills` (:1027, `orders.bulk`, up to 100) and `validateOrders` (workflow:250).
- **Reissue** — `reissueWaybill(ctx, shipmentId, {trigger?})` (shipments/reissue.server.ts:103).
  - Needs both `waybills.manage` and `waybills.create`.
  - Throws `waybill.notCancellable`, `waybill.alreadyHandedOver`, or `waybill.reissueNotAllowed{status}` (order must be waybill_created or awaiting_picking, :51).
  - Returns `ReissueResult` (:61):
    - `not_started{reason}` — nothing changed. Reasons: no_carrier, carrier_not_configured, shipper_incomplete, validation (`params.issues`), shopify_lines_pending, fulfilled_in_shopify.
    - `concurrent`
    - `reissued{cancelled, created, recovered}`
    - `cancelled_only{next, orderStatus}` — the old waybill IS cancelled, the new one was not created.
  - `isReissuable` is at :87.
- **Cancel** — `cancelWaybillDetailed(ctx, shipmentId, {purpose?: correction|reissue|order_cancelled})` (waybill.server.ts:893), `waybills.manage`.
  - Errors:
    - `waybill.notCancellable`
    - `waybill.alreadyHandedOver`
    - `waybill.cancelNotSupported`
    - `waybill.cancelRefused` — the waybill stays active
    - `waybill.cancelFailed` — opens `CARRIER_CANCEL_UNKNOWN`
    - `waybill.cancelledButHandedOver` — opens `CARRIER_CANCEL_CONFLICT`
  - Returns `{transitioned, shipment, manual, shopifyResync?}`. The order returns to awaiting_review; a packed order stays packed.
  - A manually linked waybill is only unlinked locally. `cancelWaybill` (:992) is a thin wrapper.
- **Tracking:**
  - **Reading: there is no service function.** The order-detail loader queries `shipment_tracking_events` directly (order-detail.tsx:207-224, newest 50) and uses shipment columns `trackingStatus`, `carrierStatusCode/Text`, `carrierStatusAt`, `lastTrackedAt`, `handedOverAt`, `deliveredAt`.
  - Status mapping: `TrackingStatus` (carriers/types.ts:283) → `orderStatusForTracking` (tracking/tracking.server.ts:63).
  - **Manual refresh:** `refreshShipmentTracking(ctx, shipmentId)` (:479), permission `waybills.create`.
    - Errors: `waybill.notActive`; `tracking.notSupported` (always in demo); `tracking.carrierUnavailable` (503).
    - Returns `{checked, updated, handedOver, failedCarriers, failed}`.
    - It can change order status, open `DELIVERY_PROBLEM` / `CARRIER_SHIPMENT_DELETED`, write off reserved stock, and queue the Shopify fulfillment.
  - Manual handover: `markHandedOver(ctx, shipmentId, {acknowledgeShopifyLineChanges?, packingOverride?})` (:298, `waybills.manage`).
  - **Delay kinds:** `DELAY_KINDS` (commands/types.ts:194) with thresholds (`DELAY_THRESHOLD_HOURS`, commands/limits.ts:95):
    - `waiting_waybill`: 48 h
    - `waiting_handover`: 72 h
    - `tracking_stale`: 168 h
    - `delivery_problem`: order status only
    - SQL: `delayCondition` (bulk-operations/filter.server.ts:45), `delayKindSql` (commands/queries/order-sql.server.ts:60).
- **Stage 7 bulk operations:**
  - **Kinds and permissions** (`BULK_KINDS` commands/types.ts:96, `BULK_KIND_PERMISSIONS` :167):

    | Kind | Permissions |
    |---|---|
    | waybills.create | orders.bulk + waybills.create |
    | orders.revalidate | orders.bulk + orders.edit |
    | orders.resync | orders.bulk + orders.edit |
    | shipments.refresh_tracking | orders.bulk + waybills.create |
    | documents.print (synchronous, no DB row) | packing.perform + orders.view |

  - **Preview** — `previewBulkOperation(ctx, {kind, filter, excludeOrderNumbers?})` (bulk-operations/operations.server.ts:209):
    - Filter fields (`BulkFilter`, catalog.ts:208): status[], country, orderNumbers (up to 20), problemCategory, placedFrom, placedTo, priority, delay.
    - It inserts a `bulk_operations` row in state `previewed`, with `actorId = ctx.actor.id`, `actorRole`, the filter, `idsSha256` (sorted order ids), `expiresAt` = now + 15 min, `version` 1, and pending items.
    - Returns `{operationId | null (no ready orders → no row), idsSha256, version, expiresAt, readyOrders[{orderId, orderNumber, status}], blocked[up to 200], counts, …}`.
  - **Confirm** — `confirmBulkOperation(ctx, {operationId, idsSha256, version, expectedKind?})` (:344; row locked FOR UPDATE in `confirmInTx` :310):
    - Refusals (`BULK_CONFIRM_REFUSALS`, :290): not_found, other_actor, not_previewed, expired, stale, digest_mismatch, forbidden, carrier_not_configured, busy (only one queued/running operation per kind).
    - On success: compare-and-set to `queued`, `confirmed_at` set, audit `bulk.confirmed`.
    - Production queues job `bulk.operation` (dedupe `bulk:<id>`). **Demo queues nothing;** someone must call `pumpDemoOperation` (bulk-operations/demo-pump.server.ts:11, up to 5 items per call).
  - **Processing** — `runBulkOperationJob` (bulk-operations/jobs.server.ts:38) → `processBulkOperationChunk` (operations.server.ts:504; 20 items or 20 s per chunk). Before each chunk it re-resolves the stored actor (`resolveStoredActor`, bulk-operations/actor.server.ts:25), then runs `executeBulkItem` (bulk-operations/execute.server.ts:69), which calls the same services.
  - **Status** (all need `orders.view`; staff see only their own operations):
    - `getBulkOperationStatus` (status.server.ts:101)
    - `getBulkOperationDetail` (:132)
    - `activeOperationForKind` (:180)
    - `cancelBulkOperation` (operations.server.ts:369)
  - **Limits** (limits.ts:65-80): 500 items, 15-minute preview life, 20 items per chunk, 50 excluded order numbers.
  - **Can a Telegram confirmation use the same actor?** Yes, but only if the bot's `ctx.actor.id` is exactly the preview's `actorId`; it is a plain string comparison.
    - **The catch:** `resolveStoredActor` accepts only `shopify:<sub>` in production and `demo-owner` / `demo-staff` in demo.
    - Any other id, such as `telegram:<id>`, makes the background run fail: the operation becomes `failed` with `actor_forbidden` and items are skipped as `forbidden`.
    - So the bot must either act as the linked Shopify user's actor id or `resolveStoredActor` must be extended.
  - **Channel / origin field:** **none** on `bulk_operations` (db/schema.ts:2844-2889) or `audit_log`. Only `command_journal.channel` (sidekick | telegram | whatsapp) exists, with an optional `operation_id` (:2805).

### C. Documents (PDF)
- **Interface.** `CarrierAdapter.getDocument?(ShipmentRef, kind)` (carriers/types.ts:234) returns `CarrierDocument {kind, format: pdf|zpl|png, contentType, content: Uint8Array, fileName}` (:320).
  - Kinds (`CARRIER_DOCUMENT_KINDS`, :317): label, invoice, customs_declaration.
  - **"CN23" / "CN22" appear nowhere in the repo.**
- **Service:**
  - `availableDocumentKinds(ctx, shipment)` (shipments/documents.server.ts:22): only shipments that are `created`, have a waybill number, are not manually linked, and whose adapter supports documents.
  - `fetchCarrierDocument(ctx, orderId, shipmentId, kind, {signal?})` (:32): `orders.view`, refusal `document.notAvailable` (409), 15 s timeout.
  - Route: order-document.tsx:19.
- **Test carrier:**
  - Label only, via `sampleLabelPdf` (test-carrier.ts:336) using pdf-lib.
  - A6 page, `StandardFonts.Helvetica` / `HelveticaBold` — ASCII only, so no Cyrillic.
  - Marked "TEST – NOT VALID FOR SHIPPING", contains no personal data.
- **Nova Post** (nova-post/mapping.ts:742-761, adapter :289), via `GET /shipments/print`:
  - label → `marking`: exactly one waybill number per request, 100×100
  - invoice → `invoice`: A4
  - customs_declaration → `international`: A4
  - Never tested against the real API.
- **Merging labels** — `mergeCarrierLabels(ctx, orderIds, {deadlineMs?})` (packing/documents.server.ts:281):
  - Permissions `packing.perform` + `orders.view`.
  - Up to 25 orders (`MAX_LABEL_ORDERS`), only orders in waybill_created / awaiting_picking / packed, 3 fetched at a time.
  - Per label: up to 5 MB, 10 pages, 25 MP for PNG. Whole batch: 45 s.
  - Returns `{pdf | null, included[{orderId, orderNumber, pages}], skipped[{…, reason}], missing}`.
  - Skip reasons (`LABEL_SKIP_REASONS`, packing/constants.ts:104): not_in_queue, no_waybill, not_supported, carrier_error, encrypted, invalid_pdf, unsupported_format, too_large, timeout.
  - The route (labels-batch.tsx:35) sets `X-OT-Labels-Included` (count) and `X-OT-Labels-Skipped` (URL-encoded JSON `[{n, r}]`); it returns 409 JSON if no label was added.
- **Commercial invoice:**
  - Data model: `CommercialInvoice` (customs/invoice.ts:101), `InvoiceParty` (:70), `InvoiceLine`.
  - Built by `buildCommercialInvoice` (:212); loaded by `loadOrderInvoice(ctx, orderId)` (shipments/documents.server.ts:59, `orders.view`).
  - Shown only as HTML in order-invoice.tsx, printed with `window.print`.
  - Packing slips (`loadPrintBatch`, packing/documents.server.ts:81 → print-batch.tsx), the pick list and the handover list are HTML and browser print too.
- **There is NO server-side PDF generation for invoices, packing slips, pick lists or handover lists.**
  - pdf-lib is used only in test-carrier.ts and packing/documents.server.ts.
  - `@pdf-lib/fontkit` is not installed and the repo has no TTF/OTF font. pdf-lib's standard fonts cannot draw Cyrillic (Ukrainian customs descriptions, seller data, names).
  - Making invoice PDFs needs a new dependency plus a Unicode font.
- **Stage 7 bulk documents:**
  - `parseDocs(value)` (bulk-operations/documents.server.ts:46): packing / invoice / labels; empty means all three.
  - `planDocumentParts(ctx, filter, docs, {excludeOrderNumbers?})` (:60): `packing.perform` + `orders.view`, writes nothing.
    - `printParts`: up to 50 orders each, path `picking/print?ids=…&docs=slip,invoice` (HTML page).
    - `labelParts`: up to 25 orders each, path `picking/labels?ids=…` (PDF).
    - Part sizes: `DOCUMENT_PART_SIZE`, limits.ts:80.

### D. Personal data
- **Personal-data fields:**
  - **`orders`:** email, contact_phone, ship_first_name, ship_last_name, ship_company, ship_address1, ship_address2, ship_city, ship_province, ship_postal_code, ship_phone, note, shopify_contact_snapshot (db/schema.ts:403-415, 469). Order number, country code, status and totals are not treated as personal.
  - **`order_changes`:** old_value / new_value hold the raw edited values.
  - **`issues`:**
    - `suggestion.candidates` holds phone candidates, address line 2, postal codes and cities (validation/phone.ts:139, address.ts:63/132/148).
    - CARRIER_* `params.message` holds carrier text.
  - **`shipments`:**
    - waybill_number and tracking_number. The stage 7 data-class policy (commands/types.ts:33-50) treats these as personal. However, integrations/notifications/types.ts says notifications may include waybill numbers. **The two rules conflict; the owner needs to decide.**
    - last_error and `shipment_events.message` hold carrier text with only phones/emails masked.
    - request_snapshot deliberately contains no recipient data (waybill.server.ts:325).
  - **Tracking events:** `shipment_tracking_events` location and description are free carrier text.
  - **Documents:**
    - Nova Post label / invoice / customs PDFs and the app's commercial invoice contain the buyer's name, company, tax id, phone, email and address.
    - The packing slip contains the recipient's name, city and postal code, plus the order note.
    - Only the test-carrier label is free of personal data.
  - **CLAUDE.md forbids real personal data in Telegram.** Sending real carrier PDFs or invoices through the bot therefore needs an explicit owner decision.
- **Masking tools:**
  - `redact` (app/lib/logger.server.ts:39):
    - keys matching phone / email / name / address / city / postal / zip / street / company / token / … become `[redacted]`
    - inside strings, emails become `[email]` and digit runs become `[phone]`
    - error messages drop SQL text
    - Used by the logger, by `writeAudit` details (audit/audit.server.ts:23) and by `safeMessage` in the waybill service.
  - `redactPii(text, {kinds, numbered, preserve})` (privacy/redact.ts:173) and `redactText` (:217). Runs of 7–15 digits (waybill numbers included) are masked unless listed in `preserve`.
  - `redactKnownValues(text, known)` (:226) is the only way to hide names and addresses.
  - `maskFreeTextNote` (privacy/notes.ts).
  - Stage 7 guard: `piiKeyViolations` (commands/projections/budget.ts:87) with `PII_KEY_RE` (finance/core/details.ts:10).

### E. Things that do not exist yet
- Telegram identity link and a server-side confirmation-token store (stage7-design.md §12 requires the token: single use, tied to actor, command, SHA-256 of input and expiry).
- An exported lookup of an order by exact number.
- A service that reads tracking events.
- Server-side PDFs for the invoice or packing slip, and any CN23 document.
- A channel field on bulk operations.

**Existing preview-and-confirm layer to look at:** the stage 4 assistant tools in modules/assistant/tools.server.ts already wrap these same services with preview and confirmation: `propose_address_change`, `update_order_address`, `create_waybill`, `cancel_waybill`, `reissue_waybill`, run through `runAssistantTool` (:799). Two differences from the web pages:
- They refuse changes while automation is paused globally or for the order.
- They accept a raw `confirmed: true`, which stage 7 design says Telegram must not use.
