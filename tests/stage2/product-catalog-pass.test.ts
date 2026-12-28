/**
 * Щоденний прохід каталогу Shopify: один проблемний товар не зупиняє решту (йде окремим завданням), а товар, якого
 * повний прохід не показав, позначається видаленим лише після відповіді Shopify за його id. Справжня черга й
 * обробники, Admin API — імітація. Дані вигадані.
 */
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { jobs, productVariants, products } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { currentShop, recordInstallation } from "~/modules/shopify-sync/sync.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { openTestDatabase, OWNER } from "../helpers";
import { fakeAdmin, gqlProduct } from "./fixtures";

const SHOP = "ot-pass-test.myshopify.com";
const HOUR = 60 * 60 * 1000;
const gid = (n: number) => `gid://shopify/Product/${n}`;
let h: DatabaseHandle;
let store: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let fake: ReturnType<typeof fakeAdmin>;
let handlers: ReturnType<typeof createSyncHandlers>;
/** Втручання у відповіді: null — звичайна відповідь імітації. */
let intercept: ((op: string, variables: Record<string, unknown>) => unknown) | null = null;

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  store = { orders: new Map(), products: new Map() };
  fake = fakeAdmin(store);
  const admin: AdminGraphql = async <T,>(query: string, variables: Record<string, unknown> = {}) => {
    const answer = await fake.admin<T>(query, variables);
    const special = intercept?.(fake.calls.at(-1)!.op, variables);
    return (special ?? answer) as T;
  };
  const ctx: ServiceContext = {
    mode: "production",
    db: h.db,
    actor: OWNER,
    carriers: createDemoCarriers(h.db),
    shopify: new QueueingShopifyGateway(h.db, async () => SHOP),
    now: () => new Date(),
  };
  handlers = createSyncHandlers({ db: h.db, serviceContext: () => ctx, admin: async () => admin });
  for (const n of [1, 2, 3]) store.products.set(gid(n), gqlProduct(n));
  await recordInstallation(h.db, SHOP, "read_orders,read_products");
  await run();
});
afterAll(async () => {
  await h.close();
});
beforeEach(async () => {
  intercept = null;
  for (const n of [1, 2, 3]) store.products.set(gid(n), gqlProduct(n));
  await h.db.delete(jobs);
  await h.db.update(products).set({ status: "ACTIVE" });
  fake.calls.length = 0;
});

/** Черга за годинником, який випереджає справжній на aheadMs (повтори після паузи). */
const run = (aheadMs = 0) => runJobsOnce(h.db, handlers, { limit: 100, now: () => new Date(Date.now() + aheadMs) });
const startPass = (payload: Record<string, unknown> = { after: null }) =>
  enqueueJob(h.db, JOB.productsPage, { shop: SHOP, ...payload }, { dedupeKey: "products:start", maxAttempts: 1 });
const status = async (n: number) => (await h.db.select({ s: products.status }).from(products).where(eq(products.shopifyProductId, gid(n))))[0]?.s;
const price = async (n: number) => (await h.db.select({ p: productVariants.price }).from(productVariants).where(eq(productVariants.sku, `SKU-${n}`)))[0]?.p;
const askedById = () => fake.calls.filter((c) => c.op === "OtProduct").map((c) => c.variables?.id);
const withPrice = (n: number, value: string): GqlProduct => {
  const p = gqlProduct(n);
  return { ...p, variants: { nodes: [{ ...p.variants.nodes[0]!, price: value }] } };
};
const productJobs = () =>
  h.db.select({ status: jobs.status, key: jobs.dedupeKey }).from(jobs).where(and(eq(jobs.type, JOB.syncProduct), sql`not (${jobs.payload} ? 'revalidateOrders')`));

describe("one failing product does not stop the pass", () => {
  it("the others are synced, the failing one gets its own job and is saved when the reason is gone", async () => {
    // Залишок, який база не приймає (понад integer), — збій збереження саме цього товару.
    const broken = withPrice(1, "40.00");
    store.products.set(gid(1), { ...broken, variants: { nodes: [{ ...broken.variants.nodes[0]!, inventoryQuantity: 9_999_999_999 }] } });
    store.products.set(gid(2), withPrice(2, "41.00"));
    store.products.set(gid(3), withPrice(3, "42.00"));
    const syncedBefore = (await currentShop(h.db))!.productsSyncedAt!;
    await startPass();
    await run();
    expect([await price(2), await price(3)]).toEqual(["41.00", "42.00"]);
    expect((await currentShop(h.db))!.productsSyncedAt!.getTime()).toBeGreaterThan(syncedBefore.getTime());
    const own = await productJobs();
    expect(own).toMatchObject([{ status: "queued", key: `product:${gid(1)}` }]);

    store.products.set(gid(1), withPrice(1, "40.00"));
    await run(HOUR);
    expect(await price(1)).toBe("40.00");
    expect((await productJobs()).map((j) => j.status)).toEqual(["succeeded"]);
  });

  it("the product cannot be re-read in full right now (more variants than the page shows) → the same", async () => {
    const [p, wide] = [gqlProduct(1), withPrice(1, "50.00")];
    store.products.set(gid(1), { ...p, variants: { ...p.variants, pageInfo: { hasNextPage: true, endCursor: "20" } } });
    store.products.set(gid(3), withPrice(3, "52.00"));
    let busy = true;
    intercept = (op) => {
      if (op !== "OtProduct") return null;
      if (busy) throw new ShopifyApiError("Throttled", true, "THROTTLED");
      return { product: wide };
    };
    await startPass();
    await run();
    expect(await price(3)).toBe("52.00");
    const own = await productJobs();
    expect(own).toMatchObject([{ status: "queued", key: `product:${gid(1)}` }]);
    busy = false;
    await run(HOUR);
    expect(await price(1)).toBe("50.00");
  });
});

describe("products absent from a complete pass", () => {
  it("deleted in Shopify (the webhook was lost) → asked by id once, then marked as deleted", async () => {
    store.products.delete(gid(2));
    await startPass();
    await run();
    expect(askedById()).toEqual([gid(2)]);
    expect([await status(1), await status(2), await status(3)]).toEqual(["ACTIVE", "DELETED", "ACTIVE"]);
    // Уже позначений товар щодня не перепитується.
    fake.calls.length = 0;
    await startPass();
    await run();
    expect(askedById()).toEqual([]);
  });

  it("Shopify still knows the product → it stays, with fresh data", async () => {
    store.products.set(gid(2), { ...withPrice(2, "61.00"), status: "ARCHIVED" });
    intercept = (op) => {
      if (op !== "OtProducts") return null;
      const nodes = [store.products.get(gid(1)), store.products.get(gid(3))];
      return { products: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } };
    };
    await startPass();
    await run();
    expect(askedById()).toEqual([gid(2)]);
    expect([await status(2), await price(2)]).toEqual(["ARCHIVED", "61.00"]);
  });

  it("Shopify does not answer about the product → nothing is marked", async () => {
    store.products.delete(gid(2));
    intercept = (op) => {
      if (op === "OtProduct") throw new ShopifyApiError("Access denied", false, "ACCESS_DENIED");
      return null;
    };
    await startPass();
    await run();
    expect(askedById()).toEqual([gid(2)]);
    expect(await status(2)).toBe("ACTIVE");
  });

  it("an interrupted pass, or one started by the previous version of the app, checks nothing", async () => {
    store.products.delete(gid(2));
    intercept = (op, v) => {
      if (op === "OtProducts" && v.after) throw new ShopifyApiError("Access denied", false, "ACCESS_DENIED");
      return null;
    };
    await startPass();
    await run();
    expect((await h.db.select().from(jobs).where(eq(jobs.type, JOB.productsPage))).map((j) => j.status).sort()).toEqual(["dead", "succeeded"]);
    expect(askedById()).toEqual([]);

    // Сторінка в черзі від попередньої версії: коли почався прохід — невідомо.
    intercept = null;
    await h.db.delete(jobs);
    await startPass({ after: "1" });
    await run();
    expect(askedById()).toEqual([]);
    expect(await status(2)).toBe("ACTIVE");
  });
});
