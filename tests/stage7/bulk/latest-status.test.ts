/**
 * Етап 7 (фінальний огляд, знахідки «bulk» 1 і 3): «остання масова операція» (ot_operation_status без id, за видом;
 * getBulkOperationStatus без id) — це НАЙНОВІША ПІДТВЕРДЖЕНА операція, а не перевірка, яку сторінка /bulk/:kind
 * створює автоматично під час кожного відкриття (ConfirmPanel → intent=preview). За id — будь-який стан, як і раніше.
 * `?operation=<id неперевіреної перевірки>` на сторінці /bulk/:kind — не «прогрес» без дій, а звичайна перевірка з
 * підтвердженням і «Перевірити ще раз». PGlite (у PostgreSQL — з TEST_DATABASE_URL). Дані вигадані (демо).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import { DICTIONARIES } from "~/i18n";
import { cancelBulkOperation, confirmBulkOperation, previewBulkOperation, processBulkOperationChunk } from "~/modules/bulk-operations/operations.server";
import { confirmedOperationIdOfKind, getBulkOperationStatus } from "~/modules/bulk-operations/status.server";
import { loadOperationStatus } from "~/modules/commands/queries/operation-status.server";
import { PREVIEW_TTL_MS } from "~/modules/commands/limits";
import type { RequestContext } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { renderPage } from "../../stage6/analytics/render";
import { DEMO_OWNER, DEMO_STAFF, FAR_DEADLINE, openBulkEnv, validatePaidOrders } from "./helpers";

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
}, 180_000);

afterAll(async () => {
  await env?.close();
});

beforeEach(async () => {
  m.ctx = { ...env.ctx(DEMO_OWNER), mode: "demo", basePath: "/demo", locale: "uk" };
  // Кожен тест починає без операцій (одна queued/running виду не заважає наступному тесту).
  await env.handle.db.execute(sql`delete from bulk_operations`);
});

/** Підтверджена й повністю оброблена операція виду (демо: обробка тим самим контекстом). */
async function runToCompletion(kind: "orders.revalidate" | "waybills.create") {
  const ctx = env.ctx(DEMO_OWNER);
  const p = await previewBulkOperation(ctx, { kind, filter: {} });
  expect(p.operationId).toBeTruthy();
  expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: p.version!, expectedKind: kind })).toMatchObject({ ok: true });
  const done = await processBulkOperationChunk(ctx, p.operationId!, { maxItems: 500, deadlineAt: FAR_DEADLINE() });
  expect(done.status).toMatch(/^completed/);
  return p.operationId!;
}

describe("latest operation = the newest CONFIRMED one (not an automatic check)", () => {
  it("completed A, then the page reopens (auto preview P) → by kind, latest and the tool return A; by id P is still visible", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const a = await runToCompletion("orders.revalidate");
    // Повернення на /bulk/orders.revalidate («До масової дії») — ConfirmPanel сам створює нову перевірку.
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(p.operationId).toBeTruthy();
    expect(p.operationId).not.toBe(a);

    expect((await getBulkOperationStatus(ctx, { kind: "orders.revalidate" }))?.operationId).toBe(a);
    expect((await getBulkOperationStatus(ctx, {}))?.operationId).toBe(a);
    const tool = await loadOperationStatus(ctx, { kind: "orders.revalidate" } as never);
    expect(tool.operation).toMatchObject({ operationId: a, status: expect.stringMatching(/^completed/) as unknown, counts: { pending: 0 } });
    expect(tool.results).toEqual([{ url: `app://app/bulk/orders.revalidate?operation=${a}` }]);
    const latest = await loadOperationStatus(ctx, {} as never);
    expect(latest.operation?.operationId).toBe(a);
    // За id — будь-який стан (сторінка прогресу перевірки й явний id у Sidekick).
    expect(await getBulkOperationStatus(ctx, { operationId: p.operationId! })).toMatchObject({ operationId: p.operationId, status: "previewed" });
  });

  it("owner's queued A, then staff opens another bulk page (auto preview S) → the owner's latest is A, not the staff check", async () => {
    const owner = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(owner, { kind: "orders.revalidate", filter: {} });
    expect(await confirmBulkOperation(owner, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: a.version! })).toMatchObject({ ok: true });
    const s = await previewBulkOperation(env.ctx(DEMO_STAFF), { kind: "waybills.create", filter: {} });
    expect(s.operationId).toBeTruthy();
    expect(await getBulkOperationStatus(owner, {})).toMatchObject({ operationId: a.operationId, status: "queued", startedBy: "owner" });
    // Працівник — лише свої: його перевірка не підтверджена → «остання» немає.
    expect(await getBulkOperationStatus(env.ctx(DEMO_STAFF), {})).toBeNull();
  });

  it("only checks (previewed, expired, cancelled before confirmation) → null; the tool links to the bulk page of the kind", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const fresh = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    const cancelled = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(await cancelBulkOperation(ctx, cancelled.operationId!)).toMatchObject({ ok: true });
    const old = await previewBulkOperation({ ...ctx, now: () => new Date(Date.now() - PREVIEW_TTL_MS - 60_000) }, { kind: "orders.revalidate", filter: {} });
    expect(await getBulkOperationStatus(ctx, { operationId: old.operationId! })).toMatchObject({ status: "expired" });
    expect(fresh.operationId).toBeTruthy();
    expect(await getBulkOperationStatus(ctx, {})).toBeNull();
    expect(await getBulkOperationStatus(ctx, { kind: "orders.revalidate" })).toBeNull();
    const tool = await loadOperationStatus(ctx, { kind: "orders.revalidate" } as never);
    expect(tool).toEqual({ operation: null, results: [{ url: "app://app/bulk/orders.revalidate" }] });
  });

  it("the newest confirmation wins (confirmed_at), even when the operation was checked earlier", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const early = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: { status: ["needs_correction"] } });
    const later = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
    expect(await confirmBulkOperation(ctx, { operationId: later.operationId!, idsSha256: later.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    expect(await confirmBulkOperation({ ...ctx, now: () => new Date(Date.now() + 1_000) }, { operationId: early.operationId!, idsSha256: early.idsSha256!, version: 1 })).toMatchObject({
      ok: true,
    });
    expect((await getBulkOperationStatus(ctx, {}))?.operationId).toBe(early.operationId);
  });
  // Останній у блоці: створює накладні для всіх готових (решта тестів перевіряють orders.revalidate і waybills.create до цього).
  it("a newer operation of another kind that was only checked does not hide the completed one (Ask Sidekick on another bulk page)", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const w = await runToCompletion("waybills.create");
    // Відкриття /bulk/orders.revalidate: сторінкова дія intent=preview (як ConfirmPanel).
    const auto = await bulkPage.action({
      request: new Request(`${BASE}/bulk/orders.revalidate`, { method: "POST", body: new URLSearchParams({ intent: "preview", filter: "", exclude: "" }) }),
      params: { kind: "orders.revalidate" },
      context: {},
    } as never);
    if (!auto.ok || auto.intent !== "preview" || !auto.preview.operationId) throw new Error("no auto preview");
    const out = await loadOperationStatus(ctx, {} as never);
    expect(out.operation).toMatchObject({ operationId: w, kind: "waybills.create", status: "completed" });
    expect(out.results).toEqual([{ url: `app://app/bulk/waybills.create?operation=${w}` }]);
  });
});

describe("bulk page ?operation=<id>: progress only for a confirmed operation", () => {
  const recheck = DICTIONARIES.uk["bulkOp.confirm.recheck"]!;
  const progressTitle = DICTIONARIES.uk["bulkOp.progress.title"]!;
  const render = async (query: string) =>
    renderPage(bulkPage as never, `${BASE}/bulk/orders.revalidate${query}`, { actor: DEMO_OWNER, locale: "uk", basePath: "/demo", path: "bulk/:kind" });

  it("a check nobody confirmed (previewed / expired) → the normal page with «Check again», loader operationId null", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const plain = await render("");
    expect(plain.html).toContain(recheck);
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    const viaPreview = await render(`?operation=${p.operationId}`);
    expect((viaPreview.loaderData as { operationId: string | null }).operationId).toBeNull();
    expect(viaPreview.html).toContain(recheck);
    expect(viaPreview.html).not.toContain(progressTitle);
    const old = await previewBulkOperation({ ...ctx, now: () => new Date(Date.now() - PREVIEW_TTL_MS - 60_000) }, { kind: "orders.revalidate", filter: {} });
    expect((await render(`?operation=${old.operationId}`)).html).toContain(recheck);
    expect(await confirmedOperationIdOfKind(ctx, p.operationId!, "orders.revalidate")).toBeNull();
  });

  it("a confirmed operation of this kind → its progress on the page; of another kind or someone else's (staff) → none", async () => {
    const ctx = env.ctx(DEMO_OWNER);
    const a = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: {} });
    expect(await confirmBulkOperation(ctx, { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 })).toMatchObject({ ok: true });
    const view = await render(`?operation=${a.operationId}`);
    expect((view.loaderData as { operationId: string | null }).operationId).toBe(a.operationId);
    expect(view.html).toContain(progressTitle);
    expect(await confirmedOperationIdOfKind(ctx, a.operationId!, "orders.resync")).toBeNull();
    expect(await confirmedOperationIdOfKind(env.ctx(DEMO_STAFF), a.operationId!, "orders.revalidate")).toBeNull();
  });
});
