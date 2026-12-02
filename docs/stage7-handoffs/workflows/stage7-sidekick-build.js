export const meta = {
  name: 'stage7-sidekick-build',
  description: 'Stage 7: implement Shopify Sidekick integration (command layer, read tools endpoint, bulk operations with one confirmation, App Bridge client, extensions) in 6 packages with disjoint files',
  phases: [
    { title: 'Contracts', detail: 'S7-0 design doc (uk), catalog, limits, schema + migration, route stubs' },
    { title: 'Build', detail: 'S7-1 command layer ∥ S7-3 bulk operations ∥ S7-4 App Bridge client' },
    { title: 'Endpoint', detail: 'S7-2 /api/sidekick/tools/:tool' },
    { title: 'Extensions', detail: 'S7-5 extensions, toml, generator, owner docs, E2E stage 7' },
  ],
}

const COMMON = `
Project: ONE TUNNE Logistics (repo /home/user/onetunne-logistics, branch claude/stage-7-sidekick; stage 6 is complete). The owner approved stage 7 with a NEW
concept: Shopify Sidekick (built into Shopify admin) is the main AI — no own AI chat, no paid AI APIs. READ FIRST:
- docs/stage7-owner-request.txt (owner's request summary);
- docs/stage7-handoffs/feasibility/report.md (official-doc feasibility report: limits, architecture §3, plan §5 — your package is described there);
- docs/stage7-handoffs/feasibility/decisions.md (D1–D15 — binding);
- docs/stage7-design.md once it exists (written by S7-0; binding contracts);
- CLAUDE.md (already in your context) — all project invariants still apply (permissions on the server, audit_log without PII, money via BigInt,
  sequential() inside transactions, F8 registry for finance internals, requireFinance first, Europe/Kyiv time, i18n uk/en, mobile 320 px, no real
  services, test carrier demo-only, NOVA_POST_SHIPMENTS_ENABLED stays unset).
Reuse existing services — never duplicate business logic (createWaybill/createWaybills, reissue, cancel, validation pipeline, acceptSuggestion,
Shopify resync, tracking poll, warehouse commands runWarehouseCommand, assistant runAssistantTool, finance runFinanceCommand, print/merge documents).
Rules: do NOT run git commands that change the tree, index or history. Touch ONLY the files you own (listed in your package); anything else → REQUESTS in your
hand-off. No real personal data or secrets anywhere (fixtures are fictional). Never weaken existing tests. Use targeted tests (Vitest, --maxWorkers=2;
PGlite; PostgreSQL via \`service postgresql start\` and TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL) for lock/concurrency tests —
never write that literal URL into committed files). For security-critical checks (origin, permission, confirmation binding, PII) prove the test fails
without the check (temporarily revert, run, restore, sha256sum). Build only via \`flock /tmp/stage6-build.lock npm run build\`. \`npx tsc --noEmit -p .\` must be clean
for your files at the end. Your final message IS your hand-off (English): Files (created/modified), What was implemented, Tests run (exact counts),
Deviations from docs/stage7-design.md (Ukrainian, ready to paste), Known limitations, REQUESTS.`

const S70 = `${COMMON}

PACKAGE S7-0 — contracts, schema, design doc. You run alone first; later packages build on your contracts.
OWN: docs/stage7-design.md (new, Ukrainian); app/modules/commands/catalog.ts, app/modules/commands/limits.ts, app/modules/commands/types.ts (new);
app/db/schema.ts (stage 7 tables only) + the generated drizzle migration (npm run db:generate → 0014_*); app/routes.ts (new entries only, placed before the
\`:section\` catch-all); stub files you create for later packages (list them with their future owner in the design doc): app/routes/sidekick-tool.tsx (S7-2),
app/server/sidekick-context.server.ts (S7-2), app/modules/bulk-operations/* (S7-3), app/pages/bulk-operation.tsx + app/pages/operation-status.tsx (S7-3),
app/pages/sidekick-shipment.tsx (S7-4); tests/stage7/catalog-limits.test.ts, tests/stage7/migration.test.ts.
TASKS:
1. docs/stage7-design.md (Ukrainian, owner-readable at the top, precise contracts below): what Sidekick can / cannot do for us (from report.md §1, §4,
   with URLs), limits, architecture (report §3 adapted to D1–D15), the full tool catalogue (≤ 20 tools total incl. action/staging tools; ≤ 5 intents) with
   for each: name (≤ 64, /^[a-z][a-z0-9_]*$/), English description (≤ 512), channel(s), permission, risk, input/output fields, PII policy, query budget,
   source service; the bulk-operation state machine (previewed → queued → running → completed / completed_with_errors / cancelled / expired / failed;
   per-item: pending → done / skipped / failed / already_exists), preview binding (actor, kind, sorted-ID digest SHA-256, filter, expires_at = +15 min),
   one running operation per kind, cap 500 (D4); command journal (fields, no PII/amounts, retention 180 days); confirmation rules; finance gating; Telegram
   readiness (same catalog, channel "telegram", own identity mapping, server-issued confirmation tokens — stage 8); knowledge base; owner dev-store test plan
   (report §5 steps); a §-section «Відхилення» to be filled later. Include the tool allocation (report §2) adjusted so the owner's command list is covered:
   waybills (create one / bulk / for country / paid, reissue, cancel, print waybills+invoices, orders without waybills, check all shipment statuses), orders
   (search, check address/postal/phone via problem codes without PII values, suggestions → app link, edit after confirmation → app link, bulk safe auto-fix
   → bulk op orders.revalidate, Shopify resync → bulk op orders.resync, problem/delayed orders, lists by text criteria), warehouse/production (stock,
   reservations, batches, materials; operations and batch creation → app links to our prefilled forms with the existing preview → confirmed flow), finance
   (month earnings, order net profit, average shipping cost, most profitable product, production spend, financial report — via existing finance commands).
   Data tools return app: links to the page that shows the same thing.
2. catalog.ts: the typed catalogue (zod v4 input/output schemas with .strict(), descriptions, permission, risk 'read' | 'stage', channels, kind 'data' |
   'action', sourceService name) — no implementation imports (keep it importable by tests/generator). limits.ts: SIDEKICK_LIMITS (20 tools, 5 intents, 64/512,
   1 s data / 3 s action, 4 000 tokens, our budgets: 8 000 chars, p95 700 ms, intent URL ≤ 500), BULK_MAX_ITEMS = 500, PREVIEW_TTL_MS, JOURNAL_RETENTION_DAYS = 180.
3. Schema + migration: command_journal (id, at, channel, tool, actor_id, actor_role, outcome, duration_ms, response_chars, input_sha256, operation_id null),
   bulk_operations (id, kind, status, actor_id, actor_role, filter jsonb, ids_sha256, item_count, counts jsonb, created_at, confirmed_at, started_at,
   finished_at, expires_at, version int for CAS, error_code null) with a partial unique index "one running/queued per kind", bulk_operation_items (operation_id,
   order_id, seq, status, result_code, shipment_id null, updated_at; unique (operation_id, order_id)). Check constraints for enums. Indexes for journal
   retention and listing. Generate the migration with npm run db:generate (never hand-edit generated SQL except if the tool requires) and make sure
   build/demo-db-template still builds (flock build).
4. Routes: api/sidekick/tools/:tool (resource route, outside /app and /demo layouts — mirror how routes/webhooks or carrier-service are declared),
   app/operations/:operationId (+ demo mirror if pages are mounted twice — follow the existing pattern in routes.ts), app/bulk/:kind (bulk page; demo mirror),
   app/sidekick/shipment/:shipmentId. Stubs must compile and return 501/placeholder; the owners replace them.
5. Tests: catalog limits (≤ 20 tools, ≤ 5 intents, names/descriptions, no 'required' in intent schemas, data tools risk 'read', strict outputs, no PII key
   names in outputs — reuse the finance analyst key blocklist if exported), migration applies on PGlite and PostgreSQL and drizzle-kit check is clean.`

const S71 = `${COMMON}

PACKAGE S7-1 — command layer, projections, journal, read queries, knowledge base.
OWN: app/modules/commands/dispatch.server.ts, journal.server.ts, projections/**, queries/** (new); app/modules/knowledge-base/** (new: articles uk/en +
search; replace/extend integrations/knowledge NullKnowledgeBase only via a new implementation file you own); a scheduled journal cleanup job (add the job type
in a NEW file and list the one-line registration needed in REQUESTS if the registry file is not yours); tests/stage7/commands/**, tests/stage7/knowledge/**.
Do NOT edit catalog.ts/limits.ts/types.ts (S7-0) — if a contract must change, describe it under REQUESTS and work around it.
TASKS: executeCommand(ctx, {channel, name, input}) → validates input with the catalog zod schema, checks permission on the server (requirePermission / can;
finance → requireFinance FIRST), refuses non-'read' tools on channel 'sidekick', runs the read query (reusing existing services: queryProblems, find_orders /
get_order in modules/assistant, warehouse read commands, finance read commands, shipments/tracking reads, production/packing reads), projects the result
through a strict PII allowlist (D2), enforces the 8 000-char budget (truncate lists with a 'truncated: true' + total + app link; never cut numbers), writes
one command_journal row per call (any outcome; no PII/amounts; input SHA-256), returns {ok, data} or {ok:false, code} (forbidden | invalid | not_found |
too_large | error) — never error text with SQL. Read queries you add: waybill candidates dry run (which orders are ready for a waybill and which are blocked,
with reason codes; filters: status paid/ready, country, no waybill, date range; counts + sample order numbers + app link to /app/bulk/waybills.create?…),
shipments overview (created-not-handed-over, delivery problems, stale tracking, carrier-deleted), operation status (bulk operation progress; staff see own,
owner sees all). Finance tools: pass numbers through unchanged with state labels and profitLabelFor; nulls stay null; app: link to the finance page.
Knowledge base: 10–20 short curated articles (uk + en) about how ONE TUNNE works (waybills, statuses, problems, warehouse, production, finance access rules,
returns), no PII, with search by keywords; tool ot_help returns ≤ 3 snippets + app links.
TESTS: permission matrix (owner, staff, deactivated staff, forged staff with finance.view → 403 for finance); write tools unreachable on 'sidekick';
PII scan of every tool response against seeded fictional customers (names, phones, emails, addresses must not appear); worst-case size ≤ 8 000 chars with
500 seeded orders; finance outputs equal runFinanceCommand outputs (null stays null, state present); journal rows without PII/amounts; per-tool query budget
on PostgreSQL (report numbers); an F8 import scan that app/modules/commands imports no INTERNAL_POSTING_FUNCTIONS (or extend the existing access-scanner only
if it is designed to take new dirs — otherwise REQUESTS).`

const S73 = `${COMMON}

PACKAGE S7-3 — bulk operations (preview → one confirmation → background job → progress), pages.
OWN: app/modules/bulk-operations/** (replace the S7-0 stubs), app/pages/bulk-operation.tsx, app/pages/operation-status.tsx (replace stubs), new job type
registration (minimal edit to the jobs registry/handler map — list exact lines in your hand-off), app/i18n/messages/bulk-operations.ts (new, uk+en, registered
the same way other i18n modules are), demo processing (D6), tests/stage7/bulk/**.
TASKS: kinds waybills.create, orders.revalidate, orders.resync, shipments.refresh_tracking (D4). previewBulk(ctx, kind, filter) recomputes candidates from
CURRENT state using existing services (for waybills: the same readiness checks createWaybill uses — validation, customs data, shipper settings, carrier
configured, pending lines, existing active shipment) and stores a 'previewed' row bound to actor + sorted-ID SHA-256 + expires_at; returns ready vs problem
counts with reason codes and order numbers. confirmBulk(ctx, operationId, idsSha256) — CAS previewed → queued (same actor, unexpired, same digest, permission
re-checked: waybills.create + orders.bulk or the existing equivalent; production carrier not configured → refuse with carrier_not_configured, no row
queued); enqueue job. Job processes items in chunks with a deadline, re-resolving the STORED actor and re-checking permission before each chunk; per item
calls the existing service (createWaybill(..., source bulk) / revalidate / resync / tracking refresh) — idempotent: already_exists counts as done; problem
items skipped with code; cancel stops queued items only; one running/queued operation per kind (partial unique index). Progress page (/app/operations/:id;
demo mirror) shows counts, per-item results (order numbers + codes, no PII), and polls JSON (same-origin) — in demo each poll processes the next chunk (D6).
Bulk page (/app/bulk/:kind?filter…) shows the preview with counts, lists problem orders with reasons and links, and ONE confirm button (Form POST with
operationId + idsSha256); supports intent context from Sidekick (S7-4 provides the hook; you just read query params). Mobile 320 px.
Print/documents (D4): a print-set page is NOT required if existing print pages cover it; if the owner command «Підготуй всі накладні та інвойси для друку»
needs it, implement a page that splits the selection into parts of ≤ 25 labels / ≤ 50 print orders with links to the existing print routes — reuse, don't
duplicate. jobs.last_error via jobErrorMessage.
TESTS: preview binding (other actor / expired / tampered digest refused); double confirm → one operation (CAS; PostgreSQL concurrency test); one running per
kind; crash mid-run then resume → no duplicate active shipment; permission revoked after confirm → remaining items refused; carrier_not_configured → confirm
refused, no operation; cap 500; cancel stops queued only; progress counts; page action requires permissions (staff without rights → 403); demo pump completes;
uk/en render without raw keys.`

const S74 = `${COMMON}

PACKAGE S7-4 — App Bridge client layer (Launch API button, intents, staging tools, shipment intent page, form prefill).
OWN: app/lib/app-bridge.client.ts (new, safe typed accessor for window.shopify incl. sidekick, tools, intents), app/components/ask-sidekick.tsx (new), ONE
insertion line in the shell component that renders the header/toolbar (find it under app/components; list the exact line in the hand-off), app/hooks/
use-sidekick-intent.ts, app/hooks/use-staging-tools.ts (new), app/pages/sidekick-shipment.tsx (replace S7-0 stub: the order's waybill panel reusing the
existing confirm buttons/forms for reissue / cancel / reconcile — import existing components, don't duplicate), app/i18n/messages/sidekick.ts (new uk/en),
prefill via query parameters on the existing warehouse receive / defect / production batch create forms (minimal edits to those pages — read-only for
behaviour: prefill only, the human still confirms through the existing preview → confirmed flow), tests/stage7/client/**.
TASKS: AskSidekick button rendered only when window.shopify?.sidekick exists and await isEnabled() (catch → false) is true — never in /demo; fixed localized
question prompts per section (questions only, no URLs, no PII, ≤ 5 500 chars, built only from section codes and optional order number); launch on click
only; sidekick.launch: errors shown, others shown as "may have been sent" and never retried. useSidekickIntent: reads shopify.intents.request(.value),
no-op when null, confirm → response.ok({operationId|shipmentId}), cancel → response.closed(); pathname must not change during the intent flow (use query
params/state). useStagingTools: shopify.tools.register for the two staging tools from the catalog (pre-fill filters/exclusions on the bulk page; pre-select
action + reason on the shipment page) — handlers NEVER perform non-GET fetches; cleanup on unmount. Types for App Bridge additions if @shopify/app-bridge-types
lacks them (local d.ts). Mobile 320 px.
TESTS: button hidden when shopify/sidekick undefined or isEnabled false/rejects; click → launch once with ≤ 5 500 chars, no URL, no PII; error handling;
intent hook (null no-op, ok/closed); register cleanup; staging handlers never issue non-GET fetch (spy); pathname unchanged; prefill renders values but does
not submit; uk/en render.`

const S72 = (prev) => `${COMMON}

PACKAGE S7-2 — Sidekick HTTP endpoint. Hand-offs of earlier packages (for contracts):\n${prev}
OWN: app/routes/sidekick-tool.tsx, app/server/sidekick-context.server.ts (replace the S7-0 stubs), tests/stage7/endpoint/**.
TASKS (D12): POST/OPTIONS /api/sidekick/tools/:tool. Origin allowlist {https://extensions.shopifycdn.com, the app origin from env} checked BEFORE
authenticate.admin (other origin → 403, authenticate never called); authenticate.admin(request) (production runtime only; there is NO demo variant of this
route); 401 Responses from authenticate pass through with CORS; require non-empty sessionToken.sub else 403; resolveShopifyActor → ServiceContext; body JSON
≤ 8 KB (413), unknown tool 404, GET 405; executeCommand(ctx, {channel:'sidekick', name, input}); response via the cors helper with
Access-Control-Allow-Origin; internal errors → {ok:false, code:'error'} without SQL text (redact); journal row for every outcome (via S7-1 journal). Make
sure the route is not under /app or /demo layouts and that the React Router Origin check for actions does not reject the sandbox origin (resource route
action handles OPTIONS/POST itself).
TESTS (mock ~/shopify.server authenticate.admin → {sessionToken:{sub}, cors}): OPTIONS from extensions.shopifycdn.com → 204 + CORS; other origin → 403 and
authenticate not called; 401 passthrough; empty sub → 403; unknown tool 404; GET 405; > 8 KB 413; staff calling finance tool → 403 JSON; ok → ACAO header;
internal error → code error, no SQL; journal row on every outcome; no /demo route. Prove origin + empty-sub + finance checks fail without them.`

const S75 = (prev) => `${COMMON}

PACKAGE S7-5 — Shopify extensions, app config, generator, owner docs, E2E stage 7. Hand-offs of earlier packages:\n${prev}
OWN: extensions/** (new): extensions/ot-sidekick-data (shopify.extension.toml: ui_extension, target admin.app.tools.data, tools = "./tools.json",
instructions = "./instructions.md", description; src/index.ts = tiny fetch shim to /api/sidekick/tools/<name> with the app URL from the extension
environment as documented — no app/ imports, no zod; tools.json generated), extensions/ot-sidekick-actions (target admin.app.intent.link with the D9 intents,
URLs to our pages, tools.json with the two staging tools); the [sidekick] section of shopify.app.toml (extensions_summary within budget) — do not change other
toml values; scripts/gen-sidekick-tools.mjs (generates tools.json from the catalog via z.toJSONSchema; package.json script "sidekick:tools");
docs/stage7-testing.md (Ukrainian, owner steps: demo checks + dev-store Sidekick checks from report §5 incl. Ukrainian prompts, staff vs owner, mobile, CLI via
npx @shopify/cli@latest ≥ 3.94, shopify app config link to a DEV app, deploy --no-release first; IP allowlist note), docs/sidekick-readiness.md (table: one row
per tool and intent — purpose, permission, source service, PII policy, budget; Telegram readiness), scripts/e2e-stage7.mjs (Playwright, demo: bulk waybill
flow preview → confirm → progress → result, problems skipped, no duplicates on re-run; operation status page; phone widths 320/390; uk/en; staff without
rights blocked) + package.json script "test:e2e:stage7"; tests/stage7/extensions/**.
Read the official docs for exact TOML keys before writing (shopify.dev .md pages cited in report.md: build-app-data.md, build-app-actions.md, sidekick.md,
app-tools target, tools-api.md) — do not invent keys; where docs are unclear, follow report.md and mark it in the hand-off.
TESTS: generated tools.json equals committed; limits (description, extensions_summary, instructions.md budgets); esbuild bundle of each src/index.ts < 64 KB
and has no app/ imports; extension only fetches /api/sidekick/tools/<catalog name>; intent types in the allowed list, ≤ 5, URLs exist in routes.ts;
readiness doc has a row per tool. Then build (flock) and run scripts/e2e-stage7.mjs on a fresh private demo (copy build/, drizzle/, workers/, server.mjs,
package.json to a scratch dir under /tmp/claude-0/-home-user-onetunne-logistics/b15f8f93-cc48-5157-872f-7ea10eb8162c/scratchpad/s7-e2e/, symlink
node_modules, DEMO_DATA_DIR must NOT exist beforehand, PORT 39xx, NODE_OPTIONS=--max-old-space-size=192); fix app defects you find only in files you own or
report them. Stop the server and delete scratch data.`

phase('Contracts')
const h0 = await agent(S70, { label: 'S7-0 contracts', phase: 'Contracts' })

phase('Build')
const [h1, h3, h4] = await parallel([
  () => agent(`${S71}\n\nS7-0 hand-off:\n${h0}`, { label: 'S7-1 commands', phase: 'Build' }),
  () => agent(`${S73}\n\nS7-0 hand-off:\n${h0}`, { label: 'S7-3 bulk ops', phase: 'Build' }),
  () => agent(`${S74}\n\nS7-0 hand-off:\n${h0}`, { label: 'S7-4 app bridge', phase: 'Build' }),
])

phase('Endpoint')
const prev = [['S7-0', h0], ['S7-1', h1], ['S7-3', h3], ['S7-4', h4]].map(([k, v]) => `<<<${k}\n${v || '(none)'}\n${k}>>>`).join('\n')
const h2 = await agent(S72(prev), { label: 'S7-2 endpoint', phase: 'Endpoint' })

phase('Extensions')
const h5 = await agent(S75(`${prev}\n<<<S7-2\n${h2 || '(none)'}\nS7-2>>>`), { label: 'S7-5 extensions/docs/e2e', phase: 'Extensions' })
return { 'S7-0': h0, 'S7-1': h1, 'S7-3': h3, 'S7-4': h4, 'S7-2': h2, 'S7-5': h5 }
