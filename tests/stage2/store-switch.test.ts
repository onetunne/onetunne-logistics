/**
 * Перехід застосунку з тестового магазину на основний (store-binding.server.ts): прив'язка до одного магазину,
 * захист від чужих магазинів (Admin API, webhooks), резервна копія + очищення, повна синхронізація без автоматизації,
 * порівняння кількостей, габарити з метаполів, щоденна синхронізація каталогу. Admin API — імітація (fixtures.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq, sql } from "drizzle-orm";
import { getTableName, isTable } from "drizzle-orm";
import * as schema from "~/db/schema";
import {
  auditLog,
  jobs,
  legalEntities,
  messengerOutbox,
  orders,
  productVariants,
  products,
  settings,
  shipments,
  shopInstallations,
  shopifySessions,
  stores,
  webhookEvents,
} from "~/db/schema";
import type { DatabaseHandle } from "~/db/client.server";
import { seedReferenceData, DEMO_SETTINGS } from "~/db/seed/seed.server";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import { updateSetting, getSetting } from "~/modules/settings/settings.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB } from "~/modules/shopify-sync/jobs";
import { handleShopifyWebhook } from "~/modules/shopify-sync/webhooks.server";
import { currentShop, recordInstallation, startOrdersImport, upsertOrder } from "~/modules/shopify-sync/sync.server";
import { mapOrder } from "~/modules/shopify-sync/mappers";
import {
  STORE_DATA_TABLES,
  STORE_KEPT_TABLES,
  archiveSchemaName,
  assertShopAllowed,
  boundShop,
  compareWithShopify,
  comparisonTimeZone,
  defaultImportSince,
  listArchives,
  runScheduledCatalogSync,
  startFullSync,
  storeNeedsSwitch,
  storeSwitchReason,
  storeStatus,
  switchToShop,
} from "~/modules/shopify-sync/store-binding.server";
import { listDimensionDefinitions, syncDimensionsPage } from "~/modules/shopify-sync/dimensions.server";
import { createDemoCarriers } from "~/server/demo-runtime.server";
import type { ServiceContext } from "~/server/types";
import { openTestDatabase, OWNER, STAFF } from "../helpers";
import { fakeAdmin, gqlOrder, gqlProduct } from "./fixtures";

const OLD = "old-test.myshopify.com";
const NEW = "new-main.myshopify.com";

let h: DatabaseHandle;
let oldStore: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let newStore: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct> };
let ctx: ServiceContext;

/** Імітація двох магазинів: відповідає даними того, для якого створено клієнта. */
function adminFor(shop: string): AdminGraphql {
  const store = shop === OLD ? oldStore : newStore;
  const base = fakeAdmin({ ...store, shop: { domain: shop } }).admin;
  return (async <T,>(query: string, variables?: Record<string, unknown>) => {
    const op = /(query|mutation)\s+(\w+)/.exec(query)?.[2] ?? "unknown";
    if (op === "OtMetafieldDefinitions") {
      return {
        variant: { nodes: [{ namespace: "custom", key: "length", name: "Довжина", type: { name: "dimension" } }] },
        product: { nodes: [{ namespace: "custom", key: "material", name: "Material", type: { name: "single_line_text_field" } }] },
      } as T;
    }
    if (op === "OtVariantDimensions") {
      const mf = (value: string, type = "number_decimal") => ({ value, type });
      const none = { length: null, width: null, height: null };
      const nodes = [...store.products.values()].flatMap((p, i) =>
        p.variants.nodes.map((v) => ({
          id: v.id,
          ...(i === 0
            ? { length: mf(JSON.stringify({ value: 44, unit: "cm" }), "dimension"), width: mf("14"), height: mf("7 cm", "single_line_text_field") }
            : i === 1
              ? { length: mf("26"), width: null, height: null }
              : none),
          product: { id: p.id, ...(i === 2 ? { length: mf("25.5"), width: mf("17"), height: mf("1") } : none) },
        })),
      );
      return { productVariants: { nodes, pageInfo: { hasNextPage: false, endCursor: null } } } as T;
    }
    return base<T>(query, variables);
  }) as AdminGraphql;
}

const handlers = () => createSyncHandlers({ db: h.db, serviceContext: () => ctx, admin: async (shop: string) => adminFor(shop) });
const run = () => runJobsOnce(h.db, handlers(), { limit: 200 });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const n = async (table: any) => Number((await h.db.select({ n: count() }).from(table))[0]?.n ?? 0);
const offlineSession = (shop: string) =>
  h.db.insert(shopifySessions).values({ id: `offline_${shop}`, shop, state: "s", isOnline: false, accessToken: "test-token", scope: "read_orders" });

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  oldStore = { orders: new Map(), products: new Map() };
  newStore = { orders: new Map(), products: new Map() };
  for (const i of [1, 2]) oldStore.products.set(`gid://shopify/Product/${i}`, gqlProduct(i));
  for (const i of [5001, 5002]) oldStore.orders.set(`gid://shopify/Order/${i}`, gqlOrder(i));
  for (const i of [71, 72, 73]) newStore.products.set(`gid://shopify/Product/${i}`, gqlProduct(i, { title: `Основний ${i}` }));
  for (const i of [9001, 9002, 9003]) newStore.orders.set(`gid://shopify/Order/${i}`, gqlOrder(i, { test: false }));
  const shopify = new QueueingShopifyGateway(h.db, async () => (await boundShop(h.db)) ?? OLD);
  ctx = { mode: "production", db: h.db, actor: OWNER, carriers: createDemoCarriers(h.db), shopify, now: () => new Date() };
});
afterAll(async () => {
  await h?.close();
});

describe("tables: every table is either store data (purged) or kept", () => {
  it("classifies each drizzle table exactly once", () => {
    const all = Object.values(schema)
      .filter((v) => isTable(v))
      .map((t) => getTableName(t as never))
      .sort();
    const data = new Set<string>(STORE_DATA_TABLES);
    const kept = new Set<string>(STORE_KEPT_TABLES);
    for (const t of all) expect(Number(data.has(t)) + Number(kept.has(t)), t).toBe(1);
    for (const t of [...data, ...kept]) expect(all, t).toContain(t);
    // Ключі доступу, налаштування, працівники, журнал дій і прив'язки Telegram — завжди лишаються.
    for (const t of ["shopify_sessions", "settings", "staff_members", "audit_log", "messenger_links", "stores"]) expect(kept.has(t), t).toBe(true);
  });
});

describe("old test store: bound on first install", () => {
  it("first install on a clean database binds the shop and syncs it", async () => {
    await offlineSession(OLD);
    const r = await recordInstallation(h.db, OLD, "read_orders,read_products,read_inventory");
    expect(r.firstSync).toBe(true);
    expect(await boundShop(h.db)).toBe(OLD);
    await run();
    await startOrdersImport(h.db, OLD, "2026-01-01");
    await run();
    expect(await n(products)).toBe(2);
    expect(await n(orders)).toBe(2);
  });

  it("a second store does not take over the data and is not synced", async () => {
    await offlineSession(NEW);
    const r = await recordInstallation(h.db, NEW, "read_orders,write_orders,read_products,read_inventory,read_all_orders");
    expect(r.firstSync).toBe(false);
    expect(await boundShop(h.db)).toBe(OLD);
    expect((await currentShop(h.db))?.shop).toBe(OLD);
    expect(await storeNeedsSwitch(h.db, NEW)).toBe(true);
    expect(await storeNeedsSwitch(h.db, OLD)).toBe(false);
    await expect(assertShopAllowed(h.db, NEW)).rejects.toMatchObject({ code: "SHOP_NOT_BOUND", retryable: false });
    await expect(assertShopAllowed(h.db, OLD)).resolves.toBeUndefined();
    // Webhook чужого магазину записується (дедуплікація), але не обробляється.
    expect(await handleShopifyWebhook(h.db, { topic: "orders/create", shop: NEW, webhookId: "new-1", payload: { admin_graphql_api_id: "gid://shopify/Order/9001" } })).toBe("ignored");
    const [ev] = await h.db.select().from(webhookEvents).where(eq(webhookEvents.webhookId, "new-1"));
    expect(ev?.status).toBe("processed");
    expect(await n(products)).toBe(2);
  });

  it("status for the settings page: mismatch, both installations, no token values", async () => {
    const s = await storeStatus(h.db, NEW);
    expect(s).toMatchObject({ sessionShop: NEW, boundShop: OLD, needsSwitch: true });
    expect(s.local).toMatchObject({ orders: 2, products: 2 });
    expect(s.installations.map((i) => i.shop).sort()).toEqual([NEW, OLD].sort());
    expect(s.installations.find((i) => i.shop === NEW)?.offlineSession).toBe(true);
    expect(s.scopes.readAllOrders).toBe(true);
    expect(JSON.stringify(s)).not.toContain("test-token");
  });
});

describe("switching to the main store", () => {
  it("only the owner can switch; the target must be installed with an offline session", async () => {
    await expect(switchToShop(h.db, STAFF, NEW)).rejects.toThrow();
    await expect(switchToShop(h.db, OWNER, "unknown.myshopify.com")).rejects.toMatchObject({ code: "shopifyStore.error.notInstalled" });
    await expect(switchToShop(h.db, OWNER, "not a shop")).rejects.toMatchObject({ code: "shopifyStore.error.badShop" });
    expect(await boundShop(h.db)).toBe(OLD);
  });

  it("backs up every table, purges store data, keeps settings, binds the new store", async () => {
    const settingsBefore = await n(settings);
    const legalBefore = await n(legalEntities);
    const now = new Date("2026-12-12T10:00:00Z");
    const r = await switchToShop(h.db, OWNER, NEW, now);
    expect(r).toMatchObject({ from: OLD, to: NEW, archive: archiveSchemaName(OLD, now), purged: { orders: 2, products: 2 } });
    expect(r.archive).toMatch(/^ot_archive_old_test_20261212/);
    expect(r.archivedTables).toBeGreaterThan(80);

    // Резервна копія: дані старого магазину на місці; сесій (ключів доступу) там немає.
    const archived = await h.db.execute(sql.raw(`select count(*)::int as n from "${r.archive}"."orders"`));
    const rows = (Array.isArray(archived) ? archived : (archived as { rows: Array<{ n: number }> }).rows) as Array<{ n: number }>;
    expect(rows[0]?.n).toBe(2);
    await expect(h.db.execute(sql.raw(`select 1 from "${r.archive}"."shopify_sessions"`))).rejects.toThrow();
    expect(await listArchives(h.db)).toContain(r.archive);

    // Очищено дані магазину; налаштування й довідники лишились.
    expect(await n(orders)).toBe(0);
    expect(await n(products)).toBe(0);
    expect(await n(productVariants)).toBe(0);
    expect(await n(settings)).toBe(settingsBefore);
    expect(await n(legalEntities)).toBe(legalBefore);

    // Прив'язка, сесії, встановлення.
    expect(await boundShop(h.db)).toBe(NEW);
    expect((await h.db.select().from(shopifySessions)).map((s) => s.shop)).toEqual([NEW]);
    const [oldInstall] = await h.db.select().from(shopInstallations).where(eq(shopInstallations.shop, OLD));
    expect(oldInstall?.uninstalledAt).not.toBeNull();
    const [newInstall] = await h.db.select().from(shopInstallations).where(eq(shopInstallations.shop, NEW));
    expect(newInstall).toMatchObject({ uninstalledAt: null, productsSyncedAt: null, importState: null });
    expect(await storeNeedsSwitch(h.db, NEW)).toBe(false);
    const [audit] = await h.db.select().from(auditLog).where(eq(auditLog.action, "shopify.store_switched"));
    expect(audit?.details).toMatchObject({ from: OLD, to: NEW, purgedOrders: 2 });

    // Тепер чужим став старий магазин.
    await expect(assertShopAllowed(h.db, OLD)).rejects.toMatchObject({ code: "SHOP_NOT_BOUND" });
    expect(await handleShopifyWebhook(h.db, { topic: "products/update", shop: OLD, webhookId: "old-9", payload: {} })).toBe("ignored");
  });

  it("switching again to the same store is refused (nothing is purged twice)", async () => {
    await expect(switchToShop(h.db, OWNER, NEW)).rejects.toMatchObject({ code: "shopifyStore.error.alreadyBound" });
  });

  it("full sync imports the main store's products and paid orders without automation", async () => {
    expect(defaultImportSince("read_orders,read_all_orders")).toBe("2000-01-01");
    expect(defaultImportSince("read_orders", new Date("2026-12-12T00:00:00Z"))).toBe("2026-10-13");
    const { since } = await startFullSync(h.db, OWNER, NEW, { since: "2026-01-01" });
    expect(since).toBe("2026-01-01");
    const queued = await h.db.select({ type: jobs.type }).from(jobs).where(eq(jobs.status, "queued"));
    expect(queued.map((j) => j.type)).toEqual(expect.arrayContaining([JOB.productsPage, JOB.importOrdersPage]));
    await run();
    expect((await h.db.select({ title: products.title }).from(products)).map((p) => p.title).sort()).toEqual(["Основний 71", "Основний 72", "Основний 73"]);
    expect(await n(orders)).toBe(3);
    // Імпорт не створює накладних і не надсилає повідомлень.
    expect(await n(shipments)).toBe(0);
    expect(await n(messengerOutbox)).toBe(0);
    const [install] = await h.db.select().from(shopInstallations).where(eq(shopInstallations.shop, NEW));
    expect(install?.productsSyncedAt).not.toBeNull();
    expect(install?.importState).toMatchObject({ status: "done" });
    const status = await storeStatus(h.db, NEW);
    expect(status.lastFullSyncAt).not.toBeNull();
    expect(status.lastSwitch).toMatchObject({ from: OLD, to: NEW });
  });

  it("startFullSync refuses a store that is not bound", async () => {
    await expect(startFullSync(h.db, OWNER, OLD)).rejects.toMatchObject({ code: "shopifyStore.error.notBound" });
  });

  it("compares counts with Shopify (read only)", async () => {
    newStore.orders.set("gid://shopify/Order/9004", gqlOrder(9004, { test: false, displayFinancialStatus: "PENDING" })); // неоплачене — не зберігається
    const c = await compareWithShopify(h.db, adminFor(NEW), "2026-01-01");
    expect(c.shop).toMatchObject({ domain: NEW, primaryDomain: "example.com" });
    expect(c.shopify).toMatchObject({ paidOrders: 3, orders: 4, products: 3, variants: 3, precise: true });
    expect(c.local).toEqual({ orders: 3, products: 3, variants: 3 });
    expect(c.check).toMatchObject({ complete: true, missingCount: 0, extraCount: 0, missing: [] });
    expect(c.importStart).toEqual({ since: "2026-01-01", chosen: true });
    expect(c.grantedScopes).toContain("read_all_orders");
    // Збережені дозволи встановлення оновлено з відповіді Shopify.
    const [install] = await h.db.select().from(shopInstallations).where(eq(shopInstallations.shop, NEW));
    expect(install?.scopes).toBe("read_all_orders,read_inventory,read_products,write_orders");
    await expect(compareWithShopify(h.db, adminFor(NEW), "01.01.2026")).rejects.toThrow();
    await expect(compareWithShopify(h.db, adminFor(NEW), "2026-02-30")).rejects.toThrow();
  });

  it("both numbers come from the same Shopify list: no difference because of time zones, date rules or statuses", async () => {
    // Скасоване неоплачене (застосунок його зберігає) не рахується; межа дня — у часовому поясі магазину (01.01 00:30 за
    // Києвом = 31.12 22:30 UTC — уже «від 01.01», а 31.12 21:30 UTC — ще ні).
    const place = (n: number, at: string, over: Partial<GqlOrder> = {}) =>
      newStore.orders.set(`gid://shopify/Order/${n}`, gqlOrder(n, { test: false, processedAt: at, createdAt: at, ...over }));
    place(8801, "2026-02-01T10:00:00Z", { displayFinancialStatus: "VOIDED", cancelledAt: "2026-02-01T11:00:00Z" });
    place(8802, "2025-12-31T22:30:00Z");
    place(8803, "2025-12-31T21:30:00Z");
    // Оформлене в застосунку раніше, ніж створене в Shopify (переглянута чернетка): за датою застосунку воно поза вікном.
    place(8804, "2026-01-01T09:00:00Z", { processedAt: "2025-12-20T09:00:00Z" });
    for (const n of [8801, 8802, 8803, 8804]) await upsertOrder(ctx, mapOrder(newStore.orders.get(`gid://shopify/Order/${n}`)!), "import");
    // Є в застосунку, а Shopify його вже не повертає: кількостей не спотворює — видно окремо.
    await upsertOrder(ctx, mapOrder(gqlOrder(8805, { test: false, processedAt: "2026-03-01T10:00:00Z", createdAt: "2026-03-01T10:00:00Z" })), "import");
    const c = await compareWithShopify(h.db, adminFor(NEW), "2026-01-01");
    expect(c.shopify).toMatchObject({ orders: 7, paidOrders: 5 });
    expect(c.local.orders).toBe(5);
    expect(c.check).toMatchObject({ from: "2025-12-31T22:00:00.000Z", missingCount: 0, extraCount: 1, extra: ["#8805"] });
  });

  it("the shop time zone: only names this Node version knows", () => {
    expect(comparisonTimeZone("Europe/Kyiv")).toBe("Europe/Kyiv");
    expect(comparisonTimeZone("America/Argentina/Buenos_Aires")).toBe("America/Argentina/Buenos_Aires");
    expect(comparisonTimeZone("x'; drop table orders; --")).toBe("UTC");
    expect(comparisonTimeZone("Mars/Olympus_Mons")).toBe("UTC");
    expect(comparisonTimeZone(null)).toBe("UTC");
  });
});

describe("product dimensions from metafields", () => {
  it("lists metafield definitions, dimension-like first", async () => {
    const defs = await listDimensionDefinitions(adminFor(NEW));
    expect(defs[0]).toMatchObject({ owner: "variant", key: "length", likelyDimension: true });
    expect(defs[1]).toMatchObject({ likelyDimension: false });
  });

  it("does nothing until the mapping is configured; then fills complete sets only", async () => {
    expect((await syncDimensionsPage(h.db, adminFor(NEW), NEW, null)).done).toBe(true);
    expect(await n(productVariants)).toBe(3);
    const wh = await getSetting(h.db, "warehouse");
    await updateSetting(h.db, OWNER, "warehouse", {
      ...wh,
      shopifyDimensions: { namespace: "custom", lengthKey: "length", widthKey: "width", heightKey: "height", unit: "cm" },
    });
    const r = await syncDimensionsPage(h.db, adminFor(NEW), NEW, null);
    expect(r).toMatchObject({ scanned: 3, updated: 2, partial: 1, missing: 0, done: true });
    const dims = await h.db
      .select({ gid: productVariants.shopifyVariantId, l: productVariants.lengthMm, w: productVariants.widthMm, h: productVariants.heightMm })
      .from(productVariants);
    const by = Object.fromEntries(dims.map((d) => [d.gid, [d.l, d.w, d.h]]));
    expect(by["gid://shopify/ProductVariant/7101"]).toEqual([440, 140, 70]); // варіант: dimension JSON + числа в см
    expect(by["gid://shopify/ProductVariant/7201"]).toEqual([null, null, null]); // неповний набір — не записується
    expect(by["gid://shopify/ProductVariant/7301"]).toEqual([255, 170, 10]); // з метаполів товару
    // Повторне читання нічого не змінює.
    expect(await syncDimensionsPage(h.db, adminFor(NEW), NEW, null)).toMatchObject({ updated: 0, unchanged: 2 });
    expect((await storeStatus(h.db, NEW)).local.variantsWithDimensions).toBe(2);
  });
});

describe("scheduled catalog sync", () => {
  it("re-schedules itself and queues a product sync for the bound, synced store", async () => {
    await h.db.delete(jobs);
    expect(await runScheduledCatalogSync(h.db)).toBe("queued");
    const queued = await h.db.select({ type: jobs.type, key: jobs.dedupeKey }).from(jobs);
    expect(queued).toEqual(
      expect.arrayContaining([
        { type: JOB.scheduledCatalogSync, key: "catalog:scheduled" },
        { type: JOB.productsPage, key: "products:start" },
      ]),
    );
    expect(await runScheduledCatalogSync(h.db)).toBe("already_running");
  });

  it("does nothing when no store is bound", async () => {
    await h.db.update(stores).set({ shopDomain: null });
    expect(await runScheduledCatalogSync(h.db)).toBe("not_bound");
    await h.db.update(stores).set({ shopDomain: NEW }).where(eq(stores.id, "default"));
  });
});

describe("production case: the new store got bound while the old store's data is still here", () => {
  let h2: DatabaseHandle;
  beforeAll(async () => {
    h2 = await openTestDatabase();
    await seedReferenceData(h2.db, DEMO_SETTINGS);
    // Як на сервері: спершу тестовий магазин (з даними), потім основний; прив'язку записала фінансова синхронізація
    // основного (rememberShop: shop_domain був порожній).
    await h2.db.insert(shopInstallations).values({ shop: OLD, scopes: "write_orders", installedAt: new Date("2026-11-01T00:00:00Z") });
    await h2.db.insert(shopInstallations).values({ shop: NEW, scopes: "write_orders", installedAt: new Date("2026-12-10T00:00:00Z") });
    await h2.db.insert(shopifySessions).values({ id: `offline_${NEW}`, shop: NEW, state: "s", isOnline: false, accessToken: "t" });
    await h2.db.update(stores).set({ shopDomain: NEW }).where(eq(stores.id, "default"));
  });
  afterAll(async () => {
    await h2?.close();
  });

  it("still asks to switch (older store installed before), and the switch is allowed", async () => {
    expect(await storeNeedsSwitch(h2.db, NEW)).toBe(true);
    const status = await storeStatus(h2.db, NEW);
    expect(status).toMatchObject({ needsSwitch: true, boundShop: NEW, foreignShop: OLD });
    const r = await switchToShop(h2.db, OWNER, NEW, new Date("2026-12-12T12:00:00Z"));
    // Резервна копія — під іменем магазину, чиї дані прибрано (раніше встановлений), а не нового.
    expect(r).toMatchObject({ from: OLD, to: NEW });
    expect(r.archive).toContain("old");
    expect(await storeNeedsSwitch(h2.db, NEW)).toBe(false);
    await expect(switchToShop(h2.db, OWNER, NEW)).rejects.toMatchObject({ code: "shopifyStore.error.alreadyBound" });
  });

  it("a store installed later than the bound one does not trigger the banner in the bound store", async () => {
    await h2.db.insert(shopInstallations).values({ shop: "third.myshopify.com", scopes: "read_orders" });
    expect(await storeNeedsSwitch(h2.db, NEW)).toBe(false);
    expect(await storeNeedsSwitch(h2.db, "third.myshopify.com")).toBe(true);
  });
});

describe("switch reason (diagnostics) and forced reload", () => {
  let h3: DatabaseHandle;
  beforeAll(async () => {
    h3 = await openTestDatabase();
    await seedReferenceData(h3.db, DEMO_SETTINGS);
    // Як може бути на сервері: прив'язано новий магазин, запису старого немає, а дані (замовлення) в базі лишилися.
    await h3.db.insert(shopInstallations).values({ shop: NEW, scopes: "write_orders" });
    await h3.db.insert(shopifySessions).values({ id: `offline_${NEW}`, shop: NEW, state: "s", isOnline: false, accessToken: "t" });
    await h3.db.update(stores).set({ shopDomain: NEW }).where(eq(stores.id, "default"));
  });
  afterAll(async () => {
    await h3?.close();
  });

  it("reason codes", async () => {
    expect(await storeSwitchReason(h3.db, null)).toBe("no_session");
    expect(await storeSwitchReason(h3.db, NEW)).toBe("none");
    expect(await storeSwitchReason(h3.db, "other.myshopify.com")).toBe("bound_other");
    const status = await storeStatus(h3.db, NEW);
    expect(status).toMatchObject({ needsSwitch: false, switchReason: "none", boundShop: NEW });
  });

  it("without force the same store is refused; with force — backup, purge and the reason becomes «switched»", async () => {
    await expect(switchToShop(h3.db, OWNER, NEW)).rejects.toMatchObject({ code: "shopifyStore.error.alreadyBound" });
    const r = await switchToShop(h3.db, OWNER, NEW, new Date("2026-12-12T13:00:00Z"), { force: true });
    expect(r).toMatchObject({ from: NEW, to: NEW });
    expect(r.archive.startsWith("ot_archive_")).toBe(true);
    expect(await storeSwitchReason(h3.db, NEW)).toBe("switched");
    expect(await boundShop(h3.db)).toBe(NEW);
  });

  it("staff cannot force a reload", async () => {
    await expect(switchToShop(h3.db, STAFF, NEW, new Date(), { force: true })).rejects.toBeTruthy();
  });
});
