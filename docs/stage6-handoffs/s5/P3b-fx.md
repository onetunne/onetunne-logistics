P3b hand-off: S5, R1-00 (major). Manual rates in closed months.

## R1-00. A rate an open month needs, dated in a closed month, could not be entered

**What was wrong.** An entry of an open month can have an `fx_on` date inside an already closed month:
- revenue and fees use the payment date (R1/D-25);
- late entries and reversals keep their original date.

The ■ checklist item `rates_for_display_currencies` blocks the close until each such date has a rate. But `saveManualRate` called `assertMonthOpen` on the rate date, and NBU is off by default (D-4). So the owner could close the next month only by reopening the previous one and closing it again, which creates a new snapshot version. The checklist showed «EUR: 1» but not the missing date.

**The fix.**

`app/modules/fx/manual-rates.server.ts`, `saveManualRate`:
- In a closed month a rate can only be **added** on a date that has no rate at all. That means no manual or automatic rate on the date and no fallback rate (`pickRate` returns "no rate").
- A reason is required.
- New helper `closedMonthGap`:
  - a rate already exists on the date or as a fallback → `financeFx.error.closedMonthRateExists` (409, params `month`, `currency`, `date`, `rateDate`);
  - no reason → `financeFx.error.reasonRequired`;
  - an active currency exchange exists on that date and currency → `finance.error.monthClosed`. This is a defensive check: an exchange needs exact rates, so it should not occur. Without it, re-pricing would post entries into the closed month.
- Proof that existing rates do not change: take a date d′ in (d, d+fallbackDays]. Its previous rate, if any, is dated in (d, d′], which is closer than d, so it stays. Rows in [d′−fb, d) are empty. So the new rate only fills dates that had no rate.
- Kept as before: double submission of the same form gives "unchanged"; CAS works the same; the change log row is written with the reason. `audit_log` gets `closedMonth: true`. I first stored the month string there, but the PD redactor turns ISO dates into «[phone]», so I switched to a boolean.
- Completion of `fx_pending` layers works as for an NBU rate that arrives late: late entries posted in an open month (the existing system path).
- `voidManualRate` in a closed month is still always refused.

Locks (lock order: FIOP → FIPE):
- `lockRateDates` (FIOP `fx-rate:<CUR>:<date>`), then for a date in a past month the new `lockClosedMonthRates` (FIOP `fx-rate-closed:<CUR>`, in `rate-lock.server.ts`), then `lockFinancePeriodShared` (FIPE), then `isMonthClosed` read under that lock.
- The currency lock serialises two closed-month additions on nearby dates. Without it, both could check "no rate" at the same time, and the second would change the fallback rate the first had just created.
- A closed month that is not a past month (clock skew) is refused, as before.

**Closed months stay unchanged:**
- final snapshots are not touched (closed-month reports read only from snapshots);
- November's entries do not change;
- `assertMonthOpen` for entries, expenses and exchanges is unchanged.

**Owner guidance on the rates page.**
- `app/modules/fx/queries.server.ts`:
  - `getRateDateMonth(ctx, date)` returns whether the date's month is closed;
  - `listRatesNeededByOpenMonths(ctx)` lists (currency, date, number of entries, `monthClosed`) for rates that entries of non-closed months lack. It counts like `computeChecklistFacts` (entry currency plus every display currency, fallback counted). Newest dates first, at most `NEEDED_RATES_LIMIT` = 30 rows plus a total.
  - Both call `requireFinance` first.
- `app/pages/finance-rates.tsx`:
  - new card «Курси, потрібні записам відкритих місяців»: date, «закритий місяць» badge, currency, entries, and a «Ввести вручну» link;
  - in «Курс вручну», when the date's month is closed, a banner:
    - no rate on the date: explains why adding is allowed (needed by open-month entries; snapshots and other rates do not change);
    - a rate exists: says it cannot be changed or voided without reopening the month;
  - in a closed month the reason field is required and the void form is hidden;
  - `rateDate` in errors is shown in the locale's date format.
- `app/i18n/messages/finance-fx.ts`: `closedMonthRateExists`, `financeFx.closed.*` and `financeFx.needed.*` in uk and en.
- The `periods` module is not changed; the checklist text was not strictly needed.

**Regression tests.**
- `tests/stage6/fx/closed-month-rates.test.ts` (PGlite, 6 tests). It reproduces the reviewer's scenario with the real `closeMonth`:
  - November is closed; December entries have `fx_on` 28.11. December is blocked with `{UAH:1, EUR:2}` and the list shows EUR 28.11 as a closed-month date.
  - Without a reason → `reasonRequired`; staff → `ForbiddenError`.
  - The owner adds the rate: `affectedEntries` 1, Δ 990.00 UAH. November snapshots and all entries are byte-identical before and after. Change log and audit rows are written. The checklist is ok and December closes.
  - Replacing a manual rate on the date, an NBU rate on the date, or a date covered by a fallback → `closedMonthRateExists`. Void → `monthClosed`.
  - "Only fills gaps": every date that had a rate keeps the identical result.
  - Defensive exchange check → refused, nothing written.
- `tests/stage6/fx/closed-month-rates-pg.test.ts` (PostgreSQL, 2 tests):
  1. Another session holds `fx-rate-closed:EUR` and has inserted an uncommitted rate for 25.11. A save for 28.11 waits on the lock (`pg_stat_activity`). After commit it is refused with `rateDate` 25.11.
  2. Another session holds FIPE exclusive and is marking October closed. A save for 14.10 waits, then reads the month as closed and is refused (fallback 12.10 exists). A save on 03.10, which has no rate, is allowed.
- `tests/stage6/fx/page.test.ts` gains 1 test: banners, no void button in a closed month, the «needed» list in uk/en, the localized error.

**Existing tests that encoded the old behaviour, changed:**
- `tests/stage6/fx/manual-rates.test.ts`, test «closed month…»: it expected a rate on 15.10 (no rate at all) to be refused. It now adds 13.10 before the close and expects `closedMonthRateExists` for 15.10 (fallback) and 13.10 (replacement).
- `tests/stage6/fx/page.test.ts`, the save test: the same change, plus void → `monthClosed` with a readable month. The underlying rule changed on purpose (R1-00).

**Mutation proof** (each file temporarily reverted, then restored; sha256 checked):
- `manual-rates.server.ts` back to HEAD: 5 tests fail (4 in closed-month-rates, 1 in manual-rates).
- `closedMonthGap` disabled: 5 fail.
- Exchange check disabled: 1 fails.
- `lockClosedMonthRates` removed: PG test 1 fails (no wait).
- `isMonthClosed` read before the FIPE lock: PG test 2 fails (the save succeeded).
- `finance-rates.tsx` back to HEAD: 2 page tests fail.
- Restored hashes:
  - `manual-rates.server.ts` 6f60e92a1cc15c021b957f9776e8e6640d8e8ac5c4a9ef2112849d3e95cd4bd7
  - `finance-rates.tsx` 81902c1ff4bb367868784c5775d8f0ba5b30d1ed82fcdb6391af5fa49bc4dd32

`tests/stage6/reference/model/fx.ts` has no closed-month rule, so it is unchanged.

## Files
Modified:
- /home/user/onetunne-logistics/app/modules/fx/manual-rates.server.ts
- /home/user/onetunne-logistics/app/modules/fx/rate-lock.server.ts
- /home/user/onetunne-logistics/app/modules/fx/queries.server.ts
- /home/user/onetunne-logistics/app/pages/finance-rates.tsx
- /home/user/onetunne-logistics/app/i18n/messages/finance-fx.ts
- /home/user/onetunne-logistics/tests/stage6/fx/manual-rates.test.ts
- /home/user/onetunne-logistics/tests/stage6/fx/page.test.ts

Created:
- /home/user/onetunne-logistics/tests/stage6/fx/closed-month-rates.test.ts
- /home/user/onetunne-logistics/tests/stage6/fx/closed-month-rates-pg.test.ts

## Tests run
- PGlite: tests/stage6/fx, tests/stage6/periods, tests/i18n, tests/stage6/invariants, tests/stage6/core/settings-routes.test.ts, tests/stage6/analytics/month-close-flow.test.ts — 27 files passed, 3 skipped (PG-only); 214 tests passed, 12 skipped.
- PGlite: tests/stage6/reports/snapshots.test.ts (it also calls `saveManualRate`) — 9/9 passed.
- PostgreSQL (`TEST_DATABASE_URL`): tests/stage6/fx and tests/stage6/periods — 20 files, 139/139 passed, including the new PG file (2/2).
- `npx tsc --noEmit -p .` is clean for my files. The only errors are in another package's in-progress file, `tests/stage6/order-finance/s5-recipient-waybills.test.ts` (the `forecast.basis` string type).
- Build not run: no route or config change.

## Deviations (ready to paste into docs/stage6-design.md)

§21.5 «Відхилення кроку S5 (P3b — ручні курси в закритих місяцях, R1-00)»:
- «§3.4 / §5.3 «ручні курси, датовані закритим місяцем, відхиляються» уточнено. У закритому місяці ручний курс можна ДОДАТИ на дату, де курсу немає зовсім: ні ручного чи автоматичного на дату, ні запасного за §5.4. Причина обов'язкова; пишеться історія змін (`fx_rate`, create) і `audit_log` (`closedMonth: true`). Причина: записи ВІДКРИТИХ місяців можуть мати дату курсу в закритому місяці — виручка й комісії за датою оплати (R1/D-25), пізні записи й сторно за справжньою датою. Пункт ■ «Є курси для всіх валют показу» вимагає курс на цю дату, а НБУ типово вимкнено (D-4). Без цього наступний місяць не закрити без повторного відкриття попереднього. Такий курс не змінює жодного чинного курсу, бо лише заповнює дати без курсу: для d′ ∈ (d, d + fallbackDays] попередній курс, якщо був, ближчий за d. Знімки закритого місяця не змінюються. Замінити чи анулювати наявний курс закритого місяця, зокрема дату із запасним курсом, — відмова (`financeFx.error.closedMonthRateExists` із датою чинного курсу; анулювання — `finance.error.monthClosed`). Чинний обмін валюти на цю дату — відмова (обмін потребує точного курсу; перерахунок провів би записи закритого місяця). Шари оцінки складу `fx_pending` завершуються так само, як після пізнього курсу НБУ: пізніми записами відкритого місяця. Блокування: `fx-rate:<CUR>:<дата>` → для дати минулого місяця ще `fx-rate-closed:<CUR>` (FIOP, `lockClosedMonthRates`; додавання однієї валюти в минулих місяцях послідовні) → FIPE спільно → стан місяця читається під FIPE. Сторінка «Курси»: картка «Курси, потрібні записам відкритих місяців» (дата, валюта, кількість записів, позначка «закритий місяць», посилання «Ввести вручну»); у «Курс вручну» для дати закритого місяця — пояснення, причина обов'язкова, кнопки анулювання немає. Тести: tests/stage6/fx/closed-month-rates.test.ts, closed-month-rates-pg.test.ts, page.test.ts.»

§3.4, replace the sentence «Поки місяць закритий: створення/зміна/анулювання ручних записів, ручних курсів, …» with:
- «Поки місяць закритий: створення/зміна/анулювання ручних записів, ручної собівартості, датованих цим місяцем, а також ЗМІНА й анулювання ручних курсів **відхиляються** («Жовтень 2026 закрито. …»). Виняток (S5, R1-00): ручний курс можна ДОДАТИ на дату закритого місяця, де курсу немає зовсім (ні на дату, ні запасного), з причиною. Він потрібен записам відкритих місяців із датою курсу в закритому місяці, нічого чинного не змінює, знімків не змінює.»

§5.3, replace «дата в закритому місяці — відмова (§3.4)» with:
- «дата в закритому місяці — лише додати курс на дату без жодного курсу, з причиною; змінити чи анулювати — відмова (§3.4)».

§17.8 / §20.3, add:
- «FIOP `fx-rate-closed:<CUR>` — ручний курс на дату минулого місяця (після `fx-rate:<CUR>:<дата>`, до FIPE).»

§22.2, accepted limitation:
- «Курс, доданий на дату закритого місяця, змінює «Живий перерахунок, не знімок» закритого місяця у валюті показу без знімка (записи без курсу стають перерахованими) і завершує шари `fx_pending` того місяця пізніми записами відкритого місяця. Знімки й чинні курси не змінюються.»

## Known limitations
- The «needed» list on the rates page groups every entry of the non-closed months by (currency, fx_on, month). It is one query and is not paged (30 rows plus the total).
- The `finance_change_log` row for a closed-month addition looks like an ordinary create. The closed-month marker is only in `audit_log`, because the `fx_rate` change-log field whitelist is in core.
- The checklist item itself still shows only counts per currency. The dates are on the rates page.

## REQUESTS
1. Docs owner: paste the texts above into docs/stage6-design.md (§3.4, §5.3, §17.8/§20.3, §21.5, §22.2). Optionally add a step to docs/stage6-testing.md: close November, then add the 28.11 rate from «Курси, потрібні записам відкритих місяців», then close December.
2. Core, optional: add a field such as `closedMonth` (bool) or `month` to `CHANGE_LOG_FIELDS.fx_rate` in app/modules/finance/core/change-log.server.ts, so the change log itself marks closed-month additions.
3. WP6 periods, optional: when `rates_for_display_currencies` is blocked, add a «Фінанси → Курси» link to its text in app/pages/finance-periods.tsx and the finance-expenses i18n, pointing to the dates list.
