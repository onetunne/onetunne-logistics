# Крок S2 — звіт виконавця (WP11a)

WP11a hand-off (step S2: finance demo data, without the closed month)

## Summary
`seedDemoFinance` now fills the demo with the §19 finance data, all except the closed month and snapshots (S4 / WP11b). Everything goes through the real services. Facts that Shopify would supply are the exception: §19 allows direct inserts there.
- Targeted tests pass on PGlite and on PostgreSQL. tsc passes.
- The build succeeded.
- On the built demo, all 12 finance pages I opened as owner load with no console or page errors.
- Peak memory is the main open risk: 630–642 MB with this environment's default heap. See Performance.
- No commits. Scratch tests deleted. Temp demo data deleted.

## Files
- Rewritten (replaces the WP0 stub): `app/db/seed/demo-finance.server.ts`
- New: `app/db/seed/demo-finance-data.ts`. Pure data and money math, no database access.
- New: `app/db/seed/fixtures/demo-carrier-invoice-1.ts`. Fictional CSV invoice built from a string.
- New tests: `tests/stage6/demo/helpers.ts`, `scenarios.test.ts` (32 tests), `reseed-reset.test.ts` (5), `invoice-import.test.ts` (8), `data-calendar.test.ts` (10), `stage5-and-dates.test.ts` (3).
- Docs, append only: `docs/stage6-design.md`
  - test rows at the end of §20.2 and §20.3;
  - new subsection «Відхилення кроку S2 (WP11a …)» at the end of §21.5 (10 items).
- Not changed: `seed.server.ts`, `demo-data.ts`, and the three stage-5 test files (reason below).
- i18n modules: none. No new UI. Demo labels are stored data in Ukrainian with «(демо)».

## Public API (`app/db/seed/demo-finance.server.ts`)
These are seed and internal functions, not finance read services. Pages and routes must not import them.
- `export const seedDemoFinance: SeedDemoFinance` — `(ctx: ServiceContext) => Promise<void>`. Called by the existing WP0 hook in `seedDemoData` (unchanged).
- `export async function seedDemoFinanceDetailed(ctx: ServiceContext): Promise<DemoFinanceSeedResult>` — returns `{ seeded: boolean; orders: number; shipments: number; invoice: DemoInvoiceDocs | null }`.
  - It does nothing unless `ctx.mode === "demo"`, the seed switch is on, the `demo.finance_seeded` marker is absent, and orders exist.
- `export function demoFinanceSeedEnabled(): boolean`
  - Outside Vitest: always true.
  - Under Vitest: true only with `process.env.OT_DEMO_FINANCE_SEED === "1"`. The constant is `DEMO_FINANCE_SEED_ENV`.
- `export async function isDemoFinanceSeeded(db: DbOrTx): Promise<boolean>`
- `export function demoCalendar(now: Date): DemoCalendar` — `{ now; today; m0; m1; m2; m3 }`. Kyiv business date; first day of the current, last, month-before-last and earlier months.
- `export function demoInvoiceDocs(plans: readonly DemoShipmentPlan[], cal: DemoCalendar): DemoInvoiceDocs` (pure)
- `export const financeDemoUuid = (name: string) => demoUuid(\`finance:${name}\`)`
- Constants:
  - `DEMO_FINANCE_SEEDED_ACTION = "demo.finance_seeded"`
  - `DEMO_FINANCE_STEP_ACTION = "demo.finance_step"`
  - `DEMO_FINANCE_OWNER` — Actor "demo-owner", role owner.
- Types: `DemoCalendar`, `DemoShipmentPlan`, `DemoWarehouseResult`, `DemoInvoiceDocs`, `DemoFinanceSeedResult`.
- Fixture module: `demoCarrierInvoiceCsv(rows, {total?, currency?})`, `demoInvoiceRowsTotal`, `DEMO_INVOICE_PROFILE` (a copy of WP5 `DEMO_SAMPLE_PROFILE`), `DEMO_INVOICE_HEADER_ROW = 3`, `DEMO_INVOICE_NUMBER_PREFIX = "DEMO-НП-"`, `DEMO_INVOICE_ACCOUNT = "DEMO-CLIENT-001"`.

## Seed order (`seedDemoFinanceDetailed`)
1. Store currency EUR (only where null). `saveFinanceSettings` with the owner shipping table AU/CA/DE/FR/GB/PL/US.
2. `seedDemoRates`.
3. Order properties: discounted unit price, subtotal/total for discounted orders, the `shopify_test` flag, financial status.
4. History shipments by direct insert:
   - test carrier, deterministic ids, waybills `TEST0000000NNN`;
   - handed over on placed date + 1 day; delivered after a per-country number of days, or exception `TEST-RETURN`;
   - tracking events; carrier estimate via `recordCarrierEstimate`.
5. Shopify-shaped facts `source = demo`: sales, transactions, refunds and refund lines, disputes, plus `order_shopify_finance` with a complete snapshot and the pure `reconcileOrder`.
6. **Costing phase, once** (audit marker `demo.finance_step {step:"costing"}`):
   - warehouse scenarios through stage-5 services: EUR batch create→start→receive→close, consumes via `applyMovements` with `inventoryKeys`, customer return, defect then repair;
   - opening absorption, so final balances stay unchanged;
   - manual costs "base", then `rebuildOrderFinanceForDemo`, then `rebuildValuationForDemo`;
   - tire and lantern costs, valid from the start of M2;
   - `updateBatchCosts`: EUR batch price changed after 40 % of it was sold.
7. `saveFeeRule` ×3.
8. `createPartner` A and B.
9. `createPayout` for A, paid in M1.
10. Full refund of the paid #0980 after the payout, then `syncOrderFinanceMany` for that order.
11. `saveOrderChargeback` for #0984 (lost dispute).
12. Carrier invoice: 3 documents through WP5 `checkImport` → `saveImport`. operationId is `financeDemoUuid("invoice:<key>")`.
13. `createExpense`: ads M3–M1, Shopify plan, bank fee, services, single tax, M2 packaging total, partner B fixed fee, PayPal sums for `payment_fees` and `platform_fees` (cover the fee forecasts).
14. `createFxConversion`: EUR → UAH, 20 days ago, 1.5 % below the demo rate.
15. **NEW in this round:** `syncOrderFinanceMany` over all demo orders.
16. `confirmMonthItems(M2)`: advertising / payment_fees / platform_fees / rent_services / taxes_company / other_expenses / packaging_total_accounted = "entered"; salaries = "none_this_month".
17. Audit marker `demo.finance_seeded`.

Every step is idempotent (operationIds, deterministic ids, ON CONFLICT handling). If the seed fails before the final marker, the next start re-runs the steps. Tested: the numbers come out the same.

## Tables written
`stores`, `settings` (finance), `fx_rates`, `orders` and `order_line_items` (properties above), `shipments`, `tracking_events`, `shipment_events`, carrier estimates, `order_sales`, `order_transactions`, `order_refunds`, `order_refund_lines`, `order_disputes`, `order_shopify_finance`, `production_batches` and lines, `inventory_movements` and balances (stage-5 services only), `stock_item_costs`, `finance_fee_rules`, partners and their codes, rates and attributions (WP7), `partner_payouts`, `carrier_invoices` and lines, `finance_discrepancies` (WP5), `finance_expenses` and allocations, `fx_conversions`, `finance_periods` (checklist), `finance_entries` (services only), `order_finance` and forecasts (WP4), `audit_log` markers.

`resetDemoData` removes all of it. Tested with sentinels and a full fingerprint.

## What later packages must call
**WP11b (S4)** — add the M2 close as the last idempotent step: after step 16 and before the `demo.finance_seeded` audit.
- Guard: `(await loadPeriodRow(db, cal.m2))?.status !== "closed"`.
- Call: `closeMonth(ownerCtx(ctx), { month: cal.m2 })`. `ownerCtx` is a helper inside the file; `closeMonth` is in `finance/periods/periods.server.ts` and throws `alreadyClosed` if the month is already closed.
- Then add one manual snapshot (`core/snapshots.server.ts` `saveReportSnapshot`).
- Data is ready: on the M2 page every blocking item is done, every ☐ is confirmed, and «Закрити місяць» is enabled. Verified in the UI and by a test, including a seed run 3 days before the month end.
- M2 has 4 open discrepancies, shown as warnings: `possible_double_billing` (critical by severity, intentional per §19 п. 9), `amount_vs_forecast` (#0983), `weight_mismatch` (#0986), `unmatched_waybill`. They do not block closing.
- Also remove the `source: "demo"` cast once WP2 widens the type (request 1).

**WP10 / WP12b** — no new pages or data-testids. Stable anchors:
- Partners «Демо-партнер А» (PART10, 10 %, hold 30 days, balance negative after the refund) and «Блогер-демо Б» (maxride + MAX15, 8 %, 4 orders, fixed fee 1 500,00 UAH).
- Invoices `DEMO-НП-<M3 yyyy-mm>` (with lines) and `DEMO-НП-<M2 yyyy-mm>` (total only), plus «Специфікація № DEMO-НП-<M2>».
- Unmatched waybill `TEST9999999999`. Duty line «Мито й податки (DDP)» on #0985.
- Expenses «(демо) Реклама Meta» / «(демо) Реклама Google», «Єдиний податок (демо)», «(демо) Пакувальні матеріали — загальна сума за місяць».
- Batch «(демо) Сумка Mini — пробна партія в EUR».
- Gateways «Shopify Payments (демо)», «PayPal (демо)», «Банківський переказ (демо)».
- M2 URL: `/demo/finance/periods?month=<M2>`. M1 page: «Закрити не можна».
- Staff gets 403 on `/demo/finance/orders`.

## Decisions and deviations
The full list is in §21.5 of the design doc. Key points:
1. Under Vitest the finance seed runs only with `OT_DEMO_FINANCE_SEED=1`. The `tests/stage6/demo` helpers set it. Other packages seed their own rates and facts.
2. Tire and lantern manual costs start on the first day of M2. Lantern stock stays without a cost («Немає даних»); open orders show the pool-average forecast.
3. Only #0995 (2 of 5 EUR-batch bags) and the test order #0989 consume stock. Other history orders use the stdcogs level-2 cost. Opening absorbs the consumes.
4. The EUR batch is a new demo batch and is also the "price changed after 40 % sold" batch.
5. Added a PayPal platform-fee period sum and an M2 packaging-total expense, so M2 can be complete.
6. Facts are direct `source = demo` rows.
7. The invoice has 3 documents. A waybill goes on an invoice if it was handed over ≥ 30 days ago or before M1 (handles a short February).
8. Manual cost `source: "demo"` is passed with a type cast.
9. **New this round:** the full order re-sync moved to the end. A mutation run showed the seeded state was not a fixpoint: #1003's shipping forecast stayed on the owner table after the invoice import had produced a country average. With the move, the new seed equals the old seed plus a re-sync (verified). A new test, "re-syncing every order changes no numbers", guards this.
10. Stage-5 test files are unchanged; they keep testing the stage-5-only demo. With the finance seed forced on, 16 of 32 fail for expected reasons:
    - production stats +5 good units and +1 batch;
    - planned-date text «з 3»;
    - grips unit cost 102.13 instead of 107.63;
    - extra history movements;
    - a foreign-key error when the test deletes history orders that now have consumes.
    Stage-5 behaviour with the finance seed on is covered by `stage5-and-dates.test.ts`: identical balances, reservations, statuses, alerts, packing queue, tracking and pushes.

## Test results
- `tests/stage6/demo`, PGlite: 5 files, **58/58 passed**.
- `tests/stage6/demo`, PostgreSQL 16 (`TEST_DATABASE_URL`): 5 files, **58/58 passed**.
- `tests/stage6/core` + the 3 stage-5 seed/demo files, PGlite: 419 passed, **1 failed**, 5 skipped.
  - The failure is `hooks-jobs.test.ts` «still-stub modules …»: `buildReportData` now resolves because WP8 implemented it. Not caused by WP11. The `seedDemoFinance` assertion in that test passes.
  - Earlier full run in this session, `tests/stage5` + `tests/stage6/core`: 1108 passed, the same 1 failure, 14 skipped.
- `npx tsc --noEmit`: 0 errors. Access scanner (in core): passed.
- Build (`flock … npm run build`): OK in 31 s.

## Mutation checks
Each file was restored afterwards and the SHA-256 checked.
- **Killed:**
  - M1 no M2 costs
  - M2 no opening absorption
  - M3 invoice cut-off 30 days only
  - M4 discount rounded with floor
  - M5 Shopify Payments fee without the fixed part
  - M6 no PayPal sums
  - M7 no month confirmations
  - M8 tax not split
  - M9 GBP presentment = EUR
  - M10 no refund after payout
  - M11 no batch price change
  - M12 seed always on
  - M13 no shipping sale
  - M14 no costing marker
  - M16 DDP → DAP
  - M17 / M17b no packaging-total expense: the suite fails because `confirmMonthItems` refuses, so `beforeAll` throws and all tests are skipped; exit code is non-zero.
- **Survived:** M15 (drop the mid-seed full re-sync). This led to the fixpoint finding above. After the fix, M15b (drop the final re-sync) is killed by the new test.

## Performance (built demo, fresh temp data dir, load average ~8 from parallel work)
- Start → ready: **14.2 s**, vs 4.1 s stage-5-only (finance switched off via `VITEST=1`). In Vitest the finance seed takes ~9.6 s. Biggest steps: `rebuildOrderFinanceForDemo` 2.1 s, final re-sync 2.2 s, fee rules 1.0 s.
- Peak RSS with this environment's `NODE_OPTIONS=--max-old-space-size=8192`: **630–642 MB**, vs 440 MB stage-5-only.
  - This is V8 garbage collection being lazy, not memory the seed keeps: heapUsed goes 81 → 203 MB and back to 84 after GC; PGlite WASM stays flat at ~253 MB.
- With a capped heap (the seed completes in both):

| Heap cap | Full demo peak RSS | Stage-5-only peak RSS |
|---|---|---|
| `--max-old-space-size=256` | 495 MB | 442 MB |
| `--max-old-space-size=160` | 453 MB | 434 MB |

- `/healthz` waits for the seed (it awaits the demo runtime).

## Known limitations
- No closed month and no snapshots yet (S4).
- On Render free (512 MB, slow CPU) memory depends on the V8 heap cap, and the first start / health check takes longer. Nothing was verified on Render.
- Seed warnings `costing.cost_state_out_of_sync` (13 log lines) appear during the seed. The stage-5-only seed logs 9 of them too. After the valuation rebuild no such discrepancy is open (tested).
- Shopify, NBU, Nova Post and every other external system were not touched. All data is fictional.

## Requests (files I don't own)
1. **WP2**, `app/modules/costing/manual-costs.server.ts`: add `"demo"` to the `SaveManualCostInput["source"]` union. The value already exists in `STOCK_ITEM_COST_SOURCES`.
2. **Core**, `tests/stage6/core/hooks-jobs.test.ts` «still-stub modules»: `buildReportData` is no longer a stub (WP8). `seedDemoFinance` is a gated no-op in Vitest. Rename the test and update its expectations.
3. **Owner of `app/modules/finance-import/sample.server.ts` (WP5)**: per §19 п. 9 the owner sample still lacks a duplicate row, a cancelled waybill, a `2,0451E+13` cell and a credit note.
4. **WP12b**, `scripts/e2e-stage5.mjs`: with the finance demo on, update these expectations:
   - production stats: +1 batch, +5 good units;
   - planned-date text «з 3»;
   - grips unit cost 102.13;
   - inventory value KPI and the «value missing» count (valuation is rebuilt from manual costs; lantern stock has no cost);
   - extra history movements.
5. **Owner / infra**, `render.yaml`: consider `NODE_OPTIONS=--max-old-space-size=192` (measured peak 453–495 MB), and check the health-check timeout on the first start.
6. **WP11b**: the M2 close step described above.