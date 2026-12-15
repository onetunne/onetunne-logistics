/**
 * Етап 8 (S8-3A): правила типів сповіщень бота (docs/stage8-design.md §10, §5.6) — ЧИСТИЙ модуль без бази й мережі
 * (його можуть імпортувати сторінка «Telegram», екран бота «🔔 Сповіщення», черга й відправник).
 *
 * Для кожного типу: джерело подій (курсор), аудиторія й потрібний дозвіл (те саме правило, що
 * canReceiveNotification з integrations/notifications/types.ts: аудиторія owner — лише роль owner; дозвіл — обов'язковий),
 * типове значення перемикача для ролі (поки користувач його не змінив) і чи може текст містити суми (лише типи власника).
 *
 * МАЄ: фінансові типи (повернення коштів, щоденний фінансовий звіт), критичні помилки й подія прив'язки працівника
 * (link_event) — ЛИШЕ власнику; працівник їх не отримує навіть із підробленим дозволом (перевіряється і роль, і дозвіл).
 * НІКОЛИ: персональні дані покупців у будь-якому сповіщенні (лише номери замовлень, коди країн, коди проблем, кількості;
 * суми — лише в типах власника).
 */
import { can, type Actor, type Permission, type Role } from "~/domain/permissions";
import { canReceiveNotification, type NotificationAudience } from "~/integrations/notifications/types";
import { NOTIFICATION_TYPES, type DailyReportDay, type NotificationSource, type NotificationType, type OutboxKind } from "../constants";
import type { NotificationPrefs } from "../types";

export interface NotificationTypeRule {
  type: NotificationType;
  /** Джерело подій (курсор у messenger_cursors) або "daily" — щоденний звіт за розкладом прив'язки. */
  source: NotificationSource | "daily";
  /** owner — лише роль owner; staff — працівники й власник (з потрібним дозволом). */
  audience: NotificationAudience;
  requiredPermission: Permission;
  /** Типово увімкнено для ролі (відсутній ключ у notification_prefs). */
  defaults: Readonly<Record<Role, boolean>>;
  /** Чи може текст містити суми (лише типи власника). */
  amounts: boolean;
  /** Значок у заголовку й на перемикачі. */
  icon: string;
}

const ALL_ROLES_ON: Readonly<Record<Role, boolean>> = { owner: true, staff: true };
const OWNER_ON: Readonly<Record<Role, boolean>> = { owner: true, staff: false };
const STAFF_ON: Readonly<Record<Role, boolean>> = { owner: false, staff: true };

/** Правила типів (порядок перемикачів — NOTIFICATION_TYPES). */
export const NOTIFICATION_RULES: Readonly<Record<NotificationType, NotificationTypeRule>> = {
  new_order: { type: "new_order", source: "orders", audience: "staff", requiredPermission: "orders.view", defaults: ALL_ROLES_ON, amounts: false, icon: "🆕" },
  address_problem: {
    type: "address_problem",
    source: "issues",
    audience: "staff",
    requiredPermission: "problems.view",
    defaults: ALL_ROLES_ON,
    amounts: false,
    icon: "⚠️",
  },
  waybill_error: {
    type: "waybill_error",
    source: "shipments",
    audience: "staff",
    requiredPermission: "orders.view",
    defaults: ALL_ROLES_ON,
    amounts: false,
    icon: "❌",
  },
  // Затримки (48 год без накладної, 72 год без передачі, 7 діб без руху): працівникам — типово; власнику — вимкнено, бо
  // ті самі ситуації з його порогами (країна × перевізник) приходять зведенням проблем (problem_alert) — без дублів.
  delivery_delay: {
    type: "delivery_delay",
    source: "delays",
    audience: "staff",
    requiredPermission: "orders.view",
    defaults: STAFF_ON,
    amounts: false,
    icon: "⏰",
  },
  parcel_returned: {
    type: "parcel_returned",
    source: "returns",
    audience: "staff",
    requiredPermission: "orders.view",
    defaults: ALL_ROLES_ON,
    amounts: false,
    icon: "↩️",
  },
  low_stock: {
    type: "low_stock",
    source: "stock_alerts",
    audience: "staff",
    requiredPermission: "warehouse.view",
    defaults: ALL_ROLES_ON,
    amounts: false,
    icon: "📉",
  },
  production_ready: {
    type: "production_ready",
    source: "production",
    audience: "staff",
    requiredPermission: "warehouse.view",
    defaults: ALL_ROLES_ON,
    amounts: false,
    icon: "🏭",
  },
  refund: { type: "refund", source: "refunds", audience: "owner", requiredPermission: "finance.view", defaults: OWNER_ON, amounts: true, icon: "💸" },
  daily_finance_report: {
    type: "daily_finance_report",
    source: "daily",
    audience: "owner",
    requiredPermission: "finance.view",
    defaults: OWNER_ON,
    amounts: true,
    icon: "📊",
  },
  system_error: {
    type: "system_error",
    source: "system",
    audience: "owner",
    requiredPermission: "settings.manage",
    defaults: OWNER_ON,
    amounts: false,
    icon: "🛑",
  },
  // Картка комплектації: працівникам складу (packing.perform) типово увімкнено; власнику — вимкнено (може ввімкнути).
  picking_card: {
    type: "picking_card",
    source: "picking",
    audience: "staff",
    requiredPermission: "packing.perform",
    defaults: STAFF_ON,
    amounts: false,
    icon: "📦",
  },
  // Зведення проблем центру контролю — лише власнику (повтор лише при погіршенні або за інтервалом monitoring.renotifyHours).
  problem_alert: {
    type: "problem_alert",
    source: "monitoring",
    audience: "owner",
    requiredPermission: "problems.view",
    defaults: OWNER_ON,
    amounts: false,
    icon: "🚨",
  },
  // Щоденний короткий звіт (замовлення, накладні, доставка, проблеми; без сум) — лише власнику.
  daily_ops_report: {
    type: "daily_ops_report",
    source: "daily",
    audience: "owner",
    requiredPermission: "orders.view",
    defaults: OWNER_ON,
    amounts: false,
    icon: "🗓️",
  },
};

/** Дозвіл одержувача події «працівник прив'язав Telegram» (link_event): власник, що керує працівниками. */
export const LINK_EVENT_PERMISSION: Permission = "staff.manage";

/** Тип сповіщення за джерелом подій (одне джерело — один тип). */
export function typeForSource(source: NotificationSource): NotificationType {
  const rule = NOTIFICATION_TYPES.map((t) => NOTIFICATION_RULES[t]).find((r) => r.source === source);
  if (!rule) throw new Error(`messenger: no notification type for source ${source}`);
  return rule.type;
}

export function isNotificationType(value: unknown): value is NotificationType {
  return typeof value === "string" && (NOTIFICATION_TYPES as readonly string[]).includes(value);
}

/**
 * Чи може актор отримувати тип (canReceiveNotification: аудиторія owner — лише роль owner; дозвіл обов'язковий).
 * Актор без жодного дозволу (вимкнений працівник) — ніколи.
 */
export function canReceiveType(actor: Pick<Actor, "role" | "permissions">, type: NotificationType): boolean {
  if (actor.permissions.size === 0) return false;
  const rule = NOTIFICATION_RULES[type];
  return canReceiveNotification(actor as Actor, { audience: rule.audience, requiredPermission: rule.requiredPermission });
}

/** Чи може актор отримати вид рядка черги: тип сповіщення — за правилом; link_event — власник зі staff.manage. */
export function canReceiveKind(actor: Pick<Actor, "role" | "permissions">, kind: OutboxKind): boolean {
  if (actor.permissions.size === 0) return false;
  if (kind === "link_event") return actor.role === "owner" && can(actor as Actor, LINK_EVENT_PERMISSION);
  if (kind === "action_result") return true;
  return canReceiveType(actor, kind);
}

/** Типи, які актор бачить у налаштуваннях (і може отримувати), у порядку NOTIFICATION_TYPES. */
export function visibleNotificationTypes(actor: Pick<Actor, "role" | "permissions">): NotificationType[] {
  return NOTIFICATION_TYPES.filter((t) => canReceiveType(actor, t));
}

/** Типове значення перемикача для ролі. */
export function defaultEnabled(type: NotificationType, role: Role): boolean {
  return NOTIFICATION_RULES[type].defaults[role];
}

/**
 * Перемикач прив'язки: явне значення, інакше типове для ролі. «🆕 Нове замовлення» поступається картці комплектації:
 * хто отримує картку (типово — працівник складу), той типово НЕ отримує ще й окреме «Нове замовлення» про те саме
 * замовлення — одне повідомлення на замовлення. Явний вибір прив'язки завжди переважає (можна ввімкнути обидва).
 */
export function prefEnabled(prefs: NotificationPrefs, actor: Pick<Actor, "role" | "permissions">, type: NotificationType): boolean {
  const explicit = prefs.enabled[type];
  if (explicit !== undefined) return explicit;
  if (type === "new_order" && newOrderReplacedByPicking(prefs, actor)) return false;
  return defaultEnabled(type, actor.role);
}

/**
 * «🆕 Нове замовлення» цій прив'язці замінено карткою комплектації (типове правило: картки доступні й увімкнені, явного
 * вибору «Нових замовлень» немає). Відправник пропускає такі рядки з кодом «superseded» (зокрема поставлені в чергу
 * старою версією застосунку, яка цього правила не знає), черга — замінює їх, щойно надходить картка того самого
 * замовлення (enqueue.server.ts).
 */
export function newOrderReplacedByPicking(prefs: NotificationPrefs, actor: Pick<Actor, "role" | "permissions">): boolean {
  return prefs.enabled.new_order === undefined && canReceiveType(actor, "picking_card") && prefEnabled(prefs, actor, "picking_card");
}

export interface EffectivePrefs {
  /** Тип → увімкнено (налаштування прив'язки поверх типових значень ролі; недоступний актору тип — завжди false). */
  enabled: Record<NotificationType, boolean>;
  /** Типи, доступні актору (перемикачі). */
  visible: NotificationType[];
  dailyReportTime: string;
  dailyReportDay: DailyReportDay;
}

/** Діючі налаштування: значення прив'язки поверх типових значень ролі (prefEnabled); недоступні типи вимкнено. */
export function effectivePrefs(prefs: NotificationPrefs, actor: Pick<Actor, "role" | "permissions">): EffectivePrefs {
  const visible = visibleNotificationTypes(actor);
  const enabled = Object.fromEntries(
    NOTIFICATION_TYPES.map((t) => [t, visible.includes(t) && prefEnabled(prefs, actor, t)]),
  ) as Record<NotificationType, boolean>;
  return { enabled, visible, dailyReportTime: prefs.dailyReportTime, dailyReportDay: prefs.dailyReportDay };
}

/** Чи отримує прив'язка тип зараз (доступ актора + перемикач). */
export function typeEnabledFor(prefs: NotificationPrefs, actor: Pick<Actor, "role" | "permissions">, type: NotificationType): boolean {
  return canReceiveType(actor, type) && prefEnabled(prefs, actor, type);
}

/** Готові варіанти часу щоденного звіту (кнопки бота й сторінки). */
export const REPORT_TIME_PRESETS = ["08:00", "12:00", "18:00", "20:00", "21:00", "22:00"] as const;

/** Тихі години (Київ): сповіщення без звуку з 22:00 до 08:00. */
export const QUIET_HOURS = { from: 22, to: 8 } as const;
