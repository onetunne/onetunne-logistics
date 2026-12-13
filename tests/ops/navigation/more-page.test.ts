/**
 * Сторінка «Інше» (/demo/more, /app/more; app/pages/more.tsx), SSR у справжньому макеті:
 * - другорядні модулі з іконкою, назвою й описом — лише дозволені (ті самі пункти «Інше», що й у меню: дані оболонки,
 *   обчислені на сервері buildNavEntries); власного loader-а немає (нових даних сторінка не віддає — інваріант I11);
 * - працівник: без «Фінансів», «Аналітика» → аналітика складу (опис складу); лише packing.perform — «Працівники», «Telegram»;
 * - телефон поза Shopify Admin: «Налаштування» (немає в нижній панелі) і перемикачі мови / теми / ролі;
 * - маршрут є в обох деревах (/demo і /app) і стоїть перед заглушкою «Заплановано» (:section).
 */
import { createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { LayoutBody } from "~/components/layout";
import { DICTIONARIES } from "~/i18n";
import routesConfig from "~/routes";
import { OWNER, STAFF } from "../../helpers";
import { PACKER, links, renderAt, section, shellFor } from "./helpers";

vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    throw new Error("no loader is expected on the /more page");
  },
}));

const page = await import("~/pages/more");
const uk = (key: string) => DICTIONARIES.uk[key]!;
const en = (key: string) => DICTIONARIES.en[key]!;

async function more(actor: Parameters<typeof shellFor>[0], opts: { basePath?: "/demo" | "/app"; locale?: "uk" | "en" } = {}) {
  const basePath = opts.basePath ?? "/demo";
  const html = await renderAt(`${basePath}/more`, {
    shell: shellFor(actor, { basePath }),
    // У вбудованому режимі той самий LayoutBody (embedded), без NavMenu — його перевіряє shell-layout.test.ts.
    layout: () => h(LayoutBody, { embedded: basePath === "/app" }),
    locale: opts.locale,
    page: { path: "more", Component: page.default },
  });
  const main = section(html, "main", 'id="ot-main"');
  const list = section(main, "ul", 'class="ot-more-list" aria-label=');
  const phone = section(main, "section", 'class="ot-more-phone"');
  return { html, main, list, phone };
}

describe("/more page", () => {
  it("has no loader of its own (renders the menu data the layout already computed on the server)", () => {
    expect("loader" in page).toBe(false);
    expect("action" in page).toBe(false);
  });

  it("owner: every secondary module with an icon, title and one-line description, in menu order", async () => {
    const { main, list } = await more(OWNER);
    expect(main).toContain(`<h1 class="ot-page__title">${uk("nav.more")}</h1>`);
    expect(main).toContain(uk("nav.more.subtitle"));
    expect(links(list).map((l) => l.href)).toEqual([
      "/demo/products",
      "/demo/returns",
      "/demo/production",
      "/demo/finance",
      "/demo/analytics",
      "/demo/country-rules",
      "/demo/staff",
      "/demo/telegram",
    ]);
    for (const key of ["products", "returns", "production", "finance", "analytics", "countryRules", "staff", "telegram"]) {
      expect(list, key).toContain(`<span class="ot-more-list__title">${uk(`nav.${key}`)}</span>`);
      expect(list, key).toContain(`<span class="ot-more-list__desc">${uk(`nav.desc.${key}`).replace(/'/g, "&#x27;")}</span>`);
    }
    expect((list.match(/class="ot-more-list__icon"><svg/g) ?? []).length).toBe(8);
    // Основних розділів у списку «Інше» немає.
    for (const mainPath of ["/demo/orders\"", "/demo/waybills\"", "/demo/warehouse\"", "/demo/problems\""]) expect(list).not.toContain(mainPath);
  });

  it("staff: no finance; analytics leads to warehouse analytics with its own description", async () => {
    const { list, html } = await more(STAFF);
    expect(links(list).map((l) => l.href)).toEqual([
      "/demo/products",
      "/demo/returns",
      "/demo/production",
      "/demo/warehouse/analytics",
      "/demo/country-rules",
      "/demo/staff",
      "/demo/telegram",
    ]);
    expect(list).toContain(uk("nav.desc.analytics.related"));
    expect(list).not.toContain(uk("nav.desc.analytics"));
    expect(html).not.toContain('href="/demo/finance"');
    expect(html).not.toContain(uk("nav.desc.finance"));
  });

  it("staff with only packing.perform: only modules without a permission", async () => {
    const { list } = await more(PACKER);
    expect(links(list).map((l) => l.href)).toEqual(["/demo/staff", "/demo/telegram"]);
  });

  it("phone extras outside Shopify Admin: «Налаштування» (owner) and the language / theme / role controls", async () => {
    const owner = await more(OWNER);
    expect(owner.phone).toContain(uk("nav.more.phone"));
    expect(links(owner.phone).map((l) => l.href)).toEqual(["/demo/settings"]);
    expect(owner.phone).toContain(uk("nav.desc.settings"));
    for (const intent of ["demoRole", "locale", "theme"]) expect(owner.phone, intent).toContain(`value="${intent}"`);
    // Працівник без settings.view — лише перемикачі.
    const staff = await more(STAFF);
    expect(links(staff.phone)).toEqual([]);
    expect(staff.phone).toContain('value="theme"');
  });

  it("embedded (/app/more): the same modules, no phone extras (Shopify Admin has its own menu and the footer controls)", async () => {
    const { list, phone, html } = await more(OWNER, { basePath: "/app" });
    expect(links(list).map((l) => l.href)).toEqual([
      "/app/products",
      "/app/returns",
      "/app/production",
      "/app/finance",
      "/app/analytics",
      "/app/country-rules",
      "/app/staff",
      "/app/telegram",
    ]);
    expect(phone).toBe("");
    expect(html).toContain('class="ot-shell ot-shell--embedded"');
  });

  it("English", async () => {
    const { main, list } = await more(STAFF, { locale: "en" });
    expect(main).toContain(`<h1 class="ot-page__title">${en("nav.more")}</h1>`);
    expect(list).toContain(en("nav.desc.analytics.related"));
    expect(list).toContain(`<span class="ot-more-list__title">${en("nav.telegram")}</span>`);
  });

  it("empty state when a user has no secondary modules", async () => {
    const shell = shellFor(OWNER);
    const html = await renderAt("/demo/more", {
      shell: { ...shell, nav: shell.nav.filter((n) => n.group === "main") },
      layout: () => h(LayoutBody, { embedded: false }),
      page: { path: "more", Component: page.default },
    });
    expect(html).toContain(uk("nav.more.empty"));
    expect(html).not.toContain('class="ot-more-list" aria-label=');
  });
});

describe("routes", () => {
  interface RouteEntry {
    id: string;
    file: string;
    path?: string;
    children?: RouteEntry[];
  }
  it("/more is registered in both trees, before the «Заплановано» catch-all", () => {
    for (const prefix of ["demo", "app"]) {
      const children = (routesConfig as unknown as RouteEntry[]).find((r) => r.path === prefix)!.children!;
      const more = children.findIndex((r) => r.path === "more");
      const planned = children.findIndex((r) => r.path === ":section");
      expect(children[more], prefix).toMatchObject({ id: `${prefix}-more`, file: "pages/more.tsx" });
      expect(more, prefix).toBeLessThan(planned);
    }
  });
});
