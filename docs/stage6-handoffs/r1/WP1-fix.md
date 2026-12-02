WP1 review round (stage 6, branch claude/stage-6-finance-analytics): I verified all 8 findings, and all 8 were real. I fixed all of them and added a regression test for each. I checked every new test by mutation: I re-introduced each bug and confirmed the test fails, then restored the code. I edited only WP1-owned files, ran only read-only git, and committed nothing.

tsc passes and the build passes. The FX tests pass on PGlite and PostgreSQL. The full suite still fails, but only in other packages' tests:
- **PostgreSQL:** all 7 failures are in WP0's `tests/stage6/core`.
- **PGlite:** the same 7, plus 1 in WP2's `tests/stage6/costing/page.test.ts`.

# Per-finding outcome

1. **conversions.server.ts:172, major (an exchange racing a manual-rate save or void leaves a wrong or rate-less `fx_difference`): fixed.**
   - New `app/modules/fx/rate-lock.server.ts` with `rateLockKey(cur, date)` = `fx-rate:<CUR>:<date>` (FIOP) and `lockRateDates(tx, currencies, date)`. It locks each currency except UAH, without duplicates, in sorted order.
   - `createFxConversion` takes these locks after the operationId lock and duplicate check, and before `assertMonthOpen` and before reading rates. This is the same rate-lock-then-FIPE order that `saveManualRate`/`voidManualRate` use; they now call `lockRateDates` too.
   - Result: either the exchange reads the newly committed rate, or the rate change waits until the exchange commits. In the second case the save reprices the exchange and the void sees it and refuses.
   - **PG regression tests** (`concurrency-pg.test.ts`): a third session holds `LOCK TABLE fx_conversions IN SHARE MODE`, so the exchange has read its rate and waits on its INSERT. The tests poll `pg_stat_activity` for lock waiters.
     - (a) Save 49 on 26.11 during the exchange: the save waits, reprices (`repricedConversions` = 1), and the net is −350.00 UAH.
     - (b) Void the only exact rate (manual 49.3 on 17.11): the void waits and is refused with `financeFx.error.rateUsedByConversion`; the row stays current; the list shows expected 49300.00 and difference −650.00.
   - With the lock line removed, both tests fail ("expected +0 to be 1"; "promise resolved instead of rejecting").

2. **manual-rates.server.ts:125, minor (Δ and affected count leave out the repriced exchange): fixed.**
   - `afterChange` now runs `repriceConversions` first. It now returns `RepriceResult {repriced, postedEntryIds, reversedEntryIds}`, where posted ids are the reversal rows plus the new version rows.
   - Those ids are passed to `rateChangeImpact`, which has two new inputs, `addedEntryIds?` and `reversedEntryIds?`.
   - Δ = Σ(affected existing entries, excluding the added ids: after − before) + Σ(added entries at the after rates), memo excluded.
   - `affectedEntries` = number of distinct ids among affected existing, reversed and added entries.
   - This applies to `saveManualRate` and `voidManualRate`, so to the change log, the result message and the "Версії" table.
   - New `tests/stage6/fx/reprice-impact.test.ts` checks against an independent Σ (all P&L entries in UAH at the current `rateFor` of their fx_on, before vs after):

     | Case | Action | Δ | Entries |
     |---|---|---|---|
     | Received UAH | save | +494.20 | 3 |
     | Received UAH | void | −494.20 | 3 |
     | Received EUR + a 100 EUR sale | save | −587.94 | 3 |
     | Received EUR + a 100 EUR sale | void | +587.94 | 4 |

   - Without the added ids, both tests fail.

3. **queries.server.ts:54, major (no test on `requireFinance` in the 5 read services): fixed with a test.** New `tests/stage6/fx/queries.test.ts`: `listRateMatrix`, `listRateCurrencies`, `listManualRateVersions`, `getNbuState` and `getCheckoutRatesView` each reject STAFF and a FORGED staff actor (granted `finance.view` and `finance.manage`) with ForbiddenError. The owner gets data, including the Δ of versions.

4. **conversions.server.ts:168, minor: fixed.** Same race as finding 1, same fix and tests.

5. **contracts.ts:100, minor (F8: WP1 internal functions are not registered or scanned): fixed inside WP1, plus a CORE REQUEST.**
   - `repriceConversions` and `conversionsNeedingRate` moved from `conversions.server.ts` (imported by the page) into the new internal-only `app/modules/fx/conversions-internal.server.ts`. It also holds the shared `exactRate`, `conversionEntries` and `conversionEntry`.
   - `conversions.server.ts` now holds only owner services.
   - New `tests/stage6/fx/internal-scanner.test.ts`. It resolves `~/`, relative and extension forms, and covers named, aliased, type, namespace, default, dynamic, side-effect and re-export imports.
     - Pages, routes, `assistant/tools.server.ts`, `warehouse/commands.server.ts` and finance-reports commands may not import the internal-only modules `conversions-internal.server`, `rates-store.server`, `impact.server` or `demo-rates.server`.
     - They may not take the job logic (`runFxFetch`, `runFxBackfill`, `runFxFetchScheduled`, `scheduleFxChain`, `enqueueFxFetch`) out of the mixed module `nbu-fetch.server`, by name, namespace or dynamic import.
     - It checks that each function is defined where listed, and that the public modules the page imports neither define nor re-export internal functions.
     - It includes a self-check that sample violations are caught.
   - Registering them in the core list is CORE REQUEST 2.

6. **manual-rates.server.ts:259, minor (no test for voiding in a closed month): fixed with a test.** It saves EUR on 15.09 and closes 2026-09. The void is rejected with `finance.error.monthClosed {month: 2026-09-01}`; the row stays v1 and current; no void row is written to the change log. Without `assertMonthOpen` in the void, the test fails.

7. **manual-rates.server.ts:156, minor (double-submit gives a false ConflictError): fixed.**
   - **Save:** the repeat check (same units and rate as the current row → `{duplicate: true}`) now runs before the expectedVersion compare-and-set. A different value with a stale version is still a conflict.
   - **Void:** a second submit of the same form gave "not found". Now, if there is no current row and the latest manual version equals `expectedVersion`, the result is `{duplicate: true}` and nothing is written. Any other version still gives not found.
   - The page shows "financeFx.result.rateUnchanged" and the new "financeFx.result.rateAlreadyVoided".
   - Tests in `manual-rates.test.ts` and `page.test.ts` post the same form twice with expectedVersion 0, then void twice with 1. Putting the compare-and-set back first makes them fail.

8. **finance-rates.tsx:394, minor (filter and empty states unpadded in the flush card): fixed.**
   - A local `Inset` wrapper (`.ot-rates-inset`, inline `padding: var(--ot-space-4)`) replaces the nested `.ot-card__body`.
   - `page.test.ts` adds `flushCardBodies(html)`: every `ot-card--flush` section must contain exactly one `ot-card__body`. It is checked on an empty page and on a page with data. Re-adding the class makes it fail.
   - Playwright on the built demo (light/dark × uk/en × 320/375/390/1280) shows the filter labels and the empty state aligned with the card title: x=281 for a card at x=264 at 1280, x=33 for a card at x=16 at 320. `scrollWidth == clientWidth` in all 16 cases, with no page errors.
   - Screenshots: `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp1-fix/shots/`.
   - The same nested-`ot-card__body` pattern exists in WP6's `finance-expenses.tsx:533`. I did not touch it.

# Complete updated hand-off (WP1)

## Files
**New:**
- `app/integrations/fx/nbu.server.ts`
- `app/modules/fx/`:
  - `nbu-parse.ts`, `rates-store.server.ts`, `impact.server.ts`, `manual-rates.server.ts`
  - `conversions.server.ts`, `conversions-internal.server.ts` (new this round), `rate-lock.server.ts` (new this round)
  - `conversion-calc.ts`, `nbu-fetch.server.ts`, `queries.server.ts`, `rate-input.ts`, `display.ts`, `demo-rates.ts`, `demo-rates.server.ts`
- `tests/stage6/fx/`:
  - `helpers.ts`
  - Test files: `nbu-parse`, `nbu-source`, `pure`, `rates-store`, `manual-rates`, `conversions`, `jobs-i18`, `page`, `demo-seed`, `concurrency-pg`
  - New this round: `reprice-impact`, `queries`, `internal-scanner`
- `tests/fixtures/nbu/*`:
  - 5 raw NBU responses, bytes unchanged
  - 2 files reconstructed from the documented observations

**Replaced WP0 stubs:** `app/modules/fx/jobs.server.ts`, `app/pages/finance-rates.tsx`, `app/i18n/messages/finance-fx.ts`.

## Public API: owner services (each calls `requireFinance`)
**Manual rates** (`fx/manual-rates.server.ts`), manage:
- `saveManualRate(ctx: Pick<ServiceContext,"db"|"actor"|"mode"|"now">, input: {currency; effectiveDate; rate; units?: number|string; reason?: string|null; expectedVersion?: number|null}): Promise<SaveManualRateResult>`
  - `SaveManualRateResult` = `({duplicate:true} | {duplicate:false; id}) & RateChangeSummary`
  - `RateChangeSummary` = `{currency, effectiveDate, version, affectedEntries, deltaReporting: string, reportingCurrency, completedLayers, repricedConversions}`
  - The repeat check now runs before the compare-and-set.
- `voidManualRate(ctx, {currency; effectiveDate; reason: string; expectedVersion?}): Promise<VoidManualRateResult>`
  - `VoidManualRateResult` = `RateChangeSummary & {duplicate: boolean}`. This type is new.

**Currency exchange** (`fx/conversions.server.ts`):
- `createFxConversion(ctx, {operationId: uuid; occurredOn; soldAmount; soldCurrency; boughtAmount; boughtCurrency; counterparty?: "bank"|"payment_provider"|"other"; note?}): Promise<FxConversionResult>` (manage)
  - `FxConversionResult` = `{id, duplicate, version, occurredOn, expected: {amount, currency}|null, difference: {amount, currency}, rates: {sold: UsedRate|null; bought: UsedRate|null}}`
  - Takes the rate-date locks before reading rates.
- `voidFxConversion(ctx, {id; reason; expectedVersion?}): Promise<{voided; reversed}>` (manage)
- `listFxConversions(ctx, {from?, to?, limit?}): Promise<FxConversionListItem[]>` (view)

**NBU** (`fx/nbu-fetch.server.ts`), manage:
- `requestNbuFetch(ctx): Promise<{queued}>`
- `requestNbuBackfill(ctx, {currency, from, to}): Promise<{windows, queued}>`
- `setNbuEnabled(ctx, {enabled; reason?; expectedVersion?}): Promise<{ok; version}>`, through `saveFinanceSettings`

**Reads** (`fx/queries.server.ts`), view, all now covered by a 403 test:
- `listRateMatrix(ctx, {from, to, currencies}): Promise<RateMatrix>` (≤ 62 days)
- `listRateCurrencies(ctx): Promise<string[]>`
- `listManualRateVersions(ctx, {currency?, limit?}): Promise<ManualRateVersion[]>`
- `getNbuState(ctx): Promise<NbuState>`
- `getCheckoutRatesView(ctx): Promise<CheckoutRatesView>`

## Internal functions (no actor check, no money in results; never import from pages, routes, commands or AI tools)
**`fx/conversions-internal.server.ts`** (internal-only module, moved here this round):
- `repriceConversions(tx, actor, {currency, date, mode}): Promise<RepriceResult {repriced; postedEntryIds; reversedEntryIds}>`. It used to return a number.
- `conversionsNeedingRate(tx, {currency, date, mode}): Promise<number>`
- `exactRate(db, currency, date, mode)`, `conversionEntries(db, ids)`, `conversionEntry(row, version, difference, sold, bought)`

**`fx/rate-lock.server.ts`:** `rateLockKey(currency, date)`, `lockRateDates(tx, currencies, date)`.

**`fx/rates-store.server.ts`:** `storeOfficialRates(db, rows, {fetchedAt; mode; actor?}): Promise<{inserted, unchanged, conflicts, insertedCurrencies}>`

**`fx/impact.server.ts`** (read-only; returns Δ, so internal):
- `rateChangeImpact(db, RateImpactInput & {addedEntryIds?; reversedEntryIds?}): Promise<RateImpact>`
- `loadRateRows(db, currencies, from, to)`, `scaledFrom(...)`

**`fx/nbu-fetch.server.ts`** job logic (mixed module):
- `runFxFetch(db, {source, now?, mode?})`, `runFxBackfill(db, {source, currency, from, to, now?, mode?})`: return `FxFetchOutcome`
- `runFxFetchScheduled(db, now?)`, `scheduleFxChain(db, {now?, delayMs?})`, `enqueueFxFetch(db, now?)`, `fxFetchSlot(now)`

**`fx/demo-rates.server.ts`:** `seedDemoRates(ctx: Pick<ServiceContext,"db"|"mode"|"now">): Promise<{inserted, manual}>`. Demo only; otherwise it throws `finance.error.demoOnly`.

**Integration:** `createNbuSource(opts?: {fetch?; timeoutMs?; maxBytes?}): OfficialFxRateSource`. One GET to `exchange_site` per call; errors are `NbuFetchError {code, retryable}` with a code only.

**Jobs** (`fx/jobs.server.ts`): `handlers(deps, opts?: {source?})`, `ensureSchedules(db)`.

**Pure helpers:**
- `parseNbuExchangeSite`, `parseJsonKeepingNumbers`, `buildExchangeSiteUrl`, `splitWindows`, `nbuFetchWindow`, `NBU_BACKFILL_*` (in `nbu-parse.ts`)
- `parseRateInput`, `parseRateCurrency`, `conversionDifference`, `formatRate`
- `generateDemoRates`, `demoRateOn`, `demoManualEurVersions`, `DEMO_MANUAL_RATE_REASONS`

## Locks (§17.8 order)
- Manual rate: `fx-rate:<CUR>:<date>` (FIOP), then FIPE shared, then `fx_rates` FOR UPDATE, then `fx_conversions` FOR UPDATE (reprice), then entries.
- Exchange: operationId (FIOP), then `fx-rate` locks of its non-UAH currencies in sorted order, then FIPE shared, then rates, then INSERT, then entries.

## Data written
- **`fx_rates`:**
  - nbu: insert-only, ON CONFLICT DO NOTHING, sorted by (currency, date). A different value leaves the row unchanged and opens a discrepancy.
  - manual: version n+1; the previous version is set `is_current=false`; `entered_by` and a masked reason are stored.
  - demo: `[today−420, today+7]` × EUR/USD/GBP/PLN, plus two manual EUR versions.
- **`fx_conversions`:** unique `operation_id`; voiding sets status, `voided_at` and `void_reason`, and bumps the version; a reprice bumps the version.
- **`finance_entries`:** one `fx_difference` entry in the received currency.
  - `recognized_on` = `fx_on` = exchange date; `sourceType` `fx_conversion`; key `fxconv:<id>:v<n>`.
  - No entry when the difference is 0.
  - A reprice or void posts the `:rev` reversal; a reprice then posts `v<n+1>`.
- **`finance_change_log`:**
  - `fx_rate`: entityId `<CUR>:<YYYY-MM-DD>`, actions create/update/void. `after` holds `affectedEntries`, `deltaReporting`, `reportingCurrency`, `rateVersion` and `source`. Δ now includes the repriced exchange entries.
  - `fx_conversion`: create/update/void.
  - `settings_finance`: through `saveFinanceSettings`.
- **`finance_discrepancies`:** `fx_rate_conflict`, critical, dedupe `fx_rate_conflict:nbu:<CUR>:<date>`. Never an `issues` row.
- **`finance_state`:** `fx_fetched_at`; `fx_fetch_status` is `ok`, `empty` or `error:<code>`.
- **`audit_log`:** ids and counts only, for `finance.fx_rate_saved`, `fx_rate_voided`, `fx_conversion_created`, `fx_conversion_voided`, `fx_fetch_requested`, `fx_backfill_requested`.
- **Jobs:**
  - `finance.fx_fetch_scheduled` every 6 h; the first runs 5 min after start.
  - `finance.fx_fetch`, dedupe `fx:<Kyiv date>:<slot 0..3>`.
  - `finance.fx_backfill`: one job per window of ≤1 year, 30 s apart.
  - After new NBU rows: `enqueueValuationPending` (WP2).

## What downstream packages must call
- **WP11:**
  - Call `seedDemoRates(ctx)` first in `seedDemoFinance`.
  - For the demo exchange, call `createFxConversion` with a SYSTEM_ACTOR ctx and a deterministic uuid `operationId`; it needs an exact rate on its date.
  - Put `DEMO_MANUAL_RATE_REASONS` on the E2E English-pass strip list.
- **WP2:** `completeFxPendingLayers(tx, actor, {currency})` runs inside every manual-rate save transaction, after the reprice and the change log. `enqueueValuationPending(db)` runs after NBU inserts.
- **WP4 / WP5 / WP8:** keep using the core `rateFor` / `createRateResolver`. `fx_difference` entries feed line P. Use `formatRate` to display rates.
- **WP10:**
  - A finance-settings change to `fx.nbuEnabled` needs nothing else.
  - Exports with NBU rates must show `finance.notice.nbuSource`.
  - `listRateMatrix` and `listManualRateVersions` can back the `fx_rates` dataset.
- **Everyone:** never import `conversions-internal.server`, `rates-store.server`, `impact.server` or `demo-rates.server`, or the job logic of `nbu-fetch.server`, from pages, routes, commands or AI tools. The WP1 scanner enforces this.

## i18n
- 145 `financeFx.*` keys in uk and en, only in `finance-fx.ts`. The new one is `financeFx.result.rateAlreadyVoided`.
- Dynamic families: `financeFx.counterparty.*`, `financeFx.conversion.status.*`, `financeFx.nbu.status.*`.
- Shared `finance.*` keys are only used, never added.

## Deviations from the design
1. An exchange needs an exact rate on its date; a fallback is refused (`finance.error.noRate`).
2. A rate change on an exchange date reprices the exchange (reversal, then `v<n+1>`, logged).
   - Voiding a manual rate is refused (`financeFx.error.rateUsedByConversion`) when an active exchange depends on it and no other exact rate exists.
   - Both now hold under concurrency via the shared rate-date lock.
3. A reason is also required for corrections and over demo rows in the demo.
4. **Δ (changed this round):**
   - Δ = Σ(entries after the change, at the new rates) − Σ(entries before, at the old rates), in the reporting currency.
   - This covers entries whose converted value changed: the changed rate's date, the dates where it is or was the fallback, and every other currency when the reporting currency's own rate changes.
   - It also covers the entries the change itself posted or reversed (the exchange reprice).
   - P&L categories only; memo entries are excluded.
   - `affectedEntries` = distinct affected, reversed and added ids.
   - Not filtered by order completeness.
5. NBU history rows are written only when entries are affected, one per currency per fetch.
6. Double-submit protection:
   - Saving the same manual value again counts as a repeat (no version), whatever expectedVersion is sent.
   - Voiding a version already voided, with no newer version, gives "already voided".
   - `fx_rates` has no `operation_id`.
7. Limits I added: manual rates up to today+7; backfill from 2000-01-01, at most 5 years per request; a scale outside {1…10000} skips that row with a count.
8. No NBU toggle or buttons in the demo.
9. `completeFxPendingLayers` gets `{currency}` without a date.
10. The page action localizes error params (ISO date to dd.mm.yyyy; month to `10.2026` / `10/2026`).
11. `handlers()` takes an optional second `opts` argument for tests.
12. **New this round:** `repriceConversions` and `conversionsNeedingRate` live in the internal-only `conversions-internal.server.ts`, not in `conversions.server.ts`.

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

# Check results (all after the last code change)
- **`npx tsc --noEmit -p .`:** exit 0, no errors.
- **WP1 tests (`tests/stage6/fx`, 13 files, 95 tests):**
  - PGlite: 12 files passed, 1 skipped (the PG-only `concurrency-pg`); 89 tests passed, 6 skipped.
  - PostgreSQL 16 (`TEST_DATABASE_URL=$TEST_DATABASE_URL`): 13/13 files, 95/95 tests.
- **Full `npx vitest run`:**

  | | Files | Tests |
  |---|---|---|
  | PGlite | 226: 215 passed, 5 failed, 6 skipped | 2853: 2811 passed, 8 failed, 34 skipped |
  | PostgreSQL | 228: 224 passed, 4 failed | 2861: 2854 passed, 7 failed |

  - On PostgreSQL, all 7 failures are in WP0's `tests/stage6/core`: demo-reset ×2, hooks-jobs ×2, services ×1, settings-routes ×2.
  - On PGlite, the same 7 plus WP2's `tests/stage6/costing/page.test.ts` ×1. WP2 was mid-review, and that test passed in the later PostgreSQL run.
  - None is in a WP1 file or caused by a WP1 change.
- **`flock /tmp/stage6-build.lock npm run build`:** exit 0, "Demo DB template ready: build/demo-db-template", no server-only-module errors.
- **Playwright on the built demo:** 16 combinations (light/dark × uk/en × 320/375/390/1280). All returned HTTP 200 with no page errors and no horizontal scroll, and the padding is fixed. Results are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp1-fix/pw.json`.
- **Logs:** `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp1-full-pglite.log`, `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp1-full-pg.log`, `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/wp1-build.log`.