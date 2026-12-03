/**
 * Етап 8 (S8-1A): типи фонових завдань бота — без залежностей (сторінка «Синхронізація Shopify» показує їхні назви з
 * клієнт-безпечного модуля; обробники — jobs.server.ts). S8-3A: завдання сповіщень і черги (notify, outbox).
 */
export const MESSENGER_JOB = {
  /** Підтверджена (або відкладена) дія бота: {confirmationId}; dedupe msgr-act:<id>. */
  action: "messenger.action",
  /** Щоденне очищення таблиць бота (ланцюжок, dedupe — назва завдання). */
  purge: "messenger.purge",
  /** S8-3A: прохід сповіщень — джерела → черга, щоденні звіти (ланцюжок кожні 2 хв, dedupe — назва завдання). */
  notify: "messenger.notify",
  /** S8-3A: відправник черги messenger_outbox (кожні 30 с, поки є рядки pending; dedupe — назва завдання). */
  outbox: "messenger.outbox",
} as const;

/** dedupeKey завдання дії бота. */
export function actionJobDedupeKey(confirmationId: string): string {
  return `msgr-act:${confirmationId}`;
}
