/**
 * Перша доба після оновлення — уся фонова робота разом. Справжні: база, черга, розклад і всі обробники робочого
 * середовища (scheduleRecurringJobs + productionJobHandlers), сервіси, перевірки, історія. Імітовано лише зовнішній світ на
 * рівні мережі (world.ts) і годинник. Справжніх Shopify, Nova Post, НБУ, Telegram тут немає.
 *
 * Доводиться: порожні налаштування заповнюються самі; рішення власника не змінюються; пропущене замовлення
 * дозавантажується; у Nova Post — лише GET, у Shopify — жодної мутації; накладних, рухів складу й повідомлень немає; кожен
 * ланцюжок за розкладом дожив до наступної доби; відмови зовнішніх систем нічого не стирають.
 */
import { and, asc, count, eq, isNotNull, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { DatabaseHandle } from "~/db/client.server";
import { fxRates, inventoryMovements, jobs, messengerOutbox, orders, productVariants, products, shipments, shopInstallations, stores, warehouses } from "~/db/schema";
import { seedReferenceData } from "~/db/seed/seed.server";
import { createCarrierRegistry, NovaGlobalAdapter } from "~/integrations/carriers";
import { NovaPostAdapter } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient } from "~/integrations/carriers/nova-post/client.server";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import { QueueingShopifyGateway } from "~/integrations/shopify/queueing-gateway.server";
import { resetEnvCache } from "~/lib/env.server";
import { loadAutoConfigState, type AutoConfigState } from "~/modules/autoconfig/engine.server";
import { TRACKING_LINK_TEMPLATE } from "~/modules/autoconfig/rules-settings.server";
import { loadCabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { loadSavedReview } from "~/modules/carrier-review/review-state.server";
import { loadCustomsFees } from "~/modules/customs/customs-fees.server";
import { loadFinanceSettings } from "~/modules/finance/core/settings.server";
import { loadWorkerStatus } from "~/modules/jobs/status.server";
import { runJobsOnce, type JobHandlers } from "~/modules/jobs/worker.server";
import { updateVariantCustomsData } from "~/modules/orders/workflow.server";
import { effectiveVariant } from "~/modules/products/customs-overrides";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import type { AllSettings, SettingsKey } from "~/modules/settings/schema";
import { loadOrdersCheck } from "~/modules/shopify-sync/completeness.server";
import { startFullSync } from "~/modules/shopify-sync/store-binding.server";
import { WEBHOOK_SUBSCRIPTIONS } from "~/modules/shopify-sync/webhook-subscriptions.server";
import type { ProductionRuntime } from "~/server/production-runtime.server";
import type { ServiceContext } from "~/server/types";
import { openTestDatabase, OWNER } from "../../helpers";
import { createWorld, LEGAL_NAME, NP_BASE, orderGid, SHOP, TIN, waybillNumber } from "./world";

const m = vi.hoisted(() => ({ admin: null as unknown as AdminGraphql }));
vi.mock("~/integrations/shopify/admin-client.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/integrations/shopify/admin-client.server")>()),
  adminClientFor: async () => m.admin,
}));
vi.mock("~/shopify.server", () => ({
  registerShopWebhooks: async () => Object.fromEntries(WEBHOOK_SUBSCRIPTIONS.map((s) => [s.topic, []])),
}));

const MIN = 60_000;
const HOUR = 60 * MIN;
const START = Date.parse("2026-12-29T06:00:00Z");
const world = createWorld();
let h: DatabaseHandle;
let runtime: ProductionRuntime;
let handlers: JobHandlers;
let server: typeof import("~/server/production-runtime.server");

const ctx = (): ServiceContext => ({ ...server.productionServiceContext(runtime), actor: OWNER });
const values = async () => (await loadSettings(h.db)).values;
const save = async <K extends SettingsKey>(key: K, patch: Partial<AllSettings[K]>) => {
  const s = await loadSettings(h.db);
  expect((await updateSetting(h.db, OWNER, key, { ...s.values[key], ...patch }, s.versions[key])).ok).toBe(true);
};
const autoState = async () => (await loadAutoConfigState(ctx()))!;
const statesOf = (s: AutoConfigState) => Object.fromEntries(s.results.map((r) => [r.id, r.state]));
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const n = async (table: any) => Number((await h.db.select({ n: count() }).from(table))[0]?.n ?? 0);
const materials = async (title: string) =>
  (await h.db.select({ v: productVariants }).from(productVariants).innerJoin(products, eq(products.id, productVariants.productId)).where(eq(products.title, title)).orderBy(asc(productVariants.sku))).map(
    (r) => effectiveVariant(r.v).material,
  );

/** Годинник до моменту `to`: завдання виконуються тоді, коли настав їхній час (`step` — частіше не прокидатися). */
async function advance(to: number, step = 0) {
  const nextDue = async () => {
    const [next] = await h.db.select({ at: sql<string | null>`min(run_at)` }).from(jobs).where(eq(jobs.status, "queued"));
    return next?.at ? new Date(next.at).getTime() : Infinity;
  };
  const work = () => runJobsOnce(h.db, handlers, { workerId: "first-day", limit: 100 });
  // Завдання, яке ніхто не бере, крутило б годинник на місці.
  let same = 0;
  for (;;) {
    const wake = Math.max(await nextDue(), Date.now() + step);
    if (wake > to) break;
    same = wake === Date.now() ? same + 1 : 0;
    if (same > 50) throw new Error("a queued job is never taken");
    vi.setSystemTime(wake);
    await work();
  }
  // Черга на момент `to` порожня, як у сервера, що працював увесь цей час.
  vi.setSystemTime(to);
  for (let i = 0; (await nextDue()) <= to; i++) {
    if (i > 50) throw new Error("a queued job is never taken");
    await work();
  }
}
/** Новий екземпляр застосунку (розгортання): старт сервера й перше планування лідера черги. */
async function deploy(build: string) {
  vi.stubEnv("RENDER_GIT_COMMIT", build);
  resetEnvCache();
  await seedReferenceData(h.db);
  handlers = server.productionJobHandlers(runtime);
  await server.scheduleRecurringJobs(h.db);
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: START - 2 * HOUR });
  vi.stubGlobal("fetch", world.fetchFn);
  for (const [k, v] of Object.entries({
    SHOPIFY_API_KEY: "test-key",
    SHOPIFY_API_SECRET: "test-secret-0123456789",
    SHOPIFY_APP_URL: "https://logistics.example.test",
    NOVA_POSHTA_API_KEY: "np-test-key-0123456789",
    NOVA_POSHTA_API_BASE: NP_BASE,
    NOVA_POST_SHIPMENTS_ENABLED: "",
    TELEGRAM_BOT_TOKEN: "",
  }))
    vi.stubEnv(k, v);
  resetEnvCache();
  m.admin = world.admin;
  server = await import("~/server/production-runtime.server");

  // Магазин: два товари WHEELIE BAR (сталь — рішення власника), інший товар і знятий з продажу.
  world.addProduct(1, "ONE TUNNE WHEELIE BAR", ["WB-1", "WB-2"]);
  world.addProduct(2, "ONE TUNNE WINTER BOX", ["WX-1"]);
  world.addProduct(3, "ONE TUNNE WHEELIE BAR OLD", ["WB-0"], { status: "ARCHIVED" });
  const places: [string, string, string][] = [["DE", "10115", "Berlin"], ["GB", "SW1A 1AA", "London"], ["US", "90210", "Beverly Hills"], ["CH", "8001", "Zurich"], ["CA", "K1A 0B1", "Ottawa"], ["SE", "111 22", "Stockholm"]];
  // 12 замовлень від 25.10: 8 давніх виконав інший застосунок, 4 останні чекають.
  for (let i = 0; i < 12; i++) {
    const [country, zip, city] = places[i % places.length]!;
    const k = 6001 + i;
    const placedAt = new Date(Date.UTC(2026, 9, 25, 9) + i * 5.7 * 24 * HOUR).toISOString();
    world.addOrder({ n: k, placedAt, country, zip, city, product: i === 5 ? 2 : 1, ...(i < 8 ? { tracking: waybillNumber(k) } : {}) });
    if (i < 8) world.addWaybill({ number: waybillNumber(k), country, createdAt: new Date(Date.parse(placedAt) + 24 * HOUR).toISOString(), title: i === 5 ? "ONE TUNNE WINTER BOX" : "ONE TUNNE WHEELIE BAR" });
  }

  h = await openTestDatabase();
  await seedReferenceData(h.db);
  await h.db.update(stores).set({ shopDomain: SHOP }).where(eq(stores.id, "default"));
  await h.db.insert(shopInstallations).values({ shop: SHOP, scopes: "write_orders,read_all_orders,read_products,read_inventory,write_inventory" });
  const client = new NovaPostClient({ apiKey: "np-test-key-0123456789", baseUrl: NP_BASE });
  runtime = {
    handle: h,
    carriers: createCarrierRegistry(
      [new NovaGlobalAdapter(), new NovaPostAdapter({ client, settings: async () => (await loadSettings(h.db)).values, allowShipmentCreation: false })],
      "nova_post",
    ),
    shopify: new QueueingShopifyGateway(h.db, async () => SHOP),
  };
  handlers = server.productionJobHandlers(runtime);
  // Стан до оновлення: каталог і замовлення вже імпортовано, власник заповнив відправника й умови поставки.
  await save("shipper", { senderType: "organization", companyName: "Test Brand", contactName: "Test Kontakt", phone: "+380500000000", email: "shop@example.com", taxId: TIN, city: "Kyiv", carrierBranch: "1/1" });
  await save("customs", { incoterm: "DDP" });
  await startFullSync(h.db, OWNER, SHOP, { since: "2026-10-20" });
  await advance(START);
  // Нове замовлення, про яке webhook не дійшов.
  world.addOrder({ n: 6100, placedAt: new Date(START - 30 * MIN).toISOString(), country: "DE", zip: "10115", city: "Berlin" });
}, 120_000);
afterAll(async () => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetEnvCache();
  await h?.close();
});

describe("перша доба після оновлення", () => {
  it("до оновлення: замовлення й товари є, а поля порожні", async () => {
    expect([await n(orders), await n(products)]).toEqual([12, 3]);
    const s = await values();
    expect([s.tracking.trackingUrlTemplate, (await loadFinanceSettings(h.db)).fx.nbuEnabled]).toEqual(["", false]);
    expect(await n(fxRates)).toBe(0);
    expect(await loadSavedReview(ctx())).toBeNull();
  });

  it("за пів години після старту все, що можна взяти з джерел, заповнено саме", async () => {
    await deploy("aaaaaaa1111");
    await advance(START + 35 * MIN);

    const state = await autoState();
    // Країн понад 40, тож довідник мита дочитується наступним запуском (за годину); країни замовлень — першими.
    expect(statesOf(state)).toMatchObject({ trackingLink: "applied", currencyRates: "applied", customsPayer: "waiting", wheelieBarMaterial: expect.stringMatching(/applied|done/), novaPostCabinet: "applied", shopifyCatalog: "applied" });
    const s = await values();
    expect(s.tracking.trackingUrlTemplate).toBe(TRACKING_LINK_TEMPLATE);
    expect(s.shipper).toMatchObject({ companyName: LEGAL_NAME, contactName: "Test Kontakt", phone: "+380500000000", taxId: TIN });
    expect(s.customs.incoterm).toBe("DDP");

    // Курси: сьогодні й кожен день від першого замовлення.
    expect((await loadFinanceSettings(h.db)).fx.nbuEnabled).toBe(true);
    const eur = await h.db.select({ d: fxRates.effectiveDate }).from(fxRates).where(and(eq(fxRates.currency, "EUR"), eq(fxRates.source, "nbu")));
    const dates = new Set(eur.map((r) => r.d));
    expect([dates.has("2026-10-25"), dates.has("2026-11-30"), dates.has("2026-12-29")]).toEqual([true, true, true]);

    // Сталь — лише WHEELIE BAR; інший товар лишився питанням.
    expect(await materials("ONE TUNNE WHEELIE BAR")).toEqual(["Steel", "Steel"]);
    expect(await materials("ONE TUNNE WINTER BOX")).toEqual([null]);
    // Хто платить мито — за довідником Nova Post.
    const fees = (await loadCustomsFees(h.db))!.countries;
    expect([fees.DE, fees.CH, fees.CA].map((f) => f && { status: f.status, ...("active" in f ? { active: f.active } : {}) })).toEqual([{ status: "ok", active: true }, { status: "ok", active: false }, { status: "no_setting" }]);
    // Звірка збережена, накладні зіставлено із замовленнями за номером відстеження.
    expect((await loadSavedReview(ctx()))?.last?.review.shipments.considered).toBe(8);
    expect((await loadCabinetState(ctx()))?.matches.filter((x) => x.certain)).toHaveLength(8);
    // Склад Shopify — єдина локація.
    expect(await h.db.select({ id: warehouses.id }).from(warehouses).where(isNotNull(warehouses.shopifyLocationId))).toHaveLength(1);
  });

  it("пропущене замовлення знайдено й завантажено", async () => {
    expect((await h.db.select({ id: orders.id }).from(orders).where(eq(orders.shopifyOrderId, orderGid(6100))))).toHaveLength(1);
    const check = await loadOrdersCheck(h.db);
    expect(check).toMatchObject({ shopify: { paid: 13 }, extraCount: 0 });
  });

  it("за добу: кожен ланцюжок працює, нічого не впало, назовні — лише читання", async () => {
    await advance(START + 27 * HOUR, 55 * MIN);
    const status = await loadWorkerStatus(h.db, new Date());
    expect(status.chains.filter((c) => !["ok", "off", "idle", "waiting"].includes(c.state))).toEqual([]);
    expect(["applied", "done"]).toContain(statesOf(await autoState()).customsPayer);
    expect(status.totals).toMatchObject({ dead24h: 0, failed24h: 0, retrying: 0, running: 0 });
    expect(world.violations).toEqual([]);
    expect(new Set(world.novaPost.map((r) => r.method))).toEqual(new Set(["GET"]));
    expect([await n(shipments), await n(inventoryMovements), await n(messengerOutbox)]).toEqual([0, 0, 0]);
    expect((await loadOrdersCheck(h.db))).toMatchObject({ inApp: 13, missingCount: 0 });
  });

  it("рішення власника після заповнення — остаточні, також після нового розгортання", async () => {
    await save("tracking", { trackingUrlTemplate: "" });
    await save("shipper", { companyName: "Owner Choice" });
    const [variant] = await h.db.select({ id: productVariants.id }).from(productVariants).where(eq(productVariants.sku, "WB-2"));
    await updateVariantCustomsData(ctx(), variant!.id, {});
    const before = (await loadSettings(h.db)).versions;
    await deploy("bbbbbbb2222");
    await advance(Date.now() + 40 * MIN);
    const state = await autoState();
    expect(state.build).toBe("bbbbbbb2222");
    expect(statesOf(state)).toMatchObject({ trackingLink: "owner", currencyRates: "done", customsPayer: "done", novaPostCabinet: "done", shopifyCatalog: "done" });
    const after = await loadSettings(h.db);
    expect(after.versions).toEqual(before);
    expect([after.values.tracking.trackingUrlTemplate, after.values.shipper.companyName]).toEqual(["", "Owner Choice"]);
    expect(await materials("ONE TUNNE WHEELIE BAR")).toEqual(["Steel", null]);
  });

  it("усі зовнішні системи не відповідають: заповнене лишається, ланцюжки живі, відновлення — саме", async () => {
    const before = { settings: await loadSettings(h.db), review: (await loadSavedReview(ctx()))?.last, fees: await loadCustomsFees(h.db), rates: await n(fxRates) };
    Object.assign(world.down, { shopify: true, novaPost: true, nbu: true });
    await deploy("ccccccc3333");
    await advance(Date.now() + 3 * HOUR, 20 * MIN);
    expect((await loadSettings(h.db)).values).toEqual(before.settings.values);
    expect((await loadSavedReview(ctx()))?.last).toEqual(before.review);
    expect(await loadCustomsFees(h.db)).toEqual(before.fees);
    expect(await n(fxRates)).toBeGreaterThanOrEqual(before.rates);
    expect((await loadWorkerStatus(h.db, new Date())).chains.filter((c) => c.state === "missing")).toEqual([]);

    Object.assign(world.down, { shopify: false, novaPost: false, nbu: false });
    await advance(Date.now() + 26 * HOUR, 55 * MIN);
    expect(statesOf(await autoState())).toMatchObject({ trackingLink: "owner", currencyRates: "done", customsPayer: "done", novaPostCabinet: "done", shopifyCatalog: "done" });
    expect((await loadWorkerStatus(h.db, new Date())).chains.filter((c) => !["ok", "off", "idle", "waiting"].includes(c.state))).toEqual([]);
    expect(world.violations).toEqual([]);
    expect([await n(shipments), await n(inventoryMovements), await n(messengerOutbox)]).toEqual([0, 0, 0]);
  });
});
