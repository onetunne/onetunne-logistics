/**
 * Етап 6, WP5: ліміти імпорту рахунків перевізника (docs/stage6-design.md §7.3, §20.5). Одне місце для сервера,
 * Worker-а (передаються в workerData), сторінки (FinanceFileInput maxBytes) і тестів.
 */

/** Розмір файлу / вставленого тексту: 10 МБ (§7.3). */
export const IMPORT_MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Запас на поля форми й межі multipart понад сам файл. */
export const IMPORT_MULTIPART_OVERHEAD_BYTES = 256 * 1024;
/** Захист ZIP (XLSX): записів, фактичних байтів на запис і разом (§7.3). */
export const ZIP_MAX_ENTRIES = 200;
export const ZIP_MAX_ENTRY_BYTES = 10 * 1024 * 1024;
export const ZIP_MAX_TOTAL_BYTES = 30 * 1024 * 1024;
/** Порція стиснених байтів на один крок розпакування (≤ ~1 МБ виходу за крок) — цикл подій не блокується. */
export const ZIP_GUARD_CHUNK_BYTES = 1024;
/** Розбір: рядків, колонок, символів у клітинці; CSV — max_record_size (§7.3). */
export const IMPORT_MAX_ROWS = 50_000;
export const IMPORT_MAX_COLUMNS = 200;
export const IMPORT_MAX_CELL_CHARS = 1_000;
export const CSV_MAX_RECORD_SIZE = 100_000;
/** Worker: жорсткий тайм-аут і ліміт купи (§7.3). */
export const WORKER_TIMEOUT_MS = 15_000;
export const WORKER_MAX_OLD_GENERATION_MB = 256;
/** Пошук заголовка — перші 30 рядків аркуша (§7.3). */
export const HEADER_SCAN_ROWS = 30;
/** Крок 3: перші 50 рядків зі статусами. */
export const PREVIEW_ROWS = 50;
/** Назва послуги в рядку рахунку (CHECK ≤ 200). */
export const SERVICE_NAME_MAX = 200;
