# CI2 — виправлення після трьох оглядів (звіт виконавця, англ.)

Стан: усі знахідки виправлено (див. `CI2-findings.json`). Тимчасові файли виконавця (`<scratchpad>`) у репозиторій не входять.

CI2 REVIEW-FIX ROUND (stage 6, branch claude/stage-6-finance-analytics, on top of d44e76e + checkpoint docs 4f213ad). Nothing committed. I ran read-only git only and never touched Shopify, NBU, Nova Post, Render or a real database. No Shopify MCP tool was called.

**Results:**
- All 9 reviewer findings were real and are fixed (two pairs were duplicates).
- I also fixed one more defect, from the third reviewer's unfinished draft (void/replace on an open order).
- tsc 0; PGlite 0 failed; PostgreSQL 0 failed; the PG-sensitive files pass 3/3 each; build 0; drizzle-kit reports no changes.

# A. Per-finding outcome

| # | Finding | Outcome |
|---|---|---|
| 1 (major) components.ts:396 and 6 (minor) sync.server.ts:209 | Open split order: the PayPal-sum weight included the known Shopify Payments fee | **Fixed** (C1 below) |
| 4 (major) components.ts:377 | Fees decided for the whole order, not per (category, gateway) | **Fixed** (C2) |
| 5 (major) allocation.server.ts:377 | A share is kept after the fee becomes known from another source → double counting | **Fixed** (C3) |
| 2 and 7 (minor) invariant-i16.test.ts:239 | Vacuous `>= 0`; no case with two gateways or payment + platform | **Fixed** |
| 3 (minor) hooks-jobs.test.ts:204 | The "foreign UUID" case was just another missing UUID | **Fixed** |
| 8 (major) fx-pending.server.ts:108 | Two flushes → new FINO after a sync → 40P01 | **Fixed** (C4) |
| 9 (minor) docs §14.5 / §8.2 / §6.5 | Wrong manual chargeback key and stdcogs key | **Fixed** |
| Extra (third reviewer's draft) | void/replace/reallocation left an OPEN order "covered by a share" | **Fixed** (C5) |

How each was fixed:
- **1 + 6:** The weight of a fees sum (category C, gateway G) is now the rule forecast of kind(C) on G's uncovered payments. It is computed from the rules and no longer read from the merged `order_finance_forecasts` row.
  - Reviewer scenario reproduced: open split order (79 with fee 2.50 + PayPal 50) and open PayPal 100, PayPal sum 4.50 → shares 1.50 / 3.00.
  - No stale warning after saving or after recognition.
  - Posted entries: `fee:` −2.50, `alloc` −1.50, plus the PayPal platform part −1.00 as a counted forecast.
- **4:** Coverage is per part (gateway × kind) in WP4, WP6 and the reference model. Each of the reviewer's 3 scenarios is a regression test.
- **5:** New covering state `stale_share`. WP4 shows the component as `missing awaiting_reallocation`, the order is not final (the month checklist blocks closing) and a reallocation job is queued.
  - Covered cases: late Shopify fee rows, an order-linked manual fee, and an order cancelled after allocation.
  - In demo mode: a warning plus the «Перерахувати розподіл» button.
- **2 + 7:**
  - Order 0 of every seed is a recognized split order; the test now asserts `checkedSplit > 0`.
  - The generator adds a second uncovered gateway payment, a PayPal platform rule (2 %) and platform_fees sums.
  - The checks are now per part:
    - the counted forecast equals Σ of the parts without a share;
    - each sum's shares ∝ its part's forecast, checked against the independent model `allocatePeriodSum` (largest remainder);
    - the data set really contains platform parts and second payments.
- **3:** A real `warehouses` row is inserted in the empty DB and its id is used. The test asserts the row exists before the calls, stays unchanged afterwards, and that every finance table stays empty.
- **8:** One flush per transaction. Verified on PGlite (FINO order B before A) and on PostgreSQL (the reviewer's interleaving now commits both, no 40P01).
- **9:**
  - §14.5 and §8.2: a manual dispute is an `order_disputes` row with `dispute_gid = manual:<operationId>` and uses the same `cb:<order_disputes.id>:loss|tax|fee:v<n>` keys. The unused `financeKeys.chargebackManual` is deleted.
  - §6.5: the key is `stdcogs:<order_line_items.id>:v1` (frozen at recognition).
- **Extra:** after a void, a replace or a reallocation, the orders of earlier allocation versions are also resynced, so the open order's fees go back to the counted rule forecast at once.

# B. Code changes (exact signatures)

**C1/C2 — shared pure rule** (`app/modules/order-finance/fee-coverage.ts`):
- `uncoveredFeeGroups(transactions, fees, fallback: {paymentGatewayNames, orderTotal: FeeMoney|null}) → {shopifyKnown, groups: Array<{gateway: string|null, base: FeeMoney|null}>}`
  - Groups the uncovered payments by gateway.
  - With no payment and no fee rows: one group per gateway name (base = order total only when there is one name); with no names, one `null` group (unknown).
- `feeKindOfCategory(category)`, `FEE_KIND_CATEGORY`, `FEE_KINDS`.
- `feeKindRule(rules, group, kind, date) → absent | zero | unknown | forecast{lines}`.
- `resolveFeeKind({covering, manual, ownerZero, rule}) → FeeKindSource`. Order of sources: allocated → manual (same category) → owner «Шлюз без комісії» → awaiting → rule.
- `type FeeGroupParts {gateway, kinds: Record<kind, FeeKindSource>, coveredRuleLines}`.
- `feeAllocationWeightLines(groups, rules, gateway, kind, date): FeeMoney[]`.
- `uncoveredFeeGateways` keeps its signature (now built on the groups).

**C2 — WP4 components** (`app/modules/order-finance/components.ts`):
- `FeesInput` is now `{state, shopifyFees, feesComplete, shopifyFacts, shopifyKnown, groups: FeeGroupParts[], staleShare?, manual, ownerZero, reconciliationPartial?, pendingManual?}`.
- Removed: `FeeRuleOutcome`, `covering`, `rule`, `knownFees`, `uncoveredPayments`.
- A gateway where no kind has a source → no data (partial or missing without forecast). Never 0.
- Recognized order:
  - any awaiting or stale part → `missing awaiting_reallocation`;
  - otherwise a known part plus a forecast → `partial` with a counted forecast;
  - only a forecast → `forecast`;
  - every part has a source and no forecast → `actual`, with basis allocated, then manual, then shopify;
  - all parts zero → `zero_confirmed`.
- Open order: a part covered by a share is not counted (the share is not posted yet). Other parts (known Shopify fees, manual, rule) are counted. If shares are the only parts → `forecast/allocated` without a counted forecast.
- The fees row holds only the counted forecast; covered rule lines are kept for information only.

**C2 — WP4 sync** (`app/modules/order-finance/sync.server.ts`):
- The private `feeRuleOutcome` is removed. Fee rules are loaded once per sync, and the parts are built from the covering statuses matched by category and gateway.
- `coveringStatusForOrder` is now called for every order state, with `state` passed in.
- Shipping and packaging treat `stale_share` as `awaiting_reallocation`.
- The reallocation job is enqueued on awaiting **or** stale.
- The CI2 edge case (no paid transactions + a zero-amount fee row) is gone: WP4 now uses the shared `shopifyKnown`.

**C1–C3 — WP6** (`app/modules/expenses/allocation.server.ts`):
- `OrderCoveringStatus` gains `gateway`, `carrierCode` and the state `"stale_share"`.
- `coveringStatusForOrder(db, orderId, opts: {mode?, includeTestOrders?, state?})`: a current share stays `allocated` only while `allocationCandidates(..., {onlyOrderId})` still returns the order.
- `allocationCandidates`:
  - the "other active sum of the same category" exclusion now matches the gateway too, for fees;
  - fee candidates carry `feeWeight` (rule lines of the sum's kind; empty under the owner zero mark);
  - private `feeFactsOf` replaces `feeGatewayUncovered`.
- `computeAllocation` uses `feeWeight` for fees. Shipping and packaging weights still come from the forecast rows.

**C3 — WP6 queue:** `reallocation.server.ts` `enqueueExpenseReallocation` also queues on `stale_share`.

**C4 — costing (one flush per transaction):**
- `revalue.server.ts`: `revalueBatchLinesInternal(tx, actor, batchId, opts: {changeActor?, now?, collect?: ValueItemResult[]})`. With `collect` it pushes its results to the caller instead of flushing.
- `fx-pending.server.ts` `completeFxPendingLayers` passes the shared results array and calls `flushValuationResults` once.
- `backfill.server.ts` `rebuildValuationForDemo`: collect → `lockFinanceOrders(union of orders)` → one flush → re-sync.
- Close/cancel batch are fine as they are: the `production_close` movement has no orders, followed by one revaluation flush.

**C5 — WP6 posting:** `posting.server.ts` `expenseOrderIds` also returns the orders of allocation rows of **all** versions of the expense, so they are locked and resynced.

**Core keys:** `keys.ts` drops `chargebackManual` (it was unused).

**F8 registry:** no additions needed.
- No new exported internal function.
- The new `fee-coverage.ts` exports are pure (rule arithmetic, no DB, no finance reads).
- The access scanner passes.

# C. Tests
**New:**
- `tests/stage6/expenses/fee-parts-db.test.ts` — 5 end-to-end tests (findings 1/4/6).
- `tests/stage6/expenses/stale-share-db.test.ts` — 6 tests (finding 5, demo mode, and void/replace of an open order).
- `tests/stage6/costing/fx-pending-lock.test.ts` — 3 tests (FINO order of fx-pending and the demo rebuild; PostgreSQL interleaving without 40P01).
- `tests/stage6/order-finance/fee-parts-parity.test.ts` — 600 random orders checked against the model's `feeParts` (state, basis, reason, hasForecast, Σ forecast). It also asserts that more than 100 orders have several parts and more than 5 hit the owner-zero vs awaiting conflict. It lives outside `reference/` because of the independence test.
- `tests/stage6/order-finance/fees-input.ts` — helper `oneGatewayFees(OneGatewayFees): FeesInput`, which maps the old single-part inputs through the product's `resolveFeeKind`. All old pure assertions are unchanged.

**Helpers** (`tests/stage6/expenses/helpers.ts`):
- `ensureFeeRule(env, gateway, {percent?, appliesFrom?, kind?: "payment"|"platform", noFees?})`.
- `RealOrderSpec.feesRead?: boolean` writes a snapshot with `status.fees` complete.
- The `insertOrder` doc now says that its fees rows are not allocation weights.

**Reference model** (`tests/stage6/reference/model/order-posting.ts`):
- `RefOrderFacts` gains `feeRules?`, `feeAllocations[].category?/gateway?`, `manualFeeCategories?`, `feesOwnerZero?`, `feeAwaiting?`.
- New `feeParts(o, txs, shopifyFeeFacts, allocationKnown)`, and `zero_confirmed` now carries its reason.
- Legacy goldens are unchanged: `feeRule` acts as the payment rule of every uncovered gateway.

**Changed tests, all outcome (a):** hand-made fee weights became meaningless once weights come from rules, so these fixtures now use real flows (`realOrder` + `ensureFeeRule`). Every assertion is kept and a `weightBasis: "forecast"` check is added.
- allocation-db: "orders without a forecast" now uses a rule that applies from a later date, and also asserts the order is missing / incomplete. "Different currencies" used to pass by coincidence.
- coverage-db: the credit test and the rate-date test.
- page.test: uses gateway `wallet`. The later fee-rule test filters the rules by `paypal` before checking the count.
- Covering-status expectations gain `gateway` / `carrierCode` (coverage-db, reallocation-job, split-payment).
- split-payment: the fixtures set `feesRead`. The open-split assertion is now `forecast/shopify/hasForecast` with only the −2.50 Shopify row (the PayPal share is not counted).

**Mutation checks** — 14 mutations, each applied alone and restored with a sha256 check:
- M1–M4 (fee-parts-db, and M1–M3 also on I16), M5 (fx-pending PGlite + PostgreSQL), M6b (rebuild), M7–M9 (stale), M10 (earlier versions), M11–M13 (parity): all killed.
- Survivors:
  - M4 on I16 — the generator has no manual fees; fee-parts-db kills it.
  - M6 (lock before vs after the flush in the rebuild) — a no-op here, because the union equals the flush's own order set; M6b is the real check.
  - M11 first survived; I strengthened the generator and it is now killed.
- Specs and log: <scratchpad>/ci2fix/mut/ (m1–m6.json, run.log).

# D. Docs (`docs/stage6-design.md`; §24 untouched)
- §8.1: new bullet «Частини комісії» (one source per (gateway, kind), the order of sources, the component states, what the fees row holds).
- §10.3:
  - «Ваги сум комісій» (the rule part, not the row; exclusion by the same category + gateway);
  - «Частка, що застаріла» (`stale_share`, plus resyncing orders of earlier versions);
  - open-order rule;
  - WP5 limitation: shipping is not per carrier;
  - the old "known limitation" text is removed;
  - the weights bullet is limited to shipping and packaging.
- §17.8: at most one `flushValuationResults` with order consequences per transaction.
- §8.2 and §14.5: manual dispute keys. §6.5: `stdcogs:…:v1`.
- §20.2 and §20.3: test-file mapping.
- §21.5: «Огляд CI2 (виправлено)».

# E. Complete updated hand-off for WP5 and later packages

**Root-cause table** (CI2 + this round):

| Test | Cause | Outcome | Change |
|---|---|---|---|
| costing/hook-db:68 | The hook now runs the real WP4, which recognizes the order by consume and posts `cogs:` | a | Asserts the WP2 `costingEntriesForOrder` entries at WP4's `recognized_on`; the test-order part goes through real flows |
| costing/review-db G18 | Recognition was frozen today, before the backdating | a | `rebuildOrderFinanceForDemo` after `rebuildValuationForDemo` |
| partners/attribution-db | The hand-set `open` state was recomputed | a | Real open order + real handover |
| returns/sync-db:256 | The receipt flow creates the case first | a | Actor `wh-staff` |
| returns/stats-amounts-db | Hand-inserted `order_finance` | a | Real flows; `markOrderUnreadable` |
| expenses/expenses-db R5 | Hand-set closed state | a | `realOrder` really cancelled |
| expenses/allocation-db ×3, coverage-db "I16" | Hand-made weights | a | Real flows; this round, weights are rule-based |
| coverage-db "correction to a period sum" | WP6 `replaceExpense` order of operations | c | Fixed in CI2 |
| invariant-i16 ×3 | Hand weights | a | Real flows; now per part, with split / second gateway / platform |
| reallocation-job ×3 + PG intermittency | Hand weights | a | Real flows |
| periods/concurrency-pg | Hand weights | a | Real flows |
| This round: allocation-db (2), coverage-db (2), page (1) | Hand fee weights no longer used | a | Real flows (see C above) |

**Rules for WP5 and later:**
1. **Shipping invoices:** after writing or rematching `carrier_invoice_lines`, call `syncOrderFinance` for one order or `syncOrderFinanceMany` for several. Never take a new FINO after a sync; pre-lock the whole set.
2. **Stale shipping shares:** a matched invoice line makes an order's current carrier-sum share `stale_share` (`allocationCandidates` `sourceFactExists`). WP4 then shows shipping as `missing awaiting_reallocation` and queues reallocation. WP5 must not post anything special for this.
3. **Multi-carrier orders:** shipping is still one component per order, and the same-category exclusion has no carrier dimension. An order with two carriers covered by one carrier's sum is not a candidate of the other carrier's sum. Fix this in WP5 if you support multi-carrier orders.
4. **Valuation flushes:** at most one `flushValuationResults` with order consequences per transaction. Use `revalueBatchLinesInternal(..., {collect})` when combining.
5. **Fees:** use only `fee-coverage.ts`. A weight is never a forecast row. One source per (gateway, kind).
6. **Test fixtures:** use `realOrder` / `ensureFeeRule` (with `kind`, `noFees`, `feesRead`). Never hand-insert `order_finance` or forecasts where WP4 runs.
7. **Imports:** pages, routes, commands and AI tools never import order-finance sync / facts / forecast.
8. **Pre-existing WP7 observation, not fixed (outside the findings):** in `app/modules/partners/performance.server.ts:106/118`, `forecastTotal` sums **all** forecast rows of a preliminary order, including the revenue «Оцінка» (`order_snapshot`) and the information rows of settled or covered components. Partner «≈» profit can therefore double-count. Fix with `isForecastCounted` against `order_finance.components` (owner: WP7, or WP8 aggregator).
9. **Closed months:** a stale share in a closed month cannot be reallocated (the job reports `month_closed`). The order stays not final until the month is reopened. This is deliberate and shown, not hidden.

# F. Check results (final code)
| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npx vitest run` (PGlite) | Test Files 253 passed, 7 skipped (260); Tests 3113 passed, 45 skipped (3158); 0 failed; 454 s |
| Full suite on PostgreSQL (`TEST_DATABASE_URL=$TEST_DATABASE_URL`) | Test Files 260/260; Tests 3158/3158; 0 failed; 278 s |
| PG repeats: 12 files, whole-file, 3 runs each | 36/36 passed, 0 failures |
| `flock /tmp/stage6-build.lock npm run build` | exit 0, "Demo DB template ready" |
| `npx drizzle-kit generate` | "No schema changes, nothing to migrate"; no file created |

- PG repeat files: 7 `concurrency-pg` (core, costing, finance-sync, fx, order-finance, partners, periods), expenses/reallocation-job, returns/sync-db, core/migration-stage5-data, costing/fx-pending-lock, expenses/stale-share-db.
- The suite has +15 tests compared with CI2.
- After the build I only edited two comments.
- No `tests/_verify_*` files remain; the empty `_verify_r5` / `_verify_r6` directories are not mine.
- Logs are in <scratchpad>/ci2fix/: full-lite.log, full-pg.log, pg-repeat.log, final-build.log, final-tsc.log.

# Files
**Changed (app):**
- app/modules/order-finance/fee-coverage.ts
- app/modules/order-finance/components.ts
- app/modules/order-finance/sync.server.ts
- app/modules/expenses/allocation.server.ts
- app/modules/expenses/posting.server.ts
- app/modules/expenses/reallocation.server.ts
- app/modules/costing/revalue.server.ts
- app/modules/costing/fx-pending.server.ts
- app/modules/costing/backfill.server.ts
- app/modules/finance/core/keys.ts

**Changed (docs):** docs/stage6-design.md

**New tests:**
- tests/stage6/expenses/fee-parts-db.test.ts
- tests/stage6/expenses/stale-share-db.test.ts
- tests/stage6/costing/fx-pending-lock.test.ts
- tests/stage6/order-finance/fee-parts-parity.test.ts
- tests/stage6/order-finance/fees-input.ts

**Changed tests:**
- tests/stage6/core/hooks-jobs.test.ts
- tests/stage6/expenses/{allocation-db, coverage-db, invariant-i16, page, reallocation-job, split-payment-db}.test.ts and helpers.ts
- tests/stage6/order-finance/{pure, review-pure, review2-pure}.test.ts
- tests/stage6/reference/model/order-posting.ts

All paths are under /home/user/onetunne-logistics/.
