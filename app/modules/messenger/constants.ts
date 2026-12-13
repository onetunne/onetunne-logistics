/**
 * Етап 8 (S8-0): спільні переліки й межі месенджер-бота (Telegram зараз, WhatsApp — у майбутньому; docs/stage8-design.md).
 *
 * Без залежностей від сервера, бази чи React: файл імпортують схема бази (CHECK-обмеження таблиць messenger_*),
 * ядро бота, сторінки й тести. Зміна будь-якого переліку = нова міграція (CHECK у базі) + рядок у «Відхилення»
 * docs/stage8-design.md §18.
 */

/** Канал месенджера. whatsapp — лише підготовка (етап 10): адаптера немає, рядків із цим каналом не створюємо. */
export const MESSENGER_CHANNELS = ["telegram", "whatsapp"] as const;
export type MessengerChannel = (typeof MESSENGER_CHANNELS)[number];

/** Стан прив'язки облікового запису месенджера до користувача застосунку. */
export const LINK_STATUSES = ["active", "disabled", "unlinked"] as const;
export type LinkStatus = (typeof LINK_STATUSES)[number];

/**
 * Формат actor.id прив'язаного користувача: "shopify:<sub>" (робочий режим; власник із OWNER_SHOPIFY_USER_IDS теж —
 * у нього немає рядка staff_members) або демо-актор. Поточні роль і дозволи щоразу визначає resolveStoredActor
 * (bulk-operations/actor.server.ts): вимкнений працівник / знятий дозвіл діють одразу.
 */
export const LINK_ACTOR_ID_RE = /^(shopify:[A-Za-z0-9_-]{1,64}|demo-owner|demo-staff)$/;
/** Те саме правило для CHECK у базі (POSIX). */
export const LINK_ACTOR_ID_SQL = "^(shopify:[A-Za-z0-9_-]{1,64}|demo-owner|demo-staff)$";

/**
 * Адреса чату в каналі. Telegram — ідентифікатор особистого чату (ціле число, десятковий запис); демо-симулятор —
 * "sim-<роль>-<n>" (ніколи не надсилається в Telegram). Адресу НІКОЛИ не пишемо в журнали (лише SHA-256).
 */
export const ADDRESS_SQL = "^(-?[0-9]{1,20}|sim-[a-z0-9-]{1,40})$";
export const SIMULATOR_ADDRESS_PREFIX = "sim-";

/** Стан серверного підтвердження дії (одноразовий токен у кнопці, прив'язаний до чату, актора, дії й SHA-256 входу). */
export const CONFIRMATION_STATUSES = ["pending", "executing", "done", "failed", "cancelled", "expired"] as const;
export type ConfirmationStatus = (typeof CONFIRMATION_STATUSES)[number];
export const CONFIRMATION_TERMINAL_STATUSES = ["done", "failed", "cancelled", "expired"] as const satisfies readonly ConfirmationStatus[];

/** Вид запису журналу бота (одне вхідне оновлення / одна дія завдання / одне надіслане сповіщення). */
export const JOURNAL_KINDS = ["start", "command", "text", "callback", "voice", "document", "other", "job", "notification"] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

/** Результат запису журналу бота (без тексту повідомлень, персональних даних і сум). */
export const MESSENGER_OUTCOMES = [
  "ok",
  "refused",
  "forbidden",
  "not_linked",
  "invalid",
  "not_found",
  "rate_limited",
  "confirmation_required",
  "confirmed",
  "cancelled",
  "expired",
  "duplicate",
  "ignored",
  "error",
] as const;
export type MessengerOutcome = (typeof MESSENGER_OUTCOMES)[number];

/** Тип цілі дії в журналі (id — uuid нашої бази, ніколи номер накладної чи текст). */
export const JOURNAL_TARGET_TYPES = [
  "order",
  "shipment",
  "bulk_operation",
  "production_batch",
  "stock_item",
  "material",
  "confirmation",
  "link",
  "report",
  "outbox",
] as const;
export type JournalTargetType = (typeof JOURNAL_TARGET_TYPES)[number];

/**
 * Типи автоматичних сповіщень (доручення власника, п. 6; REQUIREMENTS §12 — критичні помилки / проблеми з API).
 * Кожен тип окремо вмикається / вимикається в кожному прив'язаному обліковому записі (notification_prefs).
 * Перевищення витрат (REQUIREMENTS §12) — НЕ реалізовано: немає бюджетів і порогів (етап 6, cost_overrun).
 */
export const NOTIFICATION_TYPES = [
  "new_order",
  "address_problem",
  "waybill_error",
  "delivery_delay",
  "parcel_returned",
  "low_stock",
  "production_ready",
  "refund",
  "daily_finance_report",
  "system_error",
  // 2026-12 (пріоритети власника): картка комплектації працівнику (нове оплачене замовлення — фото, товари, коробка,
  // кнопки «Взяти / Зібрано / Запаковано / Немає товару / Проблема»), зведення проблем власнику (центр «Проблеми»,
  // повтор лише при погіршенні або за інтервалом) і щоденний короткий звіт власнику (без сум).
  "picking_card",
  "problem_alert",
  "daily_ops_report",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

/** Вид рядка черги вихідних повідомлень: сповіщення або результат фонової дії / подія прив'язки. */
export const OUTBOX_KINDS = [...NOTIFICATION_TYPES, "action_result", "link_event"] as const;
export type OutboxKind = (typeof OUTBOX_KINDS)[number];

export const OUTBOX_STATUSES = ["pending", "sent", "failed", "skipped"] as const;
export type OutboxStatus = (typeof OUTBOX_STATUSES)[number];

/** Джерела подій для сповіщень (курсор із перекриттям + ключ ідемпотентності в черзі; docs/stage8-design.md §10). */
export const NOTIFICATION_SOURCES = [
  "orders",
  "issues",
  "shipments",
  "delays",
  "returns",
  "stock_alerts",
  "production",
  "refunds",
  "system",
  // 2026-12: нові оплачені замовлення для комплектації (картка працівнику) і проблеми центру контролю (власнику).
  "picking",
  "monitoring",
] as const;
export type NotificationSource = (typeof NOTIFICATION_SOURCES)[number];

/** Політика персональних даних у боті (налаштування власника telegram.personalData; §5.6). */
export const PERSONAL_DATA_MODES = ["on_request", "off"] as const;
export type PersonalDataMode = (typeof PERSONAL_DATA_MODES)[number];

/** За який день щоденний фінансовий звіт: сьогоднішній (на час надсилання) або вчорашній. */
export const DAILY_REPORT_DAYS = ["today", "yesterday"] as const;
export type DailyReportDay = (typeof DAILY_REPORT_DAYS)[number];
export const REPORT_TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
export const REPORT_TIME_SQL = "^([01][0-9]|2[0-3]):[0-5][0-9]$";

/** Назва дії / коду в журналі й підтвердженнях (латиниця, цифри, «_», «.»). */
export const ACTION_NAME_RE = /^[a-z][a-z0-9_.]{0,63}$/;
export const ACTION_NAME_SQL = "^[a-z][a-z0-9_.]{0,63}$";

/** Межі й строки (docs/stage8-design.md §5). */
export const MESSENGER_LIMITS = {
  /** Строк одноразового коду прив'язки. */
  linkCodeTtlMs: 10 * 60 * 1000,
  /** Байтів випадковості в коді (base64url → 22 символи; Telegram start-параметр ≤ 64 символів [A-Za-z0-9_-]). */
  linkCodeBytes: 16,
  /** Невдалих спроб прив'язки з одного чату за годину, після яких спроби ігноруються. */
  linkFailuresPerHour: 5,
  /** Строк серверного підтвердження дії. */
  confirmationTtlMs: 10 * 60 * 1000,
  /** Строк стану «очікую введення» (напр. новий індекс). */
  conversationStateTtlMs: 15 * 60 * 1000,
  /** Вхідних оновлень з одного чату за хвилину; понад — rate_limited без обробки. */
  inboundPerMinute: 30,
  /** Зберігання журналу бота (як журналу команд етапу 7). */
  journalRetentionDays: 180,
  /** Зберігання вмісту підтверджень після завершення (payload очищується; рядок лишається для журналу). */
  confirmationPayloadRetentionHours: 24,
  /** Зберігання надісланих / пропущених рядків черги. */
  outboxRetentionDays: 30,
  /** Повторів надсилання рядка черги. */
  outboxMaxAttempts: 5,
  /** Рядків черги за один прохід відправника. */
  outboxBatch: 25,
  /** Рядків у списку одного повідомлення (замовлення, проблеми, залишки). */
  listPageSize: 10,
} as const;
