/**
 * Етап 6, WP8 (тести): SSR сторінки з її loader через статичний обробник React Router (оболонка /demo або /app, мова).
 * Контекст запиту підміняє тест (vi.mock("~/server/context.server") у файлі тесту — функція `setCtx`).
 */
import { createElement as h } from "react";
import { renderToString } from "react-dom/server";
import { Outlet, StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import type { ShellData } from "~/components/shell-types";
import type { Actor } from "~/domain/permissions";

export interface PageModuleLike {
  loader: (args: never) => unknown;
  action?: (args: never) => unknown;
  default: (props: never) => unknown;
}

export async function renderPage(
  page: PageModuleLike,
  url: string,
  opts: { actor: Actor; locale?: "uk" | "en"; basePath?: "/demo" | "/app"; path?: string },
): Promise<{ status: number; html: string; loaderData: unknown }> {
  const locale = opts.locale ?? "uk";
  const basePath = opts.basePath ?? "/demo";
  const shell: ShellData = {
    mode: basePath === "/demo" ? "demo" : "production",
    basePath,
    actor: { id: opts.actor.id, displayName: opts.actor.displayName, role: opts.actor.role, permissions: [...opts.actor.permissions] },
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
          id: basePath === "/demo" ? "routes/demo-layout" : "routes/app-layout",
          path: basePath.slice(1),
          loader: () => shell,
          Component: Outlet,
          children: [opts.path ? { id: "page", path: opts.path, loader: page.loader, action: page.action, Component: page.default } : { id: "page", index: true, loader: page.loader, action: page.action, Component: page.default }],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(url));
  if (context instanceof Response) return { status: context.status, html: "", loaderData: null };
  if (context.errors) {
    const err = Object.values(context.errors)[0];
    if (err && typeof err === "object" && "status" in err) return { status: Number((err as { status: number }).status), html: "", loaderData: null };
    throw err instanceof Error ? err : new Error(JSON.stringify(err));
  }
  const html = renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
  return { status: 200, html, loaderData: context.loaderData.page };
}
