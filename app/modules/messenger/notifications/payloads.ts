/**
 * Етап 8 (S8-3A): структуровані дані рядків черги messenger_outbox (docs/stage8-design.md §5.6, §10) — zod-схема для
 * КОЖНОГО виду. Текст будується під час надсилання мовою одержувача саме з цих даних (render.ts).
 *
 * НІКОЛИ в payload: ім'я, адреса, телефон, email, нотатка покупця, вільний текст перевізника, номер накладної / трек-номер,
 * текст помилки. Лише: uuid, номер замовлення, ISO-код країни, коди (проблем, статусів, видів), кількості, назва / артикул
 * товару складу, номер партії, тип фонового завдання; суми — лише в типах власника (refund, daily_finance_report).
 * Схеми суворі (.strict()): зайве поле (наприклад, випадково додане ім'я) — відмова розбору й рядок failed «invalid_payload».
 */
import { z } from "zod";
import { PRODUCTION_BATCH_STATUSES, STOCK_ALERT_KINDS } from "~/db/schema";
import { RETURN_KINDS, RETURN_REASON_CODES } from "~/domain/finance";
import { BULK_KINDS, BULK_STATUSES, DELAY_KINDS } from "~/modules/commands/types";
import { DAILY_REPORT_DAYS, REPORT_TIME_RE, type OutboxKind } from "../constants";

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
/**
 * Номер замовлення магазину (назва замовлення Shopify — «#1001» або з префіксом / суфіксом магазину; не дані покупця):
 * 1–40 символів без керівних (у тексті екранується; кнопка — лише для номерів, допустимих у даних кнопки).
 */
const orderNumber = z.string().min(1).max(40).regex(/^[^\u0000-\u001f\u007f]+$/);
const country = z.string().regex(/^[A-Z]{2}$/).nullable();
const count = z.number().int().min(0).max(1_000_000_000);
const signedCount = z.number().int().min(-1_000_000_000).max(1_000_000_000);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const decimal = z.string().regex(/^-?\d{1,12}(\.\d{1,4})?$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
/** Код проблеми (ISSUE_CODES та майбутні — латиниця верхнього регістру). */
const issueCode = z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/);

const orderRef = { orderId: uuid, orderNumber, country };

export const NEW_ORDER_PAYLOAD = z.object({ ...orderRef, items: count, test: z.boolean() }).strict();
export const ADDRESS_PROBLEM_PAYLOAD = z.object({ ...orderRef, issueId: uuid, code: issueCode }).strict();
export const WAYBILL_ERROR_REASONS = ["rejected", "not_created", "manual_review"] as const;
export const WAYBILL_ERROR_PAYLOAD = z
  .object({ ...orderRef, shipmentId: uuid, status: z.enum(["failed", "unknown"]), reason: z.enum(WAYBILL_ERROR_REASONS) })
  .strict();
export const DELIVERY_DELAY_PAYLOAD = z.object({ ...orderRef, delay: z.enum(DELAY_KINDS), hours: count }).strict();
export const PARCEL_RETURNED_PAYLOAD = z.union([
  z.object({ ...orderRef, source: z.literal("tracking") }).strict(),
  z.object({ ...orderRef, source: z.literal("case"), caseId: uuid, kind: z.enum(RETURN_KINDS), reason: z.enum(RETURN_REASON_CODES) }).strict(),
]);
export const LOW_STOCK_PAYLOAD = z
  .object({
    alertId: uuid,
    stockItemId: uuid,
    alertKind: z.enum(STOCK_ALERT_KINDS),
    /** Назва товару / матеріалу й артикул (дані каталогу, не покупця), ≤ 120 символів. */
    label: z.string().min(1).max(120),
    onHand: signedCount,
    reserved: count,
    available: signedCount,
    threshold: count.nullable(),
  })
  .strict();
export const PRODUCTION_READY_PAYLOAD = z
  .object({
    receiptId: uuid,
    batchId: uuid,
    batchNumber: z.string().min(1).max(40).regex(/^[^\u0000-\u001f\u007f]+$/),
    good: count,
    defective: count,
    status: z.enum(PRODUCTION_BATCH_STATUSES),
  })
  .strict();
export const REFUND_PAYLOAD = z.object({ ...orderRef, refundId: uuid, amount: decimal, currency }).strict();
export const SYSTEM_ERROR_PAYLOAD = z.union([
  z.object({ source: z.literal("job"), jobId: uuid, jobType: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/), attempts: count }).strict(),
  z
    .object({ source: z.literal("carrier"), issueId: uuid, ...orderRef, carrier: z.string().regex(/^[a-z][a-z0-9_.-]{0,40}$/).nullable() })
    .strict(),
]);
/**
 * Щоденний фінансовий звіт (лише власник): дата звіту, день (сьогодні / вчора), запланований момент (позначка
 * «із запізненням»), валюта й дані звіту buildLiveReport (ReportData — без даних покупців, у знімку їх немає).
 */
export const DAILY_REPORT_PAYLOAD = z
  .object({
    date: isoDate,
    day: z.enum(DAILY_REPORT_DAYS),
    time: z.string().regex(REPORT_TIME_RE),
    slotAt: z.iso.datetime({ offset: true }),
    currency,
    data: z.record(z.string(), z.unknown()),
  })
  .strict();
export const ACTION_RESULT_PAYLOAD = z
  .object({
    operationId: uuid,
    bulkKind: z.enum(BULK_KINDS),
    status: z.enum(BULK_STATUSES),
    total: count,
    done: count,
    alreadyExists: count,
    skipped: count,
    failed: count,
  })
  .strict();
export const LINK_EVENT_PAYLOAD = z.object({ linkId: uuid, role: z.enum(["owner", "staff"]), event: z.literal("linked") }).strict();

// ---------------------------------------------------------------------------------------------------------------
// 2026-12: комплектація, центр проблем, щоденний звіт власнику
// ---------------------------------------------------------------------------------------------------------------

/** Межі картки комплектації (Telegram: ≤ 10 фото в повідомленні-альбомі; підпис фото ≤ 1024 символи). */
export const PICKING_CARD_LIMITS = { items: 30, photos: 10, kit: 20, text: 200 } as const;
/** Фото товару — лише https (CDN Shopify; Telegram завантажує сам за адресою). */
const imageUrl = z
  .string()
  .max(1000)
  .regex(/^https:\/\/[^\s"<>]+$/);
const catalogText = z.string().min(1).max(PICKING_CARD_LIMITS.text).regex(/^[^\u0000-\u001f\u007f]+$/);
/** Позиція до збору: дані каталогу (назва, варіант, артикул, фото), не покупця. */
export const PICKING_CARD_ITEM = z
  .object({
    lineId: uuid,
    title: catalogText,
    /** Варіант (модель / колір / розмір) як у Shopify, напр. «BMW F30 / Чорний». */
    variant: catalogText.nullable(),
    sku: z.string().max(80).nullable(),
    quantity: z.number().int().min(1).max(10_000),
    imageUrl: imageUrl.nullable(),
  })
  .strict();
/** Примітки картки — лише коди (текст коментаря покупця сюди НЕ потрапляє: лише ознака й кнопка «Показати» за запитом). */
export const PICKING_NOTE_CODES = ["customer_note", "urgent", "high_priority", "box_by_weight_only", "no_box_fits", "shopify_lines_pending"] as const;
export const PICKING_CARD_PAYLOAD = z
  .object({
    ...orderRef,
    priority: z.union([z.literal(0), z.literal(1), z.literal(2)]),
    items: z.array(PICKING_CARD_ITEM).min(1).max(PICKING_CARD_LIMITS.items),
    /** Комплектація з шаблонів (матеріали, вкладки): назва й кількість. */
    kit: z
      .array(z.object({ name: catalogText, quantity: z.number().int().min(1).max(10_000) }).strict())
      .max(PICKING_CARD_LIMITS.kit),
    /** Рекомендована коробка (матеріал складу) або null — не визначено. */
    box: z.object({ name: catalogText, code: z.string().max(40).nullable() }).strict().nullable(),
    notes: z.array(z.enum(PICKING_NOTE_CODES)).max(PICKING_NOTE_CODES.length),
    test: z.boolean(),
    /**
     * Позиції понад PICKING_CARD_LIMITS.items (лише коли їх відкинуто, інакше поля немає — рядки звичайних замовлень
     * не змінились): кількість позицій і штук — картка показує «… та ще N поз.» і правильне «усього» (аудит Telegram).
     */
    omittedLines: z.number().int().min(1).max(10_000).optional(),
    omittedUnits: z.number().int().min(1).max(1_000_000).optional(),
  })
  .strict();

/**
 * Що сталося з проблемою з часу попереднього сповіщення: new / worse / repeat — відкрита проблема; resolved — лише
 * INTEGRATION_ERROR, збій минув (закрито автоматично) — одне повідомлення про відновлення, якщо власника про цей збій
 * сповіщали (source-monitoring.server.ts).
 */
export const PROBLEM_ALERT_CHANGES = ["new", "worse", "repeat", "resolved"] as const;
export const PROBLEM_ALERT_PAYLOAD = z
  .object({
    issueId: uuid,
    code: issueCode,
    /** null — проблема без замовлення (помилка інтеграції). */
    orderId: uuid.nullable(),
    orderNumber: orderNumber.nullable(),
    country,
    priority: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]),
    level: z.number().int().min(0).max(9),
    change: z.enum(PROBLEM_ALERT_CHANGES),
    /** Значення умови (год або дн. — за кодом) і поріг; null — не застосовується. */
    value: count.nullable(),
    threshold: count.nullable(),
    /** Інтеграція для INTEGRATION_ERROR ("shopify" | "carrier" | "telegram"), інакше null. */
    integration: z.enum(["shopify", "carrier", "telegram"]).nullable(),
  })
  .strict();

/** Збій інтеграції в щоденному звіті: інтеграція й момент, коли детектор його виявив (без тексту помилок). */
export const DAILY_OPS_OUTAGE = z
  .object({ integration: z.enum(["shopify", "carrier", "telegram"]), since: z.string().datetime() })
  .strict();
/** Найбільше рядків збоїв інтеграцій у звіті (одна відкрита проблема на інтеграцію — їх щонайбільше три). */
export const DAILY_OPS_MAX_OUTAGES = 3;

/**
 * Щоденний короткий звіт власнику: лише кількості (без сум і персональних даних). Поля повернень, непідтвердженої
 * доставки й збоїв інтеграцій — необов'язкові: рядок черги, поставлений до оновлення, лишається дійсним (без цих рядків).
 */
export const DAILY_OPS_REPORT_PAYLOAD = z
  .object({
    /** День звіту (за Києвом) і момент побудови. */
    day: isoDate,
    builtAt: z.string().datetime(),
    newPaid: count,
    noWaybill: count,
    notHandedOver: count,
    inTransit: count,
    customs: count,
    delivered: count,
    returned: count,
    packedToday: count,
    /** Посилки, що повертаються відправнику (ознака повернення є, ще не повернулись). */
    returning: count.optional(),
    /** Повернулись і чекають, поки їх заберуть і приймуть на склад (відкриті PARCEL_RETURNED). */
    returnedAwaiting: count.optional(),
    /** Доставку не підтверджено (відкриті DELIVERY_UNCONFIRMED). */
    deliveryUnconfirmed: count.optional(),
    problems: z.object({ critical: count, high: count, normal: count, low: count }).strict(),
    integrationErrors: count,
    /** Поточні збої інтеграцій (відкриті INTEGRATION_ERROR). */
    outages: z.array(DAILY_OPS_OUTAGE).max(DAILY_OPS_MAX_OUTAGES).optional(),
  })
  .strict();

export const OUTBOX_PAYLOADS = {
  new_order: NEW_ORDER_PAYLOAD,
  address_problem: ADDRESS_PROBLEM_PAYLOAD,
  waybill_error: WAYBILL_ERROR_PAYLOAD,
  delivery_delay: DELIVERY_DELAY_PAYLOAD,
  parcel_returned: PARCEL_RETURNED_PAYLOAD,
  low_stock: LOW_STOCK_PAYLOAD,
  production_ready: PRODUCTION_READY_PAYLOAD,
  refund: REFUND_PAYLOAD,
  daily_finance_report: DAILY_REPORT_PAYLOAD,
  system_error: SYSTEM_ERROR_PAYLOAD,
  picking_card: PICKING_CARD_PAYLOAD,
  problem_alert: PROBLEM_ALERT_PAYLOAD,
  daily_ops_report: DAILY_OPS_REPORT_PAYLOAD,
  action_result: ACTION_RESULT_PAYLOAD,
  link_event: LINK_EVENT_PAYLOAD,
} as const satisfies Record<OutboxKind, z.ZodType>;

export type OutboxPayloads = { [K in OutboxKind]: z.infer<(typeof OUTBOX_PAYLOADS)[K]> };
export type NewOrderPayload = OutboxPayloads["new_order"];
export type AddressProblemPayload = OutboxPayloads["address_problem"];
export type WaybillErrorPayload = OutboxPayloads["waybill_error"];
export type DeliveryDelayPayload = OutboxPayloads["delivery_delay"];
export type ParcelReturnedPayload = OutboxPayloads["parcel_returned"];
export type LowStockPayload = OutboxPayloads["low_stock"];
export type ProductionReadyPayload = OutboxPayloads["production_ready"];
export type RefundPayload = OutboxPayloads["refund"];
export type DailyReportPayload = OutboxPayloads["daily_finance_report"];
export type SystemErrorPayload = OutboxPayloads["system_error"];
export type ActionResultPayload = OutboxPayloads["action_result"];
export type LinkEventPayload = OutboxPayloads["link_event"];
export type PickingCardPayload = OutboxPayloads["picking_card"];
export type ProblemAlertPayload = OutboxPayloads["problem_alert"];
export type DailyOpsReportPayload = OutboxPayloads["daily_ops_report"];

/** Розбір збереженого payload виду; недійсний → null. */
export function parsePayload<K extends OutboxKind>(kind: K, payload: unknown): OutboxPayloads[K] | null {
  const parsed = OUTBOX_PAYLOADS[kind].safeParse(payload);
  return parsed.success ? (parsed.data as OutboxPayloads[K]) : null;
}
