/**
 * Збережений результат «Звірки з накладними Nova Post» (імітація API, вигадані накладні): результат не зникає після інших
 * дій, невдала спроба його не стирає, чужий магазин і демо без ключа його не отримують.
 */
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { orderExternalWaybills, orders, products, productVariants, settings, stores } from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import { CABINET_MAX_PAGES, CABINET_PAGE_SIZE } from "~/modules/carrier-review/cabinet.server";
import { loadCabinetState } from "~/modules/carrier-review/cabinet-state.server";
import { loadSavedReview, runAndSaveReview } from "~/modules/carrier-review/review-state.server";
import { APP_STATE_MAX_CHARS } from "~/modules/settings/app-state.server";
import { exportSettingsFile } from "~/modules/settings/transfer.server";
import type { ServiceContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

const KEY = "state.nova_post_review";
const deps = (status = 200, items: unknown[] = []) => ({
  apiKey: "k",
  baseUrl: "https://api.example.invalid/v.1.0",
  fetch: async (url: string) => {
    const json = (s: number, body: unknown) => new Response(JSON.stringify(body), { status: s, headers: { "content-type": "application/json" } });
    if (url.includes("/clients/authorization")) return json(200, { jwt: "eyJa.eyJb.sig" });
    if (status !== 200) return json(status, { errors: { "": "temporarily unavailable" } });
    const query = new URL(url).searchParams;
    const [limit, page] = [Number(query.get("limit") ?? 50), Number(query.get("page") ?? 1)];
    return json(200, { current_page: page, last_page: Math.max(1, Math.ceil(items.length / limit)), per_page: limit, total: items.length, items: items.slice((page - 1) * limit, page * limit) });
  },
});

describe("збережений результат звірки", () => {
  let env: TestEnv;
  let minute = 0;
  const ctx = (actor = OWNER, mode: ServiceContext["mode"] = "demo"): ServiceContext => ({
    ...env.ctx(actor),
    mode,
    now: () => new Date(Date.parse("2026-12-28T10:00:00Z") + 60_000 * minute),
  });
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    await env.handle.db.insert(stores).values({ id: "default", shopDomain: "a.myshopify.com", name: "A" }).onConflictDoNothing();
  });
  afterAll(() => env.close());
  beforeEach(async () => {
    minute = 0;
    await env.handle.db.delete(settings).where(eq(settings.key, KEY));
    await env.handle.db.update(stores).set({ shopDomain: "a.myshopify.com" }).where(eq(stores.id, "default"));
  });

  it("успіх зберігається; невдала спроба показується окремо й результату не стирає; наступний успіх її прибирає", async () => {
    expect(await loadSavedReview(ctx())).toBeNull();
    expect((await runAndSaveReview(ctx(), deps())).ok).toBe(true);
    const first = await loadSavedReview(ctx());
    expect(first).toMatchObject({ last: { ok: true, checkedAt: "2026-12-28T10:00:00.000Z" }, failure: null });

    minute = 5;
    expect(await runAndSaveReview(ctx(), deps(503))).toMatchObject({ ok: false, reason: "fetch_failed", status: 503 });
    const second = await loadSavedReview(ctx());
    expect(second?.last).toEqual(first?.last);
    expect(second?.failure).toMatchObject({ at: "2026-12-28T10:05:00.000Z", status: 503 });

    minute = 9;
    await runAndSaveReview(ctx(), deps());
    expect(await loadSavedReview(ctx())).toMatchObject({ last: { checkedAt: "2026-12-28T10:09:00.000Z" }, failure: null });
  });

  it("результат, збережений попередньою версією застосунку (інша форма), не показується й не заважає новому", async () => {
    const old = { last: { ok: true, review: { orders: { withClientOrder: 80, matched: 0, duplicateRisk: 0 } }, checkedAt: "2026-12-27T10:00:00.000Z" }, failure: null };
    await env.handle.db.insert(settings).values({ key: KEY, value: { format: 1, shop: null, data: old }, version: 1, updatedBy: "test" });
    expect(await loadSavedReview(ctx())).toBeNull();
    await runAndSaveReview(ctx(), deps(503));
    expect(await loadSavedReview(ctx())).toMatchObject({ last: null, failure: { status: 503 } });
    await runAndSaveReview(ctx(), deps());
    expect((await loadSavedReview(ctx()))?.last?.review.orders).toMatchObject({ waybills: 0, matched: 0, risk: { total: 0, orders: [] } });
  });

  it("найбільша звірка (500 накладних, 200 товарів у плані, найдовші значення) вміщується в обидва стани з великим запасом", async () => {
    const [read, variants] = [CABINET_MAX_PAGES * CABINET_PAGE_SIZE, 200];
    const long = (prefix: string, i: number, max: number) => `${prefix} ${i} ${"довгий опис ".repeat(20)}`.slice(0, max);
    const number = (i: number) => `2045${String(i).padStart(10, "0")}`;
    const at = (i: number) => new Date(Date.parse("2026-12-27T10:00:00Z") - i * 3_600_000);
    const db = env.handle.db;
    try {
      const productRows = await db
        .insert(products)
        .values(Array.from({ length: variants }, (_, i) => ({ title: long("Товар", i, 250), status: "ACTIVE" })))
        .returning({ id: products.id });
      await db.insert(productVariants).values(
        productRows.map((p, i) => ({ productId: p.id, title: long("Варіант", i, 250), sku: `SKU-${i}`, shopifyVariantId: `gid://shopify/ProductVariant/${40_000_000_000_000 + i}`, price: "10.00", currency: "USD" })),
      );
      const orderRows = await db
        .insert(orders)
        .values(Array.from({ length: read }, (_, i) => ({ source: "shopify" as const, orderNumber: `#${20_000 + i}`, currency: "USD", subtotal: "10.00", total: "10.00", shipCountryCode: "PL", placedAt: at(i + 24) })))
        .returning({ id: orders.id });
      await db.insert(orderExternalWaybills).values(orderRows.map((o, i) => ({ orderId: o.id, numberNorm: number(i), numberClass: "ua14" as const, source: "shopify_fulfillment" as const, createdBy: "test" })));
      const items = Array.from({ length: read }, (_, i) => ({
        id: `0000-${i}`,
        number: number(i),
        status: "Accepted",
        createdAt: at(i).toISOString(),
        clientOrder: `Клієнт ${"x".repeat(60)} ${i}`,
        payerType: i % 2 ? "Sender" : "ThirdPerson",
        sender: { countryCode: "UA" },
        recipient: { countryCode: "PL" },
        parcels: [],
        services: [],
        invoice: {
          incoterm: "DDP",
          items: [{ customerId: `SKU-${i % variants}`, hsCode: "8714109000", name: long("Опис", i % variants, 200), nameEng: long("Description", i % variants, 200), materialEng: long("Material", i % variants, 50), madeInCountryCode: "UA" }],
        },
      }));
      const outcome = await runAndSaveReview(ctx(), deps(200, items));
      if (!outcome.ok) throw new Error(JSON.stringify(outcome));
      expect(outcome.fetch).toMatchObject({ total: read, pages: [1, 5, 2, 3, 4], complete: true });
      expect(outcome.review.orders).toMatchObject({ waybills: read, matched: read, orders: read });
      expect(outcome.review.plan).toHaveLength(variants);
      expect((await loadCabinetState(ctx()))?.matches).toHaveLength(read);

      const sizes = await db.select({ key: settings.key, chars: sql<number>`length(${settings.value}::text)::int` }).from(settings).where(sql`${settings.key} in (${KEY}, 'state.nova_post_cabinet')`);
      const size = new Map(sizes.map((r) => [r.key, r.chars]));
      expect(size.get("state.nova_post_cabinet")).toBeLessThan(APP_STATE_MAX_CHARS / 10);
      expect(size.get(KEY)).toBeLessThan(APP_STATE_MAX_CHARS / 2);
    } finally {
      await db.delete(orders);
      await db.delete(products);
    }
  });

  it("без ключа нічого не зберігається; працівник звірку не запускає", async () => {
    expect(await runAndSaveReview(ctx(), {})).toEqual({ ok: false, reason: "not_configured" });
    await expect(runAndSaveReview(ctx(STAFF), deps())).rejects.toThrow();
    expect(await loadSavedReview(ctx())).toBeNull();
  });

  it("робочий режим: результат належить магазину — після переходу на інший магазин його немає; системний актор зберігає", async () => {
    await runAndSaveReview(ctx(SYSTEM_ACTOR, "production"), deps());
    expect((await loadSavedReview(ctx(OWNER, "production")))?.last?.ok).toBe(true);
    await env.handle.db.update(stores).set({ shopDomain: "b.myshopify.com" }).where(eq(stores.id, "default"));
    expect(await loadSavedReview(ctx(OWNER, "production"))).toBeNull();
  });

  it("файл налаштувань результату не містить", async () => {
    await runAndSaveReview(ctx(), deps());
    const [row] = await env.handle.db.select({ n: sql<number>`count(*)::int` }).from(settings).where(eq(settings.key, KEY));
    expect(row?.n).toBe(1);
    expect(JSON.stringify(await exportSettingsFile(ctx()))).not.toContain("nova_post_review");
  });
});
