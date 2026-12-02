/**
 * Етап 7 (S7-3): відновлення ЗБЕРЕЖЕНОГО актора масової операції перед кожною частиною обробки
 * (docs/stage7-design.md §7.4). Обробка йде від імені людини, що підтвердила операцію (не SYSTEM_ACTOR), з її
 * ПОТОЧНИМИ правами: власник зняв дозвіл / вимкнув працівника → решта елементів не обробляється.
 *
 * Правила — ті самі, що resolveShopifyActor (server/context.server.ts), але БЕЗ реєстрації працівника й без оновлення
 * last_seen_at (фонове завдання — не відвідування застосунку): власник — OWNER_SHOPIFY_USER_IDS; рядок staff_members
 * вимкнений — без дозволів; активний — роль і перевизначення; рядка немає — типовий «Працівник» (як у
 * resolveShopifyActor). Демо — DEMO_ACTORS (лише в режимі demo). Інший формат id → null (відмова).
 * REQUEST до ведучого (S7-0, §15): перенести як варіант resolveShopifyActor({ register: false }) у context.server.ts.
 */
import { eq } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import { staffMembers } from "~/db/schema";
import { makeActor, PERMISSIONS, type Actor } from "~/domain/permissions";
import type { AppMode } from "~/server/types";

/**
 * Демо-актори — ті самі id, імена й ролі, що DEMO_ACTORS у server/context.server.ts (рівність перевіряє тест
 * tests/stage7/bulk/actor.test.ts). Не імпортуються звідти: context.server → production-runtime → обробники
 * завдань → цей модуль утворили б цикл імпортів.
 */
const DEMO_STORED_ACTORS: ReadonlyMap<string, () => Actor> = new Map([
  ["demo-owner", () => makeActor({ id: "demo-owner", displayName: "Demo Owner", role: "owner" })],
  ["demo-staff", () => makeActor({ id: "demo-staff", displayName: "Demo Staff", role: "staff" })],
]);

const SHOPIFY_ACTOR_RE = /^shopify:([A-Za-z0-9_-]{1,64})$/;

export async function resolveStoredActor(
  db: DbOrTx,
  actorId: string,
  opts: { mode: AppMode; ownerIds: ReadonlySet<string> },
): Promise<Actor | null> {
  if (opts.mode === "demo") return DEMO_STORED_ACTORS.get(actorId)?.() ?? null;
  const m = SHOPIFY_ACTOR_RE.exec(actorId);
  const sub = m?.[1];
  if (!sub || sub === "unknown") return null;
  if (opts.ownerIds.has(sub)) return makeActor({ id: actorId, displayName: "Owner", role: "owner" });
  const [member] = await db.select().from(staffMembers).where(eq(staffMembers.shopifyUserId, sub));
  if (!member) return makeActor({ id: actorId, displayName: "Staff", role: "staff" });
  if (!member.active) return makeActor({ id: actorId, displayName: member.displayName, role: "staff", overrides: { revoke: [...PERMISSIONS] } });
  return makeActor({ id: actorId, displayName: member.displayName, role: member.role, overrides: member.permissionOverrides });
}
