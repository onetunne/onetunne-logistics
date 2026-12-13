/**
 * Спільне для тестів навігації (tests/ops/navigation): вигадані актори, дані оболонки як у buildShellData (без бази) і
 * SSR-рендер макета через статичний маршрутизатор React Router. Дані вигадані.
 */
import { createElement as h, type ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { StaticRouterProvider, createStaticHandler, createStaticRouter } from "react-router";
import type { ShellData } from "~/components/shell-types";
import { buildNavEntries } from "~/domain/navigation";
import { STAFF_DEFAULT_PERMISSIONS, can, makeActor, type Actor } from "~/domain/permissions";

/** Працівник лише з packing.perform (усі інші типові права працівника знято). */
export const PACKER = makeActor({
  id: "packer",
  displayName: "Packer",
  role: "staff",
  overrides: { revoke: STAFF_DEFAULT_PERMISSIONS.filter((p) => p !== "packing.perform") },
});
export const NO_WAREHOUSE = makeActor({ id: "no-wh", displayName: "No warehouse", role: "staff", overrides: { revoke: ["warehouse.view"] } });
export const WITH_SETTINGS = makeActor({ id: "st", displayName: "Settings viewer", role: "staff", overrides: { grant: ["settings.view"] } });

/** Дані оболонки — як server/shell.server.ts buildShellData (меню — buildNavEntries), без звернень до бази. */
export function shellFor(
  actor: Actor,
  opts: { basePath?: "/demo" | "/app"; problems?: number; banners?: Partial<Pick<ShellData, "storeMismatch" | "automation">> } = {},
): ShellData {
  const basePath = opts.basePath ?? "/demo";
  const problems = opts.problems ?? 0;
  return {
    mode: basePath === "/app" ? "production" : "demo",
    basePath,
    actor: { id: actor.id, displayName: actor.displayName, role: actor.role, permissions: [...actor.permissions] },
    nav: buildNavEntries(basePath, (p) => can(actor, p)).map((e) => ({ ...e, badge: e.key === "problems" && problems > 0 ? problems : null })),
    automation: opts.banners?.automation ?? { mode: "semi", globalPause: false },
    openProblems: problems,
    demo: basePath === "/demo" ? { passwordProtected: false } : null,
    storeMismatch: opts.banners?.storeMismatch ?? null,
  };
}

/**
 * SSR-рендер: корінь (мова) → макет (id маршруту як у застосунку: routes/demo-layout або routes/app-layout) → сторінка.
 * page — компонент і loader сторінки за шляхом (або порожня сторінка для будь-якого шляху).
 */
export async function renderAt(
  path: string,
  opts: {
    shell: ShellData & { apiKey?: string };
    layout: ComponentType;
    locale?: "uk" | "en";
    page?: { path: string; Component: ComponentType; loader?: (args: never) => unknown };
  },
): Promise<string> {
  const layoutId = opts.shell.basePath === "/app" ? "routes/app-layout" : "routes/demo-layout";
  const routes = [
    {
      id: "root",
      path: "/",
      loader: () => ({ locale: opts.locale ?? "uk", theme: "light" }),
      children: [
        {
          id: layoutId,
          path: opts.shell.basePath.slice(1),
          loader: () => opts.shell,
          Component: opts.layout,
          children: [
            opts.page
              ? { id: "page", path: opts.page.path, loader: opts.page.loader, Component: opts.page.Component }
              : { id: "page", path: "*", Component: () => null },
          ],
        },
      ],
    },
  ];
  const handler = createStaticHandler(routes as never);
  const context = await handler.query(new Request(`http://localhost${path}`));
  if (context instanceof Response) throw new Error(`unexpected response ${context.status}`);
  if (context.errors) throw new Error(`route errors: ${JSON.stringify(context.errors)}`);
  return renderToString(h(StaticRouterProvider, { router: createStaticRouter(handler.dataRoutes, context), context }));
}

/** Частина HTML між відкриваючим тегом, що містить `marker`, і його закриттям (перше входження; без вкладених таких тегів). */
export function section(html: string, tag: string, marker: string): string {
  const start = html.indexOf(marker);
  if (start < 0) return "";
  const open = html.lastIndexOf(`<${tag}`, start);
  const end = html.indexOf(`</${tag}>`, start);
  return open < 0 || end < 0 ? "" : html.slice(open, end + tag.length + 3);
}

/** Посилання (href, aria-current, текст без тегів) у фрагменті HTML у порядку появи. */
export function links(fragment: string): Array<{ href: string; current: string | null; text: string }> {
  return [...fragment.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/g)].map((m) => ({
    href: /href="([^"]*)"/.exec(m[1]!)?.[1] ?? "",
    current: /aria-current="([^"]*)"/.exec(m[1]!)?.[1] ?? null,
    text: m[2]!.replace(/<[^>]+>/g, "").trim(),
  }));
}
