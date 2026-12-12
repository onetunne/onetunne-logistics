/**
 * Червоне попередження «дані іншого магазину» (components/layout.tsx → StoreMismatchBanner): власник — кнопка прямо до
 * розділу «Магазин Shopify» у «Налаштуваннях»; працівник (без «Налаштувань» у меню) — пояснення і власний Shopify User ID.
 */
import fs from "node:fs";
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { RouterProvider, createMemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { StoreMismatchBanner } from "~/components/layout";
import storeMessages from "~/i18n/messages/shopify-store";

const mismatch = { sessionShop: "new-shop.myshopify.com", boundShop: "old-shop.myshopify.com" };
const render = (isOwner: boolean) =>
  renderToString(
    h(RouterProvider, {
      router: createMemoryRouter([
        { path: "/", element: h(StoreMismatchBanner, { mismatch, basePath: "/app", isOwner, userId: "777001" }) },
      ]),
    }),
  );

describe("store mismatch banner", () => {
  it("owner: a button straight to the store section of Settings", () => {
    const html = render(true);
    expect(html).toContain('href="/app/settings?tab=store#shopify-store"');
    expect(html).toContain(storeMessages.uk["shopifyStore.mismatch.openSettings"]!);
    expect(html).not.toContain("777001");
  });

  it("staff: no Settings link, explains how to become owner and shows the own user ID", () => {
    const html = render(false);
    expect(html).not.toContain("/app/settings");
    expect(html).toContain('href="/app/staff"');
    expect(html).toContain("777001");
    expect(html).toContain("OWNER_SHOPIFY_USER_IDS");
  });

  it("the store section has the anchor the button points to and is always first in Settings for the owner", () => {
    expect(fs.readFileSync("app/components/shopify-store-section.tsx", "utf8")).toContain('id="shopify-store"');
    const settings = fs.readFileSync("app/pages/settings.tsx", "utf8");
    // Категорія «Магазин Shopify» — перша вкладка й вкладка за замовчуванням.
    expect(fs.readFileSync("app/modules/settings/overview.server.ts", "utf8")).toMatch(/SETTINGS_TABS = \[\s*"store",/);
    const first = settings.indexOf('case "store":');
    expect(first).toBeGreaterThan(0);
    expect(settings.indexOf("storeSection ??", first)).toBeGreaterThan(first);
    expect(first).toBeLessThan(settings.indexOf("<AutomationSection"));
    // Розділ не залежить від прив'язки/синхронізації: лише роль власника.
    expect(settings).toContain('if (ctx.actor.role !== "owner") return null;');
  });
});
