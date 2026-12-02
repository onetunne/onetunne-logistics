WP11 PART B HAND-OFF (Engineer B1, step S3: closed demo month, owner invoice sample, demo memory). Branch claude/stage-6-finance-analytics. No commits and no git command that changes the tree. No external systems were contacted, render.yaml and Render were not touched, and all data is fictional.

## Summary
- **Closed month.** The seed's last step closes M2 (the month before last) through the real WP6 `closeMonth`. It writes 5 final snapshots, one per display currency, and the month shows «Чистий прибуток». One manually saved snapshot follows (UAH, version 2).
- **Idempotent.** Reseeding writes no new snapshot versions. Reset removes periods and snapshots, and the next seed produces the same snapshot hashes.
- **Old demo databases.** A demo DB seeded before this step gets the close once, for its own month.
- **Owner sample.** The sample now covers every §19 п. 9 import path and imports through the real WP5 services, as CSV and as XLSX.
- **Memory.** At a 192 MB heap cap the peak is 460–475 MB, below the ~480 MB threshold, so the seed was not made lighter.
- **Results.** All targeted tests pass on PGlite and PostgreSQL. All 16 mutants were killed. The visual check passed.

## Files
Modified (mine):
- `app/db/seed/demo-finance.server.ts`
- `app/modules/finance-import/sample.server.ts`
- `tests/stage6/demo/scenarios.test.ts`
- `tests/stage6/demo/reseed-reset.test.ts`
- `tests/stage6/demo/stage5-and-dates.test.ts`

New:
- `tests/stage6/demo/closed-month.test.ts` (8 tests)
- `tests/stage6/demo/month-boundaries.test.ts` (6 tests)
- `tests/stage6/import/sample.test.ts` (4 tests)

Docs, append only (`docs/stage6-design.md`):
- §20.2: an «Крок S3 (WP11b …)» paragraph after the WP11a paragraph;
- §20.3: a PostgreSQL sentence;
- §21.5: a new subsection «Відхилення кроку S3 (WP11b …)» with 7 items, placed after the WP8 S2 subsection.

Not touched: `seed.server.ts`, `demo-data.ts`, `contracts.ts`, schema, migrations, i18n (no new UI text).

Scratch test `tests/_verify_b1_close.test.ts` is deleted. Temp demo data dirs are deleted. `tests/_verify_r5` and `tests/_verify_r6` are old empty dirs that are not mine.

## Public API
**`app/db/seed/demo-finance.server.ts`.** These are seed functions, not finance services. Pages and routes must not import them.
- `seedDemoFinanceDetailed(ctx): Promise<DemoFinanceSeedResult>` now returns an extra field:
  - `close: DemoCloseResult | null`. It is null when the close step did not run in this call.
- `export interface DemoCloseResult { month; closedNow: boolean; status: "open"|"closed"; netProfitEligible: boolean; finalSnapshots: number; manualSnapshotNow: boolean; refusal: string|null }`
- `export const DEMO_FINANCE_CLOSE_STEP = "close"`. The audit row is `demo.finance_step` with details `{step:"close", closed, refusal}`.
- `export const DEMO_CONFIRM_REASON = "(демо) витрати місяця внесено"`. This is the reason written on the M2 checklist confirmations.
- Internal, not exported: `seedClosedMonth(ctx, month)` and `demoConfirmedMonth(db)`.

Seed order, steps 1–15 unchanged from WP11a:
1. Step 16, `confirmMonthItems(M2)`, now runs only while M2 is not closed.
2. **Step 17 (new):** `seedClosedMonth(ctx, cal.m2)`.
   - Guard: `loadPeriodRow(M2).status !== "closed"`.
   - Calls `closeMonth(ownerCtx(ctx), {month})`.
   - If M2 is closed and has no `source='manual'` snapshot, it adds one in a single transaction: `buildReportData(kind month, M2, reportingCurrency)`, then `saveReportSnapshot(tx, DEMO_FINANCE_OWNER, {source:"manual", isFinal:false, …})`.
   - Writes the close-step marker once.
   - If `closeMonth` throws a `DomainError`, the step logs a warn `demo.finance_close_refused` (code only) and writes the marker with `refusal`. The demo keeps starting and the close is not retried. Any other error is thrown, as in the other steps.
3. Step 18: the `demo.finance_seeded` marker, now with details `{orders, shipments, monthClosed}`.

Old demo DB path:
- If `demo.finance_seeded` exists and there is no close marker, the seed finds M2 from `finance_change_log`: the earliest row with entity `period`, action `confirm`, actor `demo-owner` and reason `DEMO_CONFIRM_REASON`.
- It then runs `seedClosedMonth` for that month. It does not use the month before last relative to the current date.
- If no such row is found, it writes the marker with refusal `no_demo_month`.
- A month the owner reopens later is not closed again.

**`app/modules/finance-import/sample.server.ts`.**
- Services (`requireFinance("view")` first, demo mode only, otherwise `NotFoundError`):
  - `loadDemoSampleLines(ctx)` now returns only shipments **without a fact**. "Without a fact" means the shipment has no charge or credit line, other than ignored ones, in an active carrier document. At most 30 rows, newest first.
  - **New:** `loadDemoSampleCancelled(ctx): Promise<DemoSampleLine|null>`. The newest cancelled test-carrier waybill without a fact.
- `buildDemoSample` is a delegating service.
- Pure:
  - **New:** `demoSampleRows(lines, today, {cancelled?})`.
  - `demoSampleTable(lines, today, {cancelled?})` is a compatible extension.
- New constants:
  - `DEMO_SAMPLE_EXCEL_NUMBER = "2,0451E+13"`
  - `DEMO_SAMPLE_SERVICE_DELIVERY`, `DEMO_SAMPLE_SERVICE_STORAGE`
  - `DEMO_SAMPLE_SERVICE_CREDIT = "Кредит-нота: коригування вартості доставки"`
  - `DEMO_SAMPLE_CREDIT_PERMILLE = 100n`

Sample row order:
1. Shipments without a fact. Every fifth row is +20 %.
2. A duplicate of row 1 → `duplicate_in_file`.
3. A credit note for row 1's waybill, −10 % of its amount, type `credit`. No `credit_without_charge`.
4. The cancelled waybill → `shipment_cancelled`. If none exists the row is omitted; no number is invented.
5. `2,0451E+13` as text in both CSV and XLSX → `invalid_number`.
6. Storage without a number → `no_number`, posted as `shipping_unallocated`.
7. `TEST0000000000` → `unmatched_waybill`.
8. «Разом» = sum of all rows, so no `invoice_total_mismatch`.

The extra rows are dated today, which is an open month. The access scanner passes.

## Tables written by the new step
- `finance_periods`: M2 closed, `net_profit_eligible` true, `closed_by` demo-owner, `snapshot_id` = the UAH final snapshot, `checklist.closing`.
- `finance_report_snapshots`: 5 final (`close`, version 1) plus 1 manual (UAH, version 2).
- `finance_change_log`: period close; report_snapshot create ×6.
- `audit_log`: `finance.period_closed`; `demo.finance_step` step `close`.

The audit log has no month dates. Audit masking turns `2026-10-01` into «[phone]», so the month lives in periods and the change log. `resetDemoData` already removes periods and snapshots (tested).

## For S4 (E2E stage 6, docs) and B2 (WP10)
- The demo has exactly one closed month, M2. It has «Чистий прибуток», 5 final snapshots and 1 manual UAH snapshot. M1 and M0 are open.
- M1 cannot be closed: its orders are not final.
- To test closing in E2E, reopen M2 with a reason, then close it again. The new final versions are UAH **version 3**, because version 2 is the manual snapshot, and version 2 in EUR, USD, GBP and PLN.
- A manual expense dated in M2 is refused with `finance.error.monthClosed`. E2E expenses must be dated in M1 or M0.
- There are no data-testids on `/demo/finance/periods` (WP6 page). Stable text anchors:
  - month list row «10.2026» (the M2 month) with badges «Закрито» and «Чистий прибуток»;
  - success notice «Закрито … Усі витрати й податки підтверджено — для місяця показується «Чистий прибуток»»;
  - snapshots table rows «Остаточний» plus «Закриття місяця» ×5 and «Вручну» ×1;
  - in English: "Net profit".
- `/demo/finance?period=custom&from=<M2>&to=<end of M2>` shows the «Чистий прибуток» tile (`data-marker` per WP8), «Повні дані», and «Закриті місяці показано з остаточних знімків: <MM.YYYY>».
- Snapshot hashes are deterministic: two independent seeds gave the same `data_sha256` per currency. The reset/reseed and old-DB tests assert this.
- For B2: the closed-month report text can use `createFinanceDemoEnv()` and `demoCalendar(new Date()).m2`. A snapshot of an open period, needed for «Змінено після формування», is not seeded. E2E or WP10 tests create one.
- The owner sample after import: re-importing the same file gives `same_file` («Цей файл уже імпортовано»). The next generated sample excludes the waybills that now have a fact.

## Decisions and deviations
All are in `docs/stage6-design.md` §21.5 «Відхилення кроку S3 (WP11b …)».
1. **Close path.** The close uses the real `closeMonth` as the last step. Confirmations and the close are guarded by status, so re-running steps after a failure between the close and the `demo.finance_seeded` marker neither fails nor adds versions.
2. **Manual snapshot period.** §19 п. 14 does not say which period the manual snapshot covers. I chose the closed month, the literal reading. WP8 reads only final snapshots, so the manual one does not affect reports.
3. **Old DB close.** An old DB closes **its own** month, found from the change log, once.
4. **Refusals.** A `DomainError` refusal is logged, marked and not retried. The demo never fails to start because of the close.
5. **No dates in audit details** (masking, see above).
6. **Sample semantics.** "Duplicate row" means a duplicate within the file. The credit note is a negative row in the same file, not a separate `credit_note` document. Extra rows are dated today.
7. **Memory.** The seed was not made lighter; the threshold was not exceeded.

## Tests
- **PGlite, final run:**
  - Files: `tests/stage6/demo`, `tests/stage6/import`, `tests/stage6/core` (incl. access scanner), `tests/stage6/shipping/pages.test.ts`, `tests/stage6/periods`, `tests/stage6/analytics/month-close-flow.test.ts`, and the five stage-5 seed/demo files (finance seed off).
  - Result: **38 files passed, 3 skipped (PG-only); 605 passed, 13 skipped, 0 failed.**
  - The demo dir alone: 7 files, 72/72.
- **PostgreSQL 16, final run:**
  - Files: `tests/stage6/demo`, `tests/stage6/import`, `tests/stage6/periods`, month-close-flow, shipping pages.
  - Result: **19 files, 186/186.** Demo plus sample alone: 8 files, 76/76.
- **Month boundaries.** These fixed `now` values all close M2 with «Чистий прибуток», 5 final snapshots and 1 manual:
  - `2026-11-01T07:00Z`
  - `2026-10-31T21:30Z` (last day, Kyiv 23:30)
  - `2026-10-31T22:30Z` (Kyiv already the 1st)
  - `2026-01-01`
  - `2026-03-01` (after a short February)
  - `2026-11-27` (3 days before the month end)
- **tsc.** No errors in my files. The one current error is in Engineer A's in-progress `tests/stage6/invariants/i9-backfill-random.test.ts:139`.
- **Build.** `flock /tmp/stage6-build.lock npm run build` succeeded in 17 s.

## Mutation checks
All 16 killed. Each file was restored and its sha256 verified (`demo-finance.server.ts` and `sample.server.ts` are OK).
- C1: no close step.
- C2: taxes not confirmed, so no «Чистий прибуток».
- C3: manual snapshot without the existence guard.
- C4: close without the already-closed guard.
- C5: confirmations without the closed-month guard.
- C6: no old-DB close.
- C7: old-DB close of the month by now instead of the seed's month.
- C8: a refusal is rethrown.
- C9: manual snapshot marked final.
- C10: close marker not written.
- S1: no duplicate row.
- S2: no credit note.
- S3: no cancelled waybill.
- S4: Excel number written as digits.
- S5: shipments with a fact included.
- S6: «Разом» without the credit.

## Visual check
Built demo, free port, fresh temp data dir, owner, Playwright, uk and en at 1280 and 375. Server stopped and data deleted afterwards.

| Page | What shows |
|---|---|
| `/demo/finance/periods?month=2026-10-01` | 200; Закрито; «Чистий прибуток» notice; 5 final snapshots plus «Вручну» |
| `/demo/finance` for the October 2026 range | «Чистий прибуток» tile 57 347,14 грн; «Повні дані»; read from final snapshots |
| All pages | no horizontal overflow, no console or page errors |

## Memory
Built demo, fresh data dir, 4 cores, other work running at load 2–5. `/healthz` waits for the seed.

| Heap setting | Peak RSS (VmHWM) | Time to `/healthz` 200 |
|---|---|---|
| `NODE_OPTIONS=--max-old-space-size=192` | **460–475 MB** (3 runs) | **13.5–13.8 s** |
| `--max-old-space-size=128` | 421–478 MB (3 runs) | 13.6–15.6 s |
| No cap (Node default) | 640 MB | 13.9 s |
| Stage-5 only (finance off), 128 / 192 | 446 / 428 MB | 2.9–3.2 s |

PGlite dominates. Just opening the DB costs about 281 MB RSS with the default `shared_buffers=128MB`, and about 189 MB with `32MB` (standalone measurement).

**Recommendation for the owner's instructions:** «Для демо-сервісу задайте змінну середовища `NODE_OPTIONS=--max-old-space-size=192` (пік пам'яті ≈ 460–475 МБ із 512 МБ). Перший запуск на безкоштовному тарифі (повільний процесор) готує демо-дані довше — орієнтовно кілька хвилин; перевірка стану `/healthz` відповідає після завершення, тож дайте їй достатній час очікування. Подальші запуски з тим самим диском повторно дані не створюють.» Nothing was verified on Render; Render free CPU timing is an estimate.

## Known limitations
- Headroom under 512 MB is thin, about 37–52 MB at 192.
- The month-boundary tests use past fixed dates only.
- The old-DB refusal path is tested only with a "month not past" refusal, made by forcing `now` inside M2.

## REQUESTS
1. **`app/db/client.server.ts`, lead or core.** Optional, to gain about 90 MB of headroom on Render: for the file-based demo PGlite only, use `new PGlite(dir, { startParams: [...PGlite.defaultStartParams, "-c", "shared_buffers=32MB"] })`. Both options exist in PGlite 0.6.0's typings and code. Before adopting it, verify with the full suite and re-measure seed time and peak.
2. **WP8, `app/modules/finance-analytics/dashboard.server.ts` (`closableMonths`) and i18n `financeDashboard.attention.closable`.** The attention item «{month} можна закрити» shows for any open, fully past month with data, even when the checklist is blocked. The demo shows «11.2026 можна закрити» while the M1 periods page says it cannot be closed. Either use `evaluateChecklist(...).canClose` or reword it to «не закрито». Minor.
3. **WP12b, `scripts/e2e-stage5.mjs`.** WP11a request 4 still stands. Also, stage-6 E2E must expect M2 already closed (see the S4 notes above).
