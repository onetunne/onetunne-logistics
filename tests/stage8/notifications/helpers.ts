/**
 * Етап 8 (S8-3A): помічники тестів сповіщень. Дані вигадані: прив'язки — справжній потік ядра (код у «застосунку» →
 * /start <код>, tests/stage8/core/helpers.ts linkChat), чати — вигадані числа або "sim-…"; події — рядки таблиць етапів 2–7,
 * вставлені тестом із явним моментом (годинник тестів — «майбутнє» відносно бази, кожен тест — свій день).
 * Справжній Telegram не викликається (транспорт — запис у пам'ять або симулятор у базі).
 */
import { createHash, randomUUID } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  auditLog,
  bulkOperations,
  issues,
  jobs,
  messengerCursors,
  messengerJournal,
  messengerLinks,
  messengerOutbox,
  orderLineItems,
  orderRefunds,
  orderReturns,
  orders,
  productionBatchLines,
  productionBatches,
  productionReceiptLines,
  productionReceipts,
  productVariants,
  shipmentEvents,
  shipments,
  stockAlerts,
  stockItems,
  warehouses,
} from "~/db/schema";
import { SYSTEM_ACTOR } from "~/domain/permissions";
import type { CoreDeps } from "~/modules/messenger/core.server";
import { runNotifyPass, type NotifyPassOptions } from "~/modules/messenger/notifications/notify.server";
import { sendOutboxBatch, type SenderDeps } from "~/modules/messenger/notifications/sender.server";
import type { MessengerTransport, OutAction } from "~/modules/messenger/types";
import type { AppMode } from "~/server/types";
import type { TestEnv } from "../../helpers";
import { OWNER_IDS, RecordingTransport } from "../core/helpers";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const MIN_MS = 60 * 1000;

/**
 * Годинник тестів: кожен тест — новий момент у майбутньому з кроком 10 діб (події попередніх тестів для нього — історія;
 * пороги затримок 48 год / 72 год / 7 діб замовлень попередніх тестів не потрапляють у вікно поточного).
 */
const BASE = Date.now() + 60 * MIN_MS;
let dayN = 0;
export function nextDay(): Date {
  dayN += 1;
  return new Date(BASE + dayN * 10 * DAY_MS);
}
export const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);

/** Прохід сповіщень у режимі світу (адреси доставні; щоденні звіти — лише коли просить тест). */
export function pass(env: TestEnv, mode: AppMode, now: Date, opts: Partial<NotifyPassOptions> = {}) {
  return runNotifyPass({
    ctx: { ...env.ctx(SYSTEM_ACTOR), mode, now: () => now },
    ownerIds: OWNER_IDS,
    now,
    deliverable: () => true,
    dailyReports: false,
    ...opts,
  });
}

/** Прохід відправника з транспортом-записом (без пауз: керований годинник темпу). */
export function send(env: TestEnv, mode: AppMode, now: Date, transport: MessengerTransport, opts: Partial<SenderDeps> = {}) {
  let t = 0;
  return sendOutboxBatch({
    db: env.handle.db,
    mode,
    ownerIds: OWNER_IDS,
    now: () => now,
    transportFor: () => transport,
    clockMs: () => t,
    sleep: async (ms) => {
      t += ms;
    },
    ...opts,
  });
}

/** Скидає стан сповіщень (черга, курсори, рядки журналу сповіщень). */
/**
 * Конвеєрні тести етапу 8 перевіряють «🆕 Нове замовлення» і в чаті працівника. Картка комплектації типово замінює його
 * (prefEnabled — одне повідомлення на замовлення; правило — tests/stage8/notifications/rules-render.test.ts), тож тут
 * прив'язка працівника вмикає «Нове замовлення» ЯВНО — так, як це зробив би сам працівник у налаштуваннях.
 */
export async function optInNewOrders(env: TestEnv, linkId: string): Promise<void> {
  await env.handle.db
    .update(messengerLinks)
    .set({ notificationPrefs: sql`${messengerLinks.notificationPrefs} || '{"new_order": true}'::jsonb` })
    .where(eq(messengerLinks.id, linkId));
}

export async function resetNotify(env: TestEnv): Promise<void> {
  const db = env.handle.db;
  await db.delete(messengerOutbox);
  await db.delete(messengerCursors);
  await db.delete(messengerJournal).where(eq(messengerJournal.kind, "notification"));
  // Позначка «чат недоступний» (відправник після 403 / «chat not found») — у кожного тесту своя.
  await db.update(messengerLinks).set({ blockedAt: null, blockedCode: null });
}

export async function outbox(env: TestEnv, filter: { linkId?: string; kind?: string } = {}) {
  return env.handle.db
    .select()
    .from(messengerOutbox)
    .where(and(filter.linkId ? eq(messengerOutbox.linkId, filter.linkId) : undefined, filter.kind ? eq(messengerOutbox.kind, filter.kind as never) : undefined))
    .orderBy(asc(messengerOutbox.createdAt), asc(messengerOutbox.dedupeKey));
}

/** Усі тексти (HTML) повідомлень, доставлених транспортом-записом. */
export function sentHtml(transport: RecordingTransport, address?: string): string[] {
  return transport.sent(address).flatMap((a: OutAction) => (a.kind === "message" ? [a.html] : []));
}

/** Перемотати момент прив'язки (щоденний звіт: «прив'язка існувала в момент звіту»). */
export async function setLinkedAt(env: TestEnv, linkId: string, at: Date): Promise<void> {
  await env.handle.db.update(messengerLinks).set({ linkedAt: at }).where(eq(messengerLinks.id, linkId));
}

// ---------------------------------------------------------------------------------------------------------------
// Події (вигадані рядки таблиць етапів 2–7)
// ---------------------------------------------------------------------------------------------------------------

let orderSeq = 0;
const uniq = () => `${process.pid}${Date.now() % 100000}${++orderSeq}`;

/** Вигадані персональні дані замовлень, створених тестами (не повинні з'явитися в жодному сповіщенні). */
export const FICTIONAL_PII = {
  email: "olena.fictional@example.invalid",
  contactPhone: "+380671112233",
  shipFirstName: "Олена",
  shipLastName: "Вигаданко",
  shipAddress1: "вул. Неіснуюча, 17",
  shipAddress2: "кв. 42",
  shipCity: "Тестоград",
  shipPostalCode: "99887",
  shipPhone: "+4915112345678",
  note: "Подзвоніть Олені перед доставкою",
} as const;

export async function insertOrder(
  env: TestEnv,
  opts: { createdAt: Date; placedAt?: Date; status?: (typeof orders.$inferInsert)["status"]; country?: string | null; items?: number; test?: boolean } ,
): Promise<{ id: string; number: string }> {
  const number = `#T${uniq()}`;
  const [row] = await env.handle.db
    .insert(orders)
    .values({
      source: "demo",
      orderNumber: number,
      status: opts.status ?? "paid",
      currency: "EUR",
      subtotal: "10.00",
      total: "10.00",
      ...FICTIONAL_PII,
      shipCountryCode: opts.country === undefined ? "DE" : opts.country,
      shopifyTest: opts.test ?? false,
      placedAt: opts.placedAt ?? opts.createdAt,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
    })
    .returning({ id: orders.id });
  const items = opts.items ?? 1;
  if (items > 0) {
    await env.handle.db.insert(orderLineItems).values(
      Array.from({ length: items }, (_, i) => ({ orderId: row!.id, title: `Fictional item ${i + 1}`, quantity: 1, unitPrice: "10.00", currency: "EUR", position: i })),
    );
  }
  return { id: row!.id, number };
}

export async function insertIssue(
  env: TestEnv,
  orderId: string,
  opts: { code: string; createdAt: Date; severity?: "error" | "warning"; status?: "open" | "resolved"; shipmentId?: string | null; params?: Record<string, string> },
): Promise<string> {
  const [row] = await env.handle.db
    .insert(issues)
    .values({
      orderId,
      shipmentId: opts.shipmentId ?? null,
      code: opts.code,
      severity: opts.severity ?? "error",
      status: opts.status ?? "open",
      params: opts.params ?? {},
      fingerprint: `${orderId}:${opts.code}:${randomUUID()}`,
      createdAt: opts.createdAt,
      updatedAt: opts.createdAt,
      ...(opts.status === "resolved" ? { resolvedAt: opts.createdAt } : {}),
    })
    .returning({ id: issues.id });
  return row!.id;
}

export async function insertShipment(
  env: TestEnv,
  orderId: string,
  opts: { status: "failed" | "unknown" | "created" | "cancelled"; at: Date; events?: string[]; lastError?: string | null; createdAt?: Date; handedOverAt?: Date | null; carrierStatusAt?: Date | null },
): Promise<string> {
  const id = randomUUID();
  await env.handle.db.insert(shipments).values({
    id,
    orderId,
    carrierCode: "test",
    mode: "test",
    status: opts.status,
    carrierReference: `OT-FICT-${id.slice(0, 8)}`,
    waybillNumber: `WB${id.replace(/-/g, "").slice(0, 12).toUpperCase()}`,
    trackingNumber: `TRK${id.replace(/-/g, "").slice(0, 12).toUpperCase()}`,
    lastError: opts.lastError ?? (opts.status === "failed" ? "carrier said: recipient Олена Вигаданко unknown" : null),
    createdBy: "test-owner",
    createdAt: opts.createdAt ?? opts.at,
    updatedAt: opts.at,
    handedOverAt: opts.handedOverAt ?? null,
    carrierStatusAt: opts.carrierStatusAt ?? null,
  });
  for (const type of opts.events ?? []) await env.handle.db.insert(shipmentEvents).values({ shipmentId: id, type, message: "free carrier text Олена" });
  return id;
}

export async function insertAudit(env: TestEnv, opts: { action: string; entityType: string; entityId: string; details: Record<string, unknown>; at: Date }): Promise<void> {
  await env.handle.db.insert(auditLog).values({
    actorType: "system",
    actorId: "system",
    action: opts.action,
    entityType: opts.entityType,
    entityId: opts.entityId,
    details: opts.details,
    createdAt: opts.at,
  });
}

export async function insertReturnCase(
  env: TestEnv,
  orderId: string,
  opts: { at: Date; kind?: (typeof orderReturns.$inferInsert)["kind"]; reason?: (typeof orderReturns.$inferInsert)["reasonCode"] },
): Promise<string> {
  const [row] = await env.handle.db
    .insert(orderReturns)
    .values({
      orderId,
      kind: opts.kind ?? "customer_return",
      reasonCode: opts.reason ?? "defective",
      reasonNote: "Олена каже: не підійшов розмір",
      source: "manual",
      sourceKey: `ret:manual:${randomUUID()}`,
      firstSignalAt: opts.at,
      createdBy: "test-owner",
      createdAt: opts.at,
      updatedAt: opts.at,
    })
    .returning({ id: orderReturns.id });
  return row!.id;
}

/** Позиція складу (товар) і склад з демо-даних (для попереджень). */
export async function anyStockItem(env: TestEnv): Promise<{ stockItemId: string; warehouseId: string; variantId: string }> {
  const [item] = await env.handle.db
    .select({ stockItemId: stockItems.id, variantId: stockItems.variantId })
    .from(stockItems)
    .where(eq(stockItems.kind, "product"))
    .limit(1);
  const [wh] = await env.handle.db.select({ id: warehouses.id }).from(warehouses).limit(1);
  return { stockItemId: item!.stockItemId, warehouseId: wh!.id, variantId: item!.variantId! };
}

export async function insertStockAlert(
  env: TestEnv,
  opts: { at: Date; kind?: "low_stock" | "out_of_stock" | "negative_on_hand" | "oversold" },
): Promise<string> {
  const item = await anyStockItem(env);
  const kind = opts.kind ?? "low_stock";
  // Одне відкрите попередження на позицію й вид (частковий унікальний індекс) — попередні закриваються.
  await env.handle.db
    .update(stockAlerts)
    .set({ status: "resolved", resolvedAt: opts.at })
    .where(and(eq(stockAlerts.stockItemId, item.stockItemId), eq(stockAlerts.kind, kind), eq(stockAlerts.status, "open")));
  const [row] = await env.handle.db
    .insert(stockAlerts)
    .values({ stockItemId: item.stockItemId, warehouseId: item.warehouseId, kind, status: "open", details: { onHand: 3, reserved: 1, available: 2, threshold: 5 }, createdAt: opts.at })
    .returning({ id: stockAlerts.id });
  return row!.id;
}

export async function insertReceipt(env: TestEnv, opts: { at: Date; good?: number; defective?: number }): Promise<{ receiptId: string; batchNumber: string }> {
  const db = env.handle.db;
  const [variant] = await db.select({ id: productVariants.id }).from(productVariants).limit(1);
  const number = `PB-2099-${String(++orderSeq).padStart(4, "0")}${process.pid % 100}`;
  const [batch] = await db
    .insert(productionBatches)
    .values({ number, title: "Партія для Олени Вигаданко", status: "received", manufacturer: "Майстер Олена Вигаданко", notes: "тел. +380671112233", createdBy: "test-owner" })
    .returning({ id: productionBatches.id });
  const [line] = await db.insert(productionBatchLines).values({ batchId: batch!.id, variantId: variant!.id, quantityOrdered: 10 }).returning({ id: productionBatchLines.id });
  const [receipt] = await db
    .insert(productionReceipts)
    .values({ batchId: batch!.id, idempotencyKey: randomUUID(), receivedAt: opts.at, receivedBy: "test-owner", receivedByName: "Олена Вигаданко", note: "дзвонити Олені" })
    .returning({ id: productionReceipts.id });
  await db.insert(productionReceiptLines).values({ receiptId: receipt!.id, batchLineId: line!.id, goodQty: opts.good ?? 8, defectiveQty: opts.defective ?? 2 });
  return { receiptId: receipt!.id, batchNumber: number };
}

export async function insertRefund(env: TestEnv, orderId: string, opts: { fetchedAt: Date; createdAtShopify?: Date | null; total?: string }): Promise<string> {
  const [row] = await env.handle.db
    .insert(orderRefunds)
    .values({
      orderId,
      shopifyRefundId: `gid://shopify/Refund/${uniq()}`,
      total: opts.total ?? "25.50",
      currency: "EUR",
      fetchedAt: opts.fetchedAt,
      createdAtShopify: opts.createdAtShopify === undefined ? opts.fetchedAt : opts.createdAtShopify,
    })
    .returning({ id: orderRefunds.id });
  return row!.id;
}

/**
 * Завдання, що остаточно не вдалося. Типово — НЕ інтеграції (фінанси): збій інтеграції, який покриває зведення проблем
 * (INTEGRATION_ERROR), власник отримує зведенням, а не system_error (tests/ops/monitoring/owner-alerts-routing.test.ts).
 */
export async function insertDeadJob(env: TestEnv, opts: { at: Date; type?: string }): Promise<string> {
  const [row] = await env.handle.db
    .insert(jobs)
    .values({ type: opts.type ?? "finance.sync_order", status: "dead", attempts: 6, maxAttempts: 6, lastError: "Error: phone +380671112233 Олена", payload: {}, updatedAt: opts.at, createdAt: opts.at })
    .returning({ id: jobs.id });
  return row!.id;
}

/** Завершена масова операція, підтверджена в боті (рядок журналу бота з ціллю bulk_operation). */
export async function insertBotBulk(
  env: TestEnv,
  opts: { linkId: string; actorId: string; actorRole: "owner" | "staff"; finishedAt: Date; status?: "completed" | "completed_with_errors" | "running"; journalActorId?: string },
): Promise<string> {
  const db = env.handle.db;
  const created = new Date(opts.finishedAt.getTime() - 10 * MIN_MS);
  const terminal = opts.status !== "running";
  const [op] = await db
    .insert(bulkOperations)
    .values({
      kind: "waybills.create",
      status: opts.status ?? "completed_with_errors",
      actorId: opts.actorId,
      actorRole: opts.actorRole,
      filter: {},
      idsSha256: createHash("sha256").update(randomUUID()).digest("hex"),
      itemCount: 5,
      counts: { ready: 5, blocked: 0, blockedByReason: [], overflow: 0, pending: 0, done: 3, skipped: 1, failed: 1, alreadyExists: 0 },
      createdAt: created,
      confirmedAt: created,
      startedAt: created,
      finishedAt: terminal ? opts.finishedAt : null,
      expiresAt: new Date(created.getTime() + 15 * MIN_MS),
    })
    .returning({ id: bulkOperations.id });
  await db.insert(messengerJournal).values({
    at: created,
    channel: "telegram",
    kind: "job",
    action: "w.all",
    outcome: "ok",
    linkId: opts.linkId,
    actorId: opts.journalActorId ?? opts.actorId,
    actorRole: opts.actorRole,
    targetType: "bulk_operation",
    targetId: op!.id,
  });
  return op!.id;
}

export { RecordingTransport };
export type { CoreDeps };
