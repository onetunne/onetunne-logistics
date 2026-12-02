/**
 * Етап 6, S5 (I1, запит P3b до R1-00): «Фінанси → Місяці» — коли пункт ■ «Є курси для всіх валют показу» блокує
 * закриття, біля нього є посилання «Фінанси → Курси» на сторінку з карткою «Курси, потрібні записам відкритих місяців»
 * (там дата, валюта й «Ввести вручну»). Посилання:
 * - лише для цього пункту і лише коли він ■ блокує (виконаний пункт / інші пункти — без посилання);
 * - лише для власника, що може ввести курс (finance.manage); працівник і підроблений працівник сторінки не бачать (403);
 * - з урахуванням монтування: /demo/finance/rates у демо, /app/finance/rates у вбудованому застосунку;
 * - українською й англійською (SSR, без сирих ключів).
 * Усі суми вигадані; PGlite (TEST_DATABASE_URL — PostgreSQL).
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { makeActor, type Actor } from "~/domain/permissions";
import { createExpense } from "~/modules/expenses/expenses.server";
import type { RequestContext } from "~/server/types";
import { createTestEnv, OWNER, STAFF, type TestEnv } from "../../helpers";
import { op, rate } from "../expenses/helpers";

const m = vi.hoisted(() => ({ ctx: null as RequestContext | null }));
vi.mock("~/server/context.server", () => ({
  getRequestContext: async () => {
    if (!m.ctx) throw new Error("test context is not set");
    return m.ctx;
  },
}));

const NOW = new Date("2026-11-28T10:00:00Z");
/** Підроблений працівник: роль staff + фінансові дозволи напряму (як у tests/stage6/periods/page.test.ts). */
const FORGED: Actor = ((a: Actor) => ({ ...a, permissions: new Set([...a.permissions, "finance.view" as const, "finance.manage" as const]) }))(
  makeActor({ id: "forged-i1", displayName: "Forged", role: "staff" }),
);
/** Власник лише з переглядом фінансів (без finance.manage — курс ввести не може). */
const OWNER_VIEW_ONLY: Actor = { ...OWNER, id: "owner-view-i1", permissions: new Set([...OWNER.permissions].filter((p) => p !== "finance.manage")) };

let env: TestEnv;
let page: typeof import("~/pages/finance-periods");

function setContext(actor: Actor, mount: "demo" | "app", locale: "uk" | "en") {
  m.ctx = { ...env.ctx(actor), mode: mount === "demo" ? "demo" : "production", now: () => NOW, basePath: `/${mount}`, locale };
}

/** SSR сторінки в оболонці /demo або /app (layout-маршрут з тим самим id, що й у застосунку: useHref читає basePath). */
async function render(actor: Actor, mount: "demo" | "app", locale: "uk" | "en", query: string): Promise<string> {
  setContext(actor, mount, locale);
  const shell: ShellData = {
    mode: mount === "demo" ? "demo" : "production",
    basePath: `/${mount}`,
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
          id: `routes/${mount}-layout`,
          path: mount,
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "page", path: "finance/periods", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost/${mount}/finance/periods${query}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  expect(context.errors).toBeNull();
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

/** Посилання пункту «курси» (атрибут data-checklist-link) — усі входження з href і текстом. */
function ratesLinks(html: string): Array<{ href: string; text: string }> {
  return [...html.matchAll(/<a [^>]*href="([^"]+)"[^>]*data-checklist-link="rates"[^>]*>([^<]*)<\/a>/g)].map((x) => ({ href: x[1]!, text: x[2]! }));
}

/** Елемент списку чек-листа (li), у якому стоїть посилання — щоб перевірити, що це саме пункт «курси». */
function itemOf(html: string, marker: string): string {
  const at = html.indexOf(marker);
  if (at < 0) return "";
  const start = html.lastIndexOf("<li", at);
  const end = html.indexOf("</li>", at);
  return html.slice(start, end);
}

beforeAll(async () => {
  env = await createTestEnv({ seed: false });
  page = await import("~/pages/finance-periods");
  // Вересень: запис у UAH без курсів валют показу (EUR, USD, GBP, PLN) → ■ «Є курси…» блокує. Серпень — без записів.
  setContext(OWNER, "demo", "uk");
  await createExpense(m.ctx!, { operationId: op(), category: "rent", amount: "100", currency: "UAH", dateMode: "single", expenseDate: "2026-09-10" });
});
afterAll(async () => {
  await env.close();
});

describe("periods checklist: «Фінанси → Курси» link for the blocked rates item", () => {
  it("owner, demo mount, uk + en: one link, inside the rates item, to /demo/finance/rates", async () => {
    setContext(OWNER, "demo", "uk");
    const data = await page.loader({ request: new Request("http://localhost/demo/finance/periods?month=2026-09-01"), params: {}, context: {} } as never);
    expect(data.overview.checklist.items.find((i) => i.item === "rates_for_display_currencies")).toMatchObject({ status: "blocked" });
    expect(data.canManageRates).toBe(true);

    const uk = await render(OWNER, "demo", "uk", "?month=2026-09-01");
    expect(ratesLinks(uk)).toEqual([{ href: "/demo/finance/rates#needed-rates", text: "Фінанси → Курси" }]);
    const li = itemOf(uk, 'data-checklist-link="rates"');
    expect(li).toContain("Є курси для всіх валют показу");
    expect(li).toContain("Дати й валюти без курсу — у розділі «Курси, потрібні записам відкритих місяців»:");
    expect(uk).not.toMatch(/financeExpenses\.checklistLink/);

    const en = await render(OWNER, "demo", "en", "?month=2026-09-01");
    expect(ratesLinks(en)).toEqual([{ href: "/demo/finance/rates#needed-rates", text: "Finance → Rates" }]);
    expect(itemOf(en, 'data-checklist-link="rates"')).toContain("Dates and currencies without a rate are listed under «Rates needed by entries of open months»:");
    expect(en).not.toMatch(/financeExpenses\.checklistLink/);
    expect(en.replace(/<[^>]+>/g, " ")).not.toMatch(/[А-Яа-яІіЇїЄєҐґ]/);
  });

  it("embedded app mount: the link goes to /app/finance/rates", async () => {
    const html = await render(OWNER, "app", "uk", "?month=2026-09-01");
    expect(ratesLinks(html)).toEqual([{ href: "/app/finance/rates#needed-rates", text: "Фінанси → Курси" }]);
  });

  it("no link when the item is not blocked: a month without entries (the item is ok)", async () => {
    const august = await render(OWNER, "demo", "uk", "?month=2026-08-01");
    expect(august).toContain("Є курси для всіх валют показу");
    expect(ratesLinks(august)).toEqual([]);
    expect(august).not.toContain("Фінанси → Курси");
  });

  it("only for the owner who can enter a rate: owner without finance.manage — no link; staff and a forged staff actor — 403", async () => {
    const viewOnly = await render(OWNER_VIEW_ONLY, "demo", "uk", "?month=2026-09-01");
    expect(viewOnly).toContain("Є курси для всіх валют показу");
    expect(ratesLinks(viewOnly)).toEqual([]);
    for (const actor of [STAFF, FORGED]) {
      setContext(actor, "demo", "uk");
      await expect(page.loader({ request: new Request("http://localhost/demo/finance/periods?month=2026-09-01"), params: {}, context: {} } as never)).rejects.toMatchObject({ status: 403 });
    }
  });

  it("the link disappears once every display currency has a rate (the item is ok)", async () => {
    for (const [c, v] of [["EUR", "45.0"], ["USD", "41.0"], ["GBP", "52.0"], ["PLN", "10.5"]] as const) await rate(env.handle.db, c, "2026-09-10", v);
    const html = await render(OWNER, "demo", "uk", "?month=2026-09-01");
    expect(ratesLinks(html)).toEqual([]);
    expect(html).not.toContain("Фінанси → Курси");
  });
});
