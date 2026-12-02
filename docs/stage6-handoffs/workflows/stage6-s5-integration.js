export const meta = {
  name: 'stage6-s5-integration',
  description: 'Stage 6 S5 integration: apply cross-package REQUESTS from the fix hand-offs, extend the stage 6 E2E, write S5 docs',
  phases: [
    { title: 'Integrate', detail: 'code REQUESTS (test transactions everywhere, perf budget, checklist link) ∥ E2E script' },
    { title: 'Docs', detail: 'S5 deviations, design sections, testing guide, minor list, hand-offs' },
  ],
}

const SD = '/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad'
const COMMON = `
Context: ONE TUNNE Logistics, stage 6 (finance), branch claude/stage-6-finance-analytics, repo /home/user/onetunne-logistics.
Step S5 = the final independent review. Its confirmed findings were just fixed by 8 packages (P1 costing, P2 invoice import/shipping stats,
P3a order finance, P3b fx, P4a reports/export, P4b dashboard/P&L/analytics UI, P5a partners, P5b infra). Their full hand-offs are in
${SD}/s5/P1.md … P5b.md (read the ones relevant to you). The review findings with ids R…-NN are in docs/stage6-handoffs/s5/review-findings.json.
The work tree has all fixes UNCOMMITTED; do NOT run git commands that change the tree, index or history (no commit, stash, checkout, reset, restore).
Another engineer works in parallel on other files: touch ONLY the files you own (listed below). If a file outside your list must change, write it under REQUESTS instead.
Rules: no real personal data or secrets anywhere; never weaken or delete existing tests to make them pass; every behaviour fix gets a regression test that you
prove fails without the fix (temporarily revert, run, restore, verify with sha256sum). Use \`--maxWorkers=1\` or 2 for vitest. Build only via
\`flock /tmp/stage6-build.lock npm run build\`. PostgreSQL: \`service postgresql start\` then TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)
(never write that literal URL into committed files; write $TEST_DATABASE_URL). Do not touch render.yaml, Shopify, Render or any real service.
Your final message IS your hand-off (in English): Files (modified/created), Fixes with regression tests and mutation proof, Tests run (exact counts),
Deviations ready to paste into docs/stage6-design.md §21.5 (in Ukrainian), Known limitations, REQUESTS.`

const CODE_PROMPT = `${COMMON}

YOU ARE: engineer I1 (code integration of cross-package REQUESTS).
YOU OWN: app/modules/finance-analytics/pnl.server.ts, app/modules/finance-analytics/sales.server.ts,
app/modules/finance-reports/export-datasets.server.ts, app/modules/partners/performance.server.ts, app/pages/finance-periods.tsx,
app/i18n/messages/finance-expenses.ts, tests/stage6/analytics/perf-pg.test.ts, tests/stage6/reference/model/dynamics.ts (only if needed for parity),
and NEW test files you create under tests/stage6/s5-integration/.

TASKS
1. R2-01 completeness (P3a REQUESTS 1 and 2; read ${SD}/s5/P3a.md first). P3a introduced one shared rule in
   app/modules/order-finance/counted-transactions.ts (testTransactionsCounted, transactionCounts, sqlCountedTransaction). Some SQL still uses
   \`t.status = 'SUCCESS' and not t.test\` (or equivalent) and therefore drops test transactions of TEST orders even when the finance setting
   «Враховувати тестові замовлення» (includeTestOrders) is on — the payment date then falls back and differs from the order card / WP4 journal.
   Find EVERY remaining place in app/ (grep for \`.test\`, \`not t.test\`, \`test = false\`, \`paymentDateOf(\` etc.), at least:
   - finance-analytics/pnl.server.ts sqlPaymentDate; finance-analytics/sales.server.ts loadPaidNotShipped (the exists);
   - finance-reports/export-datasets.server.ts paymentDateSql (~line 410);
   - partners/performance.server.ts: pass testTransactionsCounted(order.shopifyTest, settings.includeTestOrders) as 3rd arg of paymentDateOf.
   Use the shared rule; do not write a second formula. HARD CONSTRAINT: the finance dashboard query budget (< 80 queries, currently 71 for
   «Цей місяць» and 64 for «Цей рік»; buildReportData 73) must not grow — reuse finance settings already loaded in the request, or read the
   setting inside the same SQL statement (subselect on the settings table), never an extra round trip. Re-run tests/stage6/analytics/perf-pg.test.ts
   on PostgreSQL and report the counts. If a place outside your files needs the same change, list it in REQUESTS (do not edit it).
   The reference model tests/stage6/reference/model/dynamics.ts already accepts includeTestOrders; add parity tests (G-style, real services vs model)
   for: P&L/dynamics payment date of a test order with a test transaction (setting on vs off), paid-not-shipped, the export payment date column,
   and partner performance payment date. Prove each fails without your change.
   RC2 (finance-sync/reconcile.ts) is NOT to be changed (decision: result is identical for test orders with the setting on; differs only for a
   stray test transaction in a regular order) — mention it under Deviations.
2. P5b REQUEST 1: in tests/stage6/analytics/perf-pg.test.ts add listOrderFinance timing budgets on the existing perf seed: 30 days in UAH (now
   ≈0.3 s with jit=off) and a year in EUR (now ≈9 s). Choose budgets with generous headroom for a 4-CPU shared container (e.g. 30 days ≤ 3 s,
   year EUR ≤ 30 s) and also assert their query counts stay bounded (report the numbers). Do not slow the suite noticeably beyond these calls.
3. P3b REQUEST 3: on the periods page checklist (app/pages/finance-periods.tsx), when the item \`rates_for_display_currencies\` is blocked, add a
   link «Фінанси → Курси» to the rates page section «Курси, потрібні записам відкритих місяців» (see app/pages/finance-rates.tsx for its anchor /
   id; if it has no id, link to the rates page and say so under REQUESTS). Mount-aware links (/demo/* vs /app/*) — follow how the page builds
   other links. i18n uk + en in finance-expenses.ts. SSR render test (uk + en) that the link appears only for that blocked item and only for the owner.
Run: npx tsc --noEmit -p .; your tests on PGlite and PostgreSQL; tests/stage6/analytics, tests/stage6/reports, tests/stage6/partners,
tests/stage6/order-finance, tests/stage6/periods, tests/stage6/golden, tests/stage6/reference, tests/stage6/core/access-scanner.test.ts,
tests/i18n on PGlite; perf-pg + your PG tests on PostgreSQL. Build once at the end (flock).`

const E2E_PROMPT = `${COMMON}

YOU ARE: engineer E (E2E of stage 6 after S5).
YOU OWN: scripts/e2e-stage6.mjs, tests/stage6/e2e-script.test.ts, and any app file NOT in this list owned by engineer I1:
[app/modules/finance-analytics/pnl.server.ts, sales.server.ts, app/modules/finance-reports/export-datasets.server.ts,
app/modules/partners/performance.server.ts, app/pages/finance-periods.tsx, app/i18n/messages/finance-expenses.ts,
tests/stage6/analytics/perf-pg.test.ts, tests/stage6/reference/model/dynamics.ts]. Fix app defects you find ONLY with a regression test.
Do NOT edit scripts/e2e-stage5.mjs unless an S5 change legitimately changed a demo number it asserts (then update the expectation and explain why).

TASKS
1. Read ${SD}/s5/P4b.md (REQUESTS 1: compare tab base ≠ current, compare=none empty state, compact P&L GP = NR + F via li[data-line="GP"],
   closed M2 P&L «Чистий прибуток» Разом = value / open month «Факт … / ≈ …», breakdown shipping row «немає факту»), ${SD}/s5/P2.md (REQUESTS 1:
   import wizard defaults — carrier "test" in demo, control currency «Як у рядках файлу»; the hint why «Перевірити» is disabled; totalLabels field and
   the «Правила типу витрати» disclosure; OPTIONAL new case: a CSV with a TEST waybill line 500,00 plus ";Разом:;500,00;UAH" → «Без номера 0», total
   500,00 — add it if the flow lets you check without saving, or save it and verify the order shipping cost is 500 and not 1000; if saving, the
   script already resets demo data at start), ${SD}/s5/P5b.md (REQUESTS 2: character-level money-break scan on /demo/finance/orders at 820,
   1024, 1280; the reviewer scan script is ${SD}/pw/p5b-wrap.cjs), ${SD}/s5/P3b.md (rates page: card «Курси, потрібні записам відкритих місяців»
   renders for the owner; closed-month date shows the explanation banner and no void button), ${SD}/s5/P5a.md (partners list column
   «Нараховано (з коригуваннями)»), ${SD}/s5/P4a.md (P&L export state column; XLSX limit message is NOT reachable on demo — do not add).
   Add these checks to scripts/e2e-stage6.mjs in the existing style (ck(), go(), steps, uk + en where the step already covers en, phones where
   relevant). Keep existing checks; update only expectations that S5 legitimately changed (explain each).
2. Build (flock) and run BOTH E2E scripts on a fresh demo: copy build/, drizzle/, workers/, server.mjs, package.json into a temp dir under
   ${SD}/e2e-s5/ and symlink node_modules; start with DEMO_MODE=true DEMO_DATA_DIR=<fresh dir> PORT=<free port 39xx> NODE_ENV=production
   NODE_OPTIONS=--max-old-space-size=192 node server.mjs (run in background, wait for /healthz 200). Then
   BASE_URL=http://localhost:<port> SCREENSHOTS_DIR=${SD}/e2e-s5/shots node scripts/e2e-stage6.mjs and node scripts/e2e-stage5.mjs
   (read each script header for env vars; stage 6 resets demo data at start). Report steps/checks passed exactly, and server VmHWM
   (grep VmHWM /proc/<pid>/status) at the end. Note: engineer I1 changes a few app files concurrently; if a failure looks related to their files,
   report it rather than editing those files. Stop your server and delete temp data dirs at the end.
3. Run tests/stage6/e2e-script.test.ts and node --check on the script.`

const DOCS_PROMPT = (i1) => `${COMMON}

YOU ARE: engineer D (S5 documentation). You change NO app code and NO tests (except docs-driven tests listed below if a doc table needs a row).
YOU OWN: docs/stage6-design.md, docs/stage6-testing.md, docs/stage6-minor-findings.md, docs/finance-readiness.md, docs/stage5-design.md,
docs/stage6-handoffs/s5/* (new files), docs/stage6-handoffs/README.md, README.md, CLAUDE.md.
Do NOT edit ROADMAP.md, DEVELOPMENT_CHECKPOINT.md or §24.3 results of stage6-design.md (the lead fills them after the full test run).
Write in Ukrainian, in the style of the surrounding text. docs/stage6-design.md has very long lines: use grep -n '^#' and sed -n to navigate.

Engineer I1's integration hand-off (cross-package REQUESTS applied after the 8 packages):
<<<I1
${i1}
I1>>>

TASKS
1. Hand-offs: copy ${SD}/s5/P1.md … P5b.md to docs/stage6-handoffs/s5/ as P1-costing.md, P2-import-shipping.md, P3a-order-finance.md, P3b-fx.md,
   P4a-reports-export.md, P4b-dashboard-ui.md, P5a-partners.md, P5b-infra.md; write I1's hand-off above to docs/stage6-handoffs/s5/I1-integration.md.
   Before copying, scan for personal data or secrets (there should be none; scratchpad paths are fine) and redact if any.
   Add an index entry for s5 to docs/stage6-handoffs/README.md in the style of the s4b entry: review-findings.json (46 findings, 44 confirmed,
   2 refuted), the package hand-offs, workflows/stage6-s5-fixes.js (already copied there), and note that the E2E integration hand-off is added by the lead.
2. docs/stage6-design.md §21.5: append after the last block («Відхилення кроку S4b (F4 …)») one block per package, titled
   «Відхилення кроку S5 (P1 — …)» … «(P5b — …)» and «Відхилення кроку S5 (I1 — інтеграція запитів пакетів)», using each hand-off's ready
   Ukrainian deviation text (edit lightly for consistency, keep all facts, ids R…-NN, file/function names). Also update the main sections in place
   where a hand-off asks for it, marking each change with «(S5, R…-NN)»: §3.4 and §5.3 (P3b closed-month rate addition), §17.8 / §20.3 FIOP
   \`fx-rate-closed:<CUR>\` (P3b), §22.2 accepted limitation (P3b), §6.3 defect_repair row (P1), §7.3 (P2: total labels, suspected totals and owner
   decision, credit-note sign, control total per currency, vat_required) and §7.7 (P2: per-country difference over comparable waybills, Recipient
   exclusion, creditOnly), §13.2 (P4a: XLSX 10 000 rows per workbook, CSV 50 000, one export at a time), §14.3 п. 6 (P5b: RETURN / CANCEL /
   LEGACY_RESTOCK), §2.4 / §8.1 (P3a: test transactions rule), §2.3 / §2.6 / §12.1–§12.2 (P4b), the partners section (P5a) and the jobs / §14.2
   error-text rule (P5b R7-27). Do not rewrite unrelated text.
3. docs/stage6-testing.md: update the owner walk-through where S5 changed visible behaviour: analytics «Порівняння» (default previous period,
   «Порівняти з», «Свій період», empty state for «Без порівняння»); dashboard breakdown «немає факту»; P&L «Разом» of the profit row; rates page
   «Курси, потрібні записам відкритих місяців» and adding a rate on a closed-month date (with reason; replacement/void refused); import wizard
   (defaults, why «Перевірити» is disabled, total labels and charge-type rules, «Схоже на рядок підсумку — потрібне ваше рішення», credit note
   with positive amounts, control total in another currency, vat_required); XLSX limit 10 000 rows with the CSV advice; partners list column;
   test store: with «Враховувати тестові замовлення» on, Bogus test payments are counted (paid amount, fees from Shopify fee rows or the
   «bogus» gateway rule, payment date). Keep the «перевірено локально / через реальний API» distinction: nothing is verified on a real API.
4. docs/stage6-minor-findings.md: add a section «Залишилося після виправлень S5 (обмеження пакетів)» with the known limitations from the hand-offs
   that a reader should know (at least: R4-17 part 2 O(n²) plan near 50 000 rows; total-row heuristics need one owner click for some genuine
   rows; creditOnly only as a page note; settings form default amounts shown with a dot in uk; year-in-EUR orders list ≈9 s on 20 000 orders;
   wide orders table scrolls inside its card at 1280; P&L «Разом» of a forecast-only cost line stays 0,00 with ≈ in «Попередні»; PeriodBar still
   offers «Без порівняння» on the compare tab; RC2 counts a stray test transaction in a regular order; Recipient-paid waybill with a matched invoice
   line shows not_applicable; closed-month rate marker only in audit_log; one partner adjustment per sync / removalDate today; export queue per
   process; XLSX limit counts rows not cells; defect layers and batch revaluation (P1 limitation 2)). Keep the existing sections; if any existing
   item was fixed in S5, mark it fixed with the id.
5. docs/finance-readiness.md: if \`average_actual_minus_forecast\` (or the shipping dataset column) is described, state the new meaning (only
   waybills with both forecast and actual; null when none). Then run tests/stage6/reports/readiness-docs.test.ts.
6. README.md: in the deployment / PostgreSQL notes add one short paragraph: the app opens PostgreSQL connections with jit=off (startup option);
   PGOPTIONS is kept; an \`options\` parameter in DATABASE_URL overrides it; nothing to configure on Render. Mention the XLSX 10 000-row limit
   where finance export is described for the owner.
7. CLAUDE.md «Етап 6» section: add at most 6 concise lines (keep the file's style): test transactions — one rule
   order-finance/counted-transactions.ts; closed-month manual rate — only add on a date without any rate, with reason (FIOP fx-rate-closed);
   loadProductionStats takes actor (canFinance), not includeCosts; partners row FOR NO KEY UPDATE; export XLSX ≤ 10 000 rows, CSV ≤ 50 000,
   one export at a time (withExportSlot); jobs.last_error via jobErrorMessage (no SQL/params); PostgreSQL jit=off per connection.
   Also docs/stage5-design.md: one line where returns restock for reconciliation is described (RETURN / CANCEL / LEGACY_RESTOCK, S5 R10-43) if it
   describes the RETURN-only rule.
8. Run: npx vitest run tests/stage5/readiness-docs-scripts.test.ts tests/stage6/reports/readiness-docs.test.ts tests/stage6/golden/coverage-matrix.test.ts
   tests/stage6/e2e-script.test.ts tests/i18n --maxWorkers=1 and report counts.`

phase('Integrate')
const [codeAndDocs, e2e] = await parallel([
  async () => {
    const i1 = await agent(CODE_PROMPT, { label: 'I1: code integration', phase: 'Integrate' })
    const docs = await agent(DOCS_PROMPT(i1 || '(I1 returned no hand-off; check git diff of its files)'), { label: 'D: S5 docs', phase: 'Docs' })
    return { i1, docs }
  },
  () => agent(E2E_PROMPT, { label: 'E: E2E stage 6 after S5', phase: 'Integrate' }),
])
return { I1: codeAndDocs && codeAndDocs.i1, D: codeAndDocs && codeAndDocs.docs, E: e2e }
