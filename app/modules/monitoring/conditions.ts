/**
 * Рівні й пріоритети умов контролю — ЧИСТИЙ модуль (детектор, центр проблем, бот, тести).
 *
 * Рівень погіршення: 1 — поріг перевищено, 2 — удвічі, 3 — утричі й більше (0 — умова не виконується).
 * Пріоритет: базовий для коду (втрата посилки й помилка інтеграції — «Критично», відмова й повернення — «Високий»,
 * решта контролю — «Звичайний»), піднятий на (рівень − 1), не вище «Критично».
 */
import type { IssuePriority, MonitoringCode } from "./codes";

export const MONITOR_MAX_LEVEL = 3;

export const MONITOR_BASE_PRIORITY: Readonly<Record<MonitoringCode, IssuePriority>> = {
  MONITOR_NO_WAYBILL: 1,
  MONITOR_NOT_HANDED_OVER: 1,
  MONITOR_CUSTOMS_STUCK: 1,
  MONITOR_TRACKING_STALE: 1,
  MONITOR_DELIVERY_OVERDUE: 1,
  DELIVERY_REFUSED: 2,
  PARCEL_RETURNING: 2,
  PARCEL_LOST: 3,
  INTEGRATION_ERROR: 3,
};

/** Рівень за значенням і порогом (однакові одиниці; поріг ≤ 0 — умова не застосовується). */
export function levelFor(value: number, threshold: number): 0 | 1 | 2 | 3 {
  if (!(threshold > 0) || !Number.isFinite(value)) return 0;
  if (value >= 3 * threshold) return 3;
  if (value >= 2 * threshold) return 2;
  if (value >= threshold) return 1;
  return 0;
}

export function clampPriority(value: number): IssuePriority {
  return Math.max(0, Math.min(3, Math.trunc(value))) as IssuePriority;
}

/** Пріоритет проблеми контролю за кодом і рівнем. */
export function priorityFor(code: MonitoringCode, level: number): IssuePriority {
  return clampPriority(MONITOR_BASE_PRIORITY[code] + Math.max(0, level - 1));
}

/** Серйозність (issues.severity) проблеми контролю: базовий пріоритет ≥ «Високий» — помилка, інакше попередження. */
export function severityFor(code: MonitoringCode): "error" | "warning" {
  return MONITOR_BASE_PRIORITY[code] >= 2 ? "error" : "warning";
}

/** Значення умови для показу: повні години / дні (вниз). */
export function wholeUnits(ms: number, unitMs: number): number {
  return Math.max(0, Math.floor(ms / unitMs));
}
