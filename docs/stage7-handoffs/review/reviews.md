# Фінальний огляд етапу 7 — звіти рецензентів (02.12.2026)

Один комплексний незалежний огляд (вимога власника: «цільові тести та один комплексний фінальний огляд»). Скрипт —
`docs/stage7-handoffs/workflows/stage7-final-review.js`. База огляду — коміт `0d2b98f` (інтеграційний раунд).

Підсумок: 33 зауваження (security 4, bulk 8, shopify 5, commands 7, ux 9); критичних — 0; 8 важливих перевірено
суперниками (verify) → 5 підтверджено й виправлено (`fix-bulk.md`, `fix-endpoint-commands.md`), 3 понижено до
незначних; 25 незначних + 3 понижені — `docs/stage7-minor-findings.md` розділ 7 (M7-34…M7-59). Відхилень від проєкту —
`docs/stage7-design.md` §18 «02.12.2026, фінальний огляд». Тексти рецензентів — англійською, як їх повернули агенти.

## security

### Нотатки

I found no critical or important issues in the security, permissions, personal data and journal dimension; all four findings are minor. The endpoint, dispatcher, PII projections, finance gating, bulk confirmation binding and the demo/production split all match the design.

One repro test, tests/_review-security/mid-chunk-revoke.test.ts, passed on PGlite and PostgreSQL, which means the defect in finding 1 reproduces. I deleted it after running; its content is in the first finding, and a copy is at <scratchpad>/mid-chunk-revoke.test.ts.txt.

The untracked directory tests/_review-bulk-cc/ belongs to another agent; I did not touch it. I made no git changes, built nothing and did not start a demo server.

Items I left out on purpose:
- Origin of fetches from the Shopify mobile app sandbox is unknown (§17).
- `dest` is not compared to the installed shop (M7-04).
- Unauthenticated journal rows (M7-01).
- Every bulk-page open creates a `previewed` row (M7-14).
- Repeated query parameters for intent arrays would be read as only the first value (`params.get`). This is listed in §17 as untested on a real store.

### Зауваження

#### security-1. [minor/bulk] Bulk operation keeps processing the rest of the current chunk after the author is deactivated or loses a permission
- **files:** ["app/modules/bulk-operations/operations.server.ts", "app/modules/bulk-operations/actor.server.ts"]
- **description:** processChunk resolves the stored actor once, at the start of a chunk (resolveStoredActor + missingKindPermissions). It then passes that frozen snapshot (actorCtx) to every item in the loop. The services' own requirePermission checks run against that stale snapshot, so deactivating the staff member or revoking orders.bulk/waybills.create only takes effect at the next chunk. In production a chunk is up to BULK_CHUNK_SIZE = 20 items or 20 s. That means up to 19 more real carrier waybills can be created after the owner switches the person off. The header comment of actor.server.ts says 'власник зняв дозвіл / вимкнув працівника → решта елементів не обробляється', but that only holds at chunk boundaries. Design §7.4 does say 'Перед КОЖНОЮ частиною', so this is a design-level gap, not a bypass: the person had the rights when they confirmed. Not covered by M7-01…M7-33.
- **evidence:** operations.server.ts:449-455 — `const actor = await resolveStoredActor(...)` / `if (!actor || missingKindPermissions(actor, op.kind).length > 0) {...failForbidden}` / `const actorCtx = { ...ctx, actor }` happens once; then lines 458-471 loop `while (processed < opts.maxItems && Date.now() < opts.deadlineAt) { ... await executeBulkItem(actorCtx, op.kind, item.orderId) ... }` with no re-check. limits.ts:69 BULK_CHUNK_SIZE = 20, :71 BULK_CHUNK_DEADLINE_MS = 20_000. Repro run on PGlite and PostgreSQL printed: REPRO {"itemCount":7,"processed":7,"status":"completed","createdAfterDeactivation":6,"done":7,"deactivatedAt":true}.
- **failureScenario:** Staff confirms waybills.create for 120 orders. While item 1 is being created, the owner sets staff_members.active=false. Items 2-20 of that chunk still get waybills (6 of 7 in the repro), operation status 'completed'. In production these are real Nova Post waybills created on behalf of a deactivated user.
- **suggestedFix:** Re-resolve the stored actor (resolveStoredActorReadOnly is 1 indexed SELECT) before each item, or at least every N items. Alternatively check staff_members.active / kind permissions inside the loop next to the cancellation check, and on refusal call failForbidden for the remaining items. Then align the actor.server.ts comment and design §7.4.
- **reproduction:** tests/_review-security/mid-chunk-revoke.test.ts (deleted after run; copy at <scratchpad>/mid-chunk-revoke.test.ts.txt):

import { afterAll, beforeAll, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { shipments, staffMembers } from "~/db/schema";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import type { TestEnv } from "../helpers";
import { FAR_DEADLINE, OWNER_IDS, SHOP_OWNER, SHOP_STAFF, STAFF_SUB, addStaffMember, hookedCarriers, itemRows, openBulkEnv, productionCtx, validatePaidOrders } from "../stage7/bulk/helpers";
let env: TestEnv;
beforeAll(async () => { env = await openBulkEnv(); }, 120_000);
afterAll(async () => { await env?.close(); });
it("deactivation after the first item of a chunk does not stop the rest of that chunk", async () => {
  await addStaffMember(env); await validatePaidOrders(env);
  const ctx = productionCtx(env, SHOP_STAFF);
  const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
  expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });
  const carriers = hookedCarriers(productionCtx(env, SHOP_OWNER).carriers, async (i) => {
    if (i === 0) await env.handle.db.update(staffMembers).set({ active: false }).where(eq(staffMembers.shopifyUserId, STAFF_SUB));
  });
  const worker = productionCtx(env, SHOP_OWNER, { carriers });
  await processBulkOperationChunk(worker, p.operationId!, { maxItems: 20, deadlineAt: FAR_DEADLINE(), ownerIds: OWNER_IDS });
  const items = await itemRows(env, p.operationId!);
  expect(items.filter((i) => i.status === "done").length).toBeGreaterThan(1); // passes: 7 of 7 done
}, 180_000);

Run: npx vitest run tests/_review-security/mid-chunk-revoke.test.ts (also with TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)) — passes, i.e. the defect reproduces.

#### security-2. [minor/bulk] Re-check creates a new bound preview but the page keeps showing the old dry-run counts, samples and blocked list
- **files:** ["app/pages/bulk-operation.tsx"]
- **description:** The page shows the dry-run summary (ready/blocked counts, sample ready numbers, per-reason counts, blocked order list) from the loader. The confirmation binds to a separate preview row created by the previewFetcher POST. shouldRevalidate returns false for intent=preview, so after a manual 'Перевірити ще раз' the new preview is bound while every list and count on the page still comes from the original loader. The person then confirms a list whose composition differs from what is displayed. Only the number inside the confirm card (preview.itemCount) is current. The automatic preview right after page load is effectively consistent. The gap appears when a person comes back later (e.g. after the 15-minute expiry) and re-checks.
- **evidence:** bulk-operation.tsx:210-213 `export function shouldRevalidate({ formData, defaultShouldRevalidate }) { if (formData?.get("intent") === "preview") return false; ...}`. DryRunSummary (line 422 ff.) and Problems render `data.dryRun` (loader). ConfirmPanel line 377 binds `previewFetcher.data.preview` (operationId/idsSha256/version hidden inputs, lines ~388-392). The recheck button at line 414 submits intent=preview through the same fetcher.
- **failureScenario:** Page opened at 10:00: summary 'Готові 12', blocked list of 3 orders. At 10:14 the person clicks 'Перевірити ще раз'; meanwhile 30 more orders became awaiting_review and one blocked order was fixed. The new preview binds 43 orders. The summary still says 12 ready / 3 blocked with the old samples, and the person confirms 43 waybills without seeing which orders were added.
- **suggestedFix:** Revalidate the loader after a manual preview: return defaultShouldRevalidate, or call revalidator.revalidate() when the recheck response arrives. Better: return the preview's own sample/blocked summary from previewBulkOperation and render the summary from the bound preview, so the displayed list and the confirmed list always come from the same computation.
- **reproduction:** 

#### security-3. [minor/client_extensions] Shipment intent page stages and focuses the action of a different, newer waybill when the intent's waybill is no longer active
- **files:** ["app/pages/sidekick-shipment.tsx", "app/hooks/use-staging-tools.ts"]
- **description:** /app/sidekick/shipment/:shipmentId renders the whole order card. ot_shipment_stage_action decides availability only by finding the first form with the matching hidden intent in the DOM. It ignores data.sidekick.isActive. When Sidekick opens the intent with a stale gid (the waybill was cancelled or reissued meanwhile), the page shows 'Ця накладна вже не активна' and the tool still returns staged/ok. It then highlights, scrolls to and focus()es the cancel/reissue/reconcile/refresh button of the order's CURRENT active waybill, which is a different waybill from the one Sidekick referred to. The closing response also reports activeShipmentId. Cancel and reissue keep their ConfirmSubmitButton dialog. 'Звірити' (reconcile) and 'Оновити статус' are plain single-click submit buttons that receive keyboard focus, so a stray Enter/Space submits them.
- **evidence:** sidekick-shipment.tsx:59 `isActive: active?.id === shipmentId`; :119 `available: (a) => Boolean(findStageButton(a))` (no isActive check); :92 and :135 `el.focus?.({ preventScroll: true })`; :139 `const result = { shipmentId: data.sidekick.activeShipmentId ?? data.sidekick.shipmentId }`. order-detail.tsx:1846-1850 (refreshTracking) and :2221-2225 (reconcile) are plain `<Button type="submit">` without a confirm dialog.
- **failureScenario:** Sidekick got gid of waybill A for #1850 earlier, then the owner reissued it (B active). The user asks Sidekick to cancel the waybill. The intent opens page A, the stage tool answers 'staged' and highlights 'Скасувати й виправити' of waybill B. Sidekick reports it prepared the cancellation of A, while the confirmable button cancels B.
- **suggestedFix:** In SidekickBar pass `available: (a) => data.sidekick.isActive && Boolean(findStageButton(a))` (outcome not_available when the intent's waybill is not the active one), or scope findStageButton to forms whose hidden shipmentId equals data.sidekick.shipmentId. Highlight without calling focus() on single-click submit buttons, or only focus buttons that open a confirmation dialog.
- **reproduction:** 

#### security-4. [minor/endpoint_commands] command_journal.input_sha256 is an unsalted SHA-256 of free-text input, so low-entropy personal data typed into ot_help is recoverable
- **files:** ["app/modules/commands/journal.server.ts", "app/modules/commands/catalog.ts"]
- **description:** Every journal row stores SHA-256(canonicalJson(input)). For structured inputs (codes, order numbers) this is harmless. ot_help.query, however, is free text up to 200 characters, written by Sidekick from the merchant's message. It can contain a customer's phone, email or name (e.g. 'how do I fix the phone +380XXXXXXXXX'). An unsalted hash of '{"query":"…"}' is a deterministic pseudonym: anyone with read access to the table (DB backups, hosting) can confirm or brute-force short values such as phone numbers by enumeration. The data is kept 180 days. The design promises the journal stores no input or PII (§9), and a plain hash only partly meets that.
- **evidence:** journal.server.ts:61-69 `export function inputSha256(input) { ... return sha256Hex(canonicalJson(input)); }` (sha256Hex = createHash("sha256").update(text)); catalog.ts:1284 `query: z.string().trim().min(2).max(200).describe("The question or keywords, in any language.")`; routes/sidekick-tool.tsx:156 `return { kind: "ok", input, sha: inputSha256(input) }` stored for every call.
- **failureScenario:** Merchant asks Sidekick 'що робити з телефоном +380XXXXXXXXX у замовленні' and Sidekick calls ot_help with that query. The journal keeps SHA-256('{"query":"що робити з телефоном +380XXXXXXXXX у замовленні"}'). Someone with a DB dump and a guess of the phrasing can enumerate about 10^9 phone numbers and recover the number in minutes.
- **suggestedFix:** Use HMAC-SHA256 with a server-side secret (e.g. derived from SHOPIFY_API_SECRET) for input_sha256, or store null for tools with free-text inputs (ot_help). Keep the hash only for code/number inputs where it is needed for correlation.
- **reproduction:** 

### Перевірено без зауважень

- Endpoint order: GET/HEAD/PUT/PATCH/DELETE get 405 before Origin/auth. A missing, 'null' or foreign Origin gets 403 before authenticate.admin. Then Shopify configured → authenticate.admin → non-empty sub → resolveShopifyActor → tool → body → executeCommand (routes/sidekick-tool.tsx, server/sidekick-context.server.ts)
- CORS: no Access-Control-Allow-Credentials anywhere. ACAO '*' only from the library cors() after auth, or for https://extensions.shopifycdn.com on pre-auth 405/503/500. origin_denied has no CORS. Auth is a Bearer token, so the wildcard is safe
- Unknown or action tool: 404 unknown_tool before reading the body. The journal stores 'unknown', never the raw name
- Body limit: Content-Length pre-check plus streamed byte counter (readBodyLimited) cuts chunked bodies at 8193 bytes. Non-JSON or non-UTF-8 → 400 with SHA of the raw body only. Deep nesting is handled (canonicalJson depth guard caught)
- Error bodies are fixed English texts. invalid_input shows only zod field paths filtered by a regex. Thrown errors are logged via logger.redact (no SQL or params)
- No /demo equivalent of the tool route, and sidekick/shipment is mounted only under /app (routes.ts:67,84). The endpoint uses only the production runtime and returns 503 when Shopify is not configured
- executeCommand: only kind=data, risk=read, DATA_TOOL_NAMES. ownerOnly runs requireFinance first (role owner + finance.view; a staff member 'granted' finance.view is refused). Strict input/output zod, piiKeyViolations, fitToBudget never trims results or numbers
- PII: every query projects an allowlist (order numbers, ISO codes, codes, SKU/titles ≤80, uuids, dates). No name/address/phone/email/note/waybill/tracking values. Problem messages and suggestion values are never selected. The pii-size test (500 fictional customers) passes
- No writes in data tools: grep of modules/commands shows only the journal insert/purge. Read warehouse commands write no audit (isWrite false). Finance tools only write the documented finance.command_executed audit with via=sidekick. computeBulkCandidates, validateMany, loadCountryRules, getSetting, listPackingQueue and listMaterials are read-only
- Staging tools: GET navigate (replace) or button highlight only. confirmed:true is never passed from the command layer (warehouse/finance read commands only; confirmation_required → error)
- Intent response.ok only after a human click: bulk page completes the intent only from confirmFetcher's confirm result; shipment page only from the 'Повернутися до Sidekick' button
- Bulk confirm: same actor (other_actor), expectedKind, previewed, not expired, version, digest of stored items, kind permissions re-checked with the fresh request actor, carrier capability, one active per kind (query + partial unique index), CAS previewed→queued, audit bulk.confirmed. Staff without waybills.create → 403 at page requireKind and in confirmInTx
- Bulk pages: loader/action call getRequestContext (authenticate.admin in /app, RR Origin/CSRF for page actions) plus requireKind. operation-status action needs orders.view and same actor or owner. Visibility: staff see own ops only
- Demo pump: only when ctx.mode==='demo', isSameOrigin, and the operation is visible to the requester. Only confirmed (queued/running) operations are processed. Production GET has no side effects
- Finance isolation: no amounts in ot_order_status, ot_bulk_candidates, ot_production_status (includeCosts false / explicit projection), ot_stock (materials includeCosts:false), ot_help (owner articles gated by canFinance)
- Permission parity of each data tool with its page (orders.view, problems.view, packing.perform, warehouse.view) checked against the page loaders
- command_journal: no input, amounts or PII columns. CHECK on tool name, actor pair, sha format. 180-day purge scheduled in ensureJobWorker via the commands.purge chain
- Tests run: tests/stage7/endpoint (46/46 PGlite), tests/stage7/commands + tests/stage7/bulk (141 passed, 20 skipped PGlite), endpoint + bulk/operations + bulk/pg-concurrency on PostgreSQL (74/74)

## bulk

### Нотатки

Scope: correctness, idempotency and concurrency of stage 7 bulk operations, at HEAD 0d2b98f. Nothing in the repository was changed. All reproduction tests ran under tests/_review-bulk-cc/ and were deleted; copies are in <scratchpad>/review/bulk-cc/ (latest-status.test.ts, paid-flow.test.ts, filter-roundtrip.test.ts, i18n.test.ts, pg-run.txt). No demo server or browser was started. No git commands that change state were used.

The concurrency design held up under review: CAS everywhere, FOR UPDATE on confirm/cancel, the partial unique index, no 'processing' state, and the idempotent createWaybill. I found no path to duplicate waybills, permission bypass or a write reachable from a Sidekick tool. The two important findings are wrong results a user would act on, not data corruption:
1. ot_operation_status's 'latest' picks automatic previews.
2. The 'paid orders' chain dead-ends because of the literal status=paid filter and the links that carry it.

Known items M7-13 (two processes after a stale lock), M7-14 (a preview row on every page open) and M7-18 (country case) were not re-reported. Finding 1 is made worse by M7-14, but it is a separate defect in status.server.ts. Finding 6 relates to §17(г) but is concrete: the fix is one line and costs nothing.

### Зауваження

#### bulk-1. [important/bulk] ot_operation_status (and getBulkOperationStatus without an id) reports the newest automatic 'previewed' check instead of the operation the person confirmed
- **files:** ["app/modules/bulk-operations/status.server.ts", "app/modules/commands/queries/operation-status.server.ts", "app/pages/bulk-operation.tsx"]
- **description:** findOperation (status.server.ts:31-52) returns the most recently CREATED row: `.orderBy(desc(bulkOperations.createdAt), desc(bulkOperations.id)).limit(1)`. The only filter is visibility and, optionally, kind. Opening a /bulk/:kind page creates a 'previewed' row automatically, without any click: ConfirmPanel's useEffect submits intent=preview (bulk-operation.tsx:369-372). So the newest row is usually an unconfirmed check. For the owner, findOperation also covers every staff member's rows. ot_operation_status says it returns the progress of the 'latest one, or by id or kind' (catalog.ts:807-812), and loadOperationStatus passes the result through unchanged. Sidekick receives the operationId only in the intent flow. When the person confirms on the page directly (the ot_bulk_candidates link, the 'Масові дії' buttons, or the progress page's Back button), Sidekick asks by kind or with no input and gets the wrong row.
- **evidence:** status.server.ts:47 `.orderBy(desc(bulkOperations.createdAt), desc(bulkOperations.id))` with no condition on confirmed_at/status. Reproduction (my test, PGlite and PostgreSQL, both pass): op A (orders.revalidate) is previewed, confirmed and processed to `completed`; then previewBulkOperation is called again for the same kind, which is what reopening the page does. Output: `BY_KIND {"id":"P","status":"previewed","counts":{"pending":13,"done":0,...}}` and `TOOL {"id":"P","status":"previewed",...}` (loadOperationStatus = the Sidekick tool). Second case: owner op A is queued, then staff opens /bulk/waybills.create (auto-preview). getBulkOperationStatus(owner, {}) → `LATEST {"id":"staff preview","kind":"waybills.create","status":"previewed","startedBy":"staff"}`.
- **failureScenario:** Owner confirms 'Re-check orders (13)' on /bulk/orders.revalidate; it completes. The owner presses 'Back' on the progress page (operation-status.tsx backHref → /bulk/orders.revalidate?…), and the page auto-creates a new preview because the same orders are still validatable. Owner asks Sidekick 'how did the bulk re-check go?'. ot_operation_status {kind:'orders.revalidate'} answers 'previewed, 0 done, 13 pending'. The owner thinks nothing ran and confirms again. The same happens for orders.resync and shipments.refresh_tracking, whose ready sets do not shrink after a run. It also happens whenever any other bulk page is opened while an operation is running.
- **suggestedFix:** Without operationId, prefer confirmed operations: add `isNotNull(bulkOperations.confirmedAt)` (or status not in previewed/expired, plus cancelled with confirmed_at null) and order by confirmed_at desc. Fall back to the newest preview only if no confirmed operation exists, or never return previews for the 'latest' query. Add a test: confirmed A, then a later preview P → latest = A.
- **reproduction:** tests/_review-bulk-cc/latest-status.test.ts (deleted after the run):
```ts
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { loadOperationStatus } from "~/modules/commands/queries/operation-status.server";
import type { TestEnv } from "../helpers";
import { DEMO_OWNER, DEMO_STAFF, FAR_DEADLINE, openBulkEnv, validatePaidOrders } from "../stage7/bulk/helpers";
let env: TestEnv;
beforeAll(async () => { env = await openBulkEnv(); await validatePaidOrders(env); }, 180_000);
afterAll(async () => { await env?.close(); });
describe("latest status", () => {
  it("completed A then auto preview P → by kind returns P", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(await confirmBulkOperation(ctx, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    expect((await processBulkOperationChunk(ctx, a.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() })).status).toMatch(/^completed/);
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    const byKind = await getBulkOperationStatus(ctx, { kind: "orders.revalidate" });
    const tool = await loadOperationStatus(ctx, { kind: "orders.revalidate" } as never);
    expect(byKind?.operationId).toBe(p.operationId); expect(byKind?.status).toBe("previewed");
    expect(tool.operation?.operationId).toBe(p.operationId);
  });
  it("owner latest = staff's auto preview", async () => {
    const owner = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(owner, { kind: "orders.revalidate", filter: {} });
    await confirmBulkOperation(owner, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 });
    const s = await previewBulkOperation(env.ctx(DEMO_STAFF), { kind: "waybills.create", filter: {} });
    const latest = await getBulkOperationStatus(owner, {});
    expect(latest?.operationId).toBe(s.operationId); expect(latest?.status).toBe("previewed");
  });
});
```
Run: `npx vitest run tests/_review-bulk-cc/latest-status.test.ts` and with `TEST_DATABASE_URL=$TEST_DATABASE_URL (local PostgreSQL)`. Both pass, which confirms the defect.

#### bulk-2. [important/bulk] 'Create waybills for all paid orders' ends in a dead end: status=paid never has ready orders, and after the suggested re-check the same link matches nothing
- **files:** ["app/modules/bulk-operations/candidates.server.ts", "app/modules/commands/queries/bulk-candidates.server.ts", "app/pages/bulk-operation.tsx", "extensions/ot-sidekick-data/instructions.md", "docs/stage7-design.md"]
- **description:** The default automation mode is 'manual' (settings/schema.ts:383), so new paid orders keep status `paid` ('Оплачено'/'Paid') until someone validates them. §5.2 maps the owner's command 'накладні … для оплачених' to ot_bulk_candidates with a status filter. With `status=[paid]`, filterHasExplicitScope turns off the default scope. Every matched order is then `blocked.status`, because createWaybill accepts only awaiting_review, and the paid orders that were already validated (awaiting_review) are excluded entirely. ot_bulk_candidates then returns two links that both keep `status=paid`: `/bulk/waybills.create?status=paid` and `/bulk/orders.revalidate?status=paid` (bulk-candidates.server.ts:57-61). The page hint does the same (bulk-operation.tsx:427, 444-450). After the person re-checks via that link, the orders move to awaiting_review and drop out of `status=paid`. The waybills link then shows 'matched 0, ready 0', and the revalidate page does not link back to waybill creation without the status. instructions.md:34 ('paid orders first need the orders.revalidate check') encourages exactly this sequence.
- **evidence:** Reproduction on demo data (PGlite): `STEP1 {"matched":13,"ready":0,"blocked":13,"links":[{"url":"app://app/bulk/waybills.create?status=paid"},{"url":"app://app/bulk/orders.revalidate?status=paid"}]}`. After previewing, confirming and processing orders.revalidate with the link's filter: `STEP2 {"filter":{"status":["paid"]},"matched":0,"ready":0,"withoutStatusReady":7}`. So 7 orders are ready, but the link the person was given shows none.
- **failureScenario:** Owner: 'Створи накладні для всіх оплачених замовлень'. Sidekick → ot_bulk_candidates(waybills.create, {status:['paid']}) → '0 ready, 13 blocked (not checked)', plus the revalidate link. Owner re-checks 13 orders. Owner opens the waybills link Sidekick gave → 'Знайдено 0'. No waybills are created, and the owner concludes the feature does not work, or that the orders vanished.
- **suggestedFix:** For waybills.create, emit the waybills link and the page hint without the `status` filter (keep country, dates and other fields). Or treat status 'paid' as the pre-waybill lifecycle (VALIDATABLE_STATUSES) for this kind. Also add an explicit line to instructions.md: 'for "paid orders" do not pass status; the default scope already covers paid / awaiting_review / needs_correction'. After an orders.revalidate operation completes, offer a link to /bulk/waybills.create with the same filter minus status.
- **reproduction:** tests/_review-bulk-cc/paid-flow.test.ts (deleted):
```ts
const ctx = env.ctx(DEMO_OWNER); // fresh demo, nothing validated
const first = await loadBulkCandidates(ctx, { kind: "waybills.create", filter: { status: ["paid"] } } as never);
const revalidateUrl = first.results.find(r => r.url.includes("orders.revalidate")).url;
const waybillUrl = first.results.find(r => r.url.includes("waybills.create")).url;
const rq = bulkFilterFromQuery(new URL(revalidateUrl.replace("app://app","http://x")).searchParams);
const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: rq.filter });
await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 });
await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
const wq = bulkFilterFromQuery(new URL(waybillUrl.replace("app://app","http://x")).searchParams);
expect((await computeBulkCandidates(ctx, "waybills.create", wq.filter)).ready.length).toBe(0);
expect((await computeBulkCandidates(ctx, "waybills.create", {})).ready.length).toBeGreaterThan(0); // 7
```

#### bulk-3. [minor/bulk] The person confirms a list they cannot see: only 10 example order numbers before confirmation, and no way to exclude a single order on the page
- **files:** ["app/pages/bulk-operation.tsx", "app/modules/bulk-operations/operations.server.ts"]
- **description:** The owner asked for 'one confirmation on a concrete list', and the subtitle promises 'одне підтвердження саме цього списку'. Before confirmation the page shows counts, up to 200 blocked orders, and `sampleReady` limited to RESPONSE_LIST_LIMITS.sampleOrderNumbers = 10 (bulk-operation.tsx:133, 441). The preview response returns only counts. Exclusions exist only as the `?exclude=` URL parameter or the Sidekick staging tool; the page has no per-order control. The digest binds a list of up to 500 orders, but that list is shown only after confirmation, on the progress page.
- **evidence:** bulk-operation.tsx:133 `sampleReady: candidates.ready.slice(0, RESPONSE_LIST_LIMITS.sampleOrderNumbers)`; limits.ts sampleOrderNumbers: 10; ConfirmPanel (bulk-operation.tsx:386-405) shows only the count, the expiry and a 12-character digest prefix.
- **failureScenario:** 300 waybills: the person sees 'Створити накладні (300)' and 10 example numbers. They cannot check, or untick, a specific order that should not ship today before they confirm.
- **suggestedFix:** Show the full ready list of the preview (order numbers, status; paginated or collapsible, at most 500) next to the confirm button. Optionally add per-row 'exclude' links that set ?exclude=.
- **reproduction:** 

#### bulk-4. [minor/bulk] A confirmation whose response was lost or retried shows 'another operation is running' for the person's OWN operation and never answers the Sidekick intent
- **files:** ["app/pages/bulk-operation.tsx"]
- **description:** confirmedId comes only from the latest confirmFetcher.data (bulk-operation.tsx:354-356). If the first POST queued the operation but its response was lost (network error or reload), a repeated confirm returns `not_previewed`. Then confirmedId is null and progressId is null. canPreview becomes false (data.active is now set), so ConfirmPanel renders nothing, including the refusal banner. BusyBanner then shows 'Зараз виконується інша операція цього виду' for the person's own queued operation (bulk-operation.tsx:535-549). The intent effect (586-588) never runs.
- **evidence:** confirmInTx returns `not_previewed` when status != previewed (operations.server.ts). BusyBanner hides the banner only when `data.active.operationId === progressId`.
- **failureScenario:** The person double-submits after a flaky connection. The page claims another operation is running, the Sidekick intent stays pending, and the person may press 'Закрити без змін', which tells Sidekick nothing was done while their operation runs.
- **suggestedFix:** When data.active.mine is true and no progress is shown, treat it as the person's operation: show InlineProgress for data.active.operationId instead of the busy banner. Optionally answer a pending intent with that id once the person explicitly opens it.
- **reproduction:** 

#### bulk-5. [minor/endpoint_commands] Filter query round trip drops '#' from non-numeric order names, so the page's dry run and its preview use different filters
- **files:** ["app/modules/commands/catalog.ts", "app/pages/bulk-operation.tsx"]
- **description:** bulkFilterToQuery strips a leading '#' from every order number (`normalizeOrderNumber(n).replace(/^#/, "")`, catalog.ts:245). bulkFilterFromQuery adds it back only for all-digit numbers (normalizeOrderNumber, catalog.ts:128-131). The page loader parses the URL, while the preview form posts `filterQuery = bulkFilterToQuery(parsed.filter)` (bulk-operation.tsx:100, 371). With a Shopify order-name prefix such as '#OT1001', the loader matches '#OT1001' and the preview matches 'OT1001'. Links that Sidekick builds the same way never match.
- **evidence:** My check: `{"loader":{"filter":{"orderNumbers":["#OT1001"]}},"previewQuery":"orders=OT1001","preview":{"filter":{"orderNumbers":["OT1001"]}}}`.
- **failureScenario:** In a shop with a custom order-name prefix, the dry run shows 'Готові: 1' but the confirm panel says nothing is ready. ot_bulk_candidates links with order numbers always show 0. This fails safe: fewer items, never more.
- **suggestedFix:** Encode order numbers losslessly: keep '#' (URL-encoded) for non-numeric names, or strip '#' only when the remainder is all digits.
- **reproduction:** `bulkFilterFromQuery(new URLSearchParams(bulkFilterToQuery({orderNumbers:["#OT1001"]})))` → orderNumbers ["OT1001"]

#### bulk-6. [minor/endpoint_commands] bulkFilterFromQuery reads only the first value of repeated query params, so Shopify array parameters would silently narrow the bound list
- **files:** ["app/modules/commands/catalog.ts"]
- **description:** `list(key)` uses `params.get(key)` (catalog.ts:260-263) and splits on commas. §17(г) leaves open how Shopify sends `mapTo: "query_param"` arrays. If they arrive as repeated keys (status=paid&status=awaiting_review, orders=1850&orders=1851), only the first value is used. The filter is not rejected; the preview and its digest bind to a narrower set than Sidekick described. The doc only guarantees that an invalid filter never widens.
- **evidence:** `bulkFilterFromQuery(new URLSearchParams("status=paid&status=awaiting_review&orders=1850&orders=1851"))` → `{status:["paid"],orderNumbers:["#1850"]}`.
- **failureScenario:** Sidekick says 'creating waybills for #1850 and #1851'; the page binds only #1850. The filter summary shows one order, but the discrepancy is easy to miss.
- **suggestedFix:** Use `params.getAll(key).join(",")` before splitting. This accepts both forms at no extra cost.
- **reproduction:** see evidence

#### bulk-7. [minor/bulk] orders.resync and shipments.refresh_tracking items skip the preview's preconditions at processing time (cancelled / delivered orders are still processed)
- **files:** ["app/modules/bulk-operations/execute.server.ts", "app/modules/bulk-operations/candidates.server.ts"]
- **description:** The preview blocks cancelled orders for resync (candidates.server.ts:245) and delivered/returned/cancelled or final-tracking orders for tracking (256-258). The item executors do not re-check this. requestShopifyResync checks only source and shop (pending-lines.server.ts:77-87). refreshShipmentTracking checks only shipment status, waybill number and carrier (tracking.server.ts:479-488). An order cancelled or delivered between preview and processing is still processed and reported as done. That contradicts 'each item re-checks preconditions and skips with a reason'. It is harmless (read-only resync, extra tracking call).
- **evidence:** execute.server.ts:38-67 calls the services directly; no status check.
- **failureScenario:** An order is cancelled while a 300-item resync runs. Its item reads 'queued' (done) instead of 'blocked.status'.
- **suggestedFix:** Re-check the same cheap preconditions inside runService for these two kinds, or accept the behaviour and document it in §7.1.
- **reproduction:** 

#### bulk-8. [minor/bulk] Failed operations (actor_forbidden, job_dead) leave no audit row, unlike confirmed, cancelled and finished
- **files:** ["app/modules/bulk-operations/operations.server.ts"]
- **description:** writeAudit is called for bulk.confirmed (operations.server.ts:327), bulk.cancelled (367) and bulk.finished (479). failForbidden (421-431) and failBulkOperation (506-519) move the operation to failed and close pending items without an audit entry; there is only a logger.warn for actor_forbidden. The owner asked for a journal of commands and results.
- **evidence:** grep writeAudit in operations.server.ts → lines 327, 367, 479 only.
- **failureScenario:** The owner revokes a staff member's orders.bulk mid-run. The audit log shows 'confirmed' and nothing else for that operation.
- **suggestedFix:** writeAudit 'bulk.failed' { kind, errorCode, counts } in both failure paths, using the stored actor or SYSTEM.
- **reproduction:** 

### Перевірено без зауважень

- tests/stage7/bulk: 77 passed / 3 skipped on PGlite, 80/80 on PostgreSQL (incl. pg-concurrency)
- State machine: every operation transition is UPDATE … WHERE id AND status AND version (transition()); confirm/cancel/failBulkOperation take FOR UPDATE; queued→running and final-state CAS are re-read on failure (no lost updates)
- One queued/running per kind: partial unique index + in-tx busy check; unique violation is caught outside the tx → 'busy', preview stays previewed; two tabs or two previews → one queued, other busy; double-click blocked by Button loading=disabled; retried confirm → not_previewed (no second op/job)
- Expired preview: confirm CASes to expired and closes items in the same committed tx; purge vs confirm serialised by row lock + CAS; effectiveStatus shows expired before purge
- Confirm binding: actor, expectedKind, version, sent digest = stored = recomputed digest of item rows, itemCount, kind permissions, carrier capability; list never recomputed
- Items: no 'processing' state, so a crash leaves items pending and the retry re-runs the idempotent service (createWaybill → already_exists; STALE_CREATING_MS 2 min < STALE_LOCK_MS 10 min so stale 'creating' is reconciled, not left in_progress); recordOutcome CAS only from pending or skipped/cancelled
- Chunking: ≤ BULK_CHUNK_SIZE 20, no new item after the 20 s deadline, cancellation checked before each item, continuation job via dedupe bulk:<id> (dedupe only among queued, enqueued after inFlight cleared); serial worker means no in-process double processing; job dead → failed job_dead; retryDeadJobs on a failed op is a no-op; a stuck running op is cancellable by the owner
- Stored actor re-resolved per chunk (resolveShopifyActorReadOnly / DEMO_ACTORS); demo-* ids refused in production; item services re-check their own permission (createWaybill waybills.create, validateOrderById / requestShopifyResync orders.edit, refreshShipmentTracking waybills.create), consistent with BULK_KIND_PERMISSIONS
- Production job context: mode production, QueueingShopifyGateway kind admin_api (resync is not wrongly 'demo')
- computeBulkCandidates parity with createWaybill (active → carrier → status → pending lines → fulfilled in Shopify → shipper → validateOrder with the same rules/options; autofix-only counts as ready and matches execute's single retry); loadLineItemsByOrder matches loadLineItems; chunking at 1000 ids
- Filter semantics: country upper(trim) (M7-18 known), dates at Europe/Kyiv, delay kinds, problem category; explicit status or orderNumbers disable the default scope; 'for Germany' = country=DE with default scope works
- documents.print: parts are disjoint slices of ≤ 500 ready orders in queue order (same ORDER BY as sortOrderIdsLikeQueue); print parts ≤ 50 (loadPrintBatch cap 50, ids comma-split by parseOrderIds), labels ≤ 25; permissions match the print routes
- Purge: only terminal statuses with finished_at older than 180 days are deleted (items cascade; command_journal.operation_id has no FK); expired previews marked expired; next purge is scheduled first (dedupe)
- Migration 0014 CHECKs are consistent with code paths (failed from queued without started_at allowed; result_code regex fits all BULK_RESULT_CODES; seq/item_count 1..500)
- i18n: every bulkOp.code.*, status, itemStatus, refusal, title/subtitle and confirm.button key exists in uk and en (checked programmatically; documents.print has no confirm button by design)
- Sidekick wiring: intent completed only from the successful confirm fetcher result; ?operation= never answers; ?intent= parsed with a size cap and strict schema, only for this page's intents; filter fields only from query params; busy banner hidden for own progressed operation; terminal progress → one revalidate; no auto-preview while progress is shown
- No PII in bulk rows, audit details, progress data or logs (order numbers and codes only)

## shopify

### Нотатки

Dimension: conformance of stage 7 with the official Shopify docs. I found nothing that contradicts the docs badly enough to make `shopify app deploy` reject the config, and nothing that breaks a security rule. All 5 findings are minor, and each comes with a quoted doc sentence; 3 have repro tests, which I ran and then deleted (tests/_review-shopify-docs/ removed; their code is pasted above). The tests/_review-cmddata/ folder belongs to another agent and I did not touch it. I made no git changes and did not run Shopify CLI.

UNKNOWN (docs silent or unclear; not reported as findings):
1. The meta-schemas on extensions.shopifycdn.com (tool.json, intent.json, application/*.json) are still blocked: the proxy refuses the CONNECT with 403. So I could not validate the generated files against them, including:
   - arrays with `mapTo: "query_param"`;
   - `inputSchema.description`;
   - `anyOf` in tool schemas.
   `deploy --no-release` is the only check.
2. How Shopify puts an array, or a '#' in an order number, into the query string. The docs only say query_param values "pass through verbatim". If Shopify repeats the key (status=a&status=b), `bulkFilterFromQuery` reads only the first value with params.get, which narrows the filter without saying so. Narrower, not wider: the merchant still sees the preview. Accepting getAll() as well as the comma form would make this robust.
3. Whether a tool declared only in ot-sidekick-actions (ot_bulk_stage_filter) is offered on the documents intent page, or on /bulk pages that were not opened by an intent. The docs tie action tools to "the route specified by the url" of that extension. The documents instructions.md still states it as a fact (already listed as §17.7).
4. What happens in the admin after `response.ok` when the intent opened as a full page, rather than in a modal. Undocumented. The bulk page sends ok automatically right after confirmation, so the merchant might be taken away from the progress view.
5. The 2026-08-19 changelog partly answers §17.4(б): "Your route still reads the invocation payload from shopify.intents.request.value … You still register tool handlers … and you still resolve the intent with response.ok()/error()/closed()" for the full-page presentation.
6. The content and safety scan: "Writing instructions.md that describes how your tools work together is welcome — behavioral overrides are not." Some lines may be read as directives:
   - "Quote the numbers exactly as returned, never compute or round them" in the ot_finance_summary description;
   - "translate them into the merchant's language" in instructions.md.
   Whether the scan blocks this is unknown. Watch for a Sidekick event Error or a block email.
7. The 1-second limit: data tools have no client-side abort. Render free-tier cold starts, and token exchange on the first call (M7-03), will go over 1 s. The docs say "extensions that consistently exceed this threshold may be skipped by Sidekick", so the test server should stay warm during the owner's checks.
8. Extension without package.json/tsconfig: already M7-33.
9. Whether Sidekick fills our `orderNumbers` field or the canonical/proposed `order_id`/`value` for "create a waybill for order #1234". The shipment type stub only defines `id`. If our field is not filled, the bulk page opens with an empty filter, so the preview covers all eligible orders; a human still confirms an explicit count. Worth adding to the §14 owner checks.
10. The app configuration reference does not document [sidekick] at all; only the Sidekick guide requires it. The owner guide correctly tells the owner to copy it into shopify.app.test.toml.

Doc copies used, as scratch: <scratchpad>/review/shopify-docs/d/.

### Зауваження

#### shopify-1. [minor/client_extensions] The application/invoice intent is used for a customs-invoice print job, which its type definition excludes; the packing-slip intent also covers waybill labels
- **files:** ["extensions/ot-sidekick-documents/shopify.extension.toml", "extensions/ot-sidekick-documents/invoice_create.schema.json", "extensions/ot-sidekick-documents/packing_slip_create.schema.json", "app/modules/commands/catalog.ts"]
- **description:** The `invoice_create` intent registers `type = "application/invoice"` / `create` for "Print customs invoices for orders that match a filter (or one order), in numbered parts of 50". The official type covers an app-owned accounting invoice record with its own number and lifecycle, and the type catalogue explicitly leaves out print/export jobs. The `packing_slip_create` intent (`application/packing-slip`) also prints waybill labels: INTENT_DOCUMENTS maps packing-slip to ["packing","labels"]. The type definition says this type identifies only the packing slip. Deploy will not reject this, because both types are on the supported list. Per the docs, though, a mismatched type means Sidekick will not reliably route the request. It may also send unrelated requests, such as "create an invoice for order #1001" in the accounting sense, to our customs print page.
- **evidence:** extensions/ot-sidekick-documents/shopify.extension.toml:24 `type = "application/invoice"`; app/modules/commands/catalog.ts:1482-1489 (invoice_create description "Print customs invoices…") and 1493-1497 (`"application/packing-slip": ["packing", "labels"]`).
Docs: build-app-actions.md: "| `application/invoice` | App-owned accounting invoice records |"; "Pick the type from the supported types table below that best describes what your extension does. A mismatched type means Sidekick won't reliably invoke your extension when merchants need it."; "If none of the supported types fit your scenario, then discuss or propose a new intent type … Don't pick an unrelated type as a placeholder."
Official type catalogue (github.com/Shopify/app-intent-types, linked from build-app-actions.md) types/application-invoice.md: "creating or opening an app-owned **accounting invoice** — the invoice record that an invoicing, accounting, bookkeeping, or ERP app keeps for a sale" … "This type also doesn't identify invoice templates or generic document print and export jobs." types/application-packing-slip.md: "This type identifies one artifact: your app's packing slip. Other order documents, such as invoices … have their own identities"; "Using one type for many documents. Don't add a `document_kind` discriminator to cover invoices…".
The feasibility report and §6/§18 discuss URLs, not the type semantics. The design doc has no note on this, and no M7 item covers it.
- **failureScenario:** An owner asks Sidekick "print customs invoices for orders to Germany". Sidekick may not pick `invoice_create`, because the type describes accounting invoices. It may then fall back to ot_bulk_candidates plus the app link, or not offer the action at all. In the other direction, "create an invoice for order #1850" (meaning a bill) opens the customs invoice print page. Nothing is written in either case; the result is unreliable routing for the owner command "print all waybills and invoices".
- **suggestedFix:** Owner/lead decision; record it in §18 either way. Option A: keep only `application/packing-slip` and default it to packing slips (labels only via the explicit `docs=`). Drop `invoice_create` and reach customs invoices through `ot_bulk_candidates` (kind documents.print) plus the `app://app/bulk/documents.print?docs=invoice…` link and instructions.md. This also frees a 2nd intent slot. Option B: keep it, document it as a known deviation, add a §17 UNKNOWN ("does Sidekick route customs-invoice printing to application/invoice?"), and propose an RFC in Shopify/app-intent-types for a customs/commercial-invoice or order-document type.
- **reproduction:** Static. Compare `grep -n 'application/invoice' extensions/ot-sidekick-documents/shopify.extension.toml app/modules/commands/catalog.ts` with https://raw.githubusercontent.com/Shopify/app-intent-types/main/types/application-invoice.md ("doesn't identify invoice templates or generic document print and export jobs").

#### shopify-2. [minor/bulk] Documents intent page: 'Open print' leaves the intent's pathname, and a finished print can only be reported to Sidekick as 'closed' (cancelled)
- **files:** ["app/pages/bulk-operation.tsx", "app/modules/bulk-operations/documents.server.ts", "app/i18n/messages/bulk-operations.ts"]
- **description:** The main action on /app/bulk/documents.print (the url of the packing-slip and invoice intents) is the per-part "Open print" button. It is a `<Button to=…>`, which renders a React Router `<Link>` to `/app/picking/print?ids=…&docs=…`, a different pathname. The docs say any pathname change inside an intent modal closes it silently. Link intents still open as a modal when the merchant has unsaved changes on the current admin page. In that case the first click closes the modal and nothing is printed. The other parts are then unreachable without invoking the intent again. Separately, the page never calls `response.ok` for documents. While the intent is pending, the only resolution is "Close without changes", i.e. `response.closed()`. So after the merchant prints, Sidekick can only be told the workflow was cancelled. M7-09 covers incidental links on the shipment page. Here the primary action of the intent is affected.
- **evidence:** app/pages/bulk-operation.tsx:506 `<Button size="sm" to={href(p.path)}>` (print parts); app/ui/Button.tsx:58-72 renders `<Link to={to}>`; app/modules/bulk-operations/documents.server.ts:93 part path `picking/print?ids=${ids(chunk)}&docs=…`. bulk-operation.tsx:586-589 calls completeIntent only when `confirmedId` is set, which never happens for documents.print because it has no operation; :562 "Close without changes" → `intent.close()`. i18n bulk-operations.ts:368-369.
Docs: build-app-actions.md "Navigation constraints": "Any navigation that changes the pathname inside an intent modal closes it. This applies to … Client-side navigation via `useNavigate()`, `<Link>`, `<Form>` … that target a different pathname." "The modal closes silently." "Because an intent is pinned to a single pathname, switch between UI states using query parameters, loader data, or component state instead of pathname changes." Changelog 2026-08-19: "if the merchant has unsaved changes on their current page, the intent opens in a modal instead of navigating away". Intents API: "`closed()`: Resolves the intent as closed, indicating the merchant cancelled the workflow without completing it." "`ok`: The merchant completed the workflow successfully."
- **failureScenario:** The merchant has an unsaved product form open in the admin and asks Sidekick "print packing slips for orders waiting to be packed". The intent opens as a modal on /app/bulk/documents.print showing parts 1–3. The merchant clicks "Open print" for part 1. The <Link> changes the pathname to /app/picking/print, the modal closes silently, and nothing prints. In the full-page case the print works, but the merchant can only press "Close without changes", and Sidekick reports the printing as cancelled.
- **suggestedFix:** Render a print part at the same pathname, e.g. `/app/bulk/documents.print?part=<n>` showing the existing print view inline, or a hidden iframe plus `window.print()` like the labels download. Do not use a `<Link>` to /picking/print. Add a human "Done" button for documents that calls `intent.complete(...)` → `response.ok({})`. That needs `intentResultPayload` to accept an empty or documents-specific payload. Keep "Close without changes" for the case where nothing was printed.
- **reproduction:** Code reading (no DOM harness in the repo, M7-29). Path: DocumentsView → plan.printParts[i].path = "picking/print?ids=…" → `<Button to={href(p.path)}>` → `<Link>` (app/ui/Button.tsx:58-72). Demo check: open /demo/bulk/documents.print?status=awaiting_picking. The "Open print" href points to /demo/picking/print, a pathname different from the intent url.

#### shopify-3. [minor/client_extensions] useSidekickIntent cannot resolve a second intent delivered via subscribe after the first was answered
- **files:** ["app/hooks/use-sidekick-intent.ts"]
- **description:** The hook subscribes to `shopify.intents.request` as the docs require, but its `answered` ref is set once and never reset when a new request arrives. Suppose the host updates the current intent without reloading the iframe after the page already answered one intent. The new request becomes `request` in state, but `phase` stays "answered", and `complete()`/`close()` both return false without calling `response.ok`/`closed`. The second intent can never be resolved from the page.
- **evidence:** app/hooks/use-sidekick-intent.ts:62 `const answered = useRef(false);` :72-73 `if (next && !answered.current) setPhase("pending")` (no reset for a new request), :88 `if (!requestRef.current || answered.current) return false;` :91 `answered.current = true;`.
Docs: build-app-actions.md: "If your extension stays mounted across intent transitions, use `shopify.intents.request.subscribe(callback)` to react to updates without polling." Intents API `request`: "Use `shopify.intents.request.subscribe(callback)` to react to changes if the host updates the current intent without reloading the iframe (for example, when a single-page app navigates between intent targets)." Changelog 2026-08-19: "`shopify.intents.request.value`, a live signal … updates whenever an intent is invoked."
The repro test below passed: `Test Files 1 passed (1)`.
- **failureScenario:** The merchant confirms waybills on /app/bulk/waybills.create opened by intent A, and `response.ok({operationId})` is sent. They then ask Sidekick for another create on the same page. The host pushes intent B via subscribe without a reload. The banner keeps showing "Sidekick has received the answer", the new operation's id is never sent, and "Close without changes" does nothing. Sidekick waits on an unresolved intent.
- **suggestedFix:** Keep the answered flag per request: store the identity of the answered request, e.g. a ref to the request object or a counter bumped in `apply()` when `next` is a new non-null object. In `apply()`, reset `answered.current = false` and set phase to "pending" when a new request differs from the answered one. Add a test: answer A → emit B → phase pending → complete(B) calls ok a second time.
- **reproduction:** tests/_review-shopify-docs/intent-resubscribe.test.ts (ran: 1 passed; deleted afterwards):
import { afterEach, describe, expect, it, vi } from "vitest";
import { mount } from "../stage7/client/hook-runtime";
vi.mock("react", async (importOriginal) => { const real = await importOriginal<typeof import("react")>(); const { hooks } = await import("../stage7/client/hook-runtime"); return { ...real, ...hooks, default: { ...real, ...hooks } }; });
const { useSidekickIntent } = await import("~/hooks/use-sidekick-intent");
const OP1 = "6f1d2a4e-8b7c-4d3e-9f10-1a2b3c4d5e6f"; const OP2 = "7f1d2a4e-8b7c-4d3e-9f10-1a2b3c4d5e6f";
afterEach(() => vi.unstubAllGlobals());
describe("useSidekickIntent — second intent", () => { it("cannot be resolved", async () => {
  const listeners = new Set<(v: unknown) => void>();
  const api = { request: { value: { action: "create", type: "application/shipment", data: {} } as unknown, subscribe: vi.fn((cb: (v: unknown) => void) => { listeners.add(cb); return () => listeners.clear(); }) }, response: { ok: vi.fn(async () => {}), closed: vi.fn(async () => {}), error: vi.fn(async () => {}) } };
  vi.stubGlobal("window", { shopify: { intents: api } });
  const r = mount(() => useSidekickIntent()); await r.flush();
  expect(await r.result.complete({ operationId: OP1 })).toBe(true);
  const next = { action: "create", type: "application/shipment", data: { country: "PL" } };
  api.request.value = next; for (const l of listeners) l(next); await r.flush();
  expect(r.result.request).toEqual(expect.objectContaining({ data: { country: "PL" } }));
  expect(r.result.phase).toBe("answered");
  expect(await r.result.complete({ operationId: OP2 })).toBe(false);
  expect(await r.result.close()).toBe(false);
  expect(api.response.ok).toHaveBeenCalledTimes(1); expect(api.response.closed).not.toHaveBeenCalled();
}); });

#### shopify-4. [minor/client_extensions] Staging tool handlers reject (throw) instead of returning a result object, as the Tools API requires
- **files:** ["app/hooks/use-staging-tools.ts"]
- **description:** `wrapStagingHandler` throws `Error("invalid_input")` / `Error("staging_failed")` for invalid input, a missing handler, a handler exception or an output-schema mismatch. The Tools API contract says the handler must return a result object or a promise that resolves to one, and it documents no error channel. A rejected handler gives Sidekick an undocumented, opaque failure instead of the structured outcome (`staged:false` + outcome) that instructions.md teaches it to explain. The data extension does this correctly: callTool always returns `{ error: { code, message } }`.
- **evidence:** app/hooks/use-staging-tools.ts:52 `if (!parsed.success) throw new Error(STAGING_ERRORS.invalidInput);` :54, :59, :62 `throw new Error(STAGING_ERRORS.failed)`.
Docs: tools-api.md `ToolHandler`: "The handler receives an input object whose shape is defined by the tool's schema, and must return a result object (or a Promise that resolves to one)." "**Returns:** `Record<string, any> | Promise<Record<string, any>>` — The result of the tool invocation." build-app-actions.md example returns `{ ok: true, …, note: 'Changes staged in the form. Awaiting merchant Save.' }`.
The repro test below passed: 2 passed.
- **failureScenario:** With the bulk page open, Sidekick calls ot_bulk_stage_filter with {country: "Germany"} (zod requires ISO alpha-2), or the page is not mounted when a stale registration fires. The handler promise rejects instead of returning `{staged:false,outcome:"invalid_for_kind"}`. Sidekick gets a generic tool failure and cannot tell the merchant what to change.
- **suggestedFix:** Return result objects, e.g. `{ staged: false, outcome: "invalid_input" | "not_on_page", … }`. Add `invalid_input` (and `staging_failed`) to the strict output enums of ot_bulk_stage_filter / ot_shipment_stage_action in catalog.ts, regenerate, and document the outcomes in the action instructions.md files.
- **reproduction:** tests/_review-shopify-docs/staging-handler-result.test.ts (ran: 2 passed; deleted afterwards):
import { describe, expect, it } from "vitest";
import { wrapStagingHandler } from "~/hooks/use-staging-tools";
describe("wrapStagingHandler", () => {
  it("invalid input rejects", async () => {
    const handler = wrapStagingHandler("ot_bulk_stage_filter", () => () => ({ staged: true, outcome: "staged", kind: "waybills.create", readyCount: null }));
    await expect(Promise.resolve(handler({ country: "Germany" }))).rejects.toThrow("invalid_input");
  });
  it("no handler rejects", async () => {
    const handler = wrapStagingHandler("ot_shipment_stage_action", () => undefined);
    await expect(Promise.resolve(handler({ action: "cancel" }))).rejects.toThrow("staging_failed");
  });
});

#### shopify-5. [minor/client_extensions] Ask Sidekick: the documented mobile "nothing was sent" rejection is shown as "may have been sent", and on the web the panel says "Sending…" until Sidekick finishes answering
- **files:** ["app/lib/app-bridge.client.ts", "app/components/ask-sidekick.tsx", "app/i18n/messages/sidekick.ts"]
- **description:** launchSidekick maps every error without the `sidekick.launch:` prefix to `uncertain`. The UI then says "Sending could not be confirmed — the question may have been sent. Check the Sidekick panel before asking again." The docs name one unprefixed mobile error that guarantees nothing was sent and say a retry is fine. Separately, on the web `launch` resolves only after Sidekick finishes answering. Our panel shows "Sending the question to Sidekick…" and disables every question button for the whole answer, which misstates the state. Both are UX inaccuracies; nothing is resent automatically, so the documented no-retry rule is respected.
- **evidence:** app/lib/app-bridge.client.ts:127-131 (`if (raw.startsWith(SIDEKICK_LAUNCH_ERROR_PREFIX)) … return { status: "uncertain" }`); app/components/ask-sidekick.tsx:185 `const busy = status.status === "sending"`, :201 `disabled={busy}`; app/i18n/messages/sidekick.ts:72 (uncertain text).
Docs: sidekick-api.md: "In the Shopify mobile app, `launch` rejects with `Sidekick could not take the launch in the Shopify mobile app, and nothing was sent.` when Sidekick refuses the prompt or can't take it … Shopify didn't send the prompt, so you can retry." and "In the Shopify admin on the web, `launch` resolves after Sidekick finishes answering. … Don't treat a resolved `launch` as 'Sidekick has answered', and don't time anything off it."
The repro test below passed: launchSidekick returned {status:"uncertain"} for the documented mobile message.
- **failureScenario:** In the Shopify iOS app, the merchant taps a question while our screen is not in front. launch rejects with the documented "…nothing was sent." message, and the app tells them the question may have been sent and to check before asking again, although Shopify guarantees nothing was sent. On the web, all question buttons stay disabled with "Sending…" for the full length of Sidekick's answer.
- **suggestedFix:** Treat the exact documented mobile message (or a `nothing was sent` suffix) as `refused`/retryable, with its own uk/en text. While the promise is pending on the web, show "Sidekick is answering in its panel…" instead of "Sending…".
- **reproduction:** tests/_review-shopify-docs/launch-mobile.test.ts (ran: 1 passed; deleted afterwards):
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchSidekick } from "~/lib/app-bridge.client";
afterEach(() => vi.unstubAllGlobals());
describe("launchSidekick mobile", () => { it("nothing-was-sent → uncertain", async () => {
  vi.stubGlobal("window", { shopify: { sidekick: { isEnabled: async () => true, launch: async () => { throw new Error("Sidekick could not take the launch in the Shopify mobile app, and nothing was sent."); } } } });
  expect(await launchSidekick("Which orders in ONE TUNNE Logistics have no waybill yet?")).toEqual({ status: "uncertain" });
}); });

### Перевірено без зауважень

- Fetched and read official docs (HTTP 200, 2026-12-02): apps/build/sidekick.md, build-app-data.md, build-app-actions.md, app-home sidekick-api / tools-api / intents-api, admin-extensions/latest (Configuration, App authentication, 64 KB), admin-extensions/2026-10/targets/app-tools, configure-app-extensions, app-configuration, admin-links, changelogs (full-page intent nav 2026-08-19, intents without tools 2026-09-28), and the GitHub catalogue Shopify/app-intent-types (README, application-shipment/invoice/packing-slip)
- shopify.app.toml: [sidekick] extensions_summary present (359 chars, well under 256 tokens; required per sidekick.md), scopes unchanged, webhooks api_version 2026-10, embedded=true, no use_legacy_install_flow (managed install default)
- ot-sidekick-data TOML matches the docs: api_version="2026-10", type ui_extension, name 24 chars (5–30 limit), description present (required, ~451 chars ≪ 256 tokens), targeting module/target admin.app.tools.data/tools/instructions; no uid (the docs say the CLI writes it; empty uid avoided)
- 3 admin_link TOMLs match the build-app-actions examples: target admin.app.intent.link, relative url, tools/instructions keys, [[extensions.targeting.intents]] type/action/schema; documents extension is intent-only (allowed since the 2026-09-28 changelog)
- Intent types application/shipment create+edit, application/packing-slip create, application/invoice create are all on the supported list (deploy won't reject the type); 4 of 5 intents
- Intent schemas: $schema intent.json; inputSchema has $ref to the canonical type schema plus sibling type/properties (required by the docs); no `required` anywhere (generator strips it); create intents have no `value`; the edit `value` has mapTo param + fieldName id matching the url placeholder {id}; filter fields use mapTo query_param + fieldName
- tools.json: array of {$schema tool.json, name, description, inputSchema}; 16 data + 2 action = 18 ≤ 20; names ≤ 26 chars (≤ 64); descriptions ≤ 507 chars (≤ 512); no duplicate names across extensions; `required` used only in tool schemas (allowed)
- `npm run sidekick:tools -- --check` → "Sidekick files are up to date (8 files)"; generator logic reviewed (withoutRequired, placeholder mapping, query keys)
- Data extension runtime: default export registers each tool with shopify.tools.register; relative fetch('/api/sidekick/tools/<name>') resolves against app_url and gets the Authorization ID token automatically (admin-extensions «App authentication»); bundle 1,169 bytes minified (≪ 64 KB); errors returned as objects
- Backend CORS per docs: Origin allowlist (https://extensions.shopifycdn.com or app origin) before authenticate.admin; the library's cors helper sets ACAO * and Allow-Headers Authorization, Content-Type (matches the extension's headers); OPTIONS 204 via respondToOptionsRequest
- Tool responses: every data tool output has a `results` array; page links use the documented `{url:'app://…'}` shape (no type/name/mimeType); resource_link has all 4 required fields with mimeType application/shipment matching the shipment intent type and a gid:// uri (needed for param GID stripping); size budget 8,000 chars ≪ 4,000 tokens ≈ 16,000 chars
- App Bridge: sidekick.isEnabled() checked first with .catch→false, launch only on click, {message} ≤ 5,500, `sidekick.launch:` prefix handling, no auto-retry; intents.request.value + subscribe + response.ok/closed; tools.register cleanup in useEffect; the hook never navigates; staging filter navigates on the same pathname only
- Ran npx vitest run tests/stage7/extensions tests/stage7/client tests/stage7/catalog-limits.test.ts → 9 files, 128 tests passed

## commands

### Нотатки

I left no changes in the repository: the scratch tests under tests/_review-cmddata/ were deleted and `git status` is clean. Their content is pasted in the findings. Logs are in <scratchpad>/review/data/ (budget.log, explore.log, scale.log).

How I checked: I compared tool output against the page loaders and services on the demo seed (PGlite in memory, with OT_DEMO_FINANCE_SEED=1 for the finance tools), ran budget-pg on local PostgreSQL, and ran a 3,000-order scale test on PostgreSQL.

Severity judgement calls:
- Finding 3 (production period) is rated important because a calendar-month question gets a 90-day, two-currency answer while the finance module has the period figure. The lead may treat it as minor, since the output does carry periodDays and the period.
- Finding 1 uses the same semantics as the stage-4 assistant tool find_orders. It is reported because stage 7 maps the owner's command 'orders without waybills' onto it, and owner test step 1 expects that list.

Smaller observations not filed as findings:
- There is no 'any delay' value for ot_orders_find.delay, so 'all delayed orders' takes four calls.
- ot_order_status.available.cancelWaybill ignores the carrier's cancelShipment capability, which the order card does check.
- ot_packing_queue oldestWaitingHours and urgent/high include packed orders, because the queue tab includes packed.
- ot_problems_summary `orders` excludes issues that have no order, while the page counts them as a group.

### Зауваження

#### commands-1. [important/endpoint_commands] ot_orders_find {noWaybill:true} also returns delivered and other already-shipped orders that have no waybill in the app
- **files:** ["app/modules/commands/queries/orders.server.ts", "extensions/ot-sidekick-data/instructions.md", "docs/stage7-design.md", "docs/stage7-testing.md"]
- **description:** The owner command 'orders without waybills' (design §5.2, instructions.md line 52, owner test step 1 in stage7-testing.md:187) is served by ot_orders_find with noWaybill=true. The filter at orders.server.ts:46 is only `not ACTIVE_WAYBILL_EXISTS and status <> 'cancelled'`. Some orders never had a waybill in the app and never need one:
- delivered orders in the demo sales history;
- orders imported from Shopify as already fulfilled. `initialStatus(…, "import")` in shopify-sync/mappers.ts:275 gives them status `handed_to_carrier` with no shipment row;
- orders marked 'shipped outside the app'.
All of these are counted and listed as 'without waybill'. The count disagrees with the pages the answer links to: the bulk page /bulk/waybills.create uses VALIDATABLE_STATUSES (paid, awaiting_review, needs_correction), and the packing tab 'needs_waybill' uses awaiting_review. The tool's `total` is inflated, and its rows mix new orders with old delivered ones.
- **evidence:** Repro test on the plain demo seed (PGlite, createTestEnv):
- Breakdown of the tool's set: [{"status":"delivered","n":18},{"status":"paid","n":13}].
- ot_orders_find {noWaybill:true} ROWS include ["#0995","delivered"], ["#0994","delivered"] … ["#0989","delivered"]: 7 of the 20 rows are delivered orders.
- After inserting one order like a history import (status handed_to_carrier, source shopify, no shipment): tool total 32; bulk page matched 13; packing needs_waybill 0. Links returned: [{"url":"app://app/orders"},{"url":"app://app/bulk/waybills.create"}].
- Demo with the finance seed: tool total 14 (13 paid + 1 delivered, #0991).
Code: orders.server.ts:46 `if (input.noWaybill === true) conds.push(sql`not ${ACTIVE_WAYBILL_EXISTS}`, sql`"orders"."status" <> 'cancelled'`)`.
- **failureScenario:** On the test store or the main store after importing Shopify history, the owner asks Sidekick 'Які замовлення без накладних?'. Sidekick answers with a total in the hundreds and lists delivered or handed-over orders as needing a waybill. Following the link, the bulk page shows a different, much smaller number. The owner either acts on the wrong list or stops trusting the answer.
- **suggestedFix:** Limit noWaybill=true to statuses where a waybill is still expected: the pre-handover statuses paid, awaiting_review, needs_correction, waybill_created, awaiting_picking and packed, or exactly VALIDATABLE_STATUSES ∪ PACKING_QUEUE_STATUSES. Shipped and final statuses (handed_to_carrier, in_transit, customs, delivered, delivery_problem, returned) never count. Keep the 'without active waybill' condition. Update the tool description, instructions.md and §5.2. Add a test that an imported handed_to_carrier order without a shipment is not listed, and that the count equals the bulk page `matched` for the same country and status filter.
- **reproduction:** // tests/_review-cmddata/repro.test.ts (deleted)
import { sql } from "drizzle-orm";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { createTestEnv } from "../helpers";
import { OWNER } from "../stage7/commands/helpers";
const env = await createTestEnv();
const run = async (name, input) => (await executeCommand(env.ctx(OWNER), { channel: "sidekick", name, input }, { journal: false })).output;
const before = await run("ot_orders_find", { noWaybill: true });
await env.handle.db.execute(sql`insert into "orders" ("source","order_number","status","currency","subtotal","total","ship_country_code","placed_at") values ('shopify','#0500','handed_to_carrier','EUR','10.00','12.00','DE', now() - interval '200 days')`);
const after = await run("ot_orders_find", { noWaybill: true });
expect(after.total).toBe(before.total + 1); // 32
const bulk = await computeBulkCandidates(env.ctx(OWNER), "waybills.create", {});
expect(after.total).toBeGreaterThan(bulk.matched); // 32 > 13

#### commands-2. [important/endpoint_commands] ot_bulk_candidates for orders.revalidate leaves out the 'still has problems' forecast that the bulk page shows
- **files:** ["app/modules/commands/queries/bulk-candidates.server.ts", "app/modules/commands/catalog.ts", "app/modules/bulk-operations/candidates.server.ts", "app/pages/bulk-operation.tsx", "extensions/ot-sidekick-data/instructions.md"]
- **description:** The owner asked for bulk operations that check addresses, items and customs and report ready vs problem counts before the single confirmation.

For 'paid' orders (not yet validated, which is the normal state in automation mode 'manual', and in the demo):
- ot_bulk_candidates(waybills.create) blocks all of them with blocked.status and does not validate them.
- ot_bulk_candidates(orders.revalidate) reports every order as `ready` and 0 blocked. Here 'ready' only means 'can be checked'.
- computeBulkCandidates does work out `forecast: {autoFix, stillBlocking}` for this kind, and the bulk page shows it (bulk-operation.tsx:442, 'Forecast: with automatic fixes — N; still with problems that need a person — M'). The projection in bulk-candidates.server.ts:62-76 drops it, and the catalog output schema has no field for it.
- ot_problems_summary also shows 0, because issues only exist after validation has run.

So Sidekick cannot tell how many of these orders have address or customs problems until a person confirms a write operation. The header comment of bulk-candidates.server.ts says Sidekick's numbers match the bulk page preview; this line of the page is the exception.
- **evidence:** Repro on the demo seed:
- REVALIDATE tool {"matched":13,"ready":13,"blocked":0,"keys":["kind","matched","ready","blocked","overLimit","sampleReadyOrderNumbers","blockedByReason","allowed","missingPermissions","parts","scanTruncated","results"]}
- Page preview: computeBulkCandidates(...).forecast = {"autoFix":12,"stillBlocking":6}
- waybills.create with status paid: blockedByReason [{"code":"blocked.status","count":13}]
- Explore run: ot_problems_summary {} → totalOpen 0 on the same data.
- **failureScenario:** The owner asks 'Створи накладні для всіх оплачених — скільки готові, скільки з проблемами?'. Sidekick replies that all 13 are blocked by status and that the data check finds 13 ready and 0 blocked. The owner confirms the check, and only afterwards does waybills.create show 6 orders blocked by validation. Before the confirmation, Sidekick gave a 'no problems' answer that does not match what the page itself shows.
- **suggestedFix:** Add `forecast: { autoFix, stillBlocking } | null` to the ot_bulk_candidates output schema (catalog.ts) and pass `set.forecast` through in loadBulkCandidates. Explain it in the tool description and instructions.md (revalidate: 'ready' = will be checked; stillBlocking = will still need a person). Add it to the parity test against computeBulkCandidates in tests/stage7/commands/queries.test.ts.
- **reproduction:** const tool = await run("ot_bulk_candidates", { kind: "orders.revalidate", filter: { status: ["paid"] } });
const page = await computeBulkCandidates(env.ctx(OWNER), "orders.revalidate", { status: ["paid"] });
expect("forecast" in tool).toBe(false);          // tool: ready 13, blocked 0
expect(page.forecast!.stillBlocking).toBeGreaterThan(0); // page: {autoFix:12, stillBlocking:6}

#### commands-3. [important/endpoint_commands] ot_finance_breakdown 'production' ignores `period` and does not return the finance module's period figure
- **files:** ["app/modules/commands/queries/finance.server.ts", "app/modules/commands/catalog.ts", "docs/stage7-design.md"]
- **description:** Design §5.2 covers 'Витрати на виробництво' (production spend) with ot_finance_breakdown (production). The owner's rule is that finance numbers come only from the finance module.

What the code does:
- For dimension 'production', finance.server.ts:131-147 calls loadProductionStats over a rolling 30/90/365-day window (default 90) and returns totals per batch currency, unconverted (e.g. EUR and UAH side by side).
- The `period` input is accepted by the schema (catalog.ts:1229) but silently ignored for this dimension.

The finance module already has 'production spend' for any period in the reporting currency: the P&L memo 'produced' (pnlFigures.produced, memo_produced). It is shown on the finance dashboard ('виготовлено на {produced}') and returned by the /finance/pnl loader. A calendar-month question therefore gets a 90-day answer in two currencies that matches no finance page.
- **evidence:** Explore run on the demo with the finance seed:
- PRODPERIOD thisMonth → {"periodDays":"90","period":{"from":"2026-09-04","to":"2026-12-02"},"totals":[{"currency":"EUR","amount":"31.50"},{"currency":"UAH","amount":"20695.00"}]}
- PRODPERIOD lastMonth → the same window and the same totals.
- /finance/pnl loader for 2026-11-01..2026-11-30: figures.produced = "8443.04" (UAH). For thisYear: "22117.89".
Code:
- finance.server.ts:100 `const period = input.period ?? "thisMonth";` is not used in `case "production"`.
- finance.server.ts:132 `const days = input.productionPeriod ?? "90";`.
- **failureScenario:** The owner asks 'Скільки витратили на виробництво в листопаді?'. Sidekick passes period lastMonth with dimension production and gets the last 90 days as two separate currency totals (20 695 UAH + 31.50 EUR). It reports or adds these as November's spend, while the finance page shows 8 443.04 UAH for November.
- **suggestedFix:** Take the production-spend figure from the finance module for the requested period: loadPnlRange(period, currency) → pnlFigures.produced, together with its state/completeness. The rolling unit statistics can be kept as a secondary block. At minimum, reject `period` for dimension 'production' with invalid_input so it is not silently ignored, and state in the output that the amounts are per batch currency and not converted.
- **reproduction:** const a = await run("ot_finance_breakdown", { dimension: "production", period: "thisMonth" });
const b = await run("ot_finance_breakdown", { dimension: "production", period: "lastMonth" });
expect(a.result.periodDays).toBe("90");
expect(a.result.period).toEqual(b.result.period); // passes: period is ignored

#### commands-4. [minor/endpoint_commands] No tool links to the Reports page (snapshots), although §5.2 lists that link for 'Фінансовий звіт'
- **files:** ["app/modules/commands/queries/finance.server.ts", "docs/stage7-design.md", "app/modules/knowledge-base/articles/uk.ts", "app/modules/knowledge-base/articles/en.ts"]
- **description:** docs/stage7-design.md:341 says 'Фінансовий звіт | ot_finance_summary (з compare) + ot_finance_attention + посилання на «Звіти» (знімки)'. No data tool and no help article returns /finance/reports. ot_finance_summary links only to /finance/pnl and ot_finance_attention only to /finance. The figures are covered; the owner just never gets a link to the reports or export page.
- **evidence:** `grep -rn "finance/reports" app/modules/commands app/modules/knowledge-base extensions/*/instructions.md` → no output.
- **failureScenario:** The owner asks Sidekick for the financial report for October (a closed month). They get the P&L summary and a /finance/pnl link, but no link to the saved snapshot or the export on /finance/reports.
- **suggestedFix:** In ot_finance_summary, add appLink('/finance/reports') (with the period, if the page accepts it), at least when snapshotMonths is not empty. Or correct §5.2.
- **reproduction:** 

#### commands-5. [minor/endpoint_commands] Answer links say 'same list' but drop most filters; analytics, partner and low-stock links show different data
- **files:** ["app/modules/commands/queries/orders.server.ts", "app/modules/commands/queries/finance.server.ts", "app/modules/commands/queries/warehouse.server.ts"]
- **description:** The tool descriptions and design §5.1 say each answer links to a page with the same content. In practice:
- ot_orders_find builds `/orders` with status only when exactly one is given, country, and problems=1 (orders.server.ts:103-105). delay, noWaybill, problemCode, dates, priority and multiple statuses are dropped, so the link shows a broader list.
- top_products / top_countries link to /analytics without tab=products / tab=countries.
- The partners link has no period.
- ot_stock mode 'low' returns items that are low, out, oversold or negative, but links to /warehouse?status=low, which shows only 'low'.
- **evidence:** Explore run, ot_orders_find {noWaybill:true} results: [{"url":"app://app/orders"},{"url":"app://app/bulk/waybills.create"}] (the /orders link is unfiltered). top_products link: app://app/analytics?period=custom&from=2026-01-01&to=2026-12-02&currency=UAH (no tab).
- **failureScenario:** Sidekick lists 5 delayed orders and offers the link. The owner opens /orders and sees every order, not the 5.
- **suggestedFix:** Where the page cannot filter, say so in the description, or link to the bulk page or problems page that does filter. Add tab=products/countries to the analytics link and the period to the partners link.
- **reproduction:** 

#### commands-6. [minor/endpoint_commands] Help articles name UI labels and buttons that do not exist
- **files:** ["app/modules/knowledge-base/articles/uk.ts", "app/modules/knowledge-base/articles/en.ts"]
- **description:** Labels in the articles that differ from the app:
- uk: «На перевірці» (create-waybill, order-statuses). The UI status is «Очікує перевірки» (common.ts:35).
- uk: «Прочитати з Shopify ще раз» (shopify-resync). The real button is «Прочитати замовлення з Shopify ще раз», and it appears only in the 'Shopify lines pending' banner (order-detail.tsx:1279). The order card has no general one-order resync button.
- uk: «Замовлення змінено в Shopify». The UI title is «Дані замовлення змінено в Shopify».
- en: the same pattern for 'Read from Shopify again' and 'Order changed in Shopify'.
Also, the query 'скільки заробили' returns only the bulk-waybills article, because 'скільки' prefix-matches its summary. M7-27 says the texts are not yet approved; this item is specifically about labels that do not match the UI.
- **evidence:** A script checking the quoted «…» / '…' phrases in the articles against app/i18n/messages reported MISSING for: 'На перевірці', 'Прочитати з Shopify ще раз', 'Замовлення змінено в Shopify', 'Read from Shopify again', 'Order changed in Shopify'. Explore run: HELP скільки заробили → [["bulk-waybills","uk"]].
- **failureScenario:** Through ot_help, a staff member is told to press «Прочитати з Shopify ще раз» on the order card. That button exists only when Shopify lines are pending.
- **suggestedFix:** Use the exact UI labels. Describe resync for one order as the bulk page with an order filter. Add a test that every quoted label in the articles exists in i18n.
- **reproduction:** 

#### commands-7. [minor/endpoint_commands] Order numbers like '#1850-A' do not survive the round trip through bulk links
- **files:** ["app/modules/commands/catalog.ts", "app/modules/commands/queries/order-status.server.ts"]
- **description:** bulkFilterToQuery (catalog.ts:245) and the create-waybill link in ot_order_status (order-status.server.ts:97) strip '#' from every number. bulkFilterFromQuery adds '#' back only for all-digit numbers, so '#1850-A' comes back as '1850-A' and matches no order. The tool's own count, which uses normalizeOrderNumber('#1850-A'), therefore differs from what the linked bulk page shows. This only matters if the store uses a '#' prefix together with a non-digit suffix.
- **evidence:** ROUNDTRIP orders=1850-A → {"ok":true,"filter":{"orderNumbers":["1850-A"]}}
- **failureScenario:** The store's order names have a suffix (#1850-A). Sidekick reports 1 ready order; the bulk page it links to shows 0 matched.
- **suggestedFix:** Keep '#' in the query value (URL-encoded as %23), or strip it only from all-digit numbers.
- **reproduction:** expect(bulkFilterFromQuery(new URLSearchParams(bulkFilterToQuery({ orderNumbers: ["#1850-A"] }))).filter.orderNumbers).toEqual(["1850-A"]);

### Перевірено без зауважень

- Query budgets on PostgreSQL 16 (budget-pg.test.ts: 17/17 pass; demo + 500 fictional orders). Maximum 59 queries in about 44 ms (ot_finance_attention); every tool is within its catalog budget and the 80 ceiling. ot_packing_queue uses exactly 10 of 10.
- 1 s timeout: ot_bulk_candidates with 1,558 matched orders on PostgreSQL takes 106–168 ms (validation about 0.1 ms per order). ot_orders_find over 3,000 extra orders takes 145 ms.
- ot_orders_find status totals match the /orders loader (paid 13/13, awaiting_review 0/0, delivered 19/19). Kyiv dates via businessDate. '1850' → '#1850' normalisation works.
- ot_packing_queue tab counts equal the /picking loader counts. ot_stock summary, low and materials match the warehouse commands and the /warehouse?status=low total.
- ot_problems_summary: totals, orders and category facets use the same rules as queryProblems.
- ot_finance_summary passes runFinanceCommand data through unchanged; turnover, netRevenue, refunds, profitFact, profitForecast and coverage equal the /finance/pnl loader figures for thisMonth, lastMonth and thisYear. profitLabel is net_profit only for the closed month 2026-10 (snapshotMonths ['2026-10-01']). Missing values stay null; fact and forecast are separate fields.
- requireFinance runs first in the dispatcher and in every finance handler; runFinanceCommand audits with via 'sidekick'.
- ot_finance_order and ot_finance_attention pass stage-6 command output through unchanged. Breakdown top_products, top_countries, partners and shipping come from finance commands with their states.
- ot_order_status: codes and field names only. available.* follows permissions and isReissuable. The shipment resource_link is emitted only for an active waybill.
- Reissue and cancel through the shipment_edit page: the route /app/sidekick/shipment/:id exists, and its action is order-detail's action with the same server checks. A scratch test as owner ran reissueWaybill (ok, new active shipment), then cancelWaybill on the new shipment from the old id's page (ok). Both shipments ended up cancelled.
- ot_bulk_candidates ready/blocked/matched equal computeBulkCandidates. documents.print parts match planDocumentParts. For waybills.create, paid orders get a link to orders.revalidate. Country DE and status filters carry into the link.
- ot_form_link: receive_stock / mark_defective links ?op=&qty= match parseItemFormPrefill and the warehouse-item Disclosure defaultOpen. production_batch uses productionPrefill. Form permissions equal the page permissions. Nothing is written.
- ot_shipments_overview groups match DELAY_THRESHOLD_HOURS and isDeletedAtCarrier. ot_production_status default statuses = ACTIVE_BATCH_STATUSES = the page's 'active' tab.
- Owner command coverage (§5.2), checked in code:
- create one waybill / for paid orders / for DE → ot_order_status link or ot_bulk_candidates, then /bulk/waybills.create;
- reissue and cancel → resource_link, shipment_edit, confirmed on the page;
- print labels and invoices → documents.print;
- shipment statuses → ot_shipments_overview plus bulk refresh;
- search, problems, suggestions, edit → ot_orders_find / ot_order_status / ot_problems_summary plus links to the order card;
- bulk fix → orders.revalidate; resync → orders.resync;
- stock, reservations, materials, batches, recommendations → ot_stock / ot_production_status / ot_restock_recommendations;
- operations → ot_form_link;
- finance → summary / order / breakdown / attention;
- help → ot_help.
Gaps are listed in the findings.

## ux

### Нотатки

Method: I started a private demo from a copy of build/ at HEAD (0d2b98f + docs-only a0554b3) on port 3957 with its own data dir and drove it with Playwright (chromium, deviceScaleFactor 1). Roles and language were switched through /preferences, as in scripts/e2e-stage7.mjs, after one demo reset. Screenshots for my own inspection are in <scratchpad>/review/ux/shots/. The server has been stopped and the scratch app copy and demo data deleted. The temporary tests/_review-ux/ folder (latest-op.test.ts, pasted in finding 1, and a key-parity test) has been deleted. I did not touch git state, the real store, Render or Nova Post.

Not checked in a browser: /app/sidekick/shipment/:id and the embedded Sidekick banner and «Запитати Sidekick» (they need App Bridge). I reviewed their code and ran tests/stage7/client instead. Section 2 of the guide (the test store) can only be checked as text against the UI labels.

Findings 1 and 2 are the main UX risks on the bulk path. Finding 1 also makes the known M7-14 worse than described: the automatic previews take over the 'latest operation' answer, and the link given for one leads to a page where nothing can be done.

### Зауваження

#### ux-1. [important/bulk] Sidekick's 'latest bulk operation' answer returns the preview created just by opening a bulk page, and its link leads to a dead end with no confirm button
- **files:** ["app/modules/bulk-operations/status.server.ts", "app/modules/commands/queries/operation-status.server.ts", "app/pages/bulk-operation.tsx", "app/i18n/messages/sidekick.ts", "app/components/ask-sidekick.tsx"]
- **description:** `findOperation` (status.server.ts:31-50) picks the newest row by created_at with no status filter, so it can return a `previewed` row. ConfirmPanel creates one of those automatically every time a background-kind bulk page with ≥1 ready order is opened (bulk-operation.tsx:369-372; M7-14 lists this only as extra rows). So `ot_operation_status` with no id usually answers with that unconfirmed preview, not the operation the user actually ran. On /bulk/* and /operations/* the 'Ask Sidekick' button offers exactly this question (ask-sidekick.tsx:89-90 → section 'bulk'; sidekick.ts:44 «Який прогрес останньої масової операції в ONE TUNNE Logistics?»), while the user is on the page that just created the preview. The link in the answer is `/bulk/<kind>?operation=<previewId>` (operation-status.server.ts:19). The loader accepts any visible operation of that kind, previews included (bulk-operation.tsx:106-109), which sets progressId. That makes canPreview false (line 364), and ConfirmPanel then shows only InlineProgress (line 374). The page shows a 'progress' card «Перевірено, чекає підтвердження / Очікують 6» with no confirm button and no «Перевірити ще раз». The user cannot act until they remove `?operation=` from the address by hand.
- **evidence:** Reproduction (PGlite, run, passed): after a waybills.create operation finished (`waybills op: completed { done: 7 }`), one previewBulkOperation(orders.revalidate) call (= opening the page) made loadOperationStatus(ctx, {}) return `latest: orders.revalidate previewed itemCount 6`. Demo (Playwright, owner): opened /demo/bulk/orders.revalidate and read the preview id 71be4610-… from the hidden form. Then /demo/bulk/orders.revalidate?operation=71be4610-… showed «Прогрес операції … Перевірено, чекає підтвердження … Очікують 6». Button counts: «Перевірити замовлення» = 0, «Перевірити ще раз» = 0. /demo/operations/<same id> shows «Запустив: Власник» and a «Скасувати необроблені» button for an operation that never started.
- **failureScenario:** The owner runs 'Створити накладні (40)', then opens /app/bulk/orders.revalidate, presses «Запитати Sidekick» → «Який прогрес останньої масової операції…?». Sidekick reports a re-check 'awaiting confirmation' with N pending orders instead of the finished waybill run. The owner follows the link and lands on a progress card with no way to confirm or re-check.
- **suggestedFix:** When no operationId is given, have findOperation skip `previewed`/`expired` rows, falling back to them only if nothing else exists, or order confirmed operations first. In the bulk-page loader, accept `?operation=` only for queued/running/finished operations. For a previewed one, ignore it (or show it as the confirm panel). Also hide «Скасувати необроблені» and «Запустив» wording for previews on /operations/:id.
- **reproduction:** tests/_review-ux/latest-op.test.ts (deleted after the run):
```ts
import { afterAll, beforeAll, expect, it } from "vitest";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { loadOperationStatus } from "~/modules/commands/queries/operation-status.server";
import type { TestEnv } from "../helpers";
import { DEMO_OWNER, FAR_DEADLINE, openBulkEnv, validatePaidOrders } from "../stage7/bulk/helpers";
let env: TestEnv;
beforeAll(async () => { env = await openBulkEnv(); });
afterAll(async () => { await env?.close(); });
it("latest op = auto preview", async () => {
  const ctx = env.ctx(DEMO_OWNER);
  await validatePaidOrders(env);
  const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
  const c = await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: p.version!, expectedKind: "waybills.create" });
  expect(c.ok).toBe(true);
  await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
  await new Promise((r) => setTimeout(r, 5));
  await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} }); // = opening the page
  const out = await loadOperationStatus(ctx, {} as never);
  expect(out.operation?.status).toBe("previewed"); // passes: completed waybills op is not returned
});
```
Demo: open /demo/bulk/orders.revalidate, copy input[name=operationId], open /demo/bulk/orders.revalidate?operation=<id> → no confirm and no re-check button.

#### ux-2. [important/bulk] The confirm panel says «exactly this list (N)», but the page shows only 10 sample numbers of the ready list and offers no way to exclude an order
- **files:** ["app/pages/bulk-operation.tsx", "app/modules/commands/limits.ts", "app/i18n/messages/bulk-operations.ts"]
- **description:** The owner asked for one confirmation of a concrete list for tens to hundreds of orders. The page shows ready orders only as `sampleReady` = the first RESPONSE_LIST_LIMITS.sampleOrderNumbers (10) numbers (bulk-operation.tsx:133, 441; limits.ts:117). Problem orders, by contrast, are listed in full up to 200. The confirm text still says «Підтверджується саме цей список ({count})» (bulk-operations.ts:71), and the Sidekick banner says «Перевірте список і підтвердьте тут» (line 181). Manual exclusions exist (`?exclude=`, shown as «Виключено вручну»), but the only way to add one is the Sidekick staging tool or editing the URL. The page has no per-order 'exclude' control. A human confirming 'Створити накладні (120)' therefore cannot see 110 of the 120 orders and cannot remove one they disagree with.
- **evidence:** Demo, clean data, owner, /demo/bulk/orders.revalidate: «Готові 13 … Приклади готових: #1013, #1012, #1011, #1010, #1009, #1008, #1007, #1006, #1005, #1004 … Підтверджується саме цей список (13) … Перевірити замовлення (13)». #1003, #1002 and #1001 are never shown before confirming. Only after confirming does /demo/operations/<id> list all 13. No exclude control exists in the DOM; ?exclude=1004,1005 works only via the URL («Виключено вручну: #1004, #1005», «Знайдено замовлень 4»).
- **failureScenario:** Sidekick opens /app/bulk/waybills.create?country=DE with 87 ready orders. The owner sees 10 numbers and a button «Створити накладні (87)». They cannot check whether a specific order (e.g. one a customer asked to hold) is included or take it out, short of editing the URL.
- **suggestedFix:** Show the full ready list (≤ 500) in a collapsible DataTable, using the same card layout on phones, with a per-row «Не включати» link that adds the number to ?exclude= (GET navigation; the preview is re-created). Keep the samples line as a summary.
- **reproduction:** Reset demo → open /demo/bulk/orders.revalidate → compare «Приклади готових» (10 numbers) with the button «Перевірити замовлення (13)».

#### ux-3. [important/docs] Owner test guide step 2.6 #9 names a button that does not exist («Скасувати накладну»); the order card next to it has «Скасувати замовлення»
- **files:** ["docs/stage7-testing.md", "app/pages/sidekick-shipment.tsx", "app/i18n/messages/order-stage4.ts"]
- **description:** docs/stage7-testing.md:195 says Sidekick «лише підсвічує кнопку «Скасувати накладну» («Показати кнопку»)». The stage action `cancel` targets the form with intent `cancelWaybill` (use-staging-tools.ts:236), whose button reads «Скасувати й виправити дані» (sidekick-shipment.tsx:102 → order-stage4.ts:30 'order.correct.button'). The key 'order.waybill.cancel.button' («Скасувати накладну») is not rendered on the card. The same card also shows «Скасувати замовлення» (cancel the ORDER), so an owner looking for a button with 'Скасувати' in its name, as the guide says, may press the wrong destructive one. The panel text itself does name the right button, which partly mitigates this.
- **evidence:** Demo order card for an order with a waybill (/demo/orders/118a7742-…): buttons = «Призупинити автоматизацію», «Скасувати замовлення», «Передано перевізнику», «Етикетка (маркування)», «Переоформити накладну», «Скасувати й виправити дані», … Form intents: cancelOrder → «Скасувати замовлення», cancelWaybill → «Скасувати й виправити дані». No «Скасувати накладну» button exists.
- **failureScenario:** On the test store the owner asks «Скасуй накладну замовлення #…» and looks for «Скасувати накладну» as the guide says. They do not find it, report a false failure, or press «Скасувати замовлення» instead.
- **suggestedFix:** In docs/stage7-testing.md:195 (and 2.12) write: Sidekick highlights the button «Скасувати й виправити дані» (the panel says «Sidekick пропонує: «Скасувати накладну». … натисніть кнопку «Скасувати й виправити дані»»); do NOT press «Скасувати замовлення».
- **reproduction:** Demo: open any order with status «Накладна створена» and list the buttons; compare with docs/stage7-testing.md line 195.

#### ux-4. [minor/bulk] Print part labels «Частина N: #first – #last» show a misleading number range, because parts are in queue order
- **files:** ["app/modules/bulk-operations/documents.server.ts", "app/pages/bulk-operation.tsx"]
- **description:** Parts are cut in packing-queue order (priority ↓, date ↑). The label shows the first and last order of the chunk as if it were a number range (documents.server.ts:22-24, 71-77; label bulkOp.docs.part). With several parts, the ranges overlap or run backwards, and orders outside the shown range sit inside the part.
- **evidence:** Demo after the guide's 1.3: /demo/bulk/documents.print → «Частина 1: #0998 – #1001 (8)». The part actually contains #0998, #1012, #1011, #1009, #1007, #1003, #1002, #1001 (print page shows «Друк: замовлень 8»).
- **failureScenario:** A packer checks whether #1012 is in part 1, reads '#0998 – #1001', and concludes it is not, so they reprint or skip it.
- **suggestedFix:** Label parts by index and count (or list the numbers in a Disclosure), or sort each part by order number for the label.
- **reproduction:** Reset demo → steps 1.2–1.3 of the guide → open /demo/bulk/documents.print.

#### ux-5. [minor/bulk] A refused confirmation banner stays on screen after «Перевірити ще раз» produced a fresh, valid preview; a repeat click on an expired preview reports «вже підтверджено або скасовано»
- **files:** ["app/pages/bulk-operation.tsx"]
- **description:** `confirmError` is taken from `confirmFetcher.data` (bulk-operation.tsx:379, 385) and is never cleared by a new preview. After any refusal (expired, stale, digest_mismatch), the red banner stays above the new confirm button. If the user clicks the old button again after 'expired', the CAS has already moved the row to expired, so the answer is not_previewed: «Цю перевірку вже підтверджено або скасовано» (wrong cause).
- **evidence:** Playwright, owner, /demo/bulk/orders.revalidate?orders=1006: I changed the hidden idsSha256, clicked confirm, and got «Список не збігається з перевіреним. Перевірте ще раз.». After clicking «Перевірити ще раз», the banners were still [«Список не збігається з перевіреним. Перевірте ще раз.»] above the new preview («Відбиток списку: 02b9ce59a5ad», «Перевірити замовлення (1)»).
- **failureScenario:** The page is left open for more than 15 minutes, then «Створити накладні» → «Перевірка застаріла». The user presses «Перевірити ще раз» and still sees the red error, so they think the re-check failed.
- **suggestedFix:** Clear or ignore confirmError once previewFetcher returns a newer preview (compare operationId), and/or auto-re-preview after an expired/stale refusal.
- **reproduction:** See evidence (Playwright: set input[name=idsSha256] to 64 zeros, click confirm, then «Перевірити ще раз»).

#### ux-6. [minor/bulk] Wording and empty states on the bulk and progress pages are confusing for a non-programmer
- **files:** ["app/i18n/messages/bulk-operations.ts", "app/pages/operation-status.tsx", "app/pages/bulk-operation.tsx"]
- **description:** (a) With 0 orders found, the page says «Готових замовлень немає — підтверджувати нічого. Причини — нижче.» (bulk-operations.ts:55/243), but nothing is below; orders.revalidate also shows «Прогноз: … — 0; … — 0». (b) On the progress page, the results card (Виконано/Пропущено/Помилки) is titled «Перевірка» because it reuses bulkOp.summary.title (operation-status.tsx:116). (c) `completed_with_errors` is labelled «Завершено з пропусками» / «Completed with skips» even when items FAILED (design §7.2), and the inline badge uses the same 'info' tone for completed_with_errors and cancelled as for running (bulk-operation.tsx:326). (d) For orders.revalidate the page shows «Готові 6 / Проблемні (буде пропущено) 0» together with «лишаться з проблемами, що потребують людини, — 6». (e) «Відбиток списку: 5871c52457dd» is a technical hash with no explanation. (f) The progress page's «До масової дії» link drops ?exclude= (operation-status.tsx:40), so going back re-previews with the excluded orders included again.
- **evidence:** EN demo: /demo/bulk/orders.revalidate?exclude=1004,1005&priority=urgent&delay=waiting_waybill&from=2026-01-01 → «Orders found 0 … Forecast: … 0 … 0. No ready orders — nothing to confirm. The reasons are below.» with nothing below. /demo/operations/ddecf193-… → card «Перевірка: Виконано 7 …». UK 320 px screenshot of the revalidate page shows «Готові 6 / Проблемні 0 … лишаться з проблемами … — 6».
- **failureScenario:** The owner reads «Причини — нижче», finds nothing, and assumes the page is broken. After a run with carrier failures, the headline says only 'skips'.
- **suggestedFix:** Add a separate «За цим фільтром замовлень не знайдено» state; title the progress card «Результат»; use «Завершено з помилками/пропусками» when failed > 0 and a warning tone; rename «Готові» for revalidate to «Буде перевірено»; explain or hide the digest; keep ?exclude= in the back link.
- **reproduction:** Open the URLs listed in evidence on the demo.

#### ux-7. [minor/shared] The Orders page now has two different 'bulk' blocks with near-identical buttons; the new filter-based buttons ignore selected rows
- **files:** ["app/pages/orders.tsx", "app/components/bulk-entry-links.tsx", "app/i18n/messages/orders.ts"]
- **description:** Stage 7 puts «Масові дії: Створити накладні · Перевірити дані · Прочитати з Shopify» (filter-based, opens /bulk/<kind>) directly above the pre-existing selection block «Вибрано: 0 … Перевірити дані вибраних · Створити тестові накладні» (orders.ts:37-41). On a 320 px phone they sit one under the other. A user who ticks rows and presses the top «Перевірити дані» gets a bulk page for the whole status set, not the selected orders. The list shown before confirming limits the harm.
- **evidence:** Screenshot staff 320 px /demo/orders?status=needs_correction: «Масові дії [Створити накладні] [Перевірити дані] [Прочитати з Shopify] з поточним фільтром», then the card «Вибрано: 0 … [Перевірити дані вибраних] [Створити тестові накладні]».
- **failureScenario:** Staff selects 3 orders, presses «Перевірити дані» (top), and gets a page re-checking all 6 needs-correction orders.
- **suggestedFix:** Rename the group (e.g. «Масові дії за фільтром») and/or add a one-line hint «для всіх замовлень за фільтром, не лише вибраних», or move it below the selection card.
- **reproduction:** Demo → Замовлення at 320 px.

#### ux-8. [minor/endpoint_commands] Help articles (ot_help) use a status name that does not exist and do not name the real cancel button
- **files:** ["app/modules/knowledge-base/articles/uk.ts"]
- **description:** The uk 'create waybill' article says «Накладну створюють для замовлення зі статусом «На перевірці»» (uk.ts:15). The UI status is «Очікує перевірки» (common.ts:35); the en article correctly says 'Awaiting review'. The cancel article (uk.ts:43) never names the button to press («Скасувати й виправити дані»), although guide question 6 «Як скасувати накладну?» relies on this article. The resync article quotes «Прочитати з Shopify ще раз» while the button is «Прочитати замовлення з Shopify ще раз» and appears only in a warning banner.
- **evidence:** grep: knowledge-base/articles/uk.ts:15 «На перевірці»; i18n status.awaiting_review = «Очікує перевірки»; order-stage4.ts:80 'order.shopifyLines.resyncButton' = «Прочитати замовлення з Shopify ще раз».
- **failureScenario:** Sidekick relays the article and staff search the Orders tabs for «На перевірці», which does not exist.
- **suggestedFix:** Use the exact UI labels in uk/en articles (status «Очікує перевірки», button «Скасувати й виправити дані»).
- **reproduction:** 

#### ux-9. [minor/docs] Small inaccuracies in the owner guide (staff refusal text, carrier message wording)
- **files:** ["docs/stage7-testing.md"]
- **description:** (a) Step 1.7 (line 93) says a staff member cancelling the owner's check gets «Цю перевірку створив інший користувач». cancelBulkOperation returns `not_found` for another actor's operation (operations.server.ts:360 → 'error.notFound'), and the UI offers staff no way to try either action. (b) Sections 0, 2.6 #7 and 4 (lines 15, 193, 292) quote «перевізник не налаштований». The page actually shows the reason «Перевізник не створює накладних у цьому середовищі» and the banner «Перевізник у цьому середовищі не створює накладних … Підтвердження недоступне.» (candidates check carrier_not_configured before status).
- **evidence:** operations.server.ts:360 `if (!op || (op.actorId !== ctx.actor.id && ctx.actor.role !== "owner")) return { ok: false, reason: "not_found" }`; bulk-operations.ts:59-60 and 139.
- **failureScenario:** The owner compares the literal quoted texts and reports mismatches as failures.
- **suggestedFix:** Quote the real texts and mark 1.7's refusal as checked by automated tests only.
- **reproduction:** 

### Перевірено без зауважень

- Private demo (build at HEAD, port 3957), owner PC uk: guide steps 1.1–1.6 match the UI literally: 13 found/0 ready/«Статус не підходить…» + revalidate hint; «Перевірити замовлення (13)» → «Завершено з пропусками» 7+6=13; progress page lists 13; «Створити накладні (7)» → «Завершено», 7 created; ?orders=1001,1002,1003 → «Уже є активна накладна», no button; documents.print parts; ?intent=invoice_create checks only Інвойси; packing_slip_create → packing+labels; JSON intent parsed
- Waybills page after the run: exactly one active waybill for each of the 7 orders (no duplicates)
- Labels «Завантажити PDF» in demo downloads the sample PDF, banner «Відкрито PDF з етикетками: 8. Пропущено: 0.»; «Відкрити для друку» opens /demo/picking/print with 8 orders
- «Масові дії» buttons on Замовлення/Проблеми/Накладні/Комплектація: correct hrefs; status/country/category/priority/tab filters carried with «з поточним фільтром»; search, the «З проблемами» tab, resolved tab and needs_waybill tab drop the filter as designed
- Staff: bulk pages open, the owner's /demo/operations/<id> → 404, own operation flow at 320 px (tap) completes and its progress page opens; busy banner hides the link for other users' operations (activeOperationForKind)
- Phones 320/375/390 (owner and staff) and EN 1280/320: no horizontal overflow on all 5 bulk kinds, the operation page, orders/problems/waybills/picking; no raw i18n keys; no console/hydration errors (only the expected 404 resource error for the staff-forbidden op); EN pages have no Ukrainian UI text (only demo product names)
- Undersized tap targets are limited to order-number links in table/card cells (45×17), the same pattern as existing pages; buttons ≥ 24 px
- i18n: bulk-operations and sidekick modules have uk/en key parity; every BULK_RESULT_CODE, bulk status, item status and page kind has a title/subtitle/entry label (checked with a temporary vitest)
- AskSidekick: not rendered in /demo SSR (no data-sidekick markup on /demo, /demo/orders, /demo/bulk/*); /demo/sidekick/shipment/* → 404; component renders nothing on the server or before isEnabled(); finance questions → general for staff
- sidekick-shipment page code: stage tool only highlights/focuses (no click), forms post to the same path through order-detail's action with its permission checks; tests/stage7/client 83/83 pass
- Invalid filter (?status=bogus) shows «Фільтр у посиланні недійсний…» instead of all orders
