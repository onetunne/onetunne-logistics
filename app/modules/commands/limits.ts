/**
 * Етап 7 (S7-0): ліміти Shopify Sidekick (офіційні) і власні бюджети застосунку (docs/stage7-design.md §2).
 * Без залежностей: імпортують каталог, генератор tools.json, сторінки й тести.
 */

/**
 * Офіційні ліміти Shopify (https://shopify.dev/docs/apps/build/sidekick.md — таблиця Limits;
 * build-app-data.md, build-app-actions.md, sidekick-api.md, admin-extensions/latest.md, id-tokens.md; прочитано 02.12.2026).
 */
export const SIDEKICK_LIMITS = {
  /** Інструментів на застосунок — спільно для розширень даних і дій. */
  maxTools: 20,
  /** Намірів (intents) на застосунок. */
  maxIntents: 5,
  toolNameMaxChars: 64,
  toolDescriptionMaxChars: 512,
  /** Час відповіді: дані — 1 с, дії — 3 с («consistently exceed … may be skipped»). */
  dataResponseMs: 1_000,
  actionResponseMs: 3_000,
  /** Розмір відповіді: 4 000 токенів (≈ 16 000 символів; більша відповідь відхиляється). */
  responseMaxTokens: 4_000,
  responseApproxChars: 16_000,
  extensionDescriptionMaxTokens: 256,
  extensionsSummaryMaxTokens: 256,
  instructionsMaxTokens: 2_048,
  /** «Query string: 500 characters» (контекст не пояснено — вважаємо межею адреси наміру). */
  queryStringMaxChars: 500,
  appsPerUser: 20,
  /** Скомпільований пакет UI-розширення (стиснений). */
  uiExtensionBundleMaxBytes: 64 * 1024,
  /** Токен сесії (ID token) дійсний 1 хвилину. */
  idTokenLifetimeMs: 60_000,
  /** Повідомлення Launch API (кнопка «Запитати Sidekick»). */
  launchMessageMaxChars: 5_500,
  /** Мінімальні версії Shopify CLI: розширення даних / шаблон дії. */
  cliMinVersion: "3.90.0",
  cliActionMinVersion: "3.94.0",
} as const;

/**
 * Власні (суворіші) бюджети: токенізатор невідомий, кирилиця дорожча — тому відповідь ≤ 8 000 символів переважно з
 * кодів і чисел; p95 серверного часу інструмента даних ≤ 700 мс; адреса наміру ≤ 500 символів (передаємо фільтр, а не
 * список id).
 */
export const SIDEKICK_BUDGETS = {
  responseMaxChars: 8_000,
  dataToolP95Ms: 700,
  intentUrlMaxChars: 500,
  extensionsSummaryMaxChars: 700,
  instructionsMaxChars: 5_500,
  /** Тіло POST /api/sidekick/tools/:tool (більше → 413, журнал too_large). */
  requestBodyMaxBytes: 8 * 1024,
  /** Стеля бюджету SQL-запитів одного інструмента (каталог задає менший бюджет для кожного). */
  queryBudgetCeiling: 80,
} as const;

/** Назва інструмента Sidekick: літери a–z, цифри, «_», починається з літери (довжина — SIDEKICK_LIMITS.toolNameMaxChars). */
export const TOOL_NAME_RE = /^[a-z][a-z0-9_]*$/;

// ---------------------------------------------------------------------------------------------------------------
// Масові операції (D4)
// ---------------------------------------------------------------------------------------------------------------

/** Найбільше замовлень в одній операції (готові понад межу — у лічильнику overflow, наступною операцією). */
export const BULK_MAX_ITEMS = 500;
/** Перегляд дійсний 15 хвилин (expires_at = created_at + PREVIEW_TTL_MS); підтвердження після — відмова, новий перегляд. */
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
/** Елементів за одну частину фонового завдання. */
export const BULK_CHUNK_SIZE = 20;
/** Частина не починає новий елемент після цього часу від старту (решта — наступним завданням). */
export const BULK_CHUNK_DEADLINE_MS = 20_000;
/** Демо (без обробника черги, D6): кожен запит прогресу обробляє не більше стількох елементів. */
export const DEMO_PUMP_MAX_ITEMS = 5;
/** Номерів замовлень у фільтрі (намір, посилання, підготовчий інструмент). */
export const BULK_FILTER_MAX_ORDER_NUMBERS = 20;
/** Виключених людиною номерів на сторінці масової операції (підготовчий інструмент ot_bulk_stage_filter). */
export const BULK_MAX_EXCLUDED = 50;

/** Частини друку documents.print — наявні межі сторінок друку (MAX_PRINT_ORDERS / MAX_LABEL_ORDERS, packing/constants.ts). */
export const DOCUMENT_PART_SIZE = { packing: 50, invoice: 50, labels: 25 } as const;

// ---------------------------------------------------------------------------------------------------------------
// Журнал і зберігання
// ---------------------------------------------------------------------------------------------------------------

/** Рядки command_journal старші за 180 днів видаляє щоденне завдання (D5). */
export const JOURNAL_RETENTION_DAYS = 180;
/** Кінцеві масові операції (з елементами) старші за 180 днів видаляє те саме завдання. */
export const BULK_RETENTION_DAYS = 180;

// ---------------------------------------------------------------------------------------------------------------
// Затримки (типові пороги; власник може попросити інші — тоді рядок у «Відхилення»)
// ---------------------------------------------------------------------------------------------------------------

export const DELAY_THRESHOLD_HOURS = {
  /** Оплачене без активної накладної (від placed_at). */
  waiting_waybill: 48,
  /** Накладна створена, не передано перевізнику (від shipments.created_at). */
  waiting_handover: 72,
  /** Передано, статус перевізника не змінювався (від shipments.carrier_status_at або handed_over_at). */
  tracking_stale: 168,
} as const;

// ---------------------------------------------------------------------------------------------------------------
// Розміри списків у відповідях (разом із SIDEKICK_BUDGETS.responseMaxChars; найгірший випадок перевіряє S7-1)
// ---------------------------------------------------------------------------------------------------------------

export const RESPONSE_LIST_LIMITS = {
  orders: 20,
  /** Кодів проблем у рядку списку замовлень. */
  orderRowProblemCodes: 3,
  orderItems: 15,
  orderProblems: 15,
  problemGroups: 20,
  /** Прикладів номерів у групі проблем / причині блокування. */
  groupSamples: 3,
  sampleOrderNumbers: 10,
  reasonGroups: 20,
  stockItems: 20,
  stockMatches: 10,
  batches: 20,
  batchLines: 20,
  recommendations: 20,
  financeRows: 10,
  financePartners: 30,
  helpArticles: 5,
  links: 4,
} as const;

/** Назви товарів/варіантів/партій у відповідях обрізаються до стількох символів (з «…»). */
export const RESPONSE_TITLE_MAX_CHARS = 80;
