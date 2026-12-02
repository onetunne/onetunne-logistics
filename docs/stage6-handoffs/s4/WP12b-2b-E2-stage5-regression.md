E2 hand-off (WP12b part 2b, step S4)

Summary: all three tasks are done and the targeted checks pass.
- The stage 5 E2E passes 67/67 steps on a fresh build, including phones and English.
- The dashboard no longer says «можна закрити» when the checklist blocks closing.
- The file-based demo PGlite now runs with shared_buffers=32MB. Peak memory drops by about 140 MiB and startup time is unchanged.
- I made no commits and ran no git command that changes the tree. External systems were not touched, and render.yaml was not changed.
- One incident with engineer E1 needs your attention (see Known limitations, item 1).

## Files

Modified:
- `/home/user/onetunne-logistics/scripts/e2e-stage5.mjs`
- `/home/user/onetunne-logistics/app/db/client.server.ts`
- `/home/user/onetunne-logistics/app/modules/finance-analytics/dashboard.server.ts`
- `/home/user/onetunne-logistics/app/pages/finance.tsx` (Attention component only)
- `/home/user/onetunne-logistics/app/i18n/messages/finance-dashboard.ts` (one new key, uk and en)
- `/home/user/onetunne-logistics/docs/stage6-design.md` (append only: new subsection at the end of §21.5, «Відхилення кроку S4 (E2 — WP12b-2, частина 2b …)», 3 items)

Created:
- `/home/user/onetunne-logistics/tests/stage6/analytics/dashboard-closable.test.ts` (7 tests)
- `/home/user/onetunne-logistics/tests/unit/demo-pglite-memory.test.ts` (2 tests)

The scratch test dir `tests/_e2_scratch` is deleted. Temp demo data dirs (`/tmp/e2-*`) are deleted and every E2 server is stopped.

## App fixes

**1. Dashboard claimed «{month} можна закрити» while the checklist blocked closing** (WP11b REQUEST 2)
- Defect: `closableMonths` listed every open, fully past month with data. The demo showed «11.2026 можна закрити» while the periods page said «Закрити не можна».
- Fix (`dashboard.server.ts`, `monthsToClose`):
  - Candidates are open, fully past months with data, newest first.
  - Only the newest candidate is checked (`CLOSABILITY_CHECKS = 1`). It uses the same rule as the periods page and `closeMonth`: `loadPeriodRow` → `computeChecklistFacts` with the stored confirmations → `evaluateChecklist(...).canClose`.
  - A month that passes goes to `attention.closableMonths` («можна закрити»). Every other candidate, blocked or unchecked, goes to the new `attention.unclosedMonths` field.
  - New text, key `financeDashboard.attention.notClosed`: «{month} не закрито — перевірте чек-лист» / "{month} is not closed — check the checklist".
  - Both items now link to `/finance/periods?month=<m>`.
- Why only one month:
  - My first version checked every candidate. On PostgreSQL `perf-pg.test.ts` failed with 207 queries against a budget of < 80.
  - Measured (HEAD → final): dashboard thisMonth 46 → 79 queries, thisYear 39 → 72.
  - One check costs about 33 queries.
- Regression test: `tests/stage6/analytics/dashboard-closable.test.ts`.
  - Phase A: October can be closed; September and August are «not closed». Includes the uk/en page text and links.
  - The checklist is evaluated once (spy on `computeChecklistFacts`).
  - Phase B: October closed → September is checked, blocked by orders_final.
  - Phase C: September's order made final → September can be closed.
  - Phase D: August is checked, blocked by rates; staff is rejected.
  - In every phase the result is cross-checked against `getMonthOverview().checklist.canClose`.
  - With the three files reverted to HEAD: 7/7 failed, including «… not to contain '09.2026 можна закрити'». Restored; sha256 OK.

**2. Demo memory: file-based PGlite `shared_buffers=32MB`** (WP11b REQUEST 1)
- Change (`client.server.ts`): `new PGlite(dir, { startParams: [...PGlite.defaultStartParams, "-c", "shared_buffers=32MB"] })`, only when a data dir is given.
  - I checked the option names in the PGlite 0.6.0 typings and code. `startParams` replaces the defaults, which is why the defaults are spread in.
  - In-memory databases and production PostgreSQL are unchanged.
  - The measurement is recorded in a code comment.
- Regression test: `tests/unit/demo-pglite-memory.test.ts`.
  - File-based DB: `shared_buffers` = 32MB; `search_path`, `max_worker_processes` and `exit_on_error` defaults are kept; still 32MB after reopening.
  - In-memory DB: still 128MB.
  - Without the fix it fails: "expected '128MB' to be '32MB'". Restored; sha256 OK.

No stage 5 page defect showed up in the E2E. All three baseline failures came from the new demo data.

## How to run
1. Build: `flock /tmp/stage6-build.lock npm run build`
2. Start the demo from a dir that has `build/`, `drizzle/`, `workers/`, `server.mjs`, `package.json` and `node_modules`. Without `drizzle/` the start fails; see Known limitations, item 2.
   `DEMO_MODE=true DEMO_DATA_DIR=/tmp/<fresh>/db PORT=3157 NODE_ENV=production NODE_OPTIONS=--max-old-space-size=192 node server.mjs`
   /healthz returns 200 after about 14 s.
3. E2E: `BASE_URL=http://localhost:3157 SCREENSHOTS_DIR=<dir> node scripts/e2e-stage5.mjs` (about 10 min).
4. Tests: `npx vitest run tests/stage6/analytics/dashboard-closable.test.ts tests/unit/demo-pglite-memory.test.ts`. For PostgreSQL add `TEST_DATABASE_URL=$TEST_DATABASE_URL`.

## Results
**E2E stage 5**, fresh build, 192 MB heap cap:
- Baseline, old expectations: 63/66 steps.
- After my changes:
  - Run 2 (intermediate build): 67/67.
  - Run 3 (final build): **67/67 steps, 581 checks passed, 0 failed, 0 page/console issues, 0 i18n findings, 0 tap-target findings**.
- Nothing was skipped: no `E2E_SKIP_*` flags; owner and staff on desktop and phones (320/375/390), plus English.
- Server peak (VmHWM) over a full E2E run: 423 720 and 426 544 kB.

Expectation changes (old → new, and the seed step that causes it):
1. Analytics «Вартість запасу»: «28 931,21 грн» → no fixed number.
   - The value is now checked against «Фінанси → Собівартість → Вартість запасів → Товари» at the same moment, in a new step.
   - Exact counts are checked: 190 units valued.
   - Cause: WP11a costing phase (manual «base» costs, `rebuildValuationForDemo`, EUR batch plus `updateBatchCosts`). The WP2 engine converts EUR at demo rates for dates relative to «today», so the total depends on the seed day. Seeds on 02.12 / 03.12 / 09.12 gave 35 173,30 / 35 173,56 / 35 261,42 грн; today's run showed 35 173,30 on both pages.
2. «Без собівартості: 4 позиції (61 шт.)» → «2 позиції (36 шт.)». Cause: same costing phase. The value is the same on all three dates.
3. Production statistics. Cause: the EUR batch from WP11a step 5.1 — 5 good units, 0 defective, received 14 days ago, planned 15 days ago, so it counts as late.
   - Good units (90 days): 142 → 147.
   - Defective share: «6 (4,1 %)» → «6 (3,9 %)».
   - «2 з 3 з плановою датою» → «2 з 4».
   - «із запізненням: 1» → «2».
   - 30-day good units: 50 → 55. Year: 142 → 147.
4. English check: three demo data strings added to the allowlist: «(демо) Сумка Mini — пробна партія в EUR», «Демо-партнер А», «Блогер-демо Б». These are stored data, not UI text, so no check that catches real defects was loosened.

**Vitest, PGlite, final code** (analytics, reports, core, periods, demo, `stage4/assistant-tools`, i18n, two unit files, five stage 5 demo/seed files): 57 files passed, 4 skipped (PostgreSQL-only); 733 tests passed, 14 skipped.

**Vitest, PostgreSQL, final code** (`tests/stage6/analytics`, `reports`, `periods`, including perf-pg): 24 files, 190/190.
- An earlier PostgreSQL run that also included `tests/stage6/demo` was made with the first dashboard version; only perf-pg failed there, and that failure led to the bounded design.

**Other checks**
- `npx tsc --noEmit -p .`: 0 errors.
- Final `flock … npm run build`: OK.

**Memory, 192 MB heap cap, 3 runs each** (VmHWM in MiB, i.e. kB ÷ 1024):

| | First start (seed) | Second start, same dir | Time to /healthz 200 |
|---|---|---|---|
| 128MB (before) | 474–491 | 392–412 | 13.4–13.6 s / 1.34–1.59 s |
| 32MB (after) | 333–348 | 308–311 | 12.8–13.6 s / 1.25–1.29 s |

- A data dir seeded by the old build reopens with the new one (305 MiB); /demo/finance and the periods page return 200.
- `tests/stage6/demo` and the stage 5 demo/seed files pass, and the E2E ran on the 32MB build.

## Deviations
All three are in §21.5 «Відхилення кроку S4 (E2 …)»: dashboard checks one month only, `shared_buffers=32MB`, and the E2E checks the inventory value against the finance page instead of a fixed number.

## Known limitations
1. **Incident with E1.** E1 and I share the same scratchpad directory. At about 00:35 I accidentally ran E1's `start-demo.sh` once. It killed E1's demo server and deleted `/tmp/e1-run` and `/tmp/e1-demo-data`. After that I used only `e2-` file names. Please tell E1.
2. **Demo restart storm, not fixed (file not mine).** If demo init fails, every request starts a new init and never closes the PGlite it opened. With /healthz polling, memory grew about 55 MB/s up to 12 GB and the kernel killed the process. I triggered it with a run dir missing `drizzle/`; E1's copy had the same gap and they have since fixed it. See REQUEST 2.
3. **Dashboard checks only the newest open past month.** An older month that could be closed shows «не закрито — перевірте чек-лист» until the newer months are closed. The dashboard query budget is 79 of < 80.
4. **Possible stage 5 cost mismatch (for the S5 review, not changed).** Production statistics show «Собівартість отриманого 29,00 EUR · 5,80 EUR/од.» for the EUR batch. That is the receipt-time cost on the movement, from before `updateBatchCosts` raised it to 5,90 EUR/unit (31,50 EUR, 6,30 per good unit on the finance costs page).
5. **Inventory value cross-check.** If both pages computed the same wrong total, the E2E would not catch it; valuation correctness is covered by the WP2/golden tests.
6. **Environment.** Memory and timings were measured locally (4 cores, load 0.8–1.6), not on Render.

## REQUESTS
1. **WP10, `app/modules/finance-reports/commands.server.ts`, about line 501.** Change `openPastMonths` to `[...d.attention.closableMonths, ...d.attention.unclosedMonths].filter((m) => m < monthStart(t)).sort()`. Today it reads only `closableMonths`, so it lists fewer open past months. It never makes a false claim, and its tests pass.
2. **Core/lead, `app/server/demo-runtime.server.ts` and `app/routes/healthz.tsx`.** In `init()`, if migration or seed fails, call `handle.close()` before rethrowing. Log the failure as `demo.runtime_failed` with the error code only. Add a retry backoff instead of re-initialising on every request. `healthz` currently swallows the error without logging it.
3. **WP6, `computeChecklistFacts`.** Replace the per-item confirm counts (16 queries) with grouped queries. This would bring the dashboard down to about 65 queries and make the periods page faster.
4. **Docs engineer, owner instructions.** Proposed text:
   «Для демо-сервісу задайте змінну середовища `NODE_OPTIONS=--max-old-space-size=192`. Демо-база працює з `shared_buffers=32MB` (задано в коді): пік пам'яті першого запуску (створення демо-даних) ≈ 333–348 МіБ, повторного ≈ 308–311 МіБ, під час повної перевірки E2E етапу 5 — до ≈ 417 МіБ із 512 МБ безкоштовного тарифу. Перший запуск на безкоштовному тарифі (повільний процесор) готує демо-дані довше — локально ≈ 13 с, на хостингу орієнтовно кілька хвилин; перевірка стану `/healthz` відповідає 200 лише після завершення, тож дайте їй достатній час очікування. Подальші запуски з тим самим диском дані повторно не створюють (≈ 1–2 с локально). На Render це не перевірялося.»
---
Примітка ведучого (крок S4b): REQUEST 1 (`openPastMonths`) і обмеження 3 — `s4b/F3.md` (тепер `CLOSABILITY_CHECKS = 2`,
чек-лист згрупованими запитами); REQUEST 2 (закриття бази й затримка повторів) — `s4b/F1.md`; REQUEST 3 — `s4b/F3.md`;
обмеження 4 (собівартість у статистиці виробництва) — виправлено, `s4b/F4.md`.
