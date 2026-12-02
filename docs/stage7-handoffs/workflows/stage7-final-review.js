export const meta = {
  name: 'stage7-final-review',
  description: 'Stage 7 (Sidekick) one comprehensive final review: 5 dimensions → adversarial verification → area fixers → integration checks and docs',
  phases: [
    { title: 'Review', detail: '5 independent reviewers: security, bulk, Shopify conformance, command data, UX/i18n/mobile' },
    { title: 'Verify', detail: 'adversarial verification of critical/important findings' },
    { title: 'Fix', detail: 'one fixer per file area with regression tests' },
    { title: 'Integrate', detail: 'shared-file fixes, full targeted checks, docs (§18, minor findings)' },
  ],
}

const SP = args.scratch
const BASE = args.base
const PGURL = args.pgurl

const COMMON = `
CONTEXT
- Repository: /home/user/onetunne-logistics, branch claude/stage-7-sidekick (HEAD ${args.head}). Stage 7 code = \`git diff ${BASE}..HEAD\` (base = stage 6 head). Earlier stages are context, not review targets, except where stage 7 changed or calls them.
- Read FIRST: docs/stage7-design.md (§0–§18; §5.2 owner command coverage, §15 ownership/shared edits, §17 unknowns, §18 deviations), docs/stage7-handoffs/feasibility/decisions.md (D1–D15), docs/sidekick-readiness.md, docs/stage7-minor-findings.md (KNOWN minor items M7-01…M7-33 — do not re-report them unless you show they are actually worse than described), docs/stage7-testing.md. CLAUDE.md is already in your context (stage 7 section).
- Owner's stage-7 request (summary): Sidekick (built into Shopify Admin) is the main AI; no own chat, no paid AI APIs. Integrate via official App Extensions / App Actions (intents) / App Data (tools) / App Bridge Tools API & Launch API, compatible with our private custom app and Admin API 2026-10. Commands uk/en: waybills (create one; create all for paid orders; create for Germany; reissue; cancel; print all waybills and invoices; orders without waybills; check shipment statuses) reusing existing functions; orders (search, check addresses/postcodes/phones, suggestions, edit after confirmation, bulk-fix unambiguous errors, Shopify resync, problem/delayed orders, lists); warehouse/production (stock, reservations, batches, packaging materials; operations/batches only after user confirmation); finance owner-only with numbers only from our finance module (month earnings, order net profit, avg shipping cost, most profitable product, production spend, financial report); bulk operations for tens–hundreds of orders (find, check addresses/items/customs, ready vs problem counts, ONE confirmation on a concrete list, background queue, progress+summary, skip problem orders, no duplicate waybills); UI: standard Sidekick is main, optional «Запитати Sidekick» button via Launch API, PC+mobile within official capabilities; SECURITY: Sidekick cannot bypass user permissions; every action checked by server; creating/cancelling waybills and other important ops need confirmation; journal of commands and results; no excess personal data; do not bypass Shopify limits. Telegram/WhatsApp: universal internal command layer + knowledge base only; Sidekick is NOT an external API.
- Hard rules: never touch the real store, Render, real Nova Post, real Shopify; never use mcp__Shopify__* tools; no real personal data or secrets anywhere; do not commit, push, merge or change git state (no git checkout/stash/reset/commit). Only the lead commits.
- Concurrency: another agent works in the same checkout at the same time. Builds: \`flock /tmp/stage6-build.lock npm run build\`. PostgreSQL tests: \`service postgresql start\` if needed, then \`TEST_DATABASE_URL=${PGURL} npx vitest run <files>\` (each file gets its own temp DB). PGlite tests: \`npx vitest run <files>\`.
- Demo server (only if you need a browser): copy build/, drizzle/, workers/ (if present), server.mjs, package.json and node_modules symlink into your own scratch dir under ${SP}/<your-label>/app, run there with \`NODE_ENV=production DEMO_MODE=true DEMO_DATA_DIR=<fresh dir> PORT=<unique port 39xx> NODE_OPTIONS=--max-old-space-size=192 node server.mjs\`; Playwright is preinstalled (require('playwright'), chromium.launch()). Stop the server and delete your scratch copy when done.
- Scratch files: only under ${SP}/<your-label>/. Reproduction tests that must live under tests/ (vitest include = tests/**/*.test.ts) go ONLY in tests/_review-<your-label>/ and MUST be deleted before you return (paste their content into your output instead).
`

const FINDINGS_SCHEMA = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          severity: { type: 'string', enum: ['critical', 'important', 'minor'] },
          area: { type: 'string', enum: ['endpoint_commands', 'bulk', 'client_extensions', 'shared', 'docs'] },
          files: { type: 'array', items: { type: 'string' } },
          description: { type: 'string' },
          evidence: { type: 'string', description: 'file:line references, quotes of code/docs, commands run and their output' },
          failureScenario: { type: 'string', description: 'concrete inputs/state → wrong result' },
          suggestedFix: { type: 'string' },
          reproduction: { type: 'string', description: 'test code or exact steps that show the defect; empty if none' },
        },
        required: ['title', 'severity', 'area', 'files', 'description', 'evidence', 'failureScenario', 'suggestedFix', 'reproduction'],
      },
    },
    checkedOk: { type: 'array', items: { type: 'string' }, description: 'what you checked and found correct (short lines)' },
    notes: { type: 'string' },
  },
  required: ['findings', 'checkedOk', 'notes'],
}

const SEVERITY_RULES = `
SEVERITY
- critical: violates an owner security rule (permission bypass, a write reachable from a Sidekick tool without a human click, PII leak to Sidekick/journal/logs, finance visible to staff, duplicate waybill possible, real store/carrier reachable from demo), data loss/corruption, or a crash of a core flow.
- important: wrong result a user will act on (wrong counts/numbers/lists, a bulk op that skips or double-processes items, confirmation bound to a different list than previewed, contradicting the official Shopify docs in a way that would break on a real store, a broken page/flow on PC or 320–390 px phone, broken uk/en text on a main path), or a missing owner requirement claimed as done.
- minor: everything else (style, duplication, small UX, docs wording). Report minor items briefly; they are NOT fixed now.
Report only defects you have evidence for (file:line, quotes, command output). Max ~12 findings; prefer fewer, well-evidenced ones. Area: endpoint_commands = app/routes/sidekick-tool.tsx, app/server/sidekick-context.server.ts, app/modules/commands/**, app/modules/knowledge-base/**; bulk = app/modules/bulk-operations/**, app/pages/{bulk-operation,operation-status}.tsx, app/components/{bulk-entry-links,labels-download}.tsx, i18n bulk-operations; client_extensions = app/lib/{app-bridge.client,form-prefill}.ts, app/components/ask-sidekick.tsx, app/hooks/**, app/pages/sidekick-shipment.tsx, i18n sidekick, extensions/**, scripts/gen-sidekick-tools.mjs, shopify.app.toml; shared = any other app file (stage 2–6 modules, schema/migration, routes.ts, layout, other pages); docs = docs/** only.
Return via the structured output.`

const REVIEWERS = [
  {
    key: 'security',
    prompt: `You are an independent security reviewer of stage 7 (Shopify Sidekick integration) of ONE TUNNE Logistics.
${COMMON}
YOUR DIMENSION: security, permissions, personal data, journal.
Check at least:
1. Endpoint /api/sidekick/tools/:tool (app/routes/sidekick-tool.tsx, app/server/sidekick-context.server.ts): Origin check before authenticate.admin; OPTIONS/CORS correctness (no wildcard with credentials, only the documented origins); empty sessionToken.sub → 403; actor resolution; unknown tool 404 before body read; body size limit enforced on actual bytes (chunked bodies without Content-Length!); JSON parse errors; error bodies without internals; the route cannot be reached in demo/production in the wrong mode; demo isolation (/demo cannot use production data and vice versa).
2. executeCommand (app/modules/commands/dispatch.server.ts): only data tools; finance tools call requireFinance first and staff gets owner_only; zod strict input/output; PII key guard (piiKeyViolations) — try to find a tool whose output can still carry names/phones/emails/addresses/free text (customer notes, address lines inside "reason" strings, order note, problem messages with PII, product titles are OK); fitToBudget never drops required data in a misleading way; journal row per result WITHOUT input/PII/amounts; 180-day purge.
3. No writes from Sidekick: data tools must be read-only (grep every query module for insert/update/delete, calls into services that write, job enqueue, audit writes other than journal); staging tools only change page state; confirmed:true never passed from channel sidekick; intent pages: response.ok only after a human click; the shipment intent page (/app/sidekick/shipment/:id) and /bulk/:kind actions check permissions on the server (requirePermission) and CSRF/Origin rules of React Router (resource routes use isSameOrigin).
4. Bulk operations: preview bound to actor+kind+SHA-256(sorted ids)+15 min; can another user confirm my preview? can a staff without waybills.create confirm a waybills.create op? actor re-resolved per chunk — if the actor loses permission or is deactivated mid-op, are remaining items stopped? demo pump only same origin and only demo.
5. Finance: every finance number to Sidekick only for owner; no finance leaks through non-finance tools (e.g. order status including amounts, bulk candidates including totals, knowledge base).
6. Logging: logger/redaction for new code; command_journal columns; errors without SQL text/params.
Run the relevant tests (tests/stage7/endpoint, tests/stage7/commands, tests/stage7/bulk) on PGlite and PostgreSQL if you need confirmation; write small reproduction tests when you suspect a defect.
${SEVERITY_RULES}`,
  },
  {
    key: 'bulk',
    prompt: `You are an independent reviewer of stage 7 bulk operations (tens–hundreds of orders) of ONE TUNNE Logistics.
${COMMON}
YOUR DIMENSION: correctness, idempotency and concurrency of bulk operations (app/modules/bulk-operations/**, app/pages/bulk-operation.tsx, app/pages/operation-status.tsx, jobs 'bulk.operation' and 'commands.purge', demo pump, migration drizzle/0014_stage7_sidekick.sql and schema tables bulk_operations / bulk_operation_items).
Check at least:
1. State machine (BULK_TRANSITIONS) and every status write is compare-and-set; one queued/running per kind (partial unique index) — what happens with an old 'previewed' row, an expired preview, two tabs, two users, a double-click on confirm, a retry of the confirm POST.
2. Confirmation binds to EXACTLY the previewed list (hash of sorted ids, exclusions, ≤ 500); can items change between preview and processing (order became problem, got a waybill elsewhere, was cancelled)? Each item must re-check preconditions using the existing service and skip with a reason, never create a duplicate waybill (one active shipment per order; carrierReference stable; unknown outcome → reconciliation/manual).
3. Job processing: chunks ≤ 20 with 20 s deadline; crash/restart mid-chunk (item 'processing' forever?), job retry, worker restart; items processed exactly once; progress counters consistent with item rows; final summary; cancellation while running; purge job does not delete active operations or items still referenced.
4. Kinds: waybills.create, orders.revalidate, orders.resync, shipments.refresh_tracking, documents.print — each calls the right existing idempotent service with correct permissions; documents.print parts (MAX_PRINT_ORDERS / MAX_LABEL_ORDERS) cover every selected order exactly once.
5. computeBulkCandidates after the I-A batching change: parity with the per-order path (same ready/blocked decisions and reason codes as the single-order services), chunking at 1000 ids, BULK_SCAN_LIMIT behaviour, filter semantics (status, country, delayed, order numbers) match the owner's requests ('all paid orders', 'for Germany').
6. Sidekick wiring on /bulk/:kind: intent.complete only after a successful human confirm; ?intent= parsing; ?operation= does not answer the intent; stale banner logic.
Run tests/stage7/bulk on PGlite and on PostgreSQL (pg-concurrency is PG-only). Write reproduction tests for suspected races (PostgreSQL) when feasible.
${SEVERITY_RULES}`,
  },
  {
    key: 'shopify',
    prompt: `You are an independent reviewer checking stage 7 of ONE TUNNE Logistics against the OFFICIAL Shopify documentation.
${COMMON}
YOUR DIMENSION: conformance with Shopify docs (Sidekick app extensions, App Data tools, App Actions/intents, App Bridge Tools API, Intents API, Launch API (shopify.sidekick), app configuration TOML, extension TOML, limits, API version 2026-10).
Read the docs as markdown: fetch https://shopify.dev/docs/....md pages (host shopify.dev is allowed; use WebFetch or curl through the proxy). Start from https://shopify.dev/docs/apps/build/sidekick.md and the build-app-data / build-app-actions pages, the App Bridge APIs (tools, intents, sidekick) under https://shopify.dev/docs/api/app-home/..., admin extension targets admin.app.tools.data and admin.app.intent.link, app configuration reference ([sidekick] section), extension configuration reference. Also read docs/stage7-handoffs/feasibility/report.md and verdicts.json to know what was already verified (and what was quoted).
Then check our files against what the docs say (quote the doc sentence for every finding):
- shopify.app.toml ([sidekick] extensions_summary etc., scopes unchanged, api_version), extensions/ot-sidekick-*/shopify.extension.toml (type, targeting, target names, module paths, tools/intents file keys, api_version), tools.json and *.schema.json shapes (generated by scripts/gen-sidekick-tools.mjs from app/modules/commands/catalog.ts — check the generator and the generated files), intent schemas (types from the fixed list, mapTo query_param, value), instructions.md;
- tool responses: results array, {url:"app://…"} page links and resource_link with mimeType matching intent type, size limits (tokens/chars), 1 s timeout budget, error shape;
- the data-tool runtime (extensions/ot-sidekick-data source: fetch to our app with session token, origin), App Bridge calls in app/lib/app-bridge.client.ts, app/hooks/*, app/components/ask-sidekick.tsx (shopify.sidekick.launch / isEnabled, shopify.tools.register/unregister, shopify.intents request/response API names and payload shapes);
- limits: max tools (20), intents (5), name/description lengths; anything that would make \`shopify app deploy\` / \`shopify app dev\` reject the config.
Distinguish: (a) contradicts the docs → finding; (b) docs silent/unclear → list in notes as UNKNOWN (do not report as finding unless our choice is clearly risky). Do NOT run Shopify CLI against any store.
${SEVERITY_RULES}`,
  },
  {
    key: 'commands',
    prompt: `You are an independent reviewer of the stage 7 command layer data correctness and owner-requirement coverage of ONE TUNNE Logistics.
${COMMON}
YOUR DIMENSION: do the Sidekick data tools return the RIGHT data, consistent with the app pages and modules, and does the stage cover the owner's command list?
Check at least:
1. Every data tool in app/modules/commands/catalog.ts and its query in app/modules/commands/queries/*: compare with the page/module that shows the same thing (orders list filters & counts, problems/delayed orders, orders without waybills, shipment/tracking statuses, packing queue, stock/reservations/available, production batches, packaging materials, finance summary/breakdown/attention/order profit — finance numbers MUST come from the stage-6 finance services (buildReportData, order finance, etc.) with the same states actual/partial/forecast/missing, never 0 for missing, '≈ Прогноз' separation, 'Чистий прибуток' only for closed months via profitLabelFor). Write small tests on the demo seed (PGlite, see tests/stage7/commands for helpers) comparing tool output with the page loader or service output where you suspect a mismatch.
2. Truncation flags, counts vs samples, time zone Europe/Kyiv for 'today/this month', currency, uk/en labels, order number normalisation (#1850 vs 1850), country codes (DE for 'Germany').
3. ot_form_link prefill correctness; ot_help/knowledge base answers in uk/en (curated articles match the actual UI paths and labels).
4. Owner command coverage: walk docs/stage7-design.md §5.2 and the owner's list in CONTEXT; for each item say how it is served (data tool / intent / bulk kind / page link) and verify the claim in code. A command claimed as covered but actually missing or wrong is 'important'. Reissue and cancel of a waybill must go through a human click on our page (shipment_edit intent page) — check that path exists and works for both.
5. Query budgets (queryBudget) vs reality for the heaviest inputs (tests/stage7/commands/budget-pg.test.ts on PostgreSQL) and the 1 s Sidekick timeout.
${SEVERITY_RULES}`,
  },
  {
    key: 'ux',
    prompt: `You are an independent UX / i18n / mobile reviewer of stage 7 of ONE TUNNE Logistics. The owner is not a programmer and speaks Ukrainian; staff use phones.
${COMMON}
YOUR DIMENSION: pages and texts introduced or changed by stage 7, on PC and phones (320/375/390 px), uk and en, owner and staff roles, in the DEMO.
Pages: /demo/bulk/<kind> for all 5 kinds (preview, exclusions, confirm, progress, summary, documents.print parts, labels), /demo/operations/<id> (progress page), «Масові дії» buttons on /demo/orders, /demo/problems, /demo/waybills, /demo/picking, the shell (AskSidekick button is embedded-only — check it does not appear in demo and that its SSR markup is sane), /app/sidekick/shipment/:id is embedded-only (review its component code/SSR tests instead of the browser).
Method: build exists in build/ (if not, \`flock /tmp/stage6-build.lock npm run build\`); start a private demo server as described in CONTEXT; use Playwright (chromium) to visit pages as owner and staff (check how scripts/e2e-stage7.mjs switches role and language and reuse that), at 1280 px and 320/375/390 px; look for horizontal overflow, cut-off buttons, tap targets < 24 px, untranslated keys (raw 'bulkOp.' strings), English text in uk mode and vice versa, confusing or technical wording for a non-programmer, missing empty/error states, hydration/console errors. Take screenshots at deviceScaleFactor 1 into ${SP}/ux/ only for your own inspection.
Also check docs/stage7-testing.md (the owner's step-by-step guide) for accuracy against the real UI labels and flows: wrong button names or steps are 'important' because the owner will follow them literally.
${SEVERITY_RULES}`,
  },
]

const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    real: { type: 'boolean' },
    severity: { type: 'string', enum: ['critical', 'important', 'minor', 'not_a_bug'] },
    area: { type: 'string', enum: ['endpoint_commands', 'bulk', 'client_extensions', 'shared', 'docs'] },
    reasoning: { type: 'string' },
    reproduced: { type: 'boolean' },
    reproductionTest: { type: 'string', description: 'final test code that fails today (empty if none)' },
    fixPlan: { type: 'string', description: 'minimal correct fix, files to change' },
  },
  required: ['real', 'severity', 'area', 'reasoning', 'reproduced', 'reproductionTest', 'fixPlan'],
}

function verifyPrompt(f, lens) {
  return `You are an adversarial verifier for a code-review finding on stage 7 (Shopify Sidekick) of ONE TUNNE Logistics. Your job is to REFUTE it if you can. Default to real=false when the evidence does not hold up in the actual code, when the scenario cannot happen, when it is already documented as an accepted limitation in docs/stage7-design.md §17/§18 or docs/stage7-minor-findings.md, or when it is outside stage 7 and not made worse by it.
${COMMON}
LENS: ${lens}
FINDING (from reviewer '${f.reviewer}', claimed severity ${f.severity}, area ${f.area}):
Title: ${f.title}
Files: ${f.files.join(', ')}
Description: ${f.description}
Evidence: ${f.evidence}
Failure scenario: ${f.failureScenario}
Suggested fix: ${f.suggestedFix}
Reproduction offered: ${f.reproduction || '(none)'}

Do: read the cited code yourself; if it is a behaviour claim, try to reproduce it with a test (put it in tests/_review-verify-${f.idx}/, run it on PGlite and, for concurrency, on PostgreSQL; delete the directory before returning and paste the final failing test into reproductionTest). If it is a docs-conformance claim, open the official shopify.dev .md page yourself and quote it. Decide the TRUE severity using: critical = owner security rule broken / duplicate waybill / data loss; important = wrong result users act on, broken main flow, contradicts official docs in a way that breaks a real store; minor = rest. Give a minimal fixPlan (files, change) consistent with the stage-7 design. Correct the area if the reviewer chose the wrong one (area = where the fix must be made).
Return via the structured output.`
}

const AREA_FILES = {
  endpoint_commands: 'app/routes/sidekick-tool.tsx, app/server/sidekick-context.server.ts, app/modules/commands/**, app/modules/knowledge-base/**, the via line in app/modules/finance-reports/commands.server.ts, tests/stage7/{endpoint,commands,knowledge}/**, tests/stage7/catalog-limits.test.ts, docs/sidekick-readiness.md. You MAY run `npm run sidekick:tools` to regenerate extensions/*/tools.json and *.schema.json after catalog changes (never hand-edit them); do not hand-edit extensions/*/instructions.md (REQUEST to client_extensions instead).',
  bulk: 'app/modules/bulk-operations/**, app/pages/bulk-operation.tsx, app/pages/operation-status.tsx, app/components/bulk-entry-links.tsx, app/components/labels-download.tsx, app/i18n/messages/bulk-operations.ts, tests/stage7/bulk/**, scripts/e2e-stage7.mjs.',
  client_extensions: 'app/lib/app-bridge.client.ts, app/lib/form-prefill.ts, app/components/ask-sidekick.tsx, app/hooks/**, app/pages/sidekick-shipment.tsx, app/i18n/messages/sidekick.ts, extensions/** (generated tools.json/*.schema.json only via `npm run sidekick:tools`), scripts/gen-sidekick-tools.mjs, shopify.app.toml, tests/stage7/{client,extensions}/**, docs/stage7-testing.md.',
}

function fixPrompt(area, items) {
  const list = items.map((x, i) => `### ${i + 1}. [${x.v.severity}] ${x.f.title}
Reviewer: ${x.f.reviewer}. Files: ${x.f.files.join(', ')}
Description: ${x.f.description}
Failure scenario: ${x.f.failureScenario}
Verifier reasoning: ${x.v.reasoning}
Verifier fix plan: ${x.v.fixPlan}
Reproduction test (fails today): ${x.v.reproductionTest || x.f.reproduction || '(none — write one)'}`).join('\n\n')
  return `You are the fixer for area '${area}' after the stage-7 final review of ONE TUNNE Logistics. Fix ONLY these verified findings, each with a regression test that fails before the fix and passes after.
${COMMON}
FILES YOU OWN (edit only these; anything else → REQUEST for the lead in your report): ${AREA_FILES[area]}
Another fixer works in parallel on other areas — never edit their files.

FINDINGS TO FIX:
${list}

Rules: keep the stage-7 invariants (CLAUDE.md stage 7 section, docs/stage7-design.md): no writes from Sidekick tools, permissions on the server, no PII, one active waybill per order, catalog → generator. Smallest correct change; reuse existing services. Regression tests in the matching tests/stage7/<dir>. For each fix do a mutation check: revert only the fix, confirm the new test fails, restore (verify with sha256sum). Then run: \`npx tsc --noEmit -p .\` (0 errors; another fixer may have transient errors in their files — report them, don't fix them), your area's tests on PGlite AND PostgreSQL, and \`npm run sidekick:tools -- --check\` if you touched catalog/extensions. Do NOT commit.
If you conclude a finding should not be fixed (wrong analysis), explain why with evidence instead of changing code.

Return a markdown hand-off (English is fine; the deviations block in Ukrainian): files changed, what was fixed (per finding), tests added and exact run counts (PGlite / PostgreSQL), mutation checks table, "### Відхилення (для docs/stage7-design.md §18)" lines dated 02.12.2026 in Ukrainian for any behaviour change, known limitations, REQUESTS for the lead.`
}

// ---------- Phase 1: Review ----------
phase('Review')
const reviews = await parallel(REVIEWERS.map(r => () =>
  agent(r.prompt, { label: `review:${r.key}`, phase: 'Review', schema: FINDINGS_SCHEMA })
    .then(res => res ? { key: r.key, ...res } : null)))

const ok = reviews.filter(Boolean)
log(`Reviews returned: ${ok.map(r => `${r.key}=${r.findings.length}`).join(', ')}`)
const all = []
ok.forEach(r => r.findings.forEach(f => all.push({ ...f, reviewer: r.key })))

// dedupe: same first file + very similar title
const norm = s => s.toLowerCase().replace(/[^a-z0-9а-яіїєґ]+/g, ' ').trim()
const seen = new Map()
const deduped = []
for (const f of all) {
  const k = (f.files[0] || '') + '|' + norm(f.title).split(' ').slice(0, 6).join(' ')
  if (seen.has(k)) { seen.get(k).alsoBy = (seen.get(k).alsoBy || []).concat(f.reviewer); continue }
  seen.set(k, f); deduped.push(f)
}
deduped.forEach((f, i) => { f.idx = i + 1 })
const toVerify = deduped.filter(f => f.severity !== 'minor')
const minors = deduped.filter(f => f.severity === 'minor')
log(`Findings: ${all.length} total, ${deduped.length} after dedupe; verifying ${toVerify.length} critical/important; ${minors.length} minor go to the list`)

// ---------- Phase 2: Verify ----------
phase('Verify')
const verified = await parallel(toVerify.map(f => () => {
  const lenses = f.severity === 'critical'
    ? ['reproduce: build a failing test or concrete trace in the real code', 'design/scope: is this really a violation of the stage-7 rules and requirements, not an accepted documented limitation?']
    : ['reproduce: build a failing test or concrete trace in the real code']
  return parallel(lenses.map((lens, li) => () =>
    agent(verifyPrompt(f, lens), { label: `verify:${f.idx}:${f.reviewer}${li ? ':b' : ''}`, phase: 'Verify', schema: VERDICT_SCHEMA })))
    .then(vs => {
      const v = vs.filter(Boolean)
      const realVotes = v.filter(x => x.real && x.severity !== 'not_a_bug')
      const real = v.length > 0 && realVotes.length * 2 >= v.length && realVotes.length > 0
      const best = realVotes.find(x => x.reproduced) || realVotes[0] || v[0] || null
      return { f, v: best, real, votes: v }
    })
}))
const vres = verified.filter(Boolean)
const confirmed = vres.filter(x => x.real && x.v && (x.v.severity === 'critical' || x.v.severity === 'important'))
const downgraded = vres.filter(x => x.real && x.v && x.v.severity === 'minor')
const rejected = vres.filter(x => !x.real)
log(`Verified: ${confirmed.length} confirmed critical/important, ${downgraded.length} downgraded to minor, ${rejected.length} rejected`)

// ---------- Phase 3: Fix ----------
phase('Fix')
const byArea = {}
for (const x of confirmed) {
  const a = x.v.area || x.f.area
  ;(byArea[a] = byArea[a] || []).push(x)
}
const fixAreas = ['endpoint_commands', 'bulk', 'client_extensions'].filter(a => byArea[a] && byArea[a].length)
const fixReports = await parallel(fixAreas.map(a => () =>
  agent(fixPrompt(a, byArea[a]), { label: `fix:${a}`, phase: 'Fix' }).then(r => ({ area: a, report: r }))))

// ---------- Phase 4: Integrate ----------
phase('Integrate')
const sharedItems = (byArea.shared || []).concat(byArea.docs || [])
const sharedList = sharedItems.map((x, i) => `### S${i + 1}. [${x.v.severity}] ${x.f.title}
Files: ${x.f.files.join(', ')}
Description: ${x.f.description}
Failure scenario: ${x.f.failureScenario}
Verifier: ${x.v.reasoning}
Fix plan: ${x.v.fixPlan}
Reproduction: ${x.v.reproductionTest || x.f.reproduction || '(none)'}`).join('\n\n')
const minorList = minors.map(f => `- [${f.reviewer}] ${f.title} — ${f.files.join(', ')} — ${f.description.slice(0, 400)}`)
  .concat(downgraded.map(x => `- [${x.f.reviewer}, downgraded by verifier] ${x.f.title} — ${x.f.files.join(', ')} — ${x.v.reasoning.slice(0, 400)}`)).join('\n')
const rejectedList = rejected.map(x => `- [${x.f.reviewer}] ${x.f.title} — rejected: ${(x.votes[0] && x.votes[0].reasoning || '').slice(0, 300)}`).join('\n')
const fixSummary = fixReports.filter(Boolean).map(r => `## Fixer ${r.area}\n${r.report}`).join('\n\n')

const integration = await agent(`You are the integrator after the stage-7 final review of ONE TUNNE Logistics.
${COMMON}
Area fixers have finished (their hand-offs below). Your tasks:
A. Fix the verified findings in SHARED files / docs listed below (regression test + mutation check for code fixes). Also handle any REQUESTS for the lead in the fixer hand-offs that are small and safe (otherwise list them as open).
B. Run the full targeted checks and make them green, fixing integration breakage (not weakening tests): \`npx tsc --noEmit -p .\`; \`flock /tmp/stage6-build.lock npm run build\`; \`npm run sidekick:tools -- --check\`; \`npx vitest run tests/stage7 tests/pages tests/i18n tests/stage6/core/access-scanner.test.ts tests/stage6/reports/readiness-docs.test.ts tests/stage5/readiness-docs-scripts.test.ts\` on PGlite; \`TEST_DATABASE_URL=${PGURL} npx vitest run tests/stage7 tests/pages\` on PostgreSQL; plus the test dirs of any earlier-stage module that a fix touched (PGlite and PostgreSQL). Report exact counts. Known flaky under load: tests/pages/products.test.ts customs editor on PostgreSQL — re-run alone before calling it a failure.
C. Docs (Ukrainian, file style kept): docs/stage7-design.md §18 — add a dated block «02.12.2026, фінальний огляд» with the deviations from the fixer hand-offs and your own; update §15.1 for any shared-file edits; §17 if a fix changed an unknown; docs/stage7-minor-findings.md — add new rows (continue numbering after the last M7-xx) for the minor findings and downgraded findings below (skip duplicates of existing rows; one line each: description, impact label, source «фінальний огляд (<reviewer>)», what to do), and update the header sentence that says the list is from BEFORE the final review; docs/sidekick-readiness.md / docs/stage7-testing.md if behaviour or labels changed. Do not edit CLAUDE.md/ROADMAP/DEVELOPMENT_CHECKPOINT (the lead does).
D. Do NOT commit.

SHARED/DOCS FINDINGS TO FIX:
${sharedList || '(none)'}

MINOR FINDINGS (list only, do not fix):
${minorList || '(none)'}

REJECTED FINDINGS (for your information; do not list as defects):
${rejectedList || '(none)'}

FIXER HAND-OFFS:
${fixSummary || '(no area fixes were needed)'}

Return a markdown hand-off: files changed, fixes, exact test counts (PGlite/PostgreSQL), tsc/build/generator results, docs changes, remaining open items, and anything the lead must decide.`, { label: 'integrate', phase: 'Integrate' })

return {
  reviewCounts: ok.map(r => ({ key: r.key, findings: r.findings.length, checkedOk: r.checkedOk.length })),
  reviewNotes: ok.map(r => ({ key: r.key, notes: r.notes, checkedOk: r.checkedOk })),
  confirmed: confirmed.map(x => ({ idx: x.f.idx, reviewer: x.f.reviewer, title: x.f.title, severity: x.v.severity, area: x.v.area, reproduced: x.v.reproduced })),
  downgraded: downgraded.map(x => ({ reviewer: x.f.reviewer, title: x.f.title })),
  rejected: rejected.map(x => ({ reviewer: x.f.reviewer, title: x.f.title, why: (x.votes[0] && x.votes[0].reasoning || '').slice(0, 500) })),
  minors: minors.map(f => ({ reviewer: f.reviewer, title: f.title })),
  fixReports,
  integration,
}
