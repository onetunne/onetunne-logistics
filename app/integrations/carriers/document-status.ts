/**
 * Стан ДОКУМЕНТА накладної: перевізник знає накладну, але про рух посилки ще не повідомив.
 *
 * У shipments.carrier_status_code зберігається як «doc:Accepted» — щоб не сплутати з числовими кодами руху. Це не статус
 * доставки й не доказ передачі посилки: людині показується словами, а «Передано перевізнику» лишається кнопкою.
 * Чистий модуль без залежностей: потрібен і серверу, і сторінкам, і боту.
 */
export const DOCUMENT_STATUS_PREFIX = "doc:";

/** Стани з документації Nova Post (GET /shipments, поле status); для кожного є текст tracking.document.<код>. */
export const DOCUMENT_STATUSES = ["draft", "readytoship", "accepted", "issued", "returned", "deleted", "utilized"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number] | "other";

/** «doc:Accepted» → "accepted", невідомий стан → "other"; код руху чи порожнє значення → null. */
export function documentStatusOf(carrierStatusCode: string | null | undefined): DocumentStatus | null {
  const code = carrierStatusCode?.trim() ?? "";
  if (!code.startsWith(DOCUMENT_STATUS_PREFIX)) return null;
  const status = code.slice(DOCUMENT_STATUS_PREFIX.length).trim().toLowerCase();
  return (DOCUMENT_STATUSES as readonly string[]).includes(status) ? (status as DocumentStatus) : "other";
}
