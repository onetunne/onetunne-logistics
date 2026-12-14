/**
 * Етап 7 (S7-0): спільні переліки й типи командного шару (docs/stage7-design.md §5–§9).
 *
 * Без залежностей від сервера, бази чи React: файл імпортують каталог інструментів (catalog.ts), схема бази
 * (app/db/schema.ts — CHECK-обмеження таблиць етапу 7), генератор tools.json (S7-5) і тести. Зміна будь-якого переліку
 * тут = нова міграція (CHECK у базі) + рядок у «Відхилення» docs/stage7-design.md.
 */
import type { Permission } from "../../domain/permissions";

// ---------------------------------------------------------------------------------------------------------------
// Канали, види інструментів, ризик
// ---------------------------------------------------------------------------------------------------------------

/**
 * Канал, з якого прийшла команда. sidekick — етап 7 (лише читання й підготовка форм); telegram / whatsapp — наступні
 * етапи з власною прив'язкою особи й серверними токенами підтвердження (docs/stage7-design.md §11).
 */
export const COMMAND_CHANNELS = ["sidekick", "telegram", "whatsapp"] as const;
export type CommandChannel = (typeof COMMAND_CHANNELS)[number];

/**
 * data — інструмент розширення даних Sidekick (ціль admin.app.tools.data, без інтерфейсу, лише читання; виклик —
 * POST /api/sidekick/tools/:tool). action — інструмент сторінки дії (shopify.tools.register на сторінці наміру; лише
 * готує стан форми на клієнті й нічого не надсилає на сервер, крім GET).
 */
export const TOOL_KINDS = ["data", "action"] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/** read — лише читання; stage — лише підготовка стану форми на нашій сторінці (запис робить людина кнопкою). */
export const TOOL_RISKS = ["read", "stage"] as const;
export type ToolRisk = (typeof TOOL_RISKS)[number];

/**
 * Класи даних у відповіді інструмента (політика персональних даних, D2). Персональних класів (ім'я, адреса, місто,
 * індекс, телефон, email, примітки, будь-який текст покупця, номери накладних і трек-номери) у переліку НЕМАЄ — їх
 * не може повернути жоден інструмент. amounts — лише фінансові інструменти власника.
 */
export const DATA_CLASSES = [
  "counts",
  "codes",
  "order_numbers",
  "internal_ids",
  "country_codes",
  "dates",
  "product_refs",
  "batch_refs",
  "amounts",
  "help_text",
  "app_links",
] as const;
export type DataClass = (typeof DATA_CLASSES)[number];

/** Розширення Sidekick (каталоги extensions/<name>, S7-5). */
export const SIDEKICK_EXTENSIONS = { data: "ot-sidekick-data", action: "ot-sidekick-actions" } as const;

// ---------------------------------------------------------------------------------------------------------------
// Журнал команд (command_journal)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Результат виклику (рядок журналу на КОЖЕН виклик, D12):
 * ok; invalid — вхід не пройшов схему; forbidden — немає дозволу / фінанси не власнику; not_found — об'єкт не знайдено;
 * unknown_tool — назви немає в каталозі або інструмент недоступний у цьому каналі; too_large — тіло запиту > 8 КБ або
 * відповідь > бюджету; origin_denied — Origin не з дозволеного списку (до authenticate.admin); unauthenticated — токен
 * недійсний або порожній sub; method_not_allowed — не POST/OPTIONS; error — непередбачена помилка (без тексту SQL).
 */
export const JOURNAL_OUTCOMES = [
  "ok",
  "invalid",
  "forbidden",
  "not_found",
  "unknown_tool",
  "too_large",
  "origin_denied",
  "unauthenticated",
  "method_not_allowed",
  "error",
] as const;
export type JournalOutcome = (typeof JOURNAL_OUTCOMES)[number];

/** Назва інструмента в журналі, коли запитаної назви немає в каталозі (сирий текст запиту не зберігається). */
export const JOURNAL_UNKNOWN_TOOL = "unknown";

/** Роль актора в журналі й масових операціях. */
export const ACTOR_ROLES = ["owner", "staff"] as const;
export type ActorRole = (typeof ACTOR_ROLES)[number];

// ---------------------------------------------------------------------------------------------------------------
// Масові операції (bulk_operations / bulk_operation_items)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Види фонових масових операцій етапу 7 (D4). Кожен елемент — одне замовлення; виконання — наявним сервісом на
 * кожне замовлення (docs/stage7-design.md §7.2).
 */
export const BULK_KINDS = ["waybills.create", "orders.revalidate", "orders.resync", "shipments.refresh_tracking"] as const;
export type BulkKind = (typeof BULK_KINDS)[number];

/**
 * Синхронний «вид» сторінки /bulk/:kind без рядка в bulk_operations: друк документів частинами з наявними межами
 * (лист/інвойс ≤ 50, етикетки ≤ 25 замовлень на частину) — D4.
 */
export const BULK_DOCUMENTS_KIND = "documents.print" as const;
export const BULK_PAGE_KINDS = [...BULK_KINDS, BULK_DOCUMENTS_KIND] as const;
export type BulkPageKind = (typeof BULK_PAGE_KINDS)[number];

/** Документи для documents.print (ті самі, що на наявних сторінках друку й етикеток). */
export const BULK_DOCUMENTS = ["packing", "invoice", "labels"] as const;
export type BulkDocument = (typeof BULK_DOCUMENTS)[number];

/**
 * Стан операції. previewed — збережено перегляд (список готових замовлень і відбиток); queued — людина підтвердила
 * (CAS previewed → queued); running — обробник узяв (CAS queued → running); далі — кінцеві стани.
 */
export const BULK_STATUSES = [
  "previewed",
  "queued",
  "running",
  "completed",
  "completed_with_errors",
  "cancelled",
  "expired",
  "failed",
] as const;
export type BulkStatus = (typeof BULK_STATUSES)[number];

/** Не більше ОДНІЄЇ такої операції кожного виду (частковий унікальний індекс bulk_operations_one_active_per_kind_uq). */
export const BULK_ACTIVE_STATUSES = ["queued", "running"] as const satisfies readonly BulkStatus[];
export const BULK_TERMINAL_STATUSES = ["completed", "completed_with_errors", "cancelled", "expired", "failed"] as const satisfies readonly BulkStatus[];

/** Дозволені переходи (CAS за version; кожен перехід — один UPDATE … WHERE status = <з> AND version = <v>). */
export const BULK_TRANSITIONS: Readonly<Record<BulkStatus, readonly BulkStatus[]>> = {
  previewed: ["queued", "cancelled", "expired"],
  queued: ["running", "cancelled", "failed"],
  running: ["completed", "completed_with_errors", "cancelled", "failed"],
  completed: [],
  completed_with_errors: [],
  cancelled: [],
  expired: [],
  failed: [],
};

/** Стан елемента: pending → done / skipped / failed / already_exists (кінцеві; повтор після збою — лише з pending). */
export const BULK_ITEM_STATUSES = ["pending", "done", "skipped", "failed", "already_exists"] as const;
export type BulkItemStatus = (typeof BULK_ITEM_STATUSES)[number];

/** Лічильники операції (bulk_operations.counts): лише числа, без персональних даних і сум. */
export interface BulkCounts {
  /** Готові на момент перегляду (= item_count). */
  ready: number;
  /** Заблоковані на момент перегляду (не стали елементами): код причини → кількість. */
  blocked: number;
  blockedByReason: Array<{ code: string; count: number }>;
  /** Готові понад BULK_MAX_ITEMS (не увійшли; для наступної операції). */
  overflow: number;
  pending: number;
  done: number;
  skipped: number;
  failed: number;
  alreadyExists: number;
}

/**
 * Дозволи на запуск виду (перевіряються на сторінці перед переглядом і підтвердженням, а обробником — перед КОЖНОЮ
 * частиною від імені збереженого актора). Сервіс елемента повторно перевіряє власний дозвіл.
 */
export const BULK_KIND_PERMISSIONS: Readonly<Record<BulkPageKind, readonly Permission[]>> = {
  "waybills.create": ["orders.bulk", "waybills.create"],
  "orders.revalidate": ["orders.bulk", "orders.edit"],
  "orders.resync": ["orders.bulk", "orders.edit"],
  "shipments.refresh_tracking": ["orders.bulk", "waybills.create"],
  "documents.print": ["packing.perform", "orders.view"],
};

// ---------------------------------------------------------------------------------------------------------------
// Намір (intents) Sidekick
// ---------------------------------------------------------------------------------------------------------------

/** Типи намірів із фіксованого переліку Shopify, які використовує застосунок (власних типів бути не може). */
export const INTENT_TYPES = ["application/shipment", "application/packing-slip", "application/invoice"] as const;
export type IntentType = (typeof INTENT_TYPES)[number];
export const INTENT_ACTIONS = ["create", "edit"] as const;
export type IntentAction = (typeof INTENT_ACTIONS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Затримки (ot_orders_find / ot_shipments_overview; пороги — limits.ts DELAY_THRESHOLD_HOURS)
// ---------------------------------------------------------------------------------------------------------------

/**
 * waiting_waybill — оплачене / на перевірці / потребує виправлення без активної накладної довше порогу (і не виконане
 *   в Shopify: відправлене іншим застосунком не «чекає накладну» — bulk-operations/filter.server.ts);
 * waiting_handover — накладна створена, не передано перевізнику довше порогу; tracking_stale — передано, але
 * статус перевізника не оновлювався довше порогу; delivery_problem — статус замовлення «проблема доставки».
 */
export const DELAY_KINDS = ["waiting_waybill", "waiting_handover", "tracking_stale", "delivery_problem"] as const;
export type DelayKind = (typeof DELAY_KINDS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Помилки інструментів (спільна відповідь усіх каналів)
// ---------------------------------------------------------------------------------------------------------------

/** Коди помилок у тілі відповіді { error: { code, message } } (повідомлення — короткий англійський текст без деталей). */
export const TOOL_ERROR_CODES = [
  "invalid_input",
  "forbidden",
  "owner_only",
  "not_found",
  "unknown_tool",
  "too_large",
  "origin_denied",
  "unauthenticated",
  "method_not_allowed",
  "unavailable",
  "error",
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];
