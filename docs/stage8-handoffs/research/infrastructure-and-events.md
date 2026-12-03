<!-- Етап 8, S8-0: звіт дослідження наявного коду (агент, лише читання), 2026-12-02. Мова — англійська (технічна). -->

# Stage 8 infrastructure map (read-only; branch `claude/stage-8-telegram-bot`)

I changed nothing. Paths are relative to `/home/user/onetunne-logistics`.

## 1. Users, actors, permissions
- **The only user table is `staffMembers` (`staff_members`), `app/db/schema.ts:736`.**
  - Columns: `id` uuid, `shopifyUserId` text unique and nullable, `displayName`, `role` (`roleEnum` "staff_role" with values owner/staff, :159, default staff), `permissionOverrides` jsonb `{grant?,revoke?}` default `{}`, `active` bool default true, `lastSeenAt`, `createdAt`, `updatedAt`.
  - There are no email, phone or locale columns.
- **`app/domain/permissions.ts`:**
  - `PERMISSIONS` (:5) has 19 entries: orders.view/edit/bulk/cancel, waybills.create/manage, problems.view, settings.view/manage, automation.manage, finance.view/manage, staff.manage, demo.reset, warehouse.view/receive/adjust, production.manage, packing.perform.
  - Owner gets all of them (`ROLE_PERMISSIONS` :97).
  - Staff defaults (:37): orders.view, orders.edit, orders.bulk, waybills.create, problems.view, warehouse.view, warehouse.receive, packing.perform.
  - `OWNER_ONLY_PERMISSIONS` (:53): finance.view, finance.manage, settings.manage, automation.manage, staff.manage. `DELEGABLE_PERMISSIONS` (:68) is everything else except demo.reset.
  - `Actor {kind:"user"|"system"; id; displayName; role; permissions:ReadonlySet}` (:102).
  - Functions: `resolvePermissions(role, overrides)` (:115), `makeActor({id,displayName,role,kind?,overrides?})` (:131), `SYSTEM_ACTOR` (:147, owner with all permissions), `can(actor,p)` (:155), `ForbiddenError` (:159, `.status=403`, `.permission`), `requirePermission(actor,p)` (:167), `staffOverridesFromSelection` (:82).
  - Finance access also needs the owner role: `requireFinance(ctx, level)` / `canFinance` / `requireFinanceOr403` in `app/modules/finance/core/access.server.ts:22-34`.
- **`app/server/context.server.ts`:**
  - `DEMO_ACTORS` (:16) creates `demo-owner` and `demo-staff`.
  - `getRequestContext(request)` (:39) handles `/demo` and `/app`.
  - `resolveShopifyActor(db, userId, ownerIds)` (:93):
    - An env owner is returned as `shopify:<id>` immediately (:99), **without** creating a staff_members row.
    - Any other user gets a row upserted (registered as staff, `lastSeenAt` updated).
    - An inactive member gets role staff with all permissions revoked.
    - An active member gets their role plus their overrides.
  - `resolveShopifyActorReadOnly(db: DbOrTx, userId, ownerIds)` (:129) applies the same rules with no insert or update.
  - `resolveStoredActor(db, actorId, {mode, ownerIds})` (`app/modules/bulk-operations/actor.server.ts:25`) re-resolves a stored actor id: `shopify:<sub>` in production, a `DEMO_ACTORS` id in demo. It imports `context.server` dynamically to avoid a module cycle.
- **`OWNER_SHOPIFY_USER_IDS`:** comma-separated, parsed into `env.ownerShopifyUserIds: ReadonlySet<string>` (`app/lib/env.server.ts:52`).
- **Demo role:** the `ot_demo_role` cookie (`demoRoleCookie`, `app/server/cookies.server.ts:12`) is set by POST `/preferences` with `intent=demoRole`, only when redirecting to `/demo` (`routes/preferences.tsx:19`). It is read at `context.server.ts:50` and defaults to owner.
- **ServiceContext:** `{mode:"demo"|"production"; db; actor; carriers; shopify; now}` (`app/server/types.ts:10`). `RequestContext` adds `basePath` and `locale` (:19).
- **Building a ServiceContext outside a request:**
  - Production: `productionServiceContext(runtime)` (`production-runtime.server.ts:84`, always `SYSTEM_ACTOR`).
  - Demo: `demoServiceContext(runtime, actor = SYSTEM_ACTOR)` (`demo-runtime.server.ts:40`).
  - Job handlers wrap the context with `SYSTEM_ACTOR` (`handlers.server.ts:73`).
  - A non-`/app` route builds it from `getProductionRuntime` + `resolveShopifyActor`; the pattern is `server/sidekick-context.server.ts:184`.

## 2. Job queue
- **`app/modules/jobs/queue.server.ts`:**
  - `enqueueJob(db: DbOrTx, type: string, payload: Record<string,unknown>, opts: {dedupeKey?, runAt?: Date, maxAttempts?} = {}): Promise<boolean>` (:25).
  - It inserts with `on conflict (dedupe_key) where status='queued' do nothing` and returns false if a duplicate is already queued.
  - Default `maxAttempts` is 6 (the column default is 5). It can run inside the caller's transaction.
  - Other exports: `claimJob` (:46, `FOR UPDATE SKIP LOCKED`, re-claims `running` jobs older than `STALE_LOCK_MS` = 10 min, attempts+1), `completeJob` (:66), `backoffMs` (:73), `failJob(db, job, error, retryable)` (:82) returning "retry" | "dead" | "superseded", `retryDeadJobs` (:126), `jobStats` (:140).
  - Retry backoff is 30 s × 2^(n−1), capped at 1 h.
  - "superseded": a newer queued job with the same dedupeKey exists, so this one is marked failed.
- **Table `jobs`** (`schema.ts:813`): indexes `jobs_pick_idx(status,run_at)` and partial unique `jobs_queued_dedupe_uq`.
- **`worker.server.ts`:**
  - `JobHandler {run(job); onDead?(job,error)}` and `JobHandlers` (:8-14).
  - `jobErrorMessage(e)` (:23) is the redact-based value stored in `last_error`.
  - `isRetryable` (:32): `ShopifyApiError.retryable`; `DomainError` means dead at once; anything else retries.
  - `runJobsOnce(db, handlers, {workerId?, limit=20})` (:39) runs **sequentially**, one job at a time. An unknown type raises `DomainError("job.unknownType")` and the job dies.
  - `startJobWorker(db, handlers, intervalMs=3000)` (:62): first tick after 1 s, next tick 3 s after the previous one finishes, so ticks never overlap. One loop per process; several instances are safe because of SKIP LOCKED. A long handler blocks every other job.
- **Job names:**
  - `JOB` (`app/modules/shopify-sync/jobs.ts:5`) covers sync jobs plus stage 7's `bulk.operation` and `commands.purge`.
  - `FINANCE_JOB` (`app/modules/finance/jobs.ts:8`, owner map :42, dedupe keys :57).
  - `INVENTORY_SYNC_JOB` (`app/modules/inventory-sync/jobs.ts:2`).
- **Handler registration:** `createSyncHandlers(deps)` (`handlers.server.ts:72`) spreads in `createInventorySyncHandlers` (:206), `createFinanceJobHandlers` (:209, static registry `app/modules/finance/jobs.server.ts:32`) and `createBulkJobHandlers` (:211, `app/modules/bulk-operations/jobs.server.ts:51`).
- **Scheduled chains:** the handler first schedules its next run with dedupe key = job name, then does the work. Examples: `scheduleCommandsPurge` (bulk-operations/jobs.server.ts:28), `runTrackingPollJob` (`tracking.server.ts:496`).
- **`ensureJobWorker()`** (`production-runtime.server.ts:105`):
  - Starts one loop per process, then the schedules (:128-143).
  - A start failure is retried with `runtimeRetryDelayMs`.
  - It is started from `entry.server.tsx:24` **only if** `NODE_ENV!=="test"` AND `shopifyConfigured` (key + secret + `SHOPIFY_APP_URL`) AND `DATABASE_URL`.
  - Any new scheduler must also be mocked in `tests/unit/production-job-worker-retry.test.ts`.
- **Demo has no worker.**
  - The only "pump" is `pumpDemoOperation` (`bulk-operations/demo-pump.server.ts:11`). It runs from the GET loader of `pages/operation-status.tsx:36` (same-origin only, `DEMO_PUMP_MAX_ITEMS=5`, `commands/limits.ts:73`).
  - Demo tracking advances only on a manual refresh (`order-detail.tsx:788`).
  - Finance sync and snapshots never run in demo (`queueFinanceSync` skips demo, `sync.server.ts:896`).

## 3. Settings
- **Tables:** `settings` (key PK, value jsonb, version, updatedBy; `schema.ts:715`) and `settings_history` (unique key+version, :723). Settings are **global**, not per user.
- **`app/modules/settings/settings.server.ts`:**
  - `loadSettings(db)` returns `{values, versions}` (:52); also `getSettings` (:70).
  - `getSetting(db,key)` (:74) falls back to defaults.
  - `updateSetting(db, actor, key, input, expectedVersion?)` (:97) returns `{ok:true,value,version}` or `{ok:false,fieldErrors}`. It throws `ForbiddenError` or `ConflictError`, writes history and audit `settings.update`.
  - `permissionForSettingsKey` (:43), `ensureDefaultSettings` (:168, called by `seedReferenceData`, seed.server.ts:135).
  - `PERMISSION_FOR_KEY` (:17): automation needs automation.manage; shipper, packaging, testCarrier, customs, novaPost, checkoutRates, tracking and warehouse need settings.manage; finance needs finance.manage.
  - `OWNER_ROLE_KEYS={finance}` (:33) and `DEDICATED_SAVE_KEYS={finance}` (:40, saved via `saveFinanceSettings`).
  - Because both manage permissions are owner-only, every writable key is effectively owner-only. `settings.view` can be delegated to staff.
- **Schemas** (`schema.ts`): `settingsSchemas` (:362), `SettingsKey`/`SettingsValue`/`AllSettings` (:375-377), `DEFAULT_SETTINGS: AllSettings` (:382). New fields use `.default()` (see `warehouseSchema` :200).
- **Page `app/pages/settings.tsx`:**
  - loader (:158) requires settings.view and returns `{mode, can, options, <key>:{value,version}, integrations}`. It must never return `finance` (`tests/stage6/core/settings-routes.test.ts:68`).
  - action (:321) reads `intent` from `INTENTS` (:91) and dispatches to the `runIntent` switch (:343), with `requirePermission`, `expectedVersion` (:551) and `withStored` merge (:561).
  - The UI renders one `<Card>` + `<Form>` per section (:792-817), each with `Hidden{intent,version}` (:871) and `SaveRow` (:849).
- **Adding a section:**
  1. Add the schema, the `settingsSchemas` entry and the `DEFAULT_SETTINGS` entry.
  2. Add a `PERMISSION_FOR_KEY` entry (the `Record` type enforces it at compile time).
  3. Add the intent, the `runIntent` case, the loader field and the Section component.
  4. Add `settings.<section>.*` keys for uk and en in `app/i18n/messages/settings.ts`.
  5. Update `tests/pages/settings.test.ts` ("renders every section").
- Finance settings are separate, on `/finance/settings`.

## 4. Audit, logger, redaction
- `writeAudit(db: DbOrTx, actor, action, {type, id?}, details={})` (`app/modules/audit/audit.server.ts:10`) passes `details` through `redact`.
- `audit_log` (`schema.ts:785`): bigserial id, actor_type, actor_id, action, entity_type, entity_id, details jsonb, created_at, with entity and created indexes.
- There is no read API and no retention for audit_log; readers query it directly (e.g. `inventory-sync/status.server.ts:64`).
- `logger.{debug,info,warn,error}(msg, data)` (`app/lib/logger.server.ts:72`) writes JSON lines; non-errors are muted in tests.
- `redact(value)` (:39):
  - Keys matching `SENSITIVE_KEY_RE` (:5: phone|email|name|address|city|postal|zip|street|company|token|secret|password|authorization|cookie|apikey|api_key|access|refresh) become `[redacted]`.
  - Emails become `[email]`; digit runs of 8 or more characters (`PHONE_RE` :8) become `[phone]`; UUIDs are kept.
  - An Error becomes `{name, code, message}`, and "Failed query…" becomes "Database query failed".
- **Gotchas for Telegram:**
  - Telegram ids stored as **strings** are masked as `[phone]`; numbers pass through.
  - Keys such as `username`, `chatName` or `botToken` are redacted.
- Free-text PII tools: `redactPii` / `redactText` / `redactKnownValues` (`app/modules/privacy/redact.ts:173/217/226`) and `maskFreeTextNote` (`privacy/notes.ts:25`).

## 5. i18n
- **Types** (`app/i18n/types.ts`): `LOCALES` uk/en, `DEFAULT_LOCALE` uk, `MessageModule {uk,en}`, `isLocale`.
- **Message modules:** each is `app/i18n/messages/<x>.ts` with `const messages: MessageModule = {…}; export default messages`. Register it in `MESSAGE_MODULES` (`index.ts:49`).
- **A server-side translator exists:** `translate(locale, key, params)` (`index.ts:179`; falls back to uk, then to the key) and `makeT(locale)` (:193).
  - Other exports: `hasKey` (:189), `applyPlurals` (:129).
  - Plurals use ICU-like syntax `{n, plural, one {…} few {…} many {…} other {…}}`, plus `=N` and `#`.
  - Already used server-side in `finance-reports/notifications.ts:8`, `warehouse/commands.server.ts:50` and `customer-requests/requests.ts:13`.
  - `useT`/`useLocale` (:198/:203) are the React hooks.
- **`localize.ts`:** `localizeCode` (:7), `localizeCountry` (:16), `localizeParams(params, t, locale)` (:40).
- **Formatting:** `app/lib/format.ts` (`formatDateTime`, `formatMoney`, …), time zone Europe/Kyiv.
- **Locale is per request only** (cookie `ot_locale` or `?locale`); nothing is stored per user in the database.
- **Tests:**
  - `tests/i18n/completeness.test.ts`: identical uk/en key sets and no empty values (:44), no key defined in two modules (:53), every literal `t("…")` key exists (:65), no unused keys in `STRICT_MODULES` (:77), dynamic key families complete (:94).
  - `tests/i18n/plural.test.ts:45`: uk plurals need one/few/many.

## 6. Routes
- **`app/routes.ts`:**
  - `pages(prefix)` (:8) is mounted twice, under `demo` (`demo-layout`) and `app` (`app-layout`) (:74-75). Ids are `${prefix}-…`, and the `:section` planned-page catch-all comes last (:68).
  - App-only: `sidekick/shipment/:shipmentId` (:67).
  - Top-level resource routes (:76-86): `webhooks/shopify`, `webhooks/app/uninstalled`, `webhooks/app/scopes_update`, `carrier-service/:token`, `api/sidekick/tools/:tool`, `preferences`, `healthz`.
  - The only demo-only route is `demo/login` (:73), which returns 404 without `DEMO_MODE`. Other demo-only behaviour is `ctx.mode==="demo"` branches inside pages (settings `saveTestCarrier`/`resetDemo`, dashboard `simulateOrder`).
- **`isSameOrigin(request)`** (`app/server/http.server.ts:42`): true when there is no Origin header, false for "null" or another host. React Router's CSRF check covers pages only, so resource routes must check themselves. A Telegram webhook carries no Origin, so it needs secret-based authentication.
- **Webhook pattern:**
  - `routes/webhooks.shopify.tsx:9`: 503 if not configured, then `authenticate.webhook` (HMAC; the library returns 401), then `getProductionRuntime`, then `handleShopifyWebhook` (`shopify-sync/webhooks.server.ts:46`).
  - That calls `claimWebhook` (`modules/webhooks/dedupe.server.ts:10`; `webhook_events.webhook_id` unique, `shop` NOT NULL; re-processes anything not "processed"), then `enqueueJob` with a dedupeKey, then `completeWebhook` (:28), and returns an empty 200.
  - On error it marks "processing_failed" and rethrows, so Shopify gets a 500 and retries.
- **Secret-in-path example:** `routes/carrier-service.tsx` (404 in demo, `readBodyLimited`, `timingSafeEqual` in `rates/carrier-service.server.ts:65`). `server.mjs:40` masks only `/carrier-service/<token>` in request logs.
- New routes are walked automatically by `tests/stage6/invariants/i11-staff-no-finance.test.ts`. `app/routes` and `app/pages` are guarded by `tests/stage6/core/access-scanner.test.ts:225` (no imports of `INTERNAL_*` modules, e.g. `finance-reports/jobs.server`).

## 7. Environment and runtimes
- **`EnvSchema`** (`app/lib/env.server.ts:12`) is zod; every field is `z.string().optional()` or `bool`.
  - To add the token: `TELEGRAM_BOT_TOKEN: z.string().optional()` there.
  - `.env.example:36` already has `# TELEGRAM_BOT_TOKEN= # етап 8`.
  - `AppEnv` adds `shopifyConfigured` and `ownerShopifyUserIds` (:37).
  - `assertSafeConfiguration` (:68): `DEMO_MODE` + production + Shopify keys throws; `DEMO_PASSWORD` needs `SESSION_SECRET` of at least 32 characters.
  - `getEnv` is cached (:87); `resetEnvCache` (:93) is for tests.
- **`SHOPIFY_APP_URL`** is used for the webhook config key, the Sidekick origin (`appOriginOf`, `sidekick-context.server.ts:87`) and the https-only `carrierServiceCallbackUrl` (`carrier-service.server.ts:73`).
- **Production runtime:**
  - `ProductionRuntime {handle, carriers, shopify}` (:41).
  - `init` (:49): requires `DATABASE_URL`, runs `openPostgres` (migrates unless `AUTO_MIGRATE=false`), `seedReferenceData`, registers carriers (Nova Global stub, plus Nova Post if a key is set) and a `QueueingShopifyGateway`.
  - `getProductionRuntime` (:156) wraps it in `initRuntimeWithBackoff`.
- **Demo runtime:**
  - `DemoRuntime {handle, carriers}` (:25), `createDemoCarriers` (:32, test carrier).
  - `init` copies `build/demo-db-template` (:52), opens PGlite and runs `seedDemoData`. Entry point: `getDemoRuntime` (:86).
- **`app/db/client.server.ts`:** `Db`/`Tx`/`DbOrTx` (:13-15), `openPostgres` (:39), `openPglite` (:70), `runtimeRetryDelayMs` (:91; 5 s doubling to 5 min), `initRuntimeWithBackoff(state, init, {event})` (:119).

## 8. DB conventions, migrations, demo reset, tests
- **Schema style:**
  - uuid primary keys with `defaultRandom`; `createdAt()`/`updatedAt()` timestamptz helpers (`schema.ts:112-113`); `money()` (:111).
  - Newer tables use `text("x",{enum: CONST})` plus a CHECK built with `inList` (:876). Enum constants live in module files and are imported into the schema (e.g. `modules/commands/types.ts`).
  - CHECK names follow `<table>_<col>_chk`; helpers `sha256Chk` (:2796) and `resultCodeChk` (:2798).
  - Partial unique indexes, e.g. `stock_alerts_open_uq`, `issues_open_fingerprint_uq`, `bulk_operations_one_active_per_kind_uq`.
  - `version` columns are used for compare-and-set updates; logs use bigserial ids.
- **Migrations:**
  - The latest is `drizzle/0014_stage7_sidekick.sql` (journal idx 14), so the next is 0015.
  - Workflow: edit `schema.ts`, run `npm run db:generate` (drizzle-kit). Migrations are applied at startup by `migrateDatabase` (`db/migrate.server.ts:9`) for both pg and PGlite.
  - `npm run build` rebuilds the demo template.
  - Migration test pattern: `tests/stage7/migration.test.ts` (applies migrations before the new one, then the new one; `describe.skipIf(!TEST_DATABASE_URL)` at :290).
- **Demo reset:**
  - `resetDemoData` (`app/db/seed/seed.server.ts:483`) runs one transaction: `FINANCE_DEMO_RESET_TABLES` (:391), `resetStoresForDemo`, then `DEMO_RESET_TABLES` (:433). Stage 7 put `bulkOperationItems`, `bulkOperations`, `commandJournal` at the top of that list; it also clears auditLog, webhookEvents, jobs and settings. It then reseeds and writes audit `demo.reset`.
  - `DEMO_RESET_KEPT_TABLES` (:480): countryRules, countryRulesHistory, **staffMembers**, shopifySessions, shopInstallations, stores, financeState.
  - `tests/stage6/core/demo-reset.test.ts:21` fails unless every table is in one of the three lists.
- **Test helpers (`tests/helpers.ts`):**
  - `OWNER` (`test-owner`) and `STAFF` (`test-staff`) at :10-11.
  - `TestEnv {handle, ctx(actor=OWNER), orderId(number), close}` (:13).
  - `openTestDatabase` (:26): PGlite in memory, or with `TEST_DATABASE_URL` a fresh `ot_test_*` database created and dropped per call.
  - `createTestEnv({seed?})` (:50): mode demo, demo carriers, seeded with `SYSTEM_ACTOR`.
  - PostgreSQL-only tests use `describe.skipIf(!process.env.TEST_DATABASE_URL)`. `tests/helpers/` contains only `shopify-query-cost.ts`.

## 9. Event points for notifications
- **New Shopify order:**
  - `syncOrder` (`shopify-sync/sync.server.ts:876`) calls `upsertOrder` (:611), which opens a transaction (:616).
  - Inside it, the insert (:652) and audit `shopify.order_received` / `shopify.order_imported` `{status,test}` (:677) happen **inside the transaction**, and the result is "created".
  - After commit, `finishUpsert` (:796) runs `processPaidOrder` (`shipments/waybill.server.ts:1046`, its own transactions).
  - Demo equivalent: `insertSimulatedOrder` (`seed.server.ts:500`, audit `demo.order_simulated` after commit at :515), called from dashboard `simulateOrder` (`pages/dashboard.tsx:248`).
- **Validation problems:**
  - `validateOrderInTx(tx, …)` (`orders/workflow.server.ts:105`) always runs **in the caller's transaction**. It inserts new `issues` rows (deduped by fingerprint) and writes audit `order.validated` `{trigger, autoFixes, issues:[all current codes], status}` (:218).
  - Which issues are new is not returned; `ValidationSummary` has counts only.
  - Codes: `ISSUE_CODES` (`validation/types.ts:11`); categories via `problemCategory` (`problems/categories.ts`): address, phone, contact, ….
- **Waybill failure:** `createWaybill` (`waybill.server.ts:417`) calls `handleCreateFailure` (:639).
  - Definitely not created: in a transaction, the shipment is set to failed, issue `CARRIER_REJECTED` or `CARRIER_UNAVAILABLE` is opened, and audit `waybill.rejected` / `waybill.not_created` `{orderId, kind}` is written (:683).
  - Unknown outcome: the shipment becomes `unknown` (event only, :657), then `reconcileShipmentInternal` (:699) runs. If it cannot verify, a transaction opens `CARRIER_RESULT_UNKNOWN`, sets `orders.automation_paused`, and writes audit `waybill.manual_review_required` (:763).
  - If the carrier confirms it is absent, the shipment becomes failed with `CARRIER_UNAVAILABLE` and **no audit** (:719-739).
  - A late result writes audit `waybill.late_result` (:583).
  - Result kinds are listed at :86.
- **Delays: no event and no stored state.**
  - They are computed at read time: `delayCondition` (`bulk-operations/filter.server.ts:45`), `delayKindSql` (`commands/queries/order-sql.server.ts:60`), `delayCutoffs` (:46).
  - Thresholds are **hard-coded** `DELAY_THRESHOLD_HOURS` (`commands/limits.ts:95`): waiting_waybill 48 h, waiting_handover 72 h, tracking_stale 168 h. There are no settings for them.
  - A notifier would need a periodic scan with its own deduplication.
  - The delivery-problem event does exist: `applyTrackingSnapshot` (`tracking.server.ts:162`, in a transaction) opens `DELIVERY_PROBLEM` (:236) and writes audit `order.status_changed` `{from,to,source:"tracking"}` (:147).
- **Returned parcel:**
  - Tracking status `returned` moves the order to `returned` and writes `order.status_changed` (same transaction).
  - **Nova Post never reports `returned`.** Its return codes 102/103/131/132 arrive as `exception`, which produces `DELIVERY_PROBLEM` (`returns/carrier-codes.ts:1-25`). Return signals are read-time hints only (`listCarrierReturnHints`, `returns/cases.server.ts:285`).
  - Return cases are created manually (`createManualReturnCase` :905, `openReturnFromCarrierHint` :995) or from refund/receipt facts by `syncReturnCasesForOrder` (`returns/sync.server.ts:30`, in the caller's transaction). That writes audit `returns.case_created` / `returns.status_changed` / `returns.source_linked` (:103/:127/:139).
- **Low stock:**
  - `stock_alerts` (`schema.ts:1226`, commented "джерело для сповіщень/Telegram") has kinds low_stock, out_of_stock, negative_on_hand, oversold (:859). At most one alert per item/warehouse/kind is open, so the alert id works as a deduplication key.
  - Alerts are opened by `evaluateStockAlerts` (`inventory/ledger.server.ts:521`), called from `applyMovements` (:282, in a savepoint of the caller's transaction). `applyMovements` returns `openedAlerts` (:125), but most callers ignore it.
  - Alerts are also opened by `reevaluateDefaultThresholdAlerts` (`warehouse/settings.server.ts:37`) and the packaging materials module.
  - **No audit event.**
  - Threshold: `stock_items.low_stock_threshold`, falling back to setting `warehouse.lowStockThreshold` (default 5).
- **Production:**
  - `receiveProduction` (`production/batches.server.ts:692`, transaction at :702) writes audit `production.received` `{receiptId, lines, good, defective, overReceived, status: partially_received|received}` (:806).
  - "Due" or "overdue" is computed at read time only (`production/queries.server.ts:138`).
- **Refunds:**
  - Webhook `REFUNDS_CREATE` (`shopify-sync/webhooks.server.ts:52`) enqueues `finance.sync_order`, which runs `runFinanceOrderSync` (`finance-sync/sync-order.server.ts:49`).
  - It loads the stored refund ids **before** the transaction (:94-101), then in a transaction (:111) calls `writeRefunds` (`facts.server.ts:484`), an upsert.
  - There is no "new refund" flag (`fetched_at` is overwritten on each sync) and **no audit event**.
  - Production only; amounts are owner-only.
- **Daily finance report:**
  - `finance.snapshot_scheduled` runs hourly (`finance-reports/jobs.server.ts:45`, first run after 15 min). For each `duePeriods` entry (`periods.ts:144`: last 3 days, last week, last month; ready after 06:00 Kyiv, `SCHEDULED_READY_HOUR` :36) it enqueues `finance.snapshot`.
  - `runScheduledSnapshot` (:105, in a transaction) writes audit `finance.snapshot_saved` `{kind, version, source:"scheduled"}` (:131). It is gated by the finance setting `reports.scheduledSnapshots`.
  - The text and notification are ready-made but nothing calls them yet:
    - text: `formatFinanceReportText` (`report-text.ts:58`)
    - notification: `financeReportNotification(input, locale, link)` (`notifications.ts:12`; audience owner + finance.view)
    - recipient rules: `canReceiveNotification` / `recipientsFor` (`integrations/notifications/types.ts:60/67`)
    - interface: `Notifier {channel:"telegram"; send()}` (:71)
    - categories: `NotificationCategory` (:17)
  - `finance-reports/jobs.server.ts` is in `INTERNAL_JOB_MODULES` and must not be imported from routes, pages or commands.

## Already prepared for stage 8
- **Commands:** channel `"telegram"` exists in `COMMAND_CHANNELS` (`commands/types.ts:18`), the catalog marks tools `SIDEKICK_AND_TELEGRAM` (`catalog.ts:530`), and `command_journal`'s CHECK already allows telegram. The runners are:
  - `executeCommand` (`dispatch.server.ts:250`)
  - `runWarehouseCommand(ctx, name, input, {confirmed, via:"telegram"})` (`warehouse/commands.server.ts:1428`)
  - `runFinanceCommand` (`finance-reports/commands.server.ts:570`)
- **Design draft:** `docs/telegram-warehouse-readiness.md` §3–4 drafts a link table (`telegram_links` → `staff_members.id`, one-time code) and the notification categories. It does not account for the fact that env-only owners have no staff_members row.
- `docs/stage8-owner-request.txt` exists; I did not read it.
