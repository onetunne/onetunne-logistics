/** Зміна даних товару повторно перевіряє лише замовлення, які вже перевіряли; нові («Оплачено», ручний режим) не чіпає. */
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { issues, orderLineItems, orders, products, productVariants } from "~/db/schema";
import { updateVariantCustomsData, validateOrderById } from "~/modules/orders/workflow.server";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv();
});
afterAll(() => env.close());

it("never-checked orders stay new; checked ones are re-checked", async () => {
  const db = env.handle.db;
  const [p] = await db.insert(products).values({ title: "Test product", status: "ACTIVE" }).returning();
  const [v] = await db.insert(productVariants).values({ productId: p!.id, title: "V", price: "10.00", currency: "EUR" }).returning();
  const values = [0, 1].map((i) => ({
    id: randomUUID(), source: "shopify" as const, shopifyOrderId: `gid://shopify/Order/88${i}`, orderNumber: `E${i}`, status: "paid" as const,
    currency: "EUR", subtotal: "10.00", total: "10.00", email: "buyer@example.com", shipFirstName: "Test", shipLastName: "Buyer",
    shipAddress1: "Beispielweg 1", shipCity: "Berlin", shipPostalCode: "10115", shipCountryCode: "DE", shipPhone: "+4915123456789",
  }));
  await db.insert(orders).values(values);
  await db.insert(orderLineItems).values(values.map((o, i) => ({ orderId: o.id, variantId: v!.id, shopifyLineItemId: `E${i}`, title: "x", quantity: 1, unitPrice: "10.00", currency: "EUR" })));
  const [fresh, checked] = values.map((o) => o.id);
  await validateOrderById(env.ctx(OWNER), checked!);
  const open = async (id: string) => (await db.select({ code: issues.code, status: issues.status }).from(issues).where(eq(issues.orderId, id))).filter((i) => i.status === "open").map((i) => i.code).sort();
  expect(await open(checked!)).toContain("PRODUCT_HS_CODE_MISSING");

  const r = await updateVariantCustomsData(env.ctx(OWNER), v!.id, { hsCode: "8714100000", countryOfOrigin: "UA", customsDescription: "Test part", weightGrams: 500 });
  expect(r.revalidated).toBe(1);
  expect(await open(checked!)).toEqual([]);
  const rows = await db.select({ id: orders.id, status: orders.status, version: orders.version, at: orders.lastValidatedAt }).from(orders).where(inArray(orders.id, [fresh!, checked!]));
  expect(rows.find((o) => o.id === fresh)).toMatchObject({ status: "paid", version: 1, at: null });
  expect(rows.find((o) => o.id === checked)?.status).toBe("awaiting_review");
});
