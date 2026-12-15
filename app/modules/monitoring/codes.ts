/**
 * Коди центру проблем, які створює й автоматично закриває детектор контролю доставки та інтеграцій
 * (modules/monitoring/detector.server.ts). Чистий модуль: його імпортують розділ «Проблеми», повторна перевірка даних
 * (вона ці коди НЕ закриває — orders/workflow.server.ts) і бот.
 */
import type { IssueCode } from "~/modules/validation/types";
import { NOVA_POST_MARKER_CODES } from "~/integrations/carriers/nova-post/tracking-codes";
import { isTrackingReturnReason, type TrackingMarker } from "~/integrations/carriers/types";

/** Умови контролю доставки, прив'язані до замовлення (fingerprint — `monitor:<код>:<замовлення>`). */
export const DELIVERY_MONITOR_CODES = [
  "MONITOR_NO_WAYBILL",
  "MONITOR_NOT_HANDED_OVER",
  "MONITOR_CUSTOMS_STUCK",
  "MONITOR_TRACKING_STALE",
  "MONITOR_DELIVERY_OVERDUE",
  "DELIVERY_REFUSED",
  "PARCEL_RETURNING",
  "PARCEL_LOST",
] as const satisfies readonly IssueCode[];
export type DeliveryMonitorCode = (typeof DELIVERY_MONITOR_CODES)[number];

/** Помилки інтеграцій (без замовлення; fingerprint — `monitor:INTEGRATION_ERROR:<інтеграція>`). */
export const INTEGRATION_MONITOR_CODES = ["INTEGRATION_ERROR"] as const satisfies readonly IssueCode[];

/** Усі коди детектора (джерело «Контроль» у розділі «Проблеми»). */
export const MONITORING_ISSUE_CODES: readonly IssueCode[] = [...DELIVERY_MONITOR_CODES, ...INTEGRATION_MONITOR_CODES];

/** Інтеграції, помилки яких відстежує детектор. */
export const MONITORED_INTEGRATIONS = ["shopify", "carrier", "telegram"] as const;
export type MonitoredIntegration = (typeof MONITORED_INTEGRATIONS)[number];

/** Пріоритети центру проблем (issues.priority). */
export const ISSUE_PRIORITIES = [0, 1, 2, 3] as const;
export type IssuePriority = (typeof ISSUE_PRIORITIES)[number];
export const ISSUE_PRIORITY_KEYS: Readonly<Record<IssuePriority, "low" | "normal" | "high" | "critical">> = {
  0: "low",
  1: "normal",
  2: "high",
  3: "critical",
};

export function isIssuePriority(value: unknown): value is IssuePriority {
  return typeof value === "number" && (ISSUE_PRIORITIES as readonly number[]).includes(value);
}

export function isMonitoringCode(code: string): boolean {
  return (MONITORING_ISSUE_CODES as readonly string[]).includes(code);
}

export type MonitoringCode = DeliveryMonitorCode | (typeof INTEGRATION_MONITOR_CODES)[number];

export function isMonitoredIntegration(value: unknown): value is MonitoredIntegration {
  return typeof value === "string" && (MONITORED_INTEGRATIONS as readonly string[]).includes(value);
}

/** Стабільний ключ відкритої проблеми контролю (issues.fingerprint): одна відкрита проблема на умову. */
export function monitorFingerprint(code: DeliveryMonitorCode, orderId: string): string {
  return `monitor:${code}:${orderId}`;
}

export function integrationFingerprint(integration: MonitoredIntegration): string {
  return `monitor:INTEGRATION_ERROR:${integration}`;
}

/** Інтеграція проблеми INTEGRATION_ERROR — з її fingerprint (назва інтеграції в params не зберігається). */
export function integrationOfFingerprint(fingerprint: string): MonitoredIntegration | null {
  const m = /^monitor:INTEGRATION_ERROR:([a-z]+)$/.exec(fingerprint);
  return m && isMonitoredIntegration(m[1]) ? m[1] : null;
}

/**
 * Інтеграція фонового завдання за його типом (помилки інтеграцій — детектор): Shopify (синхронізація замовлень,
 * товарів, колекцій, залишків), перевізник (відстеження), Telegram (відправник черги сповіщень). Інші завдання
 * (масові операції, фінанси, очищення, сам детектор) — не інтеграції: null.
 */
export function integrationOfJobType(type: string): MonitoredIntegration | null {
  if (type.startsWith("shopify.") || type.startsWith("inventory.")) return "shopify";
  if (type.startsWith("tracking.")) return "carrier";
  if (type === "messenger.outbox") return "telegram";
  return null;
}

/** Коди Nova Post з ознакою потрібного виду (одне джерело — NOVA_POST_MARKER_CODES, tracking-codes.ts). */
function novaPostMarkerCodes(pick: (marker: TrackingMarker) => boolean): readonly string[] {
  return Object.entries(NOVA_POST_MARKER_CODES)
    .filter(([, marker]) => pick(marker))
    .map(([code]) => code);
}

/**
 * Коди статусів перевізника, що означають відмову одержувача / повернення відправнику (лише перевізники з
 * документованими кодами; nova_post — ознаки повернення integrations/carriers/nova-post/tracking-codes.ts: 103 «Refusal
 * of shipment»; 102 «Returns», 131 «Return of uncleared cargo», 132 «Preparing for return»). Детектор бере відмову /
 * повернення передусім зі збережених ознак відстеження (shipments.return_reason): ці коди — запасний шлях і код для
 * тексту проблеми. Втрата — статус відстеження `lost` (підтверджена перевізником; для nova_post — код 117).
 */
export const CARRIER_REFUSAL_CODES: Readonly<Record<string, readonly string[]>> = {
  nova_post: novaPostMarkerCodes((m) => m === "refused"),
};
export const CARRIER_RETURN_CODES: Readonly<Record<string, readonly string[]>> = {
  nova_post: novaPostMarkerCodes((m) => isTrackingReturnReason(m) && m !== "refused"),
};

/** Проблеми комплектації (повідомлення працівника) — у центрі проблем мають щонайменше «Високий» пріоритет. */
export const PICKING_ALERT_CODES = ["PICKING_ITEM_MISSING", "PICKING_PROBLEM"] as const satisfies readonly IssueCode[];

/**
 * Посилка повернулась відправнику (сервіс відстеження): людина забирає її, перевіряє й приймає товар на склад, тоді
 * закриває проблему «Вирішено».
 */
export const RETURN_ALERT_CODES = ["PARCEL_RETURNED"] as const satisfies readonly IssueCode[];

/** Коди, які центр проблем дозволяє закрити кнопкою «Вирішено» (детектор, повідомлення комплектації, повернення). */
export const RESOLVABLE_ISSUE_CODES: readonly IssueCode[] = [...MONITORING_ISSUE_CODES, ...PICKING_ALERT_CODES, ...RETURN_ALERT_CODES];

export function isResolvableCode(code: string): boolean {
  return (RESOLVABLE_ISSUE_CODES as readonly string[]).includes(code);
}

/** Одиниця значення умови: години (накладна) або дні (доставка). */
export type MonitorUnit = "h" | "d";
export const MONITOR_UNITS: Readonly<Record<Exclude<MonitoringCode, "INTEGRATION_ERROR" | "DELIVERY_REFUSED" | "PARCEL_RETURNING" | "PARCEL_LOST">, MonitorUnit>> = {
  MONITOR_NO_WAYBILL: "h",
  MONITOR_NOT_HANDED_OVER: "h",
  MONITOR_CUSTOMS_STUCK: "d",
  MONITOR_TRACKING_STALE: "d",
  MONITOR_DELIVERY_OVERDUE: "d",
};

/** Одиниця значення коду (null — умова без тривалості: відмова, повернення, втрата, інтеграція). */
export function unitOfCode(code: string): MonitorUnit | null {
  return (MONITOR_UNITS as Readonly<Record<string, MonitorUnit>>)[code] ?? null;
}

/** Вікно збоїв інтеграцій (год) і кількість збоїв, з якої відкривається INTEGRATION_ERROR (рівні 2 і 3 — ×2 і ×3). */
export const INTEGRATION_WINDOW_HOURS = 6;
export const INTEGRATION_FAILURE_THRESHOLD = 3;
