/**
 * Етап 7 (S7-4): сторінка наміру /app/sidekick/shipment/:shipmentId (app/pages/sidekick-shipment.tsx) —
 * docs/stage7-design.md §6, §10. Наявна картка замовлення (loader/action/компонент pages/order-detail.tsx) для
 * замовлення відправлення: дозвіл orders.view ДО пошуку відправлення, дії — та сама дія картки з тими самими
 * перевірками, усі форми надсилаються на той самий шлях; панель Sidekick (uk/en). PGlite; TEST_DATABASE_URL — PostgreSQL.
 */
import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { orders, shipments } from "~/db/schema";
import { makeActor, type Actor } from "~/domain/permissions";
import sidekickMessages from "~/i18n/messages/sidekick";
import { DICTIONARIES, type Locale } from "~/i18n";
import { validateOrderById } from "~/modules/orders/workflow.server";
import { cancelWaybill, createWaybill } from "~/modules/shipments/waybill.server";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NO_ORDERS: Actor = makeActor({ id: "s7-4-none", displayName: "None", role: "staff", overrides: { revoke: ["orders.view"] } });

let env: TestEnv;
let page: typeof import("~/pages/sidekick-shipment");
let orderId = "";
let orderNumber = "";
let activeShipmentId = "";
let cancelledShipmentId = "";

function setCtx(actor: Actor, locale: Locale = "uk") {
  m.ctx = { ...env.ctx(actor), mode: "production", basePath: "/app", locale } as RequestContext;
}

const urlOf = (id: string) => `http://localhost/app/sidekick/shipment/${id}`;

async function load(id: string, actor: Actor = OWNER) {
  setCtx(actor);
  return page.loader({ request: new Request(urlOf(id)), params: { shipmentId: id }, context: {} } as never);
}

async function act(id: string, fields: Record<string, string>, actor: Actor = OWNER) {
  setCtx(actor);
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return page.action({ request: new Request(urlOf(id), { method: "POST", body }), params: { shipmentId: id }, context: {} } as never);
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

beforeAll(async () => {
  env = await createTestEnv({ seed: true });
  page = await import("~/pages/sidekick-shipment");
  const ctx = env.ctx(OWNER);
  // Два відправлення одного замовлення (тестовий перевізник демо): перше скасоване, друге активне.
  // Демо-замовлення «оплачені» — спершу наявна перевірка даних (без проблем → «на перевірці»), потім накладна.
  const candidates = await env.handle.db.select({ id: orders.id, number: orders.orderNumber }).from(orders).where(eq(orders.status, "paid"));
  for (const c of candidates) {
    await validateOrderById(ctx, c.id);
    const first = await createWaybill(ctx, c.id);
    if (first.kind !== "created") continue;
    orderId = c.id;
    orderNumber = c.number;
    cancelledShipmentId = first.shipment.id;
    await cancelWaybill(ctx, cancelledShipmentId);
    const second = await createWaybill(ctx, c.id);
    if (second.kind !== "created") throw new Error(`second waybill: ${second.kind}`);
    activeShipmentId = second.shipment.id;
    break;
  }
  if (!activeShipmentId) throw new Error("no demo order could get a test waybill");
});

afterAll(async () => {
  await env.close();
});

describe("loader", () => {
  it("the order card data for the shipment's order + Sidekick flags", async () => {
    const data = await load(activeShipmentId);
    expect(data.order.id).toBe(orderId);
    expect(data.order.orderNumber).toBe(orderNumber);
    expect(data.sidekick).toEqual({ shipmentId: activeShipmentId, isActive: true, activeShipmentId });
    expect(data.shipments.some((s) => s.id === cancelledShipmentId && !s.active)).toBe(true);
  });

  it("an old (cancelled) shipment opens the same order with isActive false and the current active id", async () => {
    const data = await load(cancelledShipmentId.toUpperCase());
    expect(data.sidekick).toEqual({ shipmentId: cancelledShipmentId, isActive: false, activeShipmentId });
  });

  it("invalid or unknown id → 404; without orders.view → 403 BEFORE the lookup (existence is not revealed)", async () => {
    expect(await status(load("not-a-uuid"))).toBe(404);
    expect(await status(load("00000000-0000-4000-8000-000000000000"))).toBe(404);
    expect(await status(load(activeShipmentId, NO_ORDERS))).toBe(403);
    expect(await status(load("00000000-0000-4000-8000-000000000000", NO_ORDERS))).toBe(403);
    expect(await status(load(activeShipmentId, STAFF))).toBe(200);
  });

  it("staff gets the same data as on the order card (no finance)", async () => {
    const data = await load(activeShipmentId, STAFF);
    expect(data.finance).toBeNull();
  });
});

describe("action = the order card's action for that order (same server checks)", () => {
  it("permission is checked on the server by the existing action (staff cannot cancel the waybill)", async () => {
    expect(await act(activeShipmentId, { intent: "cancelWaybill", shipmentId: activeShipmentId }, STAFF)).toEqual({ ok: false, error: "error.forbidden" });
    const [row] = await env.handle.db.select({ status: shipments.status }).from(shipments).where(eq(shipments.id, activeShipmentId));
    expect(row?.status).toBe("created");
  });

  it("an allowed action runs on the shipment's order (toggle automation)", async () => {
    const r = await act(activeShipmentId, { intent: "toggleAutomation", paused: "true" });
    expect(r.ok).toBe(true);
    const [o] = await env.handle.db.select({ paused: orders.automationPaused }).from(orders).where(eq(orders.id, orderId));
    expect(o?.paused).toBe(true);
    await act(activeShipmentId, { intent: "toggleAutomation", paused: "false" });
  });

  it("unknown shipment → 404; no orders.view → 403 (nothing runs)", async () => {
    expect(await status(act("00000000-0000-4000-8000-000000000000", { intent: "toggleAutomation", paused: "true" }))).toBe(404);
    expect(await status(act(activeShipmentId, { intent: "toggleAutomation", paused: "true" }, NO_ORDERS))).toBe(403);
    const [o] = await env.handle.db.select({ paused: orders.automationPaused }).from(orders).where(eq(orders.id, orderId));
    expect(o?.paused).toBe(false);
  });
});

async function render(locale: Locale, actor: Actor = OWNER, id = activeShipmentId): Promise<string> {
  setCtx(actor, locale);
  const shell: ShellData = {
    mode: "production",
    basePath: "/app",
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
          id: "routes/app-layout",
          path: "app",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "app-sidekick-shipment", path: "sidekick/shipment/:shipmentId", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(urlOf(id)));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");

describe("render (uk/en)", () => {
  for (const locale of ["uk", "en"] as const) {
    it(`${locale}: Sidekick panel + the existing order card with its existing waybill buttons`, async () => {
      const html = await render(locale);
      const sk = sidekickMessages[locale];
      expect(html).toContain(esc(sk["sidekick.shipment.title"]!.replace("{number}", orderNumber)));
      expect(html).toContain(esc(sk["sidekick.shipment.intro"]!));
      expect(html).not.toContain(esc(sk["sidekick.shipment.notActive"]!));
      expect(html).toContain(`data-sidekick-shipment="${activeShipmentId}"`);
      // Наявні кнопки картки (не копії): переоформлення, скасування, оновлення статусу.
      expect(html).toContain(esc(DICTIONARIES[locale]["order.reissue.button"]!));
      expect(html).toContain(esc(DICTIONARIES[locale]["order.correct.button"]!));
      expect(html).toContain(`name="intent" value="reissueWaybill"`);
      expect(html).toContain(`name="intent" value="cancelWaybill"`);
      // Без наміру (немає App Bridge) — кнопок відповіді наміру немає.
      expect(html).not.toContain(esc(sk["sidekick.intent.close"]!));
    });
  }

  it("every form posts to the SAME pathname (the intent is never closed by navigation); nothing is auto-submitted", async () => {
    const html = await render("uk");
    const forms = [...html.matchAll(/<form\b[^>]*>/g)].map((f) => f[0]);
    expect(forms.length).toBeGreaterThan(3);
    for (const f of forms) {
      const action = /action="([^"]*)"/.exec(f)?.[1];
      if (action !== undefined) expect(action.replace(/\?.*$/, "")).toBe(`/app/sidekick/shipment/${activeShipmentId}`);
      expect(f).not.toMatch(/method="get"/i);
    }
    expect(html).not.toMatch(/autofocus|requestSubmit|\.submit\(/);
  });

  it("an old shipment: the «no longer active» note", async () => {
    const html = await render("en", OWNER, cancelledShipmentId);
    expect(html).toContain(esc(sidekickMessages.en["sidekick.shipment.notActive"]!));
  });
});

describe("staging highlight (client helpers): finds the existing button, never clicks or submits", () => {
  function fakeDom(intent: string | null) {
    const button = {
      style: { outline: "", outlineOffset: "" },
      attrs: new Map<string, string>(),
      setAttribute(k: string, v: string) {
        this.attrs.set(k, v);
      },
      removeAttribute(k: string) {
        this.attrs.delete(k);
      },
      scrollIntoView: vi.fn(),
      focus: vi.fn(),
      click: vi.fn(),
    };
    const form = { querySelector: vi.fn(() => button), submit: vi.fn(), requestSubmit: vi.fn() };
    const input = { closest: vi.fn(() => form) };
    const root = { querySelector: vi.fn((sel: string) => (intent && sel.includes(`value="${intent}"`) ? input : null)) };
    return { root, form, button };
  }

  it("findStageButton → the first enabled button of the existing form with that intent", () => {
    const dom = fakeDom("reissueWaybill");
    expect(page.findStageButton("reissue", dom.root as never)).toBe(dom.button);
    expect(dom.root.querySelector).toHaveBeenCalledWith('form input[type="hidden"][name="intent"][value="reissueWaybill"]');
    expect(page.findStageButton("cancel", dom.root as never)).toBeNull();
    expect(page.findStageButton("cancel", null)).toBeNull();
  });

  it("highlightStageButton scrolls and focuses, sets and restores the outline; never click/submit", () => {
    const dom = fakeDom("cancelWaybill");
    const el = page.findStageButton("cancel", dom.root as never)!;
    const undo = page.highlightStageButton(el);
    expect(dom.button.style.outline).toContain("3px solid");
    expect(dom.button.attrs.has("data-sidekick-staged")).toBe(true);
    expect(dom.button.scrollIntoView).toHaveBeenCalledTimes(1);
    expect(dom.button.focus).toHaveBeenCalledWith({ preventScroll: true });
    undo();
    expect(dom.button.style.outline).toBe("");
    expect(dom.button.attrs.has("data-sidekick-staged")).toBe(false);
    expect(dom.button.click).not.toHaveBeenCalled();
    expect(dom.form.submit).not.toHaveBeenCalled();
    expect(dom.form.requestSubmit).not.toHaveBeenCalled();
  });
});
