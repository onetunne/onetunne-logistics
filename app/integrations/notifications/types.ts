/**
 * ЗАПЛАНОВАНО (етап 8): службові сповіщення для власника/менеджерів (Telegram). Лише типи й чисте правило відбору
 * одержувачів, без реалізації надсилання (бота немає).
 *
 * Сповіщення — для команди, не для клієнтів. Вміст не містить персональних даних клієнтів:
 * лише номери замовлень/накладних, коди проблем і посилання в адмінку.
 *
 * Етап 6 (docs/stage6-design.md §13.3): кожне сповіщення має ОБОВ'ЯЗКОВУ аудиторію `audience` і, за потреби, дозвіл
 * `requiredPermission`. Фінансовий `daily_report` — лише `audience: "owner"` і `requiredPermission: "finance.view"`
 * (тип FinanceReportNotification): працівник його не отримує навіть із підробленим дозволом (recipientsFor перевіряє і
 * роль, і дозвіл). Фінансові звіти — лише в особистому чаті з прив'язаним обліковим записом власника (етап 8).
 * Категорія `cost_overrun` («перевищення витрат») — ЗАПЛАНОВАНО на етап 8: потрібні бюджети / пороги й налаштування
 * сповіщень бота, яких в етапі 6 немає; тут — лише назва категорії.
 */
import { can, type Actor, type Permission } from "~/domain/permissions";

export type NotificationCategory =
  | "daily_report"
  | "critical_error"
  | "waybill_problem"
  | "delivery_delay"
  | "api_problem"
  | "low_stock"
  /** Етап 8 (заплановано): перевищення витрат — потрібні бюджети й пороги, яких в етапі 6 немає. */
  | "cost_overrun";

export type NotificationSeverity = "info" | "warning" | "critical";

/** Хто може отримати сповіщення: лише власник або також працівники (з потрібним дозволом). */
export type NotificationAudience = "owner" | "staff";

export interface Notification {
  category: NotificationCategory;
  severity: NotificationSeverity;
  /** Обов'язкова аудиторія (етап 6): "owner" — лише роль owner; "staff" — працівники й власник. */
  audience: NotificationAudience;
  /** Дозвіл, без якого одержувач сповіщення не отримує (напр. finance.view для фінансових звітів). */
  requiredPermission?: Permission;
  title: string;
  /** Текст сповіщення. НЕ МІСТИТЬ персональних даних клієнтів (імен, телефонів, адрес, email). */
  body: string;
  /** Посилання на відповідну сторінку застосунку або null. */
  link: string | null;
}

/** Фінансовий звіт (щоденний / тижневий / місячний): ЛИШЕ власнику з finance.view. */
export interface FinanceReportNotification extends Notification {
  category: "daily_report";
  audience: "owner";
  requiredPermission: "finance.view";
}

/** Категорії, що етап 6 ще не надсилає (заплановано на етап 8). */
export const PLANNED_NOTIFICATION_CATEGORIES: readonly NotificationCategory[] = ["cost_overrun"];

/**
 * Чи може актор отримати сповіщення: аудиторія owner — лише роль owner; дозвіл (якщо задано) — must have.
 * Підроблений працівник із фінансовим дозволом фінансового звіту НЕ отримує (роль staff).
 */
export function canReceiveNotification(actor: Actor, n: Pick<Notification, "audience" | "requiredPermission">): boolean {
  if (n.audience === "owner" && actor.role !== "owner") return false;
  if (n.requiredPermission && !can(actor, n.requiredPermission)) return false;
  return true;
}

/** Одержувачі сповіщення з кандидатів (прив'язані облікові записи бота) — чисте правило відбору. */
export function recipientsFor<A extends Actor>(n: Pick<Notification, "audience" | "requiredPermission">, candidates: readonly A[]): A[] {
  return candidates.filter((a) => canReceiveNotification(a, n));
}

export interface Notifier {
  readonly channel: "telegram";
  send(n: Notification): Promise<{ delivered: boolean }>;
}
