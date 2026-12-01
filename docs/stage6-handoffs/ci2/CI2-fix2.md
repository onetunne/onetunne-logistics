# CI2 — виправлення після другого огляду (остаточний звіт для WP5 і далі, англ.)

Цей звіт має перевагу над `CI2-handoff.md` і `CI2-fix.md` (розділ B — правила для WP5 і наступних пакетів).

CI2 REVIEW-FIX ROUND 2 (stage 6, branch claude/stage-6-finance-analytics, on top of d44e76e + checkpoint docs 4f213ad). Nothing is committed. I ran only read-only git commands. I did not call any Shopify MCP tool, made no network calls, and touched no real database (Render, NBU and Nova Post untouched).

# A. Outcome of the finding

**The single reviewer finding (major) is real and fixed.** It concerned `components.ts:220`: a stale shipping or packaging share was settled as «Факт» together with the new fact.

**Verification.** I wrote 7 end-to-end tests before changing any code. They use real flows: GoldenOrder facts written the way WP3, WP2, WP5 and the owner write them, the real WP4, WP6 services and the real job handler. Each order is otherwise `final`, so the "not final" assertion is meaningful.
- All 7 failed exactly at the stale assertion: the component was `actual` (valuation / manual / invoice) and the open order was `forecast manual`.
- All earlier assertions passed: the shares, `final` before the new fact, and share + fact both posted (for example `[allocation −10.00, expense −7.00]`).
- The closed-month scenario reproduced the reviewer's evidence: job `succeeded` with `month_closed`, and the share + fact stayed settled.
- Log: <scratchpad>/ci2r2/repro.log

**Fix.** I chose the reviewer's primary option: the stale share overrides the fact branches. It is a separate flag, the same way fees work.
- `app/modules/order-finance/components.ts`:
  - New private helper `staleShareOverride(state, stale, r)`. For a counted state (open or recognized) with `stale` set, it returns `missing`, reason `awaiting_reallocation`, `hasForecast` false, `basis` null. Forecast rows are kept for information only and are never counted.
  - `PackagingInput` and `ShippingInput` gain `staleShare?: boolean`.
  - `packagingComponent(i)` = `staleShareOverride(i.state, i.staleShare, packagingComponentRaw(i))`. `shippingComponent` works the same way.
  - The override therefore wins over every fact branch: valuation, manual, invoice, recipient pays, owner override, no shippable lines, and allocated share of another sum.
  - States that are not counted (closed_unrecognized, excluded) are unaffected.
- `app/modules/order-finance/sync.server.ts`:
  - `coveringOf` no longer maps `stale_share` to `awaiting_reallocation`.
  - New `staleOf(component)` is passed as `staleShare` to both calls of each component (before and after `coveringStatusForOrder`).
  - The enqueue on awaiting or stale is unchanged.
- I kept stale shares posted rather than unposting them in `desiredExpenseEntries`. Unposting would leave a sum partially unposted, and it would not help a closed month either.

**Extra real defect found while verifying (same "one source" class) — fixed.**
- WP6 `allocationCandidates` → `sourceFactExists` treated any matched or manual charge line as a shipping fact, whatever its document.
- WP4 counts only lines of an ACTIVE document that is POSTING (§7.3: only the posting document posts).
- Effect: a matched line in a non-posting specification, or in a voided document, removed the order from the carrier sum while WP4 still counted its shipping forecast. The same shipping was counted twice.
- Reproduced: two orders, each with a forecast counted (`hasForecast`); the carrier sum got 0 shares.
- Fix in `app/modules/expenses/allocation.server.ts` `sourceFactExists`: join `carrier_invoices`, require `status = 'active' and posting`, and exclude chargeType `credit` and `amount <= 0`. This matches WP4's `active` + `hasActual`.
- One fixture changed (outcome (a)): coverage-db `invoiceLine` now inserts `posting: true`. It used the schema default `posting = false`, i.e. a non-posting document, which by §7.3 is not a fact. The assertion is unchanged.

**New tests:**
- `tests/stage6/expenses/stale-share-ship-pack-db.test.ts` (8 tests, real WP4 + WP6 + job). Each stale test asserts: share + fact both posted, component `missing awaiting_reallocation` with no counted forecast, profitState `incomplete`, and checklist `ordersNotFinal` going from 0 to 1 where checked. After the job, only the fact remains and the order is `final` again.
  - Shipping, order-linked manual cost (−10 + −7 → −7; the other order gets the whole −20).
  - Shipping, matched invoice line through GoldenOrder (the WP5 path).
  - Packaging, valued `material_consume` (UAH −15 + −12 → −12).
  - Packaging, manual expense.
  - Closed month of the sum: the job ends `succeeded`/`month_closed` and nothing changes, but the order stays visibly not final and the stale warning is listed. After `reopenMonth` + `recalculateAllocation`, only the manual cost remains and the order is final.
  - Open order: a manual cost makes it awaiting with no counted forecast; after the job the counted `forecast manual` returns.
  - Demo mode (no job): packaging valuation leads to awaiting, no job, the warning lists the sum; recalculation leaves only the valuation.
  - One source with WP4: lines of a non-posting or voided document leave both orders as candidates (10/10 shares, `actual allocated`, no counted forecast).
- `tests/stage6/order-finance/review2-pure.test.ts`, 3 new tests: every packaging and shipping fact branch × {recognized, open} with `staleShare` gives exactly `{missing, awaiting_reallocation, basis null, hasForecast false, required true}`; states that are not counted are unaffected; forecast rows are kept but not counted.

**Mutation checks** — 7 mutations, each applied alone, restored with a sha256 check, all killed:

| # | Mutation | Tests failed |
|---|---|---|
| M1 | Packaging override removed | 5 |
| M2 | Shipping override removed | 5 |
| M3 | Override only for recognized orders | 2 |
| M4 | Sync never passes `staleShare` | 7 |
| M5 | WP6 shipping-fact document condition replaced by `true` | 1 |
| M5a | Status condition removed only | 1 |
| M5b | Posting condition removed only | 1 |

Specs and log: <scratchpad>/ci2r2/mut/ (run.py, run.log).

**Docs (`docs/stage6-design.md`, §24 untouched):**
- §10.3: new bullet «Факт джерела — спільний предикат WP4 і WP6» (the exact shipping-line rule). The bullet «Частка, що застаріла» is rewritten: the share stays posted until reallocation; `stale_share` is checked BEFORE every fact branch for fees, shipping and packaging, for open and recognized orders; and the closed-month behaviour.
- §20.2: test mapping.
- §21.5: «Другий огляд CI2 (виправлено)».
- Comments in the headers of allocation.server.ts and sync.server.ts.

**F8 registry:** no additions. `staleShareOverride` is private, and the access scanner passes.

# B. Complete updated hand-off for WP5 and later packages

**Root-cause table** (CI2 + both review rounds):

| Test | Cause | Outcome | Change |
|---|---|---|---|
| costing/hook-db:68 | The hook now runs the real WP4: it recognizes the order by consume and posts `cogs:` | a | Asserts WP2 `costingEntriesForOrder` at WP4's `recognized_on`; the test-order part goes through real flows |
| costing/review-db G18 | Recognition was frozen today, before the backdating | a | `rebuildOrderFinanceForDemo` after `rebuildValuationForDemo` |
| partners/attribution-db | The hand-set `open` state was recomputed | a | Real open order + real handover |
| returns/sync-db:256 | The receipt flow creates the case first | a | Actor `wh-staff` |
| returns/stats-amounts-db | Hand-inserted `order_finance` | a | Real flows; `markOrderUnreadable` |
| expenses/expenses-db R5 | Hand-set closed state | a | `realOrder` really cancelled |
| expenses/allocation-db ×3, coverage-db "I16" | Hand weights | a | Real flows; fee weights come from rules |
| coverage-db "correction to a period sum" | Order of operations in `replaceExpense` | c | Fixed in CI2 |
| invariant-i16 ×3 | Hand weights | a | Real flows; per part, with split payment, second gateway and platform rules |
| reallocation-job ×3 + PG intermittency | Hand weights | a | Real flows |
| periods/concurrency-pg | Hand weights | a | Real flows |
| Review 1: allocation-db (2), coverage-db (2), page (1) | Hand fee weights no longer used | a | Real flows |
| Review 2: coverage-db "matched carrier invoice line" fixture | Non-posting document (schema default `posting = false`) is not a fact by §7.3 | a | Fixture uses `posting: true` |

**Rules for WP5 and later:**
1. **Shipping invoices:** after writing or rematching `carrier_invoice_lines`, call `syncOrderFinance` (one order) or `syncOrderFinanceMany` (several). Never take a new FINO after a sync; pre-lock the whole set.
2. **Stale shipping shares:** a matched or manual charge line of an ACTIVE, POSTING document makes the order's current carrier-sum share `stale_share`. This is the WP6 `sourceFactExists` rule, which equals WP4's `active` + `hasActual`.
   - WP4 then shows shipping as `missing awaiting_reallocation` BEFORE any fact branch. The share stays posted until reallocation; the order is not final, which blocks closing its recognition month.
   - WP4 queues the reallocation; the job reverses the share and only the invoice line remains.
   - WP5 must not post anything special for this.
   - If WP5 changes the posting flag or status of documents, keep this predicate in sync and resync the affected orders.
3. **Multi-carrier and multi-waybill orders:** shipping is one component per order, and the same-category exclusion has no carrier dimension. An order with an invoiced waybill is not a candidate of any carrier sum, while its other uninvoiced waybill's forecast still counts. Fix this in WP5 if you support it.
4. **Valuation flushes:** at most one `flushValuationResults` with order consequences per transaction. Use `revalueBatchLinesInternal(..., {collect})` when combining.
5. **Fees:** use only `fee-coverage.ts`. A weight is never a forecast row. One source per (gateway, kind).
6. **Test fixtures:** use `realOrder` / `ensureFeeRule` (`kind`, `noFees`, `feesRead`) or GoldenOrder. Never hand-insert `order_finance` or forecasts where WP4 runs. Invoice fixtures must be `posting: true` documents.
7. **Imports:** pages, routes, commands and AI tools never import order-finance sync / facts / forecast.
8. **WP7 issue, not fixed:** `partners/performance.server.ts:106/118` `forecastTotal` sums ALL forecast rows. That includes the revenue «Оцінка» row and information-only rows (allocation weights, the forecast rows kept on stale components), so the partner «≈» figure can count some costs twice. Fix with `isForecastCounted` (owner: WP7 or the WP8 aggregator).
9. **Closed months:** a stale share in a closed month is not reallocated (`month_closed`). The order stays visibly not final until the owner reopens the month and recalculates. This is deliberate and tested.
10. **Open question, not fixed (shipping owner mark):** the owner marks «Платить отримувач» / «Без витрат на доставку» and «немає позицій для доставки» do not remove an order from carrier-sum candidates.
    - Such an order has no forecast, so it gets no share while forecast weights apply. It can get one under the revenue fallback, or keep one if the mark is set after allocation; the month then shows the "Розподіл застарів" warning, but the order shows `not_applicable` and can be final.
    - Unlike fees, where a share wins over the owner's «Шлюз без комісії» mark, shipping lets the owner mark win.
    - Decide in WP5 or a later review whether these marks should make the order a non-candidate (its share would then become stale).

# C. Check results (final code)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npx vitest run` (PGlite) | Test Files 254 passed, 7 skipped (261); Tests 3124 passed, 45 skipped (3169); 0 failed; 421.8 s |
| Full suite on PostgreSQL (`TEST_DATABASE_URL=$TEST_DATABASE_URL`) | Test Files 261/261; Tests 3169/3169; 0 failed; 263.1 s |
| PG repeats: 13 files, whole-file, 3 runs each | 39/39 passed, 0 failures |
| `flock /tmp/stage6-build.lock npm run build` | exit 0, "Demo DB template ready" |
| `npx drizzle-kit generate` | "No schema changes, nothing to migrate"; still 14 SQL files, no new file |

- PG repeat files: 7 `concurrency-pg` (core, costing, finance-sync, fx, order-finance, partners, periods), expenses/reallocation-job, returns/sync-db, core/migration-stage5-data, costing/fx-pending-lock, expenses/stale-share-db, expenses/stale-share-ship-pack-db.
- The suite has +11 tests compared with the previous review round.
- No `tests/_verify_*` files remain; the empty `_verify_r5` / `_verify_r6` directories are not mine.
- Logs are in <scratchpad>/ci2r2/: repro.log, after.log, full-lite.log, full-pg.log, pg-repeat.log, build.log, tsc.log.

# Files (this round; all under /home/user/onetunne-logistics/)

**Changed (app):**
- app/modules/order-finance/components.ts
- app/modules/order-finance/sync.server.ts
- app/modules/expenses/allocation.server.ts

**Changed (docs):** docs/stage6-design.md

**New test:** tests/stage6/expenses/stale-share-ship-pack-db.test.ts

**Changed tests:**
- tests/stage6/order-finance/review2-pure.test.ts (3 tests; imports `isForecastCounted`)
- tests/stage6/expenses/coverage-db.test.ts (`invoiceLine` fixture `posting: true`)

All earlier uncommitted CI2 review-round files from the previous report are unchanged and still in the working tree.
