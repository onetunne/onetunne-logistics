/**
 * Комплектація: стан і доступні дії — чисті типи й функції без бази й сервера (спільні для бота, сторінок застосунку й
 * клієнтського коду). Сервер однаково перевіряє кожну дію (picking.server.ts) — тут лише що показати.
 */
import type { PackingStatus } from "~/db/schema";
import { isShipped, type OrderStatus } from "~/domain/order-status";
import type { Permission, Role } from "~/domain/permissions";

/** Етап комплектації замовлення: до накладної / з накладною (поза комплектацією — null). */
export type PickingStage = "before_waybill" | "after_waybill";

export interface PickingStepView {
  name: string | null;
  at: Date | null;
}

/** Живий стан комплектації (бот, застосунок): хто взяв / зібрав / запакував. */
export interface PickingState {
  orderId: string;
  orderNumber: string;
  status: OrderStatus;
  stage: PickingStage | null;
  packingId: string | null;
  packingStatus: PackingStatus | null;
  version: number | null;
  taken: (PickingStepView & { by: string | null }) | null;
  picked: PickingStepView | null;
  packed: (PickingStepView & { by: string | null }) | null;
  /** Shopify змінив позиції після початку комплектації — стан скинуто (показати «замовлення змінилося»). */
  resetByShopifyAt: Date | null;
}

/** Що може зробити актор зараз (кнопки бота й сторінок; сервер однаково перевіряє кожну дію). */
export interface PickingActions {
  take: boolean;
  /** Власник може перехопити в іншого працівника. */
  takeOver: boolean;
  pick: boolean;
  pack: boolean;
  release: boolean;
  /** Розпакувати ДО накладної (той, хто запакував, або власник). */
  unpack: boolean;
  /** Повідомити про проблему (будь-хто з packing.perform, поки не передано / не скасовано). */
  report: boolean;
  takenByMe: boolean;
}

/** Актор для розрахунку кнопок: сервер (Set дозволів) або оболонка сторінки (масив дозволів). */
export interface PickingActor {
  id: string;
  role: Role;
  permissions: ReadonlySet<Permission> | readonly Permission[] | readonly string[];
}

function hasPermission(actor: PickingActor, permission: Permission): boolean {
  const p = actor.permissions;
  return "has" in p ? (p as ReadonlySet<string>).has(permission) : (p as readonly string[]).includes(permission);
}

export function pickingActionsFor(actor: PickingActor, s: Pick<PickingState, "status" | "stage" | "packingStatus" | "taken" | "picked" | "packed">): PickingActions {
  const allowed = hasPermission(actor, "packing.perform");
  const packed = s.packed !== null || s.status === "packed";
  const taken = s.taken !== null && s.packingStatus === "in_progress";
  const mine = taken && s.taken!.by === actor.id;
  const open = allowed && s.stage !== null && !packed;
  return {
    take: open && !taken,
    takeOver: open && taken && !mine && actor.role === "owner",
    pick: open && mine && s.picked === null,
    pack: open && mine,
    release: allowed && taken && !packed && (mine || actor.role === "owner"),
    unpack: allowed && s.stage === "before_waybill" && s.packingStatus === "packed" && s.status !== "packed" && (s.packed?.by === actor.id || actor.role === "owner"),
    report: allowed && s.status !== "cancelled" && !isShipped(s.status),
    takenByMe: mine,
  };
}

/** Наступний крок (головна кнопка): узяти → «Зібрано» → «Запаковано»; null — кроків немає. */
export type PickingNextStep = "take" | "pick" | "pack" | null;

export function pickingNextStep(a: Pick<PickingActions, "take" | "pick" | "pack">): PickingNextStep {
  if (a.take) return "take";
  if (a.pick) return "pick";
  if (a.pack) return "pack";
  return null;
}
