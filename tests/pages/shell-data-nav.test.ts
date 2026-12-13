/**
 * Дані оболонки (server/shell.server.ts buildShellData) — пункт меню «Аналітика» (S5-NAV, паритет із вбудованим
 * меню Shopify Admin; етап 6 — finance.view + fallbackToRelated, docs/stage6-design.md §14.3 п. 1). Меню — buildNavEntries
 * (пакет «Навігація»: шість основних розділів + «Інше»; запланованих пунктів немає): пункт веде туди, куди його спрямовує
 * navLink — власник — аналітика бізнесу, працівник із warehouse.view — аналітика складу, без обох — пункту немає.
 * routes/app-layout.tsx будує NavMenu з тих самих даних (embeddedMenuLinks: шість основних + «Інше» → /more).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PICKING_SECTION_KEY, SECTIONS, embeddedMenuLinks, navLink, sectionVisible } from "~/domain/navigation";
import { can, makeActor, type Actor } from "~/domain/permissions";
import { buildShellData } from "~/server/shell.server";
import { OWNER, STAFF, createTestEnv, type TestEnv } from "../helpers";

const NO_WAREHOUSE = makeActor({ id: "no-wh", displayName: "No warehouse", role: "staff", overrides: { revoke: ["warehouse.view"] } });

let env: TestEnv;
beforeAll(async () => {
  env = await createTestEnv({ seed: false });
});
afterAll(async () => {
  await env.close();
});

async function shellNav(actor: Actor, basePath: "/demo" | "/app") {
  const data = await buildShellData({ ...env.ctx(actor), mode: basePath === "/app" ? "production" : "demo", basePath, locale: "uk" });
  return data.nav;
}

describe("buildShellData: menu entries use navLink (one rule with the layout, NavMenu and /more)", () => {
  for (const basePath of ["/demo", "/app"] as const) {
    it(`${basePath}: «Аналітика» — business analytics for the owner, warehouse analytics for staff with warehouse.view`, async () => {
      const owner = await shellNav(OWNER, basePath);
      expect(owner.find((n) => n.key === "analytics")).toMatchObject({ href: `${basePath}/analytics`, group: "more", related: false });
      expect(owner.find((n) => n.key === "finance")).toMatchObject({ href: `${basePath}/finance`, group: "more" });
      const staff = await shellNav(STAFF, basePath);
      expect(staff.find((n) => n.key === "analytics")).toMatchObject({ href: `${basePath}/warehouse/analytics`, group: "more", related: true });
      expect(staff.find((n) => n.key === "finance")).toBeUndefined();
      // Вбудоване меню (app-layout.tsx): шість основних + «Інше» (/more); «Аналітика» — на сторінці «Інше».
      const embedded = embeddedMenuLinks(basePath, staff).map((l) => l.href);
      expect(embedded).toContain(`${basePath}/more`);
      expect(embedded).not.toContain(`${basePath}/warehouse/analytics`);
      expect(embedded).not.toContain(`${basePath}/analytics`);
    });

    it(`${basePath}: without warehouse.view (and finance.view) there is no «Аналітика» entry`, async () => {
      const nav = await shellNav(NO_WAREHOUSE, basePath);
      expect(nav.find((n) => n.key === "analytics")).toBeUndefined();
      expect(nav.map((n) => n.href)).not.toContain(`${basePath}/warehouse/analytics`);
    });

    it(`${basePath}: every entry's href is navLink; planned sections are not listed`, async () => {
      for (const actor of [OWNER, STAFF, NO_WAREHOUSE]) {
        const allowed = (p: Parameters<typeof can>[1]) => can(actor, p);
        const nav = await shellNav(actor, basePath);
        for (const s of SECTIONS.filter((x) => sectionVisible(x, allowed))) {
          const entry = nav.find((n) => n.key === s.key);
          if (!s.implemented) {
            expect(entry, s.key).toBeUndefined();
          } else if (s.key === PICKING_SECTION_KEY && allowed("warehouse.view")) {
            // «Комплектація» з warehouse.view — вхід у шапці «Складу» (пункт «Склад» активний і на її сторінках).
            expect(entry, s.key).toBeUndefined();
            expect(nav.find((n) => n.key === "warehouse")?.match).toEqual([`${basePath}/picking`]);
          } else {
            expect(entry, `${actor.id} ${s.key}`).toMatchObject({ href: navLink(basePath, s, allowed).href });
          }
        }
        expect(nav.length, actor.id).toBe(new Set(nav.map((n) => n.key)).size);
      }
    });
  }
});
