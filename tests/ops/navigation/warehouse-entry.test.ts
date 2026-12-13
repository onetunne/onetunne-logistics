/**
 * «Склад» → «Комплектація»: помітна кнопка в шапці сторінки «Залишки» (app/pages/warehouse.tsx) для тих, хто має
 * packing.perform (меню: «Склад» — основний розділ, комплектація — його частина). Без packing.perform кнопки немає.
 * База — PGlite з демо-даними; контекст запиту підмінено. Дані вигадані.
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import type { RequestContext } from "~/server/types";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";
import { links, section, shellFor } from "./helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NO_PACKING = makeActor({ id: "no-packing", displayName: "No packing", role: "staff", overrides: { revoke: ["packing.perform"] } });
const uk = (key: string) => DICTIONARIES.uk[key]!;

let env: TestEnv;
let page: typeof import("~/pages/warehouse");
beforeAll(async () => {
  env = await createTestEnv();
  page = await import("~/pages/warehouse");
});
afterAll(async () => {
  await env.close();
});

async function header(actor: Actor, search = ""): Promise<string> {
  m.ctx = { ...env.ctx(actor), mode: "demo", basePath: "/demo", locale: "uk" };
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
          loader: () => shellFor(actor),
          Component: Outlet,
          children: [{ id: "page", path: "warehouse", loader: page.loader, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost/demo/warehouse${search}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
  return section(html, "header", 'class="ot-page__header"');
}

describe("warehouse page header: «Комплектація» entry", () => {
  it("staff and owner (packing.perform): a primary «Комплектація» button to the picking queue, once", async () => {
    for (const actor of [STAFF, OWNER]) {
      const head = await header(actor);
      const picking = links(head).filter((l) => l.href === "/demo/picking");
      expect(picking, actor.id).toEqual([{ href: "/demo/picking", current: null, text: uk("nav.picking") }]);
      expect(head, actor.id).toMatch(/<div class="ot-page__primary"><a [^>]*href="\/demo\/picking"/);
      expect(head, actor.id).toContain("ot-button--primary");
      // «Виробництво» лишається другорядним посиланням шапки.
      expect(links(head).map((l) => l.href), actor.id).toContain("/demo/production");
    }
  });

  it("without packing.perform there is no picking entry", async () => {
    const head = await header(NO_PACKING);
    expect(links(head).map((l) => l.href)).not.toContain("/demo/picking");
    expect(head).not.toContain('class="ot-page__primary"');
  });
});
