/**
 * Резервна копія бази (лише власник): формат файлу й межі. Чистий модуль (без бази й Node API) — його читають і сервер, і
 * сторінка (межа розміру, слово підтвердження).
 *
 * Файл `onetunne-backup-YYYYMMDD-HHMM.jsonl.gz` (час — Київ) — gzip тексту JSON Lines, кожен рядок завершується "\n":
 *   1) заголовок — об'єкт `{"format":"ot-backup","version":1,"createdAt","appCommit","migration":{idx,tag,hash},
 *      "tables":[{name,columns}],"sequences":[{table,column,next}]}`; таблиці — у порядку зовнішніх ключів (батьківські
 *      першими), колонки — у порядку таблиці;
 *   2) для кожної таблиці: керівний рядок `["table","<назва>"]`, далі рядки таблиці — кожен РІВНО текст
 *      `row_to_json(t)::text` з PostgreSQL (сесія в UTC), упорядковані за первинним ключем (текстові колонки — COLLATE "C");
 *      значення jsonb, що є JSON null (а не SQL NULL), позначено ключем `"$jsonnull":["колонка",…]` в кінці об'єкта;
 *   3) підсумок `["end",{"tables":[{name,rows,sha256}],"rows":N}]` — кількість і SHA-256 рядків кожної таблиці (байти
 *      UTF-8 кожного рядка разом із "\n").
 * Рядок таблиці завжди починається з «{», керівний — з «[»: розбір без двозначностей. Значення ніколи не проходять через
 * числа JavaScript: рядок формує PostgreSQL (row_to_json), відновлення — json_populate_record у PostgreSQL.
 * У копію НЕ входять: shopify_sessions (офлайн-ключі доступу Shopify — секрет) і app_leases (оренда обробника завдань).
 * Схеми ot_archive_* і drizzle — не public, теж ні.
 */
import { z } from "zod";
import { BUSINESS_TIME_ZONE } from "~/lib/format";

export const BACKUP_FORMAT = "ot-backup";
export const BACKUP_VERSION = 1;
export const BACKUP_CONTENT_TYPE = "application/gzip";

/** Таблиці схеми public, яких у копії немає (і які відновлення не очищає). */
export const BACKUP_EXCLUDED_TABLES: readonly string[] = ["shopify_sessions", "app_leases"];

/**
 * Найбільший файл для перевірки / відновлення (стиснутий, байти). Безкоштовна база Render — до 1 ГБ, а стиснута копія
 * зазвичай у 5–10 разів менша за саму базу; 100 МБ — із запасом для будь-якої бази цього тарифу. Файл спершу зберігається
 * на диск сервера (не в пам'ять), тож межа захищає й диск екземпляра.
 */
export const BACKUP_MAX_UPLOAD_BYTES = 100 * 1024 * 1024;
/** Найбільший розпакований обсяг (захист від «gzip-бомби»): 2 ГіБ тексту — удвічі більше за базу 1 ГБ. */
export const BACKUP_MAX_DECOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
/** Найдовший рядок (один рядок таблиці). Найбільші рядки демо — знімки звітів, ≈ 50 КБ. */
export const BACKUP_MAX_LINE_BYTES = 32 * 1024 * 1024;
/** Нагадування «зробіть нову копію», якщо останнє завантаження старше за стільки днів (або копії ще не було). */
export const BACKUP_REMIND_AFTER_DAYS = 7;
/** Ключ позначки «значення jsonb — JSON null» у рядку таблиці (колонки з таким іменем у схемі неможливі). */
export const BACKUP_JSON_NULL_KEY = "$jsonnull";

/** Слово, яке власник вводить для підтвердження відновлення (мова сторінки). */
export const RESTORE_CONFIRM_WORDS = { uk: "ВІДНОВИТИ", en: "RESTORE" } as const;

/**
 * Підтвердження відновлення: «ВІДНОВИТИ» або «RESTORE» без урахування регістру й пробілів довкола. Латинська «I» замість
 * української «І» (часта підміна розкладки) теж приймається.
 */
export function isRestoreConfirmation(value: string | null | undefined): boolean {
  if (typeof value !== "string") return false;
  const v = value.normalize("NFC").trim().toLocaleUpperCase("uk-UA");
  return v === RESTORE_CONFIRM_WORDS.en || v.replace(/I/g, "І") === RESTORE_CONFIRM_WORDS.uk;
}

const KYIV_PARTS = new Intl.DateTimeFormat("en-US", {
  timeZone: BUSINESS_TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Назва файлу копії: `onetunne-backup-YYYYMMDD-HHMM.jsonl.gz`, дата й час — за Києвом. */
export function backupFileName(at: Date): string {
  const parts = KYIV_PARTS.formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? "00";
  const hour = get("hour") === "24" ? "00" : get("hour");
  return `onetunne-backup-${get("year")}${get("month")}${get("day")}-${hour}${get("minute")}.jsonl.gz`;
}

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/);

export const backupHeaderSchema = z
  .object({
    format: z.literal(BACKUP_FORMAT),
    version: z.literal(BACKUP_VERSION),
    createdAt: z
      .string()
      .max(40)
      .refine((s) => !Number.isNaN(Date.parse(s))),
    appCommit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/)
      .nullable(),
    migration: z.object({ idx: z.number().int().min(0), tag: z.string().min(1).max(200), hash: sha256Hex }).strict(),
    tables: z
      .array(z.object({ name: identifier, columns: z.array(identifier).min(1).max(1600) }).strict())
      .min(1)
      .max(1000),
    sequences: z
      .array(z.object({ table: identifier, column: identifier, next: z.string().regex(/^-?\d{1,20}$/) }).strict())
      .max(1000),
  })
  .strict();
export type BackupHeader = z.infer<typeof backupHeaderSchema>;

export const backupFooterSchema = z
  .object({
    tables: z.array(z.object({ name: identifier, rows: z.number().int().min(0), sha256: sha256Hex }).strict()).max(1000),
    rows: z.number().int().min(0),
  })
  .strict();
export type BackupFooter = z.infer<typeof backupFooterSchema>;

/** Керівні рядки (після заголовка): початок таблиці й підсумок. */
export const CONTROL_TABLE = "table";
export const CONTROL_END = "end";

/** Причини, з яких файл не прийнято (ключі i18n `backup.problem.<код>`). */
export const BACKUP_PROBLEMS = [
  "empty",
  "not_gzip",
  "corrupted",
  "truncated",
  "too_large",
  "line_too_long",
  "not_backup",
  "unsupported_version",
  "bad_header",
  "bad_structure",
  "count_mismatch",
  "checksum_mismatch",
  "trailing_data",
] as const;
export type BackupProblem = (typeof BACKUP_PROBLEMS)[number];

/** Чому відновлення недоступне (ключі i18n `backup.refusal.<код>`), окрім пошкодженого файлу. */
export const RESTORE_REFUSALS = ["not_empty", "migration", "schema", "shop", "confirmation", "busy", "locked", "mismatch"] as const;
export type RestoreRefusal = (typeof RESTORE_REFUSALS)[number];

/** Групи даних для пояснення «база не порожня» (ключі i18n `backup.group.<група>`). */
export const BACKUP_DATA_GROUPS = ["orders", "shipments", "warehouse", "finance", "settings", "telegram", "history", "problems", "other"] as const;
export type BackupDataGroup = (typeof BACKUP_DATA_GROUPS)[number];
