# S1 — інженер B: правила 3 і 10 (доставка за накладними, позначки власника) (англ.)

ENGINEER B — rules 3 and 10 (per-waybill shipping, owner marks): DONE. I made no git commits and did not change the tree or history with git. I touched no external systems.

## What was wrong
- **Rule 3 (WP6).** `allocationCandidates`/`sourceFactExists` worked per ORDER.
  - Any matched charge line removed the order from every carrier sum.
  - The generic "posted entry of the same category" check also excluded it, through its `inv:` entries.
  - The same-category exclusion ignored the carrier.
  - Shipping weights came from `order_finance_forecasts`: one row per currency for the whole component, with no waybill or carrier.
- **Rule 3 (WP4).** Shipping coverage was a single flag for the whole component. An order with an invoiced and an uninvoiced waybill therefore counted the uninvoiced waybill's forecast in «≈», while the carrier's period sum, which contains that cost, was spread over other orders. That is a double count.
- **Stale shares.** Once an order was a candidate per waybill, nothing marked its share stale when one covered waybill got (or lost) an invoice line. The order stayed a candidate through the other waybill, but its share had been computed with the old set of waybills.
- **Rule 10.** Owner marks «Платить отримувач» / «Без витрат на доставку» and orders with no shippable lines were still candidates. They kept shares under revenue weights or when the mark was set after allocation.
- **Predicate mismatch.** WP4 treated a 0.00 line as a fact; WP6 did not.

## Changes (files)
- **NEW `app/modules/order-finance/waybill-coverage.ts`** (pure, the single predicate for WP4 and WP6):
  - `isWaybillCostFact`: the line is active, its document is posting, it is matched, the type is not duty, R2 or credit, amount > 0, the currency is supported, and it references a waybill.
  - `invoicedWaybillKeys`, `uninvoicedCostWaybills`.
  - `periodSumWaybills`: an owner mark or no shippable lines gives `[]`; otherwise the uninvoiced, non-Recipient waybills of carrier X.
  - Helpers: `needsShipping`, `isRecipientPayer`, `waybillCoverKey`, `snapshotText`, `orderDestinationCountry`.
- **`app/modules/order-finance/components.ts`**: `shippingComponent` now works per waybill.
  - `WaybillForecastInput` gains `carrierCode` and `covering`.
  - Each waybill has exactly one source: invoice, share, awaiting, or its own forecast.
  - A shared waybill's forecast never counts. Any awaiting waybill makes the component `missing awaiting_reallocation`.
  - All waybills invoiced or shared → `actual` (basis `allocated` if there is a share, else `invoice`). Otherwise `partial` / `forecast` / `missing`.
  - Open orders: invoice amounts and uncovered forecasts count; shares do not.
- **`app/modules/order-finance/sync.server.ts`**:
  - `hasActual` now comes from the shared predicate.
  - Covering is mapped per waybill by carrier; `staleShare` stays at component level.
  - Uses the shared `needsShipping` and destination helpers, and passes `now` to `coveringStatusForOrder`.
- **`app/modules/order-finance/facts.server.ts`**: uses the shared `snapshotText`.
- **`app/modules/expenses/allocation.server.ts`**:
  - Shipping candidates: an SQL prefilter (created shipment or external waybill of carrier X), then the TS `periodSumWaybills` over loaded facts (`shippingCoverFactsOf`).
  - `invoice_line` entries no longer exclude the whole order.
  - The same-category exclusion is per carrier.
  - Weights come from `shippingWeightLines`, uninvoiced waybills only: frozen snapshot for recognized orders, `shippingForecastChain` for open ones (same function and rate mode as WP4).
  - New `allocationRowId`: a deterministic uuid-v5 built from sha256 of expense, version, order and the sorted keys of the covered waybills.
  - New `insertAllocationRows`, now the only place allocation rows are inserted.
  - `sameAllocation` also compares the covered set, so a set change with identical amounts still writes a new version.
  - `coveringStatusForOrder` returns `stale_share` when the stored fingerprint differs from the current set.
- **`app/modules/expenses/expenses.server.ts`, `reallocation.server.ts`**: use `insertAllocationRows` and pass `now`.

## Behaviour now (exact)
- An order with an invoiced waybill W and an uninvoiced waybill V of carrier X:
  - is a candidate of X's sum, with weight forecast(V) only;
  - shipping is `actual`/`allocated`: invoice(W) + share(V), with no counted forecast.
- With no sum: `partial`, and «≈» is forecast(V) only.
- Invoicing, voiding or rematching W, or adding or cancelling a waybill, after allocation → `stale_share` → reallocation is enqueued (WP5 already syncs).
- A mark set after allocation → stale, and the job is enqueued in the same action. Order of operations: FINO → `order_finance` FOR UPDATE → sync → enqueue last.
- After the job the marked order has no share and Σ equals the sum exactly. Clearing the mark → awaiting → the share comes back.
- Closed month: the job ends `month_closed` and the component stays `awaiting_reallocation` until reopen + recalculation.

## Tests (all new regression tests mutation-checked)
**New:**
- `tests/stage6/order-finance/waybill-coverage-pure.test.ts` (11 tests)
- `tests/stage6/order-finance/shipping-waybills-db.test.ts` (6): same carrier with and without a sum; sum after the invoice (436.62/563.38); new waybill after allocation (402.20/197.80); set change with unchanged amounts (new version); two carriers with per-carrier exclusion; carrier-2 share plus carrier-1 forecast.
- `tests/stage6/expenses/shipping-marks-db.test.ts` (3): revenue weights with all-zero forecasts, mark and no-shippable-lines excluded (300/300); mark after allocation → stale → job (N 1000.00) → clear → 600/400; closed month.
- `tests/stage6/expenses/shipping-marks-concurrency-pg.test.ts`: 4 rounds of set/clear mark ∥ job — no deadlock, exact sums.

**Moved and updated:** `tests/stage6/import/shipping-source-rules-db.test.ts` is deleted (it is in A's directory, but the file was assigned to me) and replaced by `tests/stage6/shipping/shipping-source-rules-db.test.ts`. It now covers: rule 10 excluded; 603.96/396.04; invoice → stale with multi still a candidate; job → 436.62/563.38 with Факт = inv −305 + alloc −436.62 and nothing counted in «≈»; void → 603.96/396.04.

**Fixture changes (fixed in the fixture, not the code):**
- `coverage-db.test.ts`: the invoice-line fixture now references the waybill (a line without a waybill does not pay a waybill).
- `expenses/helpers.ts`: comment only.

**Mutations** (each applied alone, restored, sha256 verified). All 12 killed — failed tests out of 25:

| # | Mutation | Failed |
|---|---|---|
| M1 | rule-10 mark exclusion removed | 8 (also kills the PG concurrency test) |
| M2 | no-shippable-lines exclusion removed | 2 |
| M3 | order-level invoicing (old CI2 rule) | 6 |
| M4 | fingerprint not in id | 4 |
| M5 | exclusion not per carrier | 1 |
| M6 | shared waybill's forecast counted | 13 |
| M7 | WP4 covering not per carrier | 1 |
| M8 | 0.00 line counted as fact | 2 |
| M9 | `sameAllocation` ignores the set | 1 |
| M10 | stale check ignores the fingerprint | 4 |
| M11 | weights include invoiced waybills | 5 |
| M12 | posted `inv:` entry excludes the order | 5 |

## Targeted results
- `tsc`: 0 errors.
- PGlite (expenses, order-finance, shipping, import, reference, core): 57 files passed, 4 skipped; 851 tests passed, 16 skipped.
- PostgreSQL (expenses, order-finance, shipping): 35 files, 292 tests, all passed.
- I did not run the full suite or the build, as instructed.

## Reference model
In `tests/stage6/reference/model/order-posting.ts`, `actualWaybills` now requires amount > 0 (the §10.3 shared predicate), with a hand computation in a comment. All reference and golden parity tests pass.

## Docs (`docs/stage6-design.md`)
- **§10.3:** weights bullet; «Факт джерела» bullet; stale-share bullet; the old «Обмеження (WP5)» bullet replaced by three new bullets: per-waybill shipping, share fingerprint, and rule 10.
- **§20.2:** test rows; path of the moved test.
- **§20.3:** row for the PG concurrency test.
- **§21.5:** appended «Виправлення після раунду 3 (правила 3 і 10)»; the historical WP5 item 10 is annotated with the new test path.

## Notes / limitations
- Allocation rows created before this change have random ids, so a shipping share is treated as stale once and reallocated. No such shipping sums exist (production is not live; the demo has none).
- Weights for open orders use the live chain at the calculation date (same function as WP4). Drift in that forecast does not, by itself, mark shares stale; only a change in the covered set does.
- Not changed, outside these rules: the reference model counts Recipient-paid waybills as pending, while WP4 excludes them.
- A matched line with no waybill (storage, or a cancelled waybill's cost accepted as an order expense) is a separate order cost: it does not pay any active waybill.

## CORE REQUESTS
None. The new exports in `allocation.server` are in a module already in `INTERNAL_ONLY_MODULES`, `waybill-coverage.ts` is pure, and no WP5 change was needed. The one action needed in A's area: please do not restore `tests/stage6/import/shipping-source-rules-db.test.ts` — it was moved to `tests/stage6/shipping/`.
