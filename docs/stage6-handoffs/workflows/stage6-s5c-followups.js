export const meta = {
  name: 'stage6-s5c-followups',
  description: 'Stage 6 S5c: close the open cross-package follow-ups of S5 that affect financial accuracy, plus cheap UI follow-ups; then document them',
  phases: [
    { title: 'Fix', detail: 'K1 order finance tail ∥ K2 export/fx/rates ∥ K3 UI follow-ups' },
    { title: 'Docs', detail: 'S5c deviations, minor list rows marked fixed' },
  ],
}

const SD = '/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad'
const COMMON = `
Context: ONE TUNNE Logistics, stage 6 (finance), branch claude/stage-6-finance-analytics, repo /home/user/onetunne-logistics (all S5 work is committed;
HEAD a3e13e7). Step S5 fixed the confirmed findings of the final review; hand-offs are in docs/stage6-handoffs/s5/ (P1…P5b, I1-integration.md,
E-e2e.md, D-docs.md). The remaining open follow-ups are listed in docs/stage6-minor-findings.md §8. You close a few of them now (step «S5c»).
Do NOT run git commands that change the tree, index or history. Other engineers work in parallel: touch ONLY the files you own (below); anything else → REQUESTS.
Rules: no real personal data or secrets; never weaken or delete existing tests; every behaviour change gets a regression test you prove fails without
the change (temporarily revert, run, restore, verify sha256sum). Reference model parity: where the reference model (tests/stage6/reference/model) covers the
behaviour, change it the same way and assert app = model. Vitest with --maxWorkers=1 or 2. PostgreSQL: \`service postgresql start\`,
TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL) (never write that literal URL into a committed file; write $TEST_DATABASE_URL).
Finance dashboard query budget < 80 (now 71 «Цей місяць», 64 «Цей рік», buildReportData 73) must not grow — check with
tests/stage6/analytics/perf-pg.test.ts on PostgreSQL if you touch anything the dashboard / buildReportData calls. Build only via
\`flock /tmp/stage6-build.lock npm run build\` (run it once at the end if you changed a page or a client module). Do not touch render.yaml or any real service.
Your final message IS your hand-off (English): Files, Fixes with regression tests and mutation proof, Tests run (exact counts), Deviations ready to paste
into docs/stage6-design.md §21.5 (Ukrainian, block title «Відхилення кроку S5c (<id> — …)»), Known limitations, REQUESTS.`

const K1 = `${COMMON}

YOU ARE: K1 (order finance / analytics tail of R2-01 and R4-13).
YOU OWN: app/modules/finance-analytics/orders.server.ts, app/modules/expenses/fee-rules.server.ts, tests/stage6/golden/helpers.ts,
app/modules/order-finance/components.ts, app/modules/order-finance/card.server.ts (only if needed for R4-13), app/i18n/messages/finance-orders.ts (only if
needed), tests/stage6/reference/model/order-posting.ts, tests/stage6/reference/model/order-card.ts, and new tests under tests/stage6/s5c/k1-*.test.ts.
TASKS (read docs/stage6-handoffs/s5/I1-integration.md REQUESTS 1–3 and P3a-order-finance.md first):
1. orders.server.ts forecastFx: add o.shopify_test to the selection CTE, pass settings.includeTestOrders (already loaded by all callers) and call
   sqlPaymentDate(order, placed, { orderTest, includeTestOrders }) — no new query. Parity test vs the model for «Замовлення періоду» / product ranking /
   comparison forecasts of a test order paid by a test transaction, setting on and off (EUR rate differs between placed and paid dates so the test bites).
2. fee-rules.server.ts paymentBases («Комісії: прогноз і факт»): apply transactionCounts(t, testTransactionsCounted(order.shopifyTest,
   settings.includeTestOrders)) to both the payment date and the base. Test: a regular order with a stray test transaction is not in the base; a test order
   with the setting on is; off → not.
3. tests/stage6/golden/helpers.ts appJournal: compute the forecast payment date with the shared rule (needs orders.shopify_test and an includeTestOrders
   option, default = current behaviour). Ensure all golden tests still pass; add one golden-style test showing the helper now agrees with the app for a test
   order with the setting on.
4. R4-13 related (minor list §8.2 last row): an invoice line matched to a waybill that only the Recipient pays is posted by WP4 (the money is in the journal),
   but the order's «Доставка» component shows not_applicable. Make the component state honest: when any posted shipping fact exists for the order, the
   component must not be not_applicable — it is actual (or partial per the existing rule with shop-paid pending waybills). Check docs/stage6-design.md §2.6 /
   rule 10 and §7 for the intended semantics before changing; the reference model must agree (change it the same way). If the design text explicitly wants
   not_applicable here, do NOT change behaviour; instead explain under Deviations and REQUESTS.
Run: tsc; tests/stage6/order-finance, tests/stage6/golden, tests/stage6/reference, tests/stage6/analytics, tests/stage6/expenses, tests/stage6/s5-integration,
tests/stage6/core/access-scanner.test.ts on PGlite; your new tests + perf-pg on PostgreSQL.`

const K2 = `${COMMON}

YOU ARE: K2 (export shipping dataset, FX change log, rates anchor, G15 expectations).
YOU OWN: app/modules/finance-reports/export-datasets.server.ts (the \`shipping\` table only), docs/finance-readiness.md (the \`shipping\` row only),
app/modules/finance/core/change-log.server.ts, app/modules/fx/manual-rates.server.ts, app/pages/finance-rates.tsx (card id only),
app/pages/finance-periods.tsx (RATES_NEEDED_PATH only), tests/stage6/s5-integration/periods-rates-link.test.ts (expected href only),
tests/stage6/reference/golden/shipping.ts, and new tests under tests/stage6/s5c/k2-*.test.ts.
TASKS:
1. Export dataset \`shipping\` (one row per waybill): align with app/modules/shipping-costs/stats.ts after S5 (R4-10, R4-17): a credit-only waybill must not be
   state=actual with a negative actual_cost presented as the waybill's shipping cost — mark it distinctly (read export-contract.ts / finance-readiness.md for
   the allowed states; if a new state value or column is needed, add it consistently in the contract, the CSV/XLSX header text and docs/finance-readiness.md,
   and check tests/stage6/reports/readiness-docs.test.ts); a Recipient-paid waybill (estimate payer Recipient or owner mark «Платить отримувач» / «Без витрат на
   доставку») must not carry a shop forecast or delta. Reuse the stats predicates (export them from stats.ts / stats.server.ts if needed — stats.ts is owned by
   nobody now; you may export existing helpers from it but not change its behaviour). Test: real flows (credit-only waybill, Recipient waybill, normal waybill) →
   export rows; and that averaging the exported comparable rows equals the stats \`difference\`. Re-run tests/stage6/reports and tests/stage6/shipping.
2. FX change log (P3b REQUEST 2): add a boolean field (e.g. closedMonth) to CHANGE_LOG_FIELDS.fx_rate and set it in saveManualRate for a closed-month
   addition, so the change history itself marks it (no personal data). Check every consumer of the change-log field whitelist (history views in reports,
   «Історія змін») renders the new field without raw keys (uk + en labels if the UI maps field names). Test.
3. Rates anchor (I1 REQUEST 4): id="needed-rates" on the «Курси, потрібні записам відкритих місяців» card; RATES_NEEDED_PATH = "/finance/rates#needed-rates";
   update the expected href in periods-rates-link.test.ts; make sure scripts/e2e-stage6.mjs still finds the card (it finds it by title — do not edit the script;
   if it would break, say so under REQUESTS).
4. G15_EXPECTED (P2 REQUEST 4): add per-country comparable / difference (and creditOnly if the golden covers it) to tests/stage6/reference/golden/shipping.ts,
   computed BY HAND from the golden data (do not copy from the app output); golden-g15 must pass.
Run: tsc; tests/stage6/reports, tests/stage6/shipping, tests/stage6/fx, tests/stage6/periods, tests/stage6/s5-integration, tests/stage6/core, tests/i18n on
PGlite; your new tests + tests/stage6/fx on PostgreSQL; build once.`

const K3 = `${COMMON}

YOU ARE: K3 (UI follow-ups).
YOU OWN: app/components/finance/period-bar.tsx, app/pages/analytics.tsx, app/pages/finance-settings.tsx, app/modules/finance-reports/settings-form.ts,
app/i18n/messages/analytics.ts, app/i18n/messages/finance-reports.ts, app/components/finance-analytics/pnl-table.tsx, app/i18n/messages/finance-dashboard.ts,
and new tests under tests/stage6/s5c/k3-*.test.ts (and tests/stage6/analytics/s5-p4b-ui.test.ts only to extend, never weaken).
TASKS:
1. PeriodBar compareModes (P4b REQUEST 3): optional prop limiting the «Порівняти з» options; on the analytics «Порівняння» tab do not offer «Без порівняння»
   (a stale compare=none URL must still show the existing «Немає періоду порівняння» empty state, not crash). Other PeriodBar users unchanged (test).
2. Settings form default amounts (R9-40 note): amounts shown in the Ukrainian finance settings form must use the locale's decimal separator (e.g. «610,00»),
   English keeps «610.00»; parsing already accepts both — round-trip test: render → submit unchanged form → settings version unchanged and values equal.
3. P&L «Разом» of a cost line known only by forecast (minor list §8.6 first row): keep the number arithmetic (the «Разом» cell stays the sum of facts so lines
   still add up to GP/PR and the E2E recomputation holds), but when the fact is 0,00 and the line has a forecast or missing data, show the same «немає факту»
   marker the dashboard uses (badge / note) next to it, so 0,00 is never presented as a known zero. Do not change data-value attributes that
   scripts/e2e-stage6.mjs reads (check the script for pnl-table selectors: data-line, data-col, data-value) — if you must, list exact changes under REQUESTS.
   Tests uk + en.
4. Check at 320 px that nothing you touched overflows: use Playwright (require('playwright'), chromium.launch()) against a private demo server you start from a
   fresh build (copy build/, drizzle/, workers/, server.mjs, package.json into ${SD}/s5c-ui/, symlink node_modules, DEMO_MODE=true DEMO_DATA_DIR=<fresh>
   PORT=<free 39xx> NODE_ENV=production NODE_OPTIONS=--max-old-space-size=192 node server.mjs). Pages: /demo/analytics?tab=compare, /demo/finance/pnl,
   /demo/finance/settings at 320 and 1280, uk and en; report horizontal overflow and screenshots path. Stop the server and delete data dirs afterwards.
Run: tsc; tests/stage6/analytics, tests/stage6/reports, tests/stage6/settings, tests/stage6/ui, tests/i18n on PGlite; build.`

const D2 = (hs) => `${COMMON}

YOU ARE: D2 (docs for S5c). You change NO code and NO tests.
YOU OWN: docs/stage6-design.md (§21.5 and, where a hand-off asks, the matching main sections marked «(S5c, …)»), docs/stage6-minor-findings.md,
docs/stage6-testing.md (only owner-visible changes), docs/stage6-handoffs/s5/K1.md, K2.md, K3.md (new), docs/stage6-handoffs/README.md (s5 entry: add S5c
and workflows/stage6-s5c-followups.js), CLAUDE.md (at most 2 lines if an invariant changed).
The three hand-offs:
${hs}
TASKS: save each hand-off verbatim to docs/stage6-handoffs/s5/K1.md / K2.md / K3.md (scan for secrets / personal data first); append the three «Відхилення
кроку S5c (…)» blocks to §21.5 after the S5 blocks; in docs/stage6-minor-findings.md §8 mark each row that was fixed as «✅ виправлено в S5c (K…)» (keep the
row, strike nothing silently) and add any new limitation the hand-offs report; update the I1 §21.5 block sentence that says orders.server.ts still calls
sqlPaymentDate without the rule, if K1 fixed it; update docs/stage6-testing.md where the owner sees a change (compare tab options, settings amounts
format, P&L «немає факту» marker, rates link anchor, export shipping state). Run tests/stage6/reports/readiness-docs.test.ts,
tests/stage6/golden/coverage-matrix.test.ts, tests/stage5/readiness-docs-scripts.test.ts, tests/stage6/e2e-script.test.ts, tests/i18n and report counts.`

phase('Fix')
const results = await parallel([
  () => agent(K1, { label: 'K1: order finance tail', phase: 'Fix' }),
  () => agent(K2, { label: 'K2: export/fx/rates', phase: 'Fix' }),
  () => agent(K3, { label: 'K3: UI follow-ups', phase: 'Fix' }),
])
const names = ['K1', 'K2', 'K3']
const hs = results.map((r, i) => `<<<${names[i]}\n${r || '(no hand-off returned)'}\n${names[i]}>>>`).join('\n')
phase('Docs')
const d2 = await agent(D2(hs), { label: 'D2: S5c docs', phase: 'Docs' })
return { K1: results[0], K2: results[1], K3: results[2], D2: d2 }
