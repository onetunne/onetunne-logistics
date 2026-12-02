# Фінальний огляд етапу 7 — перевірка важливих зауважень (verify)

8 важливих (критичних не було), по одному суперникові на кожне: 5 підтверджено (відтворено тестом), 3 понижено.

## Перевірка 1: real=True, severity=important, area=bulk, reproduced=True
**reasoning:**

I reproduced this on PGlite with fresh demo data at HEAD a0554b3. The only commit after 0d2b98f changes docs, so the code is the same.

How the code behaves:
- `computeBulkCandidates` (`candidates.server.ts:175`) applies the kind's default status scope only when `filterHasExplicitScope` is false. Any `status` filter turns that scope off.
- For `waybills.create`, `precheck` blocks every order whose status is not `awaiting_review` (line 206).
- `loadBulkCandidates` (`bulk-candidates.server.ts:55-61`) builds both links from the same filter: `bulkPagePath(kind, filter)` and `bulkPagePath("orders.revalidate", filter)`. The page does the same: `revalidateHref` at `bulk-operation.tsx:427` uses `data.filterQuery`.
- Nothing in `bulk-operation.tsx` or `operation-status.tsx` links from a finished `orders.revalidate` back to `waybills.create`.

Why `paid` is a normal state in production:
- The default automation mode is `manual` (`settings/schema.ts:383`).
- `processPaidOrder` returns without validating when the mode is `manual`, so new Shopify orders stay `paid`.

Trace (repro test output):
- STEP1: `ot_bulk_candidates(waybills.create, {status:["paid"]})` gives matched 13, ready 0, blocked 13. Links: `app://app/bulk/waybills.create?status=paid` and `app://app/bulk/orders.revalidate?status=paid`.
- I then ran preview, confirm and process for `orders.revalidate` with the filter parsed from that link.
- STEP2: the waybills link filter `{status:["paid"]}` gives matched 0, ready 0. With no status filter, 7 orders are ready.
- Asking `ot_bulk_candidates` again with `status:["paid"]` also gives matched 0 and only one link, with no revalidate hint. So repeating the owner's command through Sidekick also ends at "nothing found".

This is not an accepted limitation:
- Design §5.1 and §18 S7-0 item 7 only say that paid orders are blocked and the person is pointed to `orders.revalidate`.
- §5.2 maps "Накладні … для оплачених" to `ot_bulk_candidates` with filter country/status. That is exactly this path.
- `docs/stage7-testing.md` 1.1–1.3 only tests the no-filter URLs, which work. Section 1.11 shows the Orders page buttons carry `status=paid`, so the same dead end also happens without Sidekick.
- No M7-xx item covers it.

Severity is important, not critical:
- It is not a security or data issue. No duplicate waybills and no data loss.
- But one of the owner's explicitly listed stage-7 commands ("create waybills for all paid orders") gives a wrong, actionable result: 0 orders after the re-check Sidekick suggested, while 7 are ready.
- The person can recover only by finding `/bulk/waybills.create` without the filter on their own.

Area: the fix belongs in the bulk-candidates links, the bulk page links, and the extension instructions and catalog text.

**reproductionTest:**

// tests/_review-verify-6/paid-flow.test.ts (deleted after the run; PGlite; fails: expected +0 to be 7)
import { afterAll, beforeAll, expect, it } from "vitest";
import { bulkFilterFromQuery } from "~/modules/commands/catalog";
import { loadBulkCandidates } from "~/modules/commands/queries/bulk-candidates.server";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import type { TestEnv } from "../helpers";
import { DEMO_OWNER, FAR_DEADLINE, openBulkEnv } from "../stage7/bulk/helpers";

let env: TestEnv;
beforeAll(async () => { env = await openBulkEnv(); }, 120_000);
afterAll(async () => { await env.close(); });

const params = (url: string) => new URL(url.replace("app://app", "http://x")).searchParams;

it("waybill link for 'paid orders' leads somewhere after the suggested re-check", async () => {
  const ctx = env.ctx(DEMO_OWNER);
  const first = await loadBulkCandidates(ctx, { kind: "waybills.create", filter: { status: ["paid"] } } as never);
  const urls = first.results.map((r) => ("url" in r ? r.url : ""));
  // STEP1 {"matched":13,"ready":0,"blocked":13,"urls":["app://app/bulk/waybills.create?status=paid","app://app/bulk/orders.revalidate?status=paid"]}
  expect(first.ready).toBe(0);
  const revalidateUrl = urls.find((u) => u.includes("orders.revalidate"))!;
  const waybillUrl = urls.find((u) => u.includes("waybills.create"))!;
  expect(revalidateUrl).toContain("status=paid");
  expect(waybillUrl).toContain("status=paid");

  const rq = bulkFilterFromQuery(params(revalidateUrl));
  if (!rq.ok) throw new Error("bad filter");
  const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: rq.filter });
  await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 } as never);
  await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });

  const wq = bulkFilterFromQuery(params(waybillUrl));
  if (!wq.ok) throw new Error("bad filter");
  const viaLink = await computeBulkCandidates(ctx, "waybills.create", wq.filter);
  const noStatus = await computeBulkCandidates(ctx, "waybills.create", {});
  // STEP2 {"filter":{"status":["paid"]},"linkMatched":0,"linkReady":0,"noStatusReady":7,"againMatched":0,"againReady":0,"againLinks":1}
  expect(noStatus.ready.length).toBeGreaterThan(0);
  // Expected: the link Sidekick gave for "paid orders" leads to the ready orders after the re-check.
  expect(viaLink.ready.length).toBe(noStatus.ready.length); // FAILS: 0 vs 7
}, 180_000);

**fixPlan:**

Keep the explicit-filter semantics of `computeBulkCandidates`. The preview, the ids hash and the Sidekick numbers must stay equal. Fix only the links and the guidance.

1. `app/modules/commands/queries/bulk-candidates.server.ts`
   - Add a helper `waybillScopeFilter(filter)`. When `filter.status` contains only pre-waybill statuses (`VALIDATABLE_STATUSES`: paid / awaiting_review / needs_correction), return the filter without `status`. Keep country, dates, priority, delay, problemCategory and orderNumbers.
   - Use this filter for the `waybills.create` page link. That page then uses the default scope, which already covers paid / awaiting_review / needs_correction.
   - The `orders.revalidate` link may keep `status`, because it re-checks exactly those orders.

2. `app/pages/bulk-operation.tsx`
   - When an `orders.revalidate` operation reaches a terminal state (and in its `DryRunSummary`), show a link "Створити накладні" / "Create waybills" to `/bulk/waybills.create` with the same filter minus pre-waybill statuses.
   - Add i18n keys to `app/i18n/messages/bulk-operations.ts` (uk and en).

3. Guidance for Sidekick
   - `extensions/ot-sidekick-data/instructions.md` (item 1) and the `ot_bulk_candidates` / filter.status description in `app/modules/commands/catalog.ts`: for "paid orders" / "orders waiting for a waybill", do not pass `status`. Without status and order numbers, the default scope is paid, awaiting_review and needs_correction.
   - Regenerate with `npm run sidekick:tools`. Do not hand-edit `tools.json`.

4. Docs
   - `docs/stage7-design.md`: in the §5.2 row "для оплачених", say "no status filter (default scope)".
   - Add a §18 deviation line.

5. Regression test
   - Add the test above to `tests/stage7/commands` or `tests/stage7/bulk`. Assert that after the re-check, the waybills link from `ot_bulk_candidates` shows ready > 0.
   - Assert that the revalidate page offers a link to waybill creation.

## Перевірка 2: real=True, severity=important, area=bulk, reproduced=True
**reasoning:**

I confirmed this in the real code at HEAD a0554b3. That commit is docs-only on top of 0d2b98f, so the code is the same.

1. `findOperation` (`app/modules/bulk-operations/status.server.ts:31-52`) filters only by visibility (owner sees all rows), optional id and optional kind. It then takes `.orderBy(desc(createdAt), desc(id)).limit(1)`. Nothing filters on `confirmed_at` or status, so rows that are `previewed` or `expired` (never confirmed) count as the "latest operation".
2. Previews are created without any click. In `ConfirmPanel`, `useEffect` submits `intent=preview` whenever `canPreview = dryRun.ready > 0 && carrierReady && !data.active && !progressId` (`bulk-operation.tsx:364-372`). The Back button on `/operations/:id` (`operation-status.tsx:103`) leads to `/bulk/<kind>` without `?operation=`. Once the operation has finished, `data.active` is null and `progressId` is null, so a new `previewed` row is created. For `orders.revalidate`, `orders.resync` and `shipments.refresh_tracking`, the ready set does not shrink after a run.
3. The only caller that passes no id is `loadOperationStatus` (the `ot_operation_status` Sidekick/Telegram tool). The page loaders always pass an id. Sidekick receives an `operationId` only through the `shipment_create` / `waybills.create` intent (`response.ok`). For revalidate, resync and refresh_tracking, and for waybill runs confirmed directly on the page, Sidekick can only ask by kind or with no input.
4. I reproduced it with my own test on PGlite and on PostgreSQL; it fails on both.
   - Case 1: owner previews, confirms and processes `orders.revalidate` until it completes, then previews again (page reopened). The by-kind query and the tool both return `{"id":"P","status":"previewed","counts":{"pending":13,"done":0,...}}`, and the link points to `?operation=P`.
   - Case 2: owner's `orders.revalidate` is queued, then staff opens `/bulk/waybills.create`. Owner's latest = `{"id":"S","kind":"waybills.create","status":"previewed","startedBy":"staff"}`.
   - No existing test covers the "latest" or by-kind behaviour. The existing tests query only by `operationId`.
5. Clicking the returned link `/bulk/orders.revalidate?operation=P` makes the loader set `progressId = P`. The page then shows a "progress" card stuck at previewed with 13 pending and hides the confirm panel.
6. This is not covered by accepted limitations. M7-14 is only about the volume of preview rows ("reuse a fresh check"). Even the remedy M7-14 suggests would not fix this, because a confirmed row is no longer `previewed`, so a new preview would still be created and be newest. §17/§18 do not mention it. §5.1 row 6 and the feasibility report describe the tool as the "progress of a bulk operation, latest one". An automatic, unconfirmed check has no progress.

Severity: important. After any revisit of a bulk page, the tool can never again report, by kind or as "latest", the summary of the operation the person actually ran: done, skipped by reason, failed sample orders. Expired previews are still newer rows, so this persists until purge. For the owner, any staff visit to a bulk page hides the owner's own operation. People act on this: they think nothing ran and confirm again. That repeat is harmless (the services are idempotent and there are no duplicate waybills), so this is not critical. It does break the owner's "progress + summary via Sidekick" requirement for every kind that has no intent.

**reproductionTest:**

// tests/_review-verify-5/latest-status.test.ts (deleted after run). Fails on PGlite and on PostgreSQL (TEST_DATABASE_URL) — both cases.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { loadOperationStatus } from "~/modules/commands/queries/operation-status.server";
import type { TestEnv } from "../helpers";
import { DEMO_OWNER, DEMO_STAFF, FAR_DEADLINE, openBulkEnv, validatePaidOrders } from "../stage7/bulk/helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await openBulkEnv();
  await validatePaidOrders(env);
}, 180_000);
afterAll(async () => {
  await env?.close();
});

describe("ot_operation_status without id = the operation the person confirmed", () => {
  it("completed A, then the page reopens (auto preview P) → by kind / tool returns A", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(a.operationId).toBeTruthy();
    expect(await confirmBulkOperation(ctx, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: a.version! })).toMatchObject({ ok: true });
    const done = await processBulkOperationChunk(ctx, a.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
    expect(done.status).toMatch(/^completed/);
    // Reopening /bulk/orders.revalidate (Back on the progress page) — ConfirmPanel auto-submits intent=preview.
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(p.operationId).toBeTruthy();
    expect(p.operationId).not.toBe(a.operationId);

    const byKind = await getBulkOperationStatus(ctx, { kind: "orders.revalidate" });
    const tool = await loadOperationStatus(ctx, { kind: "orders.revalidate" } as never);
    const latest = await getBulkOperationStatus(ctx, {});
    // Today: byKind = P {status:"previewed", counts:{pending:13, done:0,...}}; tool.operation = P.
    expect(byKind?.operationId).toBe(a.operationId);
    expect(tool.operation?.operationId).toBe(a.operationId);
    expect(latest?.operationId).toBe(a.operationId);
  });

  it("owner's queued A, then staff opens another bulk page (auto preview S) → owner 'latest' returns A", async () => {
    const owner = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(owner, { kind: "orders.revalidate", filter: {} });
    expect(await confirmBulkOperation(owner, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: a.version! })).toMatchObject({ ok: true });
    const s = await previewBulkOperation(env.ctx(DEMO_STAFF), { kind: "waybills.create", filter: {} });
    expect(s.operationId).toBeTruthy();
    const latest = await getBulkOperationStatus(owner, {});
    // Today: latest = S {kind:"waybills.create", status:"previewed", startedBy:"staff"}.
    expect(latest?.operationId).toBe(a.operationId);
  });
});

**fixPlan:**

1. `app/modules/bulk-operations/status.server.ts`, `findOperation`: when `query.operationId === undefined`, add `isNotNull(bulkOperations.confirmedAt)` to the conditions. This excludes rows that were only previewed or expired, and rows cancelled straight from preview. Order by `desc(bulkOperations.confirmedAt), desc(bulkOperations.id)`. Lookup by id stays unchanged, so the page loaders (`bulk-operation.tsx:107`, `operation-status.tsx:35`) and explicit-id tool calls still see previews.
2. Optionally, when no confirmed operation exists, fall back to the actor's own newest unexpired preview (`actorId = ctx.actor.id`, never another person's). Otherwise return null; the tool then links to `/bulk/<kind>`.
3. `app/modules/commands/catalog.ts` (`ot_operation_status` description): change "latest one" to "latest confirmed one (a check that was never confirmed only by id)". Regenerate with `npm run sidekick:tools`; do not edit `tools.json` by hand. Then run `npm run sidekick:tools -- --check`.
4. Update the getBulkOperationStatus comment and docs/stage7-design.md §5.1 row 6 / §7.6 to state "latest = the newest confirmed one".
5. Add the two cases above as regression tests in `tests/stage7/bulk/operations.test.ts`: a later preview P does not hide the completed or queued A, by kind or as latest; and the owner's latest is not a staff preview. Also add one assertion in `tests/stage7/commands/queries.test.ts` for the tool with `{kind}` input.

## Перевірка 3: real=True, severity=minor, area=endpoint_commands, reproduced=True
**reasoning:**

I reproduced this on PGlite with the demo seed (createTestEnv), using filter status=[paid]:
- The tool `ot_bulk_candidates(orders.revalidate)` returns `{matched:13, ready:13, blocked:0}`. Its output has no `forecast` key.
- The bulk page preview, `computeBulkCandidates(...)`, returns `forecast {autoFix:12, stillBlocking:6}` for the same filter.
- `ot_bulk_candidates(waybills.create)` reports `blocked.status` for all 13 orders.
- `ot_problems_summary` returns `totalOpen 0`.

**Why it happens.** `computeBulkCandidates` computes `forecast` only for the revalidate kind (candidates.server.ts:220-235). The bulk page shows it (bulk-operation.tsx:442). But `loadBulkCandidates` (queries/bulk-candidates.server.ts:62-76) drops it, and the catalog output schema (catalog.ts ~741-760) has no field for it.

**Not covered by existing docs.** The design table §5.1 №4 lists the output without `forecast`, so the code follows the design, but the design left this out. Neither §17/§18 nor stage7-minor-findings mentions it; M7-15 is unrelated. The file header says the tool's ready/blocked numbers equal the page's, and that part is true. The forecast line is the one piece the tool does not carry.

**Why minor, not important:**
- The tool only reads. No security rule is broken, no duplicate waybill or data loss is possible, and the owner's permissions are unaffected.
- The single confirmation happens on /bulk/orders.revalidate, and that page shows the forecast before the button. So the human decision point has the correct information.
- The action the owner would take next is the right one either way. Revalidate only applies unambiguous auto-fixes with history. Paid orders need it before any waybill, and the instructions already say so.
- What goes wrong is limited to Sidekick's spoken answer. Sidekick may read "ready 13, blocked 0" as "no problems" and cannot give the 6 orders that will still need a person before the confirmation. That is an incomplete answer, not a wrong action.
- The owner's requirement to see ready vs problem counts before the one confirmation is met by the page itself (design §5.2: preview «готові/проблемні» → one button).

**Cheap to fix.** The data is already computed, so the query budget does not change, and the two counts contain no personal data.

**reproductionTest:**

// tests/_review-verify-19/forecast.test.ts (run on PGlite: npx vitest run tests/_review-verify-19/; deleted after the run)
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
}, 300_000);
afterAll(async () => {
  await env.close();
});

async function run(name: string, input: unknown): Promise<Record<string, unknown>> {
  const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name, input });
  if (!r.ok) throw new Error(`${name} → ${r.code}`);
  return r.output as Record<string, unknown>;
}

describe("ot_bulk_candidates(orders.revalidate) vs bulk page preview", () => {
  it("tool reports how many paid orders will still need a person, like the page forecast", async () => {
    const filter = { status: ["paid" as const] };
    const tool = await run("ot_bulk_candidates", { kind: "orders.revalidate", filter });
    const page = await computeBulkCandidates(env.ctx(OWNER), "orders.revalidate", filter);
    // observed: tool {matched:13, ready:13, blocked:0, no 'forecast' key}; page.forecast {autoFix:12, stillBlocking:6}
    // waybills.create same filter: [{code:"blocked.status",count:13}]; ot_problems_summary: totalOpen 0
    expect(page.forecast!.stillBlocking).toBeGreaterThan(0);
    expect(tool).toHaveProperty("forecast", page.forecast); // FAILS today: received undefined
  });
});

**fixPlan:**

1. app/modules/commands/catalog.ts, otBulkCandidates output: add `forecast: z.object({ autoFix: nonneg, stillBlocking: nonneg }).strict().nullable()`. It is non-null only for orders.revalidate. Extend the description, e.g.: "orders.revalidate: ready = orders that will be checked; forecast.stillBlocking = how many will still have problems that need a person after the safe fixes; forecast.autoFix = how many get automatic fixes."
2. app/modules/commands/queries/bulk-candidates.server.ts, `loadBulkCandidates`: return `forecast: set.forecast`. No new query, so the query budget stays at 14.
3. Run `npm run sidekick:tools` to regenerate extensions/ot-sidekick-data/tools.json. Do not edit it by hand.
4. extensions/ot-sidekick-data/instructions.md, item 2: report `forecast.stillBlocking` as orders that will still need a person, and do not present `ready` as "no problems".
5. Docs: add `forecast` to the output column of docs/stage7-design.md §5.1 №4 and to the docs/sidekick-readiness.md row.
6. tests/stage7/commands/queries.test.ts, parity test: add `expect(out.forecast).toEqual(set.forecast)` for every kind and filter.

## Перевірка 4: real=True, severity=important, area=endpoint_commands, reproduced=True
**reasoning:**

I confirmed this by reading the code and reproduced it on PGlite with the plain demo seed. The note below says HEAD is a0554b3, not the 0d2b98f named in the task.

**Code**
- app/modules/commands/queries/orders.server.ts:46: for noWaybill=true the only conditions are `not ACTIVE_WAYBILL_EXISTS` (shipment creating/created/unknown) and `status <> 'cancelled'`.
- An order shipped with an app waybill keeps that shipment in 'created', so it is correctly excluded.
- Orders that never had an app shipment are included, whatever their status:
  - Shopify history imports: `initialStatus(…, "import")` gives a fulfilled order `handed_to_carrier` with no shipment row (shopify-sync/mappers.ts:275).
  - Orders marked "shipped outside the app".
  - The demo delivered sales history.
- These orders never get a shipment later. Tracking needs one, so imported orders stay handed_to_carrier forever and are counted every time.

**Repro (PGlite, createTestEnv; test pasted below, directory deleted)**
- Set breakdown: paid 13, delivered 18. `ot_orders_find {noWaybill:true}` returns total 31.
- 7 of the 20 rows are delivered orders (#0995…#0989).
- Links returned: app://app/orders and app://app/bulk/waybills.create.
- After inserting one imported-style handed_to_carrier order with no shipment: tool total 32. `computeBulkCandidates("waybills.create", {})` gives matched 13 (0 ready, 13 blocked).
- With country DE: tool 5, bulk page matched 2.

**Not an accepted limitation**
- The behaviour is not listed in §17 or §18 of the design, nor in M7-01…M7-33.
- The file's own header claims «замовлення без накладної в DE» тут і на сторінці /bulk/waybills.create — ті самі. The repro shows that claim is false.
- §5.2, instructions.md:52 and stage7-testing.md step 1 map the owner command "orders without waybills" to this filter.
- The semantics come from the stage-4 assistant `find_orders`, which was preparation only and never shown to a user. Stage 7 is the first to expose it as the answer to a listed owner command, and it adds the false parity claim and the bulk link. So the defect belongs to stage 7.

**Severity: important, not critical**
- On the test store or the main store, the stage-2 history import adds every fulfilled historical order to this set.
- The owner's question "Які замовлення без накладних?" therefore gets an inflated total, likely in the hundreds. Orders shipped outside the app (recent, so near the top of the date-sorted list) are mixed in with orders that really need a waybill.
- The linked bulk page then shows a different, much smaller number.
- That is a wrong result on a main owner command. It is not critical: no duplicate waybill or data loss is possible, because the bulk page and `createWaybill` check status themselves (awaiting_review only) and never act on these orders.
- The tool's own description ("non-cancelled orders without an active waybill") is literally accurate. That lowers the confusion for Sidekick, but not for the owner, who asked for orders still needing a waybill.

**Area:** the fix goes in the command query, the catalog description, the generated extension files and the stage-7 docs, so endpoint_commands is correct.

**reproductionTest:**

// tests/_review-verify-18/repro.test.ts (run on PGlite: npx vitest run tests/_review-verify-18/repro.test.ts; FAILS today; directory deleted)
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { computeBulkCandidates } from "~/modules/bulk-operations/candidates.server";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { createTestEnv, type TestEnv } from "../helpers";
import { OWNER } from "../stage7/commands/helpers";

let env: TestEnv;
beforeAll(async () => { env = await createTestEnv(); }, 300_000);
afterAll(async () => { await env?.close(); });

type Out = { total: number; orders: Array<{ orderNumber: string; status: string; waybill: string }>; results: unknown[] };
const run = async (input: unknown): Promise<Out> => {
  const r = await executeCommand(env.ctx(OWNER), { channel: "sidekick", name: "ot_orders_find", input }, { journal: false });
  return (r as { output: Out }).output;
};

it("noWaybill=true lists only orders that still need a waybill (agrees with /bulk/waybills.create)", async () => {
  // Imported-from-Shopify history order, already fulfilled in Shopify (initialStatus(…, "import") = handed_to_carrier, no shipment row).
  await env.handle.db.execute(sql`insert into "orders" ("source","order_number","status","currency","subtotal","total","ship_country_code","placed_at")
    values ('shopify','#0500','handed_to_carrier','EUR','10.00','12.00','DE', now() - interval '200 days')`);
  const after = await run({ noWaybill: true });               // today: total 32 (13 paid + 18 delivered + 1 imported)
  const bulk = await computeBulkCandidates(env.ctx(OWNER), "waybills.create", {}); // today: matched 13
  const shipped = ["handed_to_carrier", "in_transit", "customs", "delivered", "delivery_problem", "returned"];
  // today: [["#0995","delivered"], … ["#0989","delivered"]] (7 of 20 rows)
  expect(after.orders.filter((o) => shipped.includes(o.status)).map((o) => [o.orderNumber, o.status])).toEqual([]);
  expect(after.total).toBe(bulk.matched);
  const de = await run({ noWaybill: true, country: "DE" });  // today: 5
  const bulkDe = await computeBulkCandidates(env.ctx(OWNER), "waybills.create", { country: "DE" }); // today: 2
  expect(de.total).toBe(bulkDe.matched);
}, 300_000);

**fixPlan:**

1. app/modules/commands/queries/orders.server.ts (`ordersFindConditions`): for noWaybill=true, replace `status <> 'cancelled'` with `status in (VALIDATABLE_STATUSES ∪ PACKING_QUEUE_STATUSES)`, i.e. paid, awaiting_review, needs_correction, waybill_created, awaiting_picking, packed. Keep `not ACTIVE_WAYBILL_EXISTS`. Export a `PRE_HANDOVER_STATUSES` constant for this set; it is the same list as the `orders.resync` default scope in bulk-operations/candidates.server.ts. Correct the header comment so the parity claim with /bulk/waybills.create is true. Leave noWaybill=false unchanged.
2. app/modules/commands/catalog.ts:567: change the noWaybill description to something like "true - only orders not yet handed to the carrier (paid … packed) and without an active waybill; shipped, delivered and cancelled orders are excluded". Then run `npm run sidekick:tools` to regenerate extensions/ot-sidekick-data/tools.json; never edit it by hand, and keep the `uid` lines. Optionally clarify instructions.md:52.
3. Tests, tests/stage7/commands/queries.test.ts:
   - Remove `{noWaybill:true}` from the find_orders parity loop. Stage-4 `find_orders` keeps its old semantics unless the lead chooses to align it in the same commit.
   - Add a regression: an imported handed_to_carrier order without a shipment, and a delivered demo-history order, are not listed.
   - Add a regression: `ot_orders_find {noWaybill:true, country}` total equals `computeBulkCandidates("waybills.create", {country}).matched`.
4. Docs: in docs/stage7-design.md, update the §5.1 row 1 and §5.2 row "Замовлення без накладних" and add an §18 deviation saying noWaybill is narrowed from the find_orders semantics. Update docs/sidekick-readiness.md row `ot_orders_find`.

## Перевірка 5: real=True, severity=minor, area=endpoint_commands, reproduced=True
**reasoning:**

I reproduced this on PGlite with the full finance demo (createFinanceDemoEnv, today 2026-12-02).
- `ot_finance_breakdown {dimension:"production", period:"thisMonth"}` and `{…, period:"lastMonth"}` both return ok with the same result: `periodDays "90"`, period 2026-09-04..2026-12-02, totals EUR 31.50 and UAH 20695.00.
- `loadPnlRange` for last month (2026-11-01..2026-11-30) gives `memo produced` = 8443.04 UAH.
- The input schema (catalog.ts:1229, strict object) accepts `period` for every dimension. `runFinanceBreakdown` (finance.server.ts:100 and 131-147) never reads it for "production". So `period` is ignored without any error. Neither docs/stage7-minor-findings.md nor §17/§18 records this.

Why minor and not important:
1. The rolling 30/90/365-day window is the designed contract. Design §5 row 14 lists "productionPeriod 30/90/365". §18 (deviation 5) says production comes from `loadProductionStats` "бо фінансової команди для цього немає". The tool description (and the generated tools.json) say production is "for the last 30, 90 or 365 days". The `period` field itself says "All dimensions except production". So Sidekick is told the semantics.
2. The answer describes itself. It carries `periodDays` and explicit `period.from/to`. Sidekick's instructions say to quote values as given and never compute or convert, so adding UAH to EUR would break those instructions.
3. The numbers do come from the stage-6 finance source. They are `batchReceiptTargets`, the same source as "Фінанси → Собівартість → Партії", and they are owner-only via `canFinance`. They match the linked page /production?stats=90. So the claim that they "match no finance page" is not accurate, and the owner rule (numbers only from the finance module) is not broken.
4. The suggested replacement is not clearly "production spend" either. `memo_produced` (`production_capitalized_memo`) also includes manual or purchased receipts of finished goods (costing/engine.ts:626, `source: "purchase"`).

What is left is a validation gap: a parameter the model may plausibly pass is silently ignored, which can lead Sidekick to present a 90-day figure as a calendar month's. That is a usability and accuracy risk. It is not a broken main flow, and no security, duplicate or data-loss rule is affected.

Area: the fix belongs in the command layer (catalog.ts / queries/finance.server.ts), so endpoint_commands is correct.

**reproductionTest:**

/**
 * Review verify-20: ot_finance_breakdown dimension "production" silently ignores `period`
 * and returns a rolling 90-day window per batch currency instead of the finance module's period figure.
 * (was tests/_review-verify-20/production-period.test.ts — deleted)
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { executeCommand } from "~/modules/commands/dispatch.server";
import { loadPnlRange } from "~/modules/finance-analytics/pnl.server";
import { pnlFigures } from "~/modules/finance-analytics/views";
import { resolveFinancePeriod } from "~/modules/finance-reports/commands.server";
import { businessDate } from "~/lib/periods";
import type { TestEnv } from "../helpers";
import { createFinanceDemoEnv, disableFinanceDemoSeed } from "../stage6/demo/helpers";
import { OWNER } from "../stage7/commands/helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createFinanceDemoEnv();
}, 300_000);
afterAll(async () => {
  disableFinanceDemoSeed();
  await env?.close();
});

type Prod = { result: { kind: string; periodDays: string; period: { from: string; to: string }; totals: Array<{ currency: string; amount: string }> } };

describe("ot_finance_breakdown production and period", () => {
  it("honours `period` (lastMonth) or rejects it — must not silently answer with a rolling 90-day window", async () => {
    const ctx = env.ctx(OWNER);
    const a = await executeCommand(ctx, { channel: "sidekick", name: "ot_finance_breakdown", input: { dimension: "production", period: "thisMonth" } });
    const b = await executeCommand(ctx, { channel: "sidekick", name: "ot_finance_breakdown", input: { dimension: "production", period: "lastMonth" } });
    const lastMonth = resolveFinancePeriod("lastMonth", businessDate(ctx.now()));
    const pnl = await loadPnlRange(ctx, { ...lastMonth, granularity: "month" });
    const produced = pnlFigures(pnl.total).produced;
    console.log("thisMonth:", JSON.stringify(a.ok ? (a.output as Prod).result : a));
    console.log("lastMonth:", JSON.stringify(b.ok ? (b.output as Prod).result : b));
    console.log("P&L lastMonth", JSON.stringify(lastMonth), "memo produced", produced, pnl.currency);
    // Either the input is rejected (invalid_input) or the answer covers last month.
    if (b.ok) {
      const out = b.output as Prod;
      expect(out.result.period).toEqual(lastMonth);
    } else {
      expect(b.code).toBe("invalid_input");
    }
  }, 300_000);
});

// Observed (PGlite, 2026-12-02): FAIL — expected {from:"2026-11-01",to:"2026-11-30"}, received {from:"2026-09-04",to:"2026-12-02"};
// thisMonth and lastMonth both -> periodDays "90", totals EUR 31.50 + UAH 20695.00; P&L memo produced for Nov = 8443.04 UAH.

**fixPlan:**

Minimal fix, consistent with design §5 row 14, §11 and §18 (deviation 5); the rolling 30/90/365 source stays as it is:
1. app/modules/commands/queries/finance.server.ts, `runFinanceBreakdown` `case "production"`: if `input.period !== undefined`, throw `invalidInput()` (from ./errors), so `period` is no longer silently ignored. Optionally do the same the other way round: `productionPeriod` given with a non-production dimension → `invalid_input`.
2. app/modules/commands/catalog.ts, otFinanceBreakdown description: say that for production `period` is rejected and `productionPeriod` must be used. Also say that the amounts are the cost of units received in the window, given per batch currency and not converted.
3. Regenerate extensions with `npm run sidekick:tools`; do not edit tools.json by hand.
4. Add a case to tests/stage7/commands/finance.test.ts: `{dimension:"production", period:"lastMonth"}` → `invalid_input`.
5. Add one line to docs/stage7-design.md §18 (deviation 5) or docs/sidekick-readiness.md: production is a rolling window, and there is no calendar-month production spend through Sidekick.

A follow-up for the owner to decide (not needed for this fix): add a calendar-period production figure from the finance module. That would mean exposing P&L `memo_produced` through a stage-6 finance command such as `finance_summary`, which is a shared stage-6 file under §15.

## Перевірка 6: real=True, severity=important, area=bulk, reproduced=True
**reasoning:**

I reproduced both claims against the real code with a PGlite test (HEAD a0554b3; stage-7 code is the same as 0d2b98f).

(1) `findOperation` in app/modules/bulk-operations/status.server.ts:31-50 has no status filter when no operationId is given. It orders only by created_at desc. `ot_operation_status` with no operationId and no kind (`loadOperationStatus` → `getBulkOperationStatus`) therefore returns the newest row of any status. Every visit to a background bulk page with at least one ready order creates such a row: ConfirmPanel's useEffect POSTs intent=preview (bulk-operation.tsx:367-372). So the newest row is usually an unconfirmed `previewed` row, or an `expired` one after 15 minutes.

Test steps: confirm and fully process a waybills.create operation, then send the page's own intent=preview action for orders.revalidate. Results:
- `loadOperationStatus(ctx, {})` returned the revalidate preview (status `previewed`), not the completed waybills operation.
- The link it gave was `app://app/bulk/orders.revalidate?operation=<previewId>`.

The 'Ask Sidekick' button on /bulk/* and /operations/* offers exactly this question (ask-sidekick.tsx FIRST_SEGMENT_SECTION bulk/operations → 'bulk'; sidekick.ts:44 «Який прогрес останньої масової операції…»).

(2) The bulk-page loader (bulk-operation.tsx:106-109) accepts `?operation=` for any visible operation of that kind, previews included. That sets progressId, which makes canPreview false and renders only InlineProgress (lines 364, 374). SSR check:
- Control: plain /demo/bulk/orders.revalidate contains «Перевірити ще раз».
- With `?operation=<previewId>` the HTML shows «Прогрес операції», loader operationId = the preview id, and neither the confirm form nor «Перевірити ще раз».
- An expired preview gives the same dead end.

Not an accepted limitation. M7-14 only notes extra `previewed` rows ('обсяг'). §5.1 №6 says only 'operationId або kind (або остання)', and §17/§18 say nothing about previews being returned as the latest operation or about `?operation=` on a preview.

Limits on severity:
- No data is written and no duplicates are possible: confirmation is CAS-guarded, the busy guard holds, and `createWaybill` is idempotent.
- The intent flow works: after `response.ok({operationId})`, Sidekick can ask by id and gets the right answer.
- The user can recover by opening /bulk/<kind> from the menu.

Still, the built-in progress question on bulk pages almost always describes a phantom 'awaiting confirmation' operation instead of the one the user ran. Its link leads to a page where nothing can be confirmed or re-checked. That is a wrong result users act on, in an owner-requested feature ('progress + summary' via Sidekick), so I keep 'important'.

The extra «Скасувати необроблені» and «Запустив» wording on /operations/<previewId> is cosmetic. Cancelling a preview (previewed → cancelled) is allowed by §7.5, so that part alone is minor.

The fix belongs in the bulk-operations module and the bulk page (area bulk), not in the commands layer.

**reproductionTest:**

// tests/_review-verify-25/latest-op.test.ts (run on PGlite: 4 soft assertions fail, the control passes; directory deleted)
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { DICTIONARIES } from "~/i18n";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { loadOperationStatus } from "~/modules/commands/queries/operation-status.server";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../helpers";
import { renderPage } from "../stage6/analytics/render";
import { DEMO_OWNER, FAR_DEADLINE, openBulkEnv, validatePaidOrders } from "../stage7/bulk/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let bulkPage: typeof import("~/pages/bulk-operation");
const BASE = "http://localhost/demo";

beforeAll(async () => {
  env = await openBulkEnv();
  await validatePaidOrders(env);
  bulkPage = await import("~/pages/bulk-operation");
}, 120_000);
afterAll(async () => {
  await env?.close();
});
beforeEach(() => {
  m.ctx = { ...env.ctx(DEMO_OWNER), mode: "demo", basePath: "/demo", locale: "uk" };
});

it("latest operation answer = the preview made by opening a bulk page; its link opens a page with no confirm/re-check", async () => {
  const ctx = env.ctx(DEMO_OWNER);
  // 1) The owner actually ran and finished a bulk waybill creation.
  const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
  const c = await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: p.version!, expectedKind: "waybills.create" });
  expect(c.ok).toBe(true);
  await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
  await new Promise((r) => setTimeout(r, 5));
  // 2) Opening /bulk/orders.revalidate: ConfirmPanel auto-POSTs intent=preview (the page's own action).
  const body = new URLSearchParams({ intent: "preview", filter: "", exclude: "" });
  const auto = await bulkPage.action({ request: new Request(`${BASE}/bulk/orders.revalidate`, { method: "POST", body }), params: { kind: "orders.revalidate" }, context: {} } as never);
  if (!auto.ok || auto.intent !== "preview" || !auto.preview.operationId) throw new Error("no auto preview");
  const previewId = auto.preview.operationId;

  // 3) ot_operation_status with no id/kind ("progress of the latest bulk operation"), i.e. what Sidekick gets.
  const out = await loadOperationStatus(ctx, {} as never);
  expect.soft(out.operation?.operationId).toBe(p.operationId); // FAILS: returns the unconfirmed auto-preview
  expect.soft(out.results[0]).toMatchObject({ url: `app://app/bulk/waybills.create?operation=${p.operationId}` }); // FAILS: orders.revalidate?operation=<previewId>

  // 4) The link from the answer must still let the person confirm / re-check.
  const plain = (await renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" })).html;
  expect(plain).toContain(DICTIONARIES.uk["bulkOp.confirm.recheck"]!); // control: passes
  const html = (await renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate?operation=${previewId}`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" })).html;
  expect.soft(out.operation?.status).toBe("completed"); // FAILS: "previewed"
  expect.soft(html).toContain(DICTIONARIES.uk["bulkOp.confirm.recheck"]!); // FAILS: only the «Прогрес операції» card, no confirm/re-check
});

**fixPlan:**

1. app/modules/bulk-operations/status.server.ts, `findOperation`: when `query.operationId` is undefined (the 'latest' and 'latest of kind' answers), add `isNotNull(bulkOperations.confirmedAt)`. This skips previewed, expired and cancelled-before-confirm rows. The schema check (schema.ts:2888) guarantees that every queued, running or finished row has confirmed_at. Return null if no confirmed operation exists (the tool then links to /bulk/<kind>). Lookup by id (`getBulkOperationDetail`, `?operation=`) stays unchanged.

2. app/pages/bulk-operation.tsx loader (lines 106-109): set `base.operationId` only if `visible.kind === kind` and `visible.status` is not `previewed` or `expired`. For a preview, ignore the parameter so ConfirmPanel works as usual (auto-preview, confirm, «Перевірити ще раз»).

3. app/modules/commands/queries/operation-status.server.ts: as a safeguard, when a fetched-by-id operation is previewed or expired, link to `/bulk/<kind>` without `?operation=`.

4. Optional cosmetic fix in app/pages/operation-status.tsx: for previewed or expired rows, show 'Перевірив' instead of «Запустив».

5. Tests:
   - tests/stage7/bulk/operations.test.ts (or commands): 'latest' skips a newer preview and returns the completed operation; with only previews, it returns null.
   - tests/stage7/bulk/pages.test.ts: `?operation=<previewId>` still renders «Перевірити ще раз» and leaves loader `operationId` null.

6. Docs: in docs/stage7-design.md §5.1 №6 and §7.6, define 'остання' as the latest confirmed operation; add a §18 deviation line.

## Перевірка 7: real=True, severity=minor, area=docs, reproduced=True
**reasoning:**

The finding is real: the guide names a button that does not exist. The harm is much smaller than claimed, so I rate it minor, not important.

How the code works (I traced it myself):
- In `app/hooks/use-staging-tools.ts:236`, `SHIPMENT_STAGE_TARGETS.cancel` points to intent `cancelWaybill`.
- `findStageButton` in `app/pages/sidekick-shipment.tsx` picks the first enabled button inside the form whose hidden `intent` field equals `cancelWaybill`.
- The order card has only one such form (`app/pages/order-detail.tsx:2057`). Its button shows `t("order.correct.button")`, which is «Скасувати й виправити дані» (`order-stage4.ts:30`).
- The key `order.waybill.cancel.button` («Скасувати накладну») is not rendered by any .tsx file (checked with grep).
- `docs/stage7-testing.md:195` (section 2.6, question 9) still says Sidekick «підсвічує кнопку «Скасувати накладну»». So the guide is wrong.
- This is not listed among the known minor items M7-01…M7-33, and §17/§18 do not cover it.

Why the severity is minor:
1. The highlight is unambiguous. `highlightStageButton` draws a 3px outline on the correct button, scrolls to it and gives it focus. The «Показати кнопку» button does the same again.
2. The panel gives the real button name: `sidekick.shipment.staged` reads «Sidekick пропонує: «Скасувати накладну». Перевірте дані й натисніть кнопку «Скасувати й виправити дані» нижче…». The confirm dialog title is also «Скасувати накладну {number} для виправлення даних?».
3. Pressing «Скасувати замовлення» by mistake does nothing straight away. It opens its own `ConfirmSubmitButton` dialog titled «Скасувати замовлення {number}?» with «Цю дію не можна відмінити» and the button «Так, скасувати замовлення».
4. The step only runs on the test store.

So the realistic outcome is a confusing note in the owner's test report, not wrong data. No security rule is broken, there is no duplicate waybill and no data loss. Section 2.12 does not name the button, so only line 195 needs fixing.

I reproduced it with a docs-conformance test in `tests/_review-verify-27/guide-button.test.ts`. It fails today: the step-9 row does not contain «Скасувати й виправити дані». I deleted the directory afterwards.

**reproductionTest:**

/** Review verify-27: owner guide step 2.6 #9 must name the button that Sidekick actually highlights. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DICTIONARIES } from "~/i18n";
import { SHIPMENT_STAGE_TARGETS } from "~/hooks/use-staging-tools";

describe("docs/stage7-testing.md 2.6 #9", () => {
  it("names the highlighted button of the cancel stage action", () => {
    const row = readFileSync("docs/stage7-testing.md", "utf8").split("\n").find((l) => l.startsWith("| 9 | Скасуй накладну"))!;
    expect(SHIPMENT_STAGE_TARGETS.cancel.intent).toBe("cancelWaybill");
    // The only form with intent=cancelWaybill on the order card renders t("order.correct.button").
    const highlighted = DICTIONARIES.uk["order.correct.button"]!; // «Скасувати й виправити дані»
    expect(row).toContain(`«${highlighted}»`);
  });
});
// Result today (npx vitest run, PGlite not needed): FAIL — AssertionError: expected '| 9 | Скасуй накладну замовлення #… (…' to contain '«Скасувати й виправити дані»'

**fixPlan:**

Docs only, no code change. In `docs/stage7-testing.md:195` (section 2.6, question 9), replace «Sidekick лише **підсвічує** кнопку «Скасувати накладну»» with: «Sidekick лише **підсвічує** кнопку «Скасувати й виправити дані» (панель: «Sidekick пропонує: «Скасувати накладну»… натисніть кнопку «Скасувати й виправити дані»»; «Показати кнопку» прокручує до неї); **не** натискайте «Скасувати замовлення» — це скасування всього замовлення». Optionally use the same button name in the step 9 line of section 2.12 (lines 251–252), which currently says «після вашої дії». Optionally add a small assertion to `tests/stage7/client/sidekick-shipment-page.test.ts`: the docs row must contain `DICTIONARIES.uk[STAGE_BUTTON_LABEL.cancel]`.

## Перевірка 8: real=True, severity=important, area=bulk, reproduced=True
**reasoning:**

Confirmed in the real code. The checkout HEAD is a0554b3, a docs-only commit after 0d2b98f; the cited code is unchanged.

What the page shows:
- The loader in app/pages/bulk-operation.tsx (line 133) builds `sampleReady` from `candidates.ready.slice(0, RESPONSE_LIST_LIMITS.sampleOrderNumbers)`, which is 10 numbers (limits.ts:117).
- DryRunSummary (line 441) renders only «Приклади готових: …».
- Problem orders are listed in full, up to PREVIEW_BLOCKED_LIST_LIMIT = 200.
- ConfirmPanel shows «Підтверджується саме цей список ({count})», the fingerprint and the button «… (N)». It never shows the ready list.
- The Sidekick banner tells the user «Перевірте список і підтвердьте тут».

Exclusion and the full list:
- FilterSummary is plain text with no form. Exclusion only works through ?exclude= in the URL or the Sidekick staging tool `ot_bulk_stage_filter`. When the page is opened from the «Масові дії» buttons or in the demo, an order cannot be excluded at all.
- /operations/<previewed id> would show every item, but the confirm panel does not link to it.
- The full list becomes visible only after confirming.

Reproduction: a PGlite SSR test with the demo env and owner on /demo/bulk/orders.revalidate. The preview action binds 13 items: «Перевірити замовлення (13)», with an idsSha256. The rendered page contains only #1013…#1004. #1003, #1002 and #1001 are confirmed without ever being shown. The HTML also has no `exclude=` control. Both assertions fail today.

Not an accepted limitation:
- §17 and §18 do not cover this.
- D4 and D11 only require problem orders to be listed.
- M7-18 relies on the opposite claim, «Людина бачить список перед підтвердженням» (also in §18 line 194). That mitigation is false for every ready order after the 10th, so a documented safeguard depends on a list that does not exist.
- Design §0 promises «одне підтвердження саме цього списку». The owner asked for one confirmation of a concrete list for tens to hundreds of orders.

Why important and not critical:
- No security rule is broken. A human click is still required, the server binds the confirmation to actor, digest, 15 min and CAS, and no duplicate waybills are possible.
- But the core review step of the main bulk flow is broken for any batch above 10. The page states "you confirm exactly this list" and asks the user to review it. Yet up to 490 of 500 orders, for example real waybill creation for orders with country=DE, are confirmed unseen, and none can be removed from the page.

Secondary detail: the loader's dry run and the preview list are computed separately. The fix should therefore show the preview's own items, the list the fingerprint covers, not the loader's dry run.

The reproduction test was put in tests/_review-verify-26/ and has been deleted. git status is clean.

**reproductionTest:**

// tests/_review-verify-26/ready-list-visible.test.ts  (PGlite; deleted after the run)
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { bulkOperationItems, orders } from "~/db/schema";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../helpers";
import { renderPage } from "../stage6/analytics/render";
import { DEMO_OWNER, openBulkEnv } from "../stage7/bulk/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

let env: TestEnv;
let bulkPage: typeof import("~/pages/bulk-operation");
const BASE = "http://localhost/demo";

beforeAll(async () => {
  env = await openBulkEnv();
  m.ctx = { ...env.ctx(DEMO_OWNER), mode: "demo", basePath: "/demo", locale: "uk" };
  bulkPage = await import("~/pages/bulk-operation");
}, 120_000);

afterAll(async () => {
  await env.close();
});

it("every order in the list the human confirms is visible on the page before confirming, and can be excluded", async () => {
  const r = await renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" });
  expect(r.status).toBe(200);
  const html = r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
  const data = r.loaderData as { dryRun: { ready: number; sampleReady: string[] } };
  // The same list the confirm button binds to («Перевірити замовлення (N)», idsSha256).
  const preview = await bulkPage.action({
    request: new Request(`${BASE}/bulk/orders.revalidate`, { method: "POST", body: new URLSearchParams({ intent: "preview", filter: "", exclude: "" }) }),
    params: { kind: "orders.revalidate" },
    context: {},
  } as never);
  if (!preview.ok || preview.intent !== "preview" || !preview.preview.operationId) throw new Error("no preview");
  const items = await env.handle.db
    .select({ orderNumber: orders.orderNumber })
    .from(bulkOperationItems)
    .innerJoin(orders, eq(orders.id, bulkOperationItems.orderId))
    .where(eq(bulkOperationItems.operationId, preview.preview.operationId))
    .orderBy(bulkOperationItems.seq);
  expect(items.length).toBe(data.dryRun.ready); // 13
  expect(items.length).toBeGreaterThan(10);
  const missing = items.map((i) => i.orderNumber).filter((n) => !html.includes(n));
  // FAILS today: received ['#1003', '#1002', '#1001'] — confirmed but never shown before confirmation.
  expect.soft(missing, "ready orders confirmed but never shown before confirmation").toEqual([]);
  // FAILS today: no per-order «exclude» control (only ?exclude= in the URL or the Sidekick staging tool).
  expect(html).toMatch(/exclude=/);
});

**fixPlan:**

Show the exact previewed list and let the person exclude orders on the page. No change to the server binding (D11) or the state machine.

1. app/modules/bulk-operations/operations.server.ts: add `readyOrders: items.map(({ orderId, orderNumber, status }) => ({ orderId, orderNumber, status }))` (≤ BULK_MAX_ITEMS) to `BulkPreview`. The items are already in memory, so there is no extra query and no personal data.

2. app/pages/bulk-operation.tsx:
   - Pass `readyOrders` through the preview action result.
   - In ConfirmPanel, under «Підтверджується саме цей список (N)», render it in a collapsible block (`<details>`, open when N ≤ 20) as the existing DataTable, which shows as cards at 320 px. Columns: order link (`orders/<id>`), status badge, and a «Не включати» GET link to the same path with the current filter query plus `exclude=<current>,<number>`. This re-runs the loader and creates a new preview; the path stays the same, so the Sidekick intent stays open.
   - Hide the exclude links and show a short note once `data.exclude.length >= BULK_MAX_EXCLUDED` (50).
   - Make each «Виключено вручну» entry in FilterSummary a link that removes it from ?exclude=.
   - Keep «Приклади готових» as the summary line.

3. app/i18n/messages/bulk-operations.ts (uk and en): add keys for the list title, «Не включати» / "Don't include", the exclusion-limit note and «Повернути» / "Include again".

4. Tests and docs:
   - tests/stage7/bulk/pages.test.ts: assert the preview result's readyOrders equals the bulk_operation_items order (seq), and that ?exclude=<n> drops exactly that number and changes idsSha256.
   - scripts/e2e-stage7.mjs: assert all 13 numbers are visible before confirming, and that «Не включати» on one gives a button with 12 (320 px included).
   - Fix the wording of M7-18 and of §18 line 194 in docs/stage7-design.md, and describe the list and exclusion in §7.3 and in docs/stage7-testing.md 1.2.
