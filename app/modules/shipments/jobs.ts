/**
 * Фонові завдання накладних (без залежностей — назви можна показати на сторінці «Синхронізація Shopify»; обробники —
 * stuck-creating.server.ts).
 */
export const SHIPMENTS_JOB = {
  /** Звірка «завислих» записів «Створюється» (ланцюжок кожні 5 хв; dedupe — назва завдання). */
  reconcileStuck: "shipments.reconcile_stuck",
} as const;

/** Запис creating, не змінений стільки часу, — «завислий» (живий запит до перевізника обмежено 15 с). */
export const STUCK_CREATING_MS = 10 * 60 * 1000;
/** Інтервал перевірки. */
export const STUCK_CREATING_INTERVAL_MS = 5 * 60 * 1000;
/** Перша перевірка після того, як обробник став лідером. */
export const STUCK_CREATING_FIRST_DELAY_MS = 2 * 60 * 1000;
/** Найбільше записів за прохід (кожна звірка — до 15 с запиту до перевізника). */
export const STUCK_CREATING_BATCH = 10;
