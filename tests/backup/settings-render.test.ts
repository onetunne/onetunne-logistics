/**
 * Резервна копія (пакет B): серверний рендер «Налаштування» → «Імпорт і копія» (/demo/settings?tab=backup) — блок
 * «Резервна копія бази» є у власника (стан підвантажується з маршруту після відкриття — спершу «Отримуємо стан…»),
 * а картки перенесення налаштувань лишилися. Справжнє демо-середовище (PGlite у пам'яті).
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ShellData } from "~/components/shell-types";
import { PERMISSIONS } from "~/domain/permissions";
import { resetEnvCache } from "~/lib/env.server";
import { demoRoleCookie } from "~/server/cookies.server";

const saved = { DEMO_MODE: process.env.DEMO_MODE, DEMO_DATA_DIR: process.env.DEMO_DATA_DIR, DEMO_PASSWORD: process.env.DEMO_PASSWORD };
let page: typeof import("~/pages/settings");
const URL_ = "http://localhost/demo/settings?tab=backup";

beforeAll(async () => {
  process.env.DEMO_MODE = "true";
  process.env.DEMO_DATA_DIR = "memory";
  delete process.env.DEMO_PASSWORD;
  resetEnvCache();
  page = await import("~/pages/settings");
}, 120_000);

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetEnvCache();
});

async function render(locale: "uk" | "en"): Promise<string> {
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
      loader: () => ({ locale }),
      Component: Outlet,
      children: [
        {
          id: "routes/demo-layout",
          path: "demo",
          loader: () => shell,
          Component: Outlet,
          children: [{ id: "demo-settings", path: "settings", loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes);
  const context = await handler.query(new Request(URL_, { headers: { Cookie: await demoRoleCookie.serialize("owner") } }));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

describe("settings → import and backup tab", () => {
  it("the owner sees the database backup block next to the settings transfer cards (uk / en)", async () => {
    const uk = await render("uk");
    expect(uk).toContain("Резервна копія бази");
    expect(uk).toContain("Отримуємо стан резервної копії…");
    expect(uk).toContain("Перевірити файл копії");
    expect(uk).toContain('accept=".gz"');
    expect(uk).toContain('value="exportSettings"');
    const en = await render("en");
    expect(en).toContain("Database backup");
  }, 120_000);
});
