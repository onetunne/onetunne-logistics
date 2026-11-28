CORE INTEGRATION ROUND CI1, after the review. This is the complete updated hand-off for WP4 and later packages. Branch claude/stage-6-finance-analytics. Nothing is committed, and I ran only read-only git.

**Checks, all run after the final change:**
- PGlite: 0 failures (240 files, 2990 tests).
- PostgreSQL 16: 0 failures (240/240 files, 2990/2990 tests).
- tsc and the build pass. drizzle-kit reports "No schema changes".
- Exact results are at the end.

# Review findings: outcome per finding

**F1. Job modules outside the F8 guard (minor): FIXED.**
- New `INTERNAL_JOB_MODULES` in app/modules/finance/core/contracts.ts: `~/modules/{fx,costing,finance-sync,finance-reports,expenses}/jobs.server`. These are kept separate because their names `handlers` / `ensureSchedules` collide, so they cannot be keys of the name registry.
- The core aggregator `~/modules/finance/jobs.server` is now in `INTERNAL_ONLY_MODULES`, with `createFinanceJobHandlers` and `ensureFinanceSchedules` registered.
- Scanner (tests/stage6/core/access-scanner.test.ts):
  - treats `INTERNAL_ONLY_MODULES ∪ INTERNAL_JOB_MODULES` as internal-only, and all value exports of both as exposed;
  - new test: `INTERNAL_JOB_MODULES` must equal exactly the modules that finance/jobs.server.ts assembles, and each must export handlers and ensureSchedules;
  - `~/modules/finance/jobs` (names, dedupe, timing) stays public;
  - new self-checks: named, namespace, dynamic, `import type`, side-effect and re-export imports of expenses/jobs.server; namespace import of finance-sync/jobs; named import of costing/jobs (`enqueueValuationPending`); fx/jobs with `.ts`; createFinanceJobHandlers.
- Mutation checks:
  - removing expenses/jobs.server from the list fails 2 tests;
  - adding `import { handlers } from "~/modules/expenses/jobs.server"` to finance-expenses.tsx fails the "no page imports" test.
- No real violation exists today.

**F2. Unregistered internal helpers in mixed modules (minor): FIXED.**
- Newly registered in `INTERNAL_POSTING_FUNCTIONS`:
  - nbu-fetch.server (mixed): `runFxFetchScheduled`, `enqueueFxFetch`, `scheduleFxChain`
  - backfill-status.server (mixed): `restartFinanceBackfill`
  - fee-rules.server (mixed): `loadFeeRules`
  - partners/events.server: `loadOrderEvents`, `loadPartnerEvents`
  - finance-sync/schedule.server: `enqueueFinanceOrderSync`, `enqueueJourneyRecheck`, `scheduleReconcileChain`, `scheduleBackfill`
- I also found and registered more of the same class:
  - core change-log.server (mixed): `writeFinanceChange`
  - core store.server (mixed): `resetStoresForDemo`
  - reallocation.server (new functions): `enqueueOrHoldReallocation`, `scheduleNoRateRetry`
- Newly in `INTERNAL_ONLY_MODULES`: `~/modules/partners/events.server`, `~/modules/finance-sync/schedule.server`, `~/modules/finance/jobs.server`. Their importers are all unguarded modules (partners/*, finance-sync/*, shopify-sync/*, server/production-runtime).
- Self-checks cover each name. Owner services of the same mixed modules are asserted as still allowed: requestNbuFetch/Backfill/setNbuEnabled, listFeeRules/saveFeeRule/endFeeRule, countOrdersWithoutFacts, listFinanceChanges, getDefaultStore.
- Mutation: removing `loadFeeRules` fails the self-check.
- No real violation exists.

**F3. Lost reallocation under concurrency (major): CONFIRMED and FIXED.**
- Reproduced on PostgreSQL first: `T2 enqueue {"queued":0}` → order L2 stayed `awaiting_reallocation`.
- Fix: new `enqueueOrHoldReallocation(db, expenseId, {runAt, noRateRetry?}): Promise<boolean>` in reallocation.server.ts.
  - It first inserts with `enqueueJob` (on conflict do nothing).
  - If the insert is deduped, it runs `UPDATE jobs SET run_at = least(run_at, $runAt) WHERE dedupe_key = $k AND status = 'queued' RETURNING id`. That takes a row lock held until the caller commits, so `claimJob` (FOR UPDATE SKIP LOCKED) cannot run the queued job without the caller's facts.
  - If the queued row was claimed in the meantime (now running), READ COMMITTED rechecks the predicate, 0 rows match, and the insert is retried. A new job is queued and runs after the running one. This is bounded to 5 attempts, then it throws.
  - It returns true when a new job was inserted, false when an existing one is held.
  - `least()` means holding never postpones a job; a later run_at is pulled earlier.
- `enqueueExpenseReallocation` now uses it.
- Regression tests (tests/stage6/expenses/reallocation-job.test.ts):
  - PG: the reviewer's interleaving. While T2 is uncommitted `runJobsOnce` processes 0; after commit it processes 1 and L1 and L2 are allocated at v2.
  - PGlite+PG: a running job plus an enqueue gives a new queued job; a repeat is held, not duplicated; a far run_at is pulled to ≤ now+30 s.
- Mutation: a plain select without the lock fails the PG test and the hold test.
- **WP4 MUST call the enqueue as the LAST write of its transaction**, because the hold lasts until commit (documented in §10.3).

**F4. A pre-0013 MIXED case line was shown as exact after a re-read (minor): CONFIRMED and FIXED.** I chose the conservative variant and do not rewrite case lines.
- returns/attribution.ts: the refund variant of `LineOrigin` keeps the stored `restockType` (MIXED) and adds `exact?: ReadonlyArray<{quantity, restockType}>`. These are the quantities the split gives after and before shipment (`resolveMixedLine(l, true|false)`); all-CANCEL gives `[]`.
- New exports:
  - `refundLineRestockType(o, quantity): string|null|undefined` — the representative type if the case line quantity matches an exact quantity, otherwise MIXED;
  - `isUncertainCaseLine(o, quantity): boolean`.
- `caseInsight` and the case detail (cases.server.ts) use them.
- Effect:
  - an old upper-bound line (3 = CANCEL 1 + RETURN 2) stays «неточно» (units 0, uncertainUnits 3), and stats show uncertain 3;
  - an old line without CANCEL (upper bound = exact) becomes exact;
  - post-0013 lines are exact.
- Tests: tests/stage6/returns/restock-split.test.ts, one pure test and one DB test (pre-0013 line → WP3 split written → syncCases → still quantity 3 with uncertain:true; stats `{total:0, uncertain:3}`).
- Mutation: ignoring the quantity fails both tests.
- §22.2 updated. Stage 6 is unreleased, so production databases have no such lines.

**F5. A missing rate made the reallocation job dead (minor): CONFIRMED and FIXED.**
- `runExpenseReallocation` maps `finance.error.noRate` to status `no_rate`, with `missingRate: {currency, date}`.
- The handler (expenses/jobs.server.ts):
  - payload is zod `{expenseId: uuid, noRateRetry?: int 1..100000}`;
  - on `no_rate` it completes (not dead) and calls `scheduleNoRateRetry(db, expenseId, {retry: n+1, now})`;
  - it logs `expenses.reallocate_no_rate` with currency, date, retry and queued (no money).
- `scheduleNoRateRetry` re-enqueues or holds with run_at = now + `FINANCE_JOB_TIMING.expenseReallocateNoRateRetryMs` (1 h). It returns false when retry > `expenseReallocateNoRateMaxRetries` (168, about 7 days).
- A new WP4 sync of a waiting order restarts the chain (no counter) and pulls a scheduled retry earlier to 30 s. The owner's button keeps refusing with `noRate`, as before.
- Test: no rate → job succeeded plus a queued retry `{expenseId, noRateRetry:1}` at about +1 h (not dead) → an order sync pulls it earlier → NBU EUR/USD rates are inserted → the retry reallocates (v2, Σ −7.00) → the bound is checked.
- Mutation: unmapping noRate fails the test.

# Complete updated hand-off (WP4 and later)

## 1. F8 registry (app/modules/finance/core/contracts.ts)

**`INTERNAL_POSTING_FUNCTIONS` (name → exact module).** The scanner verifies each is `export (async) function|const` there.
- **Core:**
  - postEntries, repostEntries, reverseEntry, reverseEntries, activeEntryRefs → finance/core/entries.server
  - openDiscrepancy, autoResolveDiscrepancy → finance/core/discrepancies.server
  - recordExternalWaybills → finance/core/waybills.server
  - writeFinanceChange → finance/core/change-log.server
  - resetStoresForDemo → finance/core/store.server
  - createFinanceJobHandlers, ensureFinanceSchedules → finance/jobs.server
  - syncOrderFinance → order-finance/sync.server
- **WP2:**
  - valueInsertedMovements → costing/hook.server
  - completeFxPendingLayers → costing/fx-pending.server
  - ensureValuationBackfill, rebuildValuationForDemo → costing/backfill.server
  - revalueBatchLines → costing/revalue.server
  - valueItemMovements, flushValuationResults → costing/valuation.server
  - applyCompletionPlan, planOwnerCompletion, planLayerValueCompletion → costing/completion.server
  - saveCostState, insertValuation, persistLayers, insertCompletions → costing/store.server
  - loadOrderCostingFacts, costingEntriesForOrder → costing/order-facts.server
  - loadCostingContext, convertToValuation → costing/inputs.server
  - unitCostForecast, ownerStandardCost → costing/forecast.server
  - poolStatesAt, loadPoolValues → costing/pool-read.server
- **WP9:** syncReturnCasesForOrder → returns/sync.server
- **WP1:**
  - repriceConversions, conversionsNeedingRate → fx/conversions-internal.server
  - storeOfficialRates → fx/rates-store.server
  - rateChangeImpact → fx/impact.server
  - seedDemoRates → fx/demo-rates.server
  - runFxFetch, runFxBackfill, runFxFetchScheduled, enqueueFxFetch, scheduleFxChain → fx/nbu-fetch.server (mixed)
- **WP3:**
  - writeOrderFinanceFacts, markOrderUnreadable → finance-sync/facts.server
  - runFinanceOrderSync → finance-sync/sync-order.server
  - runFinanceBackfill, runFinanceReconcile → finance-sync/scheduled.server
  - enqueueFinanceOrderSync, enqueueJourneyRecheck, scheduleReconcileChain, scheduleBackfill → finance-sync/schedule.server
  - restartFinanceBackfill → finance-sync/backfill-status.server (mixed)
- **WP6:**
  - syncExpenseEntries, syncOrderExpenseEntries → expenses/posting.server
  - computeAllocation, coveringStatusForOrder → expenses/allocation.server
  - runExpenseReallocation, enqueueExpenseReallocation, enqueueOrHoldReallocation, scheduleNoRateRetry → expenses/reallocation.server
  - loadFeeRules → expenses/fee-rules.server (mixed)
- **WP7:**
  - syncPartnerCommission → partners/sync.server
  - loadOrderEvents, loadPartnerEvents → partners/events.server

**`INTERNAL_ONLY_MODULES`:**
- finance/core/entries, finance/core/waybills, order-finance/sync
- costing/hook, fx-pending, backfill, revalue
- returns/sync
- costing/valuation, completion, store, order-facts, inputs, forecast, pool-read
- fx/conversions-internal, rates-store, impact, demo-rates
- finance-sync/facts, sync-order, scheduled, schedule
- expenses/posting, allocation, reallocation
- partners/sync, events
- finance/jobs (all `.server`)

**`INTERNAL_JOB_MODULES`:** fx, costing, finance-sync, finance-reports, expenses `/jobs.server`. A new job module for the registry must be added here; the test enforces equality with the modules jobs.server.ts imports.

**Scanner:** an internal-only or job module exposes all of its value exports, so re-exporting any of them from a public module is a violation. Real F8 violations: none. WP4's order-finance/sync.server is not a guarded surface, so it may import everything above.

**Component contracts (app/components/finance/contracts.ts).** New optional fields:
- `KpiTileProps`: `explanation?: ReactNode`, `deltaPreference?: "higher"|"lower"`, `deltaLabel?: string`
- `PeriodBarProps`: `showGranularity?`, `showCompare?`, `granularities?: readonly Granularity[]`, `extra?: ReactNode`
- `CurrencySwitchProps`: `showLabel?`
- `ProfitChartProps`: `compareLabel?`
- `ChartBucket.axisLabel?: string`

The component `*ExtraProps` types are `Pick<>` of these. The chart uses `axisLabel ?? label` on the axis. Test: tests/stage6/core/ui-contracts.test.ts.

## 2. Core tests now test the real behaviour
- **settings-routes:**
  - staff and forged staff get 403 on every /finance/* loader and action;
  - stub pages are detected from the code and must be a subset of finance, finance-pnl, finance-orders, finance-shipping, finance-shipping-import, finance-shipping-invoice, finance-reports, finance-settings;
  - on implemented pages the owner loader gets 200 data, and a POST without an intent is not 403 and below 500;
  - the partner card uses a real `createPartner`; the returns block is WP9's.
- **hooks-jobs:**
  - exact handler sets per owner: fx {fx_backfill, fx_fetch, fx_fetch_scheduled}, costing {valuation_pending}, finance-sync {backfill_orders, reconcile, reconcile_scheduled, sync_order}, finance-reports {}, expenses {expense_reallocate};
  - foreign and unknown names are rejected;
  - stub checks cover only the still-stub modules;
  - implemented hooks run in a real transaction (completeFxPendingLayers → {completed:0}).
- **demo-reset:** reset → state equals a fresh seed (normalized snapshot), no sentinels survive, the default store and finance_state are restored; the unfiltered DELETE of inventory_movements works, and no stage-6 FK points to movements.
- **services:** `countOpenDiscrepancies(ctx, storeId = DEFAULT_STORE_ID, opts: {type?: DiscrepancyCode} = {})`.

## 3. i18n
- `app/i18n/messages/finance-ui.ts` (`MESSAGE_MODULES.financeUi`, STRICT) replaces `app/components/finance/i18n.ts`. Components use `useT` / `makeT` / `TFunction` from `~/i18n`.
- `finance.coverage.orders|waybills` are ICU plurals (uk one/few/many/other, en one/other).

## 4. MISSING_REASONS
- Added `awaiting_reallocation` and `dispute_amount_unknown`, with uk/en labels, plus `finance.job.expense_reallocate`.
- WP7: a lost dispute without an amount gives `{state:"missing", reason:"dispute_amount_unknown"}`, without review reason `dispute_open`.

## 5. Migration 0013: drizzle/0013_stage6_refund_restock_quantities.sql (journal idx 13)
- SQL: `ALTER TABLE "order_refund_lines" ADD COLUMN "restock_quantities" jsonb;` + `CHECK (restock_quantities is null or jsonb_typeof(restock_quantities) = 'object')`.
- Schema: `orderRefundLines.restockQuantities: jsonb.$type<Record<string, number>>()`. Constants `RESTOCK_TYPE_MIXED = "MIXED"`, `RESTOCK_TYPE_UNKNOWN = "UNKNOWN"`.
- WP3 `writeRefunds` stores the type → quantity map only when merging into MIXED (sorted keys, Σ = quantity, UNKNOWN for a null type); otherwise null.
- WP9:
  - `RefundLineSource.restockQuantities?`;
  - `exactRestockSplit(line): Array<[type, qty]> | null`;
  - `resolveMixedLine(line, after?): RefundLineSource | null` — RETURN always, CANCEL never, others after shipment; representative type RETURN > LEGACY_RESTOCK > NO_RESTOCK > other > null;
  - `classifyRefund` gives an exact quantity with no uncertain marker;
  - case lines use `refundLineRestockType` / `isUncertainCaseLine` (F4).
- The migration is tested on a stage-5 database with data (tests/stage6/core/migration-stage5-data.test.ts, PGlite and PG).

## 6. Reallocation job (app/modules/expenses/reallocation.server.ts, internal-only; jobs: expenses/jobs.server.ts)

**Registry and timing:**
- `FINANCE_JOB.expenseReallocate = "finance.expense_reallocate"`; owner `expenses`.
- Dedupe: `financeJobDedupe.expenseReallocate(id) = "finance-expense-reallocate:<lowercased id>"`.
- `FINANCE_JOB_TIMING.expenseReallocateDelayMs = 30000`, `expenseReallocateNoRateRetryMs = 3600000`, `expenseReallocateNoRateMaxRetries = 168`.
- Payload: `{expenseId: uuid, noRateRetry?: int}`. A bad payload is a dead job.

**API:**
- `lockExpenseRow(tx, id)`: FIOP `expense|<id>`, then the row FOR UPDATE.
- `reallocateExpenseInTx(tx, actor, expenseId, {mode, now, expectedVersion?}): Promise<ReallocationResult {changed, version, allocatedOrders, posted, reversed, awaiting}>`
  - The same recalculation as the button. The button is `requireFinance("manage")` plus this function in its own transaction.
- `runExpenseReallocation(db, actor, expenseId, {mode, now}): Promise<{status, allocatedOrders, posted, reversed, awaiting, missingRate?}>`
  - `status` ∈ `reallocated|unchanged|voided|not_covering|not_found|month_closed|no_rate`.
- `enqueueExpenseReallocation(db: DbOrTx, orderId, opts?: {mode?, statuses?, now?}): Promise<{queued, expenseIds}>`
  - Queue only (insert or hold), no finance locks, no postings. In demo it does nothing.
- `enqueueOrHoldReallocation(...)` and `scheduleNoRateRetry(...)`: see F3 and F5 above.

**Closed months** — the job behaves exactly like the button:
- If the expense's own month is closed → `month_closed`, nothing changes.
- A share of an order recognized in a closed month is a late entry (`is_late`, original date kept).

**Lock order §17.8:** FIOP(expense) → FINO of all the expense's orders as one ordered set. Enqueue never takes FINO.

**Tests (tests/stage6/expenses/reallocation-job.test.ts):** late order → job → allocated; duplicate enqueue → one job; closed months; skip statuses; no_rate retry; running/held; PG concurrency; PG lost-update interleaving.

## 7. Formatting
- `formatMoney` uses `currencyMinorDigits` (the same source as settings validation): JPY prints `1 250 JPY` / `JPY 1,250`. UAH/EUR/USD output is byte-identical.
- New `formatMonthYear(value, locale)`. `localizeParams` formats a `month` param (`YYYY-MM[-01]`), so `finance.error.monthClosed` now shows «жовтень 2026».
- Duplicate month formatting is removed from finance-expenses, finance-periods, finance-rates and finance-partner.

## 8. Rate mode
- I did not plumb the mode through. Instead I made the inference safe, in core `rate-mode.server.ts`:
  - `demoRatesAllowed()`: true under Vitest or with `getEnv().DEMO_MODE`.
  - `resolveRateMode(db, {demoAllowed?})`: a production server is always "production" and never reads table contents; demo and tests infer from demo rows.
- WP2 `costingRateMode` and WP6 use it. Documented in §5.3.

## 9. Docs (docs/stage6-design.md, §24 untouched)
- Earlier this round: §2.6, §5.3, §9.4, §10.3, the full §14.5 key table, the §17 row, §21.5 «Відхилення раунду 1», §22.2.
- After the review:
  - §10.3: hold semantics, "enqueue last", no_rate retry;
  - §14.1: F8 registry including `INTERNAL_JOB_MODULES` and the mixed-module helpers;
  - §14.5: the dedupe key note;
  - §21.5: the core entry;
  - §22.2: pre-0013 case lines stay «неточно» when their quantity does not match the split.

## 10. Not done, by instruction
- Reconciliation i18n keys: left for WP4.
- No `partner_codes.deactivated_at`; the edge case is noted in §22.2.

## For WP4
- Call `coveringStatusForOrder(tx, orderId)`. If any entry is `awaiting_reallocation`:
  - set the component to `missing` with reason `awaiting_reallocation`;
  - call `enqueueExpenseReallocation(tx, orderId, {statuses})` as the LAST write before commit.
- Use `resolveRateMode(tx)` for the automatic rate mode.
- `dispute_amount_unknown` arrives in WP7's `component.reason`.
- `countOpenDiscrepancies` accepts `{type}`.
- Do not import job modules or the helpers listed above from pages, routes, commands or AI tools.

# Exact check results (final code)
| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npx vitest run`, PGlite (start 13:52:06, 401 s) | Test Files 234 passed, 6 skipped (240); Tests 2950 passed, 40 skipped (2990); 0 failed |
| Full suite on PostgreSQL 16 (`TEST_DATABASE_URL=$TEST_DATABASE_URL`, start 13:59:00, 281 s) | Test Files 240 passed (240); Tests 2990 passed (2990) |
| `flock /tmp/stage6-build.lock npm run build` | exit 0, "Demo DB template ready: build/demo-db-template" |
| `npx drizzle-kit generate` | "No schema changes, nothing to migrate" (no migration this review round) |

- The review round added +7 tests: reallocation-job +3 (one PG-only), restock-split +2, access-scanner +2.
- The PG log has 9 `pg` "client.query() when the client is already executing" deprecation warnings, the same count as the pre-review run.
- No `tests/_verify_*` files remain; the empty `tests/_verify_r5` and `tests/_verify_r6` directories are not mine.

Logs are in /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/ci1/:
- full-lite-3.log
- full-pg-2.log
- build-3.log

# Files
**New (whole round):**
- /home/user/onetunne-logistics/app/modules/expenses/reallocation.server.ts
- /home/user/onetunne-logistics/app/modules/expenses/jobs.server.ts
- /home/user/onetunne-logistics/app/modules/finance/core/rate-mode.server.ts
- /home/user/onetunne-logistics/app/i18n/messages/finance-ui.ts
- /home/user/onetunne-logistics/drizzle/0013_stage6_refund_restock_quantities.sql and drizzle/meta/0013_snapshot.json
- tests/stage6/core/{ui-contracts, i18n-format, rate-mode}.test.ts, tests/stage6/expenses/reallocation-job.test.ts, tests/stage6/finance-sync/refund-restock-split.test.ts, tests/stage6/returns/restock-split.test.ts

**Changed in the review round:**
- /home/user/onetunne-logistics/app/modules/finance/core/contracts.ts
- /home/user/onetunne-logistics/app/modules/finance/jobs.ts
- /home/user/onetunne-logistics/app/modules/expenses/reallocation.server.ts
- /home/user/onetunne-logistics/app/modules/expenses/jobs.server.ts
- /home/user/onetunne-logistics/app/modules/returns/attribution.ts
- /home/user/onetunne-logistics/app/modules/returns/cases.server.ts
- /home/user/onetunne-logistics/docs/stage6-design.md
- /home/user/onetunne-logistics/tests/stage6/core/access-scanner.test.ts
- /home/user/onetunne-logistics/tests/stage6/expenses/reallocation-job.test.ts
- /home/user/onetunne-logistics/tests/stage6/returns/restock-split.test.ts

**Changed earlier in the round (unchanged since):**
- Core: domain/finance.ts, db/schema.ts, i18n/index.ts, localize.ts, messages/finance.ts, lib/format.ts, finance/jobs.server.ts, discrepancies.server.ts
- Packages: costing/inputs.server.ts, expenses/{allocation,expenses}.server.ts, finance-sync/facts.server.ts, partners/sync.server.ts, returns/{rules,facts.server}.ts
- Components: all finance components and chart-geometry; app/components/finance/i18n.ts deleted
- Pages: finance-{expenses,periods,rates,partner}.tsx
- Tests: tests/i18n/completeness, tests/stage6/core/*, stage6/{expenses,periods,fx}/page, partners/attribution-db, returns/helpers, ui/{i18n-css-safety, completeness-banner}