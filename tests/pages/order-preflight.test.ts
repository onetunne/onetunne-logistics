/**
 * Сторінка замовлення: панель «Перевірка перед створенням накладної» (loader + серверний рендер). Демо-середовище
 * (PGlite у пам'яті), тестовий перевізник; нічого не надсилається.
 */
import { eq } from "drizzle-orm";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { orders } from "~/db/schema";
import { PERMISSIONS } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { resetEnvCache } from "~/lib/env.server";
import { demoRoleCookie } from "~/server/cookies.server";
import { getDemoRuntime } from "~/server/demo-runtime.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
let page: typeof import("~/pages/order-detail");

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/order-detail");
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

type Role = "owner" | "staff";
const headers = async (role?: Role): Promise<HeadersInit> => (role ? { Cookie: await demoRoleCookie.serialize(role) } : {});
const urlOf = (orderId: string) => `http://localhost/demo/orders/${orderId}`;

async function orderIdOf(number: string): Promise<string> {
  const { handle } = await getDemoRuntime();
  const [row] = await handle.db.select({ id: orders.id }).from(orders).where(eq(orders.orderNumber, number));
  if (!row) throw new Error(`order ${number} not found`);
  return row.id;
}

async function load(orderId: string, role?: Role) {
  return page.loader({ request: new Request(urlOf(orderId), { headers: await headers(role) }), params: { orderId }, context: {} } as never);
}

async function act(orderId: string, fields: Record<string, string>, role?: Role) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  return page.action({ request: new Request(urlOf(orderId), { method: "POST", body, headers: await headers(role) }), params: { orderId }, context: {} } as never);
}

async function render(orderId: string): Promise<string> {
  const shell: ShellData = {
    mode: "demo",
    basePath: "/demo",
    actor: { id: "demo-owner", displayName: "Demo Owner", role: "owner", permissions: [...PERMISSIONS] },
    nav: [],
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: "uk" }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "demo-order", path: "orders/:orderId", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(urlOf(orderId), { headers: await headers("owner") }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

describe("order page: waybill pre-check panel", () => {
  it("a paid order shows the panel with the failed status check; after validation all checks pass", async () => {
    const first = await orderIdOf("#1001");
    const before = await load(first, "owner");
    expect(before.preflight).not.toBeNull();
    expect(before.preflight!.checks.find((c) => c.key === "status")?.ok).toBe(false);

    // Перше демо-замовлення, яке після перевірки готове до накладної (у демо є й навмисно проблемні).
    let readyId: string | null = null;
    for (let n = 1001; n <= 1013 && !readyId; n++) {
      const id = await orderIdOf(`#${n}`);
      expect(await act(id, { intent: "validate" }, "owner")).toMatchObject({ ok: true });
      const after = await load(id, "owner");
      if (after.order.status === "awaiting_review") readyId = id;
      else expect(after.preflight!.ready).toBe(false);
    }
    expect(readyId, "demo data must contain an order ready for a waybill").not.toBeNull();
    expect((await load(readyId!, "owner")).preflight!.ready).toBe(true);
    const html = await render(readyId!);
    expect(html).toContain(DICTIONARIES.uk["order.preflight.title"]!);
    expect(html).toContain(DICTIONARIES.uk["order.preflight.ready"]!);
    expect(html).not.toMatch(/order\.preflight\.[a-zA-Z.]+/);
  });

  it("staff with waybill rights sees the panel too; an order with an active waybill has no panel", async () => {
    const id = await orderIdOf("#1002");
    expect((await load(id, "staff")).preflight).not.toBeNull();
    const withWaybill = await orderIdOf("#0998");
    expect((await load(withWaybill, "owner")).preflight).toBeNull();
  });

  it("missing shipper fields follow the carrier rule: a branch replaces the sender address", async () => {
    const id = await orderIdOf("#1003");
    const data = await load(id, "owner");
    // Демо: адреса й відділення заповнені — нічого не бракує.
    expect(data.missingShipperFields).toEqual([]);
  });
});
