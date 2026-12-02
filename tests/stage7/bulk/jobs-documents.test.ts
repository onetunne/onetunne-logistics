/**
 * Етап 7 (S7-3): фонові завдання bulk.operation / commands.purge через справжній обробник черги (runJobsOnce +
 * createSyncHandlers), jobs.last_error лише через jobErrorMessage (без SQL і параметрів), відновлення після збою
 * завдання; друк частинами documents.print (≤ 50 листів/інвойсів, ≤ 25 етикеток, посилання на наявні сторінки друку).
 * Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { bulkOperations, commandJournal, jobs, orders, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { scheduleCommandsPurge } from "~/modules/bulk-operations/jobs.server";
import { confirmBulkOperation, previewBulkOperation } from "~/modules/bulk-operations/operations.server";
import { parseDocs, planDocumentParts } from "~/modules/bulk-operations/documents.server";
import { DOCUMENT_PART_SIZE } from "~/modules/commands/limits";
import { MAX_LABEL_ORDERS, MAX_PRINT_ORDERS } from "~/modules/packing/constants";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, SHOP_STAFF, activeShipmentCount, addStaffMember, insertPaidOrders, itemRows, openBulkEnv, operationRow, productionCtx, validatePaidOrders } from "./helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await openBulkEnv();
}, 120_000);
afterAll(async () => {
  await env.close();
});

function handlers() {
  return createSyncHandlers({ db: env.handle.db, serviceContext: () => productionCtx(env, SYSTEM_ACTOR), admin: async () => ({}) as never });
}

describe("job registry", () => {
  it("bulk.operation and commands.purge are registered in the worker's handler map", () => {
    const h = handlers();
    expect(h[JOB.bulkOperation]).toBeDefined();
    expect(h[JOB.commandsPurge]).toBeDefined();
    expect(JOB.bulkOperation).toBe("bulk.operation");
    expect(JOB.commandsPurge).toBe("commands.purge");
  });
});

describe("bulk.operation job (stored actor, chunks, last_error, resume)", () => {
  it("runs to completion via the queue; a failing chunk stores a sanitised last_error and the retry resumes without duplicates", async () => {
    await addStaffMember(env);
    const ready = await validatePaidOrders(env);
    const ctx = productionCtx(env, SHOP_STAFF);
    const p = await previewBulkOperation(ctx, { kind: "waybills.create", filter: {} });
    expect(await confirmBulkOperation(ctx, { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })).toMatchObject({ ok: true });

    // Збій посеред обробки: таблиця елементів недоступна → помилка запиту бази.
    await env.handle.db.execute(sql`alter table bulk_operation_items rename to bulk_operation_items_off`);
    try {
      expect(await runJobsOnce(env.handle.db, handlers(), { limit: 1 })).toBe(1);
    } finally {
      await env.handle.db.execute(sql`alter table bulk_operation_items_off rename to bulk_operation_items`);
    }
    const [failed] = await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `bulk:${p.operationId}`));
    expect(failed).toMatchObject({ status: "queued", attempts: 1 });
    expect(failed!.lastError).toBeTruthy();
    expect(failed!.lastError!).not.toMatch(/select|update|bulk_operation|params|\$1/i);
    expect(failed!.lastError!).not.toContain(p.operationId!);

    // Повтор (після паузи) — продовження з того самого місця, до кінця; продовження ставить себе саме.
    await env.handle.db.update(jobs).set({ runAt: new Date(Date.now() - 1000) }).where(eq(jobs.id, failed!.id));
    for (let i = 0; i < 10; i++) {
      await runJobsOnce(env.handle.db, handlers(), { limit: 5 });
      if ((await operationRow(env, p.operationId!)).status !== "running") break;
    }
    const op = await operationRow(env, p.operationId!);
    expect(op.status).toBe("completed");
    const items = await itemRows(env, p.operationId!);
    expect(items.every((i) => i.status === "done")).toBe(true);
    const counts = await activeShipmentCount(env, ready);
    expect(ready.every((id) => counts.get(id) === 1)).toBe(true);
    // Завдання — succeeded / failed(superseded), жодного в черзі для цієї операції.
    const left = await env.handle.db.select().from(jobs).where(and(eq(jobs.type, JOB.bulkOperation), eq(jobs.status, "queued")));
    expect(left).toHaveLength(0);
  }, 120_000);

  it("commands.purge: reschedules itself (+24 h, dedupe) and purges old journal rows and expired previews", async () => {
    const old = new Date(Date.now() - 200 * 24 * 3600 * 1000);
    await env.handle.db.insert(commandJournal).values([
      { channel: "sidekick", tool: "ot_help", actorId: "shopify:1", actorRole: "staff", outcome: "ok", durationMs: 5, at: old },
      { channel: "sidekick", tool: "ot_help", actorId: "shopify:1", actorRole: "staff", outcome: "ok", durationMs: 5 },
    ]);
    const stale = await previewBulkOperation({ ...env.ctx(DEMO_OWNER), now: () => old }, { kind: "orders.revalidate", filter: {} });
    expect(await scheduleCommandsPurge(env.handle.db, { delayMs: -1000 })).toBe(true);
    expect(await scheduleCommandsPurge(env.handle.db, { delayMs: -1000 })).toBe(false); // dedupe
    expect(await runJobsOnce(env.handle.db, handlers(), { limit: 1 })).toBe(1);
    expect(await env.handle.db.select().from(commandJournal)).toHaveLength(1);
    if (stale.operationId) expect((await operationRow(env, stale.operationId)).status).toBe("expired");
    const next = await env.handle.db.select().from(jobs).where(and(eq(jobs.type, JOB.commandsPurge), eq(jobs.status, "queued")));
    expect(next).toHaveLength(1);
    expect(next[0]!.runAt.getTime()).toBeGreaterThan(Date.now() + 23 * 3600 * 1000);
  });
});

describe("documents.print — parts with the existing print limits", () => {
  it("parts of ≤ 50 (slips/invoices) and ≤ 25 (labels) in queue order, linking to the existing print routes", async () => {
    const e2 = await openBulkEnv();
    try {
      await insertPaidOrders(e2, 60, "#Q");
      const rows = await e2.handle.db.select({ id: orders.id, n: orders.orderNumber }).from(orders).where(sql`${orders.orderNumber} like '#Q%'`);
      await e2.handle.db.update(orders).set({ status: "waybill_created" }).where(inArray(orders.id, rows.map((r) => r.id)));
      // Один терміновий — перший у черзі (пріоритет ↓, дата ↑), як на сторінках друку.
      const urgent = rows.find((r) => r.n === "#Q0060")!;
      await e2.handle.db.update(orders).set({ priority: 2 }).where(eq(orders.id, urgent.id));
      await e2.handle.db.insert(shipments).values(
        rows.map((r, i) => ({ orderId: r.id, carrierCode: "test", mode: "test" as const, status: "created" as const, carrierReference: `OT-Q-${i}`, waybillNumber: `TEST${i}`, createdBy: "test" })),
      );
      expect(DOCUMENT_PART_SIZE).toEqual({ packing: MAX_PRINT_ORDERS, invoice: MAX_PRINT_ORDERS, labels: MAX_LABEL_ORDERS });
      const plan = await planDocumentParts(e2.ctx(DEMO_OWNER), {}, parseDocs("packing,invoice,labels"));
      // Демо-замовлення #0998 теж у черзі (накладна створена).
      expect(plan.ready).toBe(61);
      expect(plan.printParts.map((p) => p.count)).toEqual([50, 11]);
      expect(plan.labelParts.map((p) => p.count)).toEqual([25, 25, 11]);
      expect(plan.printParts[0]!.firstOrderNumber).toBe("#Q0060");
      expect(plan.printParts[0]!.path).toMatch(/^picking\/print\?ids=[0-9a-f-]{36}(,[0-9a-f-]{36}){49}&docs=slip,invoice$/);
      expect(plan.labelParts[0]!.path).toMatch(/^picking\/labels\?ids=[0-9a-f-]{36}(,[0-9a-f-]{36}){24}$/);
      const invoiceOnly = await planDocumentParts(e2.ctx(DEMO_OWNER), { country: "DE" }, parseDocs("invoice"));
      expect(invoiceOnly.labelParts).toEqual([]);
      expect(invoiceOnly.printParts.every((p) => p.path.endsWith("&docs=invoice"))).toBe(true);
      // Явні номери: замовлення не з черги — проблемне з причиною.
      const mixed = await planDocumentParts(e2.ctx(DEMO_OWNER), { orderNumbers: ["#Q0001", "#1001"] }, parseDocs(null));
      expect(mixed.ready).toBe(1);
      expect(mixed.blockedOrders).toEqual([expect.objectContaining({ orderNumber: "#1001", code: "blocked.status" })]);
      expect(parseDocs("labels,unknown")).toEqual(["labels"]);
      expect(parseDocs("")).toEqual(["packing", "invoice", "labels"]);
    } finally {
      await e2.close();
    }
  }, 120_000);
});

describe("bulk operations table is not touched by the job registry in demo", () => {
  it("demo confirmation enqueues no job", async () => {
    const p = await previewBulkOperation(env.ctx(DEMO_OWNER), { kind: "orders.revalidate", filter: { status: ["needs_correction", "paid"] } });
    if (!p.operationId) return;
    await confirmBulkOperation(env.ctx(DEMO_OWNER), { operationId: p.operationId, idsSha256: p.idsSha256!, version: 1 });
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `bulk:${p.operationId}`))).toHaveLength(0);
    await env.handle.db.update(bulkOperations).set({ status: "cancelled", finishedAt: new Date(), version: 3 }).where(eq(bulkOperations.id, p.operationId));
  });
});
