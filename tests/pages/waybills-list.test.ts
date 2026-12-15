/**
 * «Накладні» (компактний список): чиста таблиця категорій (усі TrackingStatus × усі стани накладної), параметри адреси,
 * «без змін», а також loader на PGlite — лічильники вкладок (SQL = чиста функція на всіх комбінаціях), пошук, країна,
 * період, сортування, «без змін», 50 на сторінку, посилання на Shopify (робочий режим), дозвіл orders.view, SSR uk/en.
 * Дані вигадані (замовлення #T…, імена «Test …»).
 */
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TRACKING_STATUSES } from "~/components/tracking-badge";
import { orders, shipmentStatusEnum, shipments, stores } from "~/db/schema";
import { ORDER_STATUSES, type OrderStatus } from "~/domain/order-status";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import type { TrackingStatus } from "~/integrations/carriers/types";
import {
  DAY_MS,
  IN_TRANSIT_ORDER_STATUSES,
  KNOWN_TRACKING_STATUSES,
  NOT_SENT_ORDER_STATUSES,
  SHIPMENT_STATUSES,
  STALE_DAYS,
  STALE_NOT_SHIPPED_DAYS,
  WAYBILL_CATEGORIES,
  WAYBILL_PAGE_SIZE,
  countryFlag,
  parseWaybillFilters,
  shopifyAdminOrderUrl,
  staleDays,
  waybillCategory,
  waybillSearch,
  type ShipmentStatus,
  type WaybillCategory,
} from "~/modules/shipments/waybill-categories";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, type TestEnv } from "../helpers";
import { renderPage } from "../stage6/analytics/render";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/server/context.server")>()),
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-12-10T12:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * DAY_MS);

// ---------------------------------------------------------------------------------------------------------------
// Чиста таблиця
// ---------------------------------------------------------------------------------------------------------------

/**
 * Незалежна (від модуля) таблиця очікувань. Новий TrackingStatus, стан накладної чи статус замовлення без рядка тут →
 * тест падає (перевірка ключів нижче).
 */
/** created + замовлення вже не «до передачі»: статус відстеження → категорія; null — за статусом замовлення. */
const EXPECTED_TRACKING: Record<TrackingStatus, WaybillCategory | null> = {
  created: null,
  unknown: null,
  accepted: "in_transit",
  in_transit: "in_transit",
  customs: "customs",
  out_for_delivery: "awaiting",
  delivered: "delivered",
  failed_attempt: "problem",
  lost: "problem",
  exception: "problem",
  returning: "returned",
  returned: "returned",
  cancelled: "cancelled",
};
/** created без статусу передачі у відстеженні → за статусом замовлення. */
const EXPECTED_ORDER: Record<OrderStatus, WaybillCategory> = {
  paid: "problem",
  awaiting_review: "problem",
  needs_correction: "problem",
  waybill_created: "created_not_sent",
  awaiting_picking: "created_not_sent",
  packed: "created_not_sent",
  handed_to_carrier: "in_transit",
  in_transit: "in_transit",
  customs: "customs",
  delivered: "delivered",
  delivery_problem: "problem",
  returned: "returned",
  cancelled: "cancelled",
};
/** Стан накладної, що визначає категорію незалежно від решти (created — за таблицями вище). */
const EXPECTED_STATUS: Record<ShipmentStatus, WaybillCategory | "by_order"> = {
  creating: "created_not_sent",
  created: "by_order",
  unknown: "problem",
  failed: "problem",
  cancelled: "cancelled",
};
const TRACKING_VALUES: Array<string | null> = [...TRACKING_STATUSES, null, "carrier_specific_new_value"];
/** Як плитки головної (modules/dashboard/attention.server.ts). */
const NOT_SENT: readonly OrderStatus[] = ["waybill_created", "awaiting_picking", "packed"];
const IN_TRANSIT: readonly OrderStatus[] = ["handed_to_carrier", "in_transit", "customs", "delivery_problem"];

function expectedCategory(status: ShipmentStatus, tracking: string | null, orderStatus: OrderStatus): WaybillCategory {
  const byStatus = EXPECTED_STATUS[status];
  if (byStatus !== "by_order") return byStatus;
  if (NOT_SENT.includes(orderStatus)) return "created_not_sent";
  const known = tracking !== null && Object.hasOwn(EXPECTED_TRACKING, tracking) ? EXPECTED_TRACKING[tracking as TrackingStatus] : null;
  return known ?? EXPECTED_ORDER[orderStatus];
}

/** «Без змін» за визначенням плитки «Затримані» головної. */
function expectedStale(status: ShipmentStatus, orderStatus: OrderStatus, tracking: string | null, createdAt: Date, lastUpdateAt: Date): boolean {
  if (status !== "created") return false;
  if (NOT_SENT.includes(orderStatus)) return createdAt.getTime() < NOW.getTime() - 2 * DAY_MS;
  const final = tracking === "delivered" || tracking === "returned" || tracking === "cancelled";
  return IN_TRANSIT.includes(orderStatus) && !final && lastUpdateAt.getTime() < NOW.getTime() - 5 * DAY_MS;
}

describe("waybill categories (pure)", () => {
  it("covers every TrackingStatus, shipment status and order status — a new value fails here", () => {
    expect([...KNOWN_TRACKING_STATUSES].sort()).toEqual([...TRACKING_STATUSES].sort());
    expect(Object.keys(EXPECTED_TRACKING).sort()).toEqual([...TRACKING_STATUSES].sort());
    expect([...SHIPMENT_STATUSES].sort()).toEqual([...shipmentStatusEnum.enumValues].sort());
    expect(Object.keys(EXPECTED_STATUS).sort()).toEqual([...shipmentStatusEnum.enumValues].sort());
    expect(Object.keys(EXPECTED_ORDER).sort()).toEqual([...ORDER_STATUSES].sort());
    expect([...NOT_SENT_ORDER_STATUSES]).toEqual(NOT_SENT);
    expect([...IN_TRANSIT_ORDER_STATUSES]).toEqual(IN_TRANSIT);
  });

  it("maps every (shipment status × tracking status × order status) combination as documented", () => {
    for (const status of SHIPMENT_STATUSES) {
      for (const tracking of TRACKING_VALUES) {
        for (const orderStatus of ORDER_STATUSES) {
          expect(waybillCategory({ status, trackingStatus: tracking, orderStatus }), `${status}/${tracking}/${orderStatus}`).toBe(
            expectedCategory(status, tracking, orderStatus),
          );
        }
      }
    }
    // Ключові рядки: «Очікують отримання» = out_for_delivery; «Створені, не відправлені» — за статусом замовлення.
    expect(waybillCategory({ status: "created", trackingStatus: "out_for_delivery", orderStatus: "in_transit" })).toBe("awaiting");
    expect(waybillCategory({ status: "created", trackingStatus: "in_transit", orderStatus: "in_transit" })).toBe("in_transit");
    expect(waybillCategory({ status: "created", trackingStatus: null, orderStatus: "packed" })).toBe("created_not_sent");
    expect(waybillCategory({ status: "unknown", trackingStatus: null, orderStatus: "awaiting_review" })).toBe("problem");
  });

  it("stale = dashboard «delayed»: not sent > 2 days from creation; in transit > 5 days since the last carrier update", () => {
    expect(STALE_NOT_SHIPPED_DAYS).toBe(2);
    expect(STALE_DAYS).toBe(5);
    const at = (status: ShipmentStatus, orderStatus: OrderStatus, trackingStatus: string | null, created: number, last: number) =>
      staleDays({ status, orderStatus, trackingStatus, createdAt: ago(created), lastUpdateAt: ago(last) }, NOW);
    expect(at("created", "packed", null, 1.9, 1.9)).toBeNull();
    expect(at("created", "packed", null, 3.2, 0.1)).toBe(3);
    expect(at("created", "in_transit", "in_transit", 10, 4.9)).toBeNull();
    expect(at("created", "in_transit", "in_transit", 10, 6.5)).toBe(6);
    expect(at("created", "customs", "customs", 10, 6.5)).toBe(6);
    expect(at("created", "delivery_problem", null, 10, 8)).toBe(8);
    expect(at("created", "in_transit", "delivered", 10, 8)).toBeNull();
    expect(at("created", "delivered", null, 30, 30)).toBeNull();
    expect(at("unknown", "waybill_created", null, 30, 30)).toBeNull();
    expect(at("creating", "awaiting_review", null, 30, 30)).toBeNull();
    for (const status of SHIPMENT_STATUSES)
      for (const orderStatus of ORDER_STATUSES)
        for (const tracking of TRACKING_VALUES)
          for (const [c, l] of [[1, 1], [3, 3], [10, 6], [10, 1]] as const)
            expect(at(status, orderStatus, tracking, c, l) !== null, `${status}/${orderStatus}/${tracking}/${c}/${l}`).toBe(expectedStale(status, orderStatus, tracking, ago(c), ago(l)));
  });

  it("query parameters: parse, defaults omitted, invalid values ignored, round trip", () => {
    const f = parseWaybillFilters(new URLSearchParams("cat=customs&q=%20%231001%20&country=de&from=2026-12-09&to=2026-12-01&carrier=test&sort=duration_desc&stale=1&page=3"));
    expect(f).toEqual({ cat: "customs", q: "#1001", country: "DE", from: "2026-12-01", to: "2026-12-09", carrier: "test", sort: "duration_desc", stale: true, page: 3 });
    expect(parseWaybillFilters(new URLSearchParams(waybillSearch(f).slice(1)))).toEqual(f);
    expect(parseWaybillFilters(new URLSearchParams("cat=nope&country=Germany&from=2026-02-30&sort=x&page=-1&carrier=a%20b"))).toEqual({
      cat: null, q: "", country: null, from: null, to: null, carrier: null, sort: "created_desc", stale: false, page: 1,
    });
    expect(waybillSearch({ sort: "created_desc", page: 1, stale: false })).toBe("");
  });

  it("Shopify admin link and country flag", () => {
    expect(shopifyAdminOrderUrl("demo-shop.myshopify.com", "gid://shopify/Order/5550001")).toBe("https://admin.shopify.com/store/demo-shop/orders/5550001");
    expect(shopifyAdminOrderUrl("demo-shop.myshopify.com", "123")).toBe("https://admin.shopify.com/store/demo-shop/orders/123");
    expect(shopifyAdminOrderUrl(null, "gid://shopify/Order/1")).toBeNull();
    expect(shopifyAdminOrderUrl("evil.example.com", "gid://shopify/Order/1")).toBeNull();
    expect(shopifyAdminOrderUrl("demo-shop.myshopify.com", "gid://shopify/Product/1")).toBeNull();
    expect(countryFlag("DE")).toBe("🇩🇪");
    expect(countryFlag("de")).toBe("");
    expect(countryFlag(null)).toBe("");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Loader (PGlite)
// ---------------------------------------------------------------------------------------------------------------

let page: typeof import("~/pages/waybills");
let seq = 0;

interface ShipmentSpec {
  order: string;
  country?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  shopifyOrderId?: string | null;
  status: ShipmentStatus;
  orderStatus?: OrderStatus;
  tracking?: string | null;
  handedOverAt?: Date | null;
  carrierStatusAt?: Date | null;
  deliveredAt?: Date | null;
  createdAt: Date;
  updatedAt?: Date;
  waybill?: string | null;
  carrier?: string;
}

async function insertShipment(env: TestEnv, s: ShipmentSpec): Promise<string> {
  const [o] = await env.handle.db
    .insert(orders)
    .values({
      source: s.shopifyOrderId ? "shopify" : "demo",
      shopifyOrderId: s.shopifyOrderId ?? null,
      orderNumber: s.order,
      status: s.orderStatus ?? "waybill_created",
      currency: "EUR",
      subtotal: "10.00",
      total: "10.00",
      shipCountryCode: s.country === undefined ? "DE" : s.country,
      shipFirstName: s.firstName ?? null,
      shipLastName: s.lastName ?? null,
      placedAt: s.createdAt,
    })
    .returning({ id: orders.id });
  seq += 1;
  const [row] = await env.handle.db
    .insert(shipments)
    .values({
      orderId: o!.id,
      carrierCode: s.carrier ?? "test",
      mode: "test",
      status: s.status,
      carrierReference: `REF-${seq}`,
      waybillNumber: s.waybill === undefined ? `TW${String(seq).padStart(8, "0")}` : s.waybill,
      trackingStatus: s.tracking ?? null,
      handedOverAt: s.handedOverAt ?? null,
      carrierStatusAt: s.carrierStatusAt ?? null,
      deliveredAt: s.deliveredAt ?? null,
      chargeableWeightGrams: 500,
      createdBy: "test",
      createdAt: s.createdAt,
      updatedAt: s.updatedAt ?? s.createdAt,
    })
    .returning({ id: shipments.id });
  return row!.id;
}

function setCtx(env: TestEnv, actor: Actor = OWNER, opts: { mode?: "demo" | "production"; locale?: "uk" | "en" } = {}) {
  const mode = opts.mode ?? "demo";
  m.ctx = { ...env.ctx(actor), now: () => NOW, mode, basePath: mode === "demo" ? "/demo" : "/app", locale: opts.locale ?? "uk" };
}

async function load(query = "") {
  return page.loader({ request: new Request(`http://localhost/demo/waybills${query}`), params: {}, context: {} } as never);
}

beforeAll(async () => {
  page = await import("~/pages/waybills");
});

describe("waybills loader: categories and stale in SQL = pure functions (every combination)", () => {
  let env: TestEnv;
  const expected = new Map<string, { cat: WaybillCategory; stale: boolean }>();

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    // Кожна комбінація (стан накладної × відстеження × статус замовлення) — окреме замовлення; час — 3 варіанти по колу:
    // старе з давнім статусом перевізника / старе з недавньою передачею / нове.
    const specs: Array<{ status: ShipmentStatus; tracking: string | null; orderStatus: OrderStatus; createdAt: Date; handedOverAt: Date | null; carrierStatusAt: Date | null }> = [];
    for (const status of SHIPMENT_STATUSES)
      for (const tracking of TRACKING_VALUES)
        for (const orderStatus of ORDER_STATUSES) {
          const v = specs.length % 3;
          specs.push({
            status,
            tracking,
            orderStatus,
            createdAt: v === 2 ? ago(1) : ago(10),
            handedOverAt: v === 1 ? ago(1) : null,
            carrierStatusAt: v === 0 ? ago(6) : null,
          });
        }
    const orderRows = await env.handle.db
      .insert(orders)
      .values(specs.map((sp, i) => ({ source: "demo" as const, orderNumber: `#T${String(i).padStart(4, "0")}`, status: sp.orderStatus, currency: "EUR", subtotal: "10.00", total: "10.00", shipCountryCode: "DE", placedAt: sp.createdAt })))
      .returning({ id: orders.id, orderNumber: orders.orderNumber });
    const byNumber = new Map(orderRows.map((o) => [o.orderNumber, o.id]));
    const shipmentRows = await env.handle.db
      .insert(shipments)
      .values(
        specs.map((sp, i) => ({
          orderId: byNumber.get(`#T${String(i).padStart(4, "0")}`)!,
          carrierCode: "test",
          mode: "test" as const,
          status: sp.status,
          carrierReference: `PAR-${i}`,
          trackingStatus: sp.tracking,
          handedOverAt: sp.handedOverAt,
          carrierStatusAt: sp.carrierStatusAt,
          createdBy: "test",
          createdAt: sp.createdAt,
          updatedAt: sp.createdAt,
        })),
      )
      .returning({ id: shipments.id, ref: shipments.carrierReference });
    for (const r of shipmentRows) {
      const sp = specs[Number(r.ref.slice(4))]!;
      const last = sp.carrierStatusAt ?? sp.handedOverAt ?? sp.createdAt;
      expected.set(r.id, { cat: expectedCategory(sp.status, sp.tracking, sp.orderStatus), stale: expectedStale(sp.status, sp.orderStatus, sp.tracking, sp.createdAt, last) });
    }
  }, 120_000);
  afterAll(async () => {
    await env.close();
  });

  it("tab counters (one grouped query) and the stale counters equal the pure functions; each tab lists exactly its shipments", async () => {
    setCtx(env);
    const all = await load();
    const want = Object.fromEntries(["all", ...WAYBILL_CATEGORIES].map((k) => [k, 0])) as Record<string, number>;
    const wantStale = { ...want };
    for (const { cat, stale } of expected.values()) {
      want[cat]! += 1;
      want.all! += 1;
      if (stale) {
        wantStale[cat]! += 1;
        wantStale.all! += 1;
      }
    }
    expect(all.counts).toEqual(want);
    expect(all.total).toBe(expected.size);
    expect(all.staleCount).toBe(wantStale.all);
    expect(wantStale.all).toBeGreaterThan(0);
    expect((await load("?stale=1")).counts).toEqual(wantStale);
    for (const cat of WAYBILL_CATEGORIES) {
      const ids: string[] = [];
      for (let p = 1; ; p += 1) {
        const data = await load(`?cat=${cat}&page=${p}`);
        for (const r of data.shipments) {
          expect(r.category, r.id).toBe(cat);
          expect(expected.get(r.id)?.cat, r.id).toBe(cat);
          expect(r.staleDays !== null, r.id).toBe(expected.get(r.id)?.stale);
          ids.push(r.id);
        }
        if (p >= data.pages) break;
      }
      expect(ids.length, cat).toBe(want[cat]);
    }
  });
});

describe("waybills loader: search, filters, sort, stale, pagination, permission", () => {
  let env: TestEnv;
  const id: Record<string, string> = {};

  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
    id.inTransit = await insertShipment(env, { order: "#2001", firstName: "Anna", lastName: "Testenko", status: "created", orderStatus: "in_transit", tracking: "in_transit", createdAt: ago(3), handedOverAt: ago(2), carrierStatusAt: ago(1), waybill: "20 4500 1234" });
    id.notShipped = await insertShipment(env, { order: "#2002", country: "PL", firstName: "Bohdan", lastName: "Demo", status: "created", createdAt: ago(3) });
    id.customs = await insertShipment(env, { order: "#2003", status: "created", orderStatus: "customs", tracking: "customs", createdAt: ago(8), handedOverAt: ago(7.5), carrierStatusAt: ago(6) });
    id.delivered = await insertShipment(env, { order: "#2004", country: "FR", status: "created", orderStatus: "delivered", tracking: "delivered", createdAt: ago(10), handedOverAt: ago(9), carrierStatusAt: ago(1), deliveredAt: ago(1) });
    id.cancelled = await insertShipment(env, { order: "#2005", orderStatus: "awaiting_review", status: "cancelled", createdAt: ago(1), updatedAt: ago(0.5) });
    id.unknown = await insertShipment(env, { order: "#2006", country: "US", status: "unknown", orderStatus: "awaiting_review", createdAt: ago(6), waybill: null });
    id.awaiting = await insertShipment(env, { order: "#2007", status: "created", orderStatus: "in_transit", tracking: "out_for_delivery", createdAt: ago(4), handedOverAt: ago(3.5), carrierStatusAt: ago(0.5) });
    id.returned = await insertShipment(env, { order: "#2008", status: "created", orderStatus: "returned", tracking: "returned", createdAt: ago(20), handedOverAt: ago(19), carrierStatusAt: ago(2) });
    id.fresh = await insertShipment(env, { order: "#2009", status: "created", createdAt: ago(0.1), shopifyOrderId: "gid://shopify/Order/5550009" });
  }, 120_000);
  afterAll(async () => {
    await env.close();
  });

  const ids = (data: Awaited<ReturnType<typeof load>>) => data.shipments.map((r) => r.id);

  it("tabs count each category; rows carry only list fields", async () => {
    setCtx(env);
    const data = await load();
    expect(data.counts).toEqual({ all: 9, created_not_sent: 2, in_transit: 1, customs: 1, awaiting: 1, delivered: 1, problem: 1, returned: 1, cancelled: 1 });
    expect(data.statusCounts).toEqual({ creating: 0, created: 7, unknown: 1, failed: 0, cancelled: 1 });
    for (const r of data.shipments) {
      expect(Object.keys(r)).not.toContain("requestSnapshot");
      expect(Object.keys(r)).not.toContain("lastError");
    }
    // Демо: без посилань на адмінку Shopify.
    expect(data.shipments.every((r) => r.shopifyAdminUrl === null)).toBe(true);
    expect(data.options.countries.map((c) => c.code)).toEqual(["DE", "FR", "PL", "US"]);
    expect(data.options.carriers).toEqual(["test"]);
  });

  it("search: order number with or without #, waybill number (spaces ignored), customer name; LIKE wildcards are literal", async () => {
    setCtx(env);
    expect(ids(await load("?q=2001"))).toEqual([id.inTransit]);
    expect(ids(await load("?q=%232002"))).toEqual([id.notShipped]);
    expect(ids(await load("?q=2045001234"))).toEqual([id.inTransit]);
    expect(ids(await load("?q=4500%201234"))).toEqual([id.inTransit]);
    expect(ids(await load("?q=anna"))).toEqual([id.inTransit]);
    expect(ids(await load("?q=anna%20testenko"))).toEqual([id.inTransit]);
    expect(ids(await load("?q=demo%20bohdan"))).toEqual([id.notShipped]);
    expect((await load("?q=%25")).total).toBe(0);
    expect((await load("?q=_")).total).toBe(0);
    // Пошук звужує й лічильники вкладок.
    expect((await load("?q=2001")).counts.all).toBe(1);
  });

  it("country, carrier and created-date filters (Kyiv dates)", async () => {
    setCtx(env);
    const de = await load("?country=de");
    expect(de.total).toBe(6);
    expect(de.shipments.every((r) => r.countryCode === "DE")).toBe(true);
    expect(ids(await load("?country=PL"))).toEqual([id.notShipped]);
    expect((await load("?carrier=other")).total).toBe(0);
    expect((await load("?carrier=test")).total).toBe(9);
    const kyivDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv" }).format(d);
    const day = kyivDay(ago(8));
    expect(ids(await load(`?from=${day}&to=${day}`))).toEqual([id.customs]);
    // #2007 (4 дн.), #2001, #2002 (3), #2005 (1), #2009 (сьогодні).
    expect((await load(`?from=${kyivDay(ago(4))}`)).total).toBe(5);
  });

  it("sort: created (default), last update, duration", async () => {
    setCtx(env);
    const created = (await load()).shipments.map((r) => new Date(r.createdAt).getTime());
    expect(created).toEqual([...created].sort((a, b) => b - a));
    const updated = (await load("?sort=updated_desc")).shipments;
    expect(updated[0]!.id).toBe(id.fresh);
    const lastChanges = updated.map((r) => new Date(r.lastChangeAt).getTime());
    expect(lastChanges).toEqual([...lastChanges].sort((a, b) => b - a));
    const byDuration = (await load("?sort=duration_desc")).shipments;
    const durations = byDuration.map((r) => r.durationMs);
    expect(durations).toEqual([...durations].sort((a, b) => b - a));
    // Повернення: від передачі (19 дн. тому) до останнього статусу (2 дн. тому) = 17 дн.; доставлена: 9 → 1 = 8 дн.
    expect(byDuration[0]!.id).toBe(id.returned);
    expect(Math.round(byDuration.find((r) => r.id === id.returned)!.durationMs / DAY_MS)).toBe(17);
    expect(Math.round(byDuration.find((r) => r.id === id.delivered)!.durationMs / DAY_MS)).toBe(8);
  });

  it("stale: flag on rows, chip counter and ?stale=1 filter (tabs count stale ones)", async () => {
    setCtx(env);
    const all = await load();
    const flagged = Object.fromEntries(all.shipments.map((r) => [r.id, r.staleDays]));
    expect(flagged[id.notShipped!]).toBe(3);
    expect(flagged[id.customs!]).toBe(6);
    // Як «Затримані» на головній: лише created (невідомий результат — у «Проблемних», не «без змін»).
    for (const k of ["inTransit", "delivered", "cancelled", "awaiting", "returned", "fresh", "unknown"]) expect(flagged[id[k]!], k).toBeNull();
    expect(all.staleCount).toBe(2);
    const stale = await load("?stale=1");
    expect(new Set(ids(stale))).toEqual(new Set([id.notShipped, id.customs]));
    expect(stale.counts).toMatchObject({ all: 2, created_not_sent: 1, customs: 1, problem: 0, in_transit: 0 });
    expect((await load("?cat=customs")).staleCount).toBe(1);
    expect(ids(await load("?cat=created_not_sent&stale=1"))).toEqual([id.notShipped]);
  });

  it("pagination: 50 per page with total; out-of-range page is clamped", async () => {
    setCtx(env);
    const filler = Array.from({ length: 2 * WAYBILL_PAGE_SIZE + 3 }, (_, i) => i);
    for (const i of filler) await insertShipment(env, { order: `#P${String(i).padStart(4, "0")}`, country: "SE", status: "cancelled", createdAt: ago(30 + i / 100) });
    const p1 = await load("?country=SE");
    expect(p1.total).toBe(filler.length);
    expect(p1.pages).toBe(3);
    expect(p1.shipments).toHaveLength(WAYBILL_PAGE_SIZE);
    expect(p1.truncated).toBe(true);
    const p3 = await load("?country=SE&page=3");
    expect(p3.shipments).toHaveLength(3);
    const p9 = await load("?country=SE&page=9");
    expect(p9.page).toBe(3);
    expect(ids(p9)).toEqual(ids(p3));
    const seen = new Set([...ids(p1), ...ids(await load("?country=SE&page=2")), ...ids(p3)]);
    expect(seen.size).toBe(filler.length);
  });

  it("production: link to the order in Shopify admin from the bound shop domain (only orders from Shopify)", async () => {
    await env.handle.db.update(stores).set({ shopDomain: "demo-shop.myshopify.com" }).where(eq(stores.id, "default"));
    setCtx(env, OWNER, { mode: "production" });
    const data = await load("?q=200");
    expect(data.shipments.find((r) => r.id === id.fresh)!.shopifyAdminUrl).toBe("https://admin.shopify.com/store/demo-shop/orders/5550009");
    expect(data.shipments.find((r) => r.id === id.inTransit)!.shopifyAdminUrl).toBeNull();
    await env.handle.db.update(stores).set({ shopDomain: null }).where(eq(stores.id, "default"));
  });

  it("without orders.view → 403", async () => {
    setCtx(env, makeActor({ id: "x", displayName: "x", role: "staff", overrides: { revoke: ["orders.view"] } }));
    const err = await load().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Response);
    expect((err as Response).status).toBe(403);
  });

  it("SSR uk/en: tabs with counters, stale chip, bulk actions only with permissions, no raw keys", async () => {
    for (const locale of ["uk", "en"] as const) {
      setCtx(env, OWNER, { locale });
      const r = await renderPage(page as never, "http://localhost/demo/waybills", { actor: OWNER, locale, path: "waybills" });
      expect(r.status).toBe(200);
      const html = r.html.replace(/<script[\s\S]*?<\/script>/g, " ");
      const d = DICTIONARIES[locale];
      for (const cat of WAYBILL_CATEGORIES) expect(html).toContain(d[`waybills.cat.${cat}`]!);
      expect(html).toContain(d["waybills.bulk.refresh"]!);
      expect(html).toContain(d["waybills.bulk.labels"]!);
      expect(html).toContain('name="shipment"');
      expect(html).not.toMatch(/waybills\.[a-z]+\.[a-z_]+/);
      // Довідка про перевізників — лише у згорнутому блоці (details без open).
      expect(html).toMatch(new RegExp(`<details class="ot-disclosure"[^>]*>\\s*<summary[^>]*><span[^>]*>${d["waybills.about.title"]!}`));
    }
    const noBulk = makeActor({ id: "y", displayName: "y", role: "staff", overrides: { revoke: ["orders.bulk", "packing.perform"] } });
    setCtx(env, noBulk);
    const r = await renderPage(page as never, "http://localhost/demo/waybills", { actor: noBulk, locale: "uk", path: "waybills" });
    expect(r.html).not.toContain(DICTIONARIES.uk["waybills.bulk.refresh"]!);
    expect(r.html).not.toContain('name="shipment"');
  });
});

