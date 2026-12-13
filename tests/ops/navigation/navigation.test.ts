/**
 * Навігація (вимога власника): шість основних розділів — Головна, Замовлення, Накладні, Склад, Проблеми, Налаштування;
 * другорядні модулі — окреме меню «Інше» (/more); заплановані розділи — не в меню (прямі шляхи працюють, як і раніше).
 * «Комплектація» — частина «Складу»; без warehouse.view (лише packing.perform) — основний пункт. Видимість — ті самі
 * sectionVisible / navLink (дозволи не змінено). Чисті функції домену: buildNavEntries, navGroup, embeddedMenuLinks.
 */
import { describe, expect, it } from "vitest";
import { SECTION_ICONS } from "~/components/shell-nav";
import {
  MAIN_SECTION_KEYS,
  PHONE_SHEET_SECTION_KEYS,
  SECTIONS,
  buildNavEntries,
  embeddedMenuLinks,
  moreHref,
  navDescriptionKey,
  navGroup,
  navLink,
  sectionVisible,
  type NavEntry,
} from "~/domain/navigation";
import { PERMISSIONS, can, makeActor, type Actor } from "~/domain/permissions";
import { DICTIONARIES } from "~/i18n";
import { isNavIconName } from "~/ui";
import { OWNER, STAFF } from "../../helpers";
import { NO_WAREHOUSE, PACKER, WITH_SETTINGS } from "./helpers";

const canOf = (actor: Actor) => (p: Parameters<typeof can>[1]) => can(actor, p);
const entries = (actor: Actor, base: "/demo" | "/app" = "/demo") => buildNavEntries(base, canOf(actor));
const keys = (list: NavEntry[], group: "main" | "more") => list.filter((e) => e.group === group).map((e) => e.key);

describe("buildNavEntries: six main sections + «Інше»", () => {
  it("owner: the six main sections in the owner's order, then every other implemented section in «Інше»", () => {
    const nav = entries(OWNER);
    expect(keys(nav, "main")).toEqual(["dashboard", "orders", "waybills", "warehouse", "problems", "settings"]);
    expect(keys(nav, "main")).toEqual([...MAIN_SECTION_KEYS]);
    expect(keys(nav, "more")).toEqual(["products", "returns", "production", "finance", "analytics", "countryRules", "staff", "telegram"]);
    expect(nav.find((e) => e.key === "analytics")).toMatchObject({ href: "/demo/analytics", related: false });
    expect(nav.find((e) => e.key === "finance")).toMatchObject({ href: "/demo/finance", group: "more" });
  });

  it("default staff: no «Налаштування» (no settings.view) and no «Фінанси»; «Аналітика» → warehouse analytics", () => {
    const nav = entries(STAFF);
    expect(keys(nav, "main")).toEqual(["dashboard", "orders", "waybills", "warehouse", "problems"]);
    expect(keys(nav, "more")).toEqual(["products", "returns", "production", "analytics", "countryRules", "staff", "telegram"]);
    expect(nav.find((e) => e.key === "analytics")).toMatchObject({ href: "/demo/warehouse/analytics", related: true, group: "more" });
  });

  it("staff with only packing.perform: «Комплектація» is a main item (no warehouse.view), next to «Головна»", () => {
    expect([...PACKER.permissions]).toEqual(["packing.perform"]);
    const nav = entries(PACKER);
    expect(keys(nav, "main")).toEqual(["dashboard", "picking"]);
    expect(nav.find((e) => e.key === "picking")).toMatchObject({ href: "/demo/picking", group: "main", tab: true, match: [] });
    expect(keys(nav, "more")).toEqual(["staff", "telegram"]);
  });

  it("«Комплектація» takes the place of «Склад» for staff without warehouse.view; with it — reached from «Склад»", () => {
    expect(keys(entries(NO_WAREHOUSE), "main")).toEqual(["dashboard", "orders", "waybills", "picking", "problems"]);
    expect(keys(entries(NO_WAREHOUSE), "more")).toEqual(["products", "returns", "countryRules", "staff", "telegram"]);
    for (const actor of [OWNER, STAFF]) {
      const nav = entries(actor);
      expect(nav.find((e) => e.key === "picking"), actor.id).toBeUndefined();
      // «Склад» активний і на сторінках комплектації.
      expect(nav.find((e) => e.key === "warehouse")?.match, actor.id).toEqual(["/demo/picking"]);
    }
  });

  it("phone: «Налаштування» lives in the «Ще» sheet, every other main item in the tab bar; «Інше» — never in the tab bar", () => {
    for (const actor of [OWNER, STAFF, PACKER, NO_WAREHOUSE, WITH_SETTINGS]) {
      for (const e of entries(actor)) {
        expect(e.tab, `${actor.id} ${e.key}`).toBe(e.group === "main" && !PHONE_SHEET_SECTION_KEYS.includes(e.key));
      }
    }
    expect(entries(WITH_SETTINGS).find((e) => e.key === "settings")).toMatchObject({ group: "main", tab: false, href: "/demo/settings" });
    // Нижня панель — щонайбільше п'ять пунктів + «Ще».
    expect(entries(OWNER).filter((e) => e.tab).map((e) => e.key)).toEqual(["dashboard", "orders", "waybills", "warehouse", "problems"]);
  });

  it("planned sections never appear in any menu (direct URLs still go to the «Заплановано» page)", () => {
    const planned = SECTIONS.filter((s) => !s.implemented).map((s) => s.key);
    expect(planned).toEqual(["shipping", "tracking", "assistant", "development"]);
    const everyone = makeActor({ id: "all", displayName: "All", role: "owner" });
    for (const actor of [everyone, OWNER, STAFF, PACKER]) {
      const listed = entries(actor).map((e) => e.key);
      for (const key of planned) expect(listed, `${actor.id} ${key}`).not.toContain(key);
    }
  });

  it("same visibility rule as before: every visible implemented section is listed exactly once with its navLink href", () => {
    for (const actor of [OWNER, STAFF, PACKER, NO_WAREHOUSE, WITH_SETTINGS]) {
      for (const base of ["/demo", "/app"] as const) {
        const nav = buildNavEntries(base, canOf(actor));
        expect(new Set(nav.map((e) => e.key)).size, actor.id).toBe(nav.length);
        for (const s of SECTIONS) {
          const entry = nav.find((e) => e.key === s.key);
          const visible = sectionVisible(s, canOf(actor)) && !navLink(base, s, canOf(actor)).planned;
          const reachedFromWarehouse = s.key === "picking" && can(actor, "warehouse.view");
          if (!visible || reachedFromWarehouse) {
            expect(entry, `${actor.id} ${base} ${s.key}`).toBeUndefined();
            continue;
          }
          expect(entry, `${actor.id} ${base} ${s.key}`).toMatchObject({ href: navLink(base, s, canOf(actor)).href, group: navGroup(s, canOf(actor)) });
        }
      }
    }
  });

  it("does not change permissions: an actor with every permission but no packing.perform has no picking anywhere", () => {
    const noPacking = makeActor({ id: "np", displayName: "No packing", role: "staff", overrides: { grant: [...PERMISSIONS], revoke: ["packing.perform"] } });
    expect(entries(noPacking).some((e) => e.key === "picking")).toBe(false);
    expect(entries(noPacking).find((e) => e.key === "warehouse")?.match).toEqual(["/demo/picking"]);
  });
});

describe("embedded Shopify Admin menu (NavMenu)", () => {
  it("owner: «Головна» as rel=home, then the other five main sections and «Інше» (/app/more) — nothing else", () => {
    expect(embeddedMenuLinks("/app", entries(OWNER, "/app"))).toEqual([
      { key: "dashboard", href: "/app", home: true },
      { key: "orders", href: "/app/orders", home: false },
      { key: "waybills", href: "/app/waybills", home: false },
      { key: "warehouse", href: "/app/warehouse", home: false },
      { key: "problems", href: "/app/problems", home: false },
      { key: "settings", href: "/app/settings", home: false },
      { key: "more", href: "/app/more", home: false },
    ]);
  });

  it("staff and packer: only what they may open; finance / analytics / returns are not in the Shopify menu", () => {
    const staff = embeddedMenuLinks("/app", entries(STAFF, "/app")).map((l) => l.href);
    expect(staff).toEqual(["/app", "/app/orders", "/app/waybills", "/app/warehouse", "/app/problems", "/app/more"]);
    const packer = embeddedMenuLinks("/app", entries(PACKER, "/app")).map((l) => l.href);
    expect(packer).toEqual(["/app", "/app/picking", "/app/more"]);
    for (const list of [staff, packer]) {
      for (const hidden of ["/app/finance", "/app/analytics", "/app/warehouse/analytics", "/app/returns", "/app/settings"]) {
        expect(list).not.toContain(hidden);
      }
    }
  });

  it("no «Інше» link when the user has no secondary modules", () => {
    const mainOnly = entries(OWNER, "/app").filter((e) => e.group === "main");
    expect(embeddedMenuLinks("/app", mainOnly).map((l) => l.key)).not.toContain("more");
    expect(moreHref("/demo")).toBe("/demo/more");
  });
});

describe("texts and icons for every menu item", () => {
  it("each implemented section has a label, an /more description (uk + en) and an icon", () => {
    for (const s of SECTIONS.filter((x) => x.implemented)) {
      for (const locale of ["uk", "en"] as const) {
        expect(DICTIONARIES[locale][`nav.${s.key}`], `${locale} nav.${s.key}`).toBeTruthy();
        if (!(MAIN_SECTION_KEYS as readonly string[]).includes(s.key) || PHONE_SHEET_SECTION_KEYS.includes(s.key)) {
          expect(DICTIONARIES[locale][navDescriptionKey({ key: s.key, related: false })], `${locale} desc ${s.key}`).toBeTruthy();
        }
        if (s.related && (s.fallbackToRelated || s.navToRelated)) {
          expect(DICTIONARIES[locale][navDescriptionKey({ key: s.key, related: true })], `${locale} desc ${s.key}.related`).toBeTruthy();
        }
      }
      expect(isNavIconName(SECTION_ICONS[s.key] ?? ""), `icon ${s.key}`).toBe(true);
    }
    for (const key of ["nav.more", "nav.moreTab", "nav.group.main", "nav.group.more", "nav.more.subtitle", "nav.more.empty", "nav.more.phone"]) {
      expect(DICTIONARIES.uk[key], key).toBeTruthy();
      expect(DICTIONARIES.en[key], key).toBeTruthy();
    }
    expect(DICTIONARIES.uk["nav.more"]).toBe("Інше");
    expect(DICTIONARIES.uk["nav.moreTab"]).toBe("Ще");
  });
});
