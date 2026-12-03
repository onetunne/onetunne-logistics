/**
 * Етап 8 (S8-1A): перевірка доступу до екранів і дій бота (docs/stage8-design.md §5.3). Рішення ухвалює сервер для
 * КОЖНОГО оновлення з ПОТОЧНИМ актором (resolveStoredActor); меню лише ховає недоступне. Наявні сервіси однаково
 * перевіряють свої дозволи (requirePermission / requireFinance).
 *
 * ownerOnly (фінанси) — роль owner + finance.view (canFinance, той самий вираз, що requireFinance у сервісах).
 */
import { can, type Actor } from "~/domain/permissions";
import { canFinance } from "~/modules/finance/core/access.server";
import type { ActionDefinition, Screen } from "./types";

export type AccessDecision = "ok" | "forbidden" | "owner_only";

/** Актор без жодного дозволу (вимкнений працівник) — бот його не обслуговує. */
export function actorIsActive(actor: Actor | null | undefined): actor is Actor {
  return Boolean(actor && actor.permissions.size > 0);
}

/** Доступ до екрана: ownerOnly → власник із finance.view; requiredAny — будь-який із дозволів (порожній — будь-хто активний). */
export function screenAccess(screen: Pick<Screen, "requiredAny" | "ownerOnly">, actor: Actor): AccessDecision {
  if (!actorIsActive(actor)) return "forbidden";
  if (screen.ownerOnly && !canFinance(actor, "view")) return "owner_only";
  if (screen.requiredAny.length > 0 && !screen.requiredAny.some((p) => can(actor, p))) return "forbidden";
  return "ok";
}

/** Доступ до дії: УСІ дозволи дії + ownerOnly (власник із finance.view). */
export function actionAccess(def: Pick<ActionDefinition, "permissions" | "ownerOnly">, actor: Actor): AccessDecision {
  if (!actorIsActive(actor)) return "forbidden";
  if (def.ownerOnly && !canFinance(actor, "view")) return "owner_only";
  if (!def.permissions.every((p) => can(actor, p))) return "forbidden";
  return "ok";
}
