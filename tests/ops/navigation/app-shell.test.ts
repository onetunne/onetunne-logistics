/**
 * UI-кит: AppShell (app/ui/AppShell.tsx) — розкладка меню (splitNav), активний пункт із додатковими шляхами (match),
 * вкладка «Ще» (посилання на /more або кнопка), і контракт CSS телефона (нижня панель, безпечні зони, цілі ≥ 44 px).
 * Дані вигадані.
 */
import { readFileSync } from "node:fs";
import { createElement as h, type ReactElement } from "react";
import { renderToString } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { AppShell, MAX_TAB_ITEMS, findActiveNavKey, splitNav, type NavItem } from "~/ui";
import { links, section } from "./helpers";

const LABELS = { planned: "Заплановано", more: "Інше", moreTab: "Ще", closeMenu: "Закрити" };

const NAV: NavItem[] = [
  { key: "dashboard", href: "/demo", label: "Головна" },
  { key: "orders", href: "/demo/orders", label: "Замовлення" },
  { key: "waybills", href: "/demo/waybills", label: "Накладні" },
  { key: "warehouse", href: "/demo/warehouse", label: "Склад", match: ["/demo/picking"] },
  { key: "problems", href: "/demo/problems", label: "Проблеми", badge: 2 },
  { key: "settings", href: "/demo/settings", label: "Налаштування", tab: false },
  { key: "analytics", href: "/demo/warehouse/analytics", label: "Аналітика", group: "more" },
  { key: "telegram", href: "/demo/telegram", label: "Telegram", group: "more" },
];

function render(element: ReactElement, path: string): string {
  return renderToString(h(MemoryRouter, { initialEntries: [path] }, element));
}

function shell(path: string, props: Partial<Parameters<typeof AppShell>[0]> = {}): string {
  return render(h(AppShell, { appName: "Demo", nav: NAV, currentPath: path, labels: LABELS, ...props }, "CONTENT"), path);
}

describe("splitNav", () => {
  it("main / «Інше» / planned; tab bar — main items with tab !== false (at most MAX_TAB_ITEMS); the rest go to the sheet", () => {
    const split = splitNav(NAV);
    expect(split.main.map((i) => i.key)).toEqual(["dashboard", "orders", "waybills", "warehouse", "problems", "settings"]);
    expect(split.more.map((i) => i.key)).toEqual(["analytics", "telegram"]);
    expect(split.planned).toEqual([]);
    expect(split.tabs.map((i) => i.key)).toEqual(["dashboard", "orders", "waybills", "warehouse", "problems"]);
    expect(split.sheetMain.map((i) => i.key)).toEqual(["settings"]);
  });

  it("more than MAX_TAB_ITEMS main items: the overflow moves to the sheet instead of squeezing the tab bar", () => {
    const many: NavItem[] = Array.from({ length: MAX_TAB_ITEMS + 2 }, (_, i) => ({ key: `k${i}`, href: `/x/k${i}`, label: `K${i}` }));
    const split = splitNav([...many, { key: "old", href: "/x/old", label: "Old", planned: true }]);
    expect(split.tabs).toHaveLength(MAX_TAB_ITEMS);
    expect(split.sheetMain.map((i) => i.key)).toEqual([`k${MAX_TAB_ITEMS}`, `k${MAX_TAB_ITEMS + 1}`]);
    expect(split.planned.map((i) => i.key)).toEqual(["old"]);
  });
});

describe("findActiveNavKey with match", () => {
  it("«Склад» is active on its own pages and on the picking pages; the longest match wins", () => {
    expect(findActiveNavKey(NAV, "/demo/warehouse/movements")).toBe("warehouse");
    expect(findActiveNavKey(NAV, "/demo/picking")).toBe("warehouse");
    expect(findActiveNavKey(NAV, "/demo/picking/o1/scan")).toBe("warehouse");
    expect(findActiveNavKey(NAV, "/demo/pickingx")).toBeNull();
    expect(findActiveNavKey(NAV, "/demo/warehouse/analytics?tab=risk")).toBe("analytics");
    expect(findActiveNavKey(NAV, "/demo")).toBe("dashboard");
  });
});

describe("AppShell", () => {
  it("«Ще» with moreHref: a link (works without JavaScript) that opens the sheet; the sheet is not in the server markup", () => {
    const html = shell("/demo/orders", { moreHref: "/demo/more" });
    const tabbar = section(html, "nav", 'class="ot-tabbar"');
    const tabs = links(tabbar);
    expect(tabs.map((l) => l.href)).toEqual(["/demo", "/demo/orders", "/demo/waybills", "/demo/warehouse", "/demo/problems", "/demo/more"]);
    expect(tabs.map((l) => l.text)).toEqual(["Головна", "Замовлення", "Накладні", "Склад", "Проблеми2", "Ще"]);
    expect(tabs[1]!.current).toBe("page");
    expect(tabs[5]!.current).toBeNull();
    expect(tabbar).toContain('aria-haspopup="dialog" aria-expanded="false"');
    expect(tabbar).not.toContain("aria-controls");
    expect(html).not.toContain('role="dialog"');
    expect(html).not.toContain("ot-sheet");
  });

  it("«Ще» is current (page) on the more page and marked (true) when the open page lives in the sheet", () => {
    const atMore = links(section(shell("/demo/more", { moreHref: "/demo/more" }), "nav", 'class="ot-tabbar"'));
    expect(atMore.at(-1)!.current).toBe("page");
    expect(atMore.filter((l) => l.current)).toHaveLength(1);
    for (const path of ["/demo/settings", "/demo/telegram", "/demo/warehouse/analytics"]) {
      const tabs = links(section(shell(path, { moreHref: "/demo/more" }), "nav", 'class="ot-tabbar"'));
      expect(tabs.at(-1)!.current, path).toBe("true");
      expect(tabs.slice(0, -1).every((l) => l.current === null), path).toBe(true);
    }
  });

  it("without moreHref «Ще» is a button; without anything for the sheet there is no «Ще» at all", () => {
    const html = shell("/demo");
    expect(section(html, "nav", 'class="ot-tabbar"')).toMatch(/<button type="button" class="ot-tabbar__link"[^>]*aria-haspopup="dialog"/);
    const bare = render(
      h(AppShell, { appName: "Demo", nav: NAV.slice(0, 3), currentPath: "/demo", labels: LABELS }, "CONTENT"),
      "/demo",
    );
    expect(links(section(bare, "nav", 'class="ot-tabbar"')).map((l) => l.text)).toEqual(["Головна", "Замовлення", "Накладні"]);
    expect(bare).not.toContain("<button");
  });

  it("sidebar: «Інше» is a collapsed <details> unless the current page is in it", () => {
    expect(shell("/demo/orders")).toContain('<details class="ot-nav__more"><summary class="ot-nav__more-summary">');
    const html = shell("/demo/telegram");
    expect(html).toContain('<details class="ot-nav__more is-active" open=""><summary class="ot-nav__more-summary">');
    const more = section(html, "details", 'class="ot-nav__more is-active"');
    expect(links(more).find((l) => l.href === "/demo/telegram")?.current).toBe("page");
  });

  it("embedded: no sidebar, no tab bar, no «Ще»", () => {
    const html = shell("/app", { embedded: true, moreHref: "/app/more" });
    expect(html).not.toContain("ot-tabbar");
    expect(html).not.toContain("ot-shell__sidebar");
    expect(html).toContain("CONTENT");
  });
});

describe("phone CSS contract (app/ui/styles.css)", () => {
  const css = readFileSync("app/ui/styles.css", "utf8");
  const phone = (css.match(/@media \(max-width: 768px\) \{\n  \.ot-tabbar \{([\s\S]*?)\n  \}\n\}/) ?? [])[1] ?? "";

  it("the tab bar is fixed at the bottom on phones only, above the home indicator (safe area)", () => {
    expect(css).toMatch(/\n\.ot-tabbar \{\n  display: none;\n\}/);
    expect(phone).toMatch(/position: fixed;/);
    expect(phone).toMatch(/bottom: 0;/);
    expect(phone).toMatch(/padding: 0 env\(safe-area-inset-right\) env\(safe-area-inset-bottom\) env\(safe-area-inset-left\);/);
  });

  it("content is not hidden behind the bar; touch targets are at least 44 px", () => {
    expect(css).toMatch(/\.ot-shell--tabbar \.ot-shell__main \{\s*padding-bottom: calc\(var\(--ot-tabbar-height\) \+ env\(safe-area-inset-bottom\)\);/);
    const height = Number(/--ot-tabbar-height: (\d+)px;/.exec(css)?.[1]);
    expect(height).toBeGreaterThanOrEqual(44);
    expect(css).toMatch(/\.ot-tabbar__link \{[^}]*min-height: var\(--ot-tabbar-height\);/);
    expect(css).toMatch(/\.ot-sheet__link \{[^}]*min-height: (4[4-9]|[5-9]\d)px;/);
    expect(css).toMatch(/\.ot-more-list__link \{[^}]*min-height: (4[4-9]|[5-9]\d)px;/);
  });

  it("tab labels are never cut: equal tabs, but a longer label («Замовлення» at 320 px) takes the width it needs", () => {
    // Перевірено в браузері (390 / 375 / 320 px): без min-width підпис «Замовлення» обрізався трьома крапками.
    expect(css).toMatch(/\.ot-tabbar__item \{\s*flex: 1 1 0;\s*min-width: max-content;\s*\}/);
    // Пігулка іконки не розширює вкладку (її ширина — від вкладки, не навпаки).
    expect(css).toMatch(/\.ot-tabbar__icon \{[^}]*width: 100%;\s*max-width: 52px;/);
    expect(css).toMatch(/\.ot-tabbar__label \{[^}]*white-space: nowrap;/);
  });

  it("the sidebar and the phone tab bar use the same breakpoint as the sheet's media query in AppShell.tsx", () => {
    expect(css).toMatch(/@media \(max-width: 768px\) \{\s*\.ot-shell__sidebar \{\s*display: none;/);
    expect(css).toMatch(/@media \(min-width: 769px\) \{\s*\.ot-shell__main \{\s*margin-left: var\(--ot-sidebar-width\);/);
    expect(readFileSync("app/ui/AppShell.tsx", "utf8")).toContain('const WIDE_QUERY = "(min-width: 769px)";');
  });

  it("print hides the phone navigation", () => {
    const print = css.match(/@media print \{[^@]*?\.ot-tabbar,[\s\S]*?\}/)?.[0] ?? "";
    expect(print).toContain(".ot-sheet");
  });
});
