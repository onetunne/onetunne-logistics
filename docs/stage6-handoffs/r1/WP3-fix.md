WP3 REVIEW ROUND: Shopify finance sync, stage 6

Summary: all 13 findings were real (9 distinct issues; findings 7, 8, 9 and 12 repeat earlier ones). All are fixed with regression tests. Finding 13 also needs a core change, filed under CORE REQUESTS. Nothing is committed; I used only read-only git.

Checks:
- `npx tsc --noEmit -p .`: exit 0.
- My package's tests pass on both PGlite and PostgreSQL 16.
- The full suite has 7 failures on each database, all in `tests/stage6/core/` files that react to other packages' in-progress work.
- The build passes.

I also confirmed the new tests catch the bugs: I reverted each fix temporarily, ran the tests, and restored the code.
- Moving the `stores` update back into the transaction: the new PG test fails with 40P01.
- Disabling the forced-job upgrade: 1 test fails.
- Disabling the `shopify_test` update: 2 tests fail.
- Swallowing ACCESS_DENIED again: 1 test fails.

After restoring, tsc is clean.

# Per-finding outcome

**1. parse.ts:386 — damaged fee looked like a complete, smaller fee set (major): FIXED.**
- `parseFee` is now all-or-nothing: a bad shape, `amount`, `flatFee`, `taxAmount` or `rate` drops the whole fee and records an error in area `fees`. A partly stored fee would later show up as a false "changed fee".
- `ParsedTransaction.feesComplete: boolean` is new.
- `ParsedOrderFinance.feesStatus: FeesStatus = "complete" | "truncated" | "damaged"` is new. It is `damaged` when the transactions are damaged (a dropped transaction's fees are unknown) or when any SUCCESS transaction is missing a fee. It is `truncated` when the transactions are truncated.
- The status is stored as `snapshot.status.fees` and exposed as `loadReconciliationState().feesStatus`.
- The WP4 contract in `snapshot.ts` now says: `status.fees !== "complete"` means the fees component is never `actual` or `zero_confirmed`. It also covers `transactionsStatus` `damaged` / `not_read`.
- Tests:
  - `money-parse.test.ts`: two fees with one damaged; damaged flatFee, tax or rate; bad fee shape; damaged transaction; a PENDING transaction stays complete; truncated.
  - `sync-order.test.ts`: through the real sync. Fees stored are `["2.32"]` and `feesStatus` is `damaged` while RC2 stays ok. After a correct re-read both fees are stored and the status is `complete`.

**2. facts.server.ts:759 — a later refund on an old order with facts was lost silently (major): FIXED, following §22.1.**
- `markOrderUnreadable` on an order that already has facts keeps the facts, snapshot and `fetched_at` unchanged, so sales stay `complete` and revenue is not switched to «Оцінка».
- It adds the `order_unreadable` flag and opens discrepancy `order_unreadable:<orderId>:later` with details `{reason: "later_change_unreadable", scope: "read_all_orders"}` and `reopen: true`. Each new unread change reopens it, even after the owner resolved it.
- It calls `syncOrderFinance`.
- The next successful read auto-resolves both unreadable keys and rebuilds the flags.
- The return value is now `{marked, factsKept}`.
- Test: `sync-order.test.ts` (§22.1 case).

**3. facts.server.ts:677 — `orders.shopify_test` was never fixed for orders stored before stage 6 (major): FIXED.**
- `writeOrderFinanceFacts`, under the order-row lock, sets `orders.shopify_test = Order.test` from the OtOrderFinance read whenever it differs. This happens after the stale check and before `syncOrderFinance`. It logs ids only.
- Tests:
  - `sync-order.test.ts`: direct sync.
  - `jobs.test.ts`: the backfill queues the test order (column false), the sync sets it to true, and a later backfill without `includeTestOrders` no longer takes it.

**4. facts-view.server.ts:257 — the owner's forced re-read was downgraded by dedupe (minor): FIXED.**
- When `force` is set and a normal job is already queued, `enqueueFinanceOrderSync` now upgrades it: `payload || {"force":true}` and `run_at = least(run_at, requested)`, then returns true. If a forced job is already queued it returns false.
- It retries once in case the queued job was claimed between the insert and the update.
- `requestOrderFinanceResync` therefore returns `queued` only when a forced run is really pending.
- Test: `access.test.ts`. The queued job becomes forced and due now; a repeat gives `already_queued`; a later normal event leaves it forced; running it reads OtOrderAgreements.

**5. sync-order.server.ts:83 — ACCESS_DENIED swallowed for every order (minor): FIXED.**
- ACCESS_DENIED is treated as unreadable only when `outsideReadWindow(...)` is true.
- Inside the read window it throws a non-retryable `ShopifyApiError(..., false, "ACCESS_DENIED")`, so the job goes dead and is visible.
- A null order inside the window is still `not_found`.
- `docs/shopify-test-server.md` §6 is updated.
- Test: `sync-order.test.ts`. A recent order with ACCESS_DENIED rejects with `{retryable: false, code: "ACCESS_DENIED"}` and writes no rows.

**6. facts.server.ts:738 — first concurrent syncs deadlocked on `stores` (minor): FIXED.**
- `rememberShop` is moved out of the facts transaction. It is now exported as `rememberShop(db, store, shop, currency)` and called by `runFinanceOrderSync` before the transaction, as standalone statements.
- It does nothing when `shop_domain` and `shop_currency` are already set.
- The facts transaction never updates `stores`; it only takes KEY SHARE through the foreign keys.
- New PG test in `concurrency-pg.test.ts`: a fresh database (`shop_domain` empty) and 6 orders whose first syncs run in parallel. All 6 are synced, there is no 40P01, and the shop is remembered once. With the old code the test fails with 40P01.

**7. parse.ts:387 — duplicate of 1: FIXED** (same change).

**8. facts.server.ts:705 — duplicate of 3: FIXED** (same change).

**9. sync-order.server.ts:78 — duplicate of 5: FIXED** (same change).

**10. scheduled.server.ts:173 — unreadable orders were never re-read after `read_all_orders` was granted (major): FIXED.**
- New `backfillCandidates({includeTestOrders, allOrdersScope})` in `backfill-status.server.ts`. With the scope it also selects orders flagged `order_unreadable`, both never-read and later-change. Without the scope behaviour is unchanged, so there are no useless requests.
- `runFinanceBackfill` uses it.
- `countOrdersWithoutFacts` now counts rows with no facts or with `snapshot.status.sales = 'not_read'`, and honours the test filter.
- New `countUnreadableOrders`.
- `FinanceSyncStatus` gains `allOrdersScope` and `ordersUnreadable`.
- The re-read is triggered by the owner through `requestFinanceBackfill`; it is not automatic, so deleted orders do not cause endless requests.
- Docs §2 tell the owner to press «Перечитати фінанси з Shopify» after granting the scope.
- Test: `jobs.test.ts` covers a never-read order and a later-change order. Without the scope, neither is queued. With the scope, after `requestFinanceBackfill` both are queued, synced, their flags cleared and the discrepancy auto-resolved; `ordersWithoutFacts` drops by 1.

**11. reconcile.ts:193 — the changed sale/fee discrepancy key had no values (minor): FIXED.**
- `factChangeDedupeParts(orderId, kind, shopifyId, observed)` now appends `valuesDigest(fields + observed values)`, a 16-hex FNV-1a 64 computed with BigInt (pure, no node crypto).
- The key format is `reconciliation_mismatch:<orderId>:<sale|fee>:<gid>:<digest>`.
- New `factChangeKeyPrefix` and `factValueText`.
- A different value for the same id auto-resolves any other open key and opens a new one. Values equal to the stored row auto-resolve all open keys for that id. The owner's decision on an exact value set is never overridden.
- Details now hold `fields`, `stored` and `observed` (decimal strings, codes, ids, dates; no personal data).
- Tests:
  - `reconcile.test.ts`: digest and prefix.
  - `sync-order.test.ts`: the owner accepts 59.00; 10.00 opens a new discrepancy and revenue is partial again; going back to 59.00 auto-resolves the 10.00 one, the owner's decision stays and nothing is partial.

**12. facts-view.server.ts:257 — duplicate of 4: FIXED** (same change).

**13. sync-order.server.ts:58 — F8 coverage incomplete (minor): FIXED locally, and the core contract change is in CORE REQUESTS.**
- Modules are split so that the posting paths are cleanly internal-only. Nothing a page needs is left inside them.
- New `read-window.server.ts` (`ALL_ORDERS_SCOPE`, `hasScope`, `outsideReadWindow`): no posting, safe for pages.
- New `backfill-status.server.ts` (`restartFinanceBackfill`, `countOrdersWithoutFacts`, `countUnreadableOrders`, `backfillCandidates`, `flaggedUnreadable`): no posting.
- `scheduleBackfill` and `scheduleReconcileChain` moved to `schedule.server.ts`.
- `facts-view.server.ts` now imports only from `backfill-status`, `read-window`, `schedule`, pure `reconcile` and `snapshot`; it no longer imports `scheduled.server`.
- Correction to the reviewer: only `runFinanceOrderSync` and `runFinanceBackfill` reach `syncOrderFinance`. `runFinanceReconcile` and `restartFinanceBackfill` only queue jobs. The whole `scheduled.server` module should still be internal-only.

# COMPLETE UPDATED HAND-OFF (WP3)

## Files
**New** (all in `app/modules/finance-sync/` unless noted):
- Pure modules: `money.ts`, `parse.ts`, `reconcile.ts`, `journey.ts`, `snapshot.ts`.
- Server modules: `read.server.ts`, `read-window.server.ts` (new this round), `schedule.server.ts`, `backfill-status.server.ts` (new this round), `facts.server.ts`, `sync-order.server.ts`, `scheduled.server.ts`, `facts-view.server.ts`.
- Tests in `tests/stage6/finance-sync/`: `helpers.ts`, `money-parse.test.ts`, `reconcile.test.ts`, `graphql-cost.test.ts`, `journey.test.ts`, `sync-order.test.ts`, `jobs.test.ts`, `access.test.ts`, `concurrency-pg.test.ts` (PG only).
- Fixtures: `tests/stage6/fixtures/shopify-finance/index.ts`.

**Changed:**
- `app/integrations/shopify/finance-graphql.ts`: documents added; WP0 constants unchanged.
- `app/modules/finance-sync/jobs.server.ts`
- `app/modules/shopify-sync/{webhooks.server.ts,sync.server.ts,mappers.ts}`
- `app/modules/inventory-sync/returns.server.ts`
- `tests/stage2/{sync,mappers}.test.ts`, `tests/stage5/inventory-sync-returns.test.ts`
- `docs/shopify-test-server.md` ("Етап 6" section)

`tests/stage2/fixtures.ts` is unchanged.

## GraphQL documents (unchanged this round)
| Document | Variables | Cost |
|---|---|---|
| `ORDER_FINANCE_QUERY` (OtOrderFinance) | `$id` | 382 |
| `ORDER_AGREEMENTS_QUERY` (OtOrderAgreements) | `$id`, `$after` | 558 |
| `AGREEMENT_SALES_QUERY` (OtAgreementSales) | `$id`, `$agreementQuery`, `$after` | 606 |
| `ORDER_REFUNDS_QUERY` (OtOrderRefunds) | `$id` | 666 |
| `ORDERS_UPDATED_SINCE_QUERY` (OtOrdersUpdatedSince) | `$query`, `$after` | 102 |

- Exact formulas are pinned in `graphql-cost.test.ts`; the stage-2 documents are still 461 and 737.
- Other exports: `FINANCE_TOTAL_FIELDS`, raw `Gql*` types, `updatedSinceQuery(since: Date): string`, `agreementIdQuery(gid): string | null`.

## Public API

### Pure modules (no money rules; safe anywhere)

**money.ts**
- `parseShopifyMoney(v: unknown): {ok:true; value:{amount,currency}} | {ok:false; code}`
  - Codes: `invalid_amount`, `amount_precision`, `amount_range`, `invalid_currency`, `unsupported_currency`.
  - A damaged value is never `"0.00"`.
- `shopifyMoneyOrNull(v)`, `parseShopifyAmount(v, digits)`, `checkCurrency(v)`, `parseShopifyRate(v): string | null`.

**parse.ts**
- `parseOrderFinance(node): ParsedOrderFinance`. Missing `id` or `updatedAt` throws a non-retryable `ShopifyApiError` with code `FINANCE_RESPONSE_INVALID`.
  - New this round: `feesStatus: FeesStatus`, and `transactions[].feesComplete: boolean`.
- `parseAgreements(nodes, {shopCurrency, presentmentCurrency, currencyStatus}): ParsedAgreements`. Status `complete | damaged | unsupported_currency`; sales are all-or-nothing.
- `parseRefunds({totalRefundedSet, refunds}, currencies): ParsedRefunds`. Status `complete | incomplete | damaged`.
- Also: `TransactionsStatus`, `FeesStatus` (new), `FINANCE_TOTAL_KEYS`, `FinanceParseError {area, path, code}`, `signOf`.

**reconcile.ts**
- `reconcileOrder(input: ReconcileInput): ReconciliationResult` (`{version: 1, checks: Record<RC1..RC5, {status, candidate, expected, actual, currency, reason?, violations?}>}`).
- `partialComponentsOf(result, discrepancies): OrderComponent[]`:
  - RC2, RC3 or RC5 in mismatch with an open discrepancy → the components in `RECONCILIATION_AFFECTS`;
  - an open sale-change discrepancy → revenue;
  - an open fee-change discrepancy → fees;
  - RC1 and RC4 (candidates) never make a component partial.
- Also: `parseReconciliation`, `unknownReconciliation`, `mismatchedChecks`, `reconciliationDedupeParts`, `reconciliationKeyPrefix`, `likePrefix`, `CHECK_REASONS`.
- Changed this round: `factChangeDedupeParts(orderId, kind, shopifyId, observed: readonly string[])`.
- New this round: `factChangeKeyPrefix(orderId, kind, shopifyId)`, `factValueText(v)`, `valuesDigest(values)`.

**snapshot.ts** (contract for `order_shopify_finance.snapshot`)
- `OrderShopifySnapshot` v1: `status: {sales, transactions, fees (new), refunds}`.
- `emptySnapshot()` sets every status to `not_read`.
- `parseSnapshot`, `FINANCE_SYNC_FLAGS` (`transactions_truncated`, `refunds_incomplete`, `amount_parse_error`, `unsupported_currency`, `reconciliation_mismatch`, `order_unreadable`, `journey_never_ready`), `isFinanceSyncFlag`.

**journey.ts:** `journeyDecision({ready, checks, isTest, includeTestOrders, retryQueued}): {scheduleDelayMs: number | null; neverReady: boolean}`.

**read-window.server.ts** (new; no posting; pages may import it): `ALL_ORDERS_SCOPE`, `hasScope(scopes, scope)`, `outsideReadWindow(placedAt, now, scopes)`.

### Queueing and state (no posting, no money)

**schedule.server.ts**
- `enqueueFinanceOrderSync(db, {shop, orderGid, force?}, {now?, delayMs?}): Promise<boolean>`
  - Dedupe `finance-order:<gid>`; default delay +30 s.
  - With `force`, a queued normal job is upgraded to forced and pulled earlier.
- `enqueueJourneyRecheck(db, {shop, orderGid, delayMs}, now)`: dedupe `finance-journey:<gid>`.
- Moved here this round: `scheduleReconcileChain(db, opts)`, `scheduleBackfill(db, opts)`.
- `FinanceSyncOrderPayload {shop, orderGid, journey?, force?}`.

**backfill-status.server.ts** (new)
- `restartFinanceBackfill(db, now?): Promise<boolean>` (moved here from `scheduled.server`)
- `countOrdersWithoutFacts(db)`: changed this round — counts not-read rows too and applies the test filter
- `countUnreadableOrders(db)`
- `backfillCandidates(opts): SQL`, `flaggedUnreadable: SQL`

### INTERNAL: no actor check; return counts and codes only, never money; jobs only (F8)

**facts.server.ts**
- `writeOrderFinanceFacts(tx: Tx, actor: Pick<Actor,"id"|"role">, input: WriteFactsInput): Promise<WriteFactsResult>`
  - Locks the order row (FOR NO KEY UPDATE), then `FINANCE_ORDER_LOCK`.
  - A read older than the stored snapshot writes nothing and returns `stale: true`.
  - New this round: sets `orders.shopify_test` from the read; writes `snapshot.status.fees`; uses value-digest fact-change keys; resolves both unreadable keys.
  - Ends with `syncOrderFinance(tx, actor, orderId)` in the same transaction.
  - Changed this round: it no longer writes `stores`.
- `markOrderUnreadable(tx, actor, {orderId, storeId, now}): Promise<{marked: boolean; factsKept: boolean}>`.
- New export: `rememberShop(db: DbOrTx, store: {id, shopDomain, shopCurrency}, shop, currency): Promise<void>`. Call it outside the facts transaction.

**sync-order.server.ts**
- `runFinanceOrderSync({db, admin, now?}, payload): Promise<FinanceOrderSyncOutcome>`
- Outcome is `synced` (with counts), `stale`, `not_stored`, `not_found`, or `unreadable` with `{marked, factsKept}`.
- ACCESS_DENIED inside the read window throws a non-retryable error.
- `outsideReadWindow` and `ALL_ORDERS_SCOPE` moved to `read-window.server.ts`.

**scheduled.server.ts**
- `runReconcileScheduled(db, now?)`, `runFinanceReconcile({db, admin, now?}, {shop, after, query?, startedAt?})`, `runFinanceBackfill(db, now?)`.
- Constants: `RECONCILE_OVERLAP_MS`, `RECONCILE_DEFAULT_LOOKBACK_MS`, `FINANCE_SYNC_SPACING_MS`, `BACKFILL_PAGE_SIZE`.

**facts-view.server.ts:** `loadReconciliationState(db: DbOrTx, orderId): Promise<ReconciliationState>`
- Internal read, money-free, for WP4 inside `syncOrderFinance`.
- Returns `{hasFacts, checks, discrepancies[{check, status}], partialComponents, flags, salesStatus, transactionsStatus, feesStatus (new), refundsStatus}`.

### Owner services (each calls `requireFinance`; staff and forged staff get ForbiddenError)
All in `facts-view.server.ts`:
- `getOrderShopifyFinance(ctx, orderId): Promise<OrderShopifyFinanceView | null>` (view). Returns null when there are no facts yet.
- `requestOrderFinanceResync(ctx: ServiceContext, orderId): Promise<{status: "queued" | "already_queued" | "demo" | "not_installed" | "not_shopify"}>` (manage). Audit `finance.shopify_resync_requested`, ids only.
- `getFinanceSyncStatus(ctx): Promise<FinanceSyncStatus>` (view). Fields: `installed`, `allOrdersScope` (new), `reconcileWatermark`, `backfilledAt`, `backfillRunning`, `ordersWithoutFacts`, `ordersUnreadable` (new), `ordersNeedingReview`.
- `requestFinanceBackfill(ctx: ServiceContext): Promise<{status: "queued" | "already_queued" | "demo" | "not_installed"}>` (manage). Audit `finance.shopify_backfill_requested`. With `read_all_orders` it also re-reads orders flagged `order_unreadable`.

### Jobs (`jobs.server.ts`)
- `handlers(deps)` registers `finance.sync_order`, `finance.reconcile_scheduled`, `finance.reconcile` and `finance.backfill_orders`.
- Payloads are checked with zod; a bad payload raises `DomainError("job.invalidPayload")`, which is not retried.
- `ensureSchedules(db)` queues the reconcile chain to start in 10 min, and the backfill in 2 min while `backfilled_at` is empty.

## Tables and keys written
**`order_shopify_finance`** (one row per order):
- currencies, `taxes_included`, `edited`, statuses, gateway names, discount codes;
- `referral_code` only when `journey_ready`; `journey_ready`, `journey_checks` (0–3);
- `transactions_count`;
- `snapshot` (v1, now with `status.fees`), `reconciliation` (v1), `flags` (`FINANCE_SYNC_FLAGS` only);
- `shopify_updated_at`, `fetched_at`. On an unreadable order that already has facts, `fetched_at` is not touched.

**`order_sales`:**
- Immutable rows, `source = shopify`; `line_type` is normalised (an unknown value becomes `UNKNOWN`).
- `agreement_kind` comes from `__typename`; `order_line_item_id` is linked to the app's line.

**`order_transactions`:** snapshot upsert (PENDING → SUCCESS updates the same row).

**`order_transaction_fees`:** SUCCESS transactions only, immutable, and only fees that parsed completely.

**`order_refunds` and `order_refund_lines`:**
- `restock_type` and `restocked` stored; several lines for the same line item are merged; differing restock types become `MIXED`.
- Read when there are refunds (an amount above 0, or refund agreements) and the refund ids changed, the previous read was incomplete or damaged, or the read is forced.

**`order_disputes`:** `source = shopify`, no amounts; a status change sets `status_changed_at` and bumps `version`; the owner's fields are never touched.

**`order_external_waybills`:** written via `recordExternalWaybills`, `source = shopify_fulfillment`, `carrier_code` null.

**`orders.shopify_test`:**
- Written by the stage-2 sync.
- Since this round, also by the finance read (`Order.test`), which covers orders stored before stage 6.

**`order_line_items`:** `requires_shipping` (null when Shopify gave no value), and `current_quantity` of shipped orders.

**`stores.shop_domain` and `stores.shop_currency`:**
- Set once, never overwritten.
- Since this round, written before the facts transaction.

**`finance_state`:** `reconcile_watermark`, `backfilled_at`, `backfill_cursor`.

**`finance_discrepancies`** (never `issues`). Keys:
- `reconciliation_mismatch:<orderId>:<RC>:<expected>:<actual>:<violations>:<reason>`
  - Confirmed checks are critical, candidate checks are warnings.
  - New values open a new discrepancy and the system closes the old one; ok or not-applicable closes it.
  - The owner's resolution is never reopened; one the system closed reopens if the same mismatch returns.
- `reconciliation_mismatch:<orderId>:sale|fee:<gid>:<digest16>` (changed this round)
  - Details: `{check, kind, shopifyId, fields, stored, observed}`.
  - Same rules: a new value set opens a new discrepancy and closes the other open ones; values equal to the stored row close them all.
- `order_unreadable:<orderId>`: never read; `{reason: "older_than_read_window", scope}`; not reopened over the owner's decision.
- `order_unreadable:<orderId>:later` (new this round): facts exist but a later change was unreadable; `{reason: "later_change_unreadable", scope}`; reopened on each new unread change.
- Both unreadable keys are closed by the system on the next successful read.

WP3 posts no `finance_entries`.

## What downstream must call
**WP4 (`syncOrderFinance`):** read `order_shopify_finance` plus `loadReconciliationState(tx, orderId)`.
- `salesStatus !== "complete"`: revenue is `missing` (`awaiting_shopify`). With the `order_unreadable` flag it is «Оцінка» (`order_snapshot`).
- `salesStatus === "complete"` with the `order_unreadable` flag: post the stored facts. Add only the review reason; do not switch to «Оцінка».
- `feesStatus !== "complete"` (`damaged` / `truncated` / `not_read`): the stored fees are not the full set. The fees component is never `actual` or `zero_confirmed` from them; it is `missing` (`awaiting_shopify`), with a fee-rule forecast if one exists.
- `transactionsStatus !== "complete"`: «Оплачено покупцем» and the payment date are incomplete.
- `partialComponents` → state `partial` (`reconciliation_mismatch`).
- Copy the flags into `review_reasons`.
- `dispute_open` comes from `order_disputes` that have no outcome.
- The payment date is the first SUCCESS SALE or CAPTURE `processed_at`.
- Post fees only for SUCCESS transactions.
- Use `orders.shopify_test` for test-order exclusion; it is set before `syncOrderFinance` runs in the same transaction.
- The order card uses `getOrderShopifyFinance` and `requestOrderFinanceResync`.

**WP7:** use `discount_codes`, `referral_code` (set only when `journey_ready`), the `journey_never_ready` flag, and `orders.shopify_test`.

**WP9:** use `order_refunds` and `order_refund_lines`.

**WP5:** use `order_external_waybills` (`source = shopify_fulfillment`, no carrier code).

**WP10:**
- The finance settings page uses `getFinanceSyncStatus` and `requestFinanceBackfill`.
- When `ordersUnreadable > 0` and `!allOrdersScope`, show «Недоступно: потрібен дозвіл Shopify `read_all_orders`» with a link to `docs/shopify-test-server.md` «Етап 6» §2.
- After the scope is granted, or after `includeTestOrders` is switched on, call `requestFinanceBackfill`.
- Import scope helpers from `read-window.server.ts`, never from `sync-order.server` or `scheduled.server`.

**WP11:** demo facts use `source = demo`, `emptySnapshot()` and the `snapshot.ts` types, including `status.fees`.

**WP12b:** step-by-step scenarios in `docs/stage6-testing.md`; the outline is in `docs/shopify-test-server.md` «Етап 6».

## i18n
None added; WP3 has no pages. All review and discrepancy codes already exist.
- `order_unreadable` details now carry the reason `later_change_unreadable`.
- If a page shows the details reason, WP4 or WP10 needs a label for it (see core request 1).

## Deviations from the design
1. Refunds are also read for restock-only refund agreements and when the previous read was incomplete, damaged or not read.
2. Sales are all-or-nothing within one read.
3. Candidate checks (RC1, RC4) open a warning and set `reconciliation_mismatch`, but never make a component partial.
4. Discrepancy keys carry the values, for RC checks and, since this round, for changed sales and fees.
5. A read older than the stored snapshot is ignored (status `stale`).
6. Unreadable orders (changed this round, now per §22.1):
   - ACCESS_DENIED or null on an order older than 60 days is unreadable.
   - If the order has no facts → «Оцінка».
   - If it has facts → the facts stay, plus a review flag and the `:later` discrepancy.
   - ACCESS_DENIED inside the window is a dead job.
7. More than 20 agreement pages, or more than 20 extra sales pages, raises a non-retryable `TOO_MANY_AGREEMENTS` / `TOO_MANY_SALES`.
8. Fees are stored only for SUCCESS transactions. A changed fee is handled like a changed sale. A fee with any damaged field is not stored and the fee set is `damaged`.
9. The Shopify tracking company is not mapped to a carrier code.
10. Shipped orders: a change limited to `current_quantity` writes no `order_changes` row.
11. New this round: `snapshot.status.fees` (`FeesStatus`) extends snapshot v1. `parseSnapshot` defaults it to `not_read`. Nothing is deployed yet, so no migration is needed.
12. New this round: `stores.shop_domain` and `shop_currency` are written outside the facts transaction, to avoid the deadlock.
13. New this round: unreadable orders are re-read only through the owner's `requestFinanceBackfill`, once `read_all_orders` is granted. Nothing re-reads them automatically, to avoid endless requests for deleted orders.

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

# Check results (after the final change)
- **`npx tsc --noEmit -p .`:** exit 0.
- **My test set** (`tests/stage6/finance-sync/**`, `tests/stage2/**`, `tests/stage5/inventory-sync-returns.test.ts`, `tests/stage5/shopify-query-cost.test.ts`, `tests/stage5/webhook-subscriptions.test.ts`):

  | Database | Files | Tests |
  |---|---|---|
  | PGlite | 17 (16 passed, 1 skipped: the PG-only concurrency file) | 205 (202 passed, 3 skipped) |
  | PostgreSQL 16 | 17 passed | 205 passed |

  New this round: about 13 tests across `money-parse`, `reconcile`, `sync-order` (5), `access` (1), `jobs` (2) and `concurrency-pg` (1).
- **Full Vitest, PGlite:** 222 files (212 passed, 4 failed, 6 skipped); 2815 tests (2777 passed, 7 failed, 31 skipped).
- **Full Vitest, PostgreSQL 16:** 223 files (218 passed, 5 failed); 2815 tests (2808 passed, 7 failed).
- **The 7 failures** are the same on both databases. They are all in `tests/stage6/core/`, files I do not own, and none involve finance-sync:
  - `demo-reset` ×2: valuations and reset (WP2)
  - `hooks-jobs` ×2: the registry now returns a real handler and the stub hook calls `tx.select`. That test mocks my `jobs.server`, so these are WP2's real modules.
  - `services` ×1: 10 open discrepancies seeded by the demo (WP2 `cost_state_out_of_sync`)
  - `settings-routes` ×2: the returns and finance stub loaders now return data (WP9 and others)

  The 5th failed PG file is `tests/_verify_wp12a_recalc.test.ts`, another engineer's scratch file that was deleted mid-run ("Cannot find module"); it no longer exists.
- **Build** (`flock /tmp/stage6-build.lock npm run build`): exit 0, usual warnings only; "Demo DB template ready: build/demo-db-template".

Logs are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/`: `wp3-tsc.txt`, `wp3-full-pglite.txt`, `wp3-full-pg.txt`, `wp3-build.txt`.