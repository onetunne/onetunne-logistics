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
import { applyNovaPostReviewPlan, runNovaPostWaybillReview } from "~/modules/carrier-review/nova-post-review.server";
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

function fakeApi(opts: { lastPage?: number; shipmentsStatus?: number } = {}) {
  const lastPage = opts.lastPage ?? 3;
  const calls: { method: string; path: string; query: URLSearchParams }[] = [];
  const pages: Record<string, unknown[]> = {
    "1": [cabinetShipment(1, "2026-11-01T10:00:00Z", TYRE, { clientOrder: paidOrder }), cabinetShipment(2, "2026-11-02T10:00:00Z", TYRE)],
    "2": [cabinetShipment(3, "2026-12-01T10:00:00Z", { ...TYRE, customerId: "OT-LT-STD", hsCode: "8512.10.00.00", nameEng: "LED light set", name: "Світло LED", materialEng: "Plastic" })],
    [String(lastPage)]: [cabinetShipment(4, "2026-12-15T10:00:00Z", TYRE, { onlineTracking: { tracking_status_code: "4" } })],
  };
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/v\.1\.0/, "");
    const method = init?.method ?? "GET";
    calls.push({ method, path, query: u.searchParams });
    const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (path === "/clients/authorization") return json(200, { jwt: "eyJa.eyJb.sig" });
    if (method === "GET" && path === "/shipments") {
      if (opts.shipmentsStatus) return json(opts.shipmentsStatus, { errors: { "": "temporarily unavailable" } });
      const page = u.searchParams.get("page") ?? "1";
      return json(200, { current_page: Number(page), last_page: lastPage, per_page: 50, total: lastPage * 50, items: pages[page] ?? [] });
    }
    if (method === "GET" && path === "/shipments/tracking") {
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
    expect(r.tracking).toMatchObject({ requested: 4, returned: 4, undocumented: ["4242"], error: null });

    // Ризик дубля: оплачене замовлення без накладної в застосунку, а в кабінеті накладна вже є.
    expect(r.review.orders).toMatchObject({ withClientOrder: 1, matched: 1, duplicateRisk: 1, duplicateRiskOrders: [paidOrder] });
    // План: покришка (без митних даних у демо) — з її рядків; у світла заповнюється лише порожній опис українською,
    // наявні HS-код, опис англійською й матеріал не чіпаються.
    const tyre = await variantBySku("OT-TR-1025");
    expect(r.review.plan).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ shopifyVariantId: tyre.shopifyVariantId, hsCode: "4011500000", customsDescription: "Scooter tyre 10x2.5", material: "Rubber", customsDescriptionLocal: "Покришка 10x2.5" }),
      ]),
    );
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
    expect(after.customsOverrides).toMatchObject({ hsCode: "4011500000", customsDescription: "Scooter tyre 10x2.5", customsDescriptionLocal: "Покришка 10x2.5", material: "Rubber" });
    expect({ hs: after.hsCode, material: after.material }).toEqual({ hs: tyre.hsCode, material: tyre.material });
    expect(await applyNovaPostReviewPlan(env.ctx(OWNER), JSON.stringify(r.review.plan))).toEqual({ ok: true, applied: false });
    const [row] = await env.handle.db.select({ c: sql<number>`count(*)::int` }).from(shipments);
    expect(Number(row?.c ?? 0)).toBe(shipmentsBefore);
    const appliedAudit = await env.handle.db.select().from(auditLog).where(eq(auditLog.action, "nova_post.waybill_review_applied"));
    expect(appliedAudit.at(-1)?.details).toEqual({ rows: r.review.plan.length, ok: true });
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
