import { buildNavEntries } from "~/domain/navigation";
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
    // Меню: шість основних розділів + «Інше» (buildNavEntries — sectionVisible / navLink: напр. «Аналітика» працівника з
    // warehouse.view веде на аналітику складу). Те саме бачать макет (layout.tsx), вбудоване меню Shopify Admin
    // (app-layout.tsx) і сторінка /more. Заплановані розділи в меню не потрапляють.
    nav: buildNavEntries(ctx.basePath, (p) => can(ctx.actor, p)).map((entry) => ({
      ...entry,
      badge: entry.key === "problems" && problems.total > 0 ? problems.total : null,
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
