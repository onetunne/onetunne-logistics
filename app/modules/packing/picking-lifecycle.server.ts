/**
 * Комплектація ДО накладної (picking.server.ts) і події замовлення, що її зачіпають:
 * - створено накладну (waybill.server.ts → markCreated) — advancePackingAfterWaybill: замовлення, яке вже взяли в
 *   роботу / зібрали / запакували до накладної, переходить до «Очікує комплектації» / «Запаковано» (стан пакування
 *   той самий; матеріали вже списані «Запаковано» — повторно не списуються);
 * - Shopify змінив позиції (shopify-sync/sync.server.ts → applyOrderInTx) — resetPickingOnLinesChange: зібране /
 *   запаковане для старих позицій недійсне → пакування повертається в чергу (queued; хто взяв, «Зібрано»,
 *   «Запаковано» й чекліст скидаються), історія замовлення (order_changes, поле picking) і журнал; картка комплектації
 *   показує «Замовлення змінилося». Уже списані матеріали лишаються списаними (як при розпакуванні). Коробка, вага й
 *   габарити посилки, задані для старих позицій, теж скидаються — навіть якщо комплектацію ще не починали.
 * Модуль НЕ імпортує сервіси накладних / пакування / синхронізації (його викликають вони — без циклів імпорту).
 * Порядок блокувань той самий, що в пакуванні: [накладна] → замовлення → пакування.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Tx } from "~/db/client.server";
import { orderChanges, orderPacking, orders, packagingMaterials } from "~/db/schema";
import type { OrderStatus } from "~/domain/order-status";
import { SYSTEM_ACTOR, type Actor } from "~/domain/permissions";
import { writeAudit } from "~/modules/audit/audit.server";
import { loadOrderRow, type OrderRow } from "~/modules/orders/repository.server";
import { ACTIVE_PACKING_STATUSES, PRE_WAYBILL_PICKING_STATUSES } from "./constants";
import { addPackingEvent } from "./lifecycle.server";

/** Причина запису історії (order_changes.reason, поле picking): Shopify змінив позиції — комплектацію скинуто. */
export const PICKING_RESET_REASON = "packing.history.pickingResetLinesChanged";

/** Дубль PARCEL_RESET_REASON із waybill.server.ts: імпорт звідти замкнув би цикл модулів (рівність перевіряє тест). */
const PARCEL_LINES_CHANGED_REASON = "packing.history.parcelResetLinesChanged";

/** Посилка замовлення: ключ історії parcel.<key> → стовпець (ті самі, що PARCEL_OVERRIDE_FIELDS у waybill.server.ts). */
const ORDER_PARCEL_FIELDS = [
  ["weightGrams", "parcelWeightGrams"],
  ["lengthMm", "parcelLengthMm"],
  ["widthMm", "parcelWidthMm"],
  ["heightMm", "parcelHeightMm"],
  ["box", "parcelBoxMaterialId"],
] as const;

type PackingRow = typeof orderPacking.$inferSelect;

/** Активне пакування з блокуванням FOR NO KEY UPDATE (ПІСЛЯ блокування рядка замовлення). */
async function lockActive(tx: Tx, orderId: string): Promise<PackingRow | null> {
  const [row] = await tx
    .select()
    .from(orderPacking)
    .where(and(eq(orderPacking.orderId, orderId), inArray(orderPacking.status, [...ACTIVE_PACKING_STATUSES])))
    .limit(1)
    .for("no key update");
  return row ?? null;
}

async function casStatus(tx: Tx, actor: Actor, orderId: string, from: OrderStatus, to: OrderStatus, now: Date): Promise<boolean> {
  const [row] = await tx
    .update(orders)
    .set({ status: to, version: sql`${orders.version} + 1`, updatedAt: now })
    .where(and(eq(orders.id, orderId), eq(orders.status, from)))
    .returning({ id: orders.id });
  if (!row) return false;
  await writeAudit(tx, actor, "order.status_changed", { type: "order", id: orderId }, { from, to, source: "picking" });
  return true;
}

export type AdvanceAfterWaybillResult = "none" | "awaiting_picking" | "packed";

/**
 * Після створення накладної (у транзакції markCreated, під блокуванням накладної й замовлення): замовлення «Накладна
 * створена», яке до накладної взяли в роботу (пакування in_progress з виконавцем) → «Очікує комплектації»; запаковане
 * до накладної (пакування packed) → «Очікує комплектації» → «Запаковано» (дозволені переходи; посилку для накладної
 * вже взято з orders.parcel_*, куди її скопіювало «Запаковано»). Інакше нічого не змінює.
 */
export async function advancePackingAfterWaybill(tx: Tx, orderId: string, now: Date, actor: Actor = SYSTEM_ACTOR): Promise<AdvanceAfterWaybillResult> {
  const order = await loadOrderRow(tx, orderId, { forUpdate: true });
  if (order.status !== "waybill_created") return "none";
  const packing = await lockActive(tx, orderId);
  if (!packing) return "none";
  const taken = packing.status === "in_progress" && packing.startedBy !== null;
  if (!taken && packing.status !== "packed") return "none";
  if (!(await casStatus(tx, actor, orderId, "waybill_created", "awaiting_picking", now))) return "none";
  await addPackingEvent(tx, orderId, "packing_started", { packingId: packing.id, beforeWaybill: true });
  if (packing.status !== "packed") return "awaiting_picking";
  if (!(await casStatus(tx, actor, orderId, "awaiting_picking", "packed", now))) return "awaiting_picking";
  await addPackingEvent(tx, orderId, "packed", { packingId: packing.id, beforeWaybill: true });
  await writeAudit(tx, actor, "packing.advanced_after_waybill", { type: "order", id: orderId }, { packingId: packing.id, status: "packed" });
  return "packed";
}

/**
 * Коробку, вагу й габарити задали для СТАРИХ позицій — після зміни позицій це дані іншої посилки. Скидаємо одразу, а не аж під
 * час створення накладної: інакше стара вага замінювала б відсутню вагу нового товару (validation/products.ts), і
 * замовлення вважалося б готовим до накладної. Запис історії й журналу — той самий, що в resetStaleParcelOverride
 * (waybill.server.ts; там лишається запобіжник для змін, зроблених раніше). Пакування: лише вага й габарити — коробку
 * людина підтверджує кнопкою «Запаковано».
 */
async function resetParcelOnLinesChange(tx: Tx, order: OrderRow, packing: PackingRow | null, now: Date, actor: Actor): Promise<void> {
  const set = ORDER_PARCEL_FIELDS.filter(([, column]) => order[column] !== null);
  if (set.length > 0) {
    // У історії коробка — кодом, як її записує applyOrderParcel (сторінка замовлення показує значення як є).
    const [box] = order.parcelBoxMaterialId
      ? await tx.select({ code: packagingMaterials.code }).from(packagingMaterials).where(eq(packagingMaterials.id, order.parcelBoxMaterialId))
      : [];
    await tx
      .update(orders)
      .set({
        parcelWeightGrams: null,
        parcelLengthMm: null,
        parcelWidthMm: null,
        parcelHeightMm: null,
        parcelBoxMaterialId: null,
        version: sql`${orders.version} + 1`,
        updatedAt: now,
      })
      .where(eq(orders.id, order.id));
    await tx.insert(orderChanges).values(
      set.map(([key, column]) => ({
        orderId: order.id,
        field: `parcel.${key}`,
        oldValue: key === "box" ? (box?.code ?? null) : String(order[column]),
        newValue: null,
        source: "system" as const,
        reason: PARCEL_LINES_CHANGED_REASON,
        actorId: actor.id,
        createdAt: now,
      })),
    );
    await writeAudit(tx, actor, "order.parcel_reset", { type: "order", id: order.id }, {
      fields: set.map(([key]) => `parcel.${key}`),
      reason: "lines_changed",
    });
  }
  if (packing && [packing.parcelWeightGrams, packing.parcelLengthMm, packing.parcelWidthMm, packing.parcelHeightMm].some((v) => v !== null)) {
    await tx
      .update(orderPacking)
      .set({
        parcelWeightGrams: null,
        parcelLengthMm: null,
        parcelWidthMm: null,
        parcelHeightMm: null,
        version: sql`${orderPacking.version} + 1`,
        updatedAt: now,
      })
      .where(eq(orderPacking.id, packing.id));
  }
}

export interface PickingResetOutcome {
  packingId: string;
  previousStatus: PackingRow["status"];
}

/**
 * Shopify змінив позиції замовлення ДО накладної (виклик — після заміни позицій у applyOrderInTx, рядок замовлення
 * заблоковано): посилку, виміряну для старих позицій, скинуто; розпочату / зібрану / запаковану комплектацію
 * повернуто в чергу. null — комплектації, яку треба повернути, немає (посилку все одно скинуто).
 */
export async function resetPickingOnLinesChange(tx: Tx, orderId: string, now: Date, actor: Actor = SYSTEM_ACTOR): Promise<PickingResetOutcome | null> {
  const order = await loadOrderRow(tx, orderId, { forUpdate: true });
  if (!(PRE_WAYBILL_PICKING_STATUSES as readonly OrderStatus[]).includes(order.status)) return null;
  const packing = await lockActive(tx, orderId);
  await resetParcelOnLinesChange(tx, order, packing, now, actor);
  if (!packing) return null;
  const started = packing.status !== "queued" || packing.startedBy !== null || packing.pickedAt !== null;
  if (!started) return null;
  await tx
    .update(orderPacking)
    .set({
      status: "queued",
      checklist: {},
      startedBy: null,
      startedByName: null,
      startedAt: null,
      pickedBy: null,
      pickedByName: null,
      pickedAt: null,
      packedBy: null,
      packedByName: null,
      packedAt: null,
      version: sql`${orderPacking.version} + 1`,
      updatedAt: now,
    })
    .where(eq(orderPacking.id, packing.id));
  // Історія замовлення: хто тримав комплектацію (ім'я працівника — як «Почав / Запакував» на сторінках; не покупець).
  const holder = packing.status === "packed" ? (packing.packedByName ?? packing.startedByName) : (packing.pickedByName ?? packing.startedByName);
  await tx.insert(orderChanges).values({
    orderId,
    field: "picking",
    oldValue: holder ?? packing.status,
    newValue: null,
    source: "shopify_sync",
    reason: PICKING_RESET_REASON,
    actorId: actor.id,
    createdAt: now,
  });
  await writeAudit(tx, actor, "packing.picking_reset", { type: "order", id: orderId }, {
    packingId: packing.id,
    previousStatus: packing.status,
    picked: packing.pickedAt !== null,
    reason: "lines_changed",
  });
  return { packingId: packing.id, previousStatus: packing.status };
}
