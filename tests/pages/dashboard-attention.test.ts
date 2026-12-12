import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { issues, orders, shipments, shopInstallations, stores, webhookEvents } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import {
  ATTENTION_KEYS,
  CUSTOMS_STUCK_DAYS,
  STALE_IN_TRANSIT_DAYS,
  STALE_NOT_SENT_DAYS,
  countShipmentAttention,
  loadShopifySyncStatus,
} from "~/modules/dashboard/attention.server";
import type { RequestContext } from "~/server/types";
import { STAFF, createTestEnv, type TestEnv } from "../helpers";

/**
 * Головна → «Потребує уваги»: лічильники на підготовлених даних (PGlite, без демо-даних), посилання плиток,
 * дозволи й смуга «Синхронізація». Контекст запиту підмінено.
 */
const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-12-10T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);

let env: TestEnv;
let page: typeof import("~/pages/dashboard");
let seq = 0;

function setContext(actor: Actor = STAFF, locale: "uk" | "en" = "uk") {
  m.ctx = { ...env.ctx(actor), now: () => NOW, basePath: "/demo", locale };
}

async function order(status: OrderStatus): Promise<string> {
  seq++;
  const [row] = await env.handle.db
    .insert(orders)
    .values({ source: "demo", orderNumber: `#T${seq}`, status, currency: "EUR", subtotal: "10.00", total: "10.00" })
    .returning({ id: orders.id });
  return row!.id;
}

async function shipment(
  status: OrderStatus,
  s: Partial<typeof shipments.$inferInsert> & { createdAt?: Date } = {},
): Promise<string> {
  const orderId = await order(status);
  await env.handle.db.insert(shipments).values({
    orderId,
    carrierCode: "test",
    mode: "test",
    status: "created",
    carrierReference: `REF-${seq}`,
    waybillNumber: `TEST${String(seq).padStart(10, "0")}`,
    createdBy: "test",
    ...s,
  });
  return orderId;
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = await import("~/pages/dashboard");

  // Замовлення за статусами: 2 нові, 1 готове до накладної.
  await order("paid");
  await order("paid");
  await order("awaiting_review");
  // Проблеми: 2 відкриті в одному замовленні + 1 закрита → «Замовлення з проблемами» = 1.
  const withIssues = await order("needs_correction");
  const issue = { orderId: withIssues, severity: "error" as const };
  await env.handle.db.insert(issues).values([
    { ...issue, code: "ADDRESS_POSTAL_CODE_INVALID", fingerprint: "a" },
    { ...issue, code: "PHONE_INVALID", fingerprint: "b" },
    { ...issue, code: "PHONE_MISSING", fingerprint: "c", status: "resolved" },
  ]);

  // Накладні.
  await shipment("waybill_created", { createdAt: ago(STALE_NOT_SENT_DAYS - 1) }); // створена, не відправлена (свіжа)
  await shipment("packed", { createdAt: ago(STALE_NOT_SENT_DAYS + 1) }); // створена, не відправлена, затримана
  await shipment("in_transit", {
    createdAt: ago(20),
    handedOverAt: ago(15),
    trackingStatus: "in_transit",
    carrierStatusAt: ago(STALE_IN_TRANSIT_DAYS + 1),
    lastTrackedAt: ago(0.5),
  }); // затримана в дорозі
  await shipment("in_transit", { createdAt: ago(20), handedOverAt: ago(15), trackingStatus: "in_transit", carrierStatusAt: ago(1) }); // рух є
  await shipment("customs", {
    createdAt: ago(10),
    handedOverAt: ago(8),
    trackingStatus: "customs",
    carrierStatusAt: ago(CUSTOMS_STUCK_DAYS + 1),
    lastTrackedAt: ago(0.25),
  }); // митниця > 3 дн. (але < 5 — не «затримана»)
  await shipment("customs", { createdAt: ago(10), handedOverAt: ago(8), trackingStatus: "customs", carrierStatusAt: ago(1) }); // митниця, свіжа
  await shipment("delivered", { createdAt: ago(40), handedOverAt: ago(39), trackingStatus: "delivered", carrierStatusAt: ago(30) }); // доставлена
  await shipment("cancelled", { status: "cancelled", createdAt: ago(30) }); // скасована накладна й замовлення
});
afterAll(async () => {
  await env.close();
});
beforeEach(() => setContext());

const load = () => page.loader({ request: new Request("http://localhost/demo"), params: {}, context: {} } as never);

describe("dashboard: «Needs attention» counts", () => {
  it("one shipments aggregate: created-not-sent, delayed, customs > 3 days, last tracking time", async () => {
    expect(await countShipmentAttention(env.handle.db, NOW)).toEqual({
      createdNotSent: 2,
      delayed: 2,
      customsStuck: 1,
      lastTrackedAt: ago(0.25).toISOString(),
    });
  });

  it("the loader returns every tile with its count, tone and filtered link", async () => {
    const data = await load();
    expect(data.attention).toEqual([
      { key: "newOrders", count: 2, path: "orders?status=paid", tone: "warning" },
      { key: "problemOrders", count: 1, path: "problems", tone: "critical" },
      { key: "readyForWaybill", count: 1, path: "orders?status=awaiting_review", tone: "warning" },
      { key: "createdNotSent", count: 2, path: "waybills?cat=created_not_sent", tone: "warning" },
      { key: "delayed", count: 2, path: "waybills?stale=1", tone: "critical", params: { notSent: STALE_NOT_SENT_DAYS, inTransit: STALE_IN_TRANSIT_DAYS } },
      { key: "customs", count: 1, path: "waybills?cat=customs", tone: "critical", params: { days: CUSTOMS_STUCK_DAYS } },
    ]);
    expect(data.sync).toEqual({
      shopify: { demo: true, connected: false, lastWebhookAt: null, productsSyncedAt: null },
      lastTrackedAt: ago(0.25).toISOString(),
    });
    expect(data.now).toBe(NOW.toISOString());
  });

  it("a zero tile is muted", async () => {
    setContext(STAFF);
    const later = new Date(NOW.getTime() - 400 * DAY); // до всіх накладних
    const counts = await countShipmentAttention(env.handle.db, later);
    expect(counts.delayed).toBe(0);
    expect(counts.customsStuck).toBe(0);
    m.ctx = { ...m.ctx!, now: () => later };
    const tiles = (await load()).attention;
    expect(tiles.find((t) => t.key === "customs")).toMatchObject({ count: 0, tone: "muted" });
    expect(tiles.find((t) => t.key === "delayed")).toMatchObject({ count: 0, tone: "muted" });
  });

  it("tiles follow permissions: orders.view (orders + waybills), problems.view (problems)", async () => {
    setContext(makeActor({ id: "no-problems", displayName: "x", role: "staff", overrides: { revoke: ["problems.view"] } }));
    expect((await load()).attention.map((t) => t.key)).toEqual(["newOrders", "readyForWaybill", "createdNotSent", "delayed", "customs"]);
    setContext(makeActor({ id: "no-orders", displayName: "x", role: "staff", overrides: { revoke: ["orders.view"] } }));
    const data = await load();
    expect(data.attention.map((t) => t.key)).toEqual(["problemOrders"]);
    expect(data.shipments).toBeNull();
    expect(data.sync.lastTrackedAt).toBeNull();
    setContext(makeActor({ id: "none", displayName: "x", role: "staff", overrides: { revoke: ["orders.view", "problems.view"] } }));
    expect((await load()).attention).toEqual([]);
  });

  it("renders whole-tile links first, the sync strip, and no stage subtitle (uk + en)", async () => {
    for (const locale of ["uk", "en"] as const) {
      const html = await renderDashboard(locale);
      const d = DICTIONARIES[locale];
      const attention = html.indexOf('data-testid="home-attention"');
      expect(attention, locale).toBeGreaterThan(-1);
      expect(attention, locale).toBeLessThan(html.indexOf('data-testid="home-sync"'));
      for (const key of ATTENTION_KEYS) expect(html, `${locale}:${key}`).toContain(d[`dashboard.attention.${key}.label`]!);
      for (const href of [
        "/demo/orders?status=paid",
        "/demo/problems",
        "/demo/orders?status=awaiting_review",
        "/demo/waybills?cat=created_not_sent",
        "/demo/waybills?stale=1",
        "/demo/waybills?cat=customs",
      ]) {
        expect(html, `${locale}:${href}`).toContain(`class="ot-home-tile ot-home-tile--`);
        expect(html, `${locale}:${href}`).toContain(`href="${href}"`);
      }
      expect(html).toContain('data-testid="sync-shopify"');
      expect(html).toContain(d["dashboard.sync.demo"]!);
      expect(html).toContain('href="/demo/telegram"');
      expect(html).not.toContain("Етап 1");
      expect(html).not.toContain("Stage 1");
    }
  });
});

describe("dashboard: Shopify sync status (production only, one query)", () => {
  it("reads the bound store's last webhook and product sync, ignoring other shops", async () => {
    const db = env.handle.db;
    expect(await loadShopifySyncStatus(db)).toEqual({ connected: false, lastWebhookAt: null, productsSyncedAt: null });
    await db.insert(stores).values({ id: "default", name: "default", isDefault: true }).onConflictDoNothing();
    await db.update(stores).set({ shopDomain: "bound.myshopify.com" }).where(eq(stores.id, "default"));
    await db.insert(shopInstallations).values([
      { shop: "bound.myshopify.com", productsSyncedAt: ago(2) },
      { shop: "other.myshopify.com", productsSyncedAt: ago(0) },
    ]);
    await db.insert(webhookEvents).values([
      { webhookId: "w1", topic: "orders/create", shop: "bound.myshopify.com", receivedAt: ago(1) },
      { webhookId: "w2", topic: "orders/create", shop: "other.myshopify.com", receivedAt: ago(0) },
    ]);
    expect(await loadShopifySyncStatus(db)).toEqual({
      connected: true,
      lastWebhookAt: ago(1).toISOString(),
      productsSyncedAt: ago(2).toISOString(),
    });
  });
});

/** SSR головної (демо-оболонка) у вибраній мові; працівник (без фінансів). */
async function renderDashboard(locale: "uk" | "en", actor: Actor = STAFF): Promise<string> {
  setContext(actor, locale);
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "page", index: true, loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request("http://localhost/demo"));
  if (context instanceof Response) throw new Error("unexpected response");
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}
