/**
 * Комплектація (пакет B): Shopify змінив позиції замовлення, яке вже взяли / зібрали ДО накладної → комплектацію скинуто
 * (shopify-sync/sync.server.ts → resetPickingOnLinesChange). Справжній потік етапу 2: webhook → черга → обробник перечитує
 * замовлення через імітацію Admin API (tests/stage2/fixtures.ts). Дані вигадані, мережі немає.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, orderChanges, orderLineItems, orderPacking, orders } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import { makeActor } from "~/domain/permissions";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { PICKING_RESET_REASON } from "~/modules/packing/picking-lifecycle.server";
import { confirmPicked, loadPickingState, takePicking } from "~/modules/packing/picking.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { recordInstallation } from "~/modules/shopify-sync/sync.server";
import { handleShopifyWebhook } from "~/modules/shopify-sync/webhooks.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { fakeAdmin, gqlOrder, gqlProduct } from "../../stage2/fixtures";

const SHOP = "ot-picking-test.myshopify.com";
const W1 = makeActor({ id: "picker-sync-1", displayName: "Fictional Picker", role: "staff" });

let h: DatabaseHandle;
let store: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let ctx: ServiceContext;
let handlers: ReturnType<typeof createSyncHandlers>;
let hook = 0;

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  store = { orders: new Map(), products: new Map() };
  const fake = fakeAdmin(store);
  ctx = { mode: "production", db: h.db, actor: OWNER, carriers: createDemoCarriers(h.db), shopify: new QueueingShopifyGateway(h.db, async () => SHOP), now: () => new Date() };
  handlers = createSyncHandlers({ db: h.db, serviceContext: () => ctx, admin: async () => fake.admin });
  store.products.set("gid://shopify/Product/1", gqlProduct(1));
  await recordInstallation(h.db, SHOP, "read_orders,read_products");
  await run();
}, 120_000);
afterAll(async () => {
  await h?.close();
});

const run = () => runJobsOnce(h.db, handlers, { limit: 100 });
const webhook = (topic: string, gid: string) => handleShopifyWebhook(h.db, { topic, shop: SHOP, webhookId: `wh-picking-${++hook}`, payload: { admin_graphql_api_id: gid } });
const line = (n: number, over: Partial<GqlOrder["lineItems"]["nodes"][number]> = {}) => ({ ...gqlOrder(n).lineItems.nodes[0]!, ...over });
async function orderOf(gid: string) {
  const [row] = await h.db.select().from(orders).where(eq(orders.shopifyOrderId, gid));
  return row!;
}
async function packingOf(orderId: string) {
  return h.db.select().from(orderPacking).where(eq(orderPacking.orderId, orderId));
}

describe("Shopify line change during pre-waybill picking", () => {
  it("a quantity change resets taken + picked picking to the queue, with history and a reset mark; other updates do not", async () => {
    const gid = "gid://shopify/Order/7101";
    store.orders.set(gid, gqlOrder(7101, { lineItems: { nodes: [line(7101, { quantity: 1 })] } }));
    await webhook("ORDERS_PAID", gid);
    await run();
    const order = await orderOf(gid);
    expect(["paid", "awaiting_review", "needs_correction"]).toContain(order.status);

    const wctx = { ...ctx, actor: W1 };
    expect((await takePicking(wctx, order.id)).kind).toBe("taken");
    expect((await confirmPicked(wctx, order.id)).kind).toBe("picked");

    // Оновлення без зміни позицій (лише примітка) — комплектація лишається.
    store.orders.set(gid, gqlOrder(7101, { updatedAt: "2026-11-21T10:00:00Z", note: "Fictional note", lineItems: { nodes: [line(7101, { quantity: 1 })] } }));
    await webhook("ORDERS_UPDATED", gid);
    await run();
    expect((await packingOf(order.id))[0]).toMatchObject({ status: "in_progress", startedBy: W1.id, pickedBy: W1.id });

    // Shopify змінив кількість — зібране для старих позицій недійсне.
    store.orders.set(gid, gqlOrder(7101, { updatedAt: "2026-11-22T10:00:00Z", note: "Fictional note", lineItems: { nodes: [line(7101, { quantity: 2 })] } }));
    await webhook("ORDERS_UPDATED", gid);
    await run();
    const [lineRow] = await h.db.select().from(orderLineItems).where(eq(orderLineItems.orderId, order.id));
    expect(lineRow!.quantity).toBe(2);
    const [packing] = await packingOf(order.id);
    expect(packing).toMatchObject({ status: "queued", startedBy: null, startedAt: null, pickedBy: null, pickedAt: null, packedAt: null });
    const history = await h.db
      .select()
      .from(orderChanges)
      .where(and(eq(orderChanges.orderId, order.id), eq(orderChanges.field, "picking")));
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ reason: PICKING_RESET_REASON, source: "shopify_sync", oldValue: W1.displayName });
    const [audit] = await h.db.select().from(auditLog).where(and(eq(auditLog.entityId, order.id), eq(auditLog.action, "packing.picking_reset")));
    expect(audit!.details).toMatchObject({ previousStatus: "in_progress", picked: true, reason: "lines_changed" });
    const state = await loadPickingState(h.db, order.id);
    expect(state.resetByShopifyAt).toBeInstanceOf(Date);
    expect(state.taken).toBeNull();
    expect((await orderOf(gid)).status).toBe(order.status);

    // Узяли знову — позначка зникає.
    expect((await takePicking(wctx, order.id)).kind).toBe("taken");
    expect((await loadPickingState(h.db, order.id)).resetByShopifyAt).toBeNull();
  });
});
