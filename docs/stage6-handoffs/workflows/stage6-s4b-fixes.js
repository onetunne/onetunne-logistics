export const meta = {
  name: 'stage6-s4b-fixes-r2',
  description: 'Stage 6 S4b (restart after container reboot): fix defects found during S4 (demo/prod runtime leak+backoff, test-orders resync + finance sync UI, dashboard/commands/periods/coverage, production cost consistency) with targeted tests',
  phases: [
    { title: 'Fix', detail: '4 engineers, disjoint file ownership, targeted tests only' },
  ],
}

const COMMON = `
You are an engineer on ONE TUNNE Logistics (repo /home/user/onetunne-logistics), stage 6, step S4b. Read CLAUDE.md
section «Етап 6» rules that apply to your files. Rules for THIS package:
- STRICT FILE OWNERSHIP: edit only the files listed under "Your files" (plus NEW test files you create under the given
  test directories). Three other engineers are editing other files of the same working tree at the same time. Do NOT
  edit docs/stage6-design.md, ROADMAP.md, CLAUDE.md, DEVELOPMENT_CHECKPOINT.md, README.md (the lead does it from your
  hand-off), and do not touch files of other packages. If you need a change elsewhere, put it under REQUESTS.
- No git commands that change the tree, index or history (no commit, stash, checkout, reset, restore). git diff/status is fine.
- Do not contact external services, do not change render.yaml, Shopify, Render or any real integration. Fictional data only;
  no secrets, no personal data. Never use mcp__Shopify__* tools.
- Targeted tests only: \`npx vitest run <files> --maxWorkers=2\` (memory is shared with other engineers; never run the
  whole suite). PostgreSQL where your change touches SQL/locks: \`service postgresql start\` then
  TEST_DATABASE_URL=$TEST_DATABASE_URL npx vitest run <files> --maxWorkers=2
  (never write that URL into any committed file; write $TEST_DATABASE_URL instead). \`npx tsc --noEmit -p .\` must be clean
  for your files. If you build, use \`flock /tmp/stage6-build.lock npm run build\`.
- Every fix gets a regression test; prove the test catches the defect (temporarily revert the fix, see it fail, restore,
  verify with sha256sum that the file is back). Money: BigInt helpers (app/lib/money.ts); missing money never becomes 0.
- Finance data is owner-only: services call requireFinance first; pages/routes use requireFinanceOr403 in loader and action.
  Do not import F8 internal posting functions (app/modules/finance/core/contracts.ts) from pages/routes.
- UI texts: Ukrainian default + English (app/i18n/messages/*), both languages, no raw keys; times in Europe/Kyiv.
- Comments in code: Ukrainian, short, like the surrounding code.
Return a hand-off (plain text, English is fine): Files (created/modified), Fixes (defect → fix → regression test → proof
it fails without the fix), Tests run with exact counts, Deviations from docs/stage6-design.md (as ready-to-paste Ukrainian
text for §21.5 «Відхилення кроку S4b (<your id> …)»), Known limitations, REQUESTS.
`

const F1 = `${COMMON}
CONTINUATION (important): an earlier engineer with exactly this assignment was interrupted by a container restart after
~17 minutes, close to the end. Their partial work IS in the working tree: modified app/db/client.server.ts,
app/server/demo-runtime.server.ts, app/server/production-runtime.server.ts (incl. a job-worker retry change in
ensureJobWorker), and new tests tests/unit/runtime-init-backoff.test.ts, tests/unit/db-open-failure.test.ts,
tests/unit/production-runtime-init-failure.test.ts, tests/unit/production-job-worker-retry.test.ts,
tests/stage6/demo/healthz-backoff.test.ts (tests/stage6/demo/runtime-init-failure.test.ts and
tests/unit/demo-pglite-memory.test.ts come from step S4, keep them passing). They had run targeted tests, mutation checks,
a build, and were doing a final check on a built demo copy in the scratchpad (f1-build / f1-run). Do NOT start over:
read git diff of your files and the new tests, review the work critically against the task below (fix anything wrong or
missing, e.g. log redaction, backoff reset, healthz response shape unchanged, no behaviour change on success), re-run the
targeted tests (PostgreSQL service is DOWN after the restart: "service postgresql start" first), redo the mutation proofs
quickly where cheap, do the built-demo check (fresh build under flock; a run dir WITHOUT drizzle/ must no longer leak:
RSS stays flat while /healthz is polled for ~60 s; and a normal run dir starts fine), then write the hand-off. Kill any
servers you start; delete scratch dirs you create.

Your id: F1 — runtime robustness (demo and production start-up failures).
Your files: app/db/client.server.ts, app/server/demo-runtime.server.ts, app/server/production-runtime.server.ts,
app/routes/healthz.tsx; tests under tests/stage6/demo/ and tests/unit/ (you may extend tests/stage6/demo/runtime-init-failure.test.ts).

Background (S4 incident, root-caused): when demo init failed (a run directory without drizzle/ made migrateDatabase throw
inside openPglite), every request — /healthz polling included — re-ran init and opened a NEW PGlite that was never closed;
RSS grew ~55–225 MB/s to 12 GB and the kernel killed the process. E1 already closes the handle when seedDemoData throws
(demo-runtime.server.ts, test runtime-init-failure.test.ts). Still open:
1. openPglite (client.server.ts): if migrateDatabase throws, close the PGlite client before rethrowing (keep the
   shared_buffers=32MB change E2 made). Same for openPostgres: end the pool if migrations throw.
2. production-runtime.server.ts init(): if seedReferenceData or anything after openPostgres throws, close the handle
   before rethrowing (a retry storm would otherwise exhaust Render Postgres connections).
3. Retry backoff in BOTH runtimes: after a failed init, do not re-init on every request. Remember the failure and the
   time; requests during the backoff window get the same failure immediately (no new database opened). Backoff e.g.
   5 s doubling to a 5 min cap; reset on success. Keep it simple and deterministic; make the clock injectable or use
   vi.useFakeTimers in tests. Do not change behaviour on success.
4. Log the failure once per attempt: logger.error("demo.runtime_failed" / "production.runtime_failed", { code/name only,
   attempt, retryInMs }) — no SQL text, no parameters, no connection string (use the existing redact helper for Error, see
   CLAUDE.md «Помилки логуються без тексту SQL і параметрів»). healthz.tsx currently swallows errors silently: keep the
   response shape exactly (checks demoDb/db: ok|error|disabled, 200/503), no extra logging needed there if the runtime
   already logs (avoid a log line per poll during backoff).
5. Tests: mock migrateDatabase to throw → openPglite closes the client (and openPostgres ends the pool); runtime: N
   requests during backoff → exactly one open; after the window → one more attempt; success resets; the original error is
   rethrown; the log contains no message text of the error (only name/code). Prove each test fails without its fix.
Also run tests/stage6/demo (PGlite) and tests/stage2/diagnostics or whichever tests cover healthz (grep for healthz in tests).
`

const F2 = `${COMMON}
CONTINUATION (important): an earlier engineer with exactly this assignment was interrupted by a container restart after
~17 minutes. Their partial work IS in the working tree: app/pages/finance-settings.tsx (resync on includeTestOrders change,
sync status card, backfill intent), app/i18n/messages/finance-reports.ts, app/pages/shopify-sync.tsx,
app/i18n/messages/carrier-settings.ts (job labels), tests tests/stage6/settings/finance-settings-sync.test.ts and
tests/pages/shopify-sync-job-labels.test.ts, and they had started editing docs/shopify-test-server.md (one edit done;
docs/stage6-testing.md not yet updated). There may be a leftover probe file tests/stage6/settings/tmp-demo-probe.test.ts —
delete it if present. Do NOT start over: read git diff of your files and the new tests, review critically against the
task below (fix anything wrong or missing — e.g. a console.log left in tests, the resync-failure banner, staff 403 for
every intent, demo texts), re-run the targeted tests (PostgreSQL service is DOWN after the restart: "service postgresql
start" if you need it), do the mutation proofs where not yet done, finish the docs, then write the hand-off.
Note: scripts/e2e-stage6.mjs (not yours) touches the finance settings page — if your UI change could break a selector or
an expectation there, list it under REQUESTS with the exact lines.

Your id: F2 — finance settings: test-orders resync, Shopify finance sync status + backfill, job labels, docs.
Your files: app/pages/finance-settings.tsx, app/i18n/messages/finance-reports.ts (only keys you add/change under
financeReports.settings.*), app/pages/shopify-sync.tsx, the i18n module that holds shopify.jobs.type.* labels (grep
"shopify.jobs.type" in app/i18n/messages), docs/shopify-test-server.md («Етап 6» section only), docs/stage6-testing.md;
tests under tests/stage6/reports/ (or a new tests/stage6/settings/) and tests/pages/.
Read first: docs/stage6-design.md §2.5 (test orders), §16.3–§16.4 (grep -n '^###' docs/stage6-design.md; the file has very
long lines, use sed -n), app/modules/order-finance/actions.server.ts resyncTestOrders, app/modules/finance-sync/facts-view.server.ts
getFinanceSyncStatus/requestFinanceBackfill, app/modules/finance-reports/settings-form.ts (changedSettingKeys), and the S4
hand-off note from engineer D (quoted):
 "REQUEST 1 (financial accuracy, important): app/pages/finance-settings.tsx action never calls resyncTestOrders, although
  its docstring says the settings page should call it right after saveFinanceSettings. Toggling «Враховувати тестові
  замовлення» leaves already-synced test orders included/excluded as before until some unrelated re-sync; the P&L can mix
  states while the banner says test orders are included. When turned OFF the order card shows only the banner, so the
  owner cannot recalculate from the card. Fix: when changed.includes('includeTestOrders'), call resyncTestOrders(ctx)
  after saving; page-action regression test (entries reversed / reposted).
  REQUEST 2: getFinanceSyncStatus and requestFinanceBackfill have no UI. After the owner grants read_all_orders, orders
  marked order_unreadable are never re-read except one at a time from the order card. Add a status card (orders without
  facts, unreadable, needing review, read_all_orders granted, last backfill / reconcile time, backfill running) and a
  «Перечитати фінанси з Shopify» button (finance.manage). Check that §16.4 «Недоступно: потрібен дозвіл Shopify …» is shown
  somewhere where it applies.
  REQUEST 3 (minor): app/pages/shopify-sync.tsx jobTypeKey translates only stage-2 JOB types, so finance and FX jobs appear
  as raw type names (finance.sync_order …). Add i18n labels (uk/en) for every registered job type of stages 3–6 that can
  appear there (grep the job registries: FINANCE_JOB_NAMES, fx jobs, inventory, tracking …), keep raw name as fallback."
Do:
1. Settings action: after a successful save where includeTestOrders changed, call resyncTestOrders(ctx) (it requires
   finance.manage and works in demo too); show the result in the action banner (how many test orders were recalculated).
   If the resync throws after the save succeeded, the banner must say the settings were saved but the recalculation failed
   and how to retry (do not hide the error). Consider idempotency/retry: a separate small form/intent «Перерахувати тестові
   замовлення» on the settings page (finance.manage) is acceptable and useful for retry.
2. Sync status card on the settings page (loader: getFinanceSyncStatus — owner only, no money) + «Перечитати фінанси з
   Shopify» intent calling requestFinanceBackfill; map statuses queued / already_queued / demo / not_installed to texts.
   In demo say clearly it is unavailable in demo. Show the §16.4 permission text when allOrdersScope is false.
3. Job type labels in shopify-sync.tsx (uk/en), fallback raw type.
4. Tests: page action (PGlite) — demo-like data with a test order: toggle on → its entries posted (finance_entries for the
   order, new key generation), toggle off → reversed (F2 reversal entries) — use the services, not hand-inserted rows (see
   tests/stage6/expenses/helpers.ts realOrder pattern, or existing tests of resyncTestOrders: grep resyncTestOrders tests);
   resync failure banner; backfill intent statuses (demo → demo; production-mode ctx without shop → not_installed; with shop
   → queued then already_queued); staff → 403 for loader and both intents (forged actor: role staff + finance permissions set
   directly, see FORGED pattern in tests/stage6/expenses/page.test.ts); i18n uk/en keys exist; job labels.
   Run also tests/stage6/reports, tests/stage6/analytics/access-i11*.test.ts (I11 route walk), tests/i18n.
5. Docs: docs/shopify-test-server.md «Етап 6» and docs/stage6-testing.md currently describe these as known limitations
   with a workaround (order card) and say finance jobs show raw names — rewrite those parts to the new behaviour (owner
   steps in plain Ukrainian), keep everything else. Mark clearly that backfill/sync are not verified on a real store.
`

const F3 = `${COMMON}
Your id: F3 — dashboard attention / Telegram attention command / periods checklist query cost / coverage text.
Your files: app/modules/finance-reports/commands.server.ts, app/modules/finance/periods/periods.server.ts (and its pure
checklist module if needed), app/modules/finance-analytics/dashboard.server.ts, app/modules/finance-analytics/pnl-part.ts,
app/components/finance/coverage-note.tsx, app/pages/finance.tsx (KPI/coverage rendering only), app/i18n/messages/finance-dashboard.ts;
tests under tests/stage6/analytics/, tests/stage6/periods/, tests/stage6/reports/.
Tasks (from S4 hand-offs):
1. commands.server.ts financeAttention (≈ line 501): openPastMonths reads only d.attention.closableMonths, so it lists fewer
   open past months than exist. Change to [...closableMonths, ...unclosedMonths].filter(m < monthStart(t)).sort() (E2 added
   attention.unclosedMonths in dashboard.server.ts — read it). Update/extend the command tests and
   docs/finance-readiness.md only if it documents this field (that doc is yours for this one field; the readiness-docs test
   tests/stage6/reports/readiness-docs.test.ts must stay green).
2. computeChecklistFacts (periods.server.ts): the per-item confirmation counts cost ~16 queries; one closability check costs
   ~33 queries and the dashboard is at 79 of the < 80 budget (tests/stage6/analytics/perf-pg.test.ts, PostgreSQL). Replace
   per-item counting with grouped queries WITHOUT changing any result (the checklist must give identical facts; existing
   periods tests + a new equivalence test over all items/months of a seeded DB). Report the new query counts for the
   dashboard (thisMonth / thisYear) and the periods page. If the budget then allows checking more than one candidate month
   (dashboard.server.ts CLOSABILITY_CHECKS) while staying < 80 in perf-pg with margin ≥ 5, raise it (update
   dashboard-closable.test.ts expectations accordingly); otherwise keep 1 and say so. Do NOT relax the perf budget.
3. Coverage text: the dashboard showed «Рентабельність періоду: — (прибуток відомий для -4 % виручки, потрібно ≥ 90 %)»
   when final orders' net revenue was negative (M1 demo: the only final order has NR −1 907,23 from a chargeback). A negative
   (or > 100 %) share is meaningless to the owner. Find where pct is computed (pnl-part.ts coveragePercent /
   factCoveragePct, dashboard) and fix the presentation per docs/stage6-design.md §2.6 / §12 (grep 'Рентабельність',
   '90 %'): never show a negative percent; when the share cannot be expressed (part < 0 or part > all) use a text without the
   percent (e.g. «прибуток відомий не для всієї виручки, потрібно ≥ 90 %»), uk/en. Do not change the ≥ 90 % rule itself or
   any money value. Regression test (pure + page text).
Run: tests/stage6/analytics (PGlite), tests/stage6/periods, tests/stage6/reports, and on PostgreSQL
tests/stage6/analytics/perf-pg.test.ts + tests/stage6/periods + tests/stage6/analytics/dashboard-closable.test.ts.
`

const F4 = `${COMMON}
Your id: F4 — production statistics cost vs stage 6 batch costs (consistency).
Your files: app/modules/production/stats.server.ts, app/modules/production/stats.ts, app/modules/production/calc.ts,
app/pages/production*.tsx (stats rendering only), app/i18n/messages/production.ts; tests under tests/stage5/ (production
stats tests) and tests/stage6/costing/ (new files only).
Observation from S4 (engineer E2): «Production statistics show "Собівартість отриманого 29,00 EUR · 5,80 EUR/од." for the
demo EUR batch. That is the receipt-time cost on the movement, from before updateBatchCosts raised it to 5,90 EUR/unit
(31,50 EUR, 6,30 per good unit on the finance costs page).» Investigate:
- How stage 5 computes «Собівартість отриманого» (stats.server.ts ≈ line 181: receipt_production movements unit_cost ×
  (good + defective)), and how stage 6 changes batch costs after receipt (grep updateBatchCosts, revalueBatchLines,
  batchCostSummary; docs/stage6-design.md costing sections — grep -n '^#' docs/stage6-design.md; docs/stage5-design.md
  production cost sections).
- Decide what the owner should see on the production statistics page so the two pages do not contradict each other, per
  the design docs (authoritative cost after stage 6 = the WP2 valuation / batch cost lines; finance.view only). Preferred:
  statistics use the same current batch cost source as the finance costs page (no second formula), or — if the design
  says receipt-time cost is intended — label it explicitly as «на момент надходження» and show/link the current cost.
  Missing cost must never become 0 (show «немає даних»). Staff must still see no cost (permission finance.view, owner only).
- Fix with a regression test reproducing: receive a batch, then change its costs via the real service, then the statistics
  value equals the finance costs page value (or the label/second value behaves as decided). Run tests/stage5 production
  tests, tests/stage6/costing, tests/pages related to production, and the stage 5 E2E expectations note: scripts/e2e-stage5.mjs
  checks production statistics text — if your change alters visible text/values in the demo, list exactly what changes
  under REQUESTS for the lead (do not edit scripts/e2e-stage5.mjs).
If after investigation you conclude it is NOT a defect (design explicitly intends receipt-time cost and the page already
says so), change nothing and explain with citations.
`

phase('Fix')
const [f1, f2, f3, f4] = await parallel([
  () => agent(F1, { label: 'F1: runtime leak + backoff', phase: 'Fix' }),
  () => agent(F2, { label: 'F2: test-orders resync + sync UI', phase: 'Fix' }),
  () => agent(F3, { label: 'F3: attention/checklist/coverage', phase: 'Fix' }),
  () => agent(F4, { label: 'F4: production cost consistency', phase: 'Fix' }),
])
return { f1, f2, f3, f4 }
