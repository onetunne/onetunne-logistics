/**
 * Трек-номер у Shopify двічі (fulfillmentCreate не має ключа ідемпотентності) — справжня черга завдань і справжній
 * обробник shopify.fulfill_shipment; Admin API — імітація зі СПІЛЬНИМ станом «Shopify» (як справжній магазин для двох
 * екземплярів): створене виконання закриває FO. PGlite (PostgreSQL — з TEST_DATABASE_URL). Дані вигадані.
 *
 * - Shopify виконав fulfillmentCreate, але відповідь загубилася (тайм-аут) → повтор завдання перечитує стан: FO закрите,
 *   виконання з нашим трек-номером є → found_existing, другого виконання немає;
 * - процес загинув посеред виклику (розгортання / перезапуск Render): завдання «running» без власника → через 10 хв його
 *   забирає новий екземпляр → found_existing, другого виконання немає;
 * - повторний запит після запису (ручна передача, страховий прохід) → already_recorded без звернення до Shopify.
 */
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { jobs, orders, shipmentEvents, shipments } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { createCarrierRegistry } from "~/integrations/carriers";
import type { CarrierAdapter } from "~/integrations/carriers/types";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlFulfillmentOrder, GqlOrderFulfillmentState } from "~/integrations/shopify/fulfillment-graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { claimJob, completeJob, STALE_LOCK_MS } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { createTestEnv, type TestEnv } from "../../helpers";
import { insertOrder } from "../../stage8/notifications/helpers";

const SHOP = "ot-fictional-test.myshopify.com";
const carrier = { code: "nova_post", displayName: "Nova Post", trackingInfo: (n: string) => ({ company: "Nova Post", number: n, url: null }) } as unknown as CarrierAdapter;
const carriers = createCarrierRegistry([carrier], "nova_post");

/** Стан «Shopify» одного замовлення: два FO (дві локації), виконань немає. */
function shopifyOrder(gid: string): GqlOrderFulfillmentState {
  const fo = (id: string, location: string): GqlFulfillmentOrder => ({
    id: `gid://shopify/FulfillmentOrder/${id}`,
    status: "OPEN",
    supportedActions: [{ action: "CREATE_FULFILLMENT" }],
    assignedLocation: { location: { id: `gid://shopify/Location/${location}` } },
    lineItems: { nodes: [{ id: `gid://shopify/FulfillmentOrderLineItem/${id}1`, remainingQuantity: 1 }] },
  });
  return { order: { id: gid, displayFulfillmentStatus: "UNFULFILLED", fulfillments: [], fulfillmentOrders: { nodes: [fo("81", "1"), fo("82", "2")] } } } as GqlOrderFulfillmentState;
}

type CreateMode = "ok" | "lost" | "dies";

/**
 * Admin API над спільним станом. Створення: закриває FO; закрите FO — userErrors (як Shopify: виконати можна лише
 * відкрите FO із залишком). mode: "lost" — Shopify виконав, але відповідь загубилася (повторювана помилка); "dies" —
 * Shopify виконав, процес загинув до відповіді (проміс не завершується).
 */
function shopifyApi(state: GqlOrderFulfillmentState, mode: () => CreateMode) {
  const creates: string[][] = [];
  let ids = 900;
  const admin = (async (query: string, variables?: Record<string, unknown>) => {
    if (query.includes("OtOrderFulfillmentState")) return structuredClone(state);
    if (!query.includes("OtFulfillmentCreate")) throw new Error(`unexpected query ${query.slice(0, 40)}`);
    const input = variables?.fulfillment as { trackingInfo: { number: string }; lineItemsByFulfillmentOrder: { fulfillmentOrderId: string }[] };
    const foIds = input.lineItemsByFulfillmentOrder.map((x) => x.fulfillmentOrderId);
    creates.push(foIds);
    const nodes = foIds.map((id) => state.order!.fulfillmentOrders.nodes.find((n) => n.id === id));
    if (nodes.some((n) => !n || n.status !== "OPEN")) {
      return { fulfillmentCreate: { fulfillment: null, userErrors: [{ field: ["fulfillment"], message: "Fulfillment order is not open (fictional)" }] } };
    }
    const id = `gid://shopify/Fulfillment/${++ids}`;
    state.order!.fulfillments.push({ id, status: "SUCCESS", trackingInfo: [{ number: input.trackingInfo.number }] });
    for (const n of nodes) {
      n!.status = "CLOSED";
      n!.supportedActions = [];
      n!.lineItems.nodes = n!.lineItems.nodes.map((li) => ({ ...li, remainingQuantity: 0 }));
    }
    const m = mode();
    if (m === "lost") throw new ShopifyApiError("Shopify request timed out (fictional)", true, "TIMEOUT");
    if (m === "dies") return new Promise<never>(() => undefined);
    return { fulfillmentCreate: { fulfillment: { id, status: "SUCCESS" }, userErrors: [] } };
  }) as AdminGraphql;
  return { admin, creates };
}

describe("tracking number to Shopify: no second fulfillment after a lost response or a crash", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  }, 120_000);
  afterAll(async () => {
    await env?.close();
  });

  let seq = 0;
  /** Замовлення Shopify, накладна передана перевізнику; завдання передачі трек-номера — справжнім шлюзом черги. */
  async function handedOverShipment(): Promise<{ shipmentId: string; gid: string; number: string; jobId: string }> {
    const db = env.handle.db;
    seq++;
    const gid = `gid://shopify/Order/88${seq}${Date.now() % 100000}`;
    const order = await insertOrder(env, { createdAt: new Date(), status: "handed_to_carrier" });
    await db.update(orders).set({ source: "shopify", shopifyOrderId: gid }).where(eq(orders.id, order.id));
    const number = `20451${String(Date.now() % 1_000_000).padStart(6, "0")}${seq}`;
    const [s] = await db
      .insert(shipments)
      .values({
        orderId: order.id,
        carrierCode: "nova_post",
        mode: "live",
        status: "created",
        carrierReference: `OT-FUL-${seq}-${Date.now() % 100000}`,
        waybillNumber: number,
        trackingNumber: number,
        createdBy: "test",
        handedOverAt: new Date(),
      })
      .returning({ id: shipments.id });
    const gateway = new QueueingShopifyGateway(db, async () => SHOP);
    expect(await gateway.requestFulfillment({ shopifyOrderId: gid, shipmentId: s!.id })).toEqual({ status: "queued" });
    // Повторний запит, поки завдання чекає (ручна передача + страховий прохід) — те саме одне завдання.
    await gateway.requestFulfillment({ shopifyOrderId: gid, shipmentId: s!.id });
    const queued = await db.select().from(jobs).where(eq(jobs.dedupeKey, `fulfill:${s!.id}`));
    expect(queued).toHaveLength(1);
    return { shipmentId: s!.id, gid, number, jobId: queued[0]!.id };
  }

  const handlers = (admin: AdminGraphql) =>
    createSyncHandlers({ db: env.handle.db, serviceContext: () => ({ ...env.ctx(SYSTEM_ACTOR), carriers }), admin: async () => admin });
  const jobRow = async (id: string) => (await env.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
  const shipmentRow = async (id: string) => (await env.handle.db.select().from(shipments).where(eq(shipments.id, id)))[0]!;
  const fulfilledEvents = (id: string) =>
    env.handle.db.select().from(shipmentEvents).where(and(eq(shipmentEvents.shipmentId, id), eq(shipmentEvents.type, "shopify_fulfilled")));

  it("Shopify created the fulfillment but the response was lost → the retry finds it by tracking number, no second fulfillment", async () => {
    const s = await handedOverShipment();
    const state = shopifyOrder(s.gid);
    let call = 0;
    // Перша локація — відповідь загубилася; далі — звичайні відповіді.
    const api = shopifyApi(state, () => (++call === 1 ? "lost" : "ok"));

    expect(await runJobsOnce(env.handle.db, handlers(api.admin), { workerId: "w-instance-a", limit: 1 })).toBe(1);
    let job = await jobRow(s.jobId);
    expect(job.status).toBe("queued");
    expect(job.lastError).toContain("timed out");
    expect((await shipmentRow(s.shipmentId)).shopifyFulfilledAt).toBeNull();
    expect(state.order!.fulfillments).toHaveLength(1);

    await env.handle.db.update(jobs).set({ runAt: new Date() }).where(eq(jobs.id, s.jobId));
    expect(await runJobsOnce(env.handle.db, handlers(api.admin), { workerId: "w-instance-b", limit: 1 })).toBe(1);
    job = await jobRow(s.jobId);
    expect(job).toMatchObject({ status: "succeeded", attempts: 2 });
    // Повтор виконав лише другу (ще відкриту) локацію; перша — знайдена за трек-номером, не створена вдруге.
    expect(api.creates).toEqual([["gid://shopify/FulfillmentOrder/81"], ["gid://shopify/FulfillmentOrder/82"]]);
    expect(state.order!.fulfillments).toHaveLength(2);
    expect(state.order!.fulfillments.every((f) => f.trackingInfo.every((t) => t.number === s.number))).toBe(true);
    const row = await shipmentRow(s.shipmentId);
    expect(row.shopifyFulfilledAt).not.toBeNull();
    expect(row.shopifyFulfillmentId).toBe(state.order!.fulfillments[0]!.id);
    expect(await fulfilledEvents(s.shipmentId)).toHaveLength(1);

    // Ще один запит після запису — без завдання й без звернення до Shopify.
    const gateway = new QueueingShopifyGateway(env.handle.db, async () => SHOP);
    await gateway.requestFulfillment({ shopifyOrderId: s.gid, shipmentId: s.shipmentId });
    expect(await runJobsOnce(env.handle.db, handlers(api.admin), { workerId: "w-instance-a", limit: 5 })).toBeGreaterThanOrEqual(1);
    expect(api.creates).toHaveLength(2);
    expect(await fulfilledEvents(s.shipmentId)).toHaveLength(1);
  });

  it("the process died right after Shopify executed fulfillmentCreate → the stale job is taken by the new instance → found_existing, no second fulfillment", async () => {
    const s = await handedOverShipment();
    const state = shopifyOrder(s.gid);
    // Старий екземпляр гине одразу після того, як Shopify виконав першу локацію (відповіді він уже не отримає).
    const api = shopifyApi(state, () => "dies");
    const old = await claimJob(env.handle.db, "w-old-instance");
    expect(old?.id).toBe(s.jobId);
    void handlers(api.admin)[JOB.fulfillShipment]!.run(old!); // «загинув»: проміс ніколи не завершиться
    await new Promise((r) => setTimeout(r, 200));
    expect(state.order!.fulfillments).toHaveLength(1);
    expect((await jobRow(s.jobId)).status).toBe("running");

    // До 10 хв завдання ніхто не забирає (старий екземпляр, можливо, ще працює).
    expect(await claimJob(env.handle.db, "w-new-instance", new Date(Date.now() + STALE_LOCK_MS - 60_000))).toBeNull();
    const fresh = await claimJob(env.handle.db, "w-new-instance", new Date(Date.now() + STALE_LOCK_MS + 60_000));
    expect(fresh?.id).toBe(s.jobId);
    const retry = shopifyApi(state, () => "ok");
    await handlers(retry.admin)[JOB.fulfillShipment]!.run(fresh!);
    await completeJob(env.handle.db, fresh!);
    expect(await jobRow(s.jobId)).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(retry.creates).toEqual([["gid://shopify/FulfillmentOrder/82"]]);
    expect(state.order!.fulfillments).toHaveLength(2);
    const row = await shipmentRow(s.shipmentId);
    expect(row.shopifyFulfillmentId).toBe(state.order!.fulfillments[0]!.id);
    expect(await fulfilledEvents(s.shipmentId)).toHaveLength(1);
  });
});
