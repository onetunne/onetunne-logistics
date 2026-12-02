/**
 * Етап 7 (S7-3): паралельність на СПРАВЖНЬОМУ PostgreSQL (TEST_DATABASE_URL; без нього — пропуск):
 * - подвійне (багаторазове) одночасне підтвердження одного перегляду → одна операція, одне завдання (CAS + FOR UPDATE);
 * - одночасне підтвердження двох переглядів одного виду → один queued, другий busy (частковий унікальний індекс);
 * - обробка масової операції паралельно з ручним «Створити накладну» тих самих замовлень → одна активна накладна
 *   на замовлення (createWaybill: блокування рядка + частковий унікальний індекс), елементи — created / already_exists /
 *   in_progress, дублікатів немає.
 * Кожен файл — власна тимчасова база (tests/helpers.ts). Дані вигадані.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq, inArray } from "drizzle-orm";
import { bulkOperations, jobs, shipments } from "~/db/schema";
import { confirmBulkOperation, previewBulkOperation, processBulkOperationChunk, type BulkConfirmResult } from "~/modules/bulk-operations/operations.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import type { TestEnv } from "../../helpers";
import { DEMO_OWNER, FAR_DEADLINE, activeShipmentCount, itemRows, openBulkEnv, productionCtx, validatePaidOrders } from "./helpers";

const PG = Boolean(process.env.TEST_DATABASE_URL);

describe.skipIf(!PG)("bulk operations on PostgreSQL (concurrency)", () => {
  let env: TestEnv;
  let ready: string[];
  beforeAll(async () => {
    env = await openBulkEnv();
    ready = await validatePaidOrders(env);
  }, 180_000);
  afterAll(async () => {
    await env?.close();
  });

  it("8 simultaneous confirmations of one preview → exactly one operation queued and one job", async () => {
    const ctx = productionCtx(env, DEMO_OWNER);
    const p = await previewBulkOperation(ctx, { kind: "orders.revalidate", filter: { status: ["needs_correction"] } });
    if (!p.operationId) throw new Error("expected needs_correction orders in the demo seed");
    const results: BulkConfirmResult[] = await Promise.all(
      Array.from({ length: 8 }, () => confirmBulkOperation(productionCtx(env, DEMO_OWNER), { operationId: p.operationId!, idsSha256: p.idsSha256!, version: 1 })),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).every((r) => !r.ok && (r.reason === "not_previewed" || r.reason === "stale"))).toBe(true);
    expect(await env.handle.db.select().from(jobs).where(eq(jobs.dedupeKey, `bulk:${p.operationId}`))).toHaveLength(1);
    const [op] = await env.handle.db.select().from(bulkOperations).where(eq(bulkOperations.id, p.operationId));
    expect(op).toMatchObject({ status: "queued", version: 2 });
    // Збережений актор demo-owner відновлюється в режимі demo (у робочому режимі такого id немає → відмова).
    expect(await processBulkOperationChunk(env.ctx(DEMO_OWNER), p.operationId, { maxItems: 500, deadlineAt: FAR_DEADLINE() })).toMatchObject({ remaining: 0 });
  }, 60_000);

  it("two previews of the same kind confirmed at once → one queued, the other busy (one active per kind)", async () => {
    const a = await previewBulkOperation(productionCtx(env, DEMO_OWNER), { kind: "waybills.create", filter: {} });
    const b = await previewBulkOperation(productionCtx(env, DEMO_OWNER), { kind: "waybills.create", filter: {} });
    const [ra, rb] = await Promise.all([
      confirmBulkOperation(productionCtx(env, DEMO_OWNER), { operationId: a.operationId!, idsSha256: a.idsSha256!, version: 1 }),
      confirmBulkOperation(productionCtx(env, DEMO_OWNER), { operationId: b.operationId!, idsSha256: b.idsSha256!, version: 1 }),
    ]);
    expect([ra, rb].filter((r) => r.ok)).toHaveLength(1);
    expect([ra, rb].find((r) => !r.ok)).toEqual({ ok: false, reason: "busy" });
    const active = await env.handle.db.select().from(bulkOperations).where(inArray(bulkOperations.status, ["queued", "running"]));
    expect(active).toHaveLength(1);
  }, 60_000);

  it("bulk processing racing manual 'Create waybill' clicks on the same orders → one active waybill per order", async () => {
    const [op] = await env.handle.db.select().from(bulkOperations).where(inArray(bulkOperations.status, ["queued"]));
    expect(op?.kind).toBe("waybills.create");
    const itemsBefore = await itemRows(env, op!.id);
    const orderIds = itemsBefore.map((i) => i.orderId);
    expect(orderIds.length).toBeGreaterThan(1);
    const manual = orderIds.map((id) => createWaybill(env.ctx(DEMO_OWNER), id, { source: "manual" }).then((r) => r.kind));
    const [bulk, ...manualKinds] = await Promise.all([
      processBulkOperationChunk(env.ctx(DEMO_OWNER), op!.id, { maxItems: 500, deadlineAt: FAR_DEADLINE() }),
      ...manual,
    ]);
    expect(bulk.remaining).toBe(0);
    for (const k of manualKinds) expect(["created", "already_exists", "blocked"]).toContain(k);
    const counts = await activeShipmentCount(env, orderIds);
    expect(orderIds.every((id) => counts.get(id) === 1)).toBe(true);
    const all = await env.handle.db.select({ id: shipments.id }).from(shipments).where(inArray(shipments.orderId, orderIds));
    expect(all).toHaveLength(orderIds.length);
    const items = await itemRows(env, op!.id);
    for (const i of items) expect(["created", "already_exists", "blocked.in_progress", "blocked.waybill_active"]).toContain(i.resultCode);
    expect(ready.length).toBeGreaterThan(0);
  }, 120_000);
});
