WP2 «Собівартість» — review round: REPORT

All 17 findings were real. All 17 are fixed, each with a regression test, and none were rejected. I reproduced every DB finding first with a failing test in the new file `tests/stage6/costing/review-db.test.ts` (15 tests failed before the fix). I mutation-checked the test-only findings and F2 (each new test fails without its fix).

Final state:
- `npx tsc --noEmit -p .` passes.
- WP2 package tests pass on PGlite and on PostgreSQL 16.
- `flock /tmp/stage6-build.lock npm run build` passes.
- Full Vitest has 7 failures, all in frozen `tests/stage6/core/*`: CORE REQUESTS 1–6 from round 1, plus the same `toEqual({demo:true})` / `{amounts:null}` stub expectation hitting WP6's and WP9's real pages. None come from WP2 changes.

Nothing has been verified against real Shopify, Nova Post or the main store. Only PGlite, PostgreSQL 16 and Admin API mocks were used. I ran no git commands that modify anything.

# Per-finding outcome

1. **(major) The receipt value went to a sale whose deficit unit had been returned — FIXED.**
   - Engine `customerReturn` (1б): a returned unit of the sale that has no value now first **cancels that sale's own open deficit**.
     - The deficit layer's `qty_open` goes down and `deficit_qty` goes down.
     - It is recorded as a `return_without_cost` layer with `qty_open = 0` and closed, so `returnedUnvaluedBySale` still counts it.
     - The valuation details get `deficitCancelledQty`.
     - Only the remainder becomes an open `return_without_cost` layer. So such a layer can never coexist with its own sale's open deficit, which covers the engine `inflowValued` path and the `applyCompletionPlan` deficit block.
   - Revalue `extraDeficits` path: `planLayerValueCompletion` now splits deficits that were closed by quantity using `splitSaleCompletion` with the sale's open return layers. The returned unit completes its layer into the pool.
   - Tests:
     - review-db F1 ×2: the reviewer's scenario now gives a sale completion of 1 × 100.00, order COGS −100.00, pool 9 / 900.00, unknown 0. The batch-without-cost path gives the same.
     - engine.test (pure).
2. **(major) `completeFxPendingLayers` deadlock — FIXED.**
   - All balance pairs are locked once, sorted, in a single `lockBalances` call before any cost state is touched. This covers both the pending layers' items and every `receipt_production` item of the batches to revalue.
   - The batches are then revalued, and flushing happens after that.
   - New PG test in `concurrency-pg.test.ts`, using the reviewer's two-line PLN batch with T2 holding the smaller item. It passes with the fix and fails with `40P01` without it (checked).
3. **(major) Recompute and «до вже проданих» ignored the governing row — FIXED.**
   - `nextEffectiveFrom(db, stockItemId, from)` gives the exclusive end of the new row's validity. It applies to both recompute and «до вже проданих» (`planOwnerCompletion` has a new `until`).
   - «до залишку» applies only if the new row still governs today.
   - review-db F3 ×2 (the reviewer's 90/100/95 case gives recomputed 0). The back-dated 90 now completes only the 10.09 sale.
4. **(major) Manual cost in a foreign currency was converted once, at `effective_from` — FIXED.**
   - The unit is converted at **each outflow's date**, the same as the engine's `standardUnitFor`, through a per-date cache. «до залишку» converts at the save date.
   - The recompute compares at the outflow date, so re-saving the same cost gives Δ = 0.
   - A missing rate for a needed date raises `finance.error.noRate` (409).
   - review-db F4: the completion of 480.00 equals the value after a rebuild from zero, and re-saving with recompute gives 0.
5. **(major) Model × colour (в) excluded completions — FIXED.** The `completion = false` filter is removed; completions carry their own quantity.
   - review-db F5: G18 plus 90 «до вже проданих» gives 7 units / 650.00 / 92.86.
6. **(major) JPY minor digits — FIXED.**
   - Engine quantum: `currencyQuantum(c)` is 1 or 100 hundredths.
   - New helpers: `mulDivQ`, `roundToQuantum`, `allocateQ`, plus `valueOfUnits(v,k,n,q=1n)` and `cumulativeShares(total,parts,n,q=1n)`.
   - They are used in the engine, completions (`splitSaleCompletion`, `planLayerValueCompletion`, `applyCompletionPlan`), `splitRevaluation` (`quantum`), the batch target allocation, same-currency `convertToValuation`, and `standardSourcesFor`.
   - Tests:
     - review-db F6 uses a JPY env and the reviewer's sequence: no error, loss −1000.00 JPY, all values whole yen, Σ = 4001.
     - Engine unit test.
     - JPY seeds in the invariants test.
7. **(minor) Batch «В обліку» was null after an fx completion — FIXED.** The fx `stock_completion` details now include `productionBatchId`.
   - review-db F7: booked "1940.00".
8. **(minor) Owner standard closed deficits — FIXED.**
   - `applyCompletionPlan` with basis `owner_standard` never closes deficit layers; the units go to known (D-20).
   - Together with fix 1, the same-sale state cannot arise.
   - review-db F8 ×2:
     - The reviewer's case gives `{completedStockUnits: 0}`.
     - Another sale's return layer goes to the pool at 90 while sale B's deficit waits. The next receipt then completes B at 100.
9. **(minor) The preview counted deficit units — FIXED.**
   - `ManualCostPreview` / `AttentionRow`: `soldWithoutCost` now counts only units `planOwnerCompletion` would complete. A new field `soldAwaitingReceipt` holds deficit or fx units.
   - New helpers `soldWithoutCostSplit` and `unvaluedSplitOf`.
   - Page: banner note plus an attention column, uk/en.
   - review-db F9: `{soldWithoutCost: 0, soldAwaitingReceipt: 2}`, and the save completes the same 0.
10. **(minor) Recompute ignored completions — FIXED.**
    - It now also iterates `owner_standard` completions of other operations for outflows in [from, until).
    - Δ = unit at the outflow date × (direct + completed qty) − old values − prior deltas.
    - review-db F10: −50.00 `cogs_adjustment` dated today, quantity 5. A repeat gives 0.
11. **(minor) fx_pending receipt with g = 0 — FIXED.**
    - The engine creates an `fx_pending` marker layer: `qty_in` = defects, `qty_open` = 0, outside C0.
    - The new `completeDefectOnlyReceipt` applies the g = 0 rule at completion:
      - `known_qty` > 0: V goes to the pool, plus the `fxmemo`;
      - otherwise: `inventory_loss production_defect`, key `val:<origin>:fxloss`, receipt date, `isLateCompletion`.
    - The completion records `effect`, and revalue treats it as a defect loss.
    - review-db F11 (both branches) and an engine test.
12. **(minor) Missing batch and defect figures — FIXED.**
    - `BatchCostRow.defectValue` = Σ line defects × `producedValue` / produced, in batch currency.
    - `BatchCostRow.producedInValuation`: per-receipt targets converted at the receipt dates, or null.
    - `DefectsSummary.units.production` (`receipt_production.defectiveQty`) and `units.returnsDamaged` (`customer_return.damagedQty`).
    - Page columns and i18n uk/en.
    - review-db F12.
13. **(minor) The I1/I2 test held by construction — FIXED.**
    - The old block is replaced by the new `engine-invariants.test.ts`, an independent I2 built from inputs the test controls:
      - receipt V;
      - std/catalogue × qty;
      - surplus at the average, recomputed from the previous state;
      - return value, recomputed from the sale sources the test passes;
      - repairs.
    - The I2 equation: Σ in = outflows + deficit completions + losses from all-defect receipts with an empty pool + pool.
    - Each pool outflow is checked against the previous state's MWA, plus C0 and the quantum.
    - The generator adds returns (paired and unpaired, linked to sales), writeoff, `shopify_external` ±, fx_pending (including g = 0), negative opening, materials and JPY.
    - It catches a 1-cent leak (mutation-checked).
14. **(major) No staff 403 test for every service — FIXED.**
    - New `tests/stage6/costing/access.test.ts`:
      - every exported read/manage service is called with STAFF and with a literal forged actor (permissions Set, role staff), expecting 403 and no writes;
      - a second pass uses a trap DB that throws on any access, so the check must come first;
      - a completeness check fails on any new export that is in neither the table nor the no-money list.
    - `page.test.ts` FORGED is now built the same way.
    - Mutation check: removing `requireFinance` from `costHistory`/`batchCosts`/`defectsSummary` fails the test.
15. **(minor) `poolStatesAt` / `loadPoolValues` were exported without a check from a page-imported module — FIXED.**
    - They moved to the new internal module `app/modules/costing/pool-read.server.ts`.
    - `queries.server`, warehouse-analytics queries/export and forecast now import from it.
    - `centsAverage` is now a pure helper in `engine.ts`, re-exported by `queries.server`.
    - access.test asserts `queries.server` no longer exports either function. CORE REQUEST 7 below adds the module.
16. **(minor) No test for the material catalogue history — FIXED.** New test in `tests/stage5/packaging-materials.test.ts`:
    - create/update with a price writes `material_catalogue` rows effective today and `material_cost` logs with before/after values;
    - the same price, or a staff update, writes nothing.
    - It fails when `recordCatalogueCost` is a no-op (checked).
17. **(minor) A future `effectiveFrom` was accepted — FIXED.**
    - `validateEffectiveFrom(raw, today)` is used in `saveManualCost`/`saveManualCostTx` and in `confirmCostSuggestions`, and rejects with `financeCosts.error.invalid` `{field: "effectiveFrom"}`.
    - The loader clamps `effectiveFrom` to today.
    - review-db F17.

# COMPLETE UPDATED HAND-OFF

## Files
- **New this round:**
  - `app/modules/costing/pool-read.server.ts` (INTERNAL)
  - `tests/stage6/costing/review-db.test.ts`
  - `tests/stage6/costing/engine-invariants.test.ts`
  - `tests/stage6/costing/access.test.ts`
- **app/modules/costing/** (all owned by WP2):
  - Pure: `engine.ts`, `postings.ts`, `revalue-calc.ts`.
  - INTERNAL, no actor check: `store.server`, `inputs.server`, `valuation.server`, `completion.server`, `order-facts.server`, `forecast.server`, `pool-read.server`, `hook.server`, `backfill.server`, `fx-pending.server`, `revalue.server`, `jobs.server`.
  - Services, `requireFinance` first: `manual-costs.server`, `shopify-costs.server`, `batch-writeoff.server`, `queries.server`.
- **Other owned files:**
  - `app/integrations/shopify/cost-graphql.ts`
  - `app/pages/finance-costs.tsx`
  - `app/i18n/messages/finance-costs.ts`
  - `app/modules/production/{calc,batches.server}.ts`
  - `app/modules/packaging/materials.server.ts`
  - `app/modules/warehouse-analytics/{queries,export}.server.ts` (now import from `pool-read.server`)
  - `app/pages/warehouse-analytics.tsx`
  - `app/i18n/messages/warehouse-analytics.ts`
  - `docs/telegram-warehouse-readiness.md` §1.2 (COGS text updated: governing row and per-date FX; deficit forecast-only; returned deficit units cancel the deficit)
- **Tests:**
  - `tests/stage6/costing/*`
  - stage-5 owned: `readiness-docs-scripts`, `analytics-db`, `analytics-calc`, `seed-production-history`, `packaging-materials`

## Public API
Unchanged from round 1 unless listed.

**Hook and job contracts (INTERNAL, no money returned):**
- `valueInsertedMovements`
- `ensureValuationBackfill`
- `rebuildValuationForDemo(tx, ctx)` — demo/Vitest only
- `revalueBatchLines`
- `revalueBatchLinesInternal(tx, actor, batchId, opts)`
- `completeFxPendingLayers(tx, actor, {currency?, date?})` → `{completed}`. It now takes all balance locks first, so it is safe inside WP1's manual-rate tx.
- jobs: `handlers`, `valuationPendingScope`, `hasPendingFxLayers`, `enqueueValuationPending(db, runAt?)`, `ensureSchedules`
- revalue.server (new): `batchReceiptTargets(tx: DbOrTx, batch): Promise<{currency: string|null; targets: ReceiptTarget[]}>`, where `ReceiptTarget = {movementId, warehouseId, stockItemId, batchLineId, occurredOn, target: bigint}` in batch currency.

**pool-read.server (new; INTERNAL — caller must already have checked view):**
- `poolStatesAt(db, date): Promise<PoolStateAt[]>`
- `loadPoolValues(db, stockItemIds?): Promise<Map<string, PoolValue>>`
- Types `PoolValue`, `PoolStateAt`
- These moved **out of** `queries.server` (WP8/WP10 must import from here).

**engine (pure, new exports):**
- `currencyQuantum(currency): bigint`
- `mulDivQ(a, num, den, q=1n)`
- `roundToQuantum(a, q=1n)`
- `allocateQ(total, weights, q=1n)`
- `valueOfUnits(v, k, n, q=1n)`
- `cumulativeShares(total, parts, n, q=1n)`
- `centsAverage(valueMinor, qty): string|null`

**completion.server (INTERNAL):**
- `planOwnerCompletion(tx, warehouseId, stockItemId, {effectiveFrom, until: string|null, toStock, toSold, stockUnit: (() => Promise<bigint>)|null, soldUnitAt: (date) => Promise<bigint>, currency?})`
- `planLayerValueCompletion(tx, layer, stockItemId, value, {extraDeficits?, totalUnits?, currency?})`
- `outflowsWithDrawsSince(db, warehouseId|null, stockItemIds[], from|null, until|null = null)`
- `drawnLayerReasons`, `ownerPendingDraws`, `unvaluedSplitOf`, `splitSaleCompletion(..., q=1n)`
- `applyCompletionPlan`: basis `owner_standard` never closes deficits.

**Order facts for WP4 (INTERNAL, unchanged):**
- `loadOrderCostingFacts(db, orderId)`
- `costingEntriesForOrder(orderId, facts, {recognizedOn, excludedTestOrder})`, with keys `cogs:<valuationId>`, `val:<valuationId>`, `valc:<completionId>`
- A return that only cancels a deficit has `value: null` and gives no entry; the sale's `unvaluedRemaining` already counts it.

**Forecast for WP4 (INTERNAL, unchanged):**
- `unitCostForecast(db, stockItemId, date)`
- `ownerStandardCost(db, stockItemId, date)`

**manual-costs.server:**
- `saveManualCost` (manage) / `saveManualCostTx` (manage): `effectiveFrom` must be ≤ today.
- `SaveManualCostInput` and `SaveManualCostResult` are unchanged.
- `manualCostPreview` (view) → `ManualCostPreview = {items, onHandWithoutCost, soldWithoutCost, orders, soldAwaitingReceipt}` — **soldAwaitingReceipt is NEW**.
- No-money helpers: `resolveCostTarget`, `unvaluedCounts(db, ids, from, items?, until?: Map)`, `soldWithoutCostSplit(db, outflows)`, `nextEffectiveFrom(db, stockItemId, from)`, `validateEffectiveFrom(raw, today)`.
- Constants: `MANUAL_COST_NOTE_MAX` (200), `MAX_MANUAL_COST_ITEMS` (500).

**shopify-costs.server (unchanged; `confirmCostSuggestions` validates the date):**
- `importShopifyCostSuggestions` (manage, production only)
- `listCostSuggestions` (view)
- `confirmCostSuggestions` (manage)
- `parseVariantCosts`, `suggestionOperationId`
- cost-graphql is unchanged (`VARIANT_COSTS_PAGE = 100`, `MAX_PAGES = 200`, `OtVariantCosts` 402).

**batch-writeoff.server (unchanged):**
- `writeOffBatchCosts` (manage)
- `batchWriteOffs` (view)
- `batchWriteOffEligible`, `writeOffEligibleBatchIds`

**queries.server (view):**
- `inventoryValueAt`, `modelColorCosts` (sold average now includes completions)
- `batchCosts` → `BatchCostRow` adds `defectValue: string|null` (batch currency) and `producedInValuation: string|null`
- `defectsSummary` → `units` adds `{production, returnsDamaged}`
- `costsAttention` → `AttentionRow` adds `soldAwaitingReceipt`
- `costHistory`
- `centsAverage` re-export

## Data written (additions to round 1)
- `inventory_cost_layers`:
  - closed `return_without_cost` rows with `qty_open = 0` (returned units that cancelled their sale's deficit);
  - `fx_pending` markers with `qty_open = 0` and `closed_at` null (defect-only receipts awaiting a rate).
- `inventory_valuations`:
  - `fx:<layerId>` `stock_completion` details carry `productionBatchId`, `effect`, and `defectOnly` where it applies;
  - recompute `adj:<movementId>:v<n>` details add `directQty` and `completedQty`.
- `finance_entries`: new `val:<originValuationId>:fxloss` (`inventory_loss production_defect`, receipt date, `isLateCompletion`).

## What downstream must call
- **WP1:**
  - After saving a manual rate, call `completeFxPendingLayers(tx, actor, {currency})` in the same tx. It is deadlock-safe.
  - After an NBU fetch, call `enqueueValuationPending(db)`.
- **WP4:**
  - Per order: `loadOrderCostingFacts` → `costingEntriesForOrder` → `repostEntries`.
  - Standard COGS: `financeKeys.standardCogs(lineId, v)`, with amount = −unit × qty from `ownerStandardCost`, and quantity, `stockItemId`, `variantId`.
  - Use `unitCostForecast` for forecasts.
  - The hook calls `syncOrderFinance` per affected order, sorted.
- **WP8 / WP10:**
  - `inventoryValueAt` / `modelColorCosts` (view).
  - INTERNAL `poolStatesAt` / `loadPoolValues` **from `~/modules/costing/pool-read.server`**.
  - CSV stock columns `cost_source` / `stock_value` / `units_without_cost` (unchanged).
- **WP11:**
  - Call `rebuildValuationForDemo(tx, ctx)` at the end of `seedDemoFinance`, after the demo rates.
  - `seed-production-history` still calls it itself and checks 107.63 / 266.09 (passing).

## i18n (finance-costs, uk + en)
- New keys:
  - `financeCosts.col.soldAwaiting`
  - `financeCosts.col.defectValue`
  - `financeCosts.col.producedInValuation`
  - `financeCosts.form.previewAwaiting`
- Text changed: `financeCosts.defects.unitsValue` now has `{production}` and `{returnsDamaged}`.
- No changes to warehouse-analytics i18n this round.

## Deviations from the design
Round-1 deviations 1–11 still apply, except 5, which is fixed by the fx marker. New:

12. **Unvalued returned units of a deficit sale cancel that sale's open deficit**, instead of becoming an open `return_without_cost` layer (design §6.3 (1б)). Final numbers are the §6.2 ones (net-sold units only get the receipt value), and the state is physically accurate. Only the remainder becomes a return layer. The lead may want to note this in §6.3.
13. **«до залишку»** converts at the save date and applies only if the new row governs today. Sold units convert at each outflow date.
14. **Recompute limitation:** units returned after a completion are adjusted together with the sold ones (documented in code).
15. **fx defect-only receipts** with an empty pool at completion time post `inventory_loss` without a memo, consistent with the engine.

## CORE REQUESTS (frozen files, not edited)
1. **tests/stage6/core/hooks-jobs.test.ts L119/122:** handlers must expect `["finance.valuation_pending"]`.
2. **hooks-jobs.test.ts L146–155:** use real DB tx (expect `{completed:0}` / undefined), not `{} as never`. The current failure is "tx.select is not a function".
3. **tests/stage6/core/demo-reset.test.ts** "empties the finance tables": the reseed fills the valuation tables and change log (currently "finance_change_log: expected 9 to be 0").
4. **demo-reset.test.ts** "unfiltered DELETE": delete the existing completion, layer and valuation rows before inserting `mv:<id>`.
5. **tests/stage6/core/services.test.ts L79:** the seeded demo has 9 open `cost_state_out_of_sync` until WP11's rebuild (currently `{total:10, critical:9}`). Filter by type.
6. **tests/stage6/core/settings-routes.test.ts:** "finance-costs" (and now also finance-expenses / WP6, and returns / WP9 `{amounts:null}`) return real data. Check status/keys instead of `toEqual({demo:true})`.
7. **app/modules/finance/core/contracts.ts `INTERNAL_ONLY_MODULES`:** add `~/modules/costing/valuation.server`, `completion.server`, `store.server`, `order-facts.server`, `inputs.server`, `forecast.server` and **`pool-read.server`** (new).
8. Optional: `mode: AppMode` on `InsertedMovement` / `ValueInsertedMovements`, to replace the fx-mode heuristic.
9. **docs/stage6-design.md:**
   - §14.5: n in `adj:<movementId>:v<n>` is the revaluation sequence number of that receipt.
   - §6.3 (1б): deviation 12.

# Exact check results (2026-11-28, final code)
- `npx tsc --noEmit -p .`: exit 0. A transient error in WP1's `tests/stage6/fx/concurrency-pg.test.ts` seen mid-session was gone by the final run.
- **WP2 package, PGlite** (`tests/stage6/costing`, the 7 owned stage-5 tests, `tests/i18n`): 21 passed | 1 skipped files (22); 229 passed | 4 skipped tests (233).
- **WP2 package, PostgreSQL 16** (`TEST_DATABASE_URL`, `tests/stage6/costing` + stage-5 DB tests): 15/15 files, 175/175 tests.
- **Full Vitest, PGlite:** files 4 failed | 218 passed | 6 skipped (228); tests 7 failed | 2820 passed | 34 skipped (2861).
- **Full Vitest, PostgreSQL 16:** files 4 failed | 224 passed (228); tests 7 failed | 2854 passed (2861).
- In both runs the 7 failures are exactly the frozen-core tests above: demo-reset ×2, hooks-jobs ×2, services ×1, settings-routes ×2 (finance-expenses / returns stub expectations). None are in WP2 files.
- `flock /tmp/stage6-build.lock npm run build`: exit 0, ending with "Demo DB template ready: build/demo-db-template".
- Mutation checks (all restored afterwards):
  - the F2 PG test fails with `40P01` without the lock fix;
  - the invariants test catches a 1-cent leak;
  - `access.test` catches removed `requireFinance`;
  - the materials test catches a no-op `recordCatalogueCost`.

Logs are in /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/:
- wp2r2-full-lite.log
- wp2r2-full-pg.log
- wp2r2-pkg-lite.log
- wp2r2-pkg-pg.log
- wp2r2-build.log