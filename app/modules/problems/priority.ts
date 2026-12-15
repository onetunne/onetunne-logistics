/**
 * Пріоритет проблеми в центрі проблем — ЧИСТИЙ модуль (сторінка, бот, сповіщення, тести). Той самий розрахунок у SQL —
 * problems.server.ts (effectivePrioritySql); тест перевіряє, що вони збігаються.
 *
 *  - Контроль доставки й інтеграцій (детектор) — збережений issues.priority (рівень погіршення піднімає пріоритет).
 *  - Повідомлення комплектації (PICKING_*) — щонайменше «Високий».
 *  - Невідомий результат у перевізника, конфлікт скасування, скасування після відправлення / пакування, проблема
 *    доставки від перевізника, видалена у перевізника накладна, непідтверджена доставка, повернена посилка — «Високий»
 *    (потрібна дія людини, застосунок сам не вирішить).
 *  - Решта (перевірка даних, Shopify, склад) — за серйозністю: помилка — «Звичайний», попередження — «Низький».
 */
import { isMonitoringCode, PICKING_ALERT_CODES, type IssuePriority } from "~/modules/monitoring/codes";

export const PRIORITY_LABEL_KEYS: Readonly<Record<IssuePriority, string>> = {
  3: "problems.priority.critical",
  2: "problems.priority.high",
  1: "problems.priority.normal",
  0: "problems.priority.low",
};

/** Коди з фіксованим «Високим» пріоритетом. */
export const HIGH_PRIORITY_CODES: readonly string[] = [
  "CARRIER_RESULT_UNKNOWN",
  "CARRIER_CANCEL_UNKNOWN",
  "CARRIER_CANCEL_CONFLICT",
  "SHOPIFY_CANCELLED_AFTER_SHIPMENT",
  "ORDER_CANCELLED_AFTER_PACKING",
  "DELIVERY_PROBLEM",
  "CARRIER_SHIPMENT_DELETED",
  "DELIVERY_UNCONFIRMED",
  "PARCEL_RETURNED",
];

/** Найменший пріоритет повідомлень комплектації. */
export const PICKING_MIN_PRIORITY: IssuePriority = 2;

const PICKING: readonly string[] = PICKING_ALERT_CODES;

export function effectivePriority(issue: { code: string; severity: "error" | "warning"; priority: number }): IssuePriority {
  const stored = Math.max(0, Math.min(3, Math.trunc(issue.priority))) as IssuePriority;
  if (isMonitoringCode(issue.code)) return stored;
  if (PICKING.includes(issue.code)) return Math.max(stored, PICKING_MIN_PRIORITY) as IssuePriority;
  if (HIGH_PRIORITY_CODES.includes(issue.code)) return 2;
  return issue.severity === "error" ? 1 : 0;
}

export function isPickingCode(code: string): boolean {
  return PICKING.includes(code);
}
