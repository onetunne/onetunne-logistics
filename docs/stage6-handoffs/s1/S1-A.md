# S1 — інженер A: реєстр внутрішніх функцій (F8), права доступу, прогноз ефективності партнера (англ.)

## Engineer A: final report (S1, tasks A1 and A2)

Both tasks are done and every new regression test was mutation-checked. Targeted tests pass on PGlite and PostgreSQL. The only `tsc` error left is in Engineer B's in-progress file (`app/modules/order-finance/sync.server.ts:626`).

### A1: internal-functions registry (F8) and access rights

**What was wrong**
- WP5's internals were not in the registry. With the HEAD `contracts.ts`, a temporary page that imported `recordCarrierEstimate` and `buildImportPlan` passed the scanner (I checked this). So no test stopped a page from importing a function that writes finance data or returns money without an actor check.
- The audit turned up more unregistered readers and writers that also had no `requireFinance`:
  - `loadFinanceSettings` returns owner amounts (shipping forecast table, variance thresholds).
  - `finance-sync/read.server` (`readOrderFinance`, `readAllAgreements`, `readOrderRefunds`) returns Shopify money.
  - `ensureFinanceState` and `updateFinanceState` write `finance_state`.
- The scanner's rule "every export is either a `requireFinance` service or registered" covered only `order-finance/*.server.ts`.

I checked each proposed name in the code before registering it:
- `recordCarrierEstimate` writes `shipment_cost_estimates` on the staff waybill flow, with no actor check.
- `postDocumentPeriodEntries` / `unpostDocumentPeriodEntries` call `repostEntries` / `reverseEntries`.
- `autoResolveForInvoice` writes `finance_discrepancies`.
- `buildImportPlan` returns money (forecastVsActual, replaces.*Cost). `loadCandidates` is an internal reader that WP5 asked to register.

**Changes**
- **`app/modules/finance/core/contracts.ts`**
  - Added to `INTERNAL_POSTING_FUNCTIONS`: `recordCarrierEstimate`, `postDocumentPeriodEntries`, `unpostDocumentPeriodEntries`, `autoResolveForInvoice`, `buildImportPlan`, `loadCandidates`, `loadFinanceSettings`, `readOrderFinance`, `readAllAgreements`, `readOrderRefunds`, `ensureFinanceState`, `updateFinanceState`.
  - Added to `INTERNAL_ONLY_MODULES`: `~/modules/finance-sync/read.server`, `~/modules/shipping-costs/estimates.server`, `~/modules/finance-import/posting.server`, `~/modules/finance-import/plan.server`.
  - Header comment now points to the audit.
- **`app/modules/finance/core/keys.ts`** (core request 2): new `financeKeys.invoiceTotal(invoiceId)`, giving `inv:<id>:m1:total`. It is byte-identical to the old `financeKeys.invoiceLine(id, 1, "total")`.
- **`app/modules/finance-import/posting.server.ts`**: removed the exported `invoiceTotalKey` helper and switched to `financeKeys.invoiceTotal`. Nothing else imported the helper.
- **`tests/stage6/core/access-scanner.test.ts`**
  - New self-check test (S1/WP5 internals): every new name is caught for named, aliased, relative, `.ts`, namespace, dynamic, `export *` and `import type` imports. WP5 owner services stay allowed (checkImport/inspectImport/saveImport, invoices.*, `loadShippingStatistics`, `buildDemoSample`, `saveImportProfile`, `getFinanceSettings`).
  - New whole-tree audit, `auditFinanceExports`, over all stage-6 dirs (`finance`, `fx`, `costing`, `order-finance`, `finance-sync`, `finance-reports`, `finance-analytics`, `finance-import`, `shipping-costs`, `expenses`, `partners`, `returns`, `integrations/fx`).
  - Every exported function must be one of: in an internal-only module; registered at its exact module; a service whose first statement is `requireFinance(ctx|{ actor }, "view"|"manage")`; a service that delegates to such a service in the same file (e.g. `buildDemoSample`); pure; or listed in `AUDITED_NO_MONEY` with a reason.
  - "Pure" is decided conservatively. A parameter reaches the database or Shopify if its type contains Db/Tx/DbOrTx/AdminGraphql/*Deps/RequestContext, or ServiceContext other than a `Pick` without db/shopify/carriers. Same-file type aliases are expanded first. Any parameter named like a context (`db`, `tx`, `ctx`, `deps`, `admin`, …) whose type is unknown also counts as reaching.
  - `AUDITED_NO_MONEY` holds about 60 functions, each checked by reading the code: locks, period status, checklist counts, exchange rates, ids and counts, currency codes, WP9 staff return services, `loadReconciliationState` (codes only), `findProfileBySignature`. The test also fails if an audited entry goes stale.
  - It includes a probe self-check (in `os.tmpdir`) for leaks, delegation and pure classification.
- **`tests/stage6/core/settings-routes.test.ts`** (core request 5): `finance-shipping`, `finance-shipping-import` and `finance-shipping-invoice` moved from `ROUND0_STUBS` to the implemented list. Sample route rules unchanged.
- **New `tests/stage6/core/shipping-routes-data.test.ts`**: the WP5 routes go through the real React Router `createRequestHandler`, with a minimal build that mounts the real page modules.
  - Owner control: 200, and the `.data` response contains the document amounts.
  - Staff and a forged actor get 403 on document GETs, `.data` GETs (including `?_routes=`), document and `.data` POSTs.
  - No document amount appears in any response body or in the hydration data (`loaderData`/`actionData`/`errors`).
  - The void action has no side effect: the document stays active.
  - An import POST with a body over the size limit returns 403, not 413, so access is checked before the body is read.
  - Sample route: 403 for staff in demo with no attachment; 404 in production for staff and owner; a POST gets no 200 attachment.
- **`tests/stage6/core/services.test.ts`**: new key test `S1: invoiceTotal …`.

**Mutation checks, A1 (all caught)**
- Removing the registrations of `recordCarrierEstimate`, `loadFinanceSettings`, `read.server`, `updateFinanceState` and `plan.server` makes the audit list exactly those functions.
- A temporary page importing `recordCarrierEstimate`, `postDocumentPeriodEntries` (relative path), `autoResolveForInvoice`, `buildImportPlan` (`.ts`), `loadFinanceSettings`, or a dynamic import of `read.server` fails the "no page, route…" test. It passes with the HEAD contracts.
- Moving `requireFinanceOr403` after the import-body read gives 413 instead of 403 and fails the new test. Removing it from the invoice action gives 200 instead of 403 and fails the new test.
- Changing `invoiceTotal` to `…:tot` fails the key test and `golden-g9`.

### A2: partner «≈ Прогноз» double count

**What was wrong**
- `partners/performance.server.ts` added up every `order_finance_forecasts` row. That includes allocation-weight rows of components already covered by a period-sum share (shipping actual/allocated; fee info rows of covered parts), so the same cost counted twice.
- It also converted fee forecasts at the recognition date. The WP4 card uses the revenue rate date (payment date under the default policy).

**Fix** (`app/modules/partners/performance.server.ts`)
- Loads `order_finance.components`, `orders.placed_at`, the order transactions and `fx.rateDatePolicy`.
- Keeps a forecast row only if WP4's exported `isForecastCounted(component, components[component])` is true (imported from `order-finance/components.ts`, file unchanged).
- Converts fee rows at `revenueFxDateOf(policy, paymentDateOf(txs, placedAt), recognizedOn)`, imported from `recognition.ts`; other rows at the recognition date. This is the same as `card.server`.
- Only counted rows decide "missing rate", so the partner forecast now equals the sum of the orders' card «≈ Прогноз».
- No CORE REQUEST was needed.

**Tests**
- **New `tests/stage6/partners/performance-forecast-db.test.ts`**, built on real flows (GoldenOrder facts, real WP4, WP7 attribution by discount code, WP6 `createExpense` sums, owner `saveFeeRule`, EUR rates that differ every day). Four orders:
  - A: shipping covered by a fresh carrier-sum share (weight row −10 EUR kept), plus a PayPal fee-rule forecast paid on 05.10 and recognised on 08.10.
  - B: Stripe fees covered by a fee period sum (info row −2 EUR kept), plus a shipping forecast.
  - C: plain shipping forecast.
  - D: stale share after an invoice line, so it is incomplete.
- Its tests:
  - "fixture: …": checks the components and that the non-counted rows really exist, so the test cannot pass trivially.
  - "per order …": one order per month; the partner forecast equals the card forecast exactly.
  - "the whole period …": the total equals the sum of card values; commission equals the sum of card partner rows; payback equals the reference model's `partnerPayback`. The reference model only covers payback, not the forecast itself.
- **`tests/stage6/partners/access-performance-db.test.ts`** (G19 fixture): the hand-inserted forecasts now carry the component states WP4 would write. I added a covered fee weight row (−50) that must not count; the expected numbers are unchanged.

**Mutation checks, A2**
- HEAD version of `performance.server.ts`: 3 tests fail (G19: 3929.84 vs 3979.84; Oct 2745.60 vs 3191.16; period 8785.21 vs 9323.73).
- Fees converted at the recognition date: 2 tests fail (3195.60 vs 3191.16).

### Targeted test results (final code)
| Run | Files | Tests |
|---|---|---|
| PGlite: `tests/stage6/{core,partners,import,reference}` | 33 passed, 3 skipped | 667 passed, 15 skipped |
| PGlite: `tests/stage6/shipping` | 4 passed | 26 passed |
| PostgreSQL: `tests/stage6/{core,partners,import}` | 32 passed | 562 passed |
| PostgreSQL: `tests/stage6/shipping` | 4 passed | 26 passed |

- One earlier combined run had 3 failures, all in `tests/stage6/import/shipping-source-rules-db.test.ts`. Engineer B was moving that file to `tests/stage6/shipping/` and changing rule-3 behaviour at the time.
- Neither the full suite nor the build was run, as instructed.

### Docs
No doc files changed; only code comments (`contracts.ts`, `keys.ts`, `performance.server.ts`, `posting.server.ts`). `docs/stage6-design.md` belongs to B. The lead may want one line there about the new registry entries and the audit test.

### Not done, and limitations
- The audit only covers the stage-6 directories. Wrappers elsewhere that get money through a caller-supplied flag (e.g. `warehouse-analytics` with `includeCosts`, which the caller sets via `canFinance`) cannot be checked by import scanning.
- I treated exchange rates (`rateFor`, `createRateResolver`) as reference data, not business amounts, and listed them as audited.

### Observation (optional hardening, not a blocker)
Some stage-5 code gates costs with `can(actor, "finance.view")` instead of `canFinance`, so it skips the owner-role check:
- `app/modules/packaging/materials.server.ts:394,430,597`
- `app/modules/warehouse/operations.server.ts:580`
- `app/modules/production/batches.server.ts:216,370`
- `app/pages/{materials,production,production-batch,warehouse-item,warehouse-movements}.tsx`

`finance.view` cannot be delegated to staff, so only a forged in-process actor gets through, and §14.2 keeps the existing `finance.view` check for these screens. A possible change: `canFinance(ctx.actor, "view")` instead of `can(ctx.actor, "finance.view")`.

### CORE REQUESTS
None.

### Files
- `/home/user/onetunne-logistics/app/modules/finance/core/contracts.ts`
- `/home/user/onetunne-logistics/app/modules/finance/core/keys.ts`
- `/home/user/onetunne-logistics/app/modules/finance-import/posting.server.ts`
- `/home/user/onetunne-logistics/app/modules/partners/performance.server.ts`
- `/home/user/onetunne-logistics/tests/stage6/core/access-scanner.test.ts`
- `/home/user/onetunne-logistics/tests/stage6/core/services.test.ts`
- `/home/user/onetunne-logistics/tests/stage6/core/settings-routes.test.ts`
- `/home/user/onetunne-logistics/tests/stage6/core/shipping-routes-data.test.ts` (new)
- `/home/user/onetunne-logistics/tests/stage6/partners/access-performance-db.test.ts`
- `/home/user/onetunne-logistics/tests/stage6/partners/performance-forecast-db.test.ts` (new)

No `tests/_verify_*` files of mine remain; the temporary page used for mutation checks is removed. The empty `tests/_verify_r5` and `tests/_verify_r6` directories are from earlier rounds and were left as they were.
