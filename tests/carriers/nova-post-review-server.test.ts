/**
 * «Звірка з накладними Nova Post» — сервер (PGlite, імітація API Nova Post; справжнього API в тестах немає):
 * лише власник; без ключа (демо) — без мережевих запитів; лише GET (нічого не створюється); сторінки кабінету;
 * відстеження тим самим адаптером; план застосовується лише до порожніх полів, повторно — «нічого не змінено».
 * Накладні й товари — вигадані.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, isNotNull, notInArray, sql } from "drizzle-orm";
import { auditLog, orders, productVariants, shipments } from "~/db/schema";
import { ForbiddenError } from "~/domain/permissions";
import { trackingDiagnosis } from "~/modules/carrier-review/nova-post-review";
import { applyNovaPostReviewPlan, applyNovaPostSenderValues, runNovaPostWaybillReview } from "~/modules/carrier-review/nova-post-review.server";
import { loadSettings, updateSetting } from "~/modules/settings/settings.server";
import { ACTIVE_SHIPMENT_STATUSES } from "~/modules/shipments/waybill.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

const BASE = "https://api.example.invalid/v.1.0";

let env: TestEnv;
let paidOrder: string;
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
    .select({ orderNumber: orders.orderNumber })
    .from(orders)
    .where(and(eq(orders.status, "paid"), notInArray(orders.id, withWaybill)))
    .limit(1);
  if (!paid) throw new Error("demo: no paid order without a waybill");
  paidOrder = paid.orderNumber;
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

function fakeApi(opts: { lastPage?: number; shipmentsStatus?: number; trackingNotFound?: boolean; worldFound?: boolean; pages?: Record<string, unknown[]> } = {}) {
  const lastPage = opts.lastPage ?? 3;
  const calls: { method: string; host: string; path: string; query: URLSearchParams }[] = [];
  const pages: Record<string, unknown[]> = opts.pages ?? {
    "1": [cabinetShipment(1, "2026-11-01T10:00:00Z", TYRE, { clientOrder: paidOrder }), cabinetShipment(2, "2026-11-02T10:00:00Z", TYRE)],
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
      return json(200, { current_page: Number(page), last_page: lastPage, per_page: 50, total: lastPage * 50, items: pages[page] ?? [] });
    }
    if (method === "GET" && path === "/shipments/tracking/history") {
      const numbers = u.searchParams.getAll("numbers[]");
      return json(200, { items: numbers.map((n) => ({ id: "1", number: n, history_tracking: [] })) });
    }
    if (method === "GET" && path === "/shipments/tracking") {
      if (u.host === "api.novapost.com" && opts.worldFound) {
        const numbers = u.searchParams.getAll("numbers[]");
        return json(200, { currentStatus: numbers.map((n) => ({ number: n, statusCode: "4", status: "x", statusDate: "2026-12-16T10:00:00Z" })) });
      }
      if (opts.trackingNotFound) return json(404, { errors: { "": "Shipments not found 20450000000001" } });
      const numbers = u.searchParams.getAll("numbers[]");
      return json(200, {
        currentStatus: numbers.map((n, i) => ({ number: n, statusCode: i === 0 ? "4242" : "4", status: "x", statusDate: "2026-12-16T10:00:00Z" })),
        historyOnlineTracking: [],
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
  it("owner only; without a key (demo) nothing is requested", async () => {
    const api = fakeApi();
    await expect(runNovaPostWaybillReview(env.ctx(STAFF), { apiKey: "k", baseUrl: BASE, fetch: api.fetch })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(applyNovaPostReviewPlan(env.ctx(STAFF), "[]")).rejects.toBeInstanceOf(ForbiddenError);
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
    expect(r.fetch).toEqual({ total: 150, lastPage: 3, pages: [1, 3, 2] });
    expect(r.review.shipments).toMatchObject({ read: 4, considered: 4 });
    // Лише GET: авторизація, список, відстеження. Жодного створення, зміни чи видалення.
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);
    expect([...new Set(api.calls.map((c) => c.path))].sort()).toEqual(["/clients/authorization", "/shipments", "/shipments/tracking"]);
    const tracked = api.calls.find((c) => c.path === "/shipments/tracking")!.query.getAll("numbers[]");
    expect(tracked[0]).toBe("20450000000004"); // найновіша першою
    expect(r.tracking).toMatchObject({ requested: 4, returned: 4, undocumented: ["4242"], error: null, probes: [] });
    // Лише форма номерів (без самих номерів).
    expect(r.tracking.requestedShapes).toEqual([{ value: "99999999999999", n: 4 }]);
    expect(r.review.orders.shapes).toEqual([{ value: paidOrder.replace(/\d/g, "9"), n: 1 }]);
    expect(r.appOrders.total).toBeGreaterThan(0);
    expect(r.appOrders.shapes[0]?.value).toMatch(/^#9+$/);
    expect(r.review.shipments.eu).toBe(4);

    // Ризик дубля: оплачене замовлення без накладної в застосунку, а в кабінеті накладна вже є.
    expect(r.review.orders).toMatchObject({ withClientOrder: 1, matched: 1, duplicateRisk: 1, duplicateRiskOrders: [paidOrder] });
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
    expect(audit?.details).toEqual({ read: 4, considered: 4, pages: 3, planRows: r.review.plan.length, duplicateRisk: 1, tracked: 4 });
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

  it("tracking finds nothing → read-only probes explain why; an app order number with a prefix still matches by digits", async () => {
    // Замовлення застосунку з префіксом у назві («#OT7777»), а в кабінеті — лише цифри «7777».
    const withWaybill = env.handle.db.select({ id: shipments.orderId }).from(shipments).where(inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES]));
    const [other] = await env.handle.db
      .select({ id: orders.id, orderNumber: orders.orderNumber })
      .from(orders)
      .where(and(eq(orders.status, "paid"), notInArray(orders.id, withWaybill), sql`${orders.orderNumber} <> ${paidOrder}`))
      .limit(1);
    if (!other) throw new Error("demo: need a second paid order without a waybill");
    await env.handle.db.update(orders).set({ orderNumber: "#OT7777" }).where(eq(orders.id, other.id));
    try {
      const api = fakeApi({
        lastPage: 1,
        trackingNotFound: true,
        pages: {
          "1": [
            cabinetShipment(11, "2026-12-10T10:00:00Z", TYRE, { id: "9011", clientOrder: "7777" }),
            cabinetShipment(12, "2026-12-11T10:00:00Z", TYRE, { id: "9012" }),
          ],
        },
      });
      const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: api.fetch });
      if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
      expect(r.review.orders).toMatchObject({ withClientOrder: 1, matched: 1, duplicateRisk: 1, duplicateRiskOrders: ["#OT7777"], shapes: [{ value: "9999", n: 1 }] });

      // Відстеження: пакет 404 → по одному 404 → 0; тоді пробні запити (лише GET).
      expect(r.tracking).toMatchObject({ requested: 2, returned: 0, error: null });
      expect(r.tracking.probes.map((p) => [p.kind, p.status, p.found, p.requested])).toEqual([
        ["tracking_numbers", 404, 0, 2],
        ["tracking_ids", 404, 0, 2],
        ["tracking_history", 200, 2, 2],
        ["list_numbers", 200, 2, 2],
        ["tracking_world", 404, 0, 2],
      ]);
      expect(trackingDiagnosis(r.tracking)).toBe("history_works");
      // Проба міжнародного ендпоінта — лише GET на api.novapost.com (JWT — від нього ж).
      const world = api.calls.filter((c) => c.host === "api.novapost.com");
      expect(world.map((c) => c.path)).toEqual(["/clients/authorization", "/shipments/tracking"]);
      const [byNumbers, , history, list] = r.tracking.probes;
      // Помилка — без цифр (номер у тексті помилки маскується), ключі відповіді — лише імена.
      expect(byNumbers?.error).toBe("Shipments not found #");
      expect(history?.keys).toEqual(["items"]);
      expect(list?.keys).toEqual(expect.arrayContaining(["items", "total"]));
      expect(list?.shapes).toEqual([{ value: "99999999999999", n: 2 }]);
      const idsCall = api.calls.find((c) => c.path === "/shipments/tracking" && c.query.getAll("ids[]").length > 0);
      expect(idsCall?.query.getAll("ids[]")).toEqual(["9012", "9011"]);
      expect(api.calls.every((c) => c.method === "GET")).toBe(true);
      // Жодного номера накладної чи замовлення в результаті проб.
      expect(JSON.stringify(r.tracking)).not.toMatch(/2045000000001[12]/);
    } finally {
      await env.handle.db.update(orders).set({ orderNumber: other.orderNumber }).where(eq(orders.id, other.id));
    }
  });

  it("tracking works only on the international endpoint → «world_works»; no probe when the app already uses it", async () => {
    const pages = { "1": [cabinetShipment(21, "2026-12-10T10:00:00Z", TYRE), cabinetShipment(22, "2026-12-11T10:00:00Z", TYRE)] };
    const api = fakeApi({ lastPage: 1, trackingNotFound: true, worldFound: true, pages });
    const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: api.fetch });
    if (!r.ok) throw new Error(`review failed: ${JSON.stringify(r)}`);
    expect(r.tracking.probes.find((p) => p.kind === "tracking_world")).toMatchObject({ status: 200, found: 2, requested: 2 });
    // BasicTracking у фейку знаходить номери, але id-проби немає (id — не числа): висновок за пріоритетом — міжнародний ендпоінт.
    expect(trackingDiagnosis(r.tracking)).toBe("world_works");
    expect(api.calls.every((c) => c.method === "GET")).toBe(true);

    // Робочий ендпоінт уже міжнародний → окремої проби немає.
    const api2 = fakeApi({ lastPage: 1, trackingNotFound: true, pages });
    const r2 = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: "https://api.novapost.com/v.1.0", fetch: api2.fetch });
    if (!r2.ok) throw new Error("review failed");
    expect(r2.tracking.probes.map((p) => p.kind)).not.toContain("tracking_world");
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
        cabinetShipment(31, "2026-12-10T10:00:00Z", TYRE, { sender, payerType: "ThirdPerson", payerContractNumber: "ДОГ-777123" }),
        cabinetShipment(32, "2026-12-11T10:00:00Z", TYRE, { sender, payerType: "ThirdPerson", payerContractNumber: "ДОГ-777123" }),
      ],
    };
    try {
      const r = await runNovaPostWaybillReview(env.ctx(OWNER), { apiKey: "k", baseUrl: BASE, fetch: fakeApi({ lastPage: 1, pages }).fetch });
      if (!r.ok) throw new Error("review failed");
      const row = (k: string) => r.review.settings.find((x) => x.key === k)!;
      expect(row("senderCompany").shown).toEqual({ ours: "ONE TUNNE TEST", theirs: [{ value: "ФОП Тест Кабінет", n: 2 }], distinct: 1 });
      expect(row("senderName").shown).toEqual({ ours: "Тест Застосунок", theirs: [{ value: "Тест Кабінет", n: 2 }], distinct: 1 });
      for (const k of ["senderPhone", "senderEmail", "senderTin"]) expect(row(k)).toMatchObject({ verdict: "match" });
      expect(row("payerContract").shown?.theirs).toEqual([{ value: "••••7123", n: 2 }]);
      expect(JSON.stringify(r)).not.toContain("777123");

      await expect(applyNovaPostSenderValues(env.ctx(STAFF), { senderName: "x" })).rejects.toBeInstanceOf(ForbiddenError);
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), {})).toEqual({ ok: false, reason: "nothing_selected" });
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderPhone: "+380" })).toEqual({ ok: false, reason: "invalid_field" });
      expect(await applyNovaPostSenderValues(env.ctx(OWNER), { senderName: "x".repeat(121) })).toEqual({ ok: false, reason: "invalid_value" });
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
