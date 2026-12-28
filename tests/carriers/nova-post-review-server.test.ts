/**
 * «Звірка з накладними Nova Post» — сервер (PGlite, імітація API Nova Post; справжнього API в тестах немає):
 * лише власник; без ключа (демо) — без мережевих запитів; лише GET (нічого не створюється); сторінки кабінету;
 * відстеження тим самим адаптером, що й робоче опитування; план застосовується лише до порожніх полів, повторно — «нічого не
 * змінено». Накладні ↔ замовлення на справжньому ланцюжку — cabinet.test.ts. Накладні й товари — вигадані.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { auditLog, orderExternalWaybills, orders, productVariants, settings, shipments } from "~/db/schema";
import { ForbiddenError, SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { NovaPostAdapter } from "~/integrations/carriers/nova-post/adapter.server";
import { NovaPostClient, NOVA_POST_ENDPOINTS } from "~/integrations/carriers/nova-post/client.server";
import { createCarrierRegistry } from "~/integrations/carriers/registry";
import { resetEnvCache } from "~/lib/env.server";
import { loadTrackingSource } from "~/modules/tracking/source-state.server";
import { applyNovaPostReviewPlan, applyNovaPostSenderValues, runNovaPostWaybillReview } from "~/modules/carrier-review/nova-post-review.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

const BASE = "https://api.example.invalid/v.1.0";

let env: TestEnv;
/** Оплачене замовлення без накладної: у Shopify вже є номер накладної, яку створив інший застосунок (її має й кабінет). */
let paidOrder: string;
const PAID_WAYBILL = "20450000000001";
let shipmentsBefore: number;

beforeAll(async () => {
  env = await createTestEnv();
  // Демо-варіантам — номери Shopify (як після синхронізації), щоб план міг на них посилатися.
  await env.handle.db.execute(
    sql`update product_variants set shopify_variant_id = 'gid://shopify/ProductVariant/' || (500 + sub.n)
        from (select id, row_number() over (order by sku) as n from product_variants) sub where sub.id = product_variants.id`,
  );
  const withWaybill = env.handle.db.select({ id: shipments.orderId }).from(shipments).where(inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES]));
  const [paid] = await env.handle.db
    .select({ id: orders.id, orderNumber: orders.orderNumber })
    .from(orders)
    .where(and(eq(orders.status, "paid"), notInArray(orders.id, withWaybill)))
    .limit(1);
  if (!paid) throw new Error("demo: no paid order without a waybill");
  paidOrder = paid.orderNumber;
  await env.handle.db.insert(orderExternalWaybills).values({ orderId: paid.id, numberNorm: PAID_WAYBILL, numberClass: "ua14", source: "shopify_fulfillment", createdBy: "test" });
  const [row] = await env.handle.db.select({ c: sql<number>`count(*)::int` }).from(shipments);
  shipmentsBefore = Number(row?.c ?? 0);
});
afterAll(async () => {
  await env.close();
});

function cabinetShipment(i: number, createdAt: string, item: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    id: `uuid-${i}`,
    number: `2045000000${String(i).padStart(4, "0")}`,
    status: "Delivered",
    createdAt,
    clientOrder: null,
    payerType: "Sender",
    sender: { countryCode: "UA", divisionId: "div-1" },
    recipient: { countryCode: "DE", name: "Fictional Person", phone: "+49000000000" },
    parcels: [{ length: 250, width: 200, height: 100, actual_weight: 900 }],
    services: [{ service_type: "MainService", service_name: "Parcel" }],
    invoice: { type: "Invoice", incoterm: "DDP", exportReason: "Selling", payerFeesCustoms: "Sender", currency: "EUR", items: [item] },
    ...extra,
  };
}

const TYRE = { customerId: "OT-TR-1025", hsCode: "4011.50.00.00", name: "Покришка 10x2.5", nameEng: "Scooter tyre 10x2.5", materialEng: "Rubber", madeInCountryCode: "UA", actualWeight: 900, amount: 1 };

function fakeApi(opts: { lastPage?: number; shipmentsStatus?: number; trackingNotFound?: boolean; trackingDown?: boolean; pages?: Record<string, unknown[]> } = {}) {
  const lastPage = opts.lastPage ?? 3;
  const calls: { method: string; host: string; path: string; query: URLSearchParams }[] = [];
  const pages: Record<string, unknown[]> = opts.pages ?? {
    "1": [cabinetShipment(1, "2026-11-01T10:00:00Z", TYRE, { clientOrder: "Qwert 1" }), cabinetShipment(2, "2026-11-02T10:00:00Z", TYRE)],
    "2": [cabinetShipment(3, "2026-12-01T10:00:00Z", { ...TYRE, customerId: "OT-LT-STD", hsCode: "8512.10.00.00", nameEng: "LED light set", name: "Світло LED", materialEng: "Plastic" })],
    [String(lastPage)]: [cabinetShipment(4, "2026-12-15T10:00:00Z", TYRE, { onlineTracking: { tracking_status_code: "4" } })],
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v\.1\.0/, "");
    const method = init?.method ?? "GET";
    calls.push({ method, host: u.host, path, query: u.searchParams });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
    if (method === "GET" && path === "/shipments") {
      if (opts.shipmentsStatus) return json(opts.shipmentsStatus, { errors: { "": "temporarily unavailable" } });
      const wanted = u.searchParams.getAll("numbers[]");
      if (wanted.length > 0) {
        const all = Object.values(pages).flat() as { number: string }[];
        return json(200, { current_page: 1, last_page: 1, total: wanted.length, items: all.filter((x) => wanted.includes(x.number)) });
      }
      const page = u.searchParams.get("page") ?? "1";
      return json(200, { current_page: Number(page), last_page: lastPage, per_page: 50, total: Object.values(pages).flat().length, items: pages[page] ?? [] });
    }
    if (method === "GET" && path === "/shipments/tracking/history") {
      if (opts.trackingDown) return json(503, { errors: { "": "temporarily unavailable" } });
      const numbers = u.searchParams.getAll("numbers[]");
      return json(200, { items: numbers.map((n) => ({ id: "1", number: n, history_tracking: [] })) });
    }
    if (method === "GET" && path === "/shipments/tracking") {
      if (opts.trackingDown) return json(503, { errors: { "": "temporarily unavailable" } });
      if (opts.trackingNotFound) return json(404, { errors: { "": "Shipments not found 20450000000001" } });
      const numbers = u.searchParams.getAll("numbers[]");
      return json(200, {
        currentStatus: numbers.map((n) => ({ number: n, statusCode: "4", status: "x", statusDate: "2026-12-16T10:00:00Z" })),
        // Подія з кодом, якого немає в документації: відстеження працює, але код треба побачити.
        historyOnlineTracking: numbers.slice(0, 1).map((n) => ({ number: n, code: "4242", eventStatus: "Passed", date: "2026-12-15T10:00:00Z" })),
      });
    }
    return json(404, { errors: { "": "not found" } });
  });
  return { fetch, calls };
}

async function variantBySku(sku: string) {
  const [row] = await env.handle.db.select().from(productVariants).where(eq(productVariants.sku, sku));
  if (!row) throw new Error(`variant ${sku} not found`);
  return row;
}

describe("Nova Post waybill review (server)", () => {
  // Метод відстеження, знайдений одним тестом, збережено в базі: наступний починав би з нього.
  beforeEach(async () => {
    await env.handle.db.delete(settings).where(inArray(settings.key, ["state.nova_post_tracking", "state.nova_post_cabinet"]));
  });

  it("owner only; without a key (demo) nothing is requested", async () => {
    const api = fakeApi();
    // Роль перевіряється окремо: навіть дозвіл settings.manage не відкриває реквізитів власника нікому, крім нього.
    const promoted: Actor = { ...STAFF, permissions: new Set([...STAFF.permissions, "settings.manage" as const]) };
    for (const actor of [STAFF, promoted]) {
      await expect(runNovaPostWaybillReview(env.ctx(actor), { apiKey: "k", baseUrl: BASE, fetch: api.fetch })).rejects.toBeInstanceOf(ForbiddenError);
      await expect(applyNovaPostReviewPlan(env.ctx(actor), "[]")).rejects.toBeInstanceOf(ForbiddenError);
      await expect(applyNovaPostSenderValues(env.ctx(actor), { senderName: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    }
    expect(await runNovaPostWaybillReview(env.ctx(OWNER), { fetch: api.fetch })).toEqual({ ok: false, reason: "not_configured" });
    expect(api.calls).toEqual([]);
  });

  it("Nova Post error → fetch_failed, nothing changed", async () => {
    const api = fakeApi({ shipmentsStatus: 503 });
    const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: api.fetch });
    expect(r).toMatchObject({ ok: false, reason: "fetch_failed", status: 503 });
  });

  it("reads the first and the newest pages, tracks the newest numbers, writes nothing to Nova Post", async () => {
    const api = fakeApi({ lastPage: 3 });
    const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: api.fetch });
    if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
    expect(r.fetch).toEqual({ total: 4, pages: [1, 3, 2], complete: true, coveredSince: null });
    expect(r.review.shipments).toMatchObject({ read: 4, considered: 4 });
    // Лише GET: авторизація, список, відстеження. Жодного створення, зміни чи видалення.
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
    expect([...new Set(api.calls.map((c) => c.path))].sort()).toEqual(["/clients/authorization", "/shipments", "/shipments/tracking"]);
    const tracked = api.calls.find((c) => c.path === "/shipments/tracking")!.query.getAll("numbers[]");
    expect(tracked[0]).toBe("20450000000004"); // найновіша першою
    expect(r.tracking).toMatchObject({
      requested: 4,
      returned: 4,
      undocumented: ["4242"],
      error: null,
      documentOnly: 0,
      statuses: [{ value: "accepted", n: 4 }],
      methods: { working: [{ format: "ua", source: "full", movement: true }], attempts: [{ source: "full", requested: 4, found: 4, status: 200, reason: null }] },
    });
    // Лише форма номерів (без самих номерів).
    expect(r.tracking.requestedShapes).toEqual([{ value: "99999999999999", n: 4 }]);
    expect(JSON.stringify(r.tracking)).not.toMatch(/2045000000000/);
    expect(r.review.orders.shapes.clientOrder).toEqual([{ value: "AAAAA·9", n: 1 }]);
    expect(Object.keys(r.appOrders).sort()).toEqual(["from", "to", "total"]);
    expect(r.appOrders.total).toBeGreaterThan(0);
    expect(r.review.orders.shapes.order[0]?.value).toMatch(/^#9+$/);
    expect(r.review.shipments.eu).toBe(4);

    // Ризик дубля: оплачене замовлення без накладної в застосунку, а в кабінеті накладна вже є.
    expect(r.review.orders).toMatchObject({ waybills: 4, matched: 1, by: { tracking_number: 1 }, risk: { total: 1, orders: [paidOrder] }, unmatchedTails: ["0004", "0003", "0002"] });
    // План: покришка (без митних даних у демо) — з її рядків; у світла заповнюється лише порожній опис українською,
    // наявні HS-код, опис англійською й матеріал не чіпаються.
    const tyre = await variantBySku("OT-TR-1025");
    expect(r.review.plan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ shopifyVariantId: tyre.shopifyVariantId, customsDescription: "Scooter tyre 10x2.5", material: "Rubber", customsDescriptionLocal: "Покришка 10x2.5" }),
      ]),
    );
    // HS-код покришки (одне значення в накладних) — лише підказка, у план не потрапляє.
    expect(r.review.plan.some((p) => "hsCode" in p)).toBe(false);
    expect(r.review.products.hsSuggested).toBeGreaterThanOrEqual(1);
    const light = await variantBySku("OT-LT-STD");
    expect(r.review.plan.find((p) => p.shopifyVariantId === light.shopifyVariantId)).toEqual({
      shopifyVariantId: light.shopifyVariantId,
      label: "Комплект світла LED / Стандарт",
      customsDescriptionLocal: "Світло LED",
    });

    // Журнал і аудит — лише кількості; персональних даних одержувача у відповіді немає.
    const [audit] = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "nova_post.waybill_review"));
    expect(audit?.details).toEqual({ read: 4, considered: 4, pages: 3, planRows: r.review.plan.length, matched: 1, by: "tracking_number:1", risk: 1, tracked: 4 });
    const text = JSON.stringify(r);
    expect(text).not.toContain("Fictional Person");
    expect(text).not.toContain("+49000000000");

    // Застосування плану: лише порожні поля; Shopify-колонки й накладні не змінюються; повторно — нічого.
    const applied = await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify(r.review.plan));
    expect(applied).toMatchObject({ ok: true, applied: true, rows: r.review.plan.length, transfer: { ok: true } });
    const after = await variantBySku("OT-TR-1025");
    expect(after.customsOverrides).toMatchObject({ customsDescription: "Scooter tyre 10x2.5", customsDescriptionLocal: "Покришка 10x2.5", material: "Rubber" });
    expect(after.customsOverrides).not.toHaveProperty("hsCode");
    expect({ hs: after.hsCode, material: after.material }).toEqual({ hs: tyre.hsCode, material: tyre.material });
    // Навіть якщо HS-код надіслала стара сторінка — він не застосовується (код підтверджує власник).
    expect(await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify([{ shopifyVariantId: tyre.shopifyVariantId, hsCode: "4011500000" }]))).toEqual({ ok: true, applied: false });
    expect((await variantBySku("OT-TR-1025")).customsOverrides).not.toHaveProperty("hsCode");
    expect(await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify(r.review.plan))).toEqual({ ok: true, applied: false });
    const [row] = await env.handle.db.select({ c: sql<number>`count(*)::int` }).from(shipments);
    expect(Number(row?.c ?? 0)).toBe(shipmentsBefore);
    const appliedAudit = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "nova_post.waybill_review_applied"));
    expect(appliedAudit.at(-1)?.details).toEqual({ rows: r.review.plan.length, ok: true });
  });

  const TWO = { "1": [cabinetShipment(11, "2026-12-10T10:00:00Z", TYRE), cabinetShipment(12, "2026-12-11T10:00:00Z", TYRE)] };

  it("tracking methods do not know the numbers → the state of the document from the cabinet list; the walk over the methods is reported", async () => {
    const api = fakeApi({ lastPage: 1, trackingNotFound: true, pages: TWO });
    const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: api.fetch });
    if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
    expect(r.tracking).toMatchObject({ requested: 2, returned: 2, documentOnly: 2, error: null, undocumented: [] });
    expect(r.tracking.methods?.working).toMatchObject([{ format: "ua", source: "list", movement: false }]);
    // Що відповів кожен метод — назва, HTTP-статус і скільки знайдено, без номерів.
    expect(r.tracking.methods?.attempts).toEqual(expect.arrayContaining([expect.objectContaining({ source: "full", status: 404, reason: "not_found", found: 0, requested: 2 }), expect.objectContaining({ source: "list", status: 200, found: 2, requested: 2 })]));
    expect(JSON.stringify(r.tracking)).not.toMatch(/2045000000001[12]/);
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
    // Знайдений метод збережено: робоче опитування починає з нього.
    expect(await loadTrackingSource(env.ctx(OWNER))).toMatchObject({ working: [{ source: "list" }], last: { requested: 2, found: 2, origin: "check" } });
  });

  it("tracking is down → its error and the attempts are shown, the rest of the review is complete; «works», proven earlier, is not erased", async () => {
    const before = fakeApi({ lastPage: 1, trackingNotFound: true, pages: TWO });
    expect(await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: before.fetch })).toMatchObject({ ok: true, tracking: { returned: 2 } });
    const works = await loadTrackingSource(env.ctx(OWNER));
    expect(works?.last).toMatchObject({ requested: 2, found: 2 });

    const api = fakeApi({ lastPage: 1, trackingDown: true, pages: { "1": [cabinetShipment(13, "2026-12-10T10:00:00Z", TYRE, { number: "20459999000013" })] } });
    const down = { ...api, fetch: vi.fn(async (url: string, init?: RequestInit) => (url.includes("numbers%5B%5D") || url.includes("numbers[]") ? new Response("{}", { status: 503 }) : api.fetch(url, init))) };
    const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: down.fetch });
    if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
    expect(r.tracking).toMatchObject({ requested: 1, returned: 0, documentOnly: 0 });
    expect(r.tracking.error).toMatch(/^unavailable: /);
    expect(r.review.shipments.considered).toBe(1);
    expect(r.tracking.methods?.attempts).toEqual(expect.arrayContaining([expect.objectContaining({ source: "list", status: 503, reason: "unavailable", found: 0, requested: 1 })]));
    // Збій — не «Nova Post не знає накладних»: збережений стан відстеження (його показує «Готовність до запуску») той самий.
    expect(await loadTrackingSource(env.ctx(OWNER))).toEqual(works);
  });

  it("production: the check runs through the adapter of the hourly polling, and the method it finds is used there at once", async () => {
    vi.stubEnv("NOVA_POSHTA_API_KEY", "k");
    resetEnvCache();
    const api = fakeApi({ lastPage: 1, trackingNotFound: true, pages: TWO });
    vi.stubGlobal("fetch", api.fetch);
    try {
      const client = new NovaPostClient({ apiKey: "k", baseUrl: NOVA_POST_ENDPOINTS.ua });
      const adapter = new NovaPostAdapter({ client, settings: async () => (await loadSettings(env.handle.db)).values, allowShipmentCreation: false });
      const ctx = { ...env.ctx(SYSTEM_ACTOR), mode: "production" as const, carriers: createCarrierRegistry([adapter], "nova_post") };
      expect(adapter.trackingMethods.state().working).toEqual([]);
      const r = await runNovaPostWaybillReview(ctx);
      if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
      expect(r.tracking.returned).toBe(2);
      expect(adapter.trackingMethods.state().working).toMatchObject([{ format: "ua", source: "list" }]);
      expect(api.calls.map((c) => c.host)).toContain(new URL(NOVA_POST_ENDPOINTS.ua).host);
      expect(api.calls.every((c) => c.method === "GET")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      resetEnvCache();
    }
  });

  it("sender values: shown to the owner on mismatch (contract masked); «take from waybills» updates only chosen fields", async () => {
    const { values } = await loadSettings(env.handle.db);
    const shipperBefore = values.shipper;
    await updateSetting(env.handle.db, OWNER, "shipper", {
      ...shipperBefore,
      senderType: "organization",
      companyName: "ONE TUNNE TEST",
      contactName: "Тест Застосунок",
      phone: "+380670000001",
      email: "sender@example.invalid",
      taxId: "1234567890",
    });
    const sender = { countryCode: "UA", divisionId: "div-1", companyName: "ФОП Тест Кабінет", name: "Тест Кабінет", phone: "+380 67 000 0001", email: "SENDER@example.invalid", companyTin: "1234567890" };
    const pages = {
      "1": [
        cabinetShipment(31, "2026-12-10T10:00:00Z", TYRE, { sender, payerContractNumber: "ДОГ-777123" }),
        cabinetShipment(32, "2026-12-11T10:00:00Z", TYRE, { sender, payerContractNumber: "ДОГ-777123" }),
        cabinetShipment(33, "2026-12-11T10:00:00Z", TYRE, { sender, payerType: "ThirdPerson", payerContractNumber: "ЧУЖ-555888" }),
      ],
    };
    try {
      const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: fakeApi({ lastPage: 1, pages }).fetch });
      if (!r.ok) throw new Error("review failed");
      const row = (k: string) => r.review.settings.find((x) => x.key === k)!;
      expect(row("senderCompany").shown).toEqual({ ours: "ONE TUNNE TEST", theirs: [{ value: "ФОП Тест Кабінет", n: 3 }], distinct: 1 });
      expect(row("senderName").shown).toEqual({ ours: "Тест Застосунок", theirs: [{ value: "Тест Кабінет", n: 3 }], distinct: 1 });
      for (const k of ["senderPhone", "senderEmail", "senderTin"]) expect(row(k)).toMatchObject({ verdict: "match" });
      expect(row("payerContract")).toMatchObject({ otherPayer: 1, shown: { theirs: [{ value: "••••7123", n: 2 }] } });
      expect(JSON.stringify(r)).not.toMatch(/777123|5888/);
      // Три накладні — замало, щоб вважати назву доведеною (потрібно 5).
      expect(r.review.legalSender).toBeNull();

      await expect(applyNovaPostSenderValues(env.ctx(STAFF), { senderName: "x" })).rejects.toBeInstanceOf(ForbiddenError);
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), {})).toEqual({ ok: false, reason: "nothing_selected" });
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderPhone: "+380" })).toEqual({ ok: false, reason: "invalid_field" });
      // Nova Post приймає назву й контактну особу до 100 знаків.
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderName: "x".repeat(101) })).toEqual({ ok: false, reason: "invalid_value" });
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderCompany: "ФОП Тест Кабінет", senderName: "Тест Кабінет" })).toEqual({
        ok: true,
        changed: ["senderCompany", "senderName"],
      });
      const after = (await loadSettings(env.handle.db)).values.shipper;
      expect(after).toMatchObject({ companyName: "ФОП Тест Кабінет", contactName: "Тест Кабінет", phone: "+380670000001", taxId: "1234567890" });
      // Повторно — нічого не змінено; аудит — лише назви полів.
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderName: "  Тест   Кабінет " })).toEqual({ ok: true, changed: [] });
      const audit = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "nova_post.sender_values_applied"));
      expect(audit.map((a) => a.details)).toEqual([{ fields: ["senderCompany", "senderName"] }]);
      // Відправник — фізична особа: назва компанії не застосовується.
      await updateSetting(env.handle.db, OWNER, "shipper", { ...after, senderType: "private" });
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderCompany: "ФОП Інший" })).toEqual({ ok: false, reason: "private_sender" });
    } finally {
      const { values: now } = await loadSettings(env.handle.db);
      await updateSetting(env.handle.db, OWNER, "shipper", { ...now.shipper, ...shipperBefore });
    }
  });

  it("a plan never overwrites existing values and rejects anything but known fields", async () => {
    const holder = await variantBySku("OT-PH-BLK");
    expect(holder.hsCode).not.toBeNull();
    const before = holder.customsOverrides;
    // Наявний HS-код (із Shopify) не перезаписується — рядок відкидається, нічого не застосовано.
    expect(await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify([{ shopifyVariantId: holder.shopifyVariantId, hsCode: "9999999999" }]))).toEqual({ ok: true, applied: false });
    expect((await variantBySku("OT-PH-BLK")).customsOverrides).toEqual(before);
    for (const bad of ["not json", "{}", JSON.stringify([{ shopifyVariantId: holder.shopifyVariantId, weightGrams: 1 }]), JSON.stringify([{ shopifyVariantId: "123", hsCode: "1" }])]) {
      expect(await applyNovaPostReviewPlan(env.ctx(OWNER), bad)).toEqual({ ok: false, reason: "invalid_plan" });
    }
    // Невідомий варіант — пропускається.
    expect(await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify([{ shopifyVariantId: "gid://shopify/ProductVariant/1", hsCode: "4011500000" }]))).toEqual({ ok: true, applied: false });
    const withGid = await env.handle.db.select({ c: sql<number>`count(*)::int` }).from(productVariants).where(isNotNull(productVariants.shopifyVariantId));
    expect(Number(withGid[0]?.c ?? 0)).toBeGreaterThan(0);
  });
});
