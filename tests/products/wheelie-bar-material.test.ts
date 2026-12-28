/** Заповнення матеріалу WHEELIE BAR фоновим завданням: лише порожнє, один раз, без змін замовлень і сповіщень. */
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLog, issues, orderLineItems, orders, products, productVariants } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { updateVariantCustomsData } from "~/modules/orders/workflow.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { applyWheelieBarMaterial, loadMaterialQuestions } from "~/modules/products/wheelie-bar-material.server";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

type VariantOver = Partial<typeof productVariants.$inferInsert>;
async function addProduct(title: string, variants: VariantOver[], over: Partial<typeof products.$inferInsert> = {}) {
  const [p] = await env.handle.db.insert(products).values({ title, status: "ACTIVE", ...over }).returning();
  const rows = await env.handle.db
    .insert(productVariants)
    .values(variants.map((v, i) => ({ productId: p!.id, title: `Variant ${i}`, price: "120.00", currency: "EUR", ...v })))
    .returning();
  return rows.map((r) => r.id);
}
const materialOf = async (id: string) => {
  const [v] = await env.handle.db.select().from(productVariants).where(eq(productVariants.id, id));
  return effectiveVariant(v!).material;
};
const run = () => applyWheelieBarMaterial(env.ctx(SYSTEM_ACTOR));

describe("applyWheelieBarMaterial", () => {
  let bars: string[] = [];
  it("fills only empty WHEELIE BAR variants, keeps existing values and other overrides, writes the audit as the system", async () => {
    bars = await addProduct("ONE TUNNE WHEELIE BAR", [
      { customsOverrides: { hsCode: "8714100000", weightGrams: 1800 } },
      {},
      { material: "steel" }, // з Shopify, інше написання
      { customsOverrides: { material: "Stainless steel" } },
    ]);
    const [roller] = await addProduct("WHEELIE BAR ROLLERS", [{}]);
    const [box] = await addProduct("ONE TUNNE WINTER BOX", [{}]);
    const [archived] = await addProduct("ONE TUNNE WHEELIE BAR old", [{}], { status: "ARCHIVED" });

    const report = await run();
    expect(report).toMatchObject({ filled: 3, alreadySet: 2, cleared: 0, ask: [{ title: "WHEELIE BAR ROLLERS", variants: 1, reason: "accessory", word: "rollers" }] });
    expect(report.others.map((o) => o.title)).toContain("ONE TUNNE WINTER BOX");
    expect(await Promise.all(bars.map(materialOf))).toEqual(["Steel", "Steel", "steel", "Stainless steel"]);
    expect(await materialOf(archived!)).toBe("Steel");
    expect(await materialOf(roller!)).toBeNull();
    expect(await materialOf(box!)).toBeNull();
    const [first] = await env.handle.db.select().from(productVariants).where(eq(productVariants.id, bars[0]!));
    expect(first!.customsOverrides).toEqual({ hsCode: "8714100000", weightGrams: 1800, material: "Steel" });
    expect(first!.material).toBeNull(); // колонка Shopify не змінюється

    const audit = await env.handle.db.select().from(auditLog).where(and(eq(auditLog.entityId, bars[0]!), eq(auditLog.action, "product.customs_updated")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "system", actorId: "system", details: { fields: ["material"], via: "material_rule" } });
  });

  it("is idempotent; a value cleared by the owner is not put back; a new variant is filled", async () => {
    expect(await run()).toMatchObject({ filled: 0, alreadySet: 5, cleared: 0 });
    await updateVariantCustomsData(env.ctx(OWNER), bars[1]!, {});
    expect(await run()).toMatchObject({ filled: 0, alreadySet: 4, cleared: 1 });
    expect(await materialOf(bars[1]!)).toBeNull();
    const [p] = await env.handle.db.select({ productId: productVariants.productId }).from(productVariants).where(eq(productVariants.id, bars[0]!));
    const [added] = await env.handle.db.insert(productVariants).values({ productId: p!.productId, title: "New", price: "120.00", currency: "EUR" }).returning();
    expect(await run()).toMatchObject({ filled: 1 });
    expect(await materialOf(added!.id)).toBe("Steel");
  });

  it("orders are neither re-checked nor changed (material is not part of the data check)", async () => {
    const [bar] = await addProduct("ONE TUNNE WHEELIE BAR V3", [{}]);
    const values = Array.from({ length: 5 }, (_, i) => ({
      id: randomUUID(), source: "shopify" as const, shopifyOrderId: `gid://shopify/Order/99${i}`, orderNumber: `W${i}`, status: "paid" as const,
      currency: "EUR", subtotal: "120.00", total: "120.00", shipCountryCode: "DE", shipPostalCode: "1",
    }));
    await env.handle.db.insert(orders).values(values);
    await env.handle.db.insert(orderLineItems).values(values.map((o, i) => ({ orderId: o.id, variantId: bar!, shopifyLineItemId: `W${i}`, title: "x", quantity: 1, unitPrice: "120.00", currency: "EUR" })));
    expect(await run()).toMatchObject({ filled: 1 });
    const ids = values.map((o) => o.id);
    const after = await env.handle.db.select({ status: orders.status, version: orders.version, checked: orders.lastValidatedAt }).from(orders).where(inArray(orders.id, ids));
    expect(after).toEqual(values.map(() => ({ status: "paid", version: 1, checked: null })));
    expect(await env.handle.db.select().from(issues).where(inArray(issues.orderId, ids))).toHaveLength(0);
  });

  it("a cheap product with the same name is a question, not steel", async () => {
    const [cheap] = await addProduct("ONE TUNNE WHEELIE BAR CREW", [{ price: "9.00" }]);
    expect(await run()).toMatchObject({ filled: 0 });
    expect(await materialOf(cheap!)).toBeNull();
  });

  it("questions for the owner: active products without a material, with the reason; read only", async () => {
    const before = await env.handle.db.select({ n: sql<number>`count(*)::int` }).from(auditLog);
    const { ask, others } = await loadMaterialQuestions(env.handle.db);
    const of = (title: string) => [...ask, ...others].find((x) => x.title === title);
    expect(of("WHEELIE BAR ROLLERS")).toEqual({ title: "WHEELIE BAR ROLLERS", variants: 1, reason: "accessory", word: "rollers" });
    expect(of("ONE TUNNE WHEELIE BAR CREW")).toMatchObject({ reason: "cheap" });
    expect(of("ONE TUNNE WHEELIE BAR")).toMatchObject({ reason: "cleared", variants: 1 });
    expect(of("ONE TUNNE WINTER BOX")).toMatchObject({ reason: null, word: null });
    expect(others.every((o) => o.reason === null) && ask.every((a) => a.reason !== null)).toBe(true);
    expect(of("ONE TUNNE WHEELIE BAR V3")).toBeUndefined();
    expect(await env.handle.db.select({ n: sql<number>`count(*)::int` }).from(auditLog)).toEqual(before);
  });

  it("staff cannot run it", async () => {
    await expect(applyWheelieBarMaterial(env.ctx(STAFF))).rejects.toThrow();
  });
});
