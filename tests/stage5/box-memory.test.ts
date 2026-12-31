/**
 * Пам'ять коробок для нестандартного складу (рішення власника 31.12.2026): людина обирає один раз — далі той самий склад
 * отримує коробку автоматично в накладній, пакуванні й ціні; правило власника, інший склад і чужі дані не зачіпаються.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, orderLineItems, orders, packagingMaterials, productVariants, products } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import { loadLineItems, loadOrderRow } from "~/modules/orders/repository.server";
import { compositionKey, type MemoryLine } from "~/modules/packaging/box-memory";
import { forgetBox, listBoxMemory } from "~/modules/packaging/box-memory.server";
import { createMaterial } from "~/modules/packaging/materials.server";
import { planParcelBox, selectBoxForOrder } from "~/modules/packaging/parcel.server";
import { defaultBoxFor, saveOrderParcel } from "~/modules/packing/packing.server";
import { NO_BOX_RULES } from "~/modules/settings/schema";
import { loadSettings } from "~/modules/settings/settings.server";
import { saveWarehouseSettings } from "~/modules/warehouse/settings.server";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";

const line = (productId: string | undefined, quantity = 1, weightGrams: number | null = 100, currentQuantity: number | null = null): MemoryLine => ({
  quantity,
  currentQuantity,
  variant: { productId, weightGrams, lengthMm: null, widthMm: null, heightMm: null },
});

describe("compositionKey", () => {
  it("the same goods in any order and split over lines are one composition; quantity, weight and product matter", () => {
    const key = compositionKey([line("a", 2), line("b")]);
    expect(compositionKey([line("b"), line("a"), line("a")])).toBe(key);
    expect(compositionKey([line("a", 3, 100, 2), line("b"), line("c", 1, 5, 0)])).toBe(key); // повернені одиниці не їдуть
    for (const other of [[line("a", 2)], [line("a", 2), line("b", 2)], [line("a", 2, 900), line("b")], [line("a", 2), line("c")]]) expect(compositionKey(other)).not.toBe(key);
  });
  it("goods the app does not know, or nothing to ship → no key", () => {
    expect(compositionKey([line("a"), { quantity: 1, variant: null }])).toBeNull();
    expect(compositionKey([])).toBeNull();
    expect(compositionKey(Array.from({ length: 21 }, (_, i) => line(`p${i}`)))).toBeNull();
  });
});

describe("remembering a box", () => {
  let env: TestEnv;
  const ids: Record<"bar" | "damper", string> = { bar: "", damper: "" };
  const box: Record<"main" | "large" | "small", string> = { main: "", large: "", small: "" };
  const order: Record<"first" | "second" | "third", string> = { first: "", second: "", third: "" };
  const db = () => env.handle.db;
  const choose = async (id: string, boxId: string, actor = STAFF) =>
    saveOrderParcel(env.ctx(actor), id, { expectedVersion: (await loadOrderRow(db(), id)).version, boxMaterialId: boxId });
  const pick = async (id: string) => {
    const s = await selectBoxForOrder(db(), id);
    return { reason: s.reason, box: s.box?.id ?? null };
  };
  const fill = async (id: string, goods: Array<["bar" | "damper", number]>) => {
    const items = await loadLineItems(db(), id);
    await db().delete(orderLineItems).where(eq(orderLineItems.orderId, id));
    await db().insert(orderLineItems).values(goods.map(([g, quantity]) => ({ orderId: id, title: g, quantity, unitPrice: items[0]!.unitPrice, currency: items[0]!.currency, variantId: ids[g] })));
    await db().update(orders).set({ status: "paid", parcelBoxMaterialId: null, parcelLengthMm: null, parcelWidthMm: null, parcelHeightMm: null }).where(eq(orders.id, id));
  };

  beforeAll(async () => {
    env = await createTestEnv();
    for (const [key, title, grams] of [["bar", "WHEELIE BAR | G2 | G4", 1800], ["damper", "Steering Damper", 100]] as const) {
      const [p] = await db().insert(products).values({ title, status: "ACTIVE" }).returning();
      const [v] = await db().insert(productVariants).values({ productId: p!.id, title: "Black", price: "20.00", currency: "EUR", weightGrams: grams }).returning();
      ids[key] = v!.id;
    }
    await db().update(packagingMaterials).set({ active: false });
    for (const [key, mm] of [["main", [440, 140, 70]], ["large", [400, 240, 210]], ["small", [260, 120, 50]]] as const)
      box[key] = (await createMaterial(env.ctx(OWNER), { code: `m-${key}`, name: key, kind: "box", innerLengthMm: mm[0], innerWidthMm: mm[1], innerHeightMm: mm[2] })).id;
    const { values, versions } = await loadSettings(db());
    expect((await saveWarehouseSettings(env.ctx(OWNER), { ...values.warehouse, boxRules: { ...NO_BOX_RULES, bar: "m-main" } }, versions.warehouse)).result.ok).toBe(true);
    const free = [];
    for (const n of ["#1001", "#1002", "#1003", "#1004", "#1005", "#1006"]) {
      const id = await env.orderId(n).catch(() => null);
      if (id && !(await db().query.shipments.findFirst({ where: (s, q) => q.eq(s.orderId, id) })) && !(await db().query.orderPacking.findFirst({ where: (s, q) => q.eq(s.orderId, id) }))) free.push(id);
    }
    [order.first, order.second, order.third] = free as [string, string, string];
    expect(order.third).toBeTruthy();
    for (const id of Object.values(order)) await fill(id, [["bar", 1], ["damper", 1]]);
  });
  afterAll(() => env.close());

  it("before the first choice nothing is guessed", async () => {
    expect((await pick(order.first)).reason).toBe("weight_only");
    expect((await planParcelBox(db(), await loadOrderRow(db(), order.first))).box).toBeNull();
  });

  it("a worker chooses once → the next order with the same goods gets that box in the waybill and in packing", async () => {
    expect(await choose(order.first, box.large)).toMatchObject({ remembered: true });
    expect(await pick(order.second)).toEqual({ reason: "remembered", box: box.large });
    const next = await loadOrderRow(db(), order.second);
    expect(await planParcelBox(db(), next)).toMatchObject({ autoReason: "remembered", box: { source: "auto_box", code: "m-large" } });
    expect(await defaultBoxFor(db(), next, null)).toBe(box.large);
    expect(await listBoxMemory(db())).toMatchObject([{ boxId: box.large, goods: "1× WHEELIE BAR | G2 | G4 + 1× Steering Damper" }]);
    expect(await db().select().from(auditLog).where(and(eq(auditLog.entityId, order.first), eq(auditLog.action, "packaging.box_remembered")))).toHaveLength(1);
  });

  it("taking the suggested box adds nothing; another box replaces the memory; a different quantity is another set", async () => {
    expect(await choose(order.second, box.large)).toMatchObject({ remembered: false });
    expect(await choose(order.third, box.main)).toMatchObject({ remembered: true });
    expect((await listBoxMemory(db())).map((e) => e.boxId)).toEqual([box.main]);
    await fill(order.second, [["bar", 1], ["damper", 2]]);
    expect((await pick(order.second)).reason).toBe("weight_only");
  });

  it("a one-off box for an order the owner's rule covers does not change later orders", async () => {
    await fill(order.first, [["bar", 1]]);
    await fill(order.second, [["bar", 1]]);
    expect(await choose(order.first, box.large)).toMatchObject({ remembered: false });
    expect(await pick(order.second)).toEqual({ reason: "rule", box: box.main });
  });

  it("a box taken out of use or too weak is not used; a box without dimensions is not remembered", async () => {
    await fill(order.second, [["bar", 1], ["damper", 1]]);
    expect(await pick(order.second)).toEqual({ reason: "remembered", box: box.main });
    await db().update(packagingMaterials).set({ maxWeightGrams: 500 }).where(eq(packagingMaterials.id, box.main));
    expect((await pick(order.second)).reason).not.toBe("remembered");
    await db().update(packagingMaterials).set({ maxWeightGrams: null, active: false }).where(eq(packagingMaterials.id, box.main));
    expect((await pick(order.second)).reason).not.toBe("remembered");
    await db().update(packagingMaterials).set({ active: true }).where(eq(packagingMaterials.id, box.main));
    const bare = await createMaterial(env.ctx(OWNER), { code: "m-bare", name: "bare", kind: "box" });
    expect(await choose(order.second, bare.id)).toMatchObject({ remembered: false });
  });

  it("a box taken back in the same order was a mistake: it is not kept; taking it back elsewhere keeps the memory", async () => {
    await fill(order.first, [["damper", 7]]);
    await fill(order.second, [["damper", 7]]);
    const clear = async (id: string) => saveOrderParcel(env.ctx(STAFF), id, { expectedVersion: (await loadOrderRow(db(), id)).version, boxMaterialId: null });
    await choose(order.first, box.large);
    await db().update(orders).set({ parcelBoxMaterialId: box.large }).where(eq(orders.id, order.second));
    await clear(order.second);
    expect((await pick(order.second)).reason).toBe("remembered");
    await clear(order.first);
    expect((await pick(order.second)).reason).toBe("weight_only");
  });

  it("two people choosing at once both count", async () => {
    await fill(order.first, [["damper", 3]]);
    await fill(order.second, [["damper", 4]]);
    await Promise.all([choose(order.first, box.large), choose(order.second, box.main, OWNER)]);
    expect((await listBoxMemory(db())).length).toBe(3);
  });

  it("only someone who manages settings can forget it; after that a person chooses again", async () => {
    await fill(order.second, [["bar", 1], ["damper", 1]]);
    const key = compositionKey(await loadLineItems(db(), order.second))!;
    await expect(forgetBox(env.ctx(STAFF), key)).rejects.toThrow(ForbiddenError);
    expect(await forgetBox(env.ctx(OWNER), key)).toBe(true);
    expect(await forgetBox(env.ctx(OWNER), key)).toBe(false);
    expect((await pick(order.second)).reason).toBe("weight_only");
  });
});
