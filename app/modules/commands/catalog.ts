/**
 * Етап 7 (S7-0): каталог команд — ЄДИНЕ джерело інструментів Sidekick (і, з етапу 8, Telegram) та намірів (intents).
 * Контракт: docs/stage7-design.md §5 (інструменти), §6 (наміри), §8 (персональні дані).
 *
 * Тут лише ОПИСИ (zod 4 схеми входу/виходу з .strict(), опис англійською, канали, дозвіл, ризик, класи даних, бюджет
 * запитів, сервіси-джерела) — жодної реалізації й жодних імпортів сервера/бази/React (файл імпортують тести, генератор
 * tools.json S7-5 і клієнтські сторінки). Виконання — modules/commands/dispatch.server.ts (S7-1) через наявні сервіси.
 *
 * Правила (перевіряє tests/stage7/catalog-limits.test.ts):
 * - ≤ 20 інструментів разом (дані + дії), ≤ 5 намірів; назва ≤ 64 /^[a-z][a-z0-9_]*$/; опис ≤ 512, ASCII англійською;
 * - інструменти даних — risk "read", інструменти дій — risk "stage" (лише готують стан форми, запис — кнопкою людини);
 * - схеми виходу суворі (.strict()), без ключів, схожих на персональні дані (PII_KEY_RE етапу 6), крім поля `name`
 *   посилання-ресурсу (resourceLinkSchema — фіксований англійський підпис, не ім'я людини);
 * - схеми значень намірів не мають обов'язкових полів (Shopify відхиляє `required`);
 * - фінанси — лише власник (ownerOnly + finance.view; сервер спершу requireFinance).
 */
import { z } from "zod";
import {
  COMPONENT_REASONS,
  COMPONENT_STATES,
  ORDER_COMPONENTS,
  ORDER_FINANCE_STATES,
  PROFIT_LABELS,
  PROFIT_STATES,
} from "../../domain/finance";
import { ORDER_STATUSES } from "../../domain/order-status";
import { PERMISSIONS, type Permission } from "../../domain/permissions";
import { BULK_FILTER_MAX_ORDER_NUMBERS, BULK_MAX_EXCLUDED, RESPONSE_LIST_LIMITS as L, RESPONSE_TITLE_MAX_CHARS, SIDEKICK_BUDGETS } from "./limits";
import {
  ACTOR_ROLES,
  BULK_DOCUMENTS,
  BULK_KINDS,
  BULK_PAGE_KINDS,
  BULK_STATUSES,
  DELAY_KINDS,
  INTENT_TYPES,
  TOOL_ERROR_CODES,
  type CommandChannel,
  type DataClass,
  type IntentAction,
  type IntentType,
  type ToolKind,
  type ToolRisk,
} from "./types";

// ---------------------------------------------------------------------------------------------------------------
// Копії переліків інших модулів (ті модулі тягнуть сервер/базу; рівність перевіряє catalog-limits.test.ts)
// ---------------------------------------------------------------------------------------------------------------

/** = PROBLEM_CATEGORIES (modules/problems/categories.ts). */
export const PROBLEM_CATEGORY_CODES = ["address", "phone", "contact", "customs", "carrier", "shopify", "delivery", "warehouse", "other"] as const;
/** = PROBLEM_SOURCES (modules/problems/categories.ts). */
export const PROBLEM_SOURCE_CODES = ["validation", "carrier", "shopify", "tracking", "warehouse"] as const;
/** = QUEUE_TABS (modules/packing/queue-filters.ts). */
export const PACKING_QUEUE_TAB_CODES = ["queue", "waybill_created", "awaiting_picking", "packed", "needs_waybill"] as const;
/** = PACKING_STATUSES (db/schema.ts). */
export const PACKING_STATUS_CODES = ["queued", "in_progress", "packed", "cancelled"] as const;
/** = PRODUCTION_BATCH_STATUSES (db/schema.ts). */
export const PRODUCTION_BATCH_STATUS_CODES = ["planned", "in_production", "partially_received", "received", "closed", "cancelled"] as const;
/** = STOCK_LEVEL_STATUSES (modules/inventory/alerts.ts). */
export const STOCK_LEVEL_CODES = ["ok", "low", "out", "oversold", "negative"] as const;
/** = STOCK_ALERT_KINDS (db/schema.ts). */
export const STOCK_ALERT_CODES = ["low_stock", "out_of_stock", "negative_on_hand", "oversold"] as const;
/** = STOCK_TRACKING_STATES (modules/warehouse/constants.ts). */
export const STOCK_TRACKING_CODES = ["opened", "not_opened", "untracked"] as const;
/** = PACKAGING_MATERIAL_KINDS / MATERIAL_UNITS (db/schema.ts). */
export const MATERIAL_KIND_CODES = ["box", "mailer", "sticker", "instruction", "card", "bolt", "filler", "tape", "other"] as const;
export const MATERIAL_UNIT_CODES = ["pcs", "m", "kg"] as const;
/** = shipment_status (db/schema.ts shipmentStatusEnum). */
export const SHIPMENT_STATUS_CODES = ["creating", "created", "unknown", "failed", "cancelled"] as const;
/** = PERIOD_PRESETS без "custom" (lib/periods.ts). */
export const FINANCE_PERIOD_PRESETS = ["today", "yesterday", "last7", "last30", "thisMonth", "lastMonth", "thisYear", "lastYear"] as const;
/** = STATS_PERIODS (modules/production/stats.ts). */
export const PRODUCTION_STATS_PERIODS = ["30", "90", "365"] as const;
/** Пріоритет відправлення (ORDER_PRIORITIES: 0/1/2). */
export const PRIORITY_CODES = ["normal", "high", "urgent"] as const;

/** Групи відправлень ot_shipments_overview (docs/stage7-design.md §5.5). */
export const SHIPMENT_GROUPS = [
  "creating",
  "needs_review",
  "awaiting_handover",
  "handover_delayed",
  "in_transit",
  "tracking_stale",
  "delivery_problem",
  "carrier_deleted",
  "delivered_7d",
] as const;

/** Форми з попереднім заповненням (ot_form_link); підтвердження — наявний потік preview → confirmed на сторінці. */
export const FORM_KINDS = ["receive_stock", "mark_defective", "stock_count", "material_receive", "production_batch", "production_receipt"] as const;

/** Теми довідки ONE TUNNE (база знань, S7-1). */
export const HELP_TOPICS = ["waybills", "orders", "problems", "warehouse", "production", "packing", "finance", "sidekick", "shopify", "settings"] as const;

/** Дії, які готує ot_shipment_stage_action (кнопку підтвердження натискає людина). */
export const SHIPMENT_STAGE_ACTIONS = ["cancel", "reissue", "reconcile", "refresh_tracking"] as const;

// ---------------------------------------------------------------------------------------------------------------
// Спільні схеми
// ---------------------------------------------------------------------------------------------------------------

const nonneg = z.number().int().min(0);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");
const isoDateTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/, "ISO 8601 UTC");
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "uuid");
/** Код (проблеми, причини, результату): латиниця, цифри, «_», «.», без пробілів і тексту людини. */
const code = z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,79}$/);
const problemCode = z.string().regex(/^[A-Z][A-Z0-9_]{2,63}$/);
/** Десятковий рядок суми / відсотка зі служб фінансів (без перерахунку; відсутнє — null у схемі поля). */
const decimal = z.string().regex(/^-?\d+(\.\d+)?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
/** Назва товару/варіанта/партії (дані магазину, не покупця); проєкція обрізає до RESPONSE_TITLE_MAX_CHARS. */
const title = z.string().max(RESPONSE_TITLE_MAX_CHARS);

/** Номер замовлення, як його показує магазин: "#1850" або "1850" (нормалізація — normalizeOrderNumber). */
export const orderNumberInput = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^#?[A-Za-z0-9-]+$/, "invalid order number")
  .describe('Order number as the shop shows it, e.g. "#1850" (a bare "1850" is accepted).');
const orderNumberOut = z.string().regex(/^#?[A-Za-z0-9-]{1,32}$/);

/** "1850" → "#1850"; інші форми без змін (те саме правило, що в modules/assistant і finance-reports). */
export function normalizeOrderNumber(value: string): string {
  const v = value.trim();
  return /^\d+$/.test(v) ? `#${v}` : v;
}

const countryInput = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{2}$/, "ISO 3166-1 alpha-2")
  .toUpperCase()
  .describe("Destination country, ISO 3166-1 alpha-2, e.g. DE.");
const countryOut = z.string().regex(/^[A-Z]{2}$/);
const skuInput = z.string().trim().min(1).max(100).describe("Exact SKU.");
const barcodeInput = z.string().trim().min(1).max(64).describe("Exact barcode (EAN/UPC or internal).");
const batchNumberInput = z
  .string()
  .trim()
  .regex(/^[Pp][Bb]-\d{4}-\d{4,9}$/, "invalid batch number")
  .toUpperCase()
  .describe('Production batch number, e.g. "PB-2026-0001".');

/*
 * Посилання у відповідях інструментів даних — масив `results` (форма документації Shopify build-app-data.md, розділи
 * «Data output with resource links» і «Data output with embedded app links»; docs/stage7-design.md §6):
 * - сторінка вбудованого застосунку — `{ url: "app://app/<шлях>" }`: «use a `url` field (not `uri`), and the
 *   resource-link `type`, `name`, and `mimeType` fields don't apply»; приклад документації — `{ url: 'app://email/123' }`,
 *   базову адресу застосунку (application_url) додає Shopify, тож шлях — від кореня застосунку, з нашим префіксом /app;
 * - ресурс для ланцюжка «дані → намір» — `{ type: "resource_link", uri: "gid://onetunne/<Тип>/<uuid>", name, mimeType }`:
 *   усі чотири поля обов'язкові за документацією; mimeType = `type` наміру (RESOURCE_LINK_TYPES); name — фіксований
 *   англійський підпис сервера (ніколи не текст покупця).
 * Поле `_meta` (необов'язкове в документації) не використовуємо: дані — у самій відповіді інструмента.
 * Чи відкриває Shopify `app://app/<шлях>` саме як /app/<шлях> — перевірка на тестовому магазині (§17).
 */

/** Символи шляху й рядка запиту посилання на сторінку (без пробілів, лапок, «<>», «#»). */
const APP_URL_RE = /^app:\/\/app(\/[A-Za-z0-9._~%!$&'()*+,;=:@/?-]*)?$/;

/** Посилання на сторінку вбудованого застосунку (`app://app/<шлях>`; лише поле url). */
export const appPageLinkSchema = z
  .object({ url: z.string().max(SIDEKICK_BUDGETS.intentUrlMaxChars + 20).regex(APP_URL_RE) })
  .strict();
export type AppPageLink = z.output<typeof appPageLinkSchema>;

/** Тип gid ресурсу → тип наміру, з яким Sidekick зв'язує посилання (mimeType = `type` наміру в shopify.extension.toml). */
export const RESOURCE_LINK_TYPES = { Shipment: "application/shipment" } as const satisfies Record<string, IntentType>;
export type ResourceGidType = keyof typeof RESOURCE_LINK_TYPES;
const UUID_PATTERN = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const GID_RE = new RegExp(`^gid://onetunne/(${Object.keys(RESOURCE_LINK_TYPES).join("|")})/${UUID_PATTERN}$`);

/** Посилання-ресурс (MCP resource_link): type, uri (gid), name, mimeType — усі обов'язкові; тип gid ↔ mimeType. */
export const resourceLinkSchema = z
  .object({
    type: z.literal("resource_link"),
    uri: z.string().regex(GID_RE),
    name: z.string().min(1).max(80).regex(/^[A-Za-z0-9 #:/().,'_-]+$/),
    mimeType: z.enum(INTENT_TYPES),
  })
  .strict()
  .refine((l) => RESOURCE_LINK_TYPES[(GID_RE.exec(l.uri)?.[1] ?? "") as ResourceGidType] === l.mimeType, {
    message: "mimeType must be the intent type of the gid resource",
    path: ["mimeType"],
  });
export type ResourceLink = z.output<typeof resourceLinkSchema>;

/** Елемент `results`: посилання на сторінку або посилання-ресурс. */
export const toolLinkSchema = z.union([appPageLinkSchema, resourceLinkSchema]);
export type ToolLink = z.output<typeof toolLinkSchema>;
const results = z.array(toolLinkSchema).max(L.links);

/** Відповідь з помилкою (усі канали): { error: { code, message } }; message — короткий англійський текст без деталей. */
export const toolErrorSchema = z
  .object({ error: z.object({ code: z.enum(TOOL_ERROR_CODES), message: z.string().max(200) }).strict() })
  .strict();

// --- Фільтр масових операцій (спільний: ot_bulk_candidates, ot_bulk_stage_filter, наміри, сторінка /bulk/:kind) ---

/** Поле статусу фільтра (опис задає місце використання). */
const STATUS_FILTER_FIELD = z.array(z.enum(ORDER_STATUSES)).min(1).max(5).optional();

/** Поля фільтра (без .strict(): наміри Shopify можуть додавати поля канонічного типу — сторінка їх ігнорує). */
const BULK_FILTER_SHAPE = {
  // Підказка Sidekick (фінальний огляд): «накладні для оплачених» — без статусу (типовий набір виду; див. waybillScopeFilter).
  status: STATUS_FILTER_FIELD.describe(
    "Order status codes (any of). For waybills for paid orders or orders waiting for a waybill, omit status: the " +
      "default scope (paid, awaiting_review, needs_correction) keeps re-checked orders.",
  ),
  country: countryInput.optional(),
  orderNumbers: z
    .array(orderNumberInput)
    .min(1)
    .max(BULK_FILTER_MAX_ORDER_NUMBERS)
    .optional()
    .describe(`Explicit order numbers (at most ${BULK_FILTER_MAX_ORDER_NUMBERS}); for larger sets use the other filters.`),
  problemCategory: z.enum(PROBLEM_CATEGORY_CODES).optional().describe("Only orders with an open problem of this category."),
  placedFrom: isoDate.optional().describe("Placed on or after this Kyiv date (YYYY-MM-DD)."),
  placedTo: isoDate.optional().describe("Placed on or before this Kyiv date (YYYY-MM-DD)."),
  priority: z.enum(PRIORITY_CODES).optional(),
  delay: z.enum(DELAY_KINDS).optional().describe("Only delayed orders of this kind."),
} as const;

export const bulkFilterSchema = z.object(BULK_FILTER_SHAPE).strict();
export type BulkFilter = z.output<typeof bulkFilterSchema>;

/** Ключі рядка запиту фільтра (посилання app:, адреси намірів, сторінка /bulk/:kind). */
export const BULK_FILTER_QUERY_KEYS = {
  status: "status",
  country: "country",
  orderNumbers: "orders",
  problemCategory: "category",
  placedFrom: "from",
  placedTo: "to",
  priority: "priority",
  delay: "delay",
} as const satisfies Record<keyof BulkFilter, string>;

/**
 * Фільтр → рядок запиту (без «?»): списки через кому, номери замовлень без «#», порожні поля пропускаються, порядок
 * ключів фіксований. Найбільший допустимий фільтр ≤ SIDEKICK_BUDGETS.intentUrlMaxChars (тест).
 */
export function bulkFilterToQuery(filter: BulkFilter): string {
  const p = new URLSearchParams();
  if (filter.status?.length) p.set(BULK_FILTER_QUERY_KEYS.status, filter.status.join(","));
  if (filter.country) p.set(BULK_FILTER_QUERY_KEYS.country, filter.country);
  if (filter.orderNumbers?.length) {
    p.set(BULK_FILTER_QUERY_KEYS.orderNumbers, filter.orderNumbers.map((n) => normalizeOrderNumber(n).replace(/^#/, "")).join(","));
  }
  if (filter.problemCategory) p.set(BULK_FILTER_QUERY_KEYS.problemCategory, filter.problemCategory);
  if (filter.placedFrom) p.set(BULK_FILTER_QUERY_KEYS.placedFrom, filter.placedFrom);
  if (filter.placedTo) p.set(BULK_FILTER_QUERY_KEYS.placedTo, filter.placedTo);
  if (filter.priority) p.set(BULK_FILTER_QUERY_KEYS.priority, filter.priority);
  if (filter.delay) p.set(BULK_FILTER_QUERY_KEYS.delay, filter.delay);
  return p.toString().replace(/%2C/gi, ",");
}

/**
 * Рядок запиту → фільтр (сторінка /bulk/:kind, S7-3). Невідомі ключі ігноруються; недійсне значення → { ok: false }
 * (сторінка показує помилку, а не «усі замовлення»).
 */
export function bulkFilterFromQuery(params: URLSearchParams): { ok: true; filter: BulkFilter } | { ok: false } {
  const list = (key: string) => {
    const v = params.get(key);
    return v === null || v === "" ? undefined : v.split(",").map((s) => s.trim()).filter(Boolean);
  };
  const one = (key: string) => {
    const v = params.get(key);
    return v === null || v === "" ? undefined : v;
  };
  const raw = {
    status: list(BULK_FILTER_QUERY_KEYS.status),
    country: one(BULK_FILTER_QUERY_KEYS.country),
    orderNumbers: list(BULK_FILTER_QUERY_KEYS.orderNumbers)?.map(normalizeOrderNumber),
    problemCategory: one(BULK_FILTER_QUERY_KEYS.problemCategory),
    placedFrom: one(BULK_FILTER_QUERY_KEYS.placedFrom),
    placedTo: one(BULK_FILTER_QUERY_KEYS.placedTo),
    priority: one(BULK_FILTER_QUERY_KEYS.priority),
    delay: one(BULK_FILTER_QUERY_KEYS.delay),
  };
  const parsed = bulkFilterSchema.safeParse(Object.fromEntries(Object.entries(raw).filter(([, v]) => v !== undefined)));
  if (!parsed.success) return { ok: false };
  return { ok: true, filter: { ...parsed.data, ...(parsed.data.orderNumbers ? { orderNumbers: parsed.data.orderNumbers.map(normalizeOrderNumber) } : {}) } };
}

/**
 * Адреса `app://` сторінки застосунку (path починається з «/», без префікса /app): "/orders?status=paid" →
 * "app://app/orders?status=paid" (форма прикладу документації `app://email/123`; базу додає Shopify).
 */
export function appLinkUrl(path: string): string {
  if (!path.startsWith("/")) throw new RangeError("app link path must start with /");
  return `app://app${path}`;
}

/** gid ресурсу застосунку для ланцюжка «дані → намір» (лише типи з RESOURCE_LINK_TYPES; mimeType = тип наміру). */
export function appGid(type: ResourceGidType, id: string): string {
  return `gid://onetunne/${type}/${id.toLowerCase()}`;
}

// --- Період фінансів ---

const financePeriodInput = z
  .union([
    z.enum(FINANCE_PERIOD_PRESETS),
    z.object({ from: isoDate, to: isoDate }).strict(),
  ])
  .describe('A template ("today", "yesterday", "last7", "last30", "thisMonth", "lastMonth", "thisYear", "lastYear") or {from, to} Kyiv dates, at most 366 days.');
const currencyInput = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/)
  .toUpperCase()
  .optional()
  .describe("Display currency (one of the owner's display currencies); default is the reporting currency.");
const dateRange = z.object({ from: isoDate, to: isoDate }).strict();

// ---------------------------------------------------------------------------------------------------------------
// Результати фінансових команд (передаються БЕЗ змін — runFinanceCommand(...).data; docs/stage7-design.md §10)
// ---------------------------------------------------------------------------------------------------------------

const missingCount = z.object({ component: z.enum(ORDER_COMPONENTS), orders: nonneg }).strict();
const unconvertedSum = z.object({ currency, amount: decimal, entries: nonneg }).strict();

/** = FinanceSummaryResult (modules/finance-reports/commands.server.ts). */
export const financeSummaryResultSchema = z
  .object({
    kind: z.literal("finance_summary"),
    period: dateRange,
    currency,
    profitLabel: z.enum(PROFIT_LABELS),
    turnover: decimal,
    refunds: decimal,
    netRevenue: decimal,
    profitFact: decimal.nullable(),
    profitForecast: decimal.nullable(),
    coverage: z.object({ orders: nonneg, final: nonneg, preliminary: nonneg, incomplete: nonneg }).strict(),
    missing: z.array(missingCount).max(ORDER_COMPONENTS.length),
    unconverted: z.array(unconvertedSum).max(50),
    includesTestOrders: z.boolean(),
    snapshotMonths: z.array(isoDate).max(13),
    compare: z
      .object({
        mode: z.enum(["previous", "lastYear"]),
        period: dateRange,
        turnover: decimal,
        turnoverDeltaPct: decimal.nullable(),
        profitFact: decimal.nullable(),
      })
      .strict()
      .nullable(),
  })
  .strict();

/** = FinanceOrderResult. */
export const financeOrderResultSchema = z
  .object({
    kind: z.literal("finance_order"),
    orderNumber: orderNumberOut,
    currency,
    state: z.enum([...ORDER_FINANCE_STATES, "none"]),
    profitState: z.enum(PROFIT_STATES),
    recognizedOn: isoDate.nullable(),
    needsReview: z.boolean(),
    profitKind: z.enum(["fact", "forecast", "hidden", "not_applicable"]),
    profit: decimal.nullable(),
    margin: decimal.nullable(),
    netRevenue: decimal.nullable(),
    components: z
      .array(z.object({ component: z.enum(ORDER_COMPONENTS), state: z.enum(COMPONENT_STATES), reason: z.enum(COMPONENT_REASONS).nullable() }).strict())
      .max(ORDER_COMPONENTS.length),
    missing: z.array(z.object({ component: z.enum(ORDER_COMPONENTS), reason: z.enum(COMPONENT_REASONS).nullable() }).strict()).max(ORDER_COMPONENTS.length),
    unconverted: nonneg,
    openDiscrepancies: nonneg,
  })
  .strict();

/** = FinanceTopResult (key: SKU / ISO-код / КОД партнера; label — назва товару або null, ніколи ім'я людини). */
export const financeTopResultSchema = z
  .object({
    kind: z.literal("finance_top"),
    dimension: z.enum(["products", "countries", "partners"]),
    period: dateRange,
    currency,
    rows: z
      .array(
        z
          .object({
            key: z.string().max(100),
            label: title.nullable(),
            orders: nonneg,
            value: decimal.nullable(),
            margin: decimal.nullable(),
            state: z.enum(["actual", "partial", "forecast", "missing"]),
          })
          .strict(),
      )
      .max(L.financeRows),
    excluded: nonneg,
  })
  .strict();

/** = FinanceShippingResult. */
export const financeShippingResultSchema = z
  .object({
    kind: z.literal("finance_shipping"),
    period: dateRange,
    currency,
    waybills: nonneg,
    withActual: nonneg,
    averageCost: decimal.nullable(),
    totalCost: decimal,
    perOrderAverage: decimal.nullable(),
    ordersWithoutWaybill: nonneg,
    forecastVsActual: z.object({ count: nonneg, delta: decimal, meanAbsDeltaPct: decimal.nullable(), overThreshold: nonneg }).strict(),
    unallocated: decimal,
    openLossDiscrepancies: nonneg,
    unconverted: nonneg,
  })
  .strict();

/**
 * = FinancePartnersResult (лише КОДИ партнерів, без імен) + `total` (скільки рядків повернула команда) і `truncated`
 * (список обрізано до RESPONSE_LIST_LIMITS.financePartners або межею розміру) — додає проєкція; числа рядків без змін.
 */
export const financePartnersResultSchema = z
  .object({
    kind: z.literal("finance_partners"),
    period: dateRange,
    currency,
    total: nonneg,
    truncated: z.boolean(),
    partners: z
      .array(
        z
          .object({
            code: z.string().max(64).nullable(),
            orders: nonneg,
            finalOrders: nonneg,
            profitFact: decimal.nullable(),
            margin: decimal.nullable(),
            unconvertedOrders: nonneg,
          })
          .strict(),
      )
      .max(L.financePartners),
  })
  .strict();

/** = FinanceAttentionResult. */
export const financeAttentionResultSchema = z
  .object({
    kind: z.literal("finance_attention"),
    currency,
    discrepancies: nonneg,
    criticalDiscrepancies: nonneg,
    needsReview: nonneg,
    payoutsPending: nonneg,
    openPastMonths: z.array(isoDate).max(120),
    unconverted: z.array(unconvertedSum).max(50),
    unknownCostUnits: nonneg,
    lateEntries: nonneg,
  })
  .strict();

/**
 * Витрати на виробництво — ProductionStats.costs (modules/production/stats.server.ts, loadProductionStats з actor;
 * собівартість лише canFinance) + кількості того самого періоду. Не фінансова команда — проєкція без арифметики.
 */
export const productionCostsResultSchema = z
  .object({
    kind: z.literal("production_costs"),
    periodDays: z.enum(PRODUCTION_STATS_PERIODS),
    period: dateRange,
    produced: nonneg,
    good: nonneg,
    defective: nonneg,
    totals: z.array(z.object({ currency, amount: decimal, goodUnits: nonneg, perGoodUnit: decimal.nullable() }).strict()).max(10),
    unitsWithoutCost: nonneg,
  })
  .strict();

// ---------------------------------------------------------------------------------------------------------------
// Опис інструмента
// ---------------------------------------------------------------------------------------------------------------

/** Наявні експорти, які інструмент МАЄ використати (тест перевіряє, що експорт існує). */
export interface SourceRef {
  /** Шлях від кореня репозиторію, напр. "app/modules/assistant/tools.server.ts". */
  module: string;
  symbol: string;
}

export interface ToolSource {
  reuses: readonly SourceRef[];
  /** Новий модуль читання S7-1 (лише запити/проєкції, без бізнес-правил), якщо наявного сервісу недостатньо. */
  newQuery?: string;
}

export interface CommandTool<N extends string = string, I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  name: N;
  /** Англійською: за описом Sidekick вирішує, коли викликати інструмент. */
  description: string;
  kind: ToolKind;
  channels: readonly CommandChannel[];
  /** Мінімальний дозвіл виклику; null — будь-який активний користувач (≥ 1 дозволу). */
  permission: Permission | null;
  /** Фінанси: лише роль owner (сервер спершу requireFinance; працівник — 403 owner_only). */
  ownerOnly: boolean;
  risk: ToolRisk;
  input: I;
  output: O;
  dataClasses: readonly DataClass[];
  /** Найбільше SQL-запитів одного виклику (перевіряє S7-1 на PostgreSQL). */
  queryBudget: number;
  source: ToolSource;
  /** Сторінка застосунку з тим самим змістом (посилання app:), шаблон шляху без /app. */
  appPage: string;
  /** Лише для kind "action": сторінка наміру, де інструмент реєструє shopify.tools.register. */
  stagingPage?: string;
}

function tool<const N extends string, I extends z.ZodType, O extends z.ZodType>(t: CommandTool<N, I, O>): CommandTool<N, I, O> {
  return t;
}

const SIDEKICK_AND_TELEGRAM = ["sidekick", "telegram"] as const satisfies readonly CommandChannel[];
const SIDEKICK_ONLY = ["sidekick"] as const satisfies readonly CommandChannel[];

const ASSISTANT = "app/modules/assistant/tools.server.ts";
const WAREHOUSE_COMMANDS_MODULE = "app/modules/warehouse/commands.server.ts";
const FINANCE_COMMANDS_MODULE = "app/modules/finance-reports/commands.server.ts";

// ---------------------------------------------------------------------------------------------------------------
// Інструменти даних (розширення ot-sidekick-data, ціль admin.app.tools.data) — лише читання
// ---------------------------------------------------------------------------------------------------------------

const orderListRow = z
  .object({
    orderNumber: orderNumberOut,
    status: z.enum(ORDER_STATUSES),
    countryCode: countryOut.nullable(),
    placedOn: isoDate,
    priority: z.enum(PRIORITY_CODES),
    waybill: z.enum(["none", "in_progress", "active", "needs_review"]),
    openProblems: nonneg,
    problemCodes: z.array(problemCode).max(L.orderRowProblemCodes),
    delay: z.enum(DELAY_KINDS).nullable(),
  })
  .strict();

const otOrdersFind = tool({
  name: "ot_orders_find",
  description:
    "Find ONE TUNNE orders by status, destination country, problem category or code, missing waybill, delay or date range. " +
    "Returns order numbers, status codes, ISO country codes, problem codes and counters only - never customer names, " +
    "addresses, phones, emails or notes. Use it for lists such as 'orders to Germany without a waybill' or 'delayed " +
    "orders'. Includes an app link to the same list. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "orders.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      status: z.array(z.enum(ORDER_STATUSES)).min(1).max(5).optional().describe("Order status codes (any of)."),
      country: countryInput.optional(),
      problemCategory: z.enum(PROBLEM_CATEGORY_CODES).optional(),
      problemCode: problemCode.optional().describe("Open problem code, e.g. POSTAL_CODE_MISSING."),
      hasProblems: z.boolean().optional().describe("true - only with open problems; false - only without."),
      noWaybill: z
        .boolean()
        .optional()
        .describe(
          "true - only orders that still need a waybill: not yet handed to the carrier (paid, awaiting_review, " +
            "needs_correction, waybill_created, awaiting_picking, packed) and without an active waybill; shipped, " +
            "delivered and cancelled orders are excluded. false - only orders with an active waybill.",
        ),
      delay: z.enum(DELAY_KINDS).optional(),
      placedFrom: isoDate.optional(),
      placedTo: isoDate.optional(),
      priority: z.enum(PRIORITY_CODES).optional(),
      limit: z.number().int().min(1).max(L.orders).optional().describe(`How many orders to list (default and max ${L.orders}); the app link shows all.`),
    })
    .strict(),
  output: z
    .object({
      total: nonneg,
      returned: nonneg,
      truncated: z.boolean(),
      orders: z.array(orderListRow).max(L.orders),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "order_numbers", "country_codes", "dates", "app_links"],
  queryBudget: 4,
  source: {
    reuses: [
      { module: ASSISTANT, symbol: "runAssistantTool" },
      { module: "app/modules/problems/problems.server.ts", symbol: "queryProblems" },
    ],
    newQuery: "app/modules/commands/queries/orders.server.ts",
  },
  appPage: "/orders",
});

const otOrderStatus = tool({
  name: "ot_order_status",
  description:
    "One order by number: status, destination country, items (SKU, product title, quantity), open problem codes with " +
    "the affected field (no values), waybill state, tracking status, packing state and which actions are available. " +
    "Never returns names, addresses, phones, emails, notes, waybill or tracking numbers. Returns app links to the order " +
    "page (edit data, accept suggestions) and, if there is a waybill, a shipment link for cancel or reissue. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "orders.view",
  ownerOnly: false,
  risk: "read",
  input: z.object({ orderNumber: orderNumberInput }).strict(),
  output: z
    .object({
      orderNumber: orderNumberOut,
      orderId: uuid,
      status: z.enum(ORDER_STATUSES),
      countryCode: countryOut.nullable(),
      placedOn: isoDate,
      priority: z.enum(PRIORITY_CODES),
      automationPaused: z.boolean(),
      shopifyLinesPending: z.boolean(),
      items: z.array(z.object({ sku: z.string().max(100).nullable(), title, variant: title.nullable(), quantity: nonneg }).strict()).max(L.orderItems),
      itemsTotal: nonneg,
      problems: z
        .array(
          z
            .object({
              code: problemCode,
              severity: z.enum(["error", "warning"]),
              category: z.enum(PROBLEM_CATEGORY_CODES),
              source: z.enum(PROBLEM_SOURCE_CODES),
              field: z.string().max(64).regex(/^[A-Za-z][A-Za-z0-9_.]*$/).nullable(),
              hasSuggestion: z.boolean(),
            })
            .strict(),
        )
        .max(L.orderProblems),
      problemsTotal: nonneg,
      shipment: z
        .object({
          shipmentId: uuid,
          state: z.enum(SHIPMENT_STATUS_CODES),
          carrierCode: z.string().max(40),
          mode: z.enum(["test", "live"]),
          trackingStatus: code.nullable(),
          handedOver: z.boolean(),
          delivered: z.boolean(),
          createdOn: isoDate,
        })
        .strict()
        .nullable(),
      packing: z.object({ status: z.enum(PACKING_STATUS_CODES) }).strict().nullable(),
      available: z
        .object({ createWaybill: z.boolean(), reissue: z.boolean(), cancelWaybill: z.boolean(), editData: z.boolean(), acceptSuggestions: z.boolean() })
        .strict(),
      results,
    })
    .strict(),
  dataClasses: ["codes", "order_numbers", "internal_ids", "country_codes", "dates", "product_refs", "app_links"],
  queryBudget: 10,
  source: {
    reuses: [
      { module: "app/modules/orders/repository.server.ts", symbol: "loadOrderAggregate" },
      { module: "app/modules/shipments/waybill.server.ts", symbol: "findActiveShipment" },
      { module: "app/modules/shipments/reissue.server.ts", symbol: "isReissuable" },
      { module: "app/modules/problems/categories.ts", symbol: "problemCategory" },
    ],
    newQuery: "app/modules/commands/queries/order-status.server.ts",
  },
  appPage: "/orders/:orderId",
});

const otProblemsSummary = tool({
  name: "ot_problems_summary",
  description:
    "Open order problems grouped by category, problem code and source (data check, carrier, Shopify, tracking, " +
    "warehouse) with counts and a few sample order numbers. Use it to answer which orders have address, postal code " +
    "or phone problems. Codes only, never the customer's values. Includes an app link to the Problems page. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "problems.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      category: z.enum(PROBLEM_CATEGORY_CODES).optional(),
      source: z.enum(PROBLEM_SOURCE_CODES).optional(),
      severity: z.enum(["error", "warning"]).optional(),
      country: countryInput.optional(),
      limit: z.number().int().min(1).max(L.problemGroups).optional().describe(`How many groups to list (default and max ${L.problemGroups}).`),
    })
    .strict(),
  output: z
    .object({
      totalOpen: nonneg,
      orders: nonneg,
      byCategory: z.array(z.object({ category: z.enum(PROBLEM_CATEGORY_CODES), count: nonneg }).strict()).max(PROBLEM_CATEGORY_CODES.length),
      groups: z
        .array(
          z
            .object({
              code: problemCode,
              category: z.enum(PROBLEM_CATEGORY_CODES),
              source: z.enum(PROBLEM_SOURCE_CODES),
              severity: z.enum(["error", "warning"]),
              count: nonneg,
              orders: nonneg,
              withSuggestion: nonneg,
              sampleOrderNumbers: z.array(orderNumberOut).max(L.groupSamples),
            })
            .strict(),
        )
        .max(L.problemGroups),
      truncated: z.boolean(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "order_numbers", "app_links"],
  queryBudget: 4,
  source: { reuses: [{ module: "app/modules/problems/problems.server.ts", symbol: "queryProblems" }], newQuery: "app/modules/commands/queries/problems.server.ts" },
  appPage: "/problems",
});

const otBulkCandidates = tool({
  name: "ot_bulk_candidates",
  description:
    "Dry run of a bulk action before anything happens: how many orders match the filter and are ready, how many are " +
    "blocked and why (reason codes), sample order numbers, and a link to the bulk page where a person reviews and " +
    "confirms. Kinds: waybills.create, orders.revalidate (safe automatic fixes), orders.resync (re-read from Shopify), " +
    "shipments.refresh_tracking, documents.print. scanTruncated true: only the first 5000 matching orders were " +
    "checked, so ask the merchant to narrow the filter. Changes nothing.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "orders.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      kind: z.enum(BULK_PAGE_KINDS),
      filter: bulkFilterSchema.optional(),
      docs: z.array(z.enum(BULK_DOCUMENTS)).min(1).max(BULK_DOCUMENTS.length).optional().describe("documents.print only: which documents."),
    })
    .strict(),
  output: z
    .object({
      kind: z.enum(BULK_PAGE_KINDS),
      matched: nonneg,
      ready: nonneg,
      blocked: nonneg,
      overLimit: nonneg,
      sampleReadyOrderNumbers: z.array(orderNumberOut).max(L.sampleOrderNumbers),
      blockedByReason: z
        .array(z.object({ code, count: nonneg, sampleOrderNumbers: z.array(orderNumberOut).max(L.groupSamples) }).strict())
        .max(L.reasonGroups),
      allowed: z.boolean(),
      missingPermissions: z.array(z.enum(PERMISSIONS)).max(4),
      parts: nonneg.nullable(),
      /** Фільтр охопив більше за BULK_SCAN_LIMIT замовлень — перевірено лише перші; лічильники неповні (звузити фільтр). */
      scanTruncated: z.boolean(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "order_numbers", "app_links"],
  // Виміряно I-A на PostgreSQL: ≤ 6 запитів до 1 000 замовлень фільтра, +2 на кожну наступну тисячу (позиції — частинами
  // по CANDIDATE_ID_CHUNK) → найгірше 14 при BULK_SCAN_LIMIT = 5 000.
  queryBudget: 14,
  source: {
    // Той самий перегляд, що сторінка /bulk/:kind (передумови сервісів елементів — усередині computeBulkCandidates).
    reuses: [{ module: "app/modules/bulk-operations/candidates.server.ts", symbol: "computeBulkCandidates" }],
    newQuery: "app/modules/commands/queries/bulk-candidates.server.ts",
  },
  appPage: "/bulk/:kind",
});

const otShipmentsOverview = tool({
  name: "ot_shipments_overview",
  description:
    "Status of all shipments at once: waybills being created, needing review, waiting for handover (and overdue), in " +
    "transit, tracking not updated, delivery problems, deleted by the carrier, delivered in the last 7 days - counts " +
    "and sample order numbers, plus when tracking was last checked. No waybill or tracking numbers. Links to the " +
    "waybills page and to the bulk 'refresh tracking' page. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "orders.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      country: countryInput.optional(),
      carrierCode: z.string().trim().regex(/^[a-z][a-z0-9_-]{1,39}$/).optional().describe("Carrier code, e.g. nova_post."),
    })
    .strict(),
  output: z
    .object({
      groups: z.array(z.object({ group: z.enum(SHIPMENT_GROUPS), count: nonneg, sampleOrderNumbers: z.array(orderNumberOut).max(L.sampleOrderNumbers) }).strict()).max(SHIPMENT_GROUPS.length),
      trackingEnabled: z.boolean(),
      lastTrackingCheckAt: isoDateTime.nullable(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "order_numbers", "dates", "app_links"],
  queryBudget: 6,
  source: { reuses: [{ module: "app/modules/tracking/tracking.server.ts", symbol: "pollTracking" }], newQuery: "app/modules/commands/queries/shipments.server.ts" },
  appPage: "/waybills",
});

const operationCounts = z.object({ pending: nonneg, done: nonneg, skipped: nonneg, failed: nonneg, alreadyExists: nonneg }).strict();

const otOperationStatus = tool({
  name: "ot_operation_status",
  description:
    "Progress of a bulk operation: by id (any state), or the latest one a person confirmed (optionally of a kind; an " +
    "unconfirmed check is never the latest): status (queued, running, completed, completed_with_errors, cancelled, " +
    "failed; by id also previewed, expired), counts of done, skipped, failed and already existing items, skip reasons " +
    "and sample order numbers. null: nothing confirmed yet. Staff see their own operations, the owner sees all. Link to " +
    "the progress page. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "orders.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({ operationId: uuid.optional().describe("Bulk operation id from a link or a previous answer."), kind: z.enum(BULK_KINDS).optional() })
    .strict(),
  output: z
    .object({
      operation: z
        .object({
          operationId: uuid,
          kind: z.enum(BULK_KINDS),
          status: z.enum(BULK_STATUSES),
          startedBy: z.enum(ACTOR_ROLES),
          itemCount: nonneg,
          counts: operationCounts,
          createdAt: isoDateTime,
          startedAt: isoDateTime.nullable(),
          finishedAt: isoDateTime.nullable(),
          expiresAt: isoDateTime.nullable(),
          errorCode: code.nullable(),
          skippedByReason: z.array(z.object({ code, count: nonneg }).strict()).max(L.reasonGroups),
          failedSampleOrderNumbers: z.array(orderNumberOut).max(L.sampleOrderNumbers),
        })
        .strict()
        .nullable(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "order_numbers", "internal_ids", "dates", "app_links"],
  queryBudget: 4,
  source: { reuses: [], newQuery: "app/modules/bulk-operations/status.server.ts" },
  appPage: "/operations/:operationId",
});

const otPackingQueue = tool({
  name: "ot_packing_queue",
  description:
    "Packing queue counts: orders ready to pack, waiting for picking, packed but not handed over, and orders that still " +
    "need a waybill; urgent and high priority counts and the oldest waiting time. No customer data. Link to the packing " +
    "queue. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "packing.perform",
  ownerOnly: false,
  risk: "read",
  input: z.object({ country: countryInput.optional() }).strict(),
  output: z
    .object({
      tabs: z.array(z.object({ tab: z.enum(PACKING_QUEUE_TAB_CODES), count: nonneg }).strict()).max(PACKING_QUEUE_TAB_CODES.length),
      urgent: nonneg,
      high: nonneg,
      oldestWaitingHours: nonneg.nullable(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "app_links"],
  // Виміряно S7-1 на PostgreSQL: лічильники вкладок — з listPackingQueue (той самий підрахунок, що сторінка) + 1 запит.
  queryBudget: 10,
  source: { reuses: [{ module: "app/modules/packing/queue.server.ts", symbol: "listPackingQueue" }] },
  appPage: "/picking",
});

const itemLine = {
  sku: z.string().max(100).nullable(),
  title,
  variant: title.nullable(),
  onHand: z.number().int(),
  reserved: z.number().int(),
  available: z.number().int(),
  defective: z.number().int(),
  inProduction: z.number().int(),
  threshold: z.number().int(),
  status: z.enum(STOCK_LEVEL_CODES),
} as const;

const otStock = tool({
  name: "ot_stock",
  description:
    "Warehouse stock without costs. mode summary: totals on hand, reserved for orders, available, defective, in " +
    "production, stock levels and alerts. mode item: one product by exact SKU or barcode incl. reservations and planned " +
    "production. mode low: items at or below the low-stock threshold, out of stock or oversold. mode materials: packaging " +
    "materials and their stock. Link to the warehouse page. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "warehouse.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      mode: z.enum(["summary", "item", "low", "materials"]),
      sku: skuInput.optional().describe("mode item: exact SKU (or use barcode)."),
      barcode: barcodeInput.optional().describe("mode item: exact barcode (or use sku)."),
      limit: z.number().int().min(1).max(L.stockItems).optional(),
    })
    .strict(),
  output: z.discriminatedUnion("mode", [
    z
      .object({
        mode: z.literal("summary"),
        variants: nonneg,
        opened: nonneg,
        onHand: z.number().int(),
        reserved: z.number().int(),
        available: z.number().int(),
        defective: z.number().int(),
        inProduction: z.number().int(),
        levels: z.array(z.object({ status: z.enum(STOCK_LEVEL_CODES), count: nonneg }).strict()).max(STOCK_LEVEL_CODES.length),
        alerts: z.array(z.object({ kind: z.enum(STOCK_ALERT_CODES), count: nonneg }).strict()).max(STOCK_ALERT_CODES.length),
        materialAlerts: nonneg,
        results,
      })
      .strict(),
    z
      .object({
        mode: z.literal("item"),
        total: nonneg,
        truncated: z.boolean(),
        matches: z
          .array(
            z
              .object({
                ...itemLine,
                barcode: z.string().max(64).nullable(),
                model: z.string().max(100).nullable(),
                color: z.string().max(100).nullable(),
                tracking: z.enum(STOCK_TRACKING_CODES).nullable(),
                planned: z.number().int(),
                nextReadyDate: isoDate.nullable(),
              })
              .strict(),
          )
          .max(L.stockMatches),
        results,
      })
      .strict(),
    z
      .object({ mode: z.literal("low"), total: nonneg, truncated: z.boolean(), items: z.array(z.object(itemLine).strict()).max(L.stockItems), results })
      .strict(),
    z
      .object({
        mode: z.literal("materials"),
        total: nonneg,
        truncated: z.boolean(),
        items: z
          .array(
            z
              .object({
                sku: z.string().max(100).nullable(),
                title,
                kind: z.enum(MATERIAL_KIND_CODES),
                unit: z.enum(MATERIAL_UNIT_CODES),
                onHand: z.number(),
                threshold: z.number().nullable(),
                low: z.boolean(),
              })
              .strict(),
          )
          .max(L.stockItems),
        results,
      })
      .strict(),
  ]),
  dataClasses: ["counts", "codes", "product_refs", "dates", "app_links"],
  queryBudget: 8,
  source: {
    reuses: [
      { module: WAREHOUSE_COMMANDS_MODULE, symbol: "runWarehouseCommand" },
      { module: "app/modules/packaging/materials.server.ts", symbol: "listMaterials" },
    ],
  },
  appPage: "/warehouse",
});

const otProductionStatus = tool({
  name: "ot_production_status",
  description:
    "Production batches without costs: one batch by number (status, planned ready date, overdue, ordered, received, " +
    "defective, remaining units, first lines) or a list of batches by status / overdue only. Link to the production " +
    "page. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "warehouse.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      batchNumber: batchNumberInput.optional(),
      status: z.enum(PRODUCTION_BATCH_STATUS_CODES).optional(),
      overdueOnly: z.boolean().optional(),
      limit: z.number().int().min(1).max(L.batches).optional(),
    })
    .strict(),
  output: z
    .object({
      batch: z
        .object({
          batchNumber: z.string().max(32),
          title,
          status: z.enum(PRODUCTION_BATCH_STATUS_CODES),
          plannedReadyDate: isoDate.nullable(),
          overdue: z.boolean(),
          ordered: nonneg,
          received: nonneg,
          defective: nonneg,
          remaining: nonneg,
          inProduction: nonneg,
          receipts: nonneg,
          lastReceiptAt: isoDateTime.nullable(),
          linesTotal: nonneg,
          lines: z
            .array(
              z
                .object({ sku: z.string().max(100).nullable(), title, variant: title.nullable(), ordered: nonneg, received: nonneg, defective: nonneg, remaining: nonneg })
                .strict(),
            )
            .max(L.batchLines),
        })
        .strict()
        .nullable(),
      batches: z
        .array(
          z
            .object({
              batchNumber: z.string().max(32),
              status: z.enum(PRODUCTION_BATCH_STATUS_CODES),
              plannedReadyDate: isoDate.nullable(),
              overdue: z.boolean(),
              ordered: nonneg,
              received: nonneg,
              defective: nonneg,
              remaining: nonneg,
            })
            .strict(),
        )
        .max(L.batches),
      total: nonneg,
      truncated: z.boolean(),
      results,
    })
    .strict(),
  dataClasses: ["counts", "codes", "batch_refs", "product_refs", "dates", "app_links"],
  queryBudget: 6,
  source: {
    reuses: [
      { module: WAREHOUSE_COMMANDS_MODULE, symbol: "runWarehouseCommand" },
      { module: "app/modules/production/queries.server.ts", symbol: "listBatches" },
    ],
  },
  appPage: "/production",
});

const otRestockRecommendations = tool({
  name: "ot_restock_recommendations",
  description:
    "Recommended production batches per variant: units to produce from sales per day, production lead days and target " +
    "cover days minus available, in production and planned; soonest stock-out first; optional model / color filter. " +
    "No costs. Link to warehouse analytics. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "warehouse.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      limit: z.number().int().min(1).max(L.recommendations).optional(),
      model: z.string().trim().min(1).max(100).optional().describe("Exact model filter."),
      color: z.string().trim().min(1).max(100).optional().describe("Exact color filter."),
    })
    .strict(),
  output: z
    .object({
      settings: z.object({ productionLeadDays: nonneg, targetCoverDays: nonneg, batchRounding: nonneg }).strict(),
      total: nonneg,
      truncated: z.boolean(),
      items: z
        .array(
          z
            .object({
              sku: z.string().max(100).nullable(),
              title,
              variant: title.nullable(),
              quantity: nonneg,
              /** = velocity30 / velocity команди recommendations (перейменовано: ключ «…city» схожий на персональні дані). */
              salesPerDay30: z.number().min(0),
              salesPerDay: z.number().min(0),
              available: z.number().int(),
              inProduction: z.number().int(),
              planned: z.number().int(),
              coverDays: z.number().nullable(),
              stockOutDate: isoDate.nullable(),
            })
            .strict(),
        )
        .max(L.recommendations),
      results,
    })
    .strict(),
  dataClasses: ["counts", "product_refs", "dates", "app_links"],
  queryBudget: 25,
  source: { reuses: [{ module: WAREHOUSE_COMMANDS_MODULE, symbol: "runWarehouseCommand" }] },
  appPage: "/warehouse/analytics",
});

const otFormLink = tool({
  name: "ot_form_link",
  description:
    "Prepare a warehouse or production form in the app instead of changing anything: receive stock, mark defective, " +
    "stock count, receive packaging material, new production batch, receive a production batch. Checks the SKU, barcode " +
    "or batch and returns a link to our form pre-filled with it; the person reviews the preview there and confirms. " +
    "Changes nothing.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "warehouse.view",
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      form: z.enum(FORM_KINDS),
      sku: skuInput.optional(),
      barcode: barcodeInput.optional(),
      batchNumber: batchNumberInput.optional().describe("production_receipt: the batch to receive."),
      quantity: z.number().int().min(1).max(100_000).optional().describe("Quantity to pre-fill (the person can change it)."),
    })
    .strict(),
  output: z
    .object({
      form: z.enum(FORM_KINDS),
      outcome: z.enum(["ready", "needs_reference", "not_found", "ambiguous", "forbidden"]),
      item: z.object({ sku: z.string().max(100).nullable(), title, variant: title.nullable() }).strict().nullable(),
      batchNumber: z.string().max(32).nullable(),
      quantity: nonneg.nullable(),
      prefilled: z.boolean(),
      missingPermission: z.enum(PERMISSIONS).nullable(),
      results,
    })
    .strict(),
  dataClasses: ["codes", "product_refs", "batch_refs", "app_links"],
  queryBudget: 4,
  source: {
    reuses: [
      { module: "app/modules/warehouse/lookup.server.ts", symbol: "searchStockItemIds" },
      { module: "app/modules/warehouse/operations.server.ts", symbol: "OPERATION_PERMISSIONS" },
      { module: "app/modules/packaging/materials.server.ts", symbol: "materialStockPermission" },
    ],
    newQuery: "app/modules/commands/queries/form-links.server.ts",
  },
  appPage: "/warehouse",
});

// --- Фінанси (лише власник; D1) ---

const FINANCE_DATA: readonly DataClass[] = ["amounts", "counts", "codes", "dates", "app_links"];

const otFinanceSummary = tool({
  name: "ot_finance_summary",
  description:
    "Owner only. Profit and loss for a period from the ONE TUNNE finance module: turnover, refunds, net revenue, profit " +
    "fact and forecast (separately), coverage, missing data, with the period, currency and profit label. Quote the " +
    "numbers exactly as returned, never compute or round them; null means 'no data', not zero. 'Net profit' only when " +
    "the label says net_profit. Link to the finance page with the same numbers. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "finance.view",
  ownerOnly: true,
  risk: "read",
  input: z
    .object({
      period: financePeriodInput,
      currency: currencyInput,
      compare: z.enum(["none", "previous", "lastYear"]).optional(),
    })
    .strict(),
  output: z.object({ result: financeSummaryResultSchema, results }).strict(),
  dataClasses: FINANCE_DATA,
  queryBudget: 40,
  source: { reuses: [{ module: FINANCE_COMMANDS_MODULE, symbol: "runFinanceCommand" }] },
  appPage: "/finance/pnl",
});

const otFinanceOrder = tool({
  name: "ot_finance_order",
  description:
    "Owner only. Profit of one order from the finance module: state, components (revenue, goods, packaging, shipping, " +
    "fees, partner, duties) with their states, profit as fact or forecast or hidden, margin, what is missing. Quote " +
    "exactly; null means no data. No customer data. Link to the order's finance card. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "finance.view",
  ownerOnly: true,
  risk: "read",
  input: z.object({ orderNumber: orderNumberInput, currency: currencyInput }).strict(),
  output: z.object({ result: financeOrderResultSchema, results }).strict(),
  dataClasses: [...FINANCE_DATA, "order_numbers"],
  queryBudget: 40,
  source: { reuses: [{ module: FINANCE_COMMANDS_MODULE, symbol: "runFinanceCommand" }] },
  appPage: "/orders/:orderId",
});

const otFinanceBreakdown = tool({
  name: "ot_finance_breakdown",
  description:
    "Owner only. Finance breakdown for a period: top_products (most profitable products by SKU), top_countries, " +
    "partners (by partner code, never names), shipping (average and total shipping cost, forecast vs actual), production " +
    "(production spend for the last 30, 90 or 365 days). Numbers come unchanged from the finance module with their " +
    "states; quote exactly, null means no data. Link to the page with the same numbers. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "finance.view",
  ownerOnly: true,
  risk: "read",
  input: z
    .object({
      dimension: z.enum(["top_products", "top_countries", "partners", "shipping", "production"]),
      period: financePeriodInput.optional().describe("All dimensions except production; default thisMonth."),
      productionPeriod: z.enum(PRODUCTION_STATS_PERIODS).optional().describe('production only: last "30", "90" or "365" days (default 90).'),
      currency: currencyInput,
    })
    .strict(),
  output: z
    .object({
      dimension: z.enum(["top_products", "top_countries", "partners", "shipping", "production"]),
      result: z.discriminatedUnion("kind", [financeTopResultSchema, financePartnersResultSchema, financeShippingResultSchema, productionCostsResultSchema]),
      results,
    })
    .strict(),
  dataClasses: [...FINANCE_DATA, "product_refs"],
  queryBudget: 40,
  source: {
    reuses: [
      { module: FINANCE_COMMANDS_MODULE, symbol: "runFinanceCommand" },
      { module: "app/modules/production/stats.server.ts", symbol: "loadProductionStats" },
    ],
  },
  appPage: "/finance",
});

const otFinanceAttention = tool({
  name: "ot_finance_attention",
  description:
    "Owner only. What needs attention in finance now: open and critical discrepancies, orders needing review, partner " +
    "payouts due, past months still open, entries without an exchange rate, stock units without cost, late entries. " +
    "Counts from the finance module, unchanged. Link to the finance dashboard. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: "finance.view",
  ownerOnly: true,
  risk: "read",
  input: z.object({}).strict(),
  output: z.object({ result: financeAttentionResultSchema, results }).strict(),
  dataClasses: FINANCE_DATA,
  queryBudget: SIDEKICK_BUDGETS.queryBudgetCeiling,
  source: { reuses: [{ module: FINANCE_COMMANDS_MODULE, symbol: "runFinanceCommand" }] },
  appPage: "/finance",
});

const otHelp = tool({
  name: "ot_help",
  description:
    "Search the ONE TUNNE Logistics help articles (Ukrainian and English): how to create, cancel or reissue waybills, " +
    "fix address or phone problems, pack orders, receive stock, run production batches, close a finance month, use " +
    "Sidekick with this app. Returns short article summaries and links to the related app pages. Read-only.",
  kind: "data",
  channels: SIDEKICK_AND_TELEGRAM,
  permission: null,
  ownerOnly: false,
  risk: "read",
  input: z
    .object({
      query: z.string().trim().min(2).max(200).describe("The question or keywords, in any language."),
      language: z.enum(["uk", "en"]).optional().describe("Preferred article language."),
      topic: z.enum(HELP_TOPICS).optional(),
    })
    .strict(),
  output: z
    .object({
      total: nonneg,
      articles: z
        .array(
          z
            .object({
              slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
              title,
              summary: z.string().max(600),
              language: z.enum(["uk", "en"]),
              topic: z.enum(HELP_TOPICS),
            })
            .strict(),
        )
        .max(L.helpArticles),
      results,
    })
    .strict(),
  dataClasses: ["help_text", "app_links"],
  queryBudget: 1,
  source: { reuses: [{ module: "app/integrations/knowledge/types.ts", symbol: "NullKnowledgeBase" }], newQuery: "app/modules/knowledge-base/search.ts" },
  appPage: "/",
});

// ---------------------------------------------------------------------------------------------------------------
// Інструменти дій (розширення ot-sidekick-actions; shopify.tools.register на сторінці наміру) — лише підготовка
// ---------------------------------------------------------------------------------------------------------------

const otBulkStageFilter = tool({
  name: "ot_bulk_stage_filter",
  description:
    "Only while the ONE TUNNE bulk page is open: set or adjust its filter (status, country, order numbers, problem " +
    "category, dates, priority, delay) and exclude specific order numbers. It only updates the form; the page then shows " +
    "a fresh preview and the person confirms with a button. It never starts the operation.",
  kind: "action",
  channels: SIDEKICK_ONLY,
  permission: "orders.view",
  ownerOnly: false,
  risk: "stage",
  input: z
    .object({
      ...BULK_FILTER_SHAPE,
      excludeOrderNumbers: z.array(orderNumberInput).min(1).max(BULK_MAX_EXCLUDED).optional().describe("Order numbers to leave out."),
      clear: z.boolean().optional().describe("true - reset the filter before applying the given fields."),
    })
    .strict(),
  output: z
    .object({
      staged: z.boolean(),
      outcome: z.enum(["staged", "not_on_page", "invalid_for_kind", "operation_started"]),
      kind: z.enum(BULK_PAGE_KINDS).nullable(),
      readyCount: nonneg.nullable(),
    })
    .strict(),
  dataClasses: ["counts", "codes"],
  queryBudget: 12,
  source: { reuses: [], newQuery: "app/hooks/use-staging-tools.ts" },
  appPage: "/bulk/:kind",
  stagingPage: "/bulk/:kind",
});

const otShipmentStageAction = tool({
  name: "ot_shipment_stage_action",
  description:
    "Only while the ONE TUNNE shipment page is open: pre-select an action for the order's waybill - cancel, reissue, " +
    "reconcile an unknown result, refresh tracking. It only highlights the action and its confirmation button; the " +
    "person confirms on the page. It never cancels or creates anything itself.",
  kind: "action",
  channels: SIDEKICK_ONLY,
  permission: "orders.view",
  ownerOnly: false,
  risk: "stage",
  input: z.object({ action: z.enum(SHIPMENT_STAGE_ACTIONS) }).strict(),
  output: z
    .object({
      staged: z.boolean(),
      outcome: z.enum(["staged", "not_on_page", "not_available", "forbidden"]),
      action: z.enum(SHIPMENT_STAGE_ACTIONS),
    })
    .strict(),
  dataClasses: ["codes"],
  queryBudget: 0,
  source: { reuses: [], newQuery: "app/hooks/use-staging-tools.ts" },
  appPage: "/sidekick/shipment/:shipmentId",
  stagingPage: "/sidekick/shipment/:shipmentId",
});

// ---------------------------------------------------------------------------------------------------------------
// Каталог
// ---------------------------------------------------------------------------------------------------------------

export const COMMAND_TOOLS = [
  otOrdersFind,
  otOrderStatus,
  otProblemsSummary,
  otBulkCandidates,
  otShipmentsOverview,
  otOperationStatus,
  otPackingQueue,
  otStock,
  otProductionStatus,
  otRestockRecommendations,
  otFormLink,
  otFinanceSummary,
  otFinanceOrder,
  otFinanceBreakdown,
  otFinanceAttention,
  otHelp,
  otBulkStageFilter,
  otShipmentStageAction,
] as const;

export type AnyCommandTool = (typeof COMMAND_TOOLS)[number];
export type CommandToolName = AnyCommandTool["name"];
export type CommandToolByName<N extends CommandToolName> = Extract<AnyCommandTool, { name: N }>;
export type ToolInput<N extends CommandToolName> = z.input<CommandToolByName<N>["input"]>;
export type ToolParsedInput<N extends CommandToolName> = z.output<CommandToolByName<N>["input"]>;
export type ToolOutput<N extends CommandToolName> = z.output<CommandToolByName<N>["output"]>;

export const COMMAND_TOOL_NAMES = COMMAND_TOOLS.map((t) => t.name) as CommandToolName[];
export const DATA_TOOLS = COMMAND_TOOLS.filter((t) => t.kind === "data");
export const ACTION_TOOLS = COMMAND_TOOLS.filter((t) => t.kind === "action");

const BY_NAME: ReadonlyMap<string, AnyCommandTool> = new Map(COMMAND_TOOLS.map((t) => [t.name, t]));

/** Інструмент за назвою (null — немає в каталозі). Назву з запиту не нормалізуємо: лише точний збіг. */
export function commandToolByName(name: string): AnyCommandTool | null {
  return BY_NAME.get(name) ?? null;
}

/** Інструменти каналу (sidekick: дані — POST /api/sidekick/tools/:tool; дії — лише на сторінці наміру). */
export function toolsForChannel(channel: CommandChannel, kind?: ToolKind): AnyCommandTool[] {
  return COMMAND_TOOLS.filter((t) => (t.channels as readonly CommandChannel[]).includes(channel) && (!kind || t.kind === kind));
}

/** JSON Schema входу/виходу для tools.json (форма ВХОДУ — до перетворень; без $schema). */
export function toolJsonSchema(schema: z.ZodType, io: "input" | "output"): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io, unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
}

// ---------------------------------------------------------------------------------------------------------------
// Наміри (intents) — розширення ot-sidekick-actions, ціль admin.app.intent.link (≤ 5 на застосунок)
// ---------------------------------------------------------------------------------------------------------------

export interface IntentDefinition {
  id: string;
  type: IntentType;
  action: IntentAction;
  /**
   * Сторінка застосунку (повний шлях від кореня, з /app). {id} — заповнювач шляху (mapTo param; для GID Shopify
   * підставляє останній сегмент). Поля значення, крім id, передаються рядком запиту з ключами BULK_FILTER_QUERY_KEYS.
   */
  url: string;
  /** Значення наміру: усі поля необов'язкові (Shopify відхиляє `required`). */
  value: z.ZodType;
  description: string;
  /** Інструменти дій, які сторінка реєструє, поки відкрита. */
  stagingTools: readonly CommandToolName[];
}

const filterValue = z.object(BULK_FILTER_SHAPE);
/** Наміри друку: той самий фільтр, статус — без підказки про накладні (вона стосується лише waybills.create). */
const printFilterValue = z.object({ ...BULK_FILTER_SHAPE, status: STATUS_FILTER_FIELD.describe("Order status codes (any of).") });

export const INTENTS: readonly IntentDefinition[] = [
  {
    id: "shipment_create",
    type: "application/shipment",
    action: "create",
    url: "/app/bulk/waybills.create",
    value: filterValue,
    description: "Create waybills for orders that match a filter (status, country, order numbers, dates). Opens the bulk page: preview, then one confirmation.",
    stagingTools: ["ot_bulk_stage_filter"],
  },
  {
    id: "shipment_edit",
    type: "application/shipment",
    action: "edit",
    url: "/app/sidekick/shipment/{id}",
    value: z.object({ id: z.string().max(200).optional() }),
    description: "Open one order's waybill to cancel, reissue, reconcile or refresh tracking; the person confirms on the page.",
    stagingTools: ["ot_shipment_stage_action"],
  },
  {
    id: "packing_slip_create",
    type: "application/packing-slip",
    action: "create",
    url: "/app/bulk/documents.print",
    value: printFilterValue,
    description: "Print packing slips and waybill labels for orders that match a filter, in numbered parts (50 slips / 25 labels each).",
    stagingTools: ["ot_bulk_stage_filter"],
  },
  {
    id: "invoice_create",
    type: "application/invoice",
    action: "create",
    url: "/app/bulk/documents.print",
    value: printFilterValue,
    description: "Print customs invoices for orders that match a filter (or one order), in numbered parts of 50.",
    stagingTools: ["ot_bulk_stage_filter"],
  },
];

/** Документи сторінки documents.print за типом наміру (рядок запиту docs= має пріоритет). */
export const INTENT_DOCUMENTS: Readonly<Record<IntentType, readonly (typeof BULK_DOCUMENTS)[number][]>> = {
  "application/shipment": ["labels"],
  "application/packing-slip": ["packing", "labels"],
  "application/invoice": ["invoice"],
};
