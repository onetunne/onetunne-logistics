/**
 * Shopify змінив позиції замовлення, посилку якого вже зважили ДО накладної: вага, габарити й коробка описують іншу посилку, тож
 * скидаються одразу — інакше стара вага замінювала б відсутню вагу товару й замовлення лишалося б «готовим до накладної».
 * Справжній потік етапу 2: webhook → черга → обробник перечитує замовлення (імітація Admin API). Дані вигадані, мережі немає.
 */
import { and, desc, eq, like } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, issues, orderChanges, orderPacking, orders, packagingMaterials, shipments } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { loadActivePacking, saveOrderParcel, savePackingParcel } from "~/modules/packing/packing.server";
import { loadPickingState, packPicking, takePicking } from "~/modules/packing/picking.server";
import { PARCEL_RESET_REASON, createWaybill } from "~/modules/shipments/waybill.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { recordInstallation } from "~/modules/shopify-sync/sync.server";
import { handleShopifyWebhook } from "~/modules/shopify-sync/webhooks.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../../helpers";
import { fakeAdmin, gqlOrder, gqlProduct } from "../../stage2/fixtures";

const SHOP = "ot-weighed-test.myshopify.com";
let h: DatabaseHandle;
let store: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let ctx: ServiceContext;
let handlers: ReturnType<typeof createSyncHandlers>;
let boxId = "";
let hook = 0;
let day = 20;

const run = () => runJobsOnce(h.db, handlers, { limit: 100 });
const line = (n: number, k: number, quantity: number): GqlOrder["lineItems"]["nodes"][number] => ({
  ...gqlOrder(n).lineItems.nodes[0]!,
  id: `gid://shopify/LineItem/${n}${k}`,
  quantity,
  sku: `SKU-${k}`,
  variant: { id: `gid://shopify/ProductVariant/${k}01`, product: { id: `gid://shopify/Product/${k}` } },
});
/** Замовлення n у «Shopify» з цими позиціями [товар, кількість]; кожна зміна новіша за попередню. */
async function shopify(topic: "ORDERS_PAID" | "ORDERS_UPDATED", n: number, lines: Array<[product: number, quantity: number]>, over: Partial<GqlOrder> = {}): Promise<string> {
  const gid = `gid://shopify/Order/${n}`;
  day += 1;
  store.orders.set(gid, gqlOrder(n, { test: false, updatedAt: `2026-11-${day}T10:00:00Z`, lineItems: { nodes: lines.map(([k, q]) => line(n, k, q)) }, ...over }));
  await handleShopifyWebhook(h.db, { topic, shop: SHOP, webhookId: `wh-weighed-${++hook}`, payload: { admin_graphql_api_id: gid } });
  await run();
  return (await h.db.select({ id: orders.id }).from(orders).where(eq(orders.shopifyOrderId, gid)))[0]!.id;
}
const row = async (id: string) => (await h.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const openProblems = async (id: string) =>
  (await h.db.select({ code: issues.code }).from(issues).where(and(eq(issues.orderId, id), eq(issues.status, "open")))).map((i) => i.code);
const resets = (id: string) =>
  h.db
    .select({ field: orderChanges.field, oldValue: orderChanges.oldValue, newValue: orderChanges.newValue, source: orderChanges.source })
    .from(orderChanges)
    .where(and(eq(orderChanges.orderId, id), like(orderChanges.field, "parcel.%"), eq(orderChanges.reason, PARCEL_RESET_REASON)))
    .orderBy(desc(orderChanges.field));
const weigh = async (id: string, weightGrams: number | null) => saveOrderParcel(ctx, id, { expectedVersion: (await row(id)).version, boxMaterialId: boxId, weightGrams });

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  store = { orders: new Map(), products: new Map() };
  const fake = fakeAdmin(store);
  ctx = { mode: "production", db: h.db, actor: OWNER, carriers: createDemoCarriers(h.db), shopify: new QueueingShopifyGateway(h.db, async () => SHOP), now: () => new Date() };
  handlers = createSyncHandlers({ db: h.db, serviceContext: () => ctx, admin: async () => fake.admin });
  // Товар 1 — без ваги в Shopify, товар 2 — 250 г.
  const noWeight = gqlProduct(1);
  noWeight.variants.nodes[0]!.inventoryItem!.measurement = { weight: null };
  store.products.set(noWeight.id, noWeight);
  store.products.set("gid://shopify/Product/2", gqlProduct(2));
  await recordInstallation(h.db, SHOP, "read_orders,read_products");
  await run();
  const [box] = await h.db
    .insert(packagingMaterials)
    .values({ code: "test_box", name: "Test box", kind: "box", innerLengthMm: 300, innerWidthMm: 200, innerHeightMm: 120, tareWeightGrams: 220 })
    .returning({ id: packagingMaterials.id });
  boxId = box!.id;
}, 120_000);
afterAll(() => h?.close());

describe("Shopify changes the lines of a weighed order", () => {
  it("the weight is dropped at once: the order is not ready any more; weighed again → ready, and the waybill has the new weight", async () => {
    const id = await shopify("ORDERS_PAID", 7201, [[1, 1]]);
    expect([(await row(id)).status, await openProblems(id)]).toEqual(["needs_correction", ["PRODUCT_WEIGHT_MISSING"]]);
    await weigh(id, 640);
    expect([(await row(id)).status, await openProblems(id)]).toEqual(["awaiting_review", []]);

    // Зміна без зміни позицій (примітка) вагу не чіпає.
    await shopify("ORDERS_UPDATED", 7201, [[1, 1]], { note: "Fictional note" });
    expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: 640, parcelBoxMaterialId: boxId });
    expect(await resets(id)).toEqual([]);

    await shopify("ORDERS_UPDATED", 7201, [[1, 2]], { note: "Fictional note" });
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null, parcelBoxMaterialId: null });
    expect(await openProblems(id)).toEqual(["PRODUCT_WEIGHT_MISSING"]);
    // Та сама причина в історії, що й у запобіжника createWaybill (resetStaleParcelOverride); коробка — кодом, а не номером запису.
    expect(await resets(id)).toEqual([
      { field: "parcel.weightGrams", oldValue: "640", newValue: null, source: "system" },
      { field: "parcel.box", oldValue: "test_box", newValue: null, source: "system" },
    ]);
    const audits = await h.db.select().from(auditLog).where(and(eq(auditLog.entityId, id), eq(auditLog.action, "order.parcel_reset")));
    expect(audits.map((a) => a.details)).toEqual([{ fields: ["parcel.weightGrams", "parcel.box"], reason: "lines_changed" }]);
    expect(await createWaybill(ctx, id)).toMatchObject({ kind: "blocked", reason: "status" });
    expect(await h.db.select().from(shipments).where(eq(shipments.orderId, id))).toEqual([]);

    await weigh(id, 1180);
    expect((await row(id)).status).toBe("awaiting_review");
    const created = await createWaybill(ctx, id);
    expect(created).toMatchObject({ kind: "created", shipment: { actualWeightGrams: 1180 } });
  });

  it("a second line added after «Packed»: the parcel of the old lines does not come back, not even with a new «Packed»", async () => {
    const id = await shopify("ORDERS_PAID", 7202, [[1, 1]]);
    await takePicking(ctx, id);
    const packing = (await loadActivePacking(h.db, id))!;
    await savePackingParcel(ctx, id, { expectedVersion: packing.version, boxMaterialId: boxId, weightGrams: 700, lengthMm: 300, widthMm: 200, heightMm: 150 });
    expect(await packPicking(ctx, id)).toMatchObject({ kind: "packed", weightNeeded: false });
    expect(await row(id)).toMatchObject({ status: "awaiting_review", parcelWeightGrams: 700, parcelLengthMm: 300 });

    await shopify("ORDERS_UPDATED", 7202, [[1, 1], [2, 1]]);
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null, parcelLengthMm: null, parcelWidthMm: null, parcelHeightMm: null, parcelBoxMaterialId: null });
    const [reset] = await h.db.select().from(orderPacking).where(eq(orderPacking.orderId, id));
    // Комплектація знову в черзі; коробку пакування людина підтвердить кнопкою, а вагу й габарити треба виміряти знову.
    expect(reset).toMatchObject({ status: "queued", boxMaterialId: boxId, parcelWeightGrams: null, parcelLengthMm: null });
    expect((await loadPickingState(h.db, id)).resetByShopifyAt).toBeInstanceOf(Date);

    await takePicking(ctx, id);
    expect((await packPicking(ctx, id)).kind).toBe("packed");
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null, parcelBoxMaterialId: boxId });
    // Зважили нову посилку — але позицій дві, і вага першої невідома: замовлення не готове.
    const again = (await loadActivePacking(h.db, id))!;
    await savePackingParcel(ctx, id, { expectedVersion: again.version, boxMaterialId: boxId, weightGrams: 980 });
    expect([(await row(id)).status, await openProblems(id)]).toEqual(["needs_correction", ["PRODUCT_WEIGHT_MISSING"]]);
  });

  it("the other way round: the second line removed in Shopify → one line, and weighing makes the order ready", async () => {
    const id = await shopify("ORDERS_PAID", 7203, [[1, 1], [2, 1]]);
    await weigh(id, 900);
    expect((await row(id)).status).toBe("needs_correction");
    await shopify("ORDERS_UPDATED", 7203, [[1, 1]]);
    // Вагу 900 г зважено разом із другим товаром — для самої першої позиції вона неправдива.
    expect(await row(id)).toMatchObject({ status: "needs_correction", parcelWeightGrams: null });
    await weigh(id, 640);
    expect([(await row(id)).status, await openProblems(id)]).toEqual(["awaiting_review", []]);
  });
});
