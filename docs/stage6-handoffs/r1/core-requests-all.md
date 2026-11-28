===== WP0-UI-fix.md
## CORE REQUESTS
1. **(Still open) Register `financeUi`:**
   - In `app/i18n/index.ts`, import `financeUiMessages` from `~/components/finance/i18n` and add it to `MESSAGE_MODULES`.
   - Add `"financeUi"` to `STRICT_MODULES` in `tests/i18n/completeness.test.ts`.
   - Alternatively, move the object to `app/i18n/messages/finance-ui.ts`. The components need no edit either way.
2. Optional:
   - add my extra props to `contracts.ts` as optional fields;
   - make `finance.coverage.orders|waybills` plural-aware;
   - add `ChartBucket.axisLabel?: string` so pages can pass short axis labels (e.g. «Т47») while keeping the full label for the table and tooltip.

===== WP1-fix.md
## CORE REQUESTS
1. **`tests/stage6/core/settings-routes.test.ts`** (unchanged from the last report). It still expects stub behaviour from implemented pages and now fails on finance-expenses first.
   - Use `toMatchObject({ demo: true })` instead of `toEqual`.
   - Assert `finance.error.notImplemented` only for pages that are still stubs.
   - For finance-rates, an owner POST without an intent returns `{ ok: false, error: "error.generic", … }`.
2. **New: `app/modules/finance/core/contracts.ts`:**
   - Add to `INTERNAL_POSTING_FUNCTIONS`:

     ```
     repriceConversions: "~/modules/fx/conversions-internal.server",
     conversionsNeedingRate: "~/modules/fx/conversions-internal.server",
     storeOfficialRates: "~/modules/fx/rates-store.server",
     rateChangeImpact: "~/modules/fx/impact.server",
     ```

   - Add to `INTERNAL_ONLY_MODULES`: `"~/modules/fx/conversions-internal.server"`, `"~/modules/fx/rates-store.server"`, `"~/modules/fx/impact.server"`.
   - Optional: also `runFxFetch` and `runFxBackfill` → `"~/modules/fx/nbu-fetch.server"`, as a mixed module (not internal-only, because the page imports `requestNbuFetch` and others from it).
   - All of these are defined as `export async function` in exactly those files. `queries.server` and `manual-rates.server` import `impact.server`; neither is a guarded surface.
3. **Integration round for the other WP0 core tests:** `hooks-jobs` ×2, `demo-reset` ×2, `services` ×1 and `settings-routes` (returns) ×1 break on real WP2 costing and the demo finance data. None is caused by WP1.
4. **Optional:**
   - Format `finance.error.monthClosed {month}` centrally in `app/i18n/localize.ts`.
   - Document in §5.3 / §14.5 the fx_rate change-log entityId `<CUR>:<date>`, the dedupe key `fx_rate_conflict:nbu:<CUR>:<date>`, the `fx-rate:<CUR>:<date>` lock, and the Δ definition in deviation 4.

===== WP12a-fix.md
### CORE REQUESTS
None.

===== WP2-fix.md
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

===== WP3-fix.md
## CORE REQUESTS
1. **Optional:** shared i18n keys in `app/i18n/messages/finance.ts`, otherwise WP4 adds them in `finance-orders.ts`:
   - `finance.reconciliation.check.{RC1..RC5,sale,fee}`
   - `finance.reconciliation.status.{ok,mismatch,unknown,not_applicable}`
   - `finance.reconciliation.reason.*` (the `CHECK_REASONS` codes)
   - `finance.factsStatus.{complete,damaged,unsupported_currency,not_read,truncated,incomplete,none}`
   - `finance.unreadableReason.{older_than_read_window,later_change_unreadable}`
2. **Required for F8, extended this round.** In `app/modules/finance/core/contracts.ts`:
   - **`INTERNAL_ONLY_MODULES`**, add:
     - `~/modules/finance-sync/facts.server`
     - `~/modules/finance-sync/sync-order.server`
     - `~/modules/finance-sync/scheduled.server`
     - optionally `~/modules/finance-sync/jobs.server`
   - **`INTERNAL_POSTING_FUNCTIONS`**, add:
     - `writeOrderFinanceFacts` and `markOrderUnreadable` → `~/modules/finance-sync/facts.server`
     - `runFinanceOrderSync` → `~/modules/finance-sync/sync-order.server`
     - `runFinanceBackfill` → `~/modules/finance-sync/scheduled.server`
   - Each function is defined in exactly that module.
   - `facts-view.server.ts`, `backfill-status.server.ts`, `read-window.server.ts`, `schedule.server.ts` and the pure modules stay importable from pages.
   - The current importers of these modules are `jobs.server.ts`, `scheduled.server.ts` and tests only.

===== WP6-fix.md
## CORE REQUESTS (exact changes to frozen files)
1. `app/modules/finance/core/contracts.ts`:
   - add to `INTERNAL_POSTING_FUNCTIONS`: `syncExpenseEntries: "~/modules/expenses/posting.server"` and `syncOrderExpenseEntries: "~/modules/expenses/posting.server"`;
   - add to `INTERNAL_ONLY_MODULES`: `"~/modules/expenses/posting.server"` and `"~/modules/expenses/allocation.server"`.
2. `tests/stage6/core/settings-routes.test.ts` "owner → 200": accept implemented pages (200 / non-403) instead of requiring `{demo:true}` and `notImplemented`. It still fails for finance-expenses, finance-periods, finance-costs and finance-rates.
3. `app/domain/finance.ts`: add `"awaiting_reallocation"` to `MISSING_REASONS`, with uk/en labels in `app/i18n/messages/finance.ts`, so WP4 can name the I16 state.
4. Optional: a finance job (`finance/jobs.ts`) `expense_reallocate`, which WP4 would enqueue on `awaiting_reallocation`. It would run the reallocation in its own transaction.
5. Optional, §14.5: list the `alloc:<expenseId>:<orderId>:v<n>` key (source_type allocation, source_id = expenseId) and note that `finance_expenses.version` is the posting version.

===== WP7-fix.md
## CORE REQUESTS
1. In `contracts.ts`: add `syncPartnerCommission: "~/modules/partners/sync.server"` to `INTERNAL_POSTING_FUNCTIONS` and the module to `INTERNAL_ONLY_MODULES`.
2. In `tests/stage6/core/settings-routes.test.ts`, test "owner → 200": drop the stub `{demo:true}` assertions for implemented pages (finance-partners, finance-partner, finance-expenses, rates, costs). The partner card needs a real `:partnerId`.
3. Optional: add a MISSING_REASONS value `dispute_amount_unknown`, with labels. Today it maps to `awaiting_shopify` plus `dispute_open`.
4. Optional:
   - add `partner_codes.deactivated_at` and partner status history, for exact usability checks by order time;
   - add a partial unique index on `lower(display_name)` where `status <> 'archived'`.
5. Design text: §14.5 should list the `pc:…:g<n>` and `:rev` keys; §9.4 should say exclusion uses an F2 reversal, not a cancellation; the payout memo sign is +.

===== WP9-fix.md
## CORE REQUESTS
1. **tests/stage6/core/settings-routes.test.ts (WP0), unchanged from round 1.** The block `it("returns: orders.view; amounts are null (never an empty object) — and nothing financial reaches staff", …)` (around line 265) still asserts the stub (`toEqual({ amounts: null })`). Replace it with the block below. I checked it passes against the current code by running a scratch copy of the file, which I then deleted.
```ts
  it("returns: orders.view; amounts are null (never an empty object) — and nothing financial reaches staff", async () => {
    const list = (await import("~/pages/returns.tsx")) as PageModule;
    const noOrders = makeActor({ id: "no-orders", displayName: "N", role: "staff", overrides: { revoke: ["orders.view"] } });
    for (const url of ["http://localhost/demo/returns", "http://localhost/demo/returns?tab=stats"]) {
      setContext(STAFF);
      const data = (await list.loader(args(url))) as { amounts: unknown };
      expect(data.amounts).toBeNull();
      expect(JSON.stringify(data)).not.toMatch(/(profit|прибут|cogs|собіварт|margin|rentab|рентаб|revenue|оборот|turnover)/i);
      setContext(noOrders);
      expect(await statusOf(list.loader(args(url)))).toBe(403);
    }
    const detail = (await import("~/pages/return-detail.tsx")) as PageModule;
    const id = "00000000-0000-4000-8000-000000000000";
    const dArgs = { ...args(`http://localhost/demo/returns/${id}`), params: { returnId: id } };
    setContext(STAFF);
    expect(await statusOf(detail.loader(dArgs))).toBe(404);
    setContext(noOrders);
    expect(await statusOf(detail.loader(dArgs))).toBe(403);
  });
```
2. **New, schema plus WP3: keep the per-restock-type split of merged refund lines.**
   - Add `order_refund_lines.restock_quantities jsonb null` in the next migration (e.g. 0013). It is a map restockType → quantity, filled by WP3 `writeRefunds` whenever it merges different types into `MIXED`; null otherwise. Alternatively, store one row per (refund, line item, restock type), which would change the unique index.
   - Today the unique index (refund_id, shopify_line_item_id) forces the merge, so the CANCEL / RETURN split is lost.
   - When this lands, WP9 will change `loadRefundSources` and `classifyRefund` to count only the RETURN and fulfilled units, and to drop the uncertain marker for those lines.
3. **Optional, not required:** an explicit `order_return_lines.source_key` column (same migration) would make the deterministic-id link explicit.

===== WP0-UI-impl.md
## CORE REQUESTS
1. Register the module:
   - In `app/i18n/index.ts`: `import financeUi from "~/components/finance/i18n"` (default export, or alias `financeUiMessages`), add it to `MESSAGE_MODULES`, and add `"financeUi"` to `STRICT_MODULES` in `tests/i18n/completeness.test.ts`.
   - Or move the object as-is to `app/i18n/messages/finance-ui.ts`. Then `i18n.ts` imports it, and the strict unused-key test stays meaningful, because that test skips `app/i18n/messages/` only.
   - After either change the components need no edit.
2. Optional: make `finance.coverage.orders|waybills` plural-aware.
3. Optional: add my extra props to `contracts.ts` as optional fields.
4. Optional: `formatMoney` prints «,00» for 0-decimal currencies (JPY/KRW). I left it as is for consistency.

===== WP1-impl.md
## CORE REQUESTS
1. **`tests/stage6/core/settings-routes.test.ts`** ("staff … → 403 …; owner → 200") still expects stub behaviour from implemented pages. It already fails on finance-costs and will fail on finance-rates.
   - Change `expect(data, name).toEqual({ demo: true })` to `toMatchObject({ demo: true })`.
   - Run the `finance.error.notImplemented` action assertion only for pages that are still stubs, i.e. not finance-costs or finance-rates.
   - For finance-rates, an owner POST without an intent returns `{ ok: false, error: "error.generic", … }`.
2. **Integration round for the other WP0 core tests.** `hooks-jobs` (expects `createFinanceJobHandlers` to return `{}` and `completeFxPendingLayers` to be a no-op), `demo-reset` (9 change-log rows left after reset; the unfiltered DELETE test also fails on an `inventory_valuations` insert), and `services` (`countOpenDiscrepancies` assumes an empty registry) break on WP2's real costing and demo data. None is caused by WP1.
3. **Optional:**
   - Format the `month` param of `finance.error.monthClosed` centrally in `app/i18n/localize.ts`; I do it locally in my page.
   - In §5.3 / §14.5, document the fx_rate change-log entityId `<CUR>:<date>` and the dedupe key `fx_rate_conflict:nbu:<CUR>:<date>`.
===== WP12a-impl.md
### CORE REQUESTS
None.

===== WP3-impl.md
## CORE REQUESTS
1. Optional: shared i18n keys in `app/i18n/messages/finance.ts` for the reconciliation display on WP4's card:
   - `finance.reconciliation.check.{RC1..RC5}`
   - `finance.reconciliation.status.{ok,mismatch,unknown,not_applicable}`
   - `finance.reconciliation.reason.*` (the `CHECK_REASONS` codes in `reconcile.ts`)
   - `finance.factsStatus.{complete,damaged,unsupported_currency,not_read,truncated,incomplete,none}`

   Otherwise WP4 adds them to `finance-orders.ts`.
2. Recommended: add `writeOrderFinanceFacts` and `markOrderUnreadable` (`~/modules/finance-sync/facts.server`) to `INTERNAL_POSTING_FUNCTIONS`, and that module to `INTERNAL_ONLY_MODULES` in `contracts.ts`. They call `syncOrderFinance` and must not be imported from pages, routes, commands or AI tools. Nothing in my package imports them from a guarded surface; `facts-view.server.ts` uses only the pure `reconcile.ts`.
===== WP6-impl.md
## CORE REQUESTS (exact changes to frozen files)
1. In `app/modules/finance/core/contracts.ts`:
   - add to `INTERNAL_POSTING_FUNCTIONS`:
     - `syncExpenseEntries: "~/modules/expenses/posting.server"`
     - `syncOrderExpenseEntries: "~/modules/expenses/posting.server"`
   - add to `INTERNAL_ONLY_MODULES`:
     - `"~/modules/expenses/posting.server"`
     - `"~/modules/expenses/allocation.server"`
   - Nothing imports these from pages or routes today, but the scanner will not enforce it until they are listed.
2. `tests/stage6/core/settings-routes.test.ts` "owner → 200": replace `expect(data).toEqual({demo:true})` and the `notImplemented` action check with a 200 / non-403 check for pages that are already implemented. Right now it fails for finance-expenses, finance-periods, finance-costs and finance-rates.
3. Optional, for the §14.5 table: add `alloc:<expenseId>:<orderId>:v<n>` with `source_type allocation` and `source_id` = expenseId, and note that `finance_expenses.version` is the posting version.
