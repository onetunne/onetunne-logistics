CORE INTEGRATION ROUND CI2 (stage 6, after WP4; branch claude/stage-6-finance-analytics). Nothing committed; I ran only read-only git. This is the complete hand-off for WP5 and later packages.

**Results:**
- All 17 PGlite failures and all 18 PostgreSQL failures (plus the intermittent one) are fixed. No assertion of a design rule was weakened, and no test mocks WP4.
- 2 real product defects were fixed in WP6.
- tsc 0; PGlite 0 failed; PostgreSQL 0 failed; the PG concurrency files pass 5/5; build 0; drizzle-kit reports no changes.

# 1. Root cause of every failing test

| Test | What it asserted / why it failed | Outcome | What changed |
|---|---|---|---|
| costing/hook-db:68 | "the hook posts no order entries". The consume_sale hook now runs the real WP4, which recognizes the order (consume) and posts `cogs:<valuationId>`. | a | Asserts the order entries equal WP2's `costingEntriesForOrder` at WP4's `recognized_on` (basis consume) and that there is no `val:` entry. The test-order part now uses the real flow: `shopifyTest = true` → real WP4 resync → cogs reversal + `inventory_loss test_order` with the same base key (new generation). |
| costing/review-db G18 | Moves were made "now" and then backdated. Real WP4 had already frozen recognition at today (F6), so the hand `postEntries` deduped and September had no cogs. | a | After `rebuildValuationForDemo` the test calls `rebuildOrderFinanceForDemo` (the real path for backdated data). Recognition is 10.09 by consume; WP4 posts the completion entries itself. Result: 7 units / 650.00 / 92.86, unchanged. |
| partners/attribution-db "disabling a code…" | The order was hand-set `open` while its status was `delivered`. `addPartnerCode`'s resync ran the real WP4, which recognized it (placed_fallback 05.10) and accrued early, so "recognition on 08.10 → events 1" failed. | a | The order is really open (`status paid`, synced by real WP4). Recognition is a real handover on 08.10 (shipment + `syncOrderFinance`), giving one accrual for partner A dated 08.10. New helpers `syncFinance` and `handOver`; `insertOrder`/`g1Order` take a status. |
| returns/sync-db:256 (createdBy) | It expected the later explicit sync's actor (`wh-staff`). The receipt flow by `wh-receiver` now creates the case itself (WP2 hook → WP4 → WP9). This is correct per §11 and F8: the creator is the actor of the first sync. | a (not a defect) | The receipt is done by the warehouse-only actor itself. `created_by` = `wh-staff`, audit actorId `wh-staff`; a later sync by another actor keeps both. |
| returns/stats-amounts-db "return rate" | `order_finance` was hand-inserted with `{}` components. Real WP4 (in the receipt flows) recomputed revenue to `missing awaiting_shopify`, so WP9 correctly treated those orders as unknown return data. | a | Recognition and revenue come from real flows: demo sales + `syncOrderFinance` (handover or placed date). Order C is unreadable through the real WP3 `markOrderUnreadable`. Expectation unchanged: 2 / 3 / 4, 66.7 %. |
| expenses/expenses-db R5 (an extra +3.10) | The helper hand-set `closed_unrecognized` but the order status was `paid`. Real WP4 → `open` → WP6 correctly reversed the R5 entry. | a | The fixture is really cancelled (`realOrder` state closed_unrecognized → status cancelled). An extra case with no `order_finance` row gets one R5 entry and no churn. |
| expenses/allocation-db ×3 (I16 recalc, second sum, void ConflictError) | The forecast weights (basis fee_rule) were hand-made without a rule. The X1 WP4 syncs rewrote them to nothing, so the weights vanished. The void ConflictError was a cascade: the earlier test never reached version 2. | a | G13 runs on real flows: owner fee rules (1 %), payments, evidence-based states, and a real TransactionFee for the "already actual" order. Shares stay 3.50 / 2.33 / 1.17 and v2 is 3 / 2 / 1 / 1. Recognition of c through a real handover posts its share. |
| expenses/coverage-db "I16 after the sum was saved" | Same hand-weight cause. | a | Real flows; the "no forecast" order is a free order (total 0, so the rule base is 0). |
| expenses/coverage-db "correction to a period sum" | With real WP4, the order-linked manual fee makes the order's fees «Факт», so it has no weight row. `replaceExpense` planned the new allocation BEFORE voiding the old expense and resyncing its order, so order x got weight 0 and no share. | c — defect in WP6 `replaceExpense` | Fixed (see the defects section). Original assertion kept: shares x 2.00 and y 2.00, reversed 1. |
| expenses/invariant-i16 ×3 seeds | Hand weights, plus hand-posted `shopify_fee` entries standing in for "actual". | a | Generator rewritten on real flows and extended with split payments and a Shopify Payments sum (item 4). New property "exactly once per (order, gateway, month)". +1 test per seed. |
| expenses/reallocation-job ×3 + intermittent PG test | Hand weights. Also, the late order's real WP4 sync now itself enqueues the job (production mode, last write), so explicit `queued: 1` became a dedupe/hold. The PG intermittency came from X1 WP4 syncs rewriting hand weights while the job ran. | a | `realOrder` and fee rules throughout. Assertions now say "the sync queued exactly one job; a repeat holds it". The PG tests run the real `syncOrderFinance` (from facts) in parallel. |
| periods/concurrency-pg "recalculating an allocation in parallel" | Hand weights wiped by createExpense's X1 WP4 sync, so v2 gave everything to one order (byOrder.size 1). | a | Real fee rule and payments. The parallel order syncs are the real `syncOrderFinance`. Still asserts 7 orders, one share each, Σ −21.00, all keys `:v2`. |

**No test uses option (b), the WP4 mock.** The pre-existing WP3/WP7 unit tests that mock sync.server (sync-order, resync-wp4-db) pass and are unchanged; the end-to-end equivalents are the real-flow tests above.

# 2. What I did, per item

**Item 2 — F8 registry** (app/modules/finance/core/contracts.ts)
- `INTERNAL_POSTING_FUNCTIONS` gains:
  - sync.server: `syncOrderFinanceAt`, `syncOrderFinanceMany`, `rebuildOrderFinanceForDemo`. `syncOrderFinance` was already there.
  - facts.server: `loadOrderFinanceFacts`, `loadManagedEntries`, `loadOrderEntryTotals`.
  - forecast.server: `countryAverageForecast`, `ownerTableForecast`, `shippingForecastChain`, `freezeShippingSnapshots`, `unitForecastOf`, `kitPackagingForecast`, `loadSnapshotKeys`.
- `INTERNAL_ONLY_MODULES` gains `~/modules/order-finance/facts.server` and `~/modules/order-finance/forecast.server` (sync.server was already there).
- The scanner verifies that each name is exported from exactly that module.
- Classification of every export of `order-finance/*.server.ts`:
  - actions/card/list/form-actions services all have `requireFinance` as their first statement;
  - `newOperationId` and `isOrderFinanceIntent` are pure;
  - constants are fine;
  - no page, route, command or AI tool imports an internal function.
- New scanner tests (tests/stage6/core/access-scanner.test.ts):
  - a self-check of every WP4 internal name (named, namespace, dynamic, re-export, relative import), with owner services and fee-coverage still allowed;
  - a TypeScript-AST check that each export of `order-finance/*.server.ts` is either registered internal or a service whose first statement is `requireFinance(ctx, "view"|"manage")`.
- Proof with scratch pages (deleted afterwards): named imports of facts.server, forecast.server and `syncOrderFinanceMany`, and a namespace import of forecast.server, were all reported.

**Item 3 — core tests**
- hooks-jobs: WP4 is moved to the implemented hooks. In a real DB transaction, a missing UUID, a foreign UUID, "x", "not-a-uuid", "" and a malformed UUID go through `syncOrderFinance` and `syncOrderFinanceAt` and return undefined. `syncOrderFinanceMany` returns 2 (valid ids only) and `rebuildOrderFinanceForDemo` returns 0. order_finance, forecasts, entries, snapshots, discrepancies and jobs stay empty.
- settings-routes: finance-orders is no longer in the allowed-stub list. The owner gets 200 with `{list.rows, filter}` and the action returns `error.generic`; staff and a forged staff actor get 403 on its loader and action.
- tests/pages/order-detail already asserts `finance === null` for staff with no finance keys in the JSON; unchanged and passing.
- Contract type widened: `SyncOrderFinance = (tx, actor, orderId, opts?: SyncOrderFinanceOptions) => Promise<void>`, with `SyncOrderFinanceOptions {now?: Date}` exported from contracts.ts. sync.server re-uses it as an alias. tsc is clean.

**Item 4 — WP6 split payment** (real defect, fixed)
- New pure module `app/modules/order-finance/fee-coverage.ts`, the one rule shared by WP4 and WP6:
  - `DISPUTE_FEE_TYPE_RE`, `isDisputeFeeType`, `nonZeroAmount`;
  - `paymentFeeCoverage<T>(transactions, fees): {paid, uncovered, feeTransactionIds, anyFee}`;
  - `uncoveredFeeGateways(transactions, fees, paymentGatewayNames): Set<string>`.
- WP4 sync.server now uses `paymentFeeCoverage`, with identical behaviour; plan.ts re-exports `DISPUTE_FEE_TYPE_RE` from it.
- WP6 `allocationCandidates`, for the fees component:
  - an order is a candidate of gateway G's sum only if `uncoveredFeeGateways(...)` contains G (new helper `feeGatewayUncovered`, chunks of 500, sequential queries);
  - the "any fee row" and "any shopify_fee entry" exclusions are gone, because fee rows decide per payment;
  - manual, allocation and other-sum exclusions are unchanged.
- Result: every (order, gateway, month) has exactly one source — Shopify fee rows, OR a covering share, OR a forecast (only while uncovered).
- Tests:
  - new tests/stage6/expenses/split-payment-db.test.ts: pure rule; a 400-case parity check against the reference model; recognized split order + PayPal sum (PayPal part allocated 1.50, no PayPal forecast counted, the Shopify Payments `fee:` entry is the same row, a Shopify Payments sum does not cover it); open split order (awaiting → allocated → recognition posts both entries);
  - the I16 generator is extended (above).
- Reference model (tests/stage6/reference/model/order-posting.ts): new `paymentCoverage(txs)` and `periodSumGateways(txs, names)`; the fees branch uses `paymentCoverage`. Parity tests stay green.

**Item 5 — WP3 ↔ WP4 parent link:** verified, no change needed. WP3 writes `shopify_transaction_id = t.gid` and `parent_transaction_id = parentTransaction.id` (both are `gid://shopify/OrderTransaction/N`). WP4 maps them to `shopifyId` / `parentShopifyId` and matches. New tests/stage6/finance-sync/parent-link-wp4.test.ts runs end to end from a parsed OtOrderFinance fixture through `finance.sync_order` (WP3 writeFacts) to the real WP4: AUTHORIZATION with a fee plus a linked CAPTURE gives fees basis shopify and known; without the link the fees are missing.

**Item 6 — hot paths**
- (i) New tests/stage6/core/hot-paths.test.ts, in production mode with no finance facts: Shopify live sync → validation → waybill → packing (scan, «Запаковано») → handover. No step throws. The order is open until handover, then recognized with basis handover at the handover time, profit incomplete, revenue and fees missing; no sale, fee or zero entries; a re-sync adds nothing. A cancellation from Shopify gives closed_unrecognized with no entries.
- (ii) Lock audit:
  - every stage 2–5 path calls `syncOrderReservations` for one order per transaction (Shopify upsert, waybill, tracking, handover, shipped-outside, seed);
  - bulk actions (`validateOrders`, `createWaybills`, `startPackingBulk`, `syncAllOpenOrderReservations`) use one transaction per order;
  - opening applies reserve movements for many orders in one transaction, but reserves create no valuations, so no finance sync runs;
  - multi-order finance callers (`flushValuationResults`, backfill, fee rules, periods, partners, `syncExpenseEntries`, `replaceExpense`) pre-lock with `lockFinanceOrders`;
  - no violation found.
- (iii) Durations: the committed CI1 logs have no per-file times, so I measured both sides myself. Same machine, the stage 2–5 + pages + integration + shipments files (130 files, 1518 tests): real WP4 vs WP4 stubbed out through a scratch vitest config (deleted).
  - Σ file time 192.4 s → 196.5 s (+2 %).
  - Slowest files, stub → real: pages/order-detail 9.7 → 9.6 s; stage5/seed-production-history 7.0 → 6.9; pages/order-shopify-stage5 5.0 → 6.5; stage5/reservations 2.8 → 6.2; stage5/opening-shopify-location 8.2 → 6.0. Mixed directions, so mostly scheduling noise.
  - The suite growth comes from the new stage-6 tests, not from overhead on stages 2–5.
  - Table: /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/ci2/timing-table.txt

**Item 7 — docs** (docs/stage6-design.md; §24 untouched)
- §7.1: country_average is a positive cost (sign "−" inside forecasts).
- §8.1: fee knowledge is per payment, including AUTHORIZATION → CAPTURE and the gid format; uncovered payments use their gateway's rule; one source per (order, gateway, month).
- §10.3: weights are |forecast|; open allocated/manual components are forecasts with weights kept; multi-order callers lock all FINO first; `replaceExpense` order of operations; the gateway rule; known limitation for open split orders (see below).
- §14.5: WP4 key families exactly as built — `sale:<order_sales.id>:net|tax|disc`, `fee:<order_transaction_fees.id>`, `fxadj:<order_transactions.id>` (the doc previously said adjustmentId), `cb:<order_disputes.id>:loss|tax|fee:v<n>` (identity incl. original_on/fx_on), `inv:<carrier_invoice_lines.id>:m<n>` (identity incl. is_late_completion), `confirm:<orderId>:v<n>:products|shipping` (new row), `stdcogs:<lineId>:v1` (was `v<n>`).
- §17.8: the multi-order rule and the audit of stage 2–5 paths.
- §20.2 and §20.3: test-file mapping.
- §21.5: «Відхилення раунду 2 (WP4)» with deviations 1–16, one line each, plus a "Ядро (раунд 2)" entry.

# 3. Real product defects fixed
1. **WP6 `allocationCandidates`:** any fee row or `shopify_fee` entry of the order excluded it for every gateway. A split payment's PayPal part was never covered by a PayPal sum while its rule forecast still counted. Fix: the per-payment rule above. Mutation checks M1a, M1b and M3 are killed.
2. **WP6 `replaceExpense`:** the new allocation was planned before the old expense was voided and its orders resynced, so the replaced order got weight 0 and no share. Fix: lock FINO of the old expense's orders + the new row's order + ALL candidates of the new row (via `allocationCandidates`) as one ordered set; then `syncExpenseEntries(old)`; then `planAllocation`; then a defensive re-lock of the planned orders (a no-op subset); then `allocateAndPost`. Mutation M2 is killed.

The returns `createdBy`, R5 extra entry, partner attribution difference and void ConflictError were not defects (table above).

**Mutation checks:** 12 mutations were applied one at a time, each restored and verified by sha256. All were killed except M7, which was placed at the wrong call site (the receipt path does not go through `syncOrderReservations`); M7b at the correct site (valuation flush actor) is killed. List and log: /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/ci2/mut/muts.json and run.log.

# 4. Where I decided differently
- I used no WP4 mocks (option b). Every fixture was made real instead.
- New shared test helpers in tests/stage6/expenses/helpers.ts:
  - `REAL_FEE_PERCENT`;
  - `ensureFeeRule(env, gateway, {percent?, appliesFrom?})` through the owner's `saveFeeRule`;
  - `realOrder(db, RealOrderSpec, {tx?, now?})` — facts only, then the real `syncOrderFinance`, with a guard that WP4 produced the requested forecast;
  - `recognizeReal(db, orderId, on, {tx?, now?, sync?})`;
  - `syncReal`;
  - types `RealOrderSpec`, `RealPayment`.
  The old `insertOrder` stays, documented as unit-only, for passing tests that read weights before any WP4 sync.
- Known limitation (documented in §10.3, not fixed): for an OPEN split-payment order the fees forecast is one row per currency (Shopify part + rule), so its weight before coverage includes the known Shopify part. After recognition the weight is the gateway part only, and the allocation may show as "stale" (warning + «Перерахувати розподіл»). Each source is still counted once.
- Minor edge, not fixed: with no paid transactions, a zero-amount fee row counts as a known fee in the shared rule, while WP4's recognized fees ignore zero fees.

# 5. For WP5 and later
- After writing or rematching `carrier_invoice_lines`, call `syncOrderFinance` per order, or `syncOrderFinanceMany` for several. Never take a new FINO after a sync; pre-lock all orders.
- WP4 posts `inv:<lineId>:m<n>`. A document replaced or voided while the order is still open is never the first document.
- Use the `realOrder`/`ensureFeeRule` pattern; never hand-insert order_finance or forecasts in tests that let WP4 run.
- Do not import order-finance sync/facts/forecast from pages, routes, commands or AI tools.
- `fee-coverage.ts` is public and pure.

# 6. Check results (final code)
| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0, no output |
| `npx vitest run` (PGlite) | Test Files 249 passed, 7 skipped (256); Tests 3099 passed, 44 skipped (3143); 0 failed; 435.7 s |
| Full suite on PostgreSQL (`TEST_DATABASE_URL=$TEST_DATABASE_URL`) | Test Files 256 passed (256); Tests 3143 passed (3143); 0 failed; 279.1 s |
| PG repeats: 10 PG-sensitive files, whole-file, 5 runs each | 50/50 passed, 0 failures |
| `flock /tmp/stage6-build.lock npm run build` | exit 0, "Demo DB template ready: build/demo-db-template" |
| `npx drizzle-kit generate` | "No schema changes, nothing to migrate"; no file created |

- PG repeat files: core, costing, finance-sync, fx, order-finance, partners and periods `concurrency-pg`; expenses/reallocation-job; returns/sync-db; core/migration-stage5-data.
- The suite has +13 tests overall: hot-paths 2, split-payment 4, parent-link 2, access-scanner 2, I16 3.
- No `tests/_verify_*` files remain. The empty `tests/_verify_r5` and `tests/_verify_r6` directories are not mine.
- Logs are in /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/ci2/: final-lite.log, final-pg.log, pg-repeat.log, final-build.log, final-tsc.log, timing-stub.json, timing-real.json.

# Files
**New:**
- /home/user/onetunne-logistics/app/modules/order-finance/fee-coverage.ts
- /home/user/onetunne-logistics/tests/stage6/expenses/split-payment-db.test.ts
- /home/user/onetunne-logistics/tests/stage6/finance-sync/parent-link-wp4.test.ts
- /home/user/onetunne-logistics/tests/stage6/core/hot-paths.test.ts

**Changed (app):**
- app/modules/expenses/allocation.server.ts
- app/modules/expenses/expenses.server.ts
- app/modules/finance/core/contracts.ts
- app/modules/order-finance/sync.server.ts
- app/modules/order-finance/plan.ts

**Changed (docs):** docs/stage6-design.md

**Changed (tests):**
- tests/stage6/core/{access-scanner, hooks-jobs, settings-routes}.test.ts
- tests/stage6/costing/{hook-db, review-db}.test.ts
- tests/stage6/expenses/{allocation-db, coverage-db, expenses-db, invariant-i16, reallocation-job}.test.ts and helpers.ts
- tests/stage6/partners/attribution-db.test.ts and helpers.ts
- tests/stage6/periods/concurrency-pg.test.ts
- tests/stage6/returns/{stats-amounts-db, sync-db}.test.ts
- tests/stage6/reference/model/order-posting.ts