import type { Db } from "~/db/client.server";
import { requirePermission, SYSTEM_ACTOR } from "~/domain/permissions";
import type { AdminGraphql } from "~/integrations/shopify/admin-client.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import type { JobHandlers } from "~/modules/jobs/worker.server";
import type { ServiceContext } from "~/server/types";
import { dueAutoRules, loadAutoConfigState, runAutoConfigRules, type AutoRuleSet } from "./engine.server";
import { AUTOCONFIG_FIRST_DELAY_MS, AUTOCONFIG_JOB, AUTOCONFIG_TICK_MS } from "./jobs";
import { AUTO_CONFIG_RULES } from "./rules.server";

export { AUTOCONFIG_JOB } from "./jobs";

/** Планує наступну щогодинну перевірку (одне очікуване завдання завдяки dedupeKey). true — поставлено. */
export function scheduleAutoConfig(db: Db, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, AUTOCONFIG_JOB.run, {}, {
    dedupeKey: AUTOCONFIG_JOB.run,
    runAt: new Date(now.getTime() + AUTOCONFIG_TICK_MS),
    maxAttempts: 3,
  });
}

/**
 * Перевірка невдовзі після старту сервера (лише коли обробник став власником оренди, не в періодичному поновленні ланцюжків):
 * щогодинна ланка вже стоїть у черзі, тож без власного ключа оновлений застосунок чекав би її до години.
 */
export function scheduleAutoConfigStart(db: Db, opts: { now?: Date } = {}): Promise<boolean> {
  const now = opts.now ?? new Date();
  return enqueueJob(db, AUTOCONFIG_JOB.run, {}, {
    dedupeKey: `${AUTOCONFIG_JOB.run}:start`,
    runAt: new Date(now.getTime() + AUTOCONFIG_FIRST_DELAY_MS),
    maxAttempts: 3,
  });
}

/**
 * Кнопка власника «Перевірити ще раз»: позачерговий прохід усіх правил (виконує лише фонове завдання). Демо — false:
 * зовнішніх джерел і обробника черги там немає.
 */
export async function requestAutoConfig(ctx: ServiceContext): Promise<boolean> {
  requirePermission(ctx.actor, "settings.manage");
  if (ctx.mode === "demo") return false;
  return enqueueJob(ctx.db, AUTOCONFIG_JOB.run, { force: true }, { dedupeKey: `${AUTOCONFIG_JOB.run}:now`, maxAttempts: 3 });
}

export interface AutoConfigJobDeps {
  db: Db;
  serviceContext: () => ServiceContext;
  /** Версія застосунку (коміт): після оновлення прохід виконується, не чекаючи добового інтервалу. */
  build: string | null;
  /** Клієнт Admin API магазину (лише читання) — для правил, джерело яких Shopify. */
  admin?: (shop: string) => Promise<AdminGraphql>;
  rules?: AutoRuleSet;
}

/** Обробник (робоче середовище): спершу наступна перевірка — ланцюжок не обривається, якщо прохід упаде. */
export function createAutoConfigJobHandlers(deps: AutoConfigJobDeps): JobHandlers {
  return {
    [AUTOCONFIG_JOB.run]: {
      run: async (job) => {
        await scheduleAutoConfig(deps.db);
        const ctx: ServiceContext = { ...deps.serviceContext(), actor: SYSTEM_ACTOR };
        const forced = (job.payload as Record<string, unknown>).force === true;
        const only = forced ? undefined : dueAutoRules(await loadAutoConfigState(ctx), ctx.now(), deps.build);
        if (only && only.length === 0) return;
        await runAutoConfigRules(ctx, deps.rules ?? AUTO_CONFIG_RULES, {
          build: deps.build,
          ...(only ? { only } : {}),
          ...(deps.admin ? { admin: deps.admin } : {}),
        });
      },
    },
  };
}
