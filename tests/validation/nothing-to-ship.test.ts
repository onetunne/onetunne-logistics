/** Усі товари повернуто (Shopify: fulfillment_not_required): замовлення не проблема й не «чекає накладну». Дані вигадані. */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { issues, orderLineItems, orders } from "~/db/schema";
import { delayCondition } from "~/modules/bulk-operations/filter.server";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { closeDataIssuesOfShippedOrders } from "~/modules/problems/shipped-orders.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";

let env: TestEnv;
let id: string;
beforeAll(async () => {
  env = await createTestEnv();
  id = await env.orderId("#1003");
  await env.handle.db.update(orderLineItems).set({ currentQuantity: 0 }).where(eq(orderLineItems.orderId, id));
});
afterAll(() => env.close());

const open = async () => (await env.handle.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")))).map((i) => i.code);
const set = (patch: Partial<typeof orders.$inferInsert>) => env.handle.db.update(orders).set(patch).where(eq(orders.id, id));
const waits = async () => (await env.handle.db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, id), delayCondition("waiting_waybill", new Date())))).length;

it("no open problems, no waiting for a waybill, no waybill; the status stays", async () => {
  await set({ status: "needs_correction", fulfillmentStatus: "unfulfilled", placedAt: new Date(Date.now() - 20 * 86_400_000) });
  await validateOrderById(env.ctx(OWNER), id);
  expect(await open()).toContain("ORDER_NO_ITEMS");
  expect(await waits()).toBe(1);

  await set({ fulfillmentStatus: "fulfillment_not_required" });
  expect(await waits()).toBe(0);
  expect(await closeDataIssuesOfShippedOrders(env.handle.db)).toBeGreaterThan(0);
  expect(await open()).toEqual([]);
  expect(await validateOrderById(env.ctx(OWNER), id)).toMatchObject({ status: "needs_correction", issueCount: 0, blocking: true });
  expect(await open()).toEqual([]);
  await set({ status: "awaiting_review" });
  expect(await createWaybill(env.ctx(OWNER), id)).toMatchObject({ kind: "blocked", reason: "validation" });
});

it("an item added back is checked again", async () => {
  await env.handle.db.update(orderLineItems).set({ currentQuantity: 1 }).where(eq(orderLineItems.orderId, id));
  await set({ fulfillmentStatus: "unfulfilled" });
  expect((await validateOrderById(env.ctx(OWNER), id)).status).toBe("awaiting_review");
});
