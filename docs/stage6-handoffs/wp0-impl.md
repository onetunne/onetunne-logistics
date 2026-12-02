WP0 REPORT — stage 6 core (branch claude/stage-6-finance-analytics, nothing committed; read-only git only)

## Results (all run after the final change)
- `npx tsc --noEmit -p .` and `npm run typecheck`: pass (0 errors).
- Full Vitest on PGlite: **162 files: 161 passed, 1 skipped. Tests: 2160 passed, 12 skipped (2172).** The skipped file is the PG-only `tests/stage6/core/concurrency-pg.test.ts`.
- Full Vitest on PostgreSQL 16 (`TEST_DATABASE_URL=$TEST_DATABASE_URL`; I started PG with `service postgresql start`): **162/162 files, 2172/2172 tests passed.**
- `npm run build`: pass (only the usual React Router future-flag and chunk-size warnings; demo DB template built).
- Before this work the baseline was 151 files, 1814 passed and 9 skipped. The new stage-6 core tests add 11 files and 349 tests.
- `drizzle-kit generate` after the hand edits: "No schema changes" (the snapshot matches the schema).

## Files
**New**
- `app/domain/finance.ts`, `app/lib/decimal.ts`, `app/lib/periods.ts`
- `app/modules/finance/jobs.ts`, `app/modules/finance/jobs.server.ts`
- `app/modules/finance/core/` (14 files): access.server, change-log.server, closed-month.server, contracts, details, discrepancies.server, entries.server, fakes, keys, labels, locks.server, profit-label(.ts / .server.ts), settings.server, snapshots.server, states, store.server, waybills(.ts / .server.ts)
- `app/modules/fx/convert.ts`, `app/modules/fx/sql.ts`, `app/modules/fx/rate-for.server.ts`
- `app/i18n/messages/finance.ts` (447 keys per language, generated from one table)
- 11 empty package i18n modules: finance-dashboard, finance-orders, finance-shipping, finance-costs, finance-fx, finance-expenses, partners, analytics, returns, finance-reports, finance-commands
- `drizzle/0012_stage6_finance.sql`, `drizzle/meta/0012_snapshot.json`
- `app/integrations/shopify/finance-graphql.ts`, `app/integrations/shopify/cost-graphql.ts` (constants only)
- Package stubs (see table below), 19 stub pages, `app/components/finance/*` (contracts.ts + 11 stub components)
- `tests/stage6/core/*.test.ts` (11 files)

**Changed**
- schema.ts, `drizzle/meta/_journal.json`, seed.server.ts, permissions.ts, navigation.ts, `app/i18n/index.ts`, `app/i18n/messages/staff.ts`
- settings schema.ts and settings.server.ts, `app/pages/settings.tsx` (comment only), routes.ts, format.ts, rates/pricing.ts
- directories/types.ts, inventory/ledger.server.ts, inventory/reservations.server.ts, shopify-sync/handlers.server.ts, production-runtime.server.ts
- `app/server/shell.server.ts`, `app/components/layout.tsx` (see deviations)
- package.json and package-lock.json, `scripts/e2e-stage5.mjs` (menu lines only)
- Tests: tests/i18n/completeness.test.ts, tests/pages/shell-nav-analytics.test.ts, tests/pages/shell-data-nav.test.ts, tests/pages/dashboard-stage5.test.ts, tests/stage5/shopify-query-cost.test.ts

## Schema (migration `0012_stage6_finance`; journal idx 12, tag consistent)
- **New tables (40), exactly §17.**
- **Tables without `store_id` (exactly §15):** stores, fx_rates, inventory_cost_state/layers/valuations/valuation_completions, stock_item_costs, order_finance_forecasts, carrier_invoice_lines, finance_expense_allocations, order_refund_lines, order_return_lines, partner_rates.
- Every other new table has `store_id text not null default 'default' → stores`; `finance_state` uses `store_id` as its PK.
- Key uniques:
  - finance_entries: `(store_id, idempotency_key)`; `reverses_entry_id`; `seq` (identity); CHECK `amount <> 0`; CHECK category and source_type in the enumerations; `fx_on` index.
  - fx_rates: `(source, currency, quote, date)` where nbu/demo; `(currency, quote, date, version)` where manual; plus an extra `(currency, quote, date)` where manual and is_current. CHECKs: units ∈ {1, 10, 100, 1000, 10000}, `rate_per_unit*units = rate`, `rate > 0`.
  - order_sales / order_transactions / order_transaction_fees / order_refunds / order_disputes: `(store_id, shopify id)`.
  - order_refund_lines: `(refund_id, shopify_line_item_id)`.
  - finance_discrepancies: `(store_id, dedupe_key)`.
  - finance_report_snapshots: `(store_id, kind, period_from, reporting_currency, version)`.
  - finance_periods: PK `(store_id, month)`, CHECK day = 1.
  - inventory_valuations: event_key and movement_id unique, seq identity.
  - inventory_valuation_completions: event_key unique.
  - stock_item_costs: `idempotency_key` unique (extra).
  - shipment_cost_estimates: `(shipment_id, kind)`. shipping_forecast_snapshots: `(order_id, waybill_key)`. order_external_waybills: `(order_id, number_norm)`.
  - carrier_invoices: the 3 partial uniques of §7.6 plus operation_id. carrier_invoice_lines: `(invoice_id, sheet, row_number)`.
  - partner_codes: `(store_id, source, code_norm)` where active. partner_rates: `(partner_id, code_id, effective_from)` NULLS NOT DISTINCT.
  - partner_commission_events: idempotency_key. finance_expenses / partner_payouts / fx_conversions: operation_id. order_returns: source_key.
  - finance_expenses CHECKs follow the §10.1 order rules; `inventory_loss ⇔ production_batch_id`; `partner_fixed_fee` needs `partner_id`.
- **Changes to existing tables:**
  - `orders.shopify_test` (bool, not null, default false)
  - `order_line_items.requires_shipping` (bool, null)
  - `shipments_waybill_norm_idx` expression index
  - `inventory_movements.seq`: hand-written §6.4 statements (add column; row_number by created_at, then on_hand_delta > 0 / = 0 / < 0, then key; SET NOT NULL; ADD GENERATED ALWAYS AS IDENTITY with sequence `inventory_movements_seq_seq`; setval to max + 1; unique `inventory_movements_seq_uq`)
  - The migration also inserts the `stores('default')` row and its `finance_state` row.

## Core public API (exact signatures)
**decimal.ts**
- `Rational{num,den}`, `RATE_SCALE=10`, `RATE_SCALE_FACTOR`
- `currencyMinorDigits`/`minorDigits(c): number`, `assertSupportedCurrency(c): 0|2`, `isSupportedCurrency`, `UnsupportedCurrencyError`
- `toMinorForCurrency(amount,currency): bigint`, `parseDecimalStrict(s,maxScale): Rational|null`, `decimalToScaled`, `scaledToDecimal`
- `ratePerUnitScaled(rate,units): bigint`, `scaledRateFromDb`, `scaledRateToDecimal`
- `mulDivHalfAwayFromZero(a,num,den)`, `convertMinor(a,PX,PY,dY)`, `percentOfMinor(a,bp)`, `allocateMinor(total,weights[])`
- `marginPercent(num,den): string|null`, `parseOwnerAmount(input)`
- Re-exports `divideMinorHalfUp`, `toMinor`, `fromMinor`. pricing.ts re-exports `currencyMinorDigits`.

**periods.ts**
- addDays, daysBetween, rangeLength, eachDay
- monthStart/End, addMonths, monthsInRange, isFullyPastMonth
- isoWeekOf, isoWeekStart
- bucketKey, `bucketsFor(range,g)` (≤ 400 buckets), autoGranularity, isAllowedCustomRange
- `resolvePreset(preset,today)`, `comparisonRange(range,"previous"|"lastYear")`, todayKyiv
- Constants: GRANULARITIES, PERIOD_PRESETS, COMPARE_MODES.

**format.ts:** `formatPercent(decimalString|null, locale)`, `formatCompactMoney(amount, currency, locale)`.

**fx**
- convert.ts:
  - `convertAmount(amount,from,to,PX,PY): string`
  - `sumConverted(entries,target,rateOf): {total,converted,unconverted[]}`
  - `impliedRatio(p,s)`, `UAH_SCALED_RATE`, `type ScaledRateLookup`
- sql.ts:
  - `sqlConvertMinor(a,PX,PY,dY): SQL`
  - `sqlRateScaled(currencyExpr,dateExpr,{mode,fallbackDays}): SQL`
  - `sqlConvertAmount(amount,currency,fxOn,target,opts): SQL` (NULL when there is no rate)
  - `automaticRateSources(mode)`
- rate-for.server.ts:
  - `rateFor(db,currency,date,{mode,fallbackDays?}): Promise<RateFound|RateMissing>`. RateFound = `{ok:true, currency, date, scaled, ratePerUnit, rateDate, source: base|nbu|manual|demo, fallback, rateId, version}`.
  - `createRateResolver(db,{currencies,from,to},opts): RateResolver{rateFor,scaled,used}`, `pickRate(...)`
  - Automatic source: production → nbu, demo → demo.

**core/entries.server.ts** (internal posting functions)
- `postEntries(tx, actor:{id}, entries: EntryInput[], {now?}): Promise<{inserted,skipped,late}>`
  - Validates key ≤ 196, category, currency (0/2 decimals), amount ≠ 0, and details without PII.
  - Closed month → `recognized_on` = posting date, `is_late` set, `original_on` and `fx_on` kept, all under a shared FIPE lock.
- `reverseEntry(tx, actor, entryId, {reasonCode?, now?}): Promise<{reversed:0|1}>`
  - Key `<key>:rev`, amount negated, `fx_on` and `original_on` copied.
  - Closed original month → posting date with `is_late`.
  - Reversing a reversal → `finance.error.reverseReversal`.
- `reverseEntries(tx, actor, ids[]): Promise<{reversed}>`
- `activeEntryRefs(db, {storeId?, orderId?, sourceType?, sourceId?, keyPrefix?, categories?}): Promise<{id,idempotencyKey,category}[]>`
- Types: `EntryInput`, `PostingActor`.

**Other core modules**
- **keys.ts:** `financeKeys` = sale, fee, fxAdjustment, chargeback, chargebackManual, valuation, cogs, valuationCompletion, standardCogs, batchAdjustment, invoiceLine, expense, allocation, partnerEvent, payout, fxConversion, ownerConfirmation, reversal, demo. Also `valuationEventKeys`, `assertFinanceKey`, `isReversalKey`.
- **access.server.ts:**
  - `canFinance(actor,level)` = permission AND `role === owner`
  - `requireFinance(ctx,"view"|"manage")` throws ForbiddenError
  - `requireFinanceOr403(ctx,level)` throws Response 403
  - `financeFieldOrNull(ctx, load)`
- **change-log.server.ts:**
  - `writeFinanceChange(db, actor:{id,role}, {entityType, entityId, action, before?, after?, reason?, storeId?})` (strict zod per entity, `CHANGE_LOG_FIELDS`, reason masked to ≤ 300)
  - `listFinanceChanges(ctx, filter)` (view), `assertChangeValues`
- **discrepancies.server.ts:**
  - `discrepancyKey(type, ...parts)`
  - `openDiscrepancy(db, actor, input): {id,created,reopened}` (internal, idempotent)
  - `autoResolveDiscrepancy(db, actor, dedupeKey): {resolved}`
  - `resolveDiscrepancy(ctx, {id,status,resolutionCode,note?,expectedVersion?})` (manage, compare-and-set, history)
  - `listDiscrepancies(ctx, filter)`, `countOpenDiscrepancies(ctx)` (view)
- **locks.server.ts:**
  - `FINANCE_LOCKS` {order FINO, operation FIOP, import FIMP, partner FIPA, period FIPE, valuation VALU}
  - lockFinanceOrder, lockFinanceOrders, lockFinanceOperation, `lockFinanceImport(tx,carrier,account,norm)`, lockFinancePartner, `lockFinancePeriodShared/Exclusive(tx,storeId,month)`, lockValuation
- **store.server.ts:** `DEFAULT_STORE_ID`, `getDefaultStore(db)`, `ensureFinanceState`, `updateFinanceState`, `resetStoresForDemo`.
- **closed-month.server.ts:** monthOf, closedMonthsAmong, closedMonthsBetween, isMonthClosed, `assertMonthOpen(tx,date)` / `assertMonthsOpen` (shared lock; `finance.error.monthClosed {month}`).
- **profit-label.ts:** `profitLabelFor(range, months[])`. profit-label.server.ts: `loadProfitLabel(db, range)`, `loadMonthStatuses`.
- **states.ts:**
  - `componentValueSchema` = `{state, reason, basis, hasForecast, actual[], required}`, `orderComponentsSchema`, `parseOrderComponents`
  - `profitStateOf`, `missingComponents`, `forecastComponents`, `completenessMarker`
  - `CompletenessSummary` (§2.6 shape), `emptyCompleteness`
- **waybills.ts:** `normalizeWaybillNumber(raw: string|number)` → `{ok,norm,numberClass}` or `{ok:false,error}`, `classifyWaybillNumber`, `normalizeInvoiceNumber`.
- **waybills.server.ts:** `recordExternalWaybills(tx, actor, {orderId, source, numbers:[{number,carrierCode?}]}): {inserted,skipped,invalid,ownShipment}`. Skips the order's own app waybill or tracking numbers; does not call syncOrderFinance (the caller does).
- **snapshots.server.ts:**
  - `saveReportSnapshot(tx, actor, SaveSnapshotInput): {id,version,dataSha256}` (requires manage + owner; version + 1 under a lock; change log written)
  - `canonicalJson`, `sha256Hex`, `ratesUsedFrom`, `RateUsed`
- **settings.server.ts:** `getFinanceSettings(ctx)` (view), `saveFinanceSettings(ctx, partial, {expectedVersion?, reason?})` (manage; valuation-currency lock; settings_history + change log), `loadFinanceSettings(db)`, `isValuationCurrencyLocked`.
- **labels.ts:** `financeLabelKeys.<family>(code)` for every family; `FINANCE_ERROR_CODES`.
- **contracts.ts:** PostingActor, InsertedMovement, SyncOrderFinance, ValueInsertedMovements, RevalueBatchLines, CompleteFxPendingLayers, EnsureValuationBackfill, RebuildValuationForDemo, SyncReturnCasesForOrder, `INTERNAL_POSTING_FUNCTIONS`, `INTERNAL_ONLY_MODULES`, FinanceJobDeps, FinanceJobModule, ReportData / ReportPnlRow / ReportTopRow / BuildReportInput / BuildReportData (`REPORT_DATA_SCHEMA_VERSION=1`), SeedDemoFinance.
- **fakes.ts:** fakeRateLookup, makeEntryInput, emptyReportData, fakeBuildReportData, recordingSyncOrderFinance, recordingValueInsertedMovements.

## Stubs (final signatures; owned by the listed package from now on)
| Stub | Owner | Behaviour now |
|---|---|---|
| `order-finance/sync.server.ts` `syncOrderFinance(tx,actor,orderId): Promise<void>` | WP4 | no-op |
| `costing/hook.server.ts` `valueInsertedMovements(tx,inserted)` | WP2 | no-op |
| `costing/backfill.server.ts` `ensureValuationBackfill(db)`, `rebuildValuationForDemo(tx,{mode})` | WP2 | `rebuildValuationForDemo` refuses outside demo/Vitest |
| `costing/fx-pending.server.ts` `completeFxPendingLayers(tx,actor,{currency?,date?})` | WP2 | returns `{completed:0}` |
| `fx/jobs.server.ts` | WP1 | `handlers(deps)` returns `{}`, `ensureSchedules(db)` no-op |
| `costing/jobs.server.ts` | WP2 | same |
| `finance-sync/jobs.server.ts` | WP3 | same |
| `finance-reports/jobs.server.ts` | WP10 | same |
| `finance-analytics/report-data.server.ts` `buildReportData(ctx,input)` | WP8 | requires view, then throws `finance.error.notImplemented` (501) |
| `db/seed/demo-finance.server.ts` `seedDemoFinance(ctx)` | WP11 | no-op |
| `components/finance/*.tsx` | WP0-UI | minimal SSR-safe versions |
| Stub pages | listed packages (below) | access checks are final |
| Package i18n modules | listed packages | empty |

## Hook points
- `applyMovements` → `valueInsertedMovements(sp, inserted)` after the balance updates. Movements are inserted in lock order, and each carries `seq`.
- `syncOrderReservations` → `syncOrderFinance(tx, actor, orderId)` on every return path (the old body became `syncOrderReservationsInner`).
- `createSyncHandlers` includes `...createFinanceJobHandlers({db, serviceContext, admin})`.
- `ensureJobWorker` calls `ensureFinanceSchedules(db)`.
- `seedReferenceData` calls `getDefaultStore` and `ensureValuationBackfill`.
- `seedDemoData` ends with `seedDemoFinance(ctx)`.
- `resetDemoData` deletes `FINANCE_DEMO_RESET_TABLES` (children → parents), then `resetStoresForDemo`, then `DEMO_RESET_TABLES`. `DEMO_RESET_KEPT_TABLES` is documented.

## Enumerations, i18n, settings, permissions
- All codes live in `app/domain/finance.ts`:
  - kinds, 44 categories (`FINANCE_CATEGORY_DEFS`: kind, P&L line, sign), P&L lines / totals / memo / sublines
  - source types, `SALE_CATEGORY_MAP` + `classifySale`, `RETURN_SALE_SIGN`, `RECONCILIATION_CHECKS/CANDIDATES/AFFECTS`
  - components, states, reasons, bases, order/profit states, review reasons
  - 26 discrepancy codes with default severity, statuses, resolutions
  - FX, period, checklist, snapshot, change-log, costing, shipping and import, expense-rule, partner and return enumerations
  - `FINANCE_TABS`, `FINANCE_EXPORT_DATASET_NAMES`, `FINANCE_TERMS`, `FINANCE_NOTICES`
- Job names are in `app/modules/finance/jobs.ts`:
  - `FINANCE_JOB` = fx_fetch_scheduled, fx_fetch, fx_backfill, sync_order, reconcile_scheduled, reconcile, backfill_orders, snapshot_scheduled, snapshot, valuation_pending
  - Each name has an owner module (`FINANCE_JOB_OWNER`).
  - Dedupe helpers: `fx:<date>:<slot>`, `finance-order:<gid>`, `finance-journey:<gid>`, and others; timings are there too.
- i18n modules: `finance` (shared, families via `financeLabelKeys`), financeDashboard, financeOrders, financeShipping, financeCosts, financeFx, financeExpenses, partners, analytics, returns, financeReports, financeCommands. All are registered and in the no-unused-keys list.
- Settings key `finance` is in `financeSchema`, with every field defaulted to the §5.2 values. `FINANCE_SETTINGS_FIELDS` lists the label/help paths. `PERMISSION_FOR_KEY.finance = "finance.manage"`, and `updateSetting` also refuses a non-owner role for `finance`.
- `finance.manage` is in PERMISSIONS and OWNER_ONLY, with uk/en labels.
- Navigation: finance, returns (`orders.view`) and analytics (`finance.view` + `fallbackToRelated` → warehouse/analytics) are now implemented sections. `sectionVisible()` was added.

## Routes (both /demo and /app, before `:section`)
| Route | Owner |
|---|---|
| finance, finance/pnl | WP8 |
| finance/orders | WP4 |
| finance/shipping, …/import, …/invoices/:invoiceId, …/sample (resource) | WP5 |
| finance/expenses, finance/periods | WP6 |
| finance/partners, …/:partnerId | WP7 |
| finance/costs | WP2 |
| finance/rates | WP1 |
| finance/reports, finance/settings, finance/export (resource) | WP10 |
| analytics | WP8 |
| returns, returns/:returnId | WP9 |

Access rules in the stubs:
- `/finance/*`: loader needs view and action needs manage (permission + owner); otherwise 403.
- export: 403 for staff, 501 for the owner.
- sample: 404 outside demo.
- analytics: staff with `warehouse.view` gets a 302 to `/warehouse/analytics`; others get 403.
- returns: needs `orders.view`; amounts are `null`.

## Other deliverables
- package.json: exact `read-excel-file@9.3.15`, `write-excel-file@4.1.1`, `csv-parse@7.0.3`, `fflate@0.8.3`, plus `overrides.fflate=0.8.3` and the `test:e2e:stage6` script.
- The 4 moderate `npm audit` findings are pre-existing (drizzle-kit/esbuild).
- `SIZES` rows added for OtOrderFinance `{id}`, OtOrderAgreements `{id,after}`, OtAgreementSales `{id,agreementQuery,after}`, OtOrderRefunds `{id}`, OtOrdersUpdatedSince `{query,after}`, OtVariantCosts `{after}`. Page sizes must be embedded in the documents from the constants.
- `OfficialFxRateSource` / `OfficialFxRate` added to `directories/types.ts`; `FxRateProvider` is marked `@deprecated`.

## Deviations and decisions
1. `app/server/shell.server.ts` (the menu filter now uses `sectionVisible`) and `app/components/layout.tsx` (it also recomputes `fallbackToRelated` entries) were each changed by one line. Without this, staff could not see «Аналітика» once the section has `permission: finance.view`. The design lists shell.server.ts as unchanged; I read that as "no money or problem-counter changes", which still holds.
2. `tests/pages/dashboard-stage5.test.ts` (listed as WP8's file) had its gap-16 analytics test rewritten. The old test expected the planned page for analytics; WP0's navigation change broke it, so it now checks the staff redirect, the 403, and that `/analytics`, `/returns` and `/finance` give 404 on the planned page.
3. The three nav tests and the stage-5 E2E menu lines now expect the owner's «Аналітика» → `/demo/analytics`, and staff → `/demo/warehouse/analytics`. «Повернення» is now in the main menu group.
4. `FINANCE_SOURCE_TYPES` has three additions to §17.1: shopify_transaction, partner_payout, owner_confirmation.
5. Batch-adjustment keys use the movement id, not the batch line id: `adj:<movementId>:v<n>`. This follows §6.7 over §14.5, because one batch line can have several receipts.
6. Extra columns:
   - finance_state: `fx_fetched_at`, `fx_fetch_status`
   - order_finance: `created_at`
   - finance_discrepancies: `version`
   - inventory_cost_layers: `origin_valuation_id`
   - inventory_valuations: `details`
   - stock_item_costs: `idempotency_key`
   - order_external_waybills: `number_class`
   - order_return_lines: `variant_id`, `restocked_qty` (instead of a boolean)
   - order_returns: `first_signal_at`, `received_at`, `closed_at`
   - order_transaction_fees: `rate_name`, `fetched_at`
   - partner_codes: `active`
   - partner_attributions: `details`
   - carrier_import_profiles: `created_at`
   - shipments `service_code` is unchanged.
7. `partner_commission_events.idempotency_key` is globally unique, as written in §17.6. Its key is built from uuids, so it is not scoped by `store_id`.
8. Stub page texts come from the shared notice `finance.notice.inDevelopment` (a dynamic family), so the package i18n modules stay empty.
9. `buildReportData` throws instead of returning an empty report, because a fake empty snapshot would be untruthful.
10. Unknown agreement kinds map like refund/return for their timing; the sign only affects `preRecognitionRefund`.
11. The `order_finance` CHECK only requires a recognized order to have a date. It does not force the date to be null in other states, so an excluded test order keeps its date (F6).

## Tests in tests/stage6/core/ (11 files)
- **enumerations:** every category has a kind, a P&L line and uk/en labels; `SALE_CATEGORY_MAP` is tested for all 5 × 2 × 9 × 3 combinations; every family has translations.
- **decimal-periods:** includes the G3/G7 numbers and the 0-decimal currency cases.
- **fx-conversion:** G3 and G4; I6 (SQL = TS on 10,000 seeded cases, including JPY/KRW); rateFor and `sqlRateScaled` follow the same rule.
- **entries:** idempotent posting, CHECK `amount <> 0`, late posting into a closed month, I14 (original + reversal = 0 in all 5 quick currencies).
- **access-scanner:** a forged staff actor gets 403; pages, routes, commands and AI tools never import internal posting functions; finance modules never use `normalizeAmount`.
- **store-scope-reset:** I17; demo reset covers every table.
- **migration-stage5-data:** runs on PGlite and on PG.
- **settings-routes:** the Settings loader never returns `finance`; every stub enforces its access rule.
- **services:** change log, discrepancies (including I19: no `issues` rows), waybills, snapshots, closed month, profit label, states.
- **hooks-jobs:** both hook points are called; the job registry rejects foreign names.
- **concurrency-pg:** PG-only.