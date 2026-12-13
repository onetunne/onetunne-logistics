/**
 * Коди центру проблем, які створює й автоматично закриває детектор контролю доставки та інтеграцій
 * (modules/monitoring/detector.server.ts). Чистий модуль: його імпортують розділ «Проблеми», повторна перевірка даних
 * (вона ці коди НЕ закриває — orders/workflow.server.ts) і бот.
 */
import type { IssueCode } from "~/modules/validation/types";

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
