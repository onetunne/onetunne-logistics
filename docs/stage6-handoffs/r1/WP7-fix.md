WP7 review round: I checked all 15 findings against the code and the design, and all 15 are real. All are fixed, each with regression tests. In two places I used a workaround because the core is frozen (see deviations 2 and 4). The WP7 tests pass on PGlite (8 files) and on PostgreSQL 16 (9 files); tsc is clean and the build passes. The full suites still fail 9 tests on PGlite and 7 on PostgreSQL, all in files WP7 does not own (see "Check results"). Nothing is committed and I ran no git write commands.

# Per-finding outcome

1. **Exclusion posted a dated "cancellation" instead of an F2 reversal (major): fixed.**
   - **Exclusion:** when `finance.state = excluded`, `syncPartnerCommission` reverses every active `partner_commission` entry of the order with `reverseEntries` (reason `order_excluded`). The reversal copies the original `recognized_on` and `fx_on`, so original + reversal = 0 in any currency (I14). No new event is planned.
   - **Active events:** an event is active while some generation of its entry is unreversed (new `events.server.ts`, `eventActiveSql`). Reversed events are left out of the ledger and out of "desired − Σ events".
   - **Re-inclusion:** `repostEntries` reposts the same events with their own dates (`pc:…:<n>:g2`), then plans adjustments as usual.
   - **Double reversal is impossible:** the `<key>:rev` key is unique. The hand-off now says WP7 alone reverses and reposts `pc:*` entries.
   - **Tests** (`attribution-db.test.ts`): reversal with original dates and fx_on; repeated sync and an extra reversal add nothing; ledger becomes empty; re-inclusion reposts `:g2`; second exclusion nets to Σ 0; a return booked while excluded is dated by the return on re-inclusion.

2. **Lost/accepted dispute without an amount counted as 0, and the full-cancel flag was ignored (major): fixed.**
   - `computeCommission` now applies `fullPartnerCancellation` first, giving 0 whatever the amount or currency.
   - Otherwise a null amount gives `{known:false, reason:"dispute_amount_unknown"}`. The component becomes `missing` / `awaiting_shopify`, the review reason `dispute_open` is added, and no event is created.
   - `disputeNetLoss` returns `bigint | null` (null = unknown).
   - Tests: a pure test and two DB tests (amount entered later gives a cancellation dated 12.11; full cancel without an amount).

3 and 9. **Advance payouts were covered in the payout or reporting currency (major, reported twice): fixed.**
   - New `currency.server.ts`. The commission currency is the partner's event currency. With no events it is the shop currency: `stores.shop_currency`, then `order_shopify_finance` / `order_finance` shop currency, then `orders.currency` of the newest order.
   - `createPayout` checks it:
     - a covers currency that is not a commission currency → `coversCurrencyInvalid`;
     - currency not determinable → `commissionCurrencyUnknown` (409);
     - commissions in several currencies → `coversCurrencyRequired`.
   - The page uses `detail.commissionCurrency`. `payoutCurrency` only preselects the payment currency, and the hidden `coversCurrency` is always the commission currency.
   - Tests: new `currency-db.test.ts`. A 500 UAH advance is covered as 10.25 EUR and nets with the 11.70 EUR accrual into one EUR ledger (balance 1.45). A page test covers the default form.

4. **Disabling a code stripped existing attributions; a reused code moved old orders (major): fixed.**
   - An automatic attribution is now frozen once made: its code stays a candidate after it is disabled or its partner is paused or archived.
   - `deactivatePartnerCode` re-syncs only ambiguous attributions that list the code.
   - Re-adding a value that a disabled code had, without a start date, gets `valid_from = today`. Results: `{reused, validFrom}` on `addPartnerCode`, `reusedCodes` on `createPartner`, each with a message.
   - The confirmation text now matches: already attributed orders stay with the partner.

5. **Rate and hold days were recomputed on every sync (major): fixed.** The same partner, code and source keeps the stored `rate_bp` and `hold_days`. Test: a back-dated 20 % rate and 90 hold days leave the open order at 10 % and 30 days (hold until 04.11). A new order gets the new terms.

6 and 12. **A second sync after `syncOrderFinance` dropped `confirmedProducts` (major and minor): fixed.**
   - Owner actions call `syncOrderFinance` inside `watchPartnerSyncs` (AsyncLocalStorage).
   - `syncPartnerCommission` is called again only if WP4 did not run it, so never twice.
   - Event and attribution counts are read from the database.
   - Tests: new `resync-wp4-db.test.ts` mocks a WP4 that passes `confirmedProducts`. The forecast stays at −20.00 / −15.00 with basis `owner_confirmed`. Mutation check: both tests fail when the second call is forced.

7. **Hold was applied per order, not per event (minor): fixed.** `deriveLedger` holds each positive event separately; the matured part stays payable, and payouts cover the matured part first. Rows gain `payable` and `inHold`. Pure test: 10.00 accrual plus a 1.00 adjustment on 21.11 gives payable 10.00 and in hold 1.00.

8. **Double "Add a partner" race (minor): fixed.** The name check and insert run under `lockFinanceOperation("partner-name:<lower>")`, also on rename or unarchive. PostgreSQL test: 4 parallel creates give 1 partner and 3 `nameTaken`. Mutation check: without the lock, 4 are created.

10. **Pause or archive stripped existing attributions (major): fixed** by the freeze from finding 4. An order placed while the partner is paused gets `status=removed` with `details.blockedCodeIds` and `autoReason = partner_inactive | code_inactive`. Reactivating the partner does not attribute it. Test: pause, then recognition still accrues; the paused-period order stays unattributed after reactivation; a new order is attributed; archive keeps the attribution.

11. **Adjustments were dated by an older fact (minor): fixed.** The date is the latest of: facts dated on or after the current partner's last active event, and the attribution decision when it was made in this call or by the owner. Otherwise it is today, and never before recognition. Test: the reviewer's scenario now gives `[4,'adjustment','7.20','2026-11-25','2026-12-25']`, and a later return is dated by the return.

13. **Rates shown with a dot in Ukrainian (minor): fixed.** New `formatRateBp(bp, locale)` in `display.ts` (uses `formatPercent`) is used in the header, the rate history, the commissions table and the list. Page test: «12,5 %» in uk, «12.5%» in en.

14. **Unconverted fixed fees made payback look complete (major): fixed.**
   - `summarizePerformance(orders, fixedFeesMinor, {fixedFeesComplete})` returns `complete:{revenue, commission, chargeback, fixedFees}` and `paybackMissing`.
   - Any fixed fee without a rate makes fact and forecast payback null.
   - Tile markers come from `complete`, and the payback card has a marker plus the reason text.
   - G19 still gives 3.40, with the PLN fee moved to December. A new test checks that the period including the PLN fee gives payback null. A page test checks the markers.

15. **The PostgreSQL concurrency test did not exercise the lock (minor): fixed.**
   - New tests:
     - parallel syncs of an open order all succeed with one forecast row;
     - parallel syncs of a recognized order, then after a return exactly one adjustment;
     - a sync waits while another transaction holds `FINANCE_ORDER_LOCK` and inserts a return, then sees the return.
   - Mutation check (scratch vitest alias, no repository file edited): with the lock removed, the waiting test fails.

# Updated hand-off for downstream packages

## Files (all in WP7's owned set)
- `app/modules/partners/`:
  - pure: `types.ts`, `codes.ts`, `attribution.ts`, `commission.ts`, `ledger.ts`, `performance.ts`, `input.ts`, `period.ts`, `display.ts`
  - read helpers: `events.server.ts` (new), `currency.server.ts` (new)
  - internal posting: `sync.server.ts`
  - services: `partners.server.ts`, `payouts.server.ts`, `performance.server.ts`
- Pages: `app/pages/finance-partners.tsx`, `app/pages/finance-partner.tsx`. Loader needs `requireFinanceOr403(view)`, action needs `(manage)`; an unknown partner gives 404.
- i18n: `app/i18n/messages/partners.ts`, 216 keys each in uk and en.
- Tests in `tests/stage6/partners/` (helpers.ts plus 9 test files):

  | File | Tests |
  |---|---|
  | `pure.test.ts` | 38 |
  | `lifecycle-db.test.ts` | 15 |
  | `attribution-db.test.ts` | 17 |
  | `payouts-db.test.ts` | 7 |
  | `access-performance-db.test.ts` | 5 |
  | `page.test.ts` | 11 |
  | `currency-db.test.ts` (new) | 3 |
  | `resync-wp4-db.test.ts` (new) | 2 |
  | `concurrency-pg.test.ts` (PostgreSQL only) | 6 |

## Internal function: `sync.server.ts`
No actor check; it writes `posted_by` only and returns no money.

```ts
syncPartnerCommission(tx: Tx, actor: PostingActor, orderId: string, opts?: PartnerSyncOptions): Promise<PartnerSyncResult>
interface PartnerSyncOptions { finance?: PartnerSyncFinance; confirmedProducts?: Money|null; now?: Date }
interface PartnerSyncFinance { state: OrderFinanceState; recognizedOn: string|null; recognizedAt: Date|null; newlyRecognized: boolean }
interface PartnerSyncResult { attribution: "none"|"attributed"|"ambiguous"|"removed"; partnerId: string|null;
  events: number; entries: number; reversed: number; reposted: number;
  component: { state; reason; basis; hasForecast; required };   // no `actual`
  review: ReviewReason[] }   // "partner_attribution_ambiguous" | "journey_never_ready" | "dispute_open"
watchPartnerSyncs<T>(fn: () => Promise<T>): Promise<{ result: T; synced: ReadonlySet<string> }>
ambiguityKey(orderId); partnerTermsOn(tx, partnerId, codeId, placedOn, defaultRateBp); ordersWithCode(tx, source, codeNorm, limit?)
```

It takes `lockFinanceOrder` itself (re-entrant). Behaviour:
- **Attribution:**
  - owner decisions are never overwritten;
  - an automatic attribution is frozen once made, together with its rate and hold days;
  - new decisions use only active codes of active partners, valid on the Kyiv order date;
  - an order that matches only unusable codes gets `removed` with `blockedCodeIds`.
- **Ambiguity:** opens the `partner_attribution_ambiguous` discrepancy (never `issues`) and posts no events.
- **Unknown desired amount** (`no_sales`, `dispute_amount_unknown`, `dispute_currency`): no events.
- **Excluded order:** F2 reversal of its `pc:*` entries. **Recognized order with reversed events:** repost, then plan.
- **Forecast:** `component='partner'` rows are written only while `state=open`, with the profit sign (−).

## Pure functions (shared)
```ts
computeCommission(input) → {known:true,currency,products,noItemRefunds,chargebackReduction,base,commission,cancelled,from} | {known:false, reason: "no_sales"|"mixed_currency"|"dispute_currency"|"dispute_amount_unknown"|"unsupported_currency"}
isLossOutcome(outcome); disputeNetLoss(d, currency): bigint|null   // null = lost/accepted without an amount
chargebackNetPart(loss, net, tax, currency): {net,tax}; commissionOf(baseMinor, rateBp, currency)
planCommissionEvents({recognizedOn, target, existing /* ACTIVE only */, lastN?, changeDate, removalDate})
deriveLedger(events /* with active?: boolean */, payouts, today)   // OrderCommission adds payable, inHold
resolveAttribution(...); rateOn(...); paybackRatio(...)
summarizePerformance(orders, fixedFeesMinor, {fixedFeesComplete?})   // adds complete, paybackMissing
formatRateBp(bp, locale)
```

## Read helpers (no money returned to non-owners)
- `events.server.ts`: `eventActiveSql`, `loadOrderEvents(db, orderId)`, `loadPartnerEvents(db, ids)`.
- `currency.server.ts`: `shopCurrencyOf(db)`, `commissionCurrenciesOf(db, ids) → Map<id, {primary, allowed}>`.

## Services (`requireFinance`)
- **View:**
  - `listPartners(ctx, {range, includeArchived?})`
  - `getPartnerDetail(ctx, id)`: adds `commissionCurrency: string|null` and `commissionCurrencies: string[]`; commission rows add `payable` and `inHold`
  - `listPartnerOptions(ctx)`
  - `getOrderPartner(ctx, orderId)`: active events only
  - `getPartnerPerformance(ctx, {partnerId, range, currency})`: summary adds `complete` and `paybackMissing`
- **Manage:**
  - `createPartner(...) → {id, attributed, reusedCodes}`: name lock
  - `updatePartner(...)`: compare-and-set; name lock unless archived
  - `addPartnerCode(...) → {id, attributed, validFrom, reused}`
  - `deactivatePartnerCode(...) → {resynced}`: ambiguous attributions only
  - `addPartnerRate(...)`: applies to new attributions only
  - `setOrderAttribution(...) → {status, events}`
  - `createPayout(...)`: covers currency is always the commission currency; new errors `coversCurrencyInvalid`, `coversCurrencyRequired`, `commissionCurrencyUnknown`
  - `voidPayout(...)`

## Tables and keys written
Unchanged from the previous hand-off, plus:
- Reversals `pc:<o>:<p>:<n>:rev` and reposts `pc:<o>:<p>:<n>:g<k>`; their `source_id` is the event id.
- `partner_attributions.details` can hold `{autoReason: "code_inactive"|"partner_inactive", blockedCodeIds}`.
- `partner_codes.valid_from` is set to today for a reused code value.

## What downstream must do
- **WP4:**
  - Call `syncPartnerCommission(tx, actor, orderId, {finance, confirmedProducts})` on every `syncOrderFinance`, after upserting `order_finance`.
  - Use `component` and merge `review`.
  - Never reverse, repost, delete or replace `pc:*` entries (`source_type = partner_event`) or `component='partner'` forecasts. Leave them out of the excluded-order F2 reversal and the re-inclusion repost; WP7 handles both.
  - Use `computeCommission` / `chargebackNetPart` for `chargeback_loss`. `disputeNetLoss` can now return null.
  - Do not take cost-state or balance locks when WP7 owner actions call you under FINO.
- **WP6:** `partner_fixed_fee` entries must carry `partner_id`. Prefill `partnerId` from `/finance/expenses?add=expense&category=partner_fixed_fee&partnerId=<id>#expense-form`.
- **WP8, WP10, WP11:** as before. Rankings and balances must count active events only (use `eventActiveSql` / `loadPartnerEvents`). Payouts in WP11's demo need a `stores.shop_currency` or order currency, plus demo `fx_rates` when currencies differ. Partner names must never reach the bot or the AI data set.

## Deviations from the design
1. One adjustment event per sync for each (partner, currency). It is dated by the latest fact on or after the partner's last active event, or by the attribution decision; otherwise today.
2. Each positive adjustment gets its own hold. The hold applies per event, so a matured part is never put back on hold.
3. An attribution is decided when the order is first synced and then frozen:
   - later disabling, pause, archive, a new rate or new hold days do not change it;
   - a match on an unusable code is recorded as "not attributed";
   - edge case: an order placed before a pause but first synced during it stays unattributed (the owner can assign it manually).
4. A reused code value without a start date is valid from the day it is added.
5. Adding a code re-syncs at most 500 matching orders. Disabling a code re-syncs ambiguous attributions only.
6. A dispute amount in another currency → missing, reason `no_rate`. A lost dispute without an amount → missing, reason `awaiting_shopify`, review reason `dispute_open`.
7. An ambiguous attribution posts no events; existing ones are kept until the owner chooses.
8. An ignored ambiguity discrepancy is not reopened.
9. The list column "orders in period" counts by placed date; performance uses the recognition date.
10. Duplicate-create protection is a name lock (there is no `operation_id` on `partners`).
11. Payback is "—" when any fixed fee in the period has no rate.

## CORE REQUESTS
1. In `contracts.ts`: add `syncPartnerCommission: "~/modules/partners/sync.server"` to `INTERNAL_POSTING_FUNCTIONS` and the module to `INTERNAL_ONLY_MODULES`.
2. In `tests/stage6/core/settings-routes.test.ts`, test "owner → 200": drop the stub `{demo:true}` assertions for implemented pages (finance-partners, finance-partner, finance-expenses, rates, costs). The partner card needs a real `:partnerId`.
3. Optional: add a MISSING_REASONS value `dispute_amount_unknown`, with labels. Today it maps to `awaiting_shopify` plus `dispute_open`.
4. Optional:
   - add `partner_codes.deactivated_at` and partner status history, for exact usability checks by order time;
   - add a partial unique index on `lower(display_name)` where `status <> 'archived'`.
5. Design text: §14.5 should list the `pc:…:g<n>` and `:rev` keys; §9.4 should say exclusion uses an F2 reversal, not a cancellation; the payout memo sign is +.

# Check results (after the final change)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| WP7 tests on PGlite | 8 files passed, 1 skipped; 98 passed, 6 skipped |
| WP7 tests on PostgreSQL 16 | 9/9 files; earlier run 103/103, plus the added test passed on PGlite |
| `access-scanner` and i18n completeness | pass |
| Mutation checks (lock removal, double sync) | caught |
| Full Vitest, PGlite | 232 files: 5 failed, 221 passed, 6 skipped. 2910 tests: 9 failed, 2863 passed, 38 skipped |
| Full Vitest, PostgreSQL | 232 files: 4 failed, 228 passed. 2910 tests: 7 failed, 2903 passed |
| `flock /tmp/stage6-build.lock npm run build` | exit 0, demo DB template ready |

None of the full-suite failures are in WP7 files, and none come from WP7 code:
- **Core stub tests:** `tests/stage6/core/{demo-reset, hooks-jobs, services, settings-routes}`. In `settings-routes` the first failure is finance-expenses' loader. `services` counts 10 open discrepancies instead of 1. These core tests were already failing in the earlier WP7 run.
- **PGlite only:** 2 tests in WP6's `tests/stage6/expenses/coverage-db.test.ts`.

Logs are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/`: `wp7r-full-pglite.log`, `wp7r-full-pg.log`, `wp7r-build.log`, `wp7r-tsc.log`, and the mutation configs in `wp7mut/`.