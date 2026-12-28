/**
 * «Чи всі оплачені замовлення Shopify є в застосунку» (shopify-sync/completeness.server.ts): звірка поіменно, причини,
 * автоматичне дозавантаження звичайними завданнями shopify.sync_order, межі, ланцюжок перевірок, остаточні збої (onDead),
 * початок імпорту, «Порівняти з Shopify» і друге замовлення з тією самою назвою. Admin API — імітація (fixtures.ts), дані
 * вигадані. Годинник — справжній (черга ставить повтори за ним), дати замовлень — відносно нього.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { auditLog, jobs, orders, settings, shipments, shopInstallations } from "~/db/schema";
import { DEMO_SETTINGS, seedReferenceData } from "~/db/seed/seed.server";
import { createCarrierRegistry } from "~/integrations/carriers";
import { ShopifyApiError, type AdminGraphql } from "~/integrations/shopify/admin-client.server";
import type { GqlOrder, GqlProduct } from "~/integrations/shopify/graphql";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { ORDERS_INDEX_PAGE_SIZE } from "~/integrations/shopify/store-graphql";
import { logger } from "~/lib/logger.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { runJobsOnce } from "~/modules/jobs/worker.server";
import {
  checkOrders,
  loadOrdersCheck,
  loadOrdersCheckStatus,
  ORDERS_CHECK_DEDUPE_KEY,
  ORDERS_CHECK_FIRST_DELAY_MS,
  ORDERS_CHECK_FOLLOW_UP_MS,
  ORDERS_CHECK_IMPORT_WAIT_MS,
  ORDERS_CHECK_INTERVAL_MS,
  ORDERS_CHECK_LIST_LIMIT,
  ORDERS_CHECK_MAX_IMPORTS,
  ORDERS_CHECK_MAX_PAGES,
  ordersImportStart,
  requestOrdersCheck,
  runOrdersCheck,
  scheduleOrdersCheck,
  zonedDayStart,
} from "~/modules/shopify-sync/completeness.server";
import { createSyncHandlers } from "~/modules/shopify-sync/handlers.server";
import { JOB, orderSyncDedupeKey } from "~/modules/shopify-sync/jobs";
import { compareWithShopify, startFullSync, storeStatus, switchToShop } from "~/modules/shopify-sync/store-binding.server";
import { runStoreIntent } from "~/modules/shopify-sync/store-actions.server";
import { recordInstallation, startOrdersImport, syncOrder } from "~/modules/shopify-sync/sync.server";
import { businessDate } from "~/modules/warehouse/dates";
import type { RequestContext, ServiceContext } from "~/server/types";
import { OWNER, openTestDatabase } from "../helpers";
import { fakeAdmin, gqlOrder, gqlProduct } from "./fixtures";

const shared = vi.hoisted(() => ({ admin: null as unknown }));
// Кнопка «Порівняти з Shopify» сама створює клієнта магазину — тут це та сама імітація.
vi.mock("~/integrations/shopify/admin-client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/integrations/shopify/admin-client.server")>()),
  adminClientFor: async () => shared.admin,
}));

const SHOP = "ot-orders.myshopify.com";
const TZ = "Europe/Kyiv";
const SEC = 1_000;
const MIN = 60 * SEC;
const DAY = 24 * 60 * MIN;

let h: DatabaseHandle;
let store: { orders: Map<string, GqlOrder>; products: Map<string, GqlProduct>; ordersIndexPage?: number };
let fake: ReturnType<typeof fakeAdmin>;
let handlers: ReturnType<typeof createSyncHandlers>;
let now: Date;
/** Замовлення, які Shopify «не може» віддати поодинці, і чи відповідає список сторінок імпорту. */
const broken = new Set<string>();
let importBroken = false;

const gid = (n: number) => `gid://shopify/Order/${n}`;
const put = (n: number, createdAt: Date | string, over: Partial<GqlOrder> = {}) => {
  const at = new Date(createdAt).toISOString();
  store.orders.set(gid(n), gqlOrder(n, { createdAt: at, processedAt: at, updatedAt: at, test: false, ...over }));
};
const ago = (ms: number) => new Date(now.getTime() - ms);
const later = (ms: number) => new Date(now.getTime() + ms);

const admin: AdminGraphql = async <T,>(query: string, variables?: Record<string, unknown>) => {
  if (/query OtOrder\(/.test(query) && broken.has(String(variables?.id))) throw new ShopifyApiError("Shopify request failed (502)", true, "502");
  if (importBroken && /query OtOrders\(/.test(query)) throw new ShopifyApiError("Shopify request failed (503)", true, "503");
  return fake.admin<T>(query, variables);
};
const ctx = (): ServiceContext => ({
  mode: "production",
  db: h.db,
  actor: OWNER,
  carriers: createCarrierRegistry([], "nova_post"),
  shopify: new QueueingShopifyGateway(h.db, async () => SHOP),
  now: () => now,
});
/** Лише обробники, яких стосується перевірка (фінанси й товари — свої тести). */
const run = (at: Date = now, types: string[] = [JOB.ordersCheck, JOB.syncOrder, JOB.importOrdersPage]) =>
  runJobsOnce(h.db, Object.fromEntries(types.map((t) => [t, handlers[t]!])), { limit: 300, now: () => at });
const save = async (...ids: number[]) => {
  for (const n of ids) await syncOrder(ctx(), admin, gid(n), "import");
};
const installationOf = async () => (await h.db.select().from(shopInstallations).where(eq(shopInstallations.shop, SHOP)))[0]!;
const setImport = (importState: Record<string, unknown> | null) => h.db.update(shopInstallations).set({ importState });
/** Чекає рівно одна перевірка — коли. */
const checkAt = async () => {
  const rows = await h.db.select({ at: jobs.runAt }).from(jobs).where(and(eq(jobs.type, JOB.ordersCheck), eq(jobs.status, "queued")));
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0]?.at ?? null;
};
const syncJobs = () =>
  h.db
    .select({ status: jobs.status, payload: jobs.payload, runAt: jobs.runAt, max: jobs.maxAttempts, key: jobs.dedupeKey, error: jobs.lastError })
    .from(jobs)
    .where(eq(jobs.type, JOB.syncOrder))
    .orderBy(asc(jobs.runAt));
const numbers = async () => (await h.db.select({ n: orders.orderNumber }).from(orders).orderBy(asc(orders.orderNumber))).map((r) => r.n);
const input = (since: string, over: Partial<Parameters<typeof checkOrders>[2]> = {}) => ({
  shop: SHOP,
  since,
  timeZone: TZ,
  now,
  importFrom: zonedDayStart(since, TZ),
  readAllOrders: true,
  ...over,
});

beforeAll(async () => {
  h = await openTestDatabase();
  await seedReferenceData(h.db, DEMO_SETTINGS);
  store = { orders: new Map(), products: new Map([["gid://shopify/Product/1", gqlProduct(1)]]) };
  fake = fakeAdmin(store);
  shared.admin = admin;
  handlers = createSyncHandlers({ db: h.db, serviceContext: ctx, admin: async () => admin });
  await recordInstallation(h.db, SHOP, "read_orders,read_all_orders,read_products");
});
afterAll(async () => {
  await h?.close();
});
beforeEach(async () => {
  now = new Date();
  store.orders.clear();
  store.ordersIndexPage = undefined;
  fake.calls.length = 0;
  broken.clear();
  importBroken = false;
  await h.db.execute(sql`truncate ${orders}, ${jobs}, ${auditLog} cascade`);
  await h.db.delete(settings).where(eq(settings.key, "state.orders_check"));
  await setImport({ status: "done", since: businessDate(ago(60 * DAY)), updatedAt: ago(30 * DAY).toISOString() });
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("zonedDayStart", () => {
  it("day start in the shop time zone: summer, winter and the days when the clock changes", () => {
    expect(zonedDayStart("2026-10-20", TZ).toISOString()).toBe("2026-10-19T21:00:00.000Z");
    expect(zonedDayStart("2026-10-25", TZ).toISOString()).toBe("2026-10-24T21:00:00.000Z");
    expect(zonedDayStart("2026-10-26", TZ).toISOString()).toBe("2026-10-25T22:00:00.000Z");
    expect(zonedDayStart("2026-03-29", TZ).toISOString()).toBe("2026-03-28T22:00:00.000Z");
    expect(zonedDayStart("2026-12-01", "America/New_York").toISOString()).toBe("2026-12-01T05:00:00.000Z");
    expect(zonedDayStart("2026-10-20", "UTC").toISOString()).toBe("2026-10-20T00:00:00.000Z");
    // Годинник переведено між опівніччю магазину й опівніччю UTC: зсув о 00:00 UTC уже інший, ніж на початку дня.
    expect(zonedDayStart("2026-10-04", "Australia/Sydney").toISOString()).toBe("2026-10-03T14:00:00.000Z");
    expect(zonedDayStart("2026-04-05", "Australia/Sydney").toISOString()).toBe("2026-04-04T13:00:00.000Z");
  });
});

describe("checkOrders: the same list on both sides", () => {
  /** Осінній перехід часу й межа дня — на сталих датах (черга тут не працює). */
  beforeEach(() => {
    now = new Date("2026-12-28T12:00:00Z");
  });

  async function shopWithGaps() {
    put(1, "2026-10-19T20:59:00Z"); // 23:59 19-го за Києвом — поза вікном
    put(2, "2026-10-19T22:30:00Z"); // 01:30 20-го за Києвом — у вікні
    put(3, "2026-11-01T10:00:00Z", { displayFulfillmentStatus: "FULFILLED" });
    put(4, "2026-12-20T10:00:00Z");
    put(5, "2026-12-21T10:00:00Z", { displayFinancialStatus: "PENDING" }); // неоплачене в застосунку й не має бути
    put(6, "2026-12-22T10:00:00Z", { displayFinancialStatus: "PARTIALLY_REFUNDED" });
    put(7, "2026-12-23T10:00:00Z");
    put(8, "2026-12-24T10:00:00Z");
    await save(1, 2, 7, 8);
    store.orders.delete(gid(8)); // видалене в Shopify пізніше
  }

  it("counts, names the missing orders and queues them for the ordinary order sync", async () => {
    await shopWithGaps();
    fake.calls.length = 0;
    const r = await checkOrders(h.db, admin, input("2026-10-20"));
    expect(r).toMatchObject({
      since: "2026-10-20",
      from: "2026-10-19T21:00:00.000Z",
      complete: true,
      shopify: { total: 6, paid: 5, unpaid: 1, cancelled: 0, test: 0 },
      inApp: 2,
      missingCount: 3,
      beforeImportCount: 0,
      extraCount: 1,
      extra: ["#8"],
      behind: 0,
      requeued: 3,
      requeuedNew: 3,
    });
    expect(r.shopify.paid).toBe(r.inApp + r.missingCount);
    expect(r.missing.map((m) => [m.name, m.reason, m.financialStatus, m.fulfillmentStatus])).toEqual([
      ["#6", "never_received", "partially_refunded", "unfulfilled"],
      ["#4", "never_received", "paid", "unfulfilled"],
      ["#3", "never_received", "paid", "fulfilled"],
    ]);
    // Лише читання: один запит переліку (момент часу, а не дата без часового поясу), жодного запису в Shopify.
    expect(fake.calls).toEqual([
      { op: "OtOrdersIndex", variables: { first: ORDERS_INDEX_PAGE_SIZE, after: null, query: "created_at:>='2026-10-19T21:00:00Z'" } },
    ]);
    // Свіже невиконане — як нове; виконане — як старе. Пауза між завданнями; той самий ключ, що й у webhook.
    expect((await syncJobs()).map((j) => [j.key, (j.payload as { mode: string }).mode, j.runAt.getTime() - now.getTime(), j.max])).toEqual([
      [orderSyncDedupeKey(gid(6)), "live", 0, 6],
      [orderSyncDedupeKey(gid(4)), "live", 2 * SEC, 6],
      [orderSyncDedupeKey(gid(3)), "import", 4 * SEC, 6],
    ]);
  });

  it("orders placed before the import start are only counted, never loaded", async () => {
    await shopWithGaps();
    const r = await checkOrders(h.db, admin, input("2026-10-01", { importFrom: new Date("2026-12-01T00:00:00Z") }));
    expect(r).toMatchObject({ missingCount: 3, beforeImportCount: 1, requeued: 2 });
    expect(r.missing.map((m) => m.name)).toEqual(["#6", "#4"]);
    expect((await syncJobs()).map((j) => j.key)).toEqual([orderSyncDedupeKey(gid(6)), orderSyncDedupeKey(gid(4))]);
  });

  it("report only: names and counts, nothing is queued", async () => {
    await shopWithGaps();
    for (const over of [{ reportOnly: true }, { importFrom: null }]) {
      const r = await checkOrders(h.db, admin, input("2026-10-20", over));
      expect(r).toMatchObject({ missingCount: 3, requeued: 0, requeuedNew: 0 });
      expect(r.missing).toHaveLength(3);
    }
    expect(await syncJobs()).toEqual([]);
  });

  it("stored orders older than in Shopify are counted, not reloaded here", async () => {
    await shopWithGaps();
    store.orders.set(gid(7), { ...store.orders.get(gid(7))!, updatedAt: "2026-12-27T10:00:00Z" });
    expect(await checkOrders(h.db, admin, input("2026-12-23"))).toMatchObject({ behind: 1, missingCount: 0, requeued: 0 });
  });

  it("without read_all_orders an order Shopify no longer returns by age is not called deleted", async () => {
    await shopWithGaps();
    store.orders.delete(gid(2));
    expect((await checkOrders(h.db, admin, input("2026-10-01"))).extra).toEqual(["#8", "#2"]);
    expect((await checkOrders(h.db, admin, input("2026-10-01", { readAllOrders: false }))).extra).toEqual(["#8"]);
  });

  it("an invalid date is refused before Shopify is asked", async () => {
    for (const since of ["20.10.2026", "2026-02-30", ""]) {
      await expect(checkOrders(h.db, admin, input("2026-10-20", { since }))).rejects.toMatchObject({ code: "shopify.invalidDate" });
    }
    expect(fake.calls).toEqual([]);
  });
});

describe("checkOrders: reasons and limits", () => {
  it("says why an order is missing; the ones that failed before get two attempts and replace the old failure", async () => {
    for (const n of [11, 12, 13, 14, 15]) put(n, ago(n * 60 * MIN));
    const done = (n: number, status: "dead" | "failed" | "succeeded", lastError: string | null, at: Date) =>
      h.db.insert(jobs).values({ type: JOB.syncOrder, payload: { shop: SHOP, orderGid: gid(n) }, dedupeKey: orderSyncDedupeKey(gid(n)), status, lastError, updatedAt: at });
    await enqueueJob(h.db, JOB.syncOrder, { shop: SHOP, orderGid: gid(11) }, { dedupeKey: orderSyncDedupeKey(gid(11)), runAt: later(DAY) });
    await done(12, "succeeded", null, ago(3 * DAY)); // прочитано ще неоплаченим
    await done(13, "succeeded", null, ago(3 * DAY));
    await done(13, "dead", "Database query failed [23505]", ago(2 * DAY));
    await done(14, "failed", "superseded: Shopify request failed (502)", ago(DAY));

    const r = await checkOrders(h.db, admin, input(businessDate(ago(10 * DAY))));
    expect(r.missing.map((m) => [m.name, m.reason, m.error])).toEqual([
      ["#13", "failed", "Database query failed [23505]"],
      ["#14", "failed", "Shopify request failed (502)"],
      ["#12", "was_unpaid", null],
      ["#15", "never_received", null],
      ["#11", "queued", null],
    ]);
    // Те, що вже чекає, вдруге не ставиться; невідомі — першими, ті, що не вдавалися, — останніми й лише з двома спробами.
    expect(r).toMatchObject({ requeued: 4, requeuedNew: 1 });
    const queued = (await syncJobs()).filter((j) => j.status === "queued" && (j.payload as { check?: string }).check);
    expect(queued.map((j) => [j.key, j.max])).toEqual([
      [orderSyncDedupeKey(gid(15)), 6],
      [orderSyncDedupeKey(gid(12)), 6],
      [orderSyncDedupeKey(gid(13)), 2],
      [orderSyncDedupeKey(gid(14)), 2],
    ]);
    // Стара невдача більше не «не виконано»: її замінила нова спроба (як кнопка «Повторити»).
    expect((await syncJobs()).filter((j) => j.status === "dead")).toEqual([]);
  });

  it(`loads at most ${ORDERS_CHECK_MAX_IMPORTS} orders per check and keeps at most ${ORDERS_CHECK_LIST_LIMIT} numbers`, async () => {
    for (let n = 0; n < ORDERS_CHECK_MAX_IMPORTS + 20; n++) put(2000 + n, ago((n + 1) * MIN));
    // Найновіше щодня не завантажується: місця в межі воно не забирає, але в переліку — перше.
    await h.db.insert(jobs).values({ type: JOB.syncOrder, dedupeKey: orderSyncDedupeKey(gid(2000)), status: "dead", lastError: "boom" });
    const r = await checkOrders(h.db, admin, input(businessDate(ago(2 * DAY))));
    expect(r).toMatchObject({ missingCount: ORDERS_CHECK_MAX_IMPORTS + 20, requeued: ORDERS_CHECK_MAX_IMPORTS, requeuedNew: ORDERS_CHECK_MAX_IMPORTS });
    expect(r.missing).toHaveLength(ORDERS_CHECK_LIST_LIMIT);
    expect(r.missing[0]).toMatchObject({ name: "#2000", reason: "failed" });
    const keys = (await syncJobs()).filter((j) => j.status === "queued").map((j) => j.key);
    expect(keys).toHaveLength(ORDERS_CHECK_MAX_IMPORTS);
    expect(keys[0]).toBe(orderSyncDedupeKey(gid(2001)));
    expect(keys).not.toContain(orderSyncDedupeKey(gid(2000)));
  });

  it(`reads at most ${ORDERS_CHECK_MAX_PAGES} pages, newest first; an incomplete list never calls an order deleted`, async () => {
    for (let n = 0; n < ORDERS_CHECK_MAX_PAGES + 5; n++) put(3000 + n, ago((n + 1) * 60 * MIN));
    await save(3000, 3001, 3024);
    store.ordersIndexPage = 1;
    fake.calls.length = 0;
    const r = await checkOrders(h.db, admin, input(businessDate(ago(10 * DAY)), { reportOnly: true }));
    expect(fake.calls.filter((c) => c.op === "OtOrdersIndex")).toHaveLength(ORDERS_CHECK_MAX_PAGES);
    expect(r).toMatchObject({ complete: false, shopify: { total: ORDERS_CHECK_MAX_PAGES }, inApp: 2, extraCount: 0, extra: [] });
    expect(r.missing[0]!.name).toBe("#3002");
    // Рівно стільки сторінок, скільки є, — перелік повний.
    store.ordersIndexPage = 5;
    expect(await checkOrders(h.db, admin, input(businessDate(ago(10 * DAY)), { reportOnly: true }))).toMatchObject({ complete: true, shopify: { total: 25 } });
  });
});

describe("the chain", () => {
  it("one queued check: scheduling again does not move it, a request pulls it forward and never postpones", async () => {
    expect(ORDERS_CHECK_FIRST_DELAY_MS).toBe(15 * MIN);
    expect(await scheduleOrdersCheck(h.db, { now, delayMs: ORDERS_CHECK_FIRST_DELAY_MS })).toBe(true);
    expect(await scheduleOrdersCheck(h.db, { now })).toBe(false);
    expect(await checkAt()).toEqual(later(15 * MIN));
    await requestOrdersCheck(h.db, { now, delayMs: 60 * MIN });
    expect(await checkAt()).toEqual(later(15 * MIN));
    await requestOrdersCheck(h.db, { now, delayMs: MIN });
    expect(await checkAt()).toEqual(later(MIN));
    await h.db.delete(jobs);
    await requestOrdersCheck(h.db, { now, delayMs: MIN });
    expect(await checkAt()).toEqual(later(MIN));
  });

  it("finds the lost orders, loads them by itself and shows the result; the next check finds nothing", async () => {
    const logged = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn")];
    put(4101, ago(40 * DAY), { displayFulfillmentStatus: "FULFILLED" });
    put(4102, ago(3 * DAY));
    put(4103, ago(2 * DAY));
    put(4104, ago(DAY), { displayFinancialStatus: "PENDING" });
    await save(4103);
    await scheduleOrdersCheck(h.db, { now });
    await h.db.update(jobs).set({ runAt: now }).where(eq(jobs.type, JOB.ordersCheck));

    await run(now, [JOB.ordersCheck]);
    expect(await loadOrdersCheck(h.db)).toMatchObject({ at: now.toISOString(), complete: true, shopify: { total: 4, paid: 3, unpaid: 1 }, inApp: 1, missingCount: 2 });
    expect(await loadOrdersCheckStatus(h.db, now)).toMatchObject({ imported: 0, pending: 2, failed: [], outstanding: 2, recovered: { count: 0, names: [] } });
    // Знайдені щойно — отже, скоро ще одна перевірка (а не через добу).
    expect(await checkAt()).toEqual(later(ORDERS_CHECK_FOLLOW_UP_MS));

    await run(later(MIN), [JOB.syncOrder]);
    expect(await numbers()).toEqual(["#4101", "#4102", "#4103"]);
    const rows = await h.db.select({ n: orders.orderNumber, s: orders.status }).from(orders).orderBy(asc(orders.orderNumber));
    // Виконане в Shopify — вже передане; невиконане свіже — перевірене, як після webhook. Накладних немає.
    expect(rows[0]).toEqual({ n: "#4101", s: "handed_to_carrier" });
    expect(rows[1]!.s).not.toBe("paid");
    expect(await h.db.select().from(shipments)).toEqual([]);
    expect(await loadOrdersCheckStatus(h.db)).toMatchObject({ imported: 2, pending: 0, failed: [], outstanding: 0, recovered: { days: 30, count: 2 } });

    now = later(ORDERS_CHECK_FOLLOW_UP_MS);
    await run(now, [JOB.ordersCheck]);
    expect(await loadOrdersCheck(h.db)).toMatchObject({ inApp: 3, missingCount: 0, requeued: 0, missing: [] });
    expect(await checkAt()).toEqual(later(ORDERS_CHECK_INTERVAL_MS));
    const status = await loadOrdersCheckStatus(h.db);
    expect(status).toMatchObject({ imported: 0, outstanding: 0, nextAt: later(ORDERS_CHECK_INTERVAL_MS).toISOString() });
    // Що застосунок дозавантажив сам, видно й після наступних перевірок.
    expect([...status.recovered.names].sort()).toEqual(["#4101", "#4102"]);

    // Журнал дій — лише про перевірку, що щось знайшла; ні там, ні в журналі сервера номерів замовлень немає.
    const audit = (await h.db.select().from(auditLog)).filter((a) => a.action === "shopify.orders_check");
    expect(audit).toHaveLength(1);
    expect(audit[0]!.details).toEqual({ complete: true, paid: 3, missing: 2, queued: 2, extra: 0, behind: 0 });
    const lines = logged.flatMap((l) => l.mock.calls).filter((c) => c[0] === "shopify.orders_check");
    expect(lines).toHaveLength(2);
    expect(JSON.stringify([lines, audit])).not.toMatch(/410\d/);
  });

  it("the demo does nothing; without an installed app only the next run is planned", async () => {
    put(4201, ago(DAY));
    const ask = vi.fn(async () => admin);
    expect(await runOrdersCheck({ ...ctx(), mode: "demo" }, ask)).toBeNull();
    expect(await checkAt()).toBeNull();
    await h.db.update(shopInstallations).set({ uninstalledAt: now });
    try {
      expect(await runOrdersCheck(ctx(), ask)).toBeNull();
      expect(await checkAt()).toEqual(later(ORDERS_CHECK_INTERVAL_MS));
      expect(ask).not.toHaveBeenCalled();
      expect(await loadOrdersCheck(h.db)).toBeNull();
    } finally {
      await h.db.update(shopInstallations).set({ uninstalledAt: null });
    }
  });

  it("a failed check keeps the last result and the chain; the error is passed to the queue", async () => {
    put(4301, ago(DAY));
    await save(4301);
    await runOrdersCheck(ctx(), async () => admin);
    const last = await loadOrdersCheck(h.db);
    await h.db.delete(jobs);
    const down = async () => {
      throw new ShopifyApiError("Shopify request failed", true, "NETWORK");
    };
    await expect(runOrdersCheck(ctx(), down)).rejects.toMatchObject({ code: "NETWORK" });
    expect(await loadOrdersCheck(h.db)).toEqual(last);
    expect(await checkAt()).toEqual(later(ORDERS_CHECK_INTERVAL_MS));
  });
});

describe("the import start: how far back the app keeps orders", () => {
  it("is the date the owner chose; a later re-import does not narrow it", async () => {
    const chosen = businessDate(ago(60 * DAY));
    expect(await ordersImportStart(h.db)).toEqual({ since: chosen, chosen: true });
    put(5001, ago(50 * DAY), { displayFulfillmentStatus: "FULFILLED" });
    await runOrdersCheck(ctx(), async () => admin);
    // Повторний імпорт за коротший час: без пам'яті перевірки замовлення #5001 вважалося б «до початку імпорту».
    await setImport({ status: "done", since: businessDate(ago(10 * DAY)) });
    expect(await ordersImportStart(h.db)).toEqual({ since: chosen, chosen: true });
    expect(await runOrdersCheck(ctx(), async () => admin)).toMatchObject({ since: chosen, missingCount: 1 });
    // Раніша дата вікно розширює.
    await setImport({ status: "done", since: businessDate(ago(90 * DAY)) });
    expect(await ordersImportStart(h.db)).toEqual({ since: businessDate(ago(90 * DAY)), chosen: true });
  });

  it("without any import — since the day of installation", async () => {
    await setImport(null);
    const installed = businessDate((await installationOf()).installedAt);
    expect(await ordersImportStart(h.db)).toEqual({ since: installed, chosen: false });
    put(5101, ago(30 * DAY)); // до встановлення: застосунок про нього й не мав знати
    const r = await runOrdersCheck(ctx(), async () => admin);
    expect(r).toMatchObject({ since: installed, missingCount: 0, requeued: 0 });
    // Дата не «вибрана»: перший справжній імпорт визначить її сам.
    await setImport({ status: "done", since: businessDate(ago(5 * DAY)) });
    expect(await ordersImportStart(h.db)).toEqual({ since: businessDate(ago(5 * DAY)), chosen: true });
  });

  it("an empty date of a full sync means the import start, not the whole history of the shop", async () => {
    expect((await installationOf()).scopes).toContain("read_all_orders"); // без вибраної дати було б 2000-01-01
    const since = businessDate(ago(60 * DAY));
    expect(await startFullSync(h.db, OWNER, SHOP)).toEqual({ since });
    const [page] = await h.db.select({ payload: jobs.payload }).from(jobs).where(eq(jobs.type, JOB.importOrdersPage));
    expect(page!.payload).toMatchObject({ since });
    await setImport(null);
    expect(await startFullSync(h.db, OWNER, SHOP)).toEqual({ since: "2000-01-01" });
  });
});

describe("orders and import pages that finally failed", () => {
  const dieNow = (payload: Record<string, unknown>) =>
    enqueueJob(h.db, JOB.syncOrder, { shop: SHOP, ...payload }, { dedupeKey: orderSyncDedupeKey(String(payload.orderGid)), maxAttempts: 1, runAt: now });

  it("a dead order sync → a check in one minute, which names the order and tries again", async () => {
    put(6001, ago(DAY));
    broken.add(gid(6001));
    await scheduleOrdersCheck(h.db, { now });
    await dieNow({ orderGid: gid(6001), mode: "live" });
    await run(now, [JOB.syncOrder]);
    expect(await checkAt()).toEqual(later(MIN));

    now = later(MIN);
    await run(now, [JOB.ordersCheck]);
    expect((await loadOrdersCheck(h.db))!.missing).toMatchObject([{ name: "#6001", reason: "failed", error: expect.stringContaining("502") }]);
    // Знову не вдалося (дві спроби): власник бачить номер; нової перевірки «за хвилину» немає — повторить щоденна.
    const daily = later(ORDERS_CHECK_INTERVAL_MS);
    expect(await checkAt()).toEqual(daily);
    await run(now, [JOB.syncOrder]);
    await run(new Date(Date.now() + 5 * MIN), [JOB.syncOrder]);
    expect((await syncJobs()).filter((j) => j.status === "dead")).toHaveLength(1);
    expect(await checkAt()).toEqual(daily);
    expect(await loadOrdersCheckStatus(h.db)).toMatchObject({
      imported: 0,
      pending: 0,
      outstanding: 1,
      failed: [{ name: "#6001", error: expect.stringContaining("502") }],
    });

    // Наступного дня Shopify віддав замовлення: перевірка завантажила його сама.
    broken.clear();
    now = daily;
    await run(now);
    expect(await numbers()).toEqual(["#6001"]);
    expect(await loadOrdersCheckStatus(h.db)).toMatchObject({ imported: 1, outstanding: 0, failed: [] });
    expect((await syncJobs()).filter((j) => j.status === "dead")).toEqual([]);
  });

  it("no extra check for a job of the check itself and for a re-read of a stored order", async () => {
    await scheduleOrdersCheck(h.db, { now });
    for (const [n, payload] of [[6101, { mode: "live", check: now.toISOString() }], [6102, { mode: "refresh" }]] as const) {
      broken.add(gid(n));
      await dieNow({ orderGid: gid(n), ...payload });
    }
    await run(now, [JOB.syncOrder]);
    expect((await syncJobs()).map((j) => j.status)).toEqual(["dead", "dead"]);
    expect(await checkAt()).toEqual(later(ORDERS_CHECK_INTERVAL_MS));
  });

  it("a dead import page → «not finished» instead of an endless «running», and the check loads the rest", async () => {
    put(6201, ago(20 * DAY), { displayFulfillmentStatus: "FULFILLED" });
    put(6202, ago(19 * DAY), { displayFulfillmentStatus: "FULFILLED" });
    const since = businessDate(ago(30 * DAY));
    await startOrdersImport(h.db, SHOP, since);
    await h.db.update(jobs).set({ maxAttempts: 1, runAt: now }).where(eq(jobs.type, JOB.importOrdersPage));
    importBroken = true;
    await run(now, [JOB.importOrdersPage]);
    expect((await installationOf()).importState).toMatchObject({ status: "failed", since });
    expect(await checkAt()).toEqual(later(MIN));

    now = later(MIN);
    await run(now);
    await run(later(MIN));
    expect(await numbers()).toEqual(["#6201", "#6202"]);
    expect(await loadOrdersCheckStatus(h.db)).toMatchObject({ imported: 2, outstanding: 0 });
  });

  it("an import that broke off earlier (nothing in the queue) is marked by the check itself", async () => {
    await setImport({ status: "running", since: businessDate(ago(30 * DAY)), imported: 7, updated: 1, skipped: 2 });
    await runOrdersCheck(ctx(), async () => admin);
    expect((await installationOf()).importState).toMatchObject({ status: "failed", imported: 7, updated: 1, skipped: 2, updatedAt: now.toISOString() });
    // Завершений імпорт не чіпається.
    await setImport({ status: "done", since: businessDate(ago(30 * DAY)) });
    await runOrdersCheck(ctx(), async () => admin);
    expect((await installationOf()).importState).toMatchObject({ status: "done" });
  });

  it("while an import is running the check waits: orders not imported yet are not missing", async () => {
    put(6301, ago(DAY));
    await startOrdersImport(h.db, SHOP, businessDate(ago(30 * DAY)));
    const ask = vi.fn(async () => admin);
    expect(await runOrdersCheck(ctx(), ask)).toBeNull();
    expect(ask).not.toHaveBeenCalled();
    expect(await checkAt()).toEqual(later(ORDERS_CHECK_IMPORT_WAIT_MS));
    expect((await installationOf()).importState).toMatchObject({ status: "queued" });
  });

  it("the store section names orders the import could not load until a newer check takes over", async () => {
    put(6401, ago(3 * DAY));
    put(6402, ago(2 * DAY));
    await save(6401);
    await setImport({ status: "done", since: businessDate(ago(30 * DAY)), failed: ["#6401", "#6402"], updatedAt: ago(DAY).toISOString() });
    expect((await storeStatus(h.db, SHOP)).importFailed).toEqual(["#6402"]);
    broken.add(gid(6402));
    await runOrdersCheck(ctx(), async () => admin);
    const s = await storeStatus(h.db, SHOP);
    expect(s.importFailed).toEqual([]);
    expect(s.ordersCheck.check?.missing.map((m) => m.name)).toEqual(["#6402"]);
    expect(s.importStart).toEqual({ since: businessDate(ago(30 * DAY)), chosen: true });
  });
});

describe("«Compare with Shopify»", () => {
  it("names what is missing, writes nothing itself and starts the automatic check at once", async () => {
    put(7001, ago(5 * DAY));
    put(7002, ago(4 * DAY));
    put(7003, ago(70 * DAY)); // до початку імпорту (60 днів тому)
    put(7004, ago(3 * DAY), { displayFinancialStatus: "AUTHORIZED" });
    await save(7001);
    await scheduleOrdersCheck(h.db, { now });
    const c = await compareWithShopify(h.db, admin, businessDate(ago(80 * DAY)), now);
    expect(c.shopify).toMatchObject({ orders: 4, paidOrders: 3 });
    expect(c.local.orders).toBe(1);
    expect(c.check).toMatchObject({ missingCount: 2, beforeImportCount: 1, requeued: 0 });
    expect(c.check.missing.map((m) => [m.name, m.reason])).toEqual([["#7002", "never_received"]]);
    expect(c.importStart).toEqual({ since: businessDate(ago(60 * DAY)), chosen: true });
    expect(await syncJobs()).toEqual([]);
    expect(await checkAt()).toEqual(now);

    await run(now);
    expect(await numbers()).toEqual(["#7001", "#7002"]);
    // Бракує лише старішого за початок імпорту — перевірка позачергово не запускається.
    await h.db.delete(jobs);
    const again = await compareWithShopify(h.db, admin, businessDate(ago(80 * DAY)), now);
    expect(again.check).toMatchObject({ missingCount: 1, beforeImportCount: 1, missing: [] });
    expect(await checkAt()).toBeNull();
  });

  it("an empty date means the import start (not the year 2000)", async () => {
    put(7101, ago(300 * DAY));
    put(7102, ago(DAY));
    await save(7102);
    const request = { ...ctx(), sessionShop: SHOP } as unknown as RequestContext;
    const form = new FormData();
    form.set("since", "");
    const r = await runStoreIntent(request, "storeCompare", form);
    expect(r).toMatchObject({ ok: true, message: "shopifyStore.result.compared", compare: { since: businessDate(ago(60 * DAY)), local: { orders: 1 } } });
    expect(r.compare!.shopify).toMatchObject({ orders: 1, paidOrders: 1 });
    const [audit] = (await h.db.select().from(auditLog)).filter((a) => a.action === "shopify.counts_compared");
    expect(audit!.details).toMatchObject({ shopifyPaidOrders: 1, localOrders: 1, missingOrders: 0 });
  });
});

describe("a second order with the same name", () => {
  it("is stored with the end of its Shopify id; the number stays unique and later updates keep it", async () => {
    const named = (n: number, at: Date) => put(n, at, { name: "#1001", displayFulfillmentStatus: "FULFILLED" });
    named(5550001234, ago(3 * DAY));
    named(5550005678, ago(2 * DAY));
    named(7770005678, ago(DAY)); // той самий кінець id
    await save(5550001234, 5550005678, 7770005678);
    expect(await numbers()).toEqual(["#1001", "#1001 (5678)", "#1001 (7770005678)"]);
    const byGid = async (n: number) => (await h.db.select().from(orders).where(eq(orders.shopifyOrderId, gid(n))))[0]!;
    expect((await byGid(5550005678)).orderNumber).toBe("#1001 (5678)");
    // Повторна синхронізація (webhook про зміну) номер не змінює й нового замовлення не створює.
    store.orders.set(gid(5550005678), { ...store.orders.get(gid(5550005678))!, updatedAt: now.toISOString(), note: "змінено" });
    await save(5550005678);
    expect(await byGid(5550005678)).toMatchObject({ orderNumber: "#1001 (5678)", note: "змінено" });
    expect(await numbers()).toHaveLength(3);
    // Унікальність у базі лишилась.
    await expect(h.db.update(orders).set({ orderNumber: "#1001" }).where(eq(orders.shopifyOrderId, gid(5550005678)))).rejects.toThrow();
    const r = await checkOrders(h.db, admin, input(businessDate(ago(10 * DAY))));
    expect(r).toMatchObject({ inApp: 3, missingCount: 0, extraCount: 0 });
  });
});

describe("switching the store", () => {
  it("forgets the check and the import start of the previous data", async () => {
    put(8001, ago(DAY));
    await runOrdersCheck(ctx(), async () => admin);
    expect(await loadOrdersCheck(h.db)).not.toBeNull();
    await h.db.execute(sql`insert into shopify_sessions (id, shop, state, "isOnline", "accessToken") values (${`offline_${SHOP}`}, ${SHOP}, 's', false, 't')`);
    await switchToShop(h.db, OWNER, SHOP, now, { force: true });
    expect(await loadOrdersCheck(h.db)).toBeNull();
    expect((await ordersImportStart(h.db))!.chosen).toBe(false);
  });
});
