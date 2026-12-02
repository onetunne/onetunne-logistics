Hand-off: P5a (partners), stage 6 S5. Findings R5-18, R5-19 and R8-30 are fixed. Each fix has a regression test, and each test failed when I temporarily reverted the fix. All partner tests pass on PGlite and on PostgreSQL.

## R5-18: commission adjustment for a late-read fact was dated "today"

**What was wrong.** `syncPartnerCommission` dated an adjustment only from facts no older than the partner's last active event. A refund that happened before recognition but was read late matched no such fact, so the adjustment fell back to `changeDate: lastFactOn ?? today`. It landed in the wrong (possibly closed) month with `fx_on` = today. In the reviewer's case it was dated 02.12 instead of 05.10.

A related mis-dating, noted by the reviewer: an earlier owner attribution decision (`source = owner`) counted as a fresh fact on every later sync. A dispute that was read later but decided before that decision was therefore dated by the decision.

**Fix** (`app/modules/partners/sync.server.ts`):
- New pure exported function `lateFactDate()`. When no fact is newer than the last event, it picks the latest known fact, never today:
  - a sale before recognition, or amounts confirmed by the owner: the recognition date, flagged as late completion (R3, the same rule WP4 uses);
  - a sale after recognition: max(Kyiv date, recognition date) (R2);
  - a lost or accepted dispute: max(`decidedOn`, recognition date). With no `decidedOn` it uses the date of `statusChangedAt ?? firstSeenAt`. Won or open disputes are ignored.
  - When a pre-recognition and a post-recognition fact give the same date, R2 wins (no late flag).
- The current partner's adjustment or cancellation is posted with `is_late_completion = true` only when that date came from a pre-recognition fact. `fx_on` stays the event date.
- An owner decision now counts as a fact only on the day it is made, that is when it is applied in the same transaction (`businessDate(decidedAt) === today`).
- Closed months are handled as before by `postEntries` (`is_late`). The file header comment is updated.

**Regression tests:** `tests/stage6/partners/late-fact-date-db.test.ts` (4 tests):
1. The reviewer's scenario through the real WP4 path (`handOver` 05.10, then a refund at 05.10 08:00Z, then `syncOrderFinance` with now = 02.12). Result: event 2 is an adjustment of −4.50 dated 2026-10-05; the entry is +4.50 with `recognizedOn`/`fxOn` 2026-10-05 and `isLateCompletion` true.
2. A return on 10.10 (after recognition), read on 28.11, after events dated 20.11 and 25.11 by owner decisions → adjustment −2.70 dated 10.10, `fx_on` 10.10, not late.
3. Owner confirms the same partner on 20.11; a lost dispute decided 15.11 is read on 28.11 → cancellation dated 15.11, not 20.11.
4. A pure test of `lateFactDate` covering every branch.

**Mutation proof:**
- Fallback disabled (`if (false && lastFactOn === null …)`): tests 1 and 2 fail.
- Old owner-decision condition restored: test 3 fails.
- File restored; sha256 `6ff29cd6…46ef206` matched before and after.

## R5-19: partner list column showed gross accruals

**What was wrong.** The list column «Нараховано» showed `ledger.accrued`, which sums accrual events only. A fully cancelled commission still showed 11,70.

**Fix** (`app/pages/finance-partners.tsx`, `app/i18n/messages/partners.ts`):
- The column is now «Нараховано (з коригуваннями)» / "Accrued (net of adjustments)" and shows `net`. Translation key: `partners.list.net`, which replaces `partners.list.accrued`; it was used only on this page.
- When adjustments are not zero, a second caption line shows «у т.ч. нараховано … · коригування …». This reuses the detail page's key `partners.commissions.breakdown` and the same `Stack` + caption markup, so it fits at 320 px.
- No service changes: `LedgerTotals` already carried `net` and `adjustments`.

**Regression test:** `tests/stage6/partners/list-net-page.test.ts` (2 tests, SSR in uk and en):
- Accrual 11.70 followed by a full refund renders "Нараховано (з коригуваннями) 0,00 EUR у т.ч. нараховано 11,70 EUR · коригування -11,70 EUR" and the en equivalent "€0.00 incl. accrued €11.70 · adjustments -€11.70".
- Without adjustments, only the net amount shows, with no breakdown line.

**Mutation proof:** rendering `l.accrued` instead of `l.net` makes test 1 fail. File restored; sha256 `f50b0ff6…b999e` matched before and after.

## R8-30: partner row FOR UPDATE could deadlock with an order sync holding FINO

**What was wrong.** `addPartnerCode` locked the partners row FOR UPDATE and then took FINO through `resyncOrders` → `lockFinanceOrders`. An order sync holding FINO that inserts a row with an FK to that partner needs FOR KEY SHARE, which conflicts with FOR UPDATE. That is a lock cycle.

**Fix** (`app/modules/partners/partners.server.ts`): `.for("no key update")` on the partners row in `addPartnerCode`, `addPartnerRate` and `updatePartner`, with a comment.
- The partner's key never changes, and the `version` CAS still serializes `updatePartner`.
- NO KEY UPDATE still conflicts with itself and with FOR UPDATE, so owner actions on the same partner remain serialized.
- The verifier pointed out that only `addPartnerCode` can close the cycle. The other two were changed for consistency and to block less.

**Regression test:** `tests/stage6/partners/lock-order-pg.test.ts` (PostgreSQL only):
- T2 takes FINO(o).
- `addPartnerCode` (code DLKB, which order o carries) locks the partner row and queues on FINO. The test detects this by polling `pg_stat_activity` for an advisory-lock waiter.
- T2 then inserts into `partner_commission_events` with an FK to the partner and rolls back on purpose.
- Expected: T2 reaches its own rollback, `addPartnerCode` succeeds with both codes present, and no stray event remains.

**Mutation proof:** with FOR UPDATE restored, `addPartnerCode` is rejected with cause code 40P01 (deadlock detected, thrown from `pg_advisory_xact_lock`), and the test fails. File restored; sha256 `4c9bd746…282f3` matched before and after.

## Files
- **Modified:**
  - `app/modules/partners/sync.server.ts`
  - `app/modules/partners/partners.server.ts`
  - `app/pages/finance-partners.tsx`
  - `app/i18n/messages/partners.ts`
- **Created:**
  - `tests/stage6/partners/late-fact-date-db.test.ts`
  - `tests/stage6/partners/list-net-page.test.ts`
  - `tests/stage6/partners/lock-order-pg.test.ts`
- **Not changed:** `tests/stage6/reference/model/partners.ts` (it does not model adjustment dates) and `app/pages/finance-partner.tsx`. No existing test was changed or weakened.

## Tests run (all with `--maxWorkers=1`)
- **`tests/stage6/partners` on PGlite:** 11 files passed, 2 skipped (PG-only); 107 tests passed, 7 skipped.
- **`tests/stage6/partners` on PostgreSQL** (`TEST_DATABASE_URL` set): 13 files and 114 tests passed.
- **Cross-module, PGlite:** `tests/stage6/partners` + `tests/stage6/golden` + `order-finance/golden-cases` + `settings/finance-settings-sync` + `order-finance/services-pages`: 20 files passed, 2 skipped; 179 tests passed, 7 skipped.
- **Demo/analytics/export:** `demo/scenarios`, `analytics/parity-i5`, `reports/export-datasets`: 3 files, 84 tests passed.
- **Scanners and invariants:**
  - `fx/internal-scanner`, `ui/i18n-css-safety` and `invariants`: all passed.
  - `core/access-scanner`: 1 failure, not mine. It flags `app/modules/fx/rate-lock.server#lockClosedMonthRates`, another package's in-progress file. My new export `lateFactDate` is pure and is not flagged.
- **Type check:** `npx tsc --noEmit -p .` is now clean. An earlier run showed errors only in other packages' in-progress files (`tests/stage6/reports/fixtures/export-memory-child.ts`, `tests/stage6/reports/pnl-export-state.test.ts`).
- **Build:** not run (not needed).

## Deviations for §21.5, ready to paste
«Відхилення кроку S5 (P5a — партнери):
1) Дата коригування / скасування винагороди поточного партнера (R5-18). Коли жоден факт не новіший за останню чинну подію партнера (факт прочитано із запізненням), дата — найпізніший відомий факт замовлення, а не «сьогодні»:
   - продаж до визнання (і суми, підтверджені власником) — дата визнання з is_late_completion = true (R3, як продажі WP4);
   - продаж після визнання — max(дата Києва, дата визнання) (R2);
   - програний / прийнятий спір — max(decided_on, дата визнання), без decided_on — дата status_changed_at / first_seen_at.
   fx_on — дата події. Дата може бути пізнішою за справжню дату факту (не раніше за неї й не пізніше за останню подію) — наслідок прийнятого правила «одне коригування на (партнер, валюта) за синхронізацію». Рішення власника про атрибуцію датує коригування лише в день рішення (його застосовує синхронізація тієї ж транзакції); пізніше воно не є «подією».
2) Список партнерів (R5-19): колонка «Нараховано (з коригуваннями)» — чиста винагорода (нарахування + коригування / скасування). Коли коригування ≠ 0, під сумою — «у т.ч. нараховано … · коригування …», як у картці партнера.
3) Блокування рядка партнера (R8-30): addPartnerCode, addPartnerRate і updatePartner беруть FOR NO KEY UPDATE замість FOR UPDATE. Дії власника над партнером так само серіалізуються (а updatePartner — ще й CAS за version), але FK-перевірки (FOR KEY SHARE) синхронізацій замовлень під FINO не чекають на рядок партнера — без циклу «рядок партнера → FINO» проти «FINO → KEY SHARE» (40P01).»

## Known limitations
- One adjustment per sync. If a fresh fact and an older late-read fact arrive together, the adjustment takes the fresh fact's date (≥ the older fact's true date). Splitting adjustments by date was not done because it would change the accepted one-adjustment rule.
- `removalDate` for a previous partner whose automatic attribution changed is still "today" (unchanged; outside the finding).
- Re-posted events (`repostEntries` after re-inclusion) still get `isLateCompletion = false` (unchanged behaviour).
- Undated causes (only `displayFinancialStatus = REFUNDED` with no sale rows) are dated by the latest dated fact.

## REQUESTS
- **Docs owner:** add deviation text 1–3 above to `docs/stage6-design.md` §21.5. In the `CLAUDE.md` «Етап 6» notes on partners, optionally mention that the partners row is locked FOR NO KEY UPDATE.
- **FX package owner:** `tests/stage6/core/access-scanner.test.ts` currently fails on `app/modules/fx/rate-lock.server#lockClosedMonthRates`. It needs registering in the F8 registry or an audit entry.