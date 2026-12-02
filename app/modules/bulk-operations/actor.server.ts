/**
 * Етап 7 (S7-3): відновлення ЗБЕРЕЖЕНОГО актора масової операції перед кожною частиною обробки
 * (docs/stage7-design.md §7.4). Обробка йде від імені людини, що підтвердила операцію (не SYSTEM_ACTOR), з її
 * ПОТОЧНИМИ правами: власник зняв дозвіл / вимкнув працівника → решта елементів не обробляється.
 *
 * Без власних копій правил (інтеграція I-A, запит S7-0 №4):
 * - робочий режим — resolveShopifyActorReadOnly (server/context.server.ts): ті самі правила, що resolveShopifyActor,
 *   але БЕЗ реєстрації працівника й без оновлення last_seen_at (фонове завдання — не відвідування застосунку);
 * - демо — DEMO_ACTORS (лише в режимі demo; пошук за id, а не за ключем об'єкта, тож "constructor" / "__proto__" тощо → null).
 * Інший формат id або "shopify:unknown" → null (відмова).
 *
 * context.server.ts імпортується ДИНАМІЧНО: статичний імпорт утворив би цикл модулів
 * context.server → production-runtime → обробники завдань (shopify-sync/handlers) → bulk-operations/jobs → цей модуль.
 */
import type { DbOrTx } from "~/db/client.server";
import type { Actor } from "~/domain/permissions";
import type { AppMode } from "~/server/types";

const SHOPIFY_ACTOR_RE = /^shopify:([A-Za-z0-9_-]{1,64})$/;

function contextModule(): Promise<typeof import("~/server/context.server")> {
  return import("~/server/context.server");
}

export async function resolveStoredActor(
  db: DbOrTx,
  actorId: string,
  opts: { mode: AppMode; ownerIds: ReadonlySet<string> },
): Promise<Actor | null> {
  if (opts.mode === "demo") {
    const { DEMO_ACTORS } = await contextModule();
    for (const make of Object.values(DEMO_ACTORS)) {
      const actor = make();
      if (actor.id === actorId) return actor;
    }
    return null;
  }
  const sub = SHOPIFY_ACTOR_RE.exec(actorId)?.[1];
  if (!sub || sub === "unknown") return null;
  const { resolveShopifyActorReadOnly } = await contextModule();
  return resolveShopifyActorReadOnly(db, sub, opts.ownerIds);
}
