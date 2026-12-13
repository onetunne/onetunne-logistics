/**
 * Макет (components/layout.tsx → AppShell) і вбудоване меню Shopify Admin (routes/app-layout.tsx → NavMenu), SSR:
 * - > 768px: бічна панель — шість основних розділів + згорнута група «Інше» (відкрита, якщо поточна сторінка в ній);
 * - ≤ 768px: нижня панель — Головна, Замовлення, Накладні, Склад, Проблеми + «Ще» (/more; аркуш відкривається лише
 *   в браузері, у SSR його немає), лічильник «Проблем», активний стан; «Налаштування» — в аркуші;
 * - «Склад» активний і на сторінках комплектації; працівник лише з packing.perform — «Комплектація» в меню;
 * - банери (демо, інший магазин, пауза автоматизації) лишаються;
 * - Shopify Admin: NavMenu — rel="home" + основні розділи + «Інше», без власної бічної / нижньої панелі.
 * Контекст запиту підмінено (loader макета в тесті не викликається — дані оболонки готові).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LayoutBody } from "~/components/layout";
import { createElement as h } from "react";
import { DICTIONARIES } from "~/i18n";
import { buildShellData } from "~/server/shell.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../../helpers";
import { NO_WAREHOUSE, PACKER, WITH_SETTINGS, links, renderAt, section, shellFor } from "./helpers";

vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    throw new Error("the layout loader is not used in these tests");
  },
}));
// AppProvider лише додає скрипти App Bridge / Polaris (CDN) і слухача навігації; у vitest пакет бачить інший екземпляр
// react-router (useNavigate поза Router), тож тут він — прозора обгортка. Меню (NavMenu = <ui-nav-menu>) — справжнє.
vi.mock("@shopify/shopify-app-react-router/react", () => ({
  AppProvider: ({ children }: { children?: unknown }) => children,
}));

const AppLayout = (await import("~/routes/app-layout")).default;
const DemoLayout = () => h(LayoutBody, { embedded: false });
const uk = (key: string) => DICTIONARIES.uk[key]!;

async function demo(actor: Parameters<typeof shellFor>[0], path: string, opts: Parameters<typeof shellFor>[1] = {}) {
  const html = await renderAt(path, { shell: shellFor(actor, opts), layout: DemoLayout });
  const sidebar = section(html, "aside", 'id="ot-shell-nav"');
  const mainList = section(sidebar, "ul", `aria-label="${uk("nav.group.main")}"`);
  const moreGroup = section(sidebar, "details", 'class="ot-nav__more');
  const tabbar = section(html, "nav", 'class="ot-tabbar"');
  return { html, sidebar, mainList, moreGroup, tabbar };
}

describe("demo layout: sidebar (> 768px)", () => {
  it("owner: six main sections in order, then a collapsed «Інше» group with the secondary modules; no planned group", async () => {
    const { sidebar, mainList, moreGroup } = await demo(OWNER, "/demo");
    expect(links(mainList).map((l) => [l.href, l.text])).toEqual([
      ["/demo", uk("nav.dashboard")],
      ["/demo/orders", uk("nav.orders")],
      ["/demo/waybills", uk("nav.waybills")],
      ["/demo/warehouse", uk("nav.warehouse")],
      ["/demo/problems", uk("nav.problems")],
      ["/demo/settings", uk("nav.settings")],
    ]);
    expect(moreGroup).toMatch(/^<details class="ot-nav__more">/); // згорнуто: немає open
    expect(moreGroup).toContain(`<span class="ot-nav__label">${uk("nav.more")}</span>`);
    expect(links(moreGroup).map((l) => l.href)).toEqual([
      "/demo/products",
      "/demo/returns",
      "/demo/production",
      "/demo/finance",
      "/demo/analytics",
      "/demo/country-rules",
      "/demo/staff",
      "/demo/telegram",
    ]);
    expect(sidebar).not.toContain("ot-nav__planned");
    expect(sidebar).not.toContain(uk("common.planned"));
    for (const planned of ["shipping", "tracking", "assistant", "development"]) expect(sidebar).not.toContain(`/demo/${planned}"`);
    expect(links(mainList)[0]?.current).toBe("page");
  });

  it("a page inside «Інше» opens the group and marks the item; the main list has no current item", async () => {
    const { mainList, moreGroup } = await demo(OWNER, "/demo/finance/pnl");
    expect(moreGroup).toMatch(/^<details class="ot-nav__more is-active" open="">/);
    expect(links(moreGroup).find((l) => l.current)?.href).toBe("/demo/finance");
    expect(links(mainList).some((l) => l.current)).toBe(false);
  });

  it("staff: no «Налаштування» / «Фінанси»; «Аналітика» (warehouse analytics) is in «Інше» and current on its page", async () => {
    const onDashboard = await demo(STAFF, "/demo");
    expect(links(onDashboard.mainList).map((l) => l.href)).toEqual(["/demo", "/demo/orders", "/demo/waybills", "/demo/warehouse", "/demo/problems"]);
    expect(onDashboard.html).not.toContain('href="/demo/finance"');
    expect(onDashboard.html).not.toContain('href="/demo/analytics"');
    expect(onDashboard.html).not.toContain('href="/demo/settings"');
    expect(links(onDashboard.moreGroup).find((l) => l.text === uk("nav.analytics"))?.href).toBe("/demo/warehouse/analytics");

    const onAnalytics = await demo(STAFF, "/demo/warehouse/analytics");
    expect(links(onAnalytics.moreGroup).find((l) => l.current)?.text).toBe(uk("nav.analytics"));
    expect(links(onAnalytics.mainList).find((l) => l.href === "/demo/warehouse")?.current).toBeNull();
    const onStock = await demo(STAFF, "/demo/warehouse/movements");
    expect(links(onStock.mainList).find((l) => l.current)?.href).toBe("/demo/warehouse");
  });

  it("«Склад» stays current on the picking pages (picking is part of the warehouse for users with warehouse.view)", async () => {
    for (const path of ["/demo/picking", "/demo/picking/handover", "/demo/picking/00000000-0000-4000-8000-000000000001"]) {
      const { mainList, tabbar, html } = await demo(STAFF, path);
      expect(links(mainList).find((l) => l.current)?.href, path).toBe("/demo/warehouse");
      expect(links(tabbar).find((l) => l.current === "page")?.href, path).toBe("/demo/warehouse");
      expect(html, path).not.toContain('href="/demo/picking"');
    }
  });

  it("staff with only packing.perform: «Головна» + «Комплектація»; «Інше» — only modules without a permission", async () => {
    const { mainList, moreGroup, tabbar } = await demo(PACKER, "/demo/picking");
    expect(links(mainList).map((l) => [l.href, l.text, l.current])).toEqual([
      ["/demo", uk("nav.dashboard"), null],
      ["/demo/picking", uk("nav.picking"), "page"],
    ]);
    expect(links(moreGroup).map((l) => l.href)).toEqual(["/demo/staff", "/demo/telegram"]);
    expect(links(tabbar).map((l) => l.href)).toEqual(["/demo", "/demo/picking", "/demo/more"]);
  });
});

describe("demo layout: bottom tab bar (≤ 768px)", () => {
  it("owner: Головна, Замовлення, Накладні, Склад, Проблеми + «Ще» → /demo/more; the sheet is not rendered on the server", async () => {
    const { tabbar, html } = await demo(OWNER, "/demo/orders/00000000-0000-4000-8000-000000000001");
    const tabs = links(tabbar);
    expect(tabs.map((l) => [l.href, l.text])).toEqual([
      ["/demo", uk("nav.dashboard")],
      ["/demo/orders", uk("nav.orders")],
      ["/demo/waybills", uk("nav.waybills")],
      ["/demo/warehouse", uk("nav.warehouse")],
      ["/demo/problems", uk("nav.problems")],
      ["/demo/more", uk("nav.moreTab")],
    ]);
    expect(tabs.filter((l) => l.current).map((l) => l.href)).toEqual(["/demo/orders"]);
    expect(tabbar).toContain('aria-haspopup="dialog"');
    expect(tabbar).toContain('aria-expanded="false"');
    expect(tabbar).not.toContain('href="/demo/settings"');
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("ot-sheet");
    // Вміст не під панеллю: оболонка позначена для відступу знизу (styles.css), верхньої смуги на телефоні немає.
    expect(html).toContain('class="ot-shell ot-shell--tabbar ot-shell--topbar-wide-only"');
  });

  it("«Ще» is the active tab on /more, on «Налаштування» and on every «Інше» page", async () => {
    const atMore = await demo(OWNER, "/demo/more");
    expect(links(atMore.tabbar).find((l) => l.href === "/demo/more")?.current).toBe("page");
    expect(atMore.moreGroup).toContain('open=""');
    for (const path of ["/demo/settings", "/demo/finance", "/demo/telegram"]) {
      const { tabbar } = await demo(OWNER, path);
      const tabs = links(tabbar);
      expect(tabs.find((l) => l.href === "/demo/more")?.current, path).toBe("true");
      expect(tabs.filter((l) => l.href !== "/demo/more").some((l) => l.current), path).toBe(false);
      expect(tabbar, path).toMatch(/class="ot-tabbar__link is-active"[^>]*href="\/demo\/more"|href="\/demo\/more"[^>]*class="ot-tabbar__link is-active"/);
    }
    // Працівник із settings.view: «Налаштування» в меню, але на телефоні — в аркуші «Ще».
    const viewer = await demo(WITH_SETTINGS, "/demo/settings");
    expect(links(viewer.mainList).map((l) => l.href)).toContain("/demo/settings");
    expect(links(viewer.tabbar).map((l) => l.href)).not.toContain("/demo/settings");
  });

  it("the problems count is shown on the sidebar item and on the tab", async () => {
    const { mainList, tabbar } = await demo(STAFF, "/demo", { problems: 7 });
    expect(mainList).toContain('<span class="ot-nav__badge">7</span>');
    expect(tabbar).toContain('<span class="ot-tabbar__badge">7</span>');
    // Доступна назва вкладки: «Проблеми 7» (лічильник після підпису).
    expect(links(tabbar).find((l) => l.href === "/demo/problems")?.text).toBe(`${uk("nav.problems")}7`);
    const none = await demo(STAFF, "/demo");
    expect(none.tabbar).not.toContain("ot-tabbar__badge");
  });

  it("staff without warehouse.view: «Комплектація» takes the warehouse tab", async () => {
    const { tabbar } = await demo(NO_WAREHOUSE, "/demo");
    expect(links(tabbar).map((l) => l.href)).toEqual(["/demo", "/demo/orders", "/demo/waybills", "/demo/picking", "/demo/problems", "/demo/more"]);
  });
});

describe("banners and controls are kept", () => {
  it("demo banner, automation pause and the language / theme / role controls (wide top bar)", async () => {
    const { html } = await demo(OWNER, "/demo", { banners: { automation: { mode: "semi", globalPause: true } } });
    expect(html).toContain(uk("demo.banner.title"));
    expect(html).toContain(uk("dashboard.automation.pausedTitle"));
    expect(html).toContain('class="ot-shell__topbar-slot"');
    expect(html).toContain('value="demoRole"');
    expect(html).toContain('value="locale"');
    expect(html).toContain('value="theme"');
  });

  it("English labels", async () => {
    const html = await renderAt("/demo", { shell: shellFor(STAFF), layout: DemoLayout, locale: "en" });
    const tabbar = section(html, "nav", 'class="ot-tabbar"');
    expect(links(tabbar).map((l) => l.text)).toEqual(["Home", "Orders", "Waybills", "Warehouse", "Problems", "More"]);
    expect(section(html, "details", 'class="ot-nav__more')).toContain('<span class="ot-nav__label">More</span>');
  });
});

describe("embedded Shopify Admin (routes/app-layout.tsx)", () => {
  async function embedded(actor: Parameters<typeof shellFor>[0], extra: Parameters<typeof shellFor>[1] = {}) {
    const shell = { ...shellFor(actor, { ...extra, basePath: "/app" }), apiKey: "test-api-key" };
    const html = await renderAt("/app", { shell, layout: AppLayout });
    return { html, menu: section(html, "ui-nav-menu", "<ui-nav-menu") };
  }

  it("owner: NavMenu = home (rel=home) + five main sections + «Інше»; no own sidebar or tab bar", async () => {
    const { html, menu } = await embedded(OWNER);
    expect(links(menu).map((l) => [l.href, l.text])).toEqual([
      ["/app", uk("nav.dashboard")],
      ["/app/orders", uk("nav.orders")],
      ["/app/waybills", uk("nav.waybills")],
      ["/app/warehouse", uk("nav.warehouse")],
      ["/app/problems", uk("nav.problems")],
      ["/app/settings", uk("nav.settings")],
      ["/app/more", uk("nav.more")],
    ]);
    expect(menu).toMatch(/<a href="\/app" rel="home">/);
    expect((menu.match(/rel="home"/g) ?? []).length).toBe(1);
    for (const secondary of ["finance", "analytics", "returns", "products", "production", "country-rules", "staff", "telegram"]) {
      expect(menu, secondary).not.toContain(`/app/${secondary}"`);
    }
    expect(html).not.toContain('id="ot-shell-nav"');
    expect(html).not.toContain("ot-tabbar");
    expect(html).toContain('class="ot-shell ot-shell--embedded"');
  });

  it("staff and packer: only allowed sections; store mismatch banner still shown", async () => {
    const staff = await embedded(STAFF, { banners: { storeMismatch: { sessionShop: "other-test.myshopify.com", boundShop: "bound-test.myshopify.com" } } });
    expect(links(staff.menu).map((l) => l.href)).toEqual(["/app", "/app/orders", "/app/waybills", "/app/warehouse", "/app/problems", "/app/more"]);
    expect(staff.html).toContain(uk("shopifyStore.mismatch.title"));
    const packer = await embedded(PACKER);
    expect(links(packer.menu).map((l) => l.href)).toEqual(["/app", "/app/picking", "/app/more"]);
  });
});

describe("buildShellData (server) feeds the same menu", () => {
  let env: TestEnv;
  beforeAll(async () => {
    env = await createTestEnv({ seed: false });
  });
  afterAll(async () => {
    await env.close();
  });

  it("nav entries = buildNavEntries + the problems badge; nothing planned", async () => {
    for (const [actor, basePath] of [
      [OWNER, "/demo"],
      [STAFF, "/app"],
      [PACKER, "/demo"],
    ] as const) {
      const data = await buildShellData({ ...env.ctx(actor), mode: basePath === "/app" ? "production" : "demo", basePath, locale: "uk" });
      expect(data.nav, actor.id).toEqual(shellFor(actor, { basePath, problems: data.openProblems }).nav);
      expect(data.nav.every((n) => n.group === "main" || n.group === "more"), actor.id).toBe(true);
    }
  });
});
