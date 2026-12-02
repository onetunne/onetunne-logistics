/**
 * Етап 8 (S8-3A): джерела подій для сповіщень (docs/stage8-design.md §10) — по одному скануванню на джерело
 * (NOTIFICATION_SOURCES). Модулі етапів 2–7 НЕ змінюються й нічого не «надсилають»: події виводяться ЧИТАННЯМ їхніх
 * таблиць (рядки з моментом події ≥ курсора джерела), а повтор відсікає ключ ідемпотентності черги (link_id, dedupe_key).
 *
 * Курсор (messenger_cursors.cursor_at) — ПОЧАТОК наступного вікна:
 *  - перший прохід (курсора немає) лише ставить курсор = зараз: старі події (історія) не надсилаються;
 *  - після проходу в момент T курсор = max(курсор, T − 10 хв): кожен прохід перечитує 10 хв перекриття, тож рядок,
 *    закомічений пізніше за момент своєї події (довга транзакція), знаходиться наступним проходом;
 *  - понад SOURCE_SCAN_LIMIT подій за прохід → курсор = момент останньої прочитаної (решта — наступним проходом);
 *  - немає жодного одержувача → курсори просто переводяться на «зараз» (fastForwardCursors), без читання таблиць.
 *
 * Ключі ідемпотентності: new_order:<замовлення>; issue:<проблема>; waybill:<відправлення>:<стан>;
 * delay:<замовлення>:<вид>:<доба Києва моменту затримки>; returned:<замовлення>; return_case:<випадок>; stock:<попередження>;
 * receipt:<надходження>; refund:<факт повернення коштів>; job:<завдання>; carrier:<проблема>; bulk:<масова операція>.
 * Payload — лише дані без персональних даних (payloads.ts; суми — лише refund).
 */
import { and, asc, eq, gte, inArray, isNotNull, ne, sql, type SQL } from "drizzle-orm";
import type { DbOrTx } from "~/db/client.server";
import {
  auditLog,
  bulkOperations,
  issues,
  jobs,
  messengerCursors,
  messengerJournal,
  orderLineItems,
  orderRefunds,
  orderReturns,
  orders,
  packagingMaterials,
  productionBatches,
  productionReceiptLines,
  productionReceipts,
  products,
  productVariants,
  shipmentEvents,
  shipments,
  stockAlerts,
  stockItems,
} from "~/db/schema";
import { delayCondition } from "~/modules/bulk-operations/filter.server";
import { DELAY_THRESHOLD_HOURS } from "~/modules/commands/limits";
import { BULK_KINDS, BULK_STATUSES, type BulkCounts, type DelayKind } from "~/modules/commands/types";
import { categoryCodeFilter } from "~/modules/problems/categories";
import { NOTIFICATION_SOURCES, type NotificationSource, type OutboxKind } from "../constants";
import type { ActionResultPayload } from "./payloads";
import { delayHours } from "./render";
import { kyivClock } from "./time";

/** Перекриття вікна: рядок, закомічений до 10 хв пізніше за момент своєї події, не губиться. */
export const SOURCE_OVERLAP_MS = 10 * 60 * 1000;
/** Найбільше рядків одного запиту за прохід (понад — курсор стає на останній прочитаний). */
export const SOURCE_SCAN_LIMIT = 500;
/** «Нове замовлення» — оформлене не раніше ніж за 3 доби до появи в застосунку (імпорт старих замовлень — не нові). */
export const NEW_ORDER_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Повернення коштів, створене в Shopify раніше за 3 доби до вікна (повторна синхронізація старого факту), — не нове. */
export const REFUND_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;
/** Результат масової операції, підтвердженої в боті, — якщо вона завершилася не раніше ніж добу тому. */
export const BULK_RESULT_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Подія для черги: вид рядка, ключ ідемпотентності, payload (без персональних даних), момент події. */
export interface NotificationEvent {
  kind: OutboxKind;
  dedupeKey: string;
  payload: Record<string, unknown>;
  /** Момент події: прив'язці, створеній пізніше, подія не надсилається (без історії). */
  at: Date;
  /** Лише для action_result: одержувач — ця прив'язка (ініціатор дії в боті). */
  linkId?: string;
}

export interface ScanWindow {
  /** Початок вікна (курсор джерела), включно. */
  from: Date;
  now: Date;
  limit: number;
}

export interface ScanResult {
  events: NotificationEvent[];
  /** Запит обрізано межею: момент останнього прочитаного рядка (курсор стане сюди), інакше null. */
  truncatedAt: Date | null;
}

const ts = (d: Date): SQL => sql`${d.toISOString()}::timestamptz`;
const epochMs = (expr: SQL): SQL<number> => sql<number>`(extract(epoch from (${expr})) * 1000)::float8`.mapWith(Number);

/** Код країни ISO (2 латинські літери) або null. */
function countryOf(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{2}$/.test(v) ? v : null;
}

/** Момент останнього рядка, якщо запит упорався в межу. */
function truncation<T>(rows: readonly T[], limit: number, at: (row: T) => Date): Date | null {
  return rows.length >= limit && rows.length > 0 ? at(rows[rows.length - 1]!) : null;
}

/** Найраніший момент обрізання серед запитів джерела (решта — наступним проходом). */
function earliest(...values: Array<Date | null>): Date | null {
  const set = values.filter((v): v is Date => v !== null);
  return set.length === 0 ? null : new Date(Math.min(...set.map((d) => d.getTime())));
}

const orderRef = (row: { orderId: string; orderNumber: string; country: string | null }) => ({
  orderId: row.orderId,
  orderNumber: row.orderNumber,
  country: countryOf(row.country),
});

// ---------------------------------------------------------------------------------------------------------------
// Сканери джерел
// ---------------------------------------------------------------------------------------------------------------

/**
 * Посилання на стовпець для корельованого підзапиту в ПЕРЕЛІКУ полів запиту з однієї таблиці: Drizzle замінює стовпці
 * верхнього рівня такого виразу на неповні імена ("id" → у підзапиті це був би стовпець підзапиту), вкладений SQL — ні.
 */
const qualified = (column: SQL | typeof orders.id): SQL => sql`${column}`;

/** Нові замовлення: orders.created_at у вікні; не скасовані, не імпорт старих (аудит shopify.order_imported). */
async function scanOrders(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const rows = await db
    .select({
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      country: orders.shipCountryCode,
      test: orders.shopifyTest,
      at: orders.createdAt,
      items: sql<number>`(select count(*)::int from ${orderLineItems} li where li.order_id = ${qualified(orders.id)})`.mapWith(Number),
    })
    .from(orders)
    .where(
      and(
        gte(orders.createdAt, w.from),
        // Надлишкова межа за placed_at (є індекс orders_placed_at_idx; created_at індексу не має) — та сама вибірка.
        gte(orders.placedAt, new Date(w.from.getTime() - NEW_ORDER_MAX_AGE_MS)),
        ne(orders.status, "cancelled"),
        sql`${orders.placedAt} >= ${orders.createdAt} - make_interval(secs => ${NEW_ORDER_MAX_AGE_MS / 1000}::int)`,
        sql`not exists (select 1 from ${auditLog} a where a.entity_type = 'order' and a.entity_id = ${orders.id}::text and a.action = 'shopify.order_imported')`,
      ),
    )
    .orderBy(asc(orders.createdAt))
    .limit(w.limit);
  return {
    events: rows.map((r) => ({
      kind: "new_order" as const,
      dedupeKey: `new_order:${r.orderId}`,
      payload: { ...orderRef(r), items: r.items, test: r.test },
      at: r.at,
    })),
    truncatedAt: truncation(rows, w.limit, (r) => r.at),
  };
}

/** Коди проблем з адресою, телефоном і контактом (категорії розділу «Проблеми»). */
export const ADDRESS_PROBLEM_CODES: readonly string[] = (["address", "phone", "contact"] as const).flatMap((c) => {
  const f = categoryCodeFilter(c);
  return "include" in f ? f.include : [];
});

/** Нові ВІДКРИТІ проблеми рівня «помилка» з адресою / телефоном / контактом (issues.created_at у вікні). */
async function scanIssues(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const rows = await db
    .select({ issueId: issues.id, code: issues.code, at: issues.createdAt, orderId: orders.id, orderNumber: orders.orderNumber, country: orders.shipCountryCode })
    .from(issues)
    .innerJoin(orders, eq(orders.id, issues.orderId))
    .where(
      and(
        gte(issues.createdAt, w.from),
        eq(issues.status, "open"),
        eq(issues.severity, "error"),
        inArray(issues.code, [...ADDRESS_PROBLEM_CODES]),
        ne(orders.status, "cancelled"),
      ),
    )
    .orderBy(asc(issues.createdAt))
    .limit(w.limit);
  return {
    events: rows.map((r) => ({
      kind: "address_problem" as const,
      dedupeKey: `issue:${r.issueId}`,
      payload: { ...orderRef(r), issueId: r.issueId, code: r.code },
      at: r.at,
    })),
    truncatedAt: truncation(rows, w.limit, (r) => r.at),
  };
}

/**
 * Помилки створення накладних (shipments.updated_at у вікні): failed — перевізник відхилив дані (подія rejected) або
 * накладну точно не створено (окрім ручного підтвердження людиною «не створено»); unknown — лише коли вже потрібен ручний
 * розгляд (подія manual_review_required; проміжне unknown під час звірки — ні).
 */
async function scanShipments(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const hasEvent = (type: string) =>
    sql<boolean>`exists (select 1 from ${shipmentEvents} e where e.shipment_id = ${shipments.id} and e.type = ${type})`.mapWith(Boolean);
  const rows = await db
    .select({
      shipmentId: shipments.id,
      status: shipments.status,
      at: shipments.updatedAt,
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      country: orders.shipCountryCode,
      rejected: hasEvent("rejected"),
      manualReview: hasEvent("manual_review_required"),
    })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        gte(shipments.updatedAt, w.from),
        sql`((${shipments.status} = 'failed' and coalesce(${shipments.lastError}, '') <> 'confirmed_not_created_manually') or ${shipments.status} = 'unknown')`,
      ),
    )
    .orderBy(asc(shipments.updatedAt))
    .limit(w.limit);
  const events: NotificationEvent[] = [];
  for (const r of rows) {
    if (r.status === "unknown" && !r.manualReview) continue;
    const reason = r.status === "unknown" ? "manual_review" : r.rejected ? "rejected" : "not_created";
    events.push({
      kind: "waybill_error",
      dedupeKey: `waybill:${r.shipmentId}:${r.status}`,
      payload: { ...orderRef(r), shipmentId: r.shipmentId, status: r.status, reason },
      at: r.at,
    });
  }
  return { events, truncatedAt: truncation(rows, w.limit, (r) => r.at) };
}

/**
 * Момент, з якого замовлення затримане (той самий поріг, що delayCondition — commands/limits.ts):
 * waiting_waybill — оформлено + поріг, але не раніше останнього завершення накладної (скасовано / не створено);
 * waiting_handover — накладну створено + поріг; tracking_stale — останній статус перевізника (або передача) + поріг;
 * delivery_problem — перехід замовлення в «проблему доставки» (аудит order.status_changed).
 */
function delayStartSql(kind: DelayKind): SQL {
  const hours = (k: keyof typeof DELAY_THRESHOLD_HOURS) => sql`make_interval(hours => ${DELAY_THRESHOLD_HOURS[k]}::int)`;
  switch (kind) {
    case "waiting_waybill":
      return sql`greatest(${orders.placedAt} + ${hours("waiting_waybill")}, coalesce((select max(s.updated_at) from ${shipments} s
        where s.order_id = ${orders.id} and s.status in ('failed', 'cancelled')), ${orders.placedAt}))`;
    case "waiting_handover":
      return sql`((select max(s.created_at) from ${shipments} s where s.order_id = ${orders.id} and s.status = 'created'
        and s.handed_over_at is null) + ${hours("waiting_handover")})`;
    case "tracking_stale":
      return sql`((select max(coalesce(s.carrier_status_at, s.handed_over_at)) from ${shipments} s where s.order_id = ${orders.id}
        and s.status = 'created' and s.handed_over_at is not null) + ${hours("tracking_stale")})`;
    case "delivery_problem":
      return sql`(select max(a.created_at) from ${auditLog} a where a.entity_type = 'order' and a.entity_id = ${orders.id}::text
        and a.action = 'order.status_changed' and a.details->>'to' = 'delivery_problem')`;
  }
}

const DELAY_SCAN_KINDS: readonly DelayKind[] = ["waiting_waybill", "waiting_handover", "tracking_stale", "delivery_problem"];

/** Затримки: замовлення, що СТАЛИ затриманими у вікні (момент початку затримки ≥ курсора) і досі затримані. */
async function scanDelays(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const events: NotificationEvent[] = [];
  const truncated: Array<Date | null> = [];
  for (const kind of DELAY_SCAN_KINDS) {
    const start = delayStartSql(kind);
    const rows = await db
      .select({ orderId: orders.id, orderNumber: orders.orderNumber, country: orders.shipCountryCode, atMs: epochMs(start) })
      .from(orders)
      .where(and(delayCondition(kind, w.now), sql`(${start}) >= ${ts(w.from)}`))
      .orderBy(sql`(${start}) asc`)
      .limit(w.limit);
    for (const r of rows) {
      const at = new Date(r.atMs);
      events.push({
        kind: "delivery_delay",
        dedupeKey: `delay:${r.orderId}:${kind}:${kyivClock(at).date}`,
        payload: { ...orderRef(r), delay: kind, hours: delayHours(kind) },
        at,
      });
    }
    truncated.push(truncation(rows, w.limit, (r) => new Date(r.atMs)));
  }
  return { events, truncatedAt: earliest(...truncated) };
}

/** Види випадків повернення, за якими посилка повертається (лише повернення коштів / втрата — ні). */
const PARCEL_RETURN_KINDS = ["customer_return", "carrier_return", "refused", "other"] as const;

/** Повернення посилок: статус замовлення «Повернено» (аудит переходу) і нові випадки повернення з посилкою. */
async function scanReturns(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const lastAt = sql`max(${auditLog.createdAt})`;
  const byTracking = await db
    .select({ orderId: orders.id, orderNumber: orders.orderNumber, country: orders.shipCountryCode, atMs: epochMs(lastAt) })
    .from(auditLog)
    .innerJoin(orders, sql`${orders.id}::text = ${auditLog.entityId}`)
    .where(
      and(
        eq(auditLog.entityType, "order"),
        eq(auditLog.action, "order.status_changed"),
        sql`${auditLog.details}->>'to' = 'returned'`,
        gte(auditLog.createdAt, w.from),
      ),
    )
    .groupBy(orders.id, orders.orderNumber, orders.shipCountryCode)
    .orderBy(sql`${lastAt} asc`)
    .limit(w.limit);
  const cases = await db
    .select({
      caseId: orderReturns.id,
      kind: orderReturns.kind,
      reason: orderReturns.reasonCode,
      at: orderReturns.createdAt,
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      country: orders.shipCountryCode,
    })
    .from(orderReturns)
    .innerJoin(orders, eq(orders.id, orderReturns.orderId))
    .where(and(gte(orderReturns.createdAt, w.from), inArray(orderReturns.kind, [...PARCEL_RETURN_KINDS])))
    .orderBy(asc(orderReturns.createdAt))
    .limit(w.limit);
  const events: NotificationEvent[] = [
    ...byTracking.map((r) => ({
      kind: "parcel_returned" as const,
      dedupeKey: `returned:${r.orderId}`,
      payload: { ...orderRef(r), source: "tracking" },
      at: new Date(r.atMs),
    })),
    ...cases.map((r) => ({
      kind: "parcel_returned" as const,
      dedupeKey: `return_case:${r.caseId}`,
      payload: { ...orderRef(r), source: "case", caseId: r.caseId, kind: r.kind, reason: r.reason },
      at: r.at,
    })),
  ];
  return {
    events,
    truncatedAt: earliest(
      truncation(byTracking, w.limit, (r) => new Date(r.atMs)),
      truncation(cases, w.limit, (r) => r.at),
    ),
  };
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : null);

/** Назва позиції складу: товар + варіант + артикул або матеріал + код (дані каталогу, ≤ 120 символів). */
function stockItemLabel(r: { productTitle: string | null; variantTitle: string | null; sku: string | null; materialName: string | null; materialCode: string | null }): string {
  const variant = r.variantTitle && r.variantTitle !== "Default Title" ? r.variantTitle : null;
  const parts = r.productTitle
    ? [r.productTitle, variant, r.sku ? `(${r.sku})` : null]
    : [r.materialName ?? r.materialCode ?? "—", r.materialName && r.materialCode ? `(${r.materialCode})` : null];
  const label = parts.filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || "—";
  return Array.from(label).slice(0, 120).join("");
}

/** Низькі залишки: нові ВІДКРИТІ попередження складу (stock_alerts.created_at у вікні; одне відкрите на позицію й вид). */
async function scanStockAlerts(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const rows = await db
    .select({
      alertId: stockAlerts.id,
      stockItemId: stockAlerts.stockItemId,
      alertKind: stockAlerts.kind,
      details: stockAlerts.details,
      at: stockAlerts.createdAt,
      productTitle: products.title,
      variantTitle: productVariants.title,
      sku: productVariants.sku,
      materialName: packagingMaterials.name,
      materialCode: packagingMaterials.code,
    })
    .from(stockAlerts)
    .innerJoin(stockItems, eq(stockItems.id, stockAlerts.stockItemId))
    .leftJoin(productVariants, eq(productVariants.id, stockItems.variantId))
    .leftJoin(products, eq(products.id, productVariants.productId))
    .leftJoin(packagingMaterials, eq(packagingMaterials.id, stockItems.materialId))
    .where(and(gte(stockAlerts.createdAt, w.from), eq(stockAlerts.status, "open")))
    .orderBy(asc(stockAlerts.createdAt))
    .limit(w.limit);
  return {
    events: rows.map((r) => {
      const d = r.details ?? {};
      const onHand = num(d.onHand) ?? 0;
      const reserved = Math.max(0, num(d.reserved) ?? 0);
      const threshold = num(d.threshold);
      return {
        kind: "low_stock" as const,
        dedupeKey: `stock:${r.alertId}`,
        payload: {
          alertId: r.alertId,
          stockItemId: r.stockItemId,
          alertKind: r.alertKind,
          label: stockItemLabel(r),
          onHand,
          reserved,
          available: num(d.available) ?? onHand - reserved,
          threshold: threshold !== null && threshold >= 0 ? threshold : null,
        },
        at: r.at,
      };
    }),
    truncatedAt: truncation(rows, w.limit, (r) => r.at),
  };
}

/** Надходження з виробництва (production_receipts.received_at у вікні): номер партії, прийнято / брак, стан партії. */
async function scanProduction(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const qty = (col: SQL) => sql<number>`coalesce((select sum(${col})::int from ${productionReceiptLines} l where l.receipt_id = ${productionReceipts.id}), 0)`.mapWith(Number);
  const rows = await db
    .select({
      receiptId: productionReceipts.id,
      batchId: productionBatches.id,
      batchNumber: productionBatches.number,
      status: productionBatches.status,
      at: productionReceipts.receivedAt,
      good: qty(sql`l.good_qty`),
      defective: qty(sql`l.defective_qty`),
    })
    .from(productionReceipts)
    .innerJoin(productionBatches, eq(productionBatches.id, productionReceipts.batchId))
    .where(gte(productionReceipts.receivedAt, w.from))
    .orderBy(asc(productionReceipts.receivedAt))
    .limit(w.limit);
  return {
    events: rows.map((r) => ({
      kind: "production_ready" as const,
      dedupeKey: `receipt:${r.receiptId}`,
      payload: { receiptId: r.receiptId, batchId: r.batchId, batchNumber: r.batchNumber, good: r.good, defective: r.defective, status: r.status },
      at: r.at,
    })),
    truncatedAt: truncation(rows, w.limit, (r) => r.at),
  };
}

/**
 * Повернення коштів (лише власник): факт order_refunds, отриманий у вікні (fetched_at), створений у Shopify не раніше
 * ніж за 3 доби до вікна (повторна синхронізація старого факту — не нове повернення). Сума — у валюті магазину.
 */
async function scanRefunds(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const happened = sql`coalesce(${orderRefunds.createdAtShopify}, ${orderRefunds.processedAt}, ${orderRefunds.fetchedAt})`;
  const rows = await db
    .select({
      refundId: orderRefunds.id,
      amount: orderRefunds.total,
      currency: orderRefunds.currency,
      fetchedAt: orderRefunds.fetchedAt,
      atMs: epochMs(happened),
      orderId: orders.id,
      orderNumber: orders.orderNumber,
      country: orders.shipCountryCode,
    })
    .from(orderRefunds)
    .innerJoin(orders, eq(orders.id, orderRefunds.orderId))
    .where(and(gte(orderRefunds.fetchedAt, w.from), sql`${happened} >= ${ts(new Date(w.from.getTime() - REFUND_MAX_AGE_MS))}`))
    .orderBy(asc(orderRefunds.fetchedAt))
    .limit(w.limit);
  return {
    events: rows.map((r) => ({
      kind: "refund" as const,
      dedupeKey: `refund:${r.refundId}`,
      payload: { ...orderRef(r), refundId: r.refundId, amount: String(r.amount), currency: String(r.currency).trim().toUpperCase() },
      at: new Date(r.atMs),
    })),
    truncatedAt: truncation(rows, w.limit, (r) => r.fetchedAt),
  };
}

const JOB_TYPE_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const CARRIER_CODE_RE = /^[a-z][a-z0-9_.-]{0,40}$/;

/** Критичні помилки (лише власник): фонові завдання, що остаточно не вдалися (dead), і недоступний перевізник. */
async function scanSystem(db: DbOrTx, w: ScanWindow): Promise<ScanResult> {
  const dead = await db
    .select({ jobId: jobs.id, type: jobs.type, attempts: jobs.attempts, at: jobs.updatedAt })
    .from(jobs)
    .where(and(eq(jobs.status, "dead"), gte(jobs.updatedAt, w.from)))
    .orderBy(asc(jobs.updatedAt))
    .limit(w.limit);
  const carrier = await db
    .select({ issueId: issues.id, at: issues.createdAt, carrier: shipments.carrierCode, orderId: orders.id, orderNumber: orders.orderNumber, country: orders.shipCountryCode })
    .from(issues)
    .innerJoin(orders, eq(orders.id, issues.orderId))
    .leftJoin(shipments, eq(shipments.id, issues.shipmentId))
    .where(and(eq(issues.code, "CARRIER_UNAVAILABLE"), eq(issues.status, "open"), gte(issues.createdAt, w.from)))
    .orderBy(asc(issues.createdAt))
    .limit(w.limit);
  const events: NotificationEvent[] = [
    ...dead.map((r) => ({
      kind: "system_error" as const,
      dedupeKey: `job:${r.jobId}`,
      payload: { source: "job", jobId: r.jobId, jobType: JOB_TYPE_RE.test(r.type) ? r.type : "unknown", attempts: Math.max(0, r.attempts) },
      at: r.at,
    })),
    ...carrier.map((r) => ({
      kind: "system_error" as const,
      dedupeKey: `carrier:${r.issueId}`,
      payload: { source: "carrier", issueId: r.issueId, ...orderRef(r), carrier: r.carrier && CARRIER_CODE_RE.test(r.carrier) ? r.carrier : null },
      at: r.at,
    })),
  ];
  return {
    events,
    truncatedAt: earliest(
      truncation(dead, w.limit, (r) => r.at),
      truncation(carrier, w.limit, (r) => r.at),
    ),
  };
}

export const SOURCE_SCANNERS: Readonly<Record<NotificationSource, (db: DbOrTx, w: ScanWindow) => Promise<ScanResult>>> = {
  orders: scanOrders,
  issues: scanIssues,
  shipments: scanShipments,
  delays: scanDelays,
  returns: scanReturns,
  stock_alerts: scanStockAlerts,
  production: scanProduction,
  refunds: scanRefunds,
  system: scanSystem,
};

// ---------------------------------------------------------------------------------------------------------------
// Результати масових операцій, підтверджених у боті (без курсора: вікно доби + ключ bulk:<операція>)
// ---------------------------------------------------------------------------------------------------------------

const BULK_RESULT_STATUSES = ["completed", "completed_with_errors", "failed", "cancelled"] as const;

/**
 * Масова операція, підтверджена в боті (рядок журналу бота з ціллю bulk_operation від того самого актора), що завершилася
 * за останню добу → action_result ініціатору (прив'язка з журналу). Без курсора: повтор відсікає ключ bulk:<операція>.
 */
export async function scanBulkResults(db: DbOrTx, now: Date): Promise<NotificationEvent[]> {
  const since = new Date(now.getTime() - BULK_RESULT_WINDOW_MS);
  const rows = await db
    .select({
      operationId: bulkOperations.id,
      kind: bulkOperations.kind,
      status: bulkOperations.status,
      itemCount: bulkOperations.itemCount,
      counts: bulkOperations.counts,
      finishedAt: bulkOperations.finishedAt,
      linkId: messengerJournal.linkId,
    })
    .from(messengerJournal)
    .innerJoin(bulkOperations, eq(bulkOperations.id, messengerJournal.targetId))
    .where(
      and(
        eq(messengerJournal.targetType, "bulk_operation"),
        isNotNull(messengerJournal.linkId),
        gte(messengerJournal.at, new Date(since.getTime() - BULK_RESULT_WINDOW_MS)),
        inArray(messengerJournal.outcome, ["ok", "confirmed"]),
        sql`${messengerJournal.actorId} = ${bulkOperations.actorId}`,
        isNotNull(bulkOperations.confirmedAt),
        inArray(bulkOperations.status, [...BULK_RESULT_STATUSES]),
        gte(bulkOperations.finishedAt, since),
      ),
    )
    .limit(SOURCE_SCAN_LIMIT);
  const seen = new Set<string>();
  const events: NotificationEvent[] = [];
  for (const r of rows) {
    if (!r.linkId || !r.finishedAt) continue;
    const key = `${r.operationId}|${r.linkId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (!(BULK_KINDS as readonly string[]).includes(r.kind) || !(BULK_STATUSES as readonly string[]).includes(r.status)) continue;
    const c: Partial<BulkCounts> = r.counts ?? {};
    const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0);
    const payload: ActionResultPayload = {
      operationId: r.operationId,
      bulkKind: r.kind,
      status: r.status,
      total: n(r.itemCount),
      done: n(c.done),
      alreadyExists: n(c.alreadyExists),
      skipped: n(c.skipped),
      failed: n(c.failed),
    };
    events.push({ kind: "action_result", dedupeKey: `bulk:${r.operationId}`, payload, at: r.finishedAt, linkId: r.linkId });
  }
  return events;
}

// ---------------------------------------------------------------------------------------------------------------
// Курсори
// ---------------------------------------------------------------------------------------------------------------

export async function readCursor(db: DbOrTx, source: NotificationSource): Promise<Date | null> {
  const [row] = await db.select({ at: messengerCursors.cursorAt }).from(messengerCursors).where(eq(messengerCursors.source, source));
  return row?.at ?? null;
}

/** Курсор = max(поточний, to). Відсутній рядок створюється. */
export async function advanceCursor(db: DbOrTx, source: NotificationSource, to: Date, now: Date): Promise<void> {
  await db
    .insert(messengerCursors)
    .values({ source, cursorAt: to, updatedAt: now })
    .onConflictDoUpdate({
      target: messengerCursors.source,
      set: { cursorAt: sql`greatest(${messengerCursors.cursorAt}, excluded.cursor_at)`, updatedAt: now },
    });
}

/** Перший прохід джерела: курсор = зараз (історія не надсилається). Паралельний прохід — без змін. */
async function initCursor(db: DbOrTx, source: NotificationSource, now: Date): Promise<boolean> {
  const rows = await db.insert(messengerCursors).values({ source, cursorAt: now, updatedAt: now }).onConflictDoNothing().returning({ source: messengerCursors.source });
  return rows.length > 0;
}

/** Немає одержувачів: курсори джерел → «зараз» (без читання таблиць; пізніший одержувач не отримає історію). */
export async function fastForwardCursors(db: DbOrTx, now: Date, sources: readonly NotificationSource[] = NOTIFICATION_SOURCES): Promise<void> {
  for (const source of sources) await advanceCursor(db, source, now, now);
}

/** Останній прохід будь-якого джерела (для обмеження частоти «насоса» демо). */
export async function lastScanAt(db: DbOrTx): Promise<Date | null> {
  const [row] = await db.select({ at: sql<Date | null>`max(${messengerCursors.updatedAt})`.mapWith((v) => (v ? new Date(v as string) : null)) }).from(messengerCursors);
  return row?.at ?? null;
}

export type SourceScan =
  | { initialized: true; events: []; nextCursor: null }
  | { initialized: false; events: NotificationEvent[]; nextCursor: Date };

/** Один прохід джерела: перший — лише курсор; інакше події вікна [курсор, …) і наступний курсор (запис — після черги). */
export async function scanSource(db: DbOrTx, source: NotificationSource, now: Date, limit = SOURCE_SCAN_LIMIT): Promise<SourceScan> {
  const cursor = await readCursor(db, source);
  if (!cursor) {
    await initCursor(db, source, now);
    return { initialized: true, events: [], nextCursor: null };
  }
  const result = await SOURCE_SCANNERS[source](db, { from: cursor, now, limit });
  const nextCursor = result.truncatedAt ?? new Date(now.getTime() - SOURCE_OVERLAP_MS);
  return { initialized: false, events: result.events, nextCursor };
}
