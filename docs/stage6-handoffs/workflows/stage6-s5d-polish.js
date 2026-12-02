export const meta = {
  name: 'stage6-s5d-polish',
  description: 'Stage 6 S5d: last polish round for owner-visible minor items left after S5c (texts, markers, export explanations, E2E coverage), then docs',
  phases: [
    { title: 'Polish', detail: 'L1 UI texts ∥ L2 export/fees/attention/E2E' },
    { title: 'Docs', detail: 'S5d deviations, minor list rows' },
  ],
}

const SD = '/tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad'
const COMMON = `
Context: ONE TUNNE Logistics, stage 6 (finance), branch claude/stage-6-finance-analytics, repo /home/user/onetunne-logistics (HEAD f9d9bcd, tree clean).
Steps S5 and S5c fixed the final-review findings; hand-offs in docs/stage6-handoffs/s5/ (K1.md, K2.md, K3.md are the latest). Open minor items are in
docs/stage6-minor-findings.md §8.9. You close some of them now (step «S5d»). This is the LAST polish round — keep changes small and safe.
Do NOT run git commands that change the tree, index or history. Another engineer works in parallel: touch ONLY your files; anything else → REQUESTS.
Rules: no real personal data or secrets; never weaken or delete existing tests; each behaviour/text change gets a regression test you prove fails without it
(revert, run, restore, sha256sum). Vitest --maxWorkers=1 or 2. PostgreSQL: \`service postgresql start\`, TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)
(never write that literal URL into a committed file). Finance dashboard query budget < 80 (71 / 64; buildReportData 73) must not grow — re-run
tests/stage6/analytics/perf-pg.test.ts on PostgreSQL if you touch anything the dashboard or buildReportData calls. Build only via
\`flock /tmp/stage6-build.lock npm run build\`. No render.yaml / real services. uk is the main language; en texts must contain no Cyrillic.
Final message IS your hand-off (English): Files, Fixes + regression tests + mutation proof, Tests run (exact counts), Deviations for docs/stage6-design.md §21.5
(Ukrainian, block «Відхилення кроку S5d (<id> — …)»), Known limitations, REQUESTS.`

const L1 = `${COMMON}

YOU ARE: L1 (owner-visible texts and markers).
YOU OWN: app/pages/finance-pnl.tsx, app/pages/finance-reports.tsx (PnlTable props and changeText only), app/i18n/messages/finance-dashboard.ts,
app/pages/finance-settings.tsx (country forecast table layout only), app/ui/styles.css (only new rules for that table, if needed), app/pages/finance-rates.tsx
(versions card badge), app/modules/fx/queries.server.ts (only to expose closedMonth of a version), app/i18n/messages/finance-fx.ts, and new tests under
tests/stage6/s5d/l1-*.test.ts (you may extend tests/stage6/s5c/k3-*.test.ts, never weaken).
TASKS:
1. K3 REQUEST 1: pass completeness={…} (already in the loader data) to PnlTable on finance-pnl.tsx (~line 132) and finance-reports.tsx (~line 455), so the
   «немає факту» marker shows N and the «Немає даних»-only case. No new queries. SSR test on both pages (uk + en).
2. Ukrainian plural (K3 REQUEST 5): the shared orders() helper in finance-dashboard.ts gives «2 замовлень» where nominative «2 замовлення» is needed.
   Provide two helpers (nominative: 1 замовлення / 2–4 замовлення / 5+ замовлень; genitive: 1 замовлення / 2–4 замовлень / 5+ замовлень — check the
   correct forms; ICU plural categories one/few/many/other as used by the project's i18n) and use the right one for every key (kpi.turnoverNote,
   kpi.ordersCount, breakdown.noFact/noFactShipping, widget.turnoverNote, pnl.noFactCount/noFactShippingCount, «прогноз для N замовлень» = genitive, etc.).
   Read each sentence to decide. Test renders for n = 1, 2, 5, 21, 22, 25 for each changed key. Grep other i18n modules for the same «# замовлень» few-form
   mistake in nominative positions and list them under REQUESTS (do not edit files you don't own).
3. Settings «Таблиця прогнозу доставки за країнами» at 320 px: the currency select is squeezed to «U.». Make the row wrap / stack on narrow screens so the
   country, amount and currency are readable (CSS or markup in your files only). Verify with Playwright at 320 and 1280 (uk + en) on a private demo server
   from a fresh build (copy build/, drizzle/, workers/, server.mjs, package.json into ${SD}/s5d-ui/, symlink node_modules; DEMO_MODE=true
   DEMO_DATA_DIR=<fresh> PORT=<free 39xx> NODE_ENV=production NODE_OPTIONS=--max-old-space-size=192 node server.mjs); report measured widths; stop the
   server, delete data dirs. Also check /demo/finance/pnl at 320 with the marker (no overflow).
4. «Історія змін» changeText (K2 REQUEST 1): show flags and impact fields first (closedMonth, rateVersion, affectedEntries, deltaReporting and similar),
   independent of jsonb key order; keep the 8-key limit or raise it modestly; test with a change-log row whose keys come back in PostgreSQL order
   (run the test on PostgreSQL too).
5. Rates «Версії ручних курсів» card (K2 REQUEST 3): show a «закритий місяць» badge for a version created as a closed-month addition (read after.closedMonth
   from the change log or the stored version — no extra query per row; one query at most if needed). Test uk + en.
Run: tsc; tests/stage6/analytics, tests/stage6/reports, tests/stage6/fx, tests/stage6/settings, tests/stage6/ui, tests/stage6/s5c, tests/i18n on PGlite;
perf-pg + your PG tests on PostgreSQL; build once.`

const L2 = `${COMMON}

YOU ARE: L2 (export explanations, fee comparison gateways, attention for posted shipping under N/A, E2E coverage).
YOU OWN: app/modules/finance-reports/export.server.ts, app/i18n/messages/finance-reports.ts, app/modules/expenses/fee-rules.server.ts,
app/modules/order-finance/sync.server.ts and app/modules/finance/core/discrepancies*.ts ONLY for task 3 (read first; if it needs a schema change, do NOT do it —
report under REQUESTS), app/i18n/messages/finance-orders.ts (task 3 texts), scripts/e2e-stage6.mjs, tests/stage6/e2e-script.test.ts,
tests/stage6/shipping/golden-g15.test.ts (extend only), and new tests under tests/stage6/s5d/l2-*.test.ts.
TASKS:
1. XLSX «Пояснення» sheet (K2 REQUEST 2): list the states each dataset can have (shipping: credit_only, not_applicable, no_rate and the component states;
   others converted / no_rate where used) with uk/en explanations; extend datasetHelp.shipping on the export page with «лише кредит / платить отримувач».
   Test: build the XLSX of shipping and assert the explanation rows (uk + en); docs/finance-readiness.md tests must still pass (do not edit that doc; list doc
   text under REQUESTS).
2. feeForecastVsActual gateway set (K1 limitation): build an order's gateway set only from counted transactions (transactionCounts with
   testTransactionsCounted(order.shopifyTest, includeTestOrders)), so a stray test or failed transaction on another gateway does not drop a regular order from the
   comparison. Test (regular order + stray test transaction on another gateway → compared; setting on/off for a test order).
3. Attention for posted shipping under a «Не застосовується» component (K1 REQUEST 2): an order with an owner mark «Платить отримувач» / «Без витрат на
   доставку» (or «no shippable lines») that nevertheless has a posted carrier-invoice shipping fact shows the component as not_applicable while −X is in the
   journal. Rule 10 (owner mark wins) stays. Surface it honestly: open a finance discrepancy (use the existing discrepancy mechanism and its codes registry —
   read app/modules/finance/core and docs/stage6-design.md for discrepancy codes; a new code needs its i18n text uk + en and a «Потребує уваги» entry if
   discrepancies appear there automatically) when the fact exists under such a mark, and close it when the mark or the fact goes away. Keep it inside the
   existing syncOrderFinance transaction (under FINO); no extra queries on the dashboard. If the reference model has a reconcile / discrepancy layer that should
   agree, mirror it; otherwise state so. Test with real flows (mark + invoice import → discrepancy open; remove mark → closed; resync idempotent).
   If this turns out to require a schema change or touches files you don't own, STOP and report under REQUESTS instead.
4. E2E (K3 REQUEST 3 + S5c coverage) in scripts/e2e-stage6.mjs: P&L forecast-only shipping «Разом» 0,00 with the [data-nofact] marker (selectors from
   docs/stage6-handoffs/s5/K3.md; after L1's change the marker may include N — accept with or without N); compare tab has no option value="none";
   settings uk shows decimal comma in amount inputs (and en a dot); export shipping CSV: credit-only / Recipient rows (if the demo has them) are not
   state=actual with a negative cost; rates «Курси, потрібні…» card is reachable via #needed-rates from the periods checklist link when that item is blocked
   (if the demo state makes it reachable; otherwise skip with a comment). Keep existing checks. Do not run the full E2E (the lead runs it on the final build);
   run node --check and tests/stage6/e2e-script.test.ts, and run ONLY the steps you touched with E2E_ONLY against a private demo server from a fresh build
   (see the script header; copy build/, drizzle/, workers/, server.mjs, package.json to ${SD}/s5d-e2e/, symlink node_modules, fresh DEMO_DATA_DIR, free port 39xx,
   NODE_OPTIONS=--max-old-space-size=192). Engineer L1 changes texts/markers concurrently; if your check depends on their change, make it tolerant and say so.
   Stop the server, delete data dirs.
5. golden-g15 (K2 REQUEST 4): assert G15_EXPECTED.comparison and creditOnly in the real-flow G15 test.
Run: tsc; tests/stage6/reports, tests/stage6/expenses, tests/stage6/order-finance, tests/stage6/shipping, tests/stage6/golden, tests/stage6/reference,
tests/stage6/core, tests/stage6/s5c, tests/i18n on PGlite; your PG tests + tests/stage6/order-finance on PostgreSQL; perf-pg; build once.`

const D3 = (hs) => `${COMMON}

YOU ARE: D3 (docs for S5d). You change NO code and NO tests.
YOU OWN: docs/stage6-design.md (§21.5 and matching main sections marked «(S5d, …)»), docs/stage6-minor-findings.md, docs/stage6-testing.md (owner-visible
changes only), docs/finance-readiness.md (only what L2 asks), docs/stage6-handoffs/s5/L1.md, L2.md (new), docs/stage6-handoffs/README.md (s5 entry: add S5d and
workflows/stage6-s5d-polish.js), CLAUDE.md (at most 2 lines if an invariant changed; you may also update the stage-6 header line to say S5 is done).
The hand-offs:
${hs}
TASKS: save the hand-offs verbatim to docs/stage6-handoffs/s5/L1.md and L2.md (scan for secrets/personal data first); append «Відхилення кроку S5d (…)»
blocks to §21.5; in docs/stage6-minor-findings.md mark each closed row «✅ виправлено в S5d (L…)» and add new limitations; apply doc REQUESTS from the
hand-offs that fall in your files; update docs/stage6-testing.md where the owner sees a change. Do NOT edit ROADMAP.md, DEVELOPMENT_CHECKPOINT.md or
§24.3. Run tests/stage6/reports/readiness-docs.test.ts, tests/stage6/golden/coverage-matrix.test.ts, tests/stage5/readiness-docs-scripts.test.ts,
tests/stage6/e2e-script.test.ts, tests/i18n and report counts.`

phase('Polish')
const results = await parallel([
  () => agent(L1, { label: 'L1: UI texts & markers', phase: 'Polish' }),
  () => agent(L2, { label: 'L2: export/fees/attention/E2E', phase: 'Polish' }),
])
const names = ['L1', 'L2']
const hs = results.map((r, i) => `<<<${names[i]}\n${r || '(no hand-off returned)'}\n${names[i]}>>>`).join('\n')
phase('Docs')
const d3 = await agent(D3(hs), { label: 'D3: S5d docs', phase: 'Docs' })
return { L1: results[0], L2: results[1], D3: d3 }
