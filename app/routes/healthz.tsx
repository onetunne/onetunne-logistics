import { sql } from "drizzle-orm";
import type { Db } from "~/db/client.server";
import { getEnv } from "~/lib/env.server";

/** Час запуску цього процесу (до секунди): відрізняє новий екземпляр від попереднього під час розгортання Render. */
const STARTED_AT = new Date(Math.floor((Date.now() - process.uptime() * 1000) / 1000) * 1000).toISOString();

/**
 * Позначка екземпляра для діагностики розгортання (без секретів і внутрішніх деталей): коміт (RENDER_GIT_COMMIT, 7 знаків),
 * час запуску процесу й чи бачить САМЕ ЦЕЙ процес TELEGRAM_BOT_TOKEN (так / ні, значення — ніколи). Поки нове розгортання
 * Render не стало Live, на /healthz відповідає попередній екземпляр — за startedAt і telegramToken це видно одразу.
 * На стан (200 / 503) не впливає.
 */
export function instanceInfo(env: { RENDER_GIT_COMMIT?: string | undefined; TELEGRAM_BOT_TOKEN?: string | undefined }) {
  const commit = env.RENDER_GIT_COMMIT?.trim().toLowerCase() ?? "";
  return {
    commit: /^[0-9a-f]{7,40}$/.test(commit) ? commit.slice(0, 7) : null,
    startedAt: STARTED_AT,
    telegramToken: Boolean(env.TELEGRAM_BOT_TOKEN?.trim()),
  };
}

/** Фонова робота (health-background.server.ts): лише додаткові відомості — збій тут не робить застосунок «несправним». */
async function backgroundOf(db: Db, commit: string | null) {
  try {
    return await (await import("~/server/health-background.server")).loadHealthBackground(db, commit);
  } catch {
    return null;
  }
}

/** Контроль стану застосунку (для хостингу/моніторингу). Без внутрішніх деталей. */
export async function loader() {
  const env = getEnv();
  const instance = instanceInfo(env);
  const checks: Record<string, "ok" | "error" | "disabled"> = {};
  let productionDb: Db | null = null;
  try {
    if (env.DEMO_MODE) {
      const { getDemoRuntime } = await import("~/server/demo-runtime.server");
      await (await getDemoRuntime()).handle.db.execute(sql`select 1`);
      checks.demoDb = "ok";
    } else checks.demoDb = "disabled";
  } catch {
    checks.demoDb = "error";
  }
  try {
    if (env.DATABASE_URL) {
      const { getProductionRuntime } = await import("~/server/production-runtime.server");
      const { db } = (await getProductionRuntime()).handle;
      await db.execute(sql`select 1`);
      checks.db = "ok";
      productionDb = db;
    } else checks.db = "disabled";
  } catch {
    checks.db = "error";
  }
  const ok = !Object.values(checks).includes("error");
  const background = productionDb ? await backgroundOf(productionDb, instance.commit) : null;
  return Response.json(
    { status: ok ? "ok" : "degraded", checks, instance, background },
    // Проміжний кеш показував би стан попереднього екземпляра.
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
