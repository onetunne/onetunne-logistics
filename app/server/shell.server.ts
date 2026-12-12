import { SECTIONS, navLink, sectionVisible } from "~/domain/navigation";
import { can } from "~/domain/permissions";
import { countOpenIssues } from "~/modules/orders/repository.server";
import { getSetting } from "~/modules/settings/settings.server";
import { getEnv } from "~/lib/env.server";
import type { ShellData } from "~/components/shell-types";
import type { RequestContext } from "./types";
import { foreignDataShop, storeNeedsSwitch } from "~/modules/shopify-sync/store-binding.server";

export async function buildShellData(ctx: RequestContext): Promise<ShellData> {
  const [automation, problems] = await Promise.all([getSetting(ctx.db, "automation"), countOpenIssues(ctx.db)]);
  return {
    mode: ctx.mode,
    basePath: ctx.basePath,
    actor: {
      id: ctx.actor.id,
      displayName: ctx.actor.displayName,
      role: ctx.actor.role,
      permissions: [...ctx.actor.permissions],
    },
    // Етап 6: видимість — sectionVisible (розділ із fallbackToRelated, напр. «Аналітика» для працівника з warehouse.view).
    nav: SECTIONS.filter((s) => sectionVisible(s, (p) => can(ctx.actor, p))).map((s) => ({
      key: s.key,
      // Одне правило з макетом (layout.tsx): «Аналітика» з warehouse.view веде на аналітику складу — так її бачить
      // і вбудоване меню Shopify Admin (app-layout.tsx: NavMenu з пунктів без planned).
      ...navLink(ctx.basePath, s, (p) => can(ctx.actor, p)),
      stage: s.stage,
      badge: s.key === "problems" && problems.total > 0 ? problems.total : null,
    })),
    automation,
    openProblems: problems.total,
    demo: ctx.mode === "demo" ? { passwordProtected: Boolean(getEnv().DEMO_PASSWORD) } : null,
    storeMismatch:
      ctx.mode === "production" && ctx.sessionShop && (await storeNeedsSwitch(ctx.db, ctx.sessionShop))
        ? { sessionShop: ctx.sessionShop, boundShop: await foreignDataShop(ctx.db, ctx.sessionShop) }
        : null,
  };
}
