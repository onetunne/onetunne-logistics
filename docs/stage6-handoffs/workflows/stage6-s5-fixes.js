export const meta = {
  name: 'stage6-s5-fixes',
  description: 'Stage 6 S5: fix confirmed critical/major (and selected upgraded) findings of the final review in 8 packages with disjoint file ownership',
  phases: [{ title: 'Fix', detail: '8 packages, targeted tests, mutation proofs' }],
}

const COMMON = `
You are an engineer on ONE TUNNE Logistics (repo /home/user/onetunne-logistics), stage 6, step S5 (fixes after the ONE
comprehensive independent final review). The full verified findings are in docs/stage6-handoffs/s5/review-findings.json —
read YOUR findings there by _id (title, summary, failure_scenario, evidence, suggested_fix, and the verifier's reasoning in
"verify"/"reproduce", which may correct the reviewer). Read CLAUDE.md «Етап 6» rules that apply to your files.
Rules:
- STRICT FILE OWNERSHIP: edit only the files/dirs listed under "Your files" (plus NEW test files in the test dirs given).
  Seven other engineers edit other files of the same working tree in parallel. Do NOT edit docs/** (except where your
  package says so), ROADMAP.md, CLAUDE.md, README.md, DEVELOPMENT_CHECKPOINT.md, tests/stage6/reference/model/index.ts,
  or any file of another package — put needed changes under REQUESTS.
- No git commands that change the tree/index/history. No external services; no Shopify/Render; render.yaml untouched.
  Fictional data only; no secrets; never use mcp__Shopify__* tools.
- Targeted tests only: npx vitest run <files> --maxWorkers=1 (memory is shared; never the whole suite). PostgreSQL for
  SQL/locks/concurrency: "service postgresql start", TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)
  (never write that URL into files; write $TEST_DATABASE_URL). npx tsc --noEmit -p . must be clean (if a type error is in
  another package's in-progress file, say so). Build only if needed: flock /tmp/stage6-build.lock npm run build.
- Every fix gets a regression test that reproduces the reviewer's failure scenario; prove it fails without the fix
  (temporarily revert, see it fail, restore, sha256sum check). Do not weaken existing tests; if an existing test encoded the
  wrong behaviour, change it and explain why in the hand-off. If the reference model (tests/stage6/reference/model/<file> you
  own) encodes the same wrong rule, fix it there too so golden tests stay meaningful.
- Money: BigInt helpers (app/lib/money.ts); missing money never becomes 0; forecast never mixed into fact; finance is
  owner-only (requireFinance first line in services; requireFinanceOr403 in page loader+action); F8 registry
  (app/modules/finance/core/contracts.ts) — pages/routes must not import internal posting functions; lock order §17.8/F10.
- UI texts: uk default + en in app/i18n/messages/<your module>.ts; times Europe/Kyiv; mobile 320 px.
- Keep changes minimal and focused on the findings; if you conclude a finding should NOT be fixed (or only partly), explain
  with evidence instead of forcing it.
- If the dashboard is touched: the PostgreSQL query budget (tests/stage6/analytics/perf-pg.test.ts, < 80) must hold.
Return a hand-off (plain text): per finding _id — what was wrong, the fix, the regression test, the mutation proof;
Files (created/modified); Tests run with exact counts (PGlite and PostgreSQL); Deviations from docs/stage6-design.md as
ready-to-paste Ukrainian text for §21.5 «Відхилення кроку S5 (<package id> …)»; Known limitations; REQUESTS.
`

const PKGS = [
  { id: 'P1', label: 'costing', findings: 'R3-04 (critical), R8-28 (major), R3-07 (minor, take it), R10-44 (comments, take it)',
    files: `app/modules/costing/**, app/modules/production/stats.server.ts, app/modules/production/queries.server.ts,
app/modules/inventory/ledger.server.ts (comment only), app/pages/production.tsx (only if R3-07 needs passing the actor/ctx),
app/i18n/messages/finance-costs.ts, tests/stage6/reference/model/costing.ts; tests: tests/stage6/costing/ (new files), tests/stage5/ production tests if affected.`,
    notes: `R3-04: a unit with unknown cost marked defective and then repaired must come back with UNKNOWN cost (never a known 0).
Check every path of defect layers (defect, repair, write-off, return of defective) and the stock value / COGS consequences.
R8-28: confirmCostSuggestions must not take a new FINO after syncing another order; at most one flushValuationResults with
order effects per transaction (collect pattern); prove with a PostgreSQL concurrency test (deadlock 40P01 before, none after).
R3-07: decide includeCosts inside the stats service with canFinance(actor, "view") (the S4b F4 change) instead of a caller flag.` },
  { id: 'P2', label: 'invoice import + shipping stats', findings: 'R4-08 (critical), R4-09 (critical), R4-10 (major), R4-11, R4-12, R4-14, R4-17 (credit-only waybill part), R9-42 (minors, take them)',
    files: `app/modules/finance-import/**, app/modules/shipping-costs/**, app/pages/finance-shipping.tsx,
app/pages/finance-shipping-import.tsx, app/pages/finance-shipping-invoice.tsx, app/pages/finance-shipping-sample.tsx,
workers/** (xlsx worker, only if needed), app/i18n/messages/finance-shipping.ts, tests/stage6/reference/model/invoice-import.ts,
tests/stage6/reference/model/shipping.ts; tests: tests/stage6/import/, tests/stage6/shipping/.`,
    notes: `R4-08: total/summary rows whose label is not an exact match («Разом:», «Всього до сплати», «Итого», «Total») must never
be posted as a cost: robust label detection AND a guard (a no-number row whose amount equals the sum of the other lines →
suspected total, blocking the save until the owner explicitly confirms/ignores it). R4-09: a credit note with positive
amounts must be a credit (negative) or be refused with a clear row error — choose per design §7.3/§7.5 and explain.
R4-10: per-country «Різниця» only over waybills that have BOTH forecast and actual (as forecastVsActual does); exclude
recipient-paid waybills from forecast. R4-14: resolve the order first, lockFinanceOrders, then recordExternalWaybills (lock
order F10). R4-17: a waybill with only credit lines is not an «actual» waybill with negative cost in statistics.
R4-11 control total per currency; R4-12 when amounts exclude VAT require a VAT/gross column (row error otherwise);
R9-42 demo default carrier = the sample's carrier, disabled «Перевірити» shows a reason. Keep the sample-based E2E
(scripts/e2e-stage6.mjs, not yours) working: if visible texts/flows of the import wizard change, list exact expectations
the E2E must update under REQUESTS.` },
  { id: 'P3a', label: 'order finance', findings: 'R2-01 (major), R4-13 (minor, take it: reference model + `st` from shop-paid waybills)',
    files: `app/modules/order-finance/**, app/modules/expenses/allocation.server.ts (only if fee-coverage callers need the
shared predicate), app/components/finance/finance-card*.tsx (only the paid line if needed), app/i18n/messages/finance-orders.ts,
tests/stage6/reference/model/order-posting.ts, tests/stage6/reference/model/order-card.ts, tests/stage6/reference/model/dynamics.ts;
tests: tests/stage6/order-finance/, tests/stage6/golden/ (only expectations that encoded the wrong rule).`,
    notes: `R2-01: one shared predicate for whether a transaction counts (a test transaction counts iff the order is a test
order AND finance.includeTestOrders is on), used by the card «Оплачено покупцем», fee coverage (WP4 and WP6), feeEntries,
fxAdjustmentEntries, paymentDateOf, sync. Never show «Оплачено покупцем» as a complete 0,00 when SUCCESS payments exist but are
excluded. Mirror in the reference model so golden tests keep meaning. R4-13: align the reference model with rule 10 (pending
excludes recipient-paid) and compute the shipping state from shop-paid waybills only; add a mixed Sender + Recipient parity case.` },
  { id: 'P3b', label: 'manual rates in closed months', findings: 'R1-00 (major)',
    files: `app/modules/fx/**, app/pages/finance-rates.tsx, app/i18n/messages/finance-fx.ts, tests/stage6/reference/model/fx.ts
(only if needed); app/modules/finance/periods/** only if strictly needed for the checklist text; tests: tests/stage6/fx/, tests/stage6/periods/.`,
    notes: `R1-00: the owner must be able to supply a missing rate whose date lies in a CLOSED month when an OPEN month needs it
(payment-date fx_on, late entries) — otherwise the next month can never be closed without reopening the previous one.
Suggested: allow ADDING a manual rate on a closed-month date only when no current rate exists for that currency and date
(never replace/void an existing one there), with reason and change log; closed months keep reading their final snapshots
(verify nothing of a closed month changes: snapshots, closed-month guards for entries). Explain on the rates page why it is
allowed. Write the deviation text for §3.4. PostgreSQL test for the locking path (lockRateDates / FIPE).` },
  { id: 'P4a', label: 'reports, export, snapshots, settings form', findings: 'R6-21 (critical), R6-22 (major), R6-23, R9-38, R9-41, R9-40 (minors, take them)',
    files: `app/modules/finance-reports/**, app/modules/finance-analytics/report-data.server.ts, app/pages/finance-reports.tsx,
app/pages/finance-export.tsx, app/pages/finance-settings.tsx (only settings-form error texts if needed), app/i18n/messages/finance-reports.ts,
docs/finance-readiness.md (only if a dataset/command field changes; tests/stage6/reports/readiness-docs.test.ts must pass),
tests/stage6/reference/model/snapshots.ts; tests: tests/stage6/reports/, tests/stage6/settings/.`,
    notes: `R6-21: products export and AI dataset must list every product exactly once (fix the callers and the test that
encoded the duplicate). R6-22: an XLSX export must never kill the server under NODE_OPTIONS=--max-old-space-size=192
(Render free); measure peak RSS/heap of the largest allowed XLSX on a seeded DB, then lower the XLSX row limit and/or stream
or build in a worker with limits; larger exports → clear message to use CSV; keep 50k for CSV if it is safe (measure).
R6-23: «Змінено після формування» must not fire only because a still-running period's forecast/current stock value changed
(exclude those sections from the comparison for open periods, or store asOf) — closed-month semantics unchanged.
R9-38: the pnl export state column must reflect completeness (or be removed for non-PR lines) — never «actual» for forecast-
containing lines. R9-41: discrepancy counts consistent or clearly labelled by scope. R9-40: country code validated against
the regions list; correct messages.` },
  { id: 'P4b', label: 'dashboard, P&L, analytics UI', findings: 'R9-33 (major), R9-34 (major), R9-36, R9-37 (minors, take them)',
    files: `app/pages/finance.tsx, app/pages/analytics.tsx, app/pages/finance-pnl.tsx, app/components/finance-analytics/**,
app/modules/finance-analytics/** EXCEPT report-data.server.ts, app/i18n/messages/finance-dashboard.ts, app/i18n/messages/analytics.ts,
tests/stage6/reference/model/pnl.ts (only if needed); tests: tests/stage6/analytics/.`,
    notes: `R9-33: the Comparison tab must never compare a period with itself by default (default previous period; EmptyState
if no base; show the «Порівняти з» select). R9-34: compact P&L (and compare table) — GP from the P&L line GP (NR + F), or a
clearly labelled tile metric with «за N з M» coverage; never a coverage-restricted GP right under NR/F totals. R9-36: «Чистий
прибуток» row «Разом» for a closed complete month must show the value (via profitLabelFor rules), otherwise «Факт X / ≈ Y».
R9-37: shipping «0,00» when only forecasts exist → «немає факту (N відправлень без рахунку)» / badge, never a bare known 0
(owner block 9: missing actual costs are never shown as zero). Dashboard query budget < 80 must hold (perf-pg on PostgreSQL).
The stage 6 E2E (scripts/e2e-stage6.mjs, not yours) checks dashboard/P&L texts and recomputes values: list any visible
text/selector changes the E2E must follow under REQUESTS with exact lines.` },
  { id: 'P5a', label: 'partners', findings: 'R5-18, R5-19, R8-30 (minors upgraded: money period, misleading money column, lock order)',
    files: `app/modules/partners/**, app/pages/finance-partners.tsx, app/pages/finance-partner.tsx, app/i18n/messages/partners.ts,
tests/stage6/reference/model/partners.ts (only if needed); tests: tests/stage6/partners/.`,
    notes: `R5-18: a commission adjustment for a fact known late must be dated max(event date, recognition date) with the
late-completion flag like WP4 — never "today" into the wrong (possibly closed) month. R5-19: the list must not show cancelled
commission as accrued (net column or an extra «Коригування / скасовано» column). R8-30: take FOR NO KEY UPDATE on the partners
row (version CAS already serializes edits) so it cannot deadlock with order syncs holding FINO; PostgreSQL test.` },
  { id: 'P5b', label: 'infra: jobs, warehouse commands, inventory-sync returns, JIT, money CSS', findings: 'R7-27, R8-31, R10-43, R8-29, R9-35 (R9-35 is major; the others upgraded)',
    files: `app/modules/jobs/**, app/modules/warehouse/commands.server.ts, app/modules/inventory-sync/returns.server.ts,
app/db/client.server.ts (openPostgres only), app/ui/styles.css, app/pages/finance-orders.tsx (table layout only);
tests: tests/unit/, tests/stage5/ (inventory-sync returns, warehouse commands), tests/stage6/ui/.`,
    notes: `R7-27: jobs.last_error must store only redacted info (error name/SQLSTATE code/safe first line — reuse the logger's
redact rules), never SQL text or params (design §14.2); check how the shopify-sync page shows it. R8-31: no Promise.all on a
transaction handle — use app/lib/sequential.ts. R10-43: stock reconciliation counts every refund line with restocked = true
(RETURN, CANCEL, LEGACY_RESTOCK), never NO_RESTOCK — consistent with app/modules/returns/rules.ts; regression case
CANCEL+restocked. R8-29: disable PostgreSQL JIT for the application's pool (e.g. Pool options '-c jit=off' or SET on connect)
— measure before/after on a seeded PostgreSQL DB for the finance orders list; PGlite unaffected; do not change Render.
R9-35: money amounts never break mid-number (white-space: nowrap on the amount; the orders table scrolls inside its
container at desktop widths); check 320/375/1280 with Playwright on a built demo if you can (own port, kill after).` },
]

phase('Fix')
const results = await parallel(PKGS.map((p) => () => agent(`${COMMON}
Your package: ${p.id} — ${p.label}.
Findings to fix: ${p.findings}.
Your files: ${p.files}
Notes: ${p.notes}`, { label: `${p.id}: ${p.label}`, phase: 'Fix', effort: 'high' })))
return Object.fromEntries(PKGS.map((p, i) => [p.id, results[i]]))
