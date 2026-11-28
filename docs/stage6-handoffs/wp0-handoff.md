WP0 review round: all 13 findings were real, and all 13 are fixed with regression tests. None were rejected. All checks pass after the final change: tsc, Vitest on PGlite and on PostgreSQL 16, the build, and `drizzle-kit generate` (no schema changes). I ran only read-only git; nothing is committed. One follow-up for the lead: §14.5 of the design should list the new `:g<n>` fact-key generations (deviation 1). I did not edit the design because WP0 does not own it.

# Per-finding outcome

1. **FK `inventory_valuations.movement_id` → `inventory_movements` (minor): fixed.**
   - The FK is gone; the column is now `uuid("movement_id").unique()`, matching §6.2 and §17 ("Без FK — свідомо").
   - Migration 0012 was deleted and regenerated: the 0012 SQL, its snapshot and its journal entry. I then re-applied the hand-written `seq` block and the `stores`/`finance_state` inserts.
   - A diff against the old 0012 shows exactly one change: the FK statement is removed.
   - Regression test in `demo-reset.test.ts`: insert a valuation for a demo movement, then run an unfiltered `db.delete(inventoryMovements)`. It succeeds.

2. **Test file names vs §15 (minor): fixed.**
   - `store-scope-reset.test.ts` is split into `tests/stage6/core/store-scope.test.ts` (I17, the file §15 names) and `tests/stage6/core/demo-reset.test.ts` (the file seed.server.ts names).
   - The shared table list moved to `tests/stage6/core/stage6-tables.ts`.

3 and 9. **A reversed fact could never be posted again (major, reported twice): fixed.**
   - **Key generations** in `keys.ts`:
     - New helpers: `withGeneration(base, n=1)`, `generationOf(key, base)` and `isBaseFactKey(key)`.
     - Generation 1 is the unchanged §14.5 key; generation n > 1 is `<base>:g<n>`; its reversal is `<base>:g<n>:rev`.
     - `sale`, `fee`, `fxAdjustment`, `valuation`, `cogs`, `valuationCompletion` and `payout` take an optional `generation`.
     - `withPart` now rejects parts that are `rev`, `g<n>`, or contain `:`.
   - **`repostEntries`** is a new internal function, listed in `INTERNAL_POSTING_FUNCTIONS`. It takes entries with base keys:
     - if any generation is still active, the entry is skipped;
     - otherwise it posts generation max + 1.
   - **`postEntries`** now also returns `skippedReversed`, so a key whose only row is reversed is no longer folded silently into `skipped`.
   - **Tests:**
     - post → reverse → repost → reverse → repost, then reverse: the sum equals the amount in every "on" state and 0 in every "off" state.
     - Escaping of LIKE wildcards.
     - Generation and reversal keys are refused as base keys.
     - PG: four concurrent reposts produce exactly one generation 2.

4. **`postEntries` deadlock (minor): fixed.**
   - Rows are sorted by (store_id, idempotency_key) using code-unit order before the chunked insert.
   - New PG test: 3 rounds of 2000 keys posted in opposite orders concurrently.
   - I checked the test catches the bug: with the sort temporarily removed, round 0 failed with 40P01. With the sort in place it passes.

5. **`createRateResolver` window (minor): fixed.**
   - A date outside [from, to], or a currency that was not loaded (UAH excepted), now throws `RangeError` instead of answering "no rate".
   - A bad window also throws.
   - New `rateWindowOf(entries, targets)` builds the window from the entries' fx_on bounds, not from the report period.
   - Tests cover the late-entry case (fx_on before the report period) and resolver = rateFor on a window built from entries.

6. **0-decimal currency amounts in settings (minor): fixed.**
   - `superRefine` on `financeShippingForecastRowSchema` (amount) and `financeShippingVarianceSchema` (minAmount, lossMinAmount) rejects them with the message `amountWholeUnits`.
   - New error code `finance.error.amountWholeUnits` in uk and en, plus `FINANCE_ERROR_CODES`.
   - Test: JPY with cents fails on exactly three paths; JPY whole amounts and EUR with cents pass.

7. **`formatCompactMoney` unit boundaries (minor): fixed.** The unit is now chosen from the rounded value. Tests:

   | Input | Output |
   |---|---|
   | 999950.00 EUR (en) | €1m |
   | 999950.00 UAH (uk) | 1 млн грн |
   | 999999999.95 (uk / en) | 1 млрд / US$1bn |
   | 999.50 EUR (en) | €1k |
   | 999.49 EUR (en) | €999 |
   | -999949.99 EUR (en) | -€999.9k |
   | 1234567890123.00 EUR (en) | €1,234.6bn |

8. **F8 scanner bypasses (major): fixed.**
   - The scanner resolves every import to a repo path, whether it uses `~/`, a relative path, an extension or none, or a directory index.
   - It handles named imports (including aliases), `* as` namespaces, default imports, side-effect imports, dynamic `import()`, `export *` and `export {…} from`.
   - It builds a transitive exposure map from definitions and re-exports.
   - Rules on guarded surfaces:
     - any import, type imports included, of an internal-only module is flagged;
     - a named import of an internal function is flagged;
     - a namespace, dynamic, default or export-all import of any module that exposes an internal function is flagged.
   - Every `INTERNAL_POSTING_FUNCTIONS` entry now names an exact module. New stubs:
     - `app/modules/costing/revalue.server.ts` (`revalueBatchLines`, WP2)
     - `app/modules/returns/sync.server.ts` (`syncReturnCasesForOrder`, WP9)
   - Both are also in `INTERNAL_ONLY_MODULES`.
   - The self-check covers both reported bypasses, re-exports through real temp files, the allowed public imports, and comments.
   - A test checks that each internal function is defined in its module.

10. **`updateSetting` bypass for the `finance` key (minor): fixed.**
    - `updateSetting` throws for `finance`, even for the owner. The permission check still runs first, so staff and forged actors still get ForbiddenError.
    - New `writeFinanceSettingsVersion(tx, actor, input, expectedVersion?)`, used only by `saveFinanceSettings`.
    - Tests:
      - the owner's `updateSetting(finance)` throws and writes no history or change-log row;
      - only the two expected files mention `writeFinanceSettingsVersion`.

11. **`sumConverted` total (minor): fixed.** `total` is now `string | null`. It is null when entries exist but none could be converted; "0.00" means only a known zero. Tested.

12. **Discrepancy severity order (minor): fixed.** Ordering is now `case severity when 'critical' then 0 else 1 end`, then created_at desc, then id. Tested.

13. **Stale test-file pointers (minor): fixed.**
    - Fixed in `access.server.ts`, `contracts.ts` and `pages/settings.tsx`. The seed.server.ts pointer is now correct because the file exists.
    - New test: every `tests/stage6/**.test.ts` path named in `app/` must exist.

# Updated hand-off for the next engineers
The base is the implementer's report. Only what this round changed is restated; everything else stands as reported.

## Files
**New in this round:**
- `app/modules/costing/revalue.server.ts` (stub, owned by WP2)
- `app/modules/returns/sync.server.ts` (stub, owned by WP9)
- `tests/stage6/core/store-scope.test.ts`
- `tests/stage6/core/demo-reset.test.ts`
- `tests/stage6/core/stage6-tables.ts`

**Removed:** `tests/stage6/core/store-scope-reset.test.ts`.

**Changed in this round:**
- Schema and migration: `app/db/schema.ts`, `drizzle/0012_stage6_finance.sql`, `drizzle/meta/0012_snapshot.json`, `drizzle/meta/_journal.json` (0012 entry regenerated).
- Finance core: `keys.ts`, `entries.server.ts`, `contracts.ts`, `discrepancies.server.ts`, `settings.server.ts`, `labels.ts`, `access.server.ts` (comment).
- FX: `app/modules/fx/convert.ts`, `app/modules/fx/rate-for.server.ts`.
- Settings: `app/modules/settings/schema.ts`, `app/modules/settings/settings.server.ts`.
- Other: `app/lib/format.ts`, `app/i18n/messages/finance.ts` (448 keys per language), `app/pages/settings.tsx` (comment).
- Tests: `entries`, `concurrency-pg`, `fx-conversion`, `decimal-periods`, `services`, `settings-routes` and `access-scanner` under `tests/stage6/core/`.

**Core folder** `app/modules/finance/core/` has 19 files:
- access.server, change-log.server, closed-month.server, contracts, details, discrepancies.server
- entries.server, fakes, keys, labels, locks.server
- profit-label (.ts and .server.ts), settings.server, snapshots.server, states, store.server
- waybills (.ts and .server.ts)

## Schema (one migration, `0012_stage6_finance`, journal idx 12)
- Same as the implementer reported, except `inventory_valuations.movement_id` is now `uuid null unique` with no FK.
- The only FKs into `inventory_movements` are the pre-existing stage-5 ones (none from stage 6).
- The hand-written §6.4 `inventory_movements.seq` statements and the `stores('default')` / `finance_state` inserts are re-applied.
- `drizzle-kit generate` reports "No schema changes".

## Public API: changes and additions (all other signatures unchanged)
**keys.ts**
- `withGeneration(baseKey: string, generation = 1): string`: generation 1 is the base key, n > 1 is `<base>:g<n>`; RangeError for a reversal or generation key, or n < 1.
- `generationOf(key: string, baseKey: string): number | null`
- `isBaseFactKey(key: string): boolean`
- `financeKeys.sale(saleId, part, generation?)`
- `financeKeys.fee(feeId, generation?)`
- `financeKeys.fxAdjustment(id, generation?)`
- `financeKeys.valuation(id, part?, generation?)`
- `financeKeys.cogs(id, part?, generation?)`
- `financeKeys.valuationCompletion(id, part?, generation?)`
- `financeKeys.payout(id, generation?)`
- Parts must match `[A-Za-z0-9_.-]{1,64}` and may not be `rev` or `g<n>`.
- Any key, including versioned ones such as `cb:…:v1`, can take a generation through `withGeneration`.

**entries.server.ts**
- `PostEntriesResult = {inserted, skipped, skippedReversed, late}`
- `postEntries(tx, actor, entries, {now?}): Promise<PostEntriesResult>`: rows are inserted in (storeId, idempotencyKey) order.
- `repostEntries(tx, actor, entries /* base keys */, {now?}): Promise<RepostEntriesResult = PostEntriesResult & {reposted}>`
  - The caller must hold the fact's lock (FINO).
  - **WP4 must use this function for every fact that can become valid again:** test orders when includeTestOrders changes, and orders going from excluded to recognized.
- `reverseEntry`, `reverseEntries` and `activeEntryRefs` are unchanged.

**fx**
- `createRateResolver(db, input: RateWindow, opts): Promise<RateResolver>`
  - `RateWindow = {currencies, from, to}` are **fx_on bounds**, not report bounds.
  - `rateFor` and `scaled` throw RangeError for a date outside the window or a currency that was not loaded.
- `rateWindowOf(entries: {currency, fxOn}[], targets?: string[]): RateWindow | null`
- `sumConverted(...): {total: string | null, converted, unconverted[]}`: total is null when nothing could be converted.

**Settings**
- `updateSetting(db, actor, "finance", …)` throws (permission check first). Finance settings are saved only through `saveFinanceSettings`.
- `writeFinanceSettingsVersion(tx, actor, input, expectedVersion?)` is for the core only (test-enforced).
- The `finance` schema rejects cents in 0-decimal currencies with the message `amountWholeUnits`.

**Other**
- `formatCompactMoney` picks its unit from the rounded value.
- `listDiscrepancies` returns critical items first.
- `FINANCE_ERROR_CODES` adds `amountWholeUnits`.

## Contracts
- `INTERNAL_POSTING_FUNCTIONS` adds `repostEntries`, and its paths are now exact:
  - `revalueBatchLines` → `~/modules/costing/revalue.server`
  - `syncReturnCasesForOrder` → `~/modules/returns/sync.server`
- `INTERNAL_ONLY_MODULES` adds those two modules.
- Package owners must define these functions in exactly these files. Moving one needs a core integration round.

## Stubs and owners
Same as the implementer's table, plus:

| Stub | Owner | Behaviour now |
|---|---|---|
| `costing/revalue.server.ts` `revalueBatchLines(tx, actor, batchId)` | WP2 | no-op |
| `returns/sync.server.ts` `syncReturnCasesForOrder(tx, actor, orderId)` | WP9 | no-op |

## Unchanged from the implementer's report
Enumerations, i18n modules, routes and access rules, jobs, hook points, package.json and the SIZES rows.

## Deviations from the design
Implementer deviations 1–11 still apply. New:

1. **§14.5 and F2:** fact keys gain generations (`<key>:g<n>`, n ≥ 2, always posted through `repostEntries`). Generation 1 is the §14.5 format exactly. The lead should add this to §14.5.
2. **`inventory_valuations.movement_id` has no FK**, following §6.2 and §17. The implementer had added one.
3. **`updateSetting` refuses the `finance` key.** Finance settings are written through `writeFinanceSettingsVersion`, which only `saveFinanceSettings` uses.
4. **`createRateResolver` throws outside its window** instead of answering "no rate".
5. **`sumConverted.total` is nullable.**
6. **New error code `amountWholeUnits`** in `finance.error.*`.
7. **Two new stubs:** costing/revalue.server.ts and returns/sync.server.ts.

# Check results (all after the final change)
- `npx tsc --noEmit -p .`: exit 0, no errors. `npm run typecheck`: exit 0.
- `npx vitest run` (PGlite): 163 files, 162 passed and 1 skipped (the PG-only `concurrency-pg.test.ts`); 2188 tests, 2174 passed and 14 skipped.
- `TEST_DATABASE_URL=$TEST_DATABASE_URL npx vitest run` (PostgreSQL 16, already running): 163/163 files and 2188/2188 tests passed.
- `npm run build`: exit 0, with only the usual React Router future-flag and chunk-size warnings. "Demo DB template ready: build/demo-db-template".
- `npx drizzle-kit generate`: "No schema changes, nothing to migrate".
- Compared with the implementer's run (162 files, 2172 tests), this round adds 1 file (from the split) and 16 tests.

Migration backups made before regenerating are in `/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/mig/`.