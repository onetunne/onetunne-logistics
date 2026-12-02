export const meta = {
  name: 'stage7-integration',
  description: 'Stage 7 integration round: wire bulk page for Sidekick, fix N+1, shared exports, entry buttons; links shape, form prefill, catalog budgets; then docs',
  phases: [
    { title: 'Integrate', detail: 'I-A bulk/pages/exports ∥ I-B commands/links/prefill' },
    { title: 'Docs', detail: 'I-C design §18/§4/§15/§17, CLAUDE.md, ROADMAP, checkpoint, minor findings' },
  ],
}

const COMMON = `
Context: ONE TUNNE Logistics, stage 7 (Shopify Sidekick integration). Branch claude/stage-7-sidekick is checked out at /home/user/onetunne-logistics.
The six package hand-offs are in docs/stage7-handoffs/build/S7-0.md … S7-5.md (read the ones named below), the design is docs/stage7-design.md, decisions docs/stage7-handoffs/feasibility/decisions.md (D1–D15).
Hard rules:
- Do NOT run any git command that changes the tree or history (no commit, stash, checkout, reset). Read-only git (status/diff/log) is fine.
- Touch ONLY the files you own (listed below). Another agent works in parallel on other files. If you need a change elsewhere, put it under REQUESTS in your hand-off.
- Never invent external API fields: for Shopify behaviour read the official docs as Markdown: https://shopify.dev/docs/apps/build/sidekick.md, https://shopify.dev/docs/apps/build/sidekick/build-app-actions.md, https://shopify.dev/docs/apps/build/sidekick/build-app-data.md, App Bridge APIs under https://shopify.dev/docs/api/app-home/apis/... (append .md). Quote what you relied on in the hand-off.
- No real personal data or secrets anywhere. No real Shopify/Nova Post calls.
- Checks: npx tsc --noEmit -p . (0 errors expected for your files; if the other agent's in-progress file breaks tsc, say so), targeted vitest on PGlite AND PostgreSQL (service postgresql start; TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL) npx vitest run <paths>), build with: flock /tmp/stage6-build.lock npm run build. Run regression suites that cover modules you changed. Do at least 3 mutation checks on your new guards (temporary change → test red → restore, verify with sha256sum).
- Final answer = hand-off in English Markdown: Files (created/modified with exact edits in shared files), What was implemented, Tests run (exact counts, PGlite and PG), Deviations (Ukrainian, ready to paste into docs/stage7-design.md §18, dated 02.12.2026), Known limitations, REQUESTS.
`

const IA = `${COMMON}
You are I-A (bulk operations integration). Read docs/stage7-handoffs/build/S7-3.md, S7-4.md (REQUEST 2), S7-5.md (REQUESTS 1–3, 8), S7-1.md (REQUEST 2) and S7-0.md (requests 3–4).
You OWN: app/pages/bulk-operation.tsx, app/pages/operation-status.tsx, app/modules/bulk-operations/**, app/i18n/messages/bulk-operations.ts, tests/stage7/bulk/**, scripts/e2e-stage7.mjs, app/pages/orders.tsx, app/pages/problems.tsx, app/pages/waybills.tsx, app/pages/picking.tsx, app/modules/shipments/waybill.server.ts (export only), app/modules/tracking/tracking.server.ts (export only), app/server/context.server.ts (add a variant only), plus new test files under tests/stage7/bulk or tests/pages for your page changes.
Do NOT edit app/modules/commands/** (I-B owns it) or app/hooks/** (use them as they are).
Tasks:
1. Wire /bulk/:kind for Sidekick (S7-4 REQUEST 2): call useSidekickIntent() and useBulkStageFilterTool({kind, operationStarted, readyCount}) from ~/hooks; after a successful confirm call intent.complete({operationId}) only while an intent is pending (lift the confirmed id out of ConfirmPanel); show a "Close without changes" button (intent.close()) while intent.phase === "pending". Read the hooks' code to use their exact API. Server checks stay unchanged.
2. Stale busy banner (S7-5 REQUEST 1): do not render BusyBanner when the active operation is the inline progress operation (confirmed id or ?operation=); revalidate the loader when inline progress reaches a terminal status so counts and banners refresh.
3. ?intent= (S7-5 REQUEST 2): read build-app-actions.md ("Read the incoming intent" or equivalent) and the App Bridge Intents API to confirm how the intent reaches a link-target page. If Shopify appends an intent query parameter with JSON {action,type,value,data}, parse it safely (size limit ~4 KB, try/catch, schema-checked, unknown → ignored), map type+action to the catalog INTENTS entry and INTENT_DOCUMENTS; keep accepting the id form (E2E uses it). Only read filter fields from data if the docs show data carries the intent inputSchema fields; any filter still goes through bulkFilterFromQuery validation and an invalid one never widens to all orders. Add tests.
4. N+1 (S7-1 REQUEST 2): in computeBulkCandidates load line items (and any other per-order reads) in batched inArray queries (chunks ≤ 1000) for waybills.create and orders.revalidate; results must be identical (add a parity test old-vs-new or reuse existing expectations). Measure the query count for ot_bulk_candidates-equivalent calls (e.g. with the counting helper used by tests/stage7/commands/budget-pg.test.ts) at 0, 13 (demo) and 150 ready orders on PostgreSQL and REPORT the numbers (lead will set catalog queryBudget; do not edit catalog.ts). Keep the public signatures S7-1 imports unchanged: computeBulkCandidates, groupBlocked, bulkFilterConditions, delayCondition, getBulkOperationStatus.
5. Shared exports (S7-0 req 3–4, S7-3 REQUESTS 2–4): export missingShipperFields from waybill.server.ts and trackable from tracking.server.ts without behaviour change; add a non-registering actor resolver in context.server.ts (same rules as resolveShopifyActor but no insert/update of staff_members and no last_seen_at) and have bulk-operations/actor.server.ts and candidates.server.ts use these instead of local copies. Keep the demo-actor mirror test meaningful. Run stage2/stage3/shipments/tracking/stage4 regression tests.
6. Entry buttons: on Orders, Problems, Waybills and Picking pages add a compact "Масові дії" group of links to /bulk/<kind> (relative to the current base, /app or /demo), shown only for kinds the actor has permission for (BULK_KIND_PERMISSIONS; compute flags in the loader on the server). Suggested: Orders → waybills.create, orders.revalidate, orders.resync; Problems → orders.revalidate; Waybills → waybills.create, shipments.refresh_tracking; Picking → documents.print. Where the page already has a simple filter (status/country/problem category) pass it through bulkFilterToQuery only when it maps exactly; otherwise link without filter. uk/en texts in bulk-operations.ts. Must wrap at 320 px (no fixed widths). SSR tests for owner and staff without permissions.
7. E2E script: turn the stale-banner observation into an assertion, add checks for the entry buttons and for ?intent=<JSON> on documents.print. Run node --check on it. Do NOT run the full E2E (the lead runs it later), but if you can cheaply run it on a fresh private demo (own port, new non-existent DEMO_DATA_DIR, NODE_OPTIONS=--max-old-space-size=192, after flock build) do so and report.
`

const IB = `${COMMON}
You are I-B (command layer integration). Read docs/stage7-handoffs/build/S7-1.md, S7-0.md, S7-4.md (REQUEST 3), S7-5.md (REQUEST 4) and docs/sidekick-readiness.md.
You OWN: app/modules/commands/** (catalog.ts, projections/**, queries/**, dispatch/journal), app/modules/knowledge-base/**, app/hooks/use-form-prefill.ts, new file app/lib/form-prefill.ts, app/modules/finance-reports/commands.server.ts (the via union only), extensions/** (via the generator; hand-edit only instructions.md / shopify.extension.toml descriptions if needed; keep no uid lines), scripts/gen-sidekick-tools.mjs, tests/stage7/commands/**, tests/stage7/knowledge/**, tests/stage7/extensions/**, tests/stage7/client/form-prefill.test.ts, tests/stage7/catalog-limits.test.ts, docs/sidekick-readiness.md.
Do NOT edit app/modules/bulk-operations/** or app/pages/** (I-A owns them).
Tasks:
1. Link shape (S7-5 REQUEST 4): read build-app-data.md carefully (tool response format, links to embedded app pages, resource_link and mimeType, app:// URLs). Make our tool outputs follow the documented shape exactly: links to our app pages and resource links with whatever fields are documented as required. If something is ambiguous, follow the documented example, keep the response schema strict, and list the open point for docs §17 (dev-store check). Update catalog output schemas, projections/links.ts, tests, the data extension instructions.md if it describes links, and regenerate with npm run sidekick:tools (then npm run sidekick:tools -- --check must pass).
2. Form-link prefill (S7-4 REQUEST 3): move the pure helpers (FORM_PREFILL_KEYS, parseItemFormPrefill, itemFormPrefillSearch) from app/hooks/use-form-prefill.ts to app/lib/form-prefill.ts (hook file imports/re-exports them; S7-4 tests stay green). In queries/form-links.server.ts build prefilled links: receive_stock / mark_defective → /warehouse/items/<id>?op=…&qty=N; production_batch → /production/new + productionPrefill([...]).search (productionPrefill is in app/modules/warehouse-analytics/calc.ts); add product_id to findVariant; prefilled:true only when the link really carries the quantity. Tests for exact URLs and that nothing is submitted.
3. catalog.ts: queryBudget of ot_packing_queue → 10; ot_bulk_candidates source → app/modules/bulk-operations/candidates.server.ts#computeBulkCandidates (leave its queryBudget as is; the lead sets it after I-A's measurement); add total and truncated to the finance_partners output wrapper and fill them in queries/finance.server.ts; expose scanTruncated (BULK_SCAN_LIMIT reached) in the ot_bulk_candidates output so Sidekick can say "narrow the filter". Keep the PII key guard green and responses ≤ 8 000 chars.
4. via:"sidekick" (S7-0 req 6): add "sidekick" to RunFinanceCommandOptions.via and use it from the finance tool queries so audit rows say via=sidekick. Check tests/stage6/reports readiness/doc tests still pass.
5. Update docs/sidekick-readiness.md rows for anything you changed. Run tests/stage7/commands, knowledge, extensions, client, catalog-limits, plus tests/stage6/core/access-scanner.test.ts and tests/stage6/reports on PGlite and PostgreSQL.
`

const IC = (ia, ib) => `${COMMON}
You are I-C (documentation). Both integration agents have finished. Their hand-offs follow.
=== I-A ===
${ia || '(I-A returned nothing)'}
=== I-B ===
${ib || '(I-B returned nothing)'}
=== end ===
You OWN only docs: docs/stage7-design.md, CLAUDE.md, ROADMAP.md, DEVELOPMENT_CHECKPOINT.md, docs/stage7-testing.md, docs/stage7-minor-findings.md (new), docs/stage7-handoffs/README.md (new). Do not edit code or tests (if a doc test fails because of code, report it).
Tasks:
1. docs/stage7-design.md: paste into §18 the Ukrainian deviations from all six build hand-offs (docs/stage7-handoffs/build/S7-0..S7-5.md; S7-0's are already there — do not duplicate) and from I-A/I-B above. Update §4 (stubs → implemented; OPTIONS → loader; journal row for preflight), §6 (one data + three action extensions: ot-sidekick-actions, ot-sidekick-shipment, ot-sidekick-documents), §14 (point to docs/stage7-testing.md), §15 (record every shared-file edit and extension ownership), §17 (add dev-store checks: link shape, intent query param/App Bridge intent, ID token sub, Origin of sandbox fetch, whether a staged tool is offered on the print page, Ukrainian, mobile). Keep §0 owner summary accurate (what works locally, what is unverified).
2. CLAUDE.md: add a concise «## Етап 7 (Shopify Sidekick)» section in the same style as stages 5–6 (Ukrainian): where things live (modules/commands catalog/dispatch/journal/queries/projections, modules/bulk-operations, modules/knowledge-base, routes/sidekick-tool.tsx + server/sidekick-context.server.ts, app/hooks, components/ask-sidekick.tsx, lib/app-bridge.client.ts, extensions/*), key invariants (no writes from Sidekick tools; writes only by a human click on our page → existing services; Origin check before authenticate.admin, non-empty sub, journal row for every outcome, ≤ 8 KB body, ≤ 8 000-char responses, PII key guard, finance owner-only via requireFinance first; bulk: preview bound to actor+kind+sorted-ID SHA-256+15 min, one confirmation CAS previewed→queued, one active operation per kind (partial unique index), ≤ 500 items, actor re-resolved per chunk, idempotent per order, demo pump same-origin only), commands (npm run sidekick:tools and -- --check; never hand-edit tools.json or *.schema.json; keep CLI uid lines; npm run test:e2e:stage7), tests (tests/stage7/*), and «Нічого з етапу 7 не перевірено на реальному Shopify/Sidekick». Also add app/hooks and the new modules to the architecture tree. Keep it short — CLAUDE.md is already long.
3. ROADMAP.md: stage 7 status (implemented and tested locally on branch claude/stage-7-sidekick; PR pending; owner dev-store test needed; stage 8 only with owner permission) and a journal entry dated 02.12.2026.
4. DEVELOPMENT_CHECKPOINT.md: make stage 7 the current state (branch, what is done, open questions for the owner, next step = final review → PR #7 → owner dev-store test; do not start stage 8). Keep stage 6 info as history, shortened if needed.
5. docs/stage7-minor-findings.md (Ukrainian): minor/known items from all hand-offs that are not being fixed now (e.g. pre-existing hydration error #418 on unmatched multi-segment /demo URLs, double authenticate on the shipment intent page, unauthenticated journal rows without rate limit, resolveShopifyActor queries outside tool budgets, WaybillCard not exported so the intent page shows the full order card, no DOM test library for hooks, 320 px of full embedded pages unverified, real-store unknowns).
6. docs/stage7-handoffs/README.md: what each folder/file is (feasibility/, build/, integration/, workflows/).
7. Run the doc tests: npx vitest run tests/stage7/extensions tests/stage5/readiness-docs-scripts.test.ts tests/stage6/reports/readiness-docs.test.ts (and any doc test that mentions CLAUDE.md or ROADMAP) and report results.
`

phase('Integrate')
const [ia, ib] = await parallel([
  () => agent(IA, { label: 'I-A bulk/pages/exports', phase: 'Integrate' }),
  () => agent(IB, { label: 'I-B commands/links/prefill', phase: 'Integrate' }),
])
phase('Docs')
const ic = await agent(IC(ia, ib), { label: 'I-C docs', phase: 'Docs' })
return { 'I-A': ia, 'I-B': ib, 'I-C': ic }
