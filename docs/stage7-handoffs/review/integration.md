# Hand-off: integrator after the stage-7 final review

All checks are green. No shared or doc findings were assigned to me. I applied every small, safe REQUEST from both fixers. Nothing is committed and git state is untouched (HEAD a0554b3). There is no `tests/_review-*` directory and no demo server was started.

## A. Fixer requests: what was applied (no git operations)

**Code (each fix has a regression test and a mutation check)**

1. **bulk R2.** File: `app/modules/commands/queries/bulk-candidates.server.ts`.
   - For `waybills.create`, the `ot_bulk_candidates` link is now built with `waybillScopeFilter(filter)`.
   - The numbers in the answer still use the explicit filter. The `orders.revalidate` link keeps the explicit filter (`status=paid`).
2. **endpoint_commands №5 / bulk R2 (optional; I did it for consistency).** File: `app/modules/commands/queries/orders.server.ts`.
   - In `ordersLinks`, the `noWaybill` link to `/bulk/waybills.create` now uses `waybillScopeFilter(bulkFilterOf(input))`, plus an import from `bulk-operations/candidates.server`.
3. **New test** `tests/stage7/commands/paid-waybills-link.test.ts` (3 tests). It goes through `executeCommand` on the demo seed:
   - `status=paid`: answer gives `ready 0`, `blocked == matched`.
   - Links are exactly `["app://app/bulk/waybills.create", "app://app/bulk/orders.revalidate?status=paid"]`.
   - Then preview, confirm and process the revalidation. Following the waybill link afterwards gives `ready` equal to the no-status `ready` (greater than 0).
   - `status:[paid,awaiting_review], country DE` gives `?country=DE`; `packed` gives `?status=packed`; the revalidate link keeps `status=paid`.
   - `ot_orders_find {noWaybill, status:[paid], country:DE}` gives a link with no `status`.

   This is my own regression test. The verifier's repro (`scratchpad/review/bulk-cc/paid-flow.test.ts`) asserts the old dead end, so I did not copy it as-is.

   Mutation checks (each file restored and checked with `sha256sum -c`):

   | Mutation | Result |
   |---|---|
   | `linkFilter = filter` | tests 1 and 2 fail |
   | drop `waybillScopeFilter` in `ordersLinks` | test 3 fails |

**Catalog and extension text (bulk R1, R3; endpoint_commands №2)**

4. **bulk R1.** File: `app/modules/commands/catalog.ts`. The `ot_operation_status` description is replaced with the requested text (479 ASCII characters).
5. **bulk R3.** File: `catalog.ts`.
   - New `STATUS_FILTER_FIELD`. The `BULK_FILTER_SHAPE.status` description now carries the requested 188-character hint.
   - **My deviation:** new `printFilterValue`. The `packing_slip_create` and `invoice_create` intents keep the plain description "Order status codes (any of)." Reason: a hint about waybills would be noise on the print intents.
   - So the hint appears in `ot_bulk_candidates`, `ot_bulk_stage_filter` and `shipment_create.schema.json`.
6. **`extensions/ot-sidekick-data/instructions.md`** (4,941 of 5,500 characters, ASCII):
   - Item 1: the filter example is now "(country, order numbers, dates)", plus the requested "paid orders → no status, offer the `orders.revalidate` link first" text.
   - "Common questions": `noWaybill: true` now says "only orders not yet handed to the carrier; shipped, delivered and cancelled orders are excluded".
7. Ran `npm run sidekick:tools`. Regenerated: `extensions/ot-sidekick-data/tools.json`, `extensions/ot-sidekick-actions/tools.json`, `extensions/ot-sidekick-actions/shipment_create.schema.json`. The print intent schemas are unchanged in the end. No `uid` lines.

**Not applied (left open, listed in design §15.2)**
- endpoint_commands №4: share the `PRE_HANDOVER_STATUSES` / `DEFAULT_SCOPE_STATUSES["orders.resync"]` constant via `app/domain/`.
- Aligning stage-4 `find_orders` with the narrower "no waybill" meaning. This is the lead's decision.

## B. Checks (exact counts)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | 0 errors (run again after the last code change) |
| `flock /tmp/stage6-build.lock npm run build` | exit 0. Only the known dynamic/static import warnings (M7-19). Demo DB template built. |
| `npm run sidekick:tools -- --check` | up to date (8 files) |
| PGlite: `tests/stage7 tests/pages tests/i18n` + access-scanner + 2 readiness-docs tests | **77 files passed + 2 skipped (79); 734 tests passed + 21 skipped (755)** |
| PostgreSQL: `tests/stage7 tests/pages` | **71 files, 700 of 700 passed** (`products.test.ts` was not flaky this time) |
| Re-run after the doc edits: `tests/stage7/extensions` + `catalog-limits` + 2 readiness-docs tests | 4 files, 56 of 56 passed. Doc tests alone: 34 of 34 passed. |
| `tests/stage4/assistant-tools.test.ts` (PGlite, sanity check for `find_orders`; no stage-4 file changed) | 22 of 22 passed |

- No earlier-stage module was modified. `orders.server.ts` only imports `VALIDATABLE_STATUSES` and `PACKING_QUEUE_STATUSES`.
- E2E was not re-run by me. My changes touch only Sidekick answers and descriptions, not the pages. The bulk fixer's run on the final page code was 21/21 steps and 360 checks.
- Logs are in `<scratchpad>/review/integrator/` (`build.log`, `pglite.log`, `pg.log`).

## C. Docs changed (Ukrainian, file style kept)

**`docs/stage7-design.md`**
- §5.1:
  - row 1 (source: `noWaybill` narrowed to `PRE_HANDOVER_STATUSES`);
  - row 4 (waybill link without default-scope statuses; budget corrected from 12 to 14, matching the catalog);
  - row 6 (input "operationId, any state, or kind / no input = latest CONFIRMED");
  - special rule for `ot_bulk_candidates` (link scope).
- §5.2: rows «для оплачених» (no status filter, revalidate first) and «Замовлення без накладних».
- §7.3: new paragraph on the full visible list, «Не включати» / «Повернути», and the 50-exclusion limit.
- §7.6: "latest" means the newest confirmed operation; `?operation=` only for a confirmed one.
- §15: new row "Фінальний огляд (виправлення)" with file ownership for both fixers and the integrator.
- §15.1: new rows for `catalog.ts`, `bulk-candidates.server.ts`, `orders.server.ts` and `instructions.md`.
- §15.2: the open items above.
- §18:
  - Added *(Далі: …)* notes on S7-0 item 7 and I-A item 6.
  - New block «02.12.2026, фінальний огляд» with 8 items: endpoint_commands №1; bulk 1–4 (as items 2–5); integrator items 6–8 (link scope with the deliberate number/link difference, catalog and instructions texts plus `printFilterValue`, budget 12 → 14).
- §17: unchanged. No fix resolved or changed an unknown.

**`docs/stage7-minor-findings.md`**
- Header now says the state is **after** the final review.
- New section 7 with rows **M7-34 … M7-59**:
  - Merged duplicates: "#" in non-numeric order numbers (bulk + commands) is M7-40; wrong help-article labels (commands + ux) is M7-51.
  - M7-38 ("list they cannot see") is marked **Виправлено** (bulk №4).
  - M7-35 is marked partly fixed: the confirmed list now comes from the preview, but the counts and blocked list still come from the loader.
  - Downgraded findings: M7-52 (no revalidate forecast), M7-53 (`production` ignores `period`), M7-59 (guide button 2.6 №9).

**`docs/sidekick-readiness.md`**: rows for `ot_bulk_candidates` (link scope) and `ot_operation_status` (latest confirmed, `null`).

**`docs/stage7-testing.md`**
- "Verified" section: E2E 21 steps / 360 checks, plus a final-review line.
- 1.1: `?status=paid` shows the explanation and a link without the status.
- 1.2 step 2: the full list (13) → «Не включати» gives (12) → «Повернути» gives 13.
- 1.2 step 4: «Створити накладні для перевірених».
- 2.6 row 1 expectation extended. New rows 11 («для всіх оплачених») and 12 (latest bulk operation).

## Open items and decisions for the lead
1. **Deliberate deviation (§18 item 6):** for `status=paid`, the `/bulk/waybills.create` link from `ot_bulk_candidates` / `ot_orders_find` shows a wider set (the default scope) than the numbers in the answer. Confirm this is acceptable.
2. **Optional:** move the shared pre-handover status constant to `app/domain/`, and decide whether to align `find_orders` (§15.2).
3. **Guide errors listed only, as instructed:** M7-58 (staff refusal text, carrier text) and M7-59 («Скасувати накладну» should be «Скасувати й виправити дані»). These are small text fixes the lead may want before the owner's test run.
4. Not mine to edit: `CLAUDE.md`, `ROADMAP.md`, `DEVELOPMENT_CHECKPOINT.md`. They need the new test counts and the M7-59 range.

## Files I changed
- `app/modules/commands/catalog.ts`
- `app/modules/commands/queries/bulk-candidates.server.ts`
- `app/modules/commands/queries/orders.server.ts`
- `extensions/ot-sidekick-data/instructions.md`
- Generated: `extensions/ot-sidekick-data/tools.json`, `extensions/ot-sidekick-actions/tools.json`, `extensions/ot-sidekick-actions/shipment_create.schema.json`
- New: `tests/stage7/commands/paid-waybills-link.test.ts`
- `docs/stage7-design.md`
- `docs/stage7-minor-findings.md`
- `docs/sidekick-readiness.md`
- `docs/stage7-testing.md`

The fixers' own changed files are unchanged by me. They are: the bulk-operations modules, the bulk and operation-status pages, i18n, `scripts/e2e-stage7.mjs`, `tests/stage7/commands/queries.test.ts`, and the 3 new bulk tests.