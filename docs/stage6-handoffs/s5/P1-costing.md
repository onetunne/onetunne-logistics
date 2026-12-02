P1 (costing) hand-off for S5. All four findings are fixed: R3-04, R8-28, R3-07 and R10-44. Each fix has a regression test, and each test fails when its fix is reverted (shown by mutation runs below). `npx tsc --noEmit -p .` is clean.

## R3-04 (critical): a unit with unknown cost, marked defective and then repaired, came back at a known cost of 0
**What was wrong**
- `engine.ts` `defect_mark` created the defect layer with `valueOpen: knownValue ?? 0n`, so units without a cost became a known 0.
- `defect_repair` then put those units into the known pool at 0.00.
- `completion.server.ts` did nothing with defect layers. A later cost (manual cost, exchange rate or batch cost) posted `inventory_loss` for the `defect_mark` outflow but never the matching gain.

**Fix**
- `engine.ts`, `defect_mark`: units without a cost (unknown or deficit) now get their own defect layer with `value_open = null`. Units with a known cost (pool or owner standard) get a separate defect layer at their value.
- `engine.ts`, `closeDefectLayers`: now returns the valued part and, separately, the unvalued units, each with the `defect_mark` valuation that created them. Order is FIFO by `created_seq`; within one movement the unvalued layer comes first (new exported `defectLayerOrder`). This matches the outflow, which takes unknown layers first, and does not depend on random ids.
- `engine.ts`, `defect_repair`:
  - units from layers with a value come back at that value and post `inventory_gain`;
  - unvalued units come back as an unknown layer `return_without_cost` with `source_valuation_id` = the `defect_mark` valuation (the mechanism customer returns already use, §6.2);
  - units with no layer at all (production defect, damaged return) still repair at zero, as §6.3 says;
  - the valuation now carries `unknownQty`, and `value` is null when nothing is known.
- Write-off and adjustment close unvalued layers by quantity only.
- Why the repaired unit is linked to the mark: `returnedUnvaluedBySale` / `splitSaleCompletion` / `soldUnvaluedOf` already send a later cost for those units into the repaired layer (into the pool), not into the loss. This holds for manual cost "to sold", exchange rates and batch costs.
- `completion.server.ts`: new exported pure function `valueDefectLayers`, called in `applyCompletionPlan`.
  - When a `defect_mark` outflow is completed, k = min(completed, still in the defect bin) units of its unvalued defect layer get a value.
  - They are merged into the valued layer of the same mark (`qty_in += k`). If there is none, the unvalued layer becomes valued when all its units are covered; otherwise a new layer with the same `created_seq` is created.
  - A later repair therefore posts the matching `inventory_gain`.
- `store.server.ts` `persistLayers` now also updates `qty_in` on touched layers.
- Reference model `tests/stage6/reference/model/costing.ts` had the same gap and is fixed the same way (`unvalued` flag, mark layers, write-off, repair, and `valueDefectLayer` in `completeSaleUnits`). Its property generator allows `defect_mark` into a negative balance, which the warehouse forbids; for that case the repair falls back to an unlinked `return_without_cost` layer.

**Regression test**: `tests/stage6/costing/defect-unknown-cost.test.ts` (14 tests)
- Engine:
  - (A) opening 10 → mark 1 → repair 1 returns an UNKNOWN unit; after buying 10 × 100.00, a sale of 11 is 10 without cost + 1 at 100.00 (before the fix: 9 + 2 at 181.82).
  - (C) mixed case: the first repair returns an unknown unit, the second +100.00 (before: 50.00).
  - One repair of a known and an unknown unit.
  - Write-off and adjustment of unvalued layers; production defect still repairs at zero.
  - Owner standard on the mark date.
- `valueDefectLayers`: full, merged and partial cases; written-off share; non-mark outflows are ignored.
- Reference parity: A, B, B2.
- DB with real `applyMovements` + `saveManualCost`:
  - (B) repair before the cost: pool 10 / 1000.00, no loss, COGS of 10 = 1000.00;
  - (B2) cost between mark and repair: loss −100 and gain +100;
  - mark 3 → write-off 1 → cost → repair 2: loss −300 and gain +200;
  - fx_pending: the rate arrives after the mark, the defect layer gets 485.00 and the repair posts +485.00.

**Mutation proof** (originals restored each time; sha256 checked)
| Reverted | Tests failing | Restored file sha256 |
|---|---|---|
| `engine.ts` | 7 | `2b388768…` |
| only the `valueDefectLayers` call in `completion.server.ts` | 2 (B2, write-off), plus the fx_pending test | `5cea5d20…` |
| reference model | 3 (parity A, B, B2) | `928b3f7f…` |

## R8-28 (major): `confirmCostSuggestions` could deadlock (40P01)
**What was wrong**: one transaction, and each suggestion ran its own `flushValuationResults`. FINO for the next suggestion's orders was taken after the previous suggestion's orders were synced.

**Fix**
- `manual-costs.server.ts` `saveManualCostTx(tx, ctx, input, opts: { collect?: ValueItemResult[] })`: with `collect`, results go into the caller's array instead of a flush.
- `shopify-costs.server.ts` `confirmCostSuggestions` now follows §17.8:
  1. FIOP locks for all suggestion operationIds, sorted;
  2. `lockBalances` for all items in one call;
  3. every `saveManualCostTx` with `collect`;
  4. one `flushValuationResults`, so FINO for all affected orders is taken before the first sync.

**Regression test**: `tests/stage6/costing/confirm-suggestions-lock.test.ts`
- PGlite: lock and sync logging through `vi.mock`. FINO(LOW) and FINO(HIGH) are both taken in ascending order before the first `syncOrderFinance`, and each order is synced once.
- PostgreSQL: T2 holds FINO(LOW), waits until T1 is blocked, then takes FINO(HIGH). Both transactions must commit.

**Mutation proof**: with the original two files, PostgreSQL failed 3 of 3 runs with `["t1 failed: 40P01","t2 ok"]` and the PGlite ordering test failed. With the fix, PostgreSQL passed 3 of 3. Restored sha256: manual-costs `72a9b56d…`, shopify-costs `7346bb2e…`.

## R3-07 (minor): production stats returned costs based on a caller flag
**Fix**
- `loadProductionStats(db, { today, period, actor })`: the `includeCosts` option is removed. The service decides with `canFinance(opts.actor, "view")`.
- `pages/production.tsx` passes `actor: ctx.actor`.
- Callers in tests updated: `includeCosts: true` → `actor: OWNER`; calls without the flag → `actor: STAFF` (costs still null).

**Regression test**: `tests/stage6/costing/production-stats-access.test.ts`
- OWNER gets costs; STAFF and a forged staff actor with finance.view/manage get `costs = null` and no amount anywhere in the result.
- `@ts-expect-error` on `includeCosts`.

**Mutation proof**: replacing `canFinance` with `can(actor, "finance.view")` makes the forged-staff test fail. Restored sha256 `5e8942b3…`.

## R10-44 (comments)
- The three stale comments in `ledger.server.ts` (`movementHistory` and the `MovementView.unitCost` field), `production/queries.server.ts` and `production/stats.server.ts` now name `canFinance(actor, "view")` (finance.view + owner role).
- Test: a static check in `production-stats-access.test.ts`. It fails with the original `queries.server.ts`; restored sha256 `85c81b4f…`.

## Files
**Modified**
- `app/modules/costing/engine.ts`
- `app/modules/costing/completion.server.ts`
- `app/modules/costing/store.server.ts`
- `app/modules/costing/manual-costs.server.ts`
- `app/modules/costing/shopify-costs.server.ts`
- `app/modules/production/stats.server.ts`
- `app/modules/production/queries.server.ts` (comment)
- `app/modules/inventory/ledger.server.ts` (comments only)
- `app/pages/production.tsx` (one line: pass `actor`)
- `tests/stage6/reference/model/costing.ts`
- `tests/stage5/seed-production-history.test.ts`
- `tests/stage6/costing/production-stats-cost.test.ts`
- `tests/stage6/costing/production-stats-demo.test.ts`
- `tests/pages/production-stats.test.ts` — outside my listed dirs. Changed only because the signature changed (6 calls: `includeCosts: true` → `actor: OWNER`, the rest → `actor: STAFF`); without it tsc fails.

**Created**
- `tests/stage6/costing/defect-unknown-cost.test.ts`
- `tests/stage6/costing/confirm-suggestions-lock.test.ts`
- `tests/stage6/costing/production-stats-access.test.ts`

No i18n change was needed (no new UI text). No schema or migration change.

## Tests run (`--maxWorkers=1`)
**PGlite**
| Files | Result |
|---|---|
| `tests/stage6/costing` (16 files) | 15 files passed, 1 skipped; 110 passed, 6 skipped |
| the 3 new files, re-run after adding the fx_pending test | 18 passed, 1 skipped (PG-only) |
| `tests/stage6/reference` + `invariants/i9-backfill-random` + `core/access-scanner` + `pages/production-stats` + `stage5/seed-production-history` (8 files) | 162/162 |
| `stage6/demo/scenarios` + `stage6/demo/stage5-and-dates` | 35/35 |
| `stage6/invariants/random-ledger` + `stage6/pg/hot-paths-mix-pg` | 33 passed, 4 skipped |
| `engine.test` + `engine-invariants` + `reference-properties` | 41/41 |

**PostgreSQL (`TEST_DATABASE_URL`)**
| Files | Result |
|---|---|
| `tests/stage6/costing` (16 files) | 116/116 |
| the 3 new files | 19/19 |
| `pg/hot-paths-mix-pg`, `invariants/i9-backfill-random`, `invariants/random-ledger`, `pages/production-stats`, `stage5/seed-production-history`, `core/access-scanner` (6 files) | 79/79 |

Build was not run; there are no build-relevant changes.

## Deviations, ready for §21.5 «Відхилення кроку S5 (P1 — costing: R3-04, R8-28, R3-07, R10-44)»
- R3-04 (§6.2, §6.3): `defect_mark` створює окремий шар `defect` з `value_open = null` для одиниць без вартості (невідомі шари без ручної собівартості, дефіцит) і окремий шар з вартістю для відомих одиниць. Невідома вартість ніколи не стає відомим нулем. Ремонт повертає одиниці шару без вартості НЕВІДОМИМИ: шар `unknown`/`return_without_cost` із `source_valuation_id` = оцінка `defect_mark` (той самий механізм, що й у поверненні покупця). Тож пізніше завершення вартості виходу (ручна собівартість «до вже проданих», курс, партія) йде в цей шар, у пул, а не в збиток. Пропозиція рецензента «зберегти первісну причину (opening / receipt_without_cost)» свідомо НЕ прийнята: без зв'язку з виходом завершення провело б `inventory_loss` за одиницю, що вже на полиці. За нулем ремонтуються лише одиниці без шару браку (брак виробництва, пошкоджені повернення). Порядок шарів браку: FIFO за `created_seq`, у межах одного руху спершу шар без вартості (як вихід бере спершу невідомі). Коли вартість виходу `defect_mark` визначено, k = min(завершено, ще в браку) одиниць шару без вартості отримують вартість (`valueDefectLayers`, completion.server.ts): переходять у шар з вартістю того самого руху (`qty_in` += k), а якщо його немає — шар отримує вартість (усі одиниці) або створюється новий шар із тим самим `created_seq` (частина). Ремонт після цього проводить `inventory_gain`. Обмеження: одиниці не розрізняються — завершені одиниці спершу оцінюють ті, що ще в браку; раніше списані лишаються збитком.
- R8-28 (§17.8): `confirmCostSuggestions` бере FIOP усіх підказок (упорядковано), потім баланси всіх позицій одним `lockBalances`, викликає `saveManualCostTx(..., { collect })` і робить ОДИН `flushValuationResults` (FINO об'єднання до першої синхронізації).
- R3-07: `loadProductionStats(db, { today, period, actor })` — прапорця `includeCosts` немає; собівартість вирішує сервіс за `canFinance(actor, "view")`.

## Known limitations
1. If an inflow closes a deficit of a `defect_mark` outflow in the hook path (`valueItemMovements` deficit completions), the defect layer is not valued. This is unreachable while C0 holds, because `defect_mark` cannot take on_hand negative.
2. A batch cost revaluation (§6.7 `revaluation`) of units already marked defective with a known cost adjusts the loss but not the defect layer's `value_open`. This was already the case before S5 and the reference model behaves the same; it is outside these findings.
3. Defect layers already written with `value_open = 0` by the old code are not migrated. Stage 6 is not in production; the demo database is rebuilt from scratch.
4. `qty_in` of a valued defect layer can grow through completion (`qty_open ≤ qty_in` still holds). Nothing outside the engine reads it.

## Requests
1. Docs owner: paste the §21.5 text above into `docs/stage6-design.md`. Optionally add one line to §6.3, row `defect_repair`: «одиниці шарів браку без вартості → невідомий шар return_without_cost, пов'язаний з оцінкою defect_mark».
2. Whoever owns `tests/pages/production-stats.test.ts`: please accept the call-site change (no assertions changed).
3. Optional: CLAUDE.md «Етап 5 → Виробництво/статистика» could note that `loadProductionStats` now takes `actor` instead of `includeCosts`.
