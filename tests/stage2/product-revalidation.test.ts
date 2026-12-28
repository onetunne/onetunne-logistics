/**
 * Дані товару змінилися в Shopify → відкриті замовлення з ним перевіряються знову самі (shopify-sync/
 * product-revalidation.server.ts): заповнений у Shopify HS-код закриває проблему без людини. Перевизначення застосунку
 * мають пріоритет; без зміни — без роботи; замовлення з накладною і ще не перевірені не зачіпаються; великими
 * кількостями — частинами. Справжня черга й справжні обробники, Admin API — імітація. Дані вигадані.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { issues, jobs, orderLineItems, orders, productVariants, shipments } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { updateVariantCustomsData } from "~/modules/orders/workflow.server";
import { getSetting, updateSetting } from "~/modules/settings/settings.server";
import { createWaybill } from "~/modules/shipments/waybill.server";
import { syncDimensionsPage } from "~/modules/shopify-sync/dimensions.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { mapProduct } from "~/modules/shopify-sync/mappers";
import { REVALIDATION_BATCH } from "~/modules/shopify-sync/product-revalidation.server";
import { upsertProduct } from "~/modules/shopify-sync/sync.server";
import { handleShopifyWebhook } from "~/modules/shopify-sync/webhooks.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { openTestDatabase, OWNER } from "../helpers";
import { fakeAdmin, gqlOrder, gqlProduct } from "./fixtures";

const SHOP = "ot-revalidation-test.myshopify.com";
let h: DatabaseHandle;
let store: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let ctx: ServiceContext;
let handlers: ReturnType<typeof createSyncHandlers>;
let fake: ReturnType<typeof fakeAdmin>;

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  store = { orders: new Map(), products: new Map() };
  fake = fakeAdmin(store);
  ctx = {
    mode: "production",
    db: h.db,
    actor: OWNER,
    carriers: createDemoCarriers(h.db),
    shopify: new QueueingShopifyGateway(h.db, async () => SHOP),
    now: () => new Date(),
  };
  handlers = createSyncHandlers({ db: h.db, serviceContext: () => ctx, admin: async () => fake.admin });
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  await run();
  await h.db.delete(jobs);
  fake.calls.length = 0;
});

const run = () => runJobsOnce(h.db, handlers, { limit: 300 });
let hook = 0;
const webhook = (topic: string, gid: string) =>
  handleShopifyWebhook(h.db, { topic, shop: SHOP, webhookId: `wh-reval-${++hook}`, payload: { admin_graphql_api_id: gid } });

interface CustomsData {
  hs?: string | null;
  origin?: string | null;
  grams?: number | null;
  description?: string | null;
  material?: string | null;
}
let edits = 0;
/** Товар n у «Shopify» з цими митними даними (решта — заповнена); кожна зміна новіша за попередню. */
function shopifyProduct(n: number, data: CustomsData = {}): GqlProduct {
  const base = gqlProduct(n);
  const variant = base.variants.nodes[0]!;
  const product: GqlProduct = {
    ...base,
    updatedAt: new Date(Date.UTC(2026, 10, 20, 10, 0, ++edits)).toISOString(),
    customsDescription: data.description === undefined ? { value: "Scooter accessory" } : data.description === null ? null : { value: data.description },
    material: data.material ? { value: data.material } : null,
    variants: {
      nodes: [
        {
          ...variant,
          inventoryItem: {
            ...variant.inventoryItem!,
            harmonizedSystemCode: data.hs === undefined ? "87141000" : data.hs,
            countryCodeOfOrigin: data.origin === undefined ? "UA" : data.origin,
            measurement: { weight: data.grams === null ? null : { unit: "GRAMS", value: data.grams ?? 250 } },
          },
        },
      ],
    },
  } as GqlProduct;
  store.products.set(product.id, product);
  return product;
}
/** Власник змінив товар у Shopify: webhook products/update → черга. */
async function editInShopify(n: number, data: CustomsData): Promise<void> {
  await webhook("PRODUCTS_UPDATE", shopifyProduct(n, data).id);
  await run();
}

/** Оплачене замовлення з товаром n: webhook → синхронізація → перевірка (режим semi). */
async function paidOrder(orderNo: number, n: number): Promise<string> {
  const base = gqlOrder(orderNo);
  const line = base.lineItems.nodes[0]!;
  const gid = `gid://shopify/Order/${orderNo}`;
  store.orders.set(gid, {
    ...base,
    lineItems: { nodes: [{ ...line, sku: `SKU-${n}`, variant: { id: `gid://shopify/ProductVariant/${n}01`, product: { id: `gid://shopify/Product/${n}` } } }] },
  });
  await webhook("ORDERS_PAID", gid);
  await run();
  return (await h.db.select({ id: orders.id }).from(orders).where(eq(orders.shopifyOrderId, gid)))[0]!.id;
}
const orderRow = async (id: string) => (await h.db.select().from(orders).where(eq(orders.id, id)))[0]!;
const productProblems = async (orderId: string) =>
  (await h.db.select({ code: issues.code, status: issues.status, resolution: issues.resolution }).from(issues).where(eq(issues.orderId, orderId)))
    .filter((i) => i.code.startsWith("PRODUCT_"))
    .sort((a, b) => a.code.localeCompare(b.code));
const variantOf = async (n: number) =>
  (await h.db.select().from(productVariants).where(eq(productVariants.shopifyVariantId, `gid://shopify/ProductVariant/${n}01`)))[0]!;
/** Завдання повторної перевірки замовлень (не саме оновлення товару). */
const revalidationJobs = () => h.db.select().from(jobs).where(and(eq(jobs.type, JOB.syncProduct), sql`${jobs.payload} ? 'revalidateOrders'`));

describe("customs data filled in Shopify closes the problem by itself", () => {
  it("HS code, weight, origin and description filled in Shopify → problems closed, the order is ready again", async () => {
    shopifyProduct(1, { hs: null, grams: null, origin: null, description: null });
    const orderId = await paidOrder(6001, 1);
    expect((await orderRow(orderId)).status).toBe("needs_correction");
    expect((await productProblems(orderId)).map((i) => [i.code, i.status])).toEqual([
      ["PRODUCT_CUSTOMS_DESCRIPTION_MISSING", "open"],
      ["PRODUCT_HS_CODE_MISSING", "open"],
      ["PRODUCT_ORIGIN_MISSING", "open"],
      ["PRODUCT_WEIGHT_MISSING", "open"],
    ]);

    // Лише код — решта проблем лишається.
    await editInShopify(1, { grams: null, origin: null, description: null });
    expect((await productProblems(orderId)).filter((i) => i.status === "open").map((i) => i.code)).toEqual([
      "PRODUCT_CUSTOMS_DESCRIPTION_MISSING",
      "PRODUCT_ORIGIN_MISSING",
      "PRODUCT_WEIGHT_MISSING",
    ]);
    await editInShopify(1, {});
    expect(await orderRow(orderId)).toMatchObject({ status: "awaiting_review" });
    expect((await productProblems(orderId)).every((i) => i.status === "resolved" && i.resolution === "revalidated")).toBe(true);
    // Накладна сама не створюється.
    expect(await h.db.select().from(shipments).where(eq(shipments.orderId, orderId))).toHaveLength(0);
  });

  it("the daily catalogue pass does the same, also when Shopify keeps the product's updatedAt", async () => {
    const before = shopifyProduct(2, { hs: null });
    const orderId = await paidOrder(6002, 2);
    expect((await orderRow(orderId)).status).toBe("needs_correction");
    const filled = shopifyProduct(2);
    store.products.set(filled.id, { ...filled, updatedAt: before.updatedAt });
    await enqueueJob(h.db, JOB.productsPage, { shop: SHOP, after: null });
    await run();
    expect((await orderRow(orderId)).status).toBe("awaiting_review");
  });

  it("only the inventory item changed (HS code, origin and weight belong to it) → inventory_items/update is enough", async () => {
    // Імітація Admin API відповідає товаром 1 на будь-який InventoryItem.
    await editInShopify(1, { hs: null });
    const orderId = await paidOrder(6099, 1);
    expect((await orderRow(orderId)).status).toBe("needs_correction");
    shopifyProduct(1);
    expect(await webhook("inventory_items/update", "gid://shopify/InventoryItem/101")).toBe("queued");
    await run();
    expect((await orderRow(orderId)).status).toBe("awaiting_review");
  });

  it("a value removed in Shopify opens the problem again", async () => {
    shopifyProduct(3);
    const orderId = await paidOrder(6003, 3);
    expect((await orderRow(orderId)).status).toBe("awaiting_review");
    await editInShopify(3, { hs: null });
    expect((await orderRow(orderId)).status).toBe("needs_correction");
    expect((await productProblems(orderId)).map((i) => [i.code, i.status])).toEqual([["PRODUCT_HS_CODE_MISSING", "open"]]);
  });

  it("a problem whose data was filled earlier (nobody re-checked the order) is closed by the next sync without a change", async () => {
    shopifyProduct(4, { hs: null });
    const orderId = await paidOrder(6004, 4);
    // Попередня версія: дані товару оновлено, а замовлення не перевірено.
    await h.db.update(productVariants).set({ hsCode: "87141000" }).where(eq(productVariants.id, (await variantOf(4)).id));
    expect((await orderRow(orderId)).status).toBe("needs_correction");
    await editInShopify(4, {});
    expect((await orderRow(orderId)).status).toBe("awaiting_review");
    // Далі проблем немає — і роботи теж.
    await h.db.delete(jobs);
    await editInShopify(4, {});
    expect(await revalidationJobs()).toHaveLength(0);
  });
});

describe("only the work that is needed", () => {
  it("no change of customs data → no re-validation (new price, stock or a repeated webhook)", async () => {
    shopifyProduct(5);
    const orderId = await paidOrder(6005, 5);
    const before = await orderRow(orderId);
    await h.db.delete(jobs);
    await editInShopify(5, {});
    const p = shopifyProduct(5);
    store.products.set(p.id, { ...p, variants: { nodes: [{ ...p.variants.nodes[0]!, price: "31.00", inventoryQuantity: 3 }] } });
    await webhook("PRODUCTS_UPDATE", p.id);
    await run();
    expect((await variantOf(5)).price).toBe("31.00");
    expect(await revalidationJobs()).toHaveLength(0);
    expect(await orderRow(orderId)).toMatchObject({ version: before.version, lastValidatedAt: before.lastValidatedAt });
  });

  it("a value set in the app wins: a change under it in Shopify starts nothing", async () => {
    shopifyProduct(6);
    const orderId = await paidOrder(6006, 6);
    await updateVariantCustomsData(ctx, (await variantOf(6)).id, { hsCode: "87149990", weightGrams: 900 });
    const before = await orderRow(orderId);
    await h.db.delete(jobs);
    await editInShopify(6, { hs: "85070000", grams: 100 });
    expect(await variantOf(6)).toMatchObject({ hsCode: "85070000", weightGrams: 100, customsOverrides: { hsCode: "87149990", weightGrams: 900 } });
    expect(await revalidationJobs()).toHaveLength(0);
    expect((await orderRow(orderId)).version).toBe(before.version);
    // Поле, якого застосунок не перевизначає, — запускає.
    await editInShopify(6, { hs: "85070000", grams: 100, material: "Steel" });
    expect(await revalidationJobs()).toHaveLength(1);
    expect((await orderRow(orderId)).version).toBe(before.version + 1);
  });

  it("orders with a waybill (also one in progress or unclear) and orders nobody has validated yet are not touched", async () => {
    shopifyProduct(7);
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(await paidOrder(6010 + i, 7));
    const [open, withWaybill, inProgress, unclear, neverChecked] = ids as [string, string, string, string, string];
    expect((await createWaybill(ctx, withWaybill)).kind).toBe("created");
    const shipment = (orderId: string, status: "creating" | "unknown") =>
      h.db.insert(shipments).values({ orderId, carrierCode: "demo", mode: "test", status, carrierReference: `OT-REVAL-${status}`, createdBy: "test" });
    await shipment(inProgress, "creating");
    await shipment(unclear, "unknown");
    await h.db.update(orders).set({ status: "paid", lastValidatedAt: null }).where(eq(orders.id, neverChecked));
    const versions = async () => Object.fromEntries((await h.db.select({ id: orders.id, v: orders.version }).from(orders).where(inArray(orders.id, ids))).map((r) => [r.id, r.v]));
    const before = await versions();

    await editInShopify(7, { hs: null });
    const after = await versions();
    expect(after[open]).toBe(before[open]! + 1);
    for (const id of [withWaybill, inProgress, unclear, neverChecked]) expect(after[id]).toBe(before[id]);
    expect((await orderRow(neverChecked)).status).toBe("paid");
    expect(await productProblems(withWaybill)).toHaveLength(0);
  });

  it("many orders → in batches, one job after another, each order once", async () => {
    shopifyProduct(8, { hs: null });
    const first = await paidOrder(6020, 8);
    const { id: _id, createdAt: _c, updatedAt: _u, ...row } = await orderRow(first);
    const [line] = await h.db.select().from(orderLineItems).where(eq(orderLineItems.orderId, first));
    const { id: _l, ...item } = line!;
    const copies = await h.db
      .insert(orders)
      .values(Array.from({ length: REVALIDATION_BATCH + 4 }, (_, i) => ({ ...row, orderNumber: `#R-${i}`, shopifyOrderId: `gid://shopify/Order/70${i}` })))
      .returning({ id: orders.id });
    await h.db.insert(orderLineItems).values(copies.map((c, i) => ({ ...item, orderId: c.id, shopifyLineItemId: `gid://shopify/LineItem/70${i}` })));
    const ids = [first, ...copies.map((c) => c.id)];
    await h.db.delete(jobs);

    await editInShopify(8, {});
    const batches = await revalidationJobs();
    expect(batches.map((j) => j.status)).toEqual(["succeeded", "succeeded"]);
    const rows = await h.db.select({ status: orders.status, version: orders.version }).from(orders).where(inArray(orders.id, ids));
    expect(rows).toHaveLength(REVALIDATION_BATCH + 5);
    expect(new Set(rows.map((r) => `${r.status}:${r.version}`))).toEqual(new Set([`awaiting_review:${row.version + 1}`]));
  });

  it("the check is queued in the transaction of the product change: a rolled back change leaves nothing", async () => {
    shopifyProduct(9, { hs: null });
    await paidOrder(6030, 9);
    await h.db.delete(jobs);
    const filled = mapProduct(shopifyProduct(9));
    await expect(
      h.db.transaction(async (tx) => {
        await upsertProduct(tx, filled, "EUR");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await revalidationJobs()).toHaveLength(0);
    // Процес зупинено одразу після збереження товару: перевірка вже чекає в черзі.
    await upsertProduct(h.db, filled, "EUR");
    expect((await revalidationJobs()).map((j) => j.status)).toEqual(["queued"]);
    // Ще одна зміна, поки перевірка чекає, другої не ставить.
    await upsertProduct(h.db, mapProduct(shopifyProduct(9, { material: "Steel" })), "EUR");
    expect(await revalidationJobs()).toHaveLength(1);
    // Нові дані без відкритих замовлень із цим товаром — без завдання.
    await upsertProduct(h.db, mapProduct(shopifyProduct(10)), "EUR");
    await upsertProduct(h.db, mapProduct(shopifyProduct(10, { hs: "85070000" })), "EUR");
    expect(await revalidationJobs()).toHaveLength(1);
  });
});

describe("dimensions from Shopify metafields", () => {
  it("new dimensions → the orders are checked once per product; the same or overridden ones → nothing", async () => {
    await updateSetting(h.db, OWNER, "warehouse", {
      ...(await getSetting(h.db, "warehouse")),
      shopifyDimensions: { namespace: "custom", lengthKey: "length", widthKey: "width", heightKey: "height", unit: "cm" },
    });
    shopifyProduct(11);
    const orderId = await paidOrder(6040, 11);
    const cm = (value: number) => ({ type: "dimension", value: JSON.stringify({ value, unit: "CENTIMETERS" }) });
    const admin = (length: number) =>
      (async () => ({
        productVariants: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "gid://shopify/ProductVariant/1101",
              length: cm(length),
              width: cm(10),
              height: cm(5),
              product: { id: "gid://shopify/Product/11", length: null, width: null, height: null },
            },
          ],
        },
      })) as unknown as AdminGraphql;
    const before = await orderRow(orderId);
    await h.db.delete(jobs);

    expect(await syncDimensionsPage(h.db, admin(20), SHOP, null)).toMatchObject({ updated: 1 });
    expect(await revalidationJobs()).toHaveLength(1);
    await run();
    expect((await orderRow(orderId)).version).toBe(before.version + 1);
    expect(await syncDimensionsPage(h.db, admin(20), SHOP, null)).toMatchObject({ updated: 0, unchanged: 1 });
    await updateVariantCustomsData(ctx, (await variantOf(11)).id, { lengthMm: 300, widthMm: 100, heightMm: 50 });
    expect(await syncDimensionsPage(h.db, admin(25), SHOP, null)).toMatchObject({ updated: 1 });
    expect(await revalidationJobs()).toHaveLength(1);
  });
});
