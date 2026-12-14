/**
 * Фонові завдання контролю доставки (без залежностей: сторінка «Синхронізація Shopify» показує їхні назви з
 * клієнт-безпечного модуля; обробники — jobs.server.ts).
 */
export const MONITORING_JOB = {
  /** Прохід детектора проблем (ланцюжок кожні 10 хв; dedupe — назва завдання). */
  detect: "monitoring.detect",
} as const;

/** Інтервал проходу детектора. */
export const MONITORING_DETECT_INTERVAL_MS = 10 * 60 * 1000;
/** Перший прохід після старту сервера (якщо в черзі ще немає запланованого). */
export const MONITORING_DETECT_FIRST_DELAY_MS = 3 * 60 * 1000;
