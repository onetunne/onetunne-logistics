/**
 * Меню: «Аналітика» (S5-NAV; етап 6 — docs/stage6-design.md §14.3 п. 1, §18.1). Розділ реалізовано з дозволом
 * finance.view і fallbackToRelated: власник переходить на аналітику бізнесу (/analytics); працівник із warehouse.view —
 * на «Склад» → «Аналітика» (як в етапі 5, звичайний пункт); без обох дозволів пункту немає. «Повернення» (етап 6) —
 * реалізований розділ з orders.view.
 * Пакет «Навігація» (шість основних розділів + «Інше»): «Аналітика», «Фінанси», «Повернення» — у групі «Інше» бічної
 * панелі (і на сторінці /more), правило те саме (navLink → buildNavEntries); вбудоване меню Shopify Admin — шість основних
 * + «Інше» (embeddedMenuLinks).
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { LayoutBody } from "~/components/layout";
import type { ShellData } from "~/components/shell-types";
import { SECTIONS, buildNavEntries, embeddedMenuLinks, navLink, navTarget, sectionByPath, sectionHref, sectionVisible } from "~/domain/navigation";
import { can, makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { OWNER, STAFF } from "../helpers";

const NO_WAREHOUSE = makeActor({ id: "no-wh", displayName: "No warehouse", role: "staff", overrides: { revoke: ["warehouse.view"] } });
const uk = (key: string) => DICTIONARIES.uk[key]!;

/** Дані макета — як buildShellData (server/shell.server.ts): меню — buildNavEntries (sectionVisible / navLink). */
function shellFor(actor: Actor, opts: { basePath?: "/demo" | "/app" } = {}): ShellData {
  const basePath = opts.basePath ?? "/demo";
  return {
    mode: basePath === "/app" ? "production" : "demo",
    basePath,
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: buildNavEntries(basePath, (p) => can(actor, p)).map((entry) => ({ ...entry, badge: null })),
    automation: { mode: "semi", globalPause: false },
    openProblems: 0,
    demo: null,
  };
}

/** Бічна панель: основні пункти (main) і група «Інше» (more, <details>); запланованих пунктів у меню немає. */
async function renderNav(actor: Actor, path: string): Promise<{ main: string; more: string; nav: string }> {
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: "uk" }),
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shellFor(actor),
          Component: () => h(LayoutBody, { embedded: false }),
          children: [{ path: "*", Component: () => null }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost${path}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
  const nav = /<nav class="ot-nav"[^>]*>([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
  expect(nav).not.toContain('id="ot-shell-nav-planned"');
  const split = nav.indexOf("<details");
  return { main: split < 0 ? nav : nav.slice(0, split), more: split < 0 ? "" : nav.slice(split), nav };
}

/** Посилання меню з ключем-написом: [href, aria-current?]. */
function link(part: string, label: string): { href: string; current: boolean } | null {
  for (const m of part.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)) {
    if (!m[2]!.includes(`<span class="ot-nav__label">${label}</span>`)) continue;
    return { href: /href="([^"]+)"/.exec(m[1]!)?.[1] ?? "", current: m[1]!.includes('aria-current="page"') };
  }
  return null;
}

describe("navTarget", () => {
  it("only «Аналітика» falls back to its related part: owner → business analytics, staff with warehouse.view → warehouse analytics", () => {
    const analytics = sectionByPath("analytics")!;
    expect(analytics).toMatchObject({
      implemented: true,
      permission: "finance.view",
      fallbackToRelated: true,
      related: { path: "warehouse/analytics", permission: "warehouse.view" },
    });
    expect(navTarget(analytics, (p) => can(OWNER, p))).toEqual({ path: "analytics", planned: false });
    expect(navTarget(analytics, (p) => can(STAFF, p))).toEqual({ path: "warehouse/analytics", planned: false });
    // Без finance.view і warehouse.view пункту немає взагалі (sectionVisible).
    expect(sectionVisible(analytics, (p) => can(NO_WAREHOUSE, p))).toBe(false);
    expect(sectionVisible(analytics, (p) => can(STAFF, p))).toBe(true);
    for (const s of SECTIONS.filter((x) => x.key !== "analytics")) {
      expect(navTarget(s, () => true), s.key).toEqual({ path: s.path, planned: !s.implemented });
    }
    expect(SECTIONS).toHaveLength(19); // етап 8: «Telegram»
  });

  it("navLink: the same rule with basePath for the shell data, the «Інше» page and the layout", () => {
    const analytics = sectionByPath("analytics")!;
    for (const base of ["/demo", "/app"] as const) {
      expect(navLink(base, analytics, (p) => can(OWNER, p))).toEqual({ href: `${base}/analytics`, planned: false });
      expect(navLink(base, analytics, (p) => can(STAFF, p))).toEqual({ href: `${base}/warehouse/analytics`, planned: false });
      for (const s of SECTIONS.filter((x) => x.key !== "analytics")) {
        expect(navLink(base, s, () => true), s.key).toEqual({ href: sectionHref(base, s), planned: !s.implemented });
      }
    }
    // Вбудоване меню (routes/app-layout.tsx → embeddedMenuLinks): шість основних + «Інше»; «Аналітика», «Фінанси»,
    // «Повернення» — на сторінці «Інше» (пункти групи more тих самих даних оболонки).
    const embeddedMenu = (actor: Actor) => embeddedMenuLinks("/app", shellFor(actor, { basePath: "/app" }).nav).map((l) => l.href);
    const morePage = (actor: Actor) =>
      shellFor(actor, { basePath: "/app" })
        .nav.filter((n) => n.group === "more")
        .map((n) => n.href);
    expect(embeddedMenu(OWNER)).toEqual(["/app", "/app/orders", "/app/waybills", "/app/warehouse", "/app/problems", "/app/settings", "/app/more"]);
    expect(morePage(OWNER)).toContain("/app/analytics");
    expect(morePage(OWNER)).toContain("/app/finance");
    expect(morePage(OWNER)).toContain("/app/returns");
    expect(morePage(STAFF)).toContain("/app/warehouse/analytics");
    expect(morePage(STAFF)).not.toContain("/app/analytics");
    expect(morePage(STAFF)).not.toContain("/app/finance");
    expect(morePage(STAFF)).toContain("/app/returns");
    for (const actor of [OWNER, STAFF]) {
      expect(embeddedMenu(actor)).not.toContain("/app/analytics");
      expect(embeddedMenu(actor)).not.toContain("/app/warehouse/analytics");
      expect(embeddedMenu(actor)).not.toContain("/app/finance");
    }
    expect(morePage(NO_WAREHOUSE)).not.toContain("/app/warehouse/analytics");
    expect(morePage(NO_WAREHOUSE)).not.toContain("/app/analytics");
  });
});

describe("menu «Аналітика» (S5-NAV, stage 6) in the «Інше» group", () => {
  it("owner: a regular item that opens business analytics; staff with warehouse.view: Warehouse → Analytics", async () => {
    const owner = await renderNav(OWNER, "/demo");
    expect(link(owner.more, uk("nav.analytics"))).toEqual({ href: "/demo/analytics", current: false });
    const staff = await renderNav(STAFF, "/demo");
    expect(link(staff.more, uk("nav.analytics"))).toEqual({ href: "/demo/warehouse/analytics", current: false });
    for (const { main, more } of [owner, staff]) {
      expect(link(main, uk("nav.analytics"))).toBeNull();
      // «Повернення» (етап 6) — реалізований розділ (orders.view), у групі «Інше».
      expect(link(more, uk("nav.returns"))?.href).toBe("/demo/returns");
      expect(link(main, uk("nav.returns"))).toBeNull();
    }
    expect(link(owner.more, uk("nav.finance"))?.href).toBe("/demo/finance");
    expect(link(staff.nav, uk("nav.finance"))).toBeNull();
  });

  it("is the current item on its page («Інше» opens); «Склад» stays current on other warehouse pages", async () => {
    const onBusiness = await renderNav(OWNER, "/demo/analytics");
    expect(link(onBusiness.more, uk("nav.analytics"))?.current).toBe(true);
    expect(onBusiness.more).toMatch(/^<details class="ot-nav__more is-active" open="">/);
    const onAnalytics = await renderNav(STAFF, "/demo/warehouse/analytics");
    expect(link(onAnalytics.more, uk("nav.analytics"))?.current).toBe(true);
    expect(link(onAnalytics.main, uk("nav.warehouse"))?.current).toBe(false);
    const onStock = await renderNav(STAFF, "/demo/warehouse/movements");
    expect(link(onStock.main, uk("nav.warehouse"))?.current).toBe(true);
    expect(link(onStock.more, uk("nav.analytics"))?.current).toBe(false);
    expect(onStock.more).toMatch(/^<details class="ot-nav__more">/);
  });

  it("the layout renders the server's menu entries as they are (same hrefs, same order; no client-side recomputation)", async () => {
    for (const actor of [OWNER, STAFF, NO_WAREHOUSE]) {
      for (const path of ["/demo", "/demo/warehouse/analytics"]) {
        const { nav } = await renderNav(actor, path);
        const hrefs = [...nav.matchAll(/<a\b[^>]*href="([^"]+)"/g)].map((m) => m[1]);
        expect(hrefs, `${actor.id} ${path}`).toEqual(shellFor(actor).nav.map((n) => n.href));
      }
    }
  });

  it("without warehouse.view (and without finance.view): no «Аналітика» item at all", async () => {
    const { nav } = await renderNav(NO_WAREHOUSE, "/demo");
    expect(link(nav, uk("nav.analytics"))).toBeNull();
  });
});
