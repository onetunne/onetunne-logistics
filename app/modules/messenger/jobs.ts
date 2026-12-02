/**
 * Етап 8 (S8-1A): типи фонових завдань бота — без залежностей (сторінка «Синхронізація Shopify» показує їхні назви з
 * клієнт-безпечного модуля; обробники — jobs.server.ts). S8-3 додає сюди завдання сповіщень і черги.
 */
export const MESSENGER_JOB = {
  /** Підтверджена (або відкладена) дія бота: {confirmationId}; dedupe msgr-act:<id>. */
  action: "messenger.action",
  /** Щоденне очищення таблиць бота (ланцюжок, dedupe — назва завдання). */
  purge: "messenger.purge",
} as const;

/** dedupeKey завдання дії бота. */
export function actionJobDedupeKey(confirmationId: string): string {
  return `msgr-act:${confirmationId}`;
}
