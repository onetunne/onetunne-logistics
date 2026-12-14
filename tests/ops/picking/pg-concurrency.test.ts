/**
 * Комплектація (пакет B) на справжньому PostgreSQL: паралельні запити реально конкурують (PGlite має одне з'єднання й
 * виконує транзакції послідовно). Без TEST_DATABASE_URL файл пропускається. Дані вигадані (демо-замовлення).
 *
 * - 8 працівників одночасно «Взяти» одне замовлення → один виконавець (одне пакування, одна подія «узято»), решта
 *   бачать його ім'я;
 * - 8 одночасних «Запаковано» до накладної → одне «запаковано», матеріали списано рівно один раз, статус без змін;
 * - «Запаковано» паралельно зі створенням накладної → без взаємоблокування, стан узгоджений, списання — один раз.
 */
import { and, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, inventoryMovements, orderPacking, orders } from "~/db/schema";
import { makeActor } from "~/domain/permissions";
import { DomainError } from "~/lib/errors";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { packPicking, pickingMaterialsPlan, takePicking } from "~/modules/packing/picking.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { OWNER, createTestEnv, type TestEnv } from "../../helpers";

const WORKERS = Array.from({ length: 8 }, (_, i) => makeActor({ id: `pg-picker-${i + 1}`, displayName: `Fictional Picker ${i + 1}`, role: "staff" }));
const HOLDER = WORKERS[0]!;

describe.skipIf(!process.env.TEST_DATABASE_URL)("picking row locks on PostgreSQL", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv();
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  const statusOf = async (id: string) => (await env.handle.db.select({ s: orders.status }).from(orders).where(eq(orders.id, id)))[0]!.s;
  const packingsOf = (id: string) => env.handle.db.select().from(orderPacking).where(eq(orderPacking.orderId, id));
  const consumed = (packingId: string) => env.handle.db.select().from(inventoryMovements).where(like(inventoryMovements.idempotencyKey, `material:${packingId}:%`));

  it("8 workers take the same order at once → one holder, the others see who holds it", async () => {
    const id = await env.orderId("#1005");
    const results = await Promise.all(WORKERS.map((w) => takePicking(env.ctx(w), id, { via: "telegram" })));
    const winners = results.flatMap((r, i) => (r.kind === "taken" ? [WORKERS[i]!] : []));
    expect(winners).toHaveLength(1);
    for (const r of results.filter((x) => x.kind !== "taken")) expect(r).toMatchObject({ kind: "taken_by_other", name: winners[0]!.displayName });
    const rows = await packingsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "in_progress", startedBy: winners[0]!.id });
    const started = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, "packing.started")));
    expect(started).toHaveLength(1);
    expect(await statusOf(id)).toBe("paid");
  });

  it("8 concurrent «Packed» before the waybill → one packed, materials consumed once, order status unchanged", async () => {
    const id = await env.orderId("#1012");
    expect(await takePicking(env.ctx(HOLDER), id)).toMatchObject({ kind: "taken" });
    const plan = await pickingMaterialsPlan(env.handle.db, id);
    const results = await Promise.all(Array.from({ length: 8 }, () => packPicking(env.ctx(HOLDER), id, { expectedMaterials: plan.key })));
    expect(results.filter((r) => r.kind === "packed")).toHaveLength(1);
    expect(results.filter((r) => r.kind === "already_packed")).toHaveLength(7);
    const [packing] = await packingsOf(id);
    expect(packing).toMatchObject({ status: "packed", packedBy: HOLDER.id, pickedBy: HOLDER.id });
    const movements = await consumed(packing!.id);
    expect(movements.length).toBeGreaterThan(0);
    expect(new Set(movements.map((m) => m.stockItemId)).size).toBe(movements.length);
    expect(await statusOf(id)).toBe("paid");
  });

  it("«Packed» racing the waybill creation never deadlocks; the order ends packed with materials consumed once", async () => {
    const id = await env.orderId("#1002");
    await validateOrderById(env.ctx(OWNER), id);
    expect(await takePicking(env.ctx(HOLDER), id)).toMatchObject({ kind: "taken" });
    const plan = await pickingMaterialsPlan(env.handle.db, id);
    const [pack, waybill] = await Promise.allSettled([
      packPicking(env.ctx(HOLDER), id, { expectedMaterials: plan.key }),
      createWaybill(env.ctx(OWNER), id, { source: "manual" }),
    ]);
    for (const s of [pack, waybill]) {
      if (s.status === "rejected") {
        expect(String((s.reason as Error)?.message ?? s.reason)).not.toMatch(/deadlock/i);
        expect(s.reason).toBeInstanceOf(DomainError);
      }
    }
    expect(waybill).toMatchObject({ status: "fulfilled", value: { kind: "created" } });
    const [packing] = await packingsOf(id);
    if (pack.status === "fulfilled") {
      // «Запаковано» встигло до накладної → накладна перевела замовлення в «Запаковано».
      expect(await statusOf(id)).toBe("packed");
    } else {
      // Накладна створювалася → «Запаковано» відмовлено (нічого не списано); з накладною — «Очікує комплектації».
      expect((pack.reason as DomainError).code).toBe("packing.error.waybillInProgress");
      expect(await consumed(packing!.id)).toHaveLength(0);
      expect(await statusOf(id)).toBe("awaiting_picking");
      expect(await packPicking(env.ctx(HOLDER), id, { expectedMaterials: (await pickingMaterialsPlan(env.handle.db, id)).key })).toMatchObject({ kind: "packed", stage: "after_waybill" });
      expect(await statusOf(id)).toBe("packed");
    }
    const movements = await consumed(packing!.id);
    expect(movements.length).toBeGreaterThan(0);
    expect(new Set(movements.map((m) => m.stockItemId)).size).toBe(movements.length);
  });
});
