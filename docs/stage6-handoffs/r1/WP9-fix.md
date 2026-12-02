WP9 «Повернення» — review round 1 (branch claude/stage-6-finance-analytics). I checked all 5 findings against the code and reproduced each one. All 5 were real; all 5 are fixed, each with regression tests. While fixing #4 I found one more bug of the same kind and fixed it too. tsc, my package tests (PGlite and PostgreSQL 16) and the build pass. The full PGlite run has 7 failures, the same 7 as in round 1, all in WP0's tests/stage6/core; one of them still needs the core test change below. Nothing is committed; git was used read-only.

# Per-finding outcome

1. **MIXED restock type (major): FIXED.**
   - Cause: WP3 (`finance-sync/facts.server.ts` around line 517) merges a line refunded as, say, CANCEL 1 + RETURN 2 into one row: qty 3, `MIXED`, restocked null. `classifyRefund` did not know `MIXED`, so the case came out as «Лише повернення коштів» and all 3 units were counted as returns.
   - Fix in `rules.ts`:
     - New constants and helpers: `RETURN_RESTOCK_TYPES = ["RETURN","LEGACY_RESTOCK"]`, `MIXED_RESTOCK_TYPE`, `isReturnRestock` (RETURN, LEGACY_RESTOCK or MIXED), `isUncertainRestock` (MIXED).
     - A MIXED line is gated like the other non-CANCEL lines: it counts only after shipment.
     - It makes the case «Повернення покупця», and `classifyRefund` now returns `{kind, lines, uncertain}`.
     - The stored line still holds the merged quantity (upper bound, condition unknown).
     - It is marked uncertain when read. `caseUnits` keeps such lines out of the exact `units` and reports them separately as `uncertainUnits` («ще до N од. — кількість неточна»). A warehouse inspection settles them: units = max(exact announced, inspected); uncertain = max(exact + MIXED, inspected) − units.
     - The marker reaches the detail (banner, per-line «кількість неточна», «≤ N»), the list, the stats (`units.uncertain`, `units.uncertainCases`) and the export (`uncertainUnits`).
   - The exact split cannot be recovered in WP9 because WP3 loses it. See CORE REQUEST 2.
   - Tests:
     - rules.test: MIXED / MIXED+NO_RESTOCK / MIXED+RETURN → customer_return with uncertain; MIXED before shipment → null; the plan stores qty 3 as unknown; uncertain-unit arithmetic.
     - sync-db.test: the reviewer's DB case (one row, qty 3, MIXED, restocked null) → customer_return, 0 exact + 3 uncertain, «можливо очікує надходження»; after receiving 2 good units → received, 2 exact + 1 uncertain, no longer awaiting; same on the list row.
     - stats-amounts test: stats show uncertain 3 and 0 exact, awaiting 1, export shows `uncertainUnits` 3.

2. **Case amounts summed per order, not per case (minor): FIXED.**
   - New pure module `attribution.ts`. `entryCase` assigns each journal entry to a case by its source:
     - `shopify_sale` → `order_sales` (looked up by id or by `shopify_sale_id`) → `refund_id` gid → `order_refunds` → the case that holds that refund (by key `ret:refund:<id>` or by its deterministic line ids);
     - `valuation` → `inventory_valuations.movement_id` → the case that holds that receipt;
     - `expense` / `allocation` → `finance_expenses.return_id`;
     - anything else → null.
   - `loadReturnAmounts` now returns `groups` (this case only: refunds, returnShipping, returnHandling, cogsReturn), `returnCosts`, `orderLevel {groups (all 5 incl. retainedFees), returnCosts, entries}` and `orderCases`. `refunds[]` carries `scope: "case" | "order"`; refunds of other cases are left out.
   - Entries of other cases are excluded entirely, so the case totals plus the order-level block equal the order total, with nothing counted twice.
   - The page shows a separate block «За замовленням, не прив'язано до випадку».
   - Tests:
     - attribution.test (pure);
     - stats-amounts: two cases on one order, −45.00 each (previously −90.00 on each); a refund without lines and a carrier-invoice line land at order level; the per-case sums add up to −95.00; the existing amounts test now uses real sources.
     - pages.test: owner sees the order-level block.

3. **No «очікує надходження на склад» (§6.7) (minor): FIXED.**
   - `caseInsight` computes `awaitingReceipt`. It is true when the case:
     - is not closed;
     - has a kind where goods physically come back (not `refund_only` or `lost`);
     - has a refund line of type RETURN, LEGACY_RESTOCK or MIXED;
     - has no stock-receipt line (deterministic id).
   - Manual lines and a manually set status «received» do not count as a receipt.
   - `awaitingReceiptUncertain` is true when only MIXED lines indicate the return.
   - Shown as a badge on the list row and the detail, a detail banner (uk/en), a stats count `awaitingReceipt`, and an export field.
   - No list filter (it would need a DB-side filter; see deviation 9).
   - Tests: attribution.test (RETURN, LEGACY, receipt clears it, closed / refund_only / lost / NO_RESTOCK / manual line / manual «received»); services-db (list and detail, cleared by the receipt, NO_RESTOCK refund-only not awaiting); pages.test (uk/en text).

4. **Timeline missed status audits (minor): FIXED.**
   - The detail now reads `ORDER_STATUS_AUDIT_ACTIONS = ["order.status_changed","order.validated","order.cancelled"]`.
     - `order.validated` → new type `order_validated` («Дані замовлення перевірено → {status}»).
     - `order.cancelled` → `order_cancelled`.
     - `order.shopify_sync` is deliberately not read: its `details.status` is a sync result, not an order status.
   - Additional bug I found: a shipment with status `failed` was shown as «Створено накладну». It is now `waybill_failed` («Накладну не створено (перевізник)»).
   - Tests: services-db (order and contents of status entries, `shopify_sync` excluded, failed waybill); rules.test (i18n for the new types).

5. **Test orders in case statistics (minor): FIXED.**
   - `returnStats` and `returnExportRows` exclude `orders.shopify_test = true` unless `finance.includeTestOrders` is on. They share `returnsRangeWhere(range, includeTestOrders)` and `includeTestOrdersSetting(db)` (reads `loadFinanceSettings`).
   - Stats return `includesTestOrders`; the page shows «Тестові замовлення Shopify не враховано / враховано».
   - The list and detail still show such cases, with a «Тестове замовлення» badge (`testOrder` field).
   - Tests: stats-amounts (excluded by default, included after `saveFinanceSettings({includeTestOrders:true})`, then restored); services-db (badge field on list and detail).

# COMPLETE UPDATED HAND-OFF (WP9)

## Files (all WP9-owned; nothing outside owns_files touched)
- **app/modules/returns/:**
  - attribution.ts (new, pure)
  - insights.server.ts (new)
  - amounts.server.ts
  - carrier-codes.ts
  - cases.server.ts
  - export.server.ts
  - facts.server.ts
  - keys.ts
  - labels.ts
  - money-groups.ts
  - period.ts
  - rules.ts
  - stats.server.ts
  - sync.server.ts
- **Pages:** app/pages/returns.tsx, app/pages/return-detail.tsx
- **i18n:** app/i18n/messages/returns.ts
- **Tests:** tests/stage6/returns/ — helpers.ts, rules.test.ts, attribution.test.ts (new), sync-db.test.ts, services-db.test.ts, stats-amounts-db.test.ts, pages.test.ts

## Internal posting function (F8: no actor check, returns void, no money; module is in INTERNAL_ONLY_MODULES)
`syncReturnCasesForOrder: SyncReturnCasesForOrder = (tx: Tx, actor: PostingActor, orderId: string) => Promise<void>` in `~/modules/returns/sync.server`. Unchanged from round 1:
- takes `lockFinanceOrder` first (re-entrant);
- an order with no refunds and no receipts writes nothing;
- idempotent by `source_key` plus deterministic line ids;
- writes only order_returns, order_return_lines and audit_log.

Classification now covers MIXED (see finding 1).

## Services without money (`orders.view` to read, `orders.edit` to write) — cases.server.ts
- `listReturnCases(ctx, filter?: {status,kind,reason,country,from,to,q,page,pageSize}): Promise<{rows: ReturnCaseRow[], total, page, pageSize, countries}>`
  - `ReturnCaseRow` adds `testOrder`, `uncertainUnits`, `awaitingReceipt`. `units` / `restocked` / `damaged` are exact counts.
- `listCarrierReturnHints(ctx, {orderId?, limit?}?): Promise<CarrierReturnHint[]>`
- `getReturnCase(ctx, id): Promise<ReturnCaseDetail>`
  - New fields: `order.testOrder`, `units.uncertainUnits`, `awaitingReceipt`, `awaitingReceiptUncertain`, `quantityUncertain`, and `lines[].uncertain`.
  - New timeline types: `order_validated`, `order_cancelled`, `waybill_failed`. Export `ORDER_STATUS_AUDIT_ACTIONS`.
- `returnFormOrder(ctx, ref)`, `returnCasesOfOrder(ctx, orderId)`
- `createManualReturnCase(ctx, {operationId, orderRef, kind, reasonCode?, note?, status?, lines?}): Promise<{caseId, outcome: "created"|"replay"|"existing"}>`
- `openReturnFromCarrierHint(ctx, {shipmentId})` (same result type)
- `updateReturnCase(ctx, {id, expectedVersion, kind?, reasonCode?, note?, status?}): Promise<{version, changed}>`
- Helpers: `resolveReturnOrder`, `returnFilterWhere`, `RETURNS_PAGE_SIZE`.
- **Removed:** `unitsByCase`. Use `caseInsights` from insights.server.ts instead; there were no external users.

## Read-time insights (no actor check; callers check permissions first)
- **insights.server.ts:**
  - `caseInsights(db, cases: {id, orderId, kind, status}[]): Promise<Map<caseId, CaseInsight>>`
  - `loadLineOrigins(db, orderIds)`
  - `loadCaseLines(db, caseIds)`
- **attribution.ts (pure):**
  - `lineOrigins(refunds, receiptMovementIds)`
  - `sourceOwners({cases, lines, origins}) → {refundCase, receiptCase}`
  - `caseInsight(c, lines, origins) → {units: CaseUnits, awaitingReceipt, awaitingReceiptUncertain, quantityUncertain}`
  - `entryCase(entry, maps)`
- **facts.server.ts adds:** `loadRefundSourcesForOrders(db, orderIds)`, `loadReceiptMovementIds(db, orderIds)`.

## Statistics (`orders.view`, no money) — stats.server.ts
- `returnRate(ctx, range): Promise<{returned, known, recognized, percent: string|null}>` (unchanged)
- `returnStats(ctx, {range}): Promise<ReturnStats>`
  - `units` is now `{total, restocked, notRestocked, damaged, uncertain, uncertainCases}`.
  - New fields: `awaitingReceipt`, `includesTestOrders`.
  - Test orders are excluded unless `includeTestOrders` is on.
- `returnsRangeWhere(range, includeTestOrders)` and `includeTestOrdersSetting(db)` are exported.

## requireFinance("view") (owner only)
- `loadReturnAmounts(ctx, caseId, {currency?}): Promise<ReturnCaseAmounts>`, attributed per case as described in finding 2:
  `{currency, currencies, groups: Record<CaseMoneyGroup, ReturnMoneySum>, returnCosts, orderLevel: {groups: Record<ReturnMoneyGroup, ReturnMoneySum>, returnCosts, entries}, orderCases, refunds: [{refundId, at, amount, currency, scope}], expenses, damagedUnits}`
  - `ReturnMoneySum = {currency, total: string|null, original[], entries, unconverted[]}`; a missing total is never 0.
- `returnMoneyStats(ctx, {range, currency?})` (period-level, by `recognized_on`; unchanged)
- `returnExportRows(ctx, range, limit?)`
  - Rows add `uncertainUnits`, `awaitingReceipt`, `testOrder`.
  - Test orders only with `includeTestOrders`.
  - No free text; at most 50 000 rows.
- `money-groups.ts` adds `CASE_MONEY_GROUP_KEYS` and `CaseMoneyGroup`.

## Tables and keys written
Unchanged:
- order_returns: `ret:refund:<order_refunds.id>`, `ret:receipt:<movementId>`, `ret:carrier:<shipmentId>`, `ret:manual:<uuid>`; `ret:demo:<part>` is reserved for WP11.
- order_return_lines with deterministic UUID-v5-format ids.
- audit_log (ids and codes only).
- Nothing in finance_entries, finance_change_log or issues.

## What downstream packages must call and post
- **WP4:**
  - Call `syncReturnCasesForOrder(tx, actor, orderId)` at the end of every `syncOrderFinance`, under FINO.
  - **New requirement:** post `refund_*` entries with `sourceType "shopify_sale"` and `sourceId = order_sales.id` (`shopify_sale_id` is also accepted). Otherwise per-case attribution cannot find the refund and the amount shows under «За замовленням».
  - `cogs_return` from WP2 facts already uses `sourceType "valuation"` / `sourceId = valuationId`, which matches.
  - For the order card, use `returnCasesOfOrder`.
- **WP5:** post invoice `return_delivery` / `redirect` lines as `return_shipping_cost` with `order_id`. They appear in the order-level block, because invoice lines have no case.
- **WP6:** nothing new. Expense and allocation entries (`sourceId = expense id`) with `return_id` are attributed to that case.
- **WP8:**
  - «Повернення» tab: `returnStats` + `returnMoneyStats`. Note the new uncertain / awaiting fields and that test orders are excluded.
  - «Логістика» tab: `CARRIER_RETURN_CODES` / `carrierReturnSignal`.
- **WP10:** datasets `returns` → `returnExportRows`; AI `returns` → `returnStats`.
- **WP11:** unchanged. Either create facts and let the sync create cases, or insert cases with source `demo` and key `returnSourceKeys.demo(…)`. Do not open a case for the TEST-RETURN shipment, so the hint stays visible.

## i18n (module `returns`, uk + en)
- New keys:
  - `returns.awaiting.{badge,help,helpUncertain}`
  - `returns.uncertain.{units,help,line}`
  - `returns.testOrder`
  - `returns.stats.awaiting`, `returns.stats.units.{uncertain,uncertainHelp}`, `returns.stats.testOrders.{excluded,included}`
  - `returns.timeline.{order_validated,order_cancelled,waybill_failed}`
  - `returns.money.{orderLevelTitle,orderLevelHelp,orderLevelNone,orderCases,refundOrderLevel}`
- `returns.money.scope` was reworded to the per-case meaning.
- Plurals follow the ICU rules; staff-visible texts contain no finance words; English has no Cyrillic (tested).

## Deviations from the design
1. No link table. Links are persisted through deterministic line ids, which are also used now for per-case attribution.
2. A refund line is a return when it is a non-CANCEL line after the first handover. RETURN always counts. NO_RESTOCK → `refund_only`. RETURN / LEGACY_RESTOCK / MIXED → `customer_return`. MIXED counts only after shipment, and its quantity is an upper bound shown separately until WP3 keeps the split.
3. The return rate excludes `order_unreadable` and `awaiting_shopify` (both are shown in the coverage text).
4. Amounts are attributed per case by entry source. Unattributable entries (invoice lines, refunds without lines, retained fees, demo) are shown as «За замовленням, не прив'язано до випадку».
5. Hints are read-only. A case opened from a hint starts as `in_transit`.
6. Manual creation never duplicates: it runs the sync first, then returns `existing`.
7. The stats tab is selected by `?tab=stats` or any `period` parameter.
8. Shopify return reasons (D-7, needs `read_returns`) are planned, not implemented.
9. «Очікує надходження на склад» includes LEGACY_RESTOCK and, as «можливо», MIXED. It excludes `refund_only` and `lost`. It is shown as a badge and a stats count; there is no list filter.
10. Test orders are labelled in the list and detail, and excluded from stats and export unless `includeTestOrders` is on (§2.5).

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

# Check results (after the final change)
- **`npx tsc --noEmit -p .`:** exit 0, no output.
- **WP9 tests on PGlite** (`npx vitest run tests/stage6/returns`): 6 files, 72 passed and 1 skipped (the PG-only concurrency test). Log: wp9r-pkg-lite.log.
- **WP9 tests on PostgreSQL 16** (TEST_DATABASE_URL): 6 files, 73/73 passed. Log: wp9r-pkg-pg.log.
- **tests/i18n plus tests/stage6/core/access-scanner.test.ts:** 6 files, 37/37 passed.
- **Full `npx vitest run` on PGlite:** 234 files: 224 passed, 4 failed, 6 skipped. 2940 tests: 2895 passed, 7 failed, 38 skipped. Log: wp9r-full-pglite.log.
  - All 7 failures are in WP0-owned tests/stage6/core and are the same set as in round 1:
    - settings-routes "returns: …" — WP9, needs CORE REQUEST 1;
    - settings-routes "/finance/* 403/200" — WP6 stub expectation;
    - hooks-jobs ×2 — stubs that are now real (WP1/WP2/WP3);
    - demo-reset ×2 — finance_change_log rows / valuation key;
    - services "finance_discrepancies" — counts from other packages.
  - Apart from the first, none is caused by WP9.
- **Full suite on PostgreSQL:** not run. WP9 is not marked PG; only my package was run on PG.
- **Build** (`flock /tmp/stage6-build.lock npm run build`): exit 0, «Demo DB template ready: build/demo-db-template». Log: wp9r-build.log.
- Logs are in /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/.

## Key paths
- /home/user/onetunne-logistics/app/modules/returns/rules.ts
- /home/user/onetunne-logistics/app/modules/returns/attribution.ts
- /home/user/onetunne-logistics/app/modules/returns/insights.server.ts
- /home/user/onetunne-logistics/app/modules/returns/amounts.server.ts
- /home/user/onetunne-logistics/app/modules/returns/cases.server.ts
- /home/user/onetunne-logistics/app/modules/returns/stats.server.ts
- /home/user/onetunne-logistics/app/modules/returns/export.server.ts
- /home/user/onetunne-logistics/app/pages/returns.tsx
- /home/user/onetunne-logistics/app/pages/return-detail.tsx
- /home/user/onetunne-logistics/app/i18n/messages/returns.ts
- /home/user/onetunne-logistics/tests/stage6/returns/