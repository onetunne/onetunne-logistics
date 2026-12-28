/**
 * Відстеження посилок (етап 3; стабілізація перед запуском — фактична передача, повернення, непідтверджена доставка).
 *
 * - Періодичне опитування перевізників (фонове завдання tracking.poll) і ручне оновлення з картки замовлення.
 * - Події зберігаються без персональних даних (shipment_tracking_events), дедуплікація за (час, код).
 * - Статус замовлення змінюється лише дозволеними переходами (domain/order-status). «Передано перевізнику» —
 *   лише за фактом: подія / статус, що ДОВОДИТЬ фізичне отримання посилки перевізником (адаптер: confirmsHandover;
 *   Nova Post — tracking-codes.ts; адаптер без ознаки — статуси HANDOVER_FALLBACK_STATUSES), або підтвердження менеджера.
 *   До такого доказу (напр. митна попередня обробка декларації) статус ЗАМОВЛЕННЯ не змінюється — ні списання товару,
 *   ні передачі трек-номера в Shopify; дані відстеження накладної й проблема доставки фіксуються.
 * - Після фактичної передачі трек-номер передається в Shopify (через ShopifyGateway → черга), якщо увімкнено.
 * - Повернення: перша ознака повернення (код / подія / зворотне відправлення перевізника — TrackingMarker) →
 *   shipments.return_detected_at / return_reason, статус «returning», замовлення «Проблема доставки». Зворотне
 *   відправлення (return_waybill_number) відстежується в тому самому опитуванні (return_* стовпці); коли його видано
 *   відправнику — returned_at, статус «returned», замовлення «Повернено», проблема PARCEL_RETURNED. Товар назад на склад
 *   НЕ повертається автоматично: його приймає людина (розділ «Повернення»); списання при передачі — один раз.
 * - Неоднозначне закриття: перевізник «закрив» / «видав» відправлення (статус delivered) ПІСЛЯ ознаки повернення або
 *   зміни маршруту — доставку НЕ зараховано: delivery_unconfirmed_at, проблема DELIVERY_UNCONFIRMED, опитування триває
 *   (видане зворотне відправлення закриває її як повернення); інакше вирішує людина (confirmDeliveryOutcome).
 * - Деталі одного номера (пов'язані відправлення, причини недоставки — getTrackingDetails) запитуються лише для
 *   посилок з ознаками повернення / проблемними статусами (needsTrackingDetails), не більше TRACKING_DETAILS_LIMIT за
 *   опитування й лише до POLL_DEADLINE_MS — пакетне відстеження лишається дешевим.
 * - Проблеми доставки → розділ «Проблеми» (DELIVERY_PROBLEM); видалення накладної у перевізника → CARRIER_SHIPMENT_DELETED.
 * - Збій перевізника не зупиняє опитування (завдання вдале), але кожне опитування зі збоєм і перше вдале після нього
 *   пишуться в журнал (poll-health.server.ts): INTEGRATION_ERROR перевізника й «збій API, а не застрягла посилка».
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import { issues, jobs, orders, shipmentEvents, shipments, shipmentTrackingEvents } from "~/db/schema";
import { canTransition, isShipped, type OrderStatus } from "~/domain/order-status";
import { requirePermission } from "~/domain/permissions";
import { DomainError, NotFoundError } from "~/lib/errors";
import { logger } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { enqueueJob } from "~/modules/jobs/queue.server";
import { loadOrderRow, type OrderRow, type ShipmentRow } from "~/modules/orders/repository.server";
import { getSetting } from "~/modules/settings/settings.server";
import { syncOrderReservations } from "~/modules/inventory/reservations.server";
import { JOB } from "~/modules/shopify-sync/sync.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import { recordPackingGapAtCarrierHandover, settlePackingForManualHandover } from "~/modules/packing/lifecycle.server";
import { FULFILL_DEDUPE_PREFIX } from "~/integrations/shopify/queueing-gateway.server";
import {
  CarrierError,
  isTrackingMarker,
  isTrackingReturnReason,
  type CarrierAdapter,
  type TrackingEvent,
  type TrackingMarker,
  type TrackingRelatedShipment,
  type TrackingSnapshot,
  type TrackingStatus,
} from "~/integrations/carriers/types";
import { recordTrackingPollOutcome, type TrackingPollOutcome } from "./poll-health.server";
import { restoreTrackingSource, saveTrackingSource } from "./source-state.server";
import type { ServiceContext } from "~/server/types";

/** Тайм-аут ОДНОГО виклику перевізника (частини до TRACKING_CHUNK_SIZE номерів; перший виклик може обійти кілька методів). */
export const TRACKING_TIMEOUT_MS = 60_000;
/** Не опитувати одне відправлення частіше (ручне оновлення — без обмеження). */
export const MIN_POLL_AGE_MS = 15 * 60 * 1000;
export const POLL_BATCH_LIMIT = 200;
/**
 * Номерів на один виклик getTracking. Кожна частина — окремий виклик зі своїм тайм-аутом: збій/повільна відповідь
 * однієї частини не скасовує вже отриманих результатів інших (вони застосовуються одразу).
 */
export const TRACKING_CHUNK_SIZE = 20;
/** Після цього часу опитування не починає нових частин (решта — у наступному опитуванні; задовго до STALE_LOCK_MS). */
export const POLL_DEADLINE_MS = 4 * 60 * 1000;
/** Детальних запитів одного номера (getTrackingDetails) щонайбільше за одне опитування. */
export const TRACKING_DETAILS_LIMIT = 20;
/** Накладна, молодша за це, може ще не з'явитися у відстеженні перевізника. */
export const UNKNOWN_NUMBER_GRACE_MS = 24 * 60 * 60 * 1000;
/** Стільки давніх невідомих накладних (і жодної відомої) — уже не випадковість, а збій надходження даних. */
export const UNKNOWN_NUMBERS_MIN = 2;
/** Дати запасних методів можуть бути без зони: у межах цієї різниці знімок не вважається старішим за відомий статус. */
const FALLBACK_CLOCK_SLACK_MS = 3 * 60 * 60 * 1000;

/** Статуси, з яких відправлення більше не опитується. */
export const FINAL_TRACKING_STATUSES: readonly TrackingStatus[] = ["delivered", "returned", "cancelled"];

/**
 * Адаптер без ознаки confirmsHandover (демо / тестові перевізники): фізичне отримання доводять лише ці статуси —
 * прийнято, рух мережею, доставка, невдала спроба, повернення. Митниця, «проблема», «втрачено» самі по собі — ні.
 */
export const HANDOVER_FALLBACK_STATUSES: readonly TrackingStatus[] = [
  "accepted",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "failed_attempt",
  "returning",
  "returned",
];

const PRE_HANDOVER_ORDER_STATUSES: readonly OrderStatus[] = ["waybill_created", "awaiting_picking", "packed"];
const PROBLEM_TRACKING_STATUSES: readonly TrackingStatus[] = ["failed_attempt", "lost", "exception", "returning"];
/** Статуси, за яких пакетний знімок доповнюється деталями одного номера (пов'язані відправлення, причини недоставки). */
const DETAIL_TRACKING_STATUSES: readonly TrackingStatus[] = ["exception", "returning", "failed_attempt"];
/** Проблеми, які створює й закриває сервіс відстеження (fingerprint `<замовлення>:<код>:`). */
type TrackingIssueCode = "DELIVERY_PROBLEM" | "CARRIER_SHIPMENT_DELETED" | "DELIVERY_UNCONFIRMED" | "PARCEL_RETURNED";

/** Цільовий статус замовлення для статусу відстеження (null — статус замовлення не змінюється). */
export function orderStatusForTracking(status: TrackingStatus): OrderStatus | null {
  switch (status) {
    case "accepted":
      return "handed_to_carrier";
    case "in_transit":
    case "out_for_delivery":
      return "in_transit";
    case "customs":
      return "customs";
    case "delivered":
      return "delivered";
    case "failed_attempt":
    case "lost":
    case "exception":
    case "returning":
      return "delivery_problem";
    case "returned":
      return "returned";
    case "created":
    case "cancelled":
    case "unknown":
      return null;
  }
}

/**
 * Послідовність дозволених переходів від поточного статусу до цільового.
 * До передачі перевізнику спочатку фіксується «Передано перевізнику». Недозволений перехід → [] (без змін).
 */
export function planOrderTransitions(current: OrderStatus, target: OrderStatus | null): OrderStatus[] {
  if (!target || current === target) return [];
  if (PRE_HANDOVER_ORDER_STATUSES.includes(current) && isShipped(target)) {
    if (!canTransition(current, "handed_to_carrier")) return [];
    if (target === "handed_to_carrier") return ["handed_to_carrier"];
    return canTransition("handed_to_carrier", target) ? ["handed_to_carrier", target] : ["handed_to_carrier"];
  }
  return canTransition(current, target) ? [target] : [];
}

/** Подія доводить фізичне отримання посилки: ознака адаптера, а без неї — статус (HANDOVER_FALLBACK_STATUSES). */
export function eventConfirmsHandover(event: Pick<TrackingEvent, "status" | "confirmsHandover">): boolean {
  return event.confirmsHandover ?? HANDOVER_FALLBACK_STATUSES.includes(event.status);
}

/** Поточний статус знімка доводить фізичне отримання посилки (те саме правило, що й для подій). */
export function snapshotConfirmsHandover(snapshot: Pick<TrackingSnapshot, "status" | "confirmsHandover">): boolean {
  return snapshot.confirmsHandover ?? HANDOVER_FALLBACK_STATUSES.includes(snapshot.status);
}

/**
 * Час фактичної передачі за знімком: найраніша подія, що її доводить; немає такої — час поточного статусу, якщо він
 * доводить (statusAt, інакше now). null — фізичне отримання не доведено.
 */
export function confirmedHandoverTime(snapshot: TrackingSnapshot, now: Date): Date | null {
  let first: Date | null = null;
  for (const e of snapshot.events) {
    if (eventConfirmsHandover(e) && (!first || e.occurredAt < first)) first = e.occurredAt;
  }
  if (first) return first;
  return snapshotConfirmsHandover(snapshot) ? (snapshot.statusAt ?? now) : null;
}

const RELATED_MARKERS: Readonly<Record<TrackingRelatedShipment["type"], TrackingMarker>> = {
  Return: "return_shipment",
  Redirecting: "redirect",
  Utilization: "utilization",
  Redelivery: "redelivery",
};

interface MarkerHit {
  marker: TrackingMarker;
  at: Date | null;
}

/** Усі ознаки повернення / зміни маршруту знімка: події, поточний статус, пов'язані відправлення. */
export function trackingMarkers(snapshot: TrackingSnapshot): MarkerHit[] {
  const hits: MarkerHit[] = [];
  for (const e of snapshot.events) if (isTrackingMarker(e.marker)) hits.push({ marker: e.marker, at: e.occurredAt });
  if (isTrackingMarker(snapshot.marker)) hits.push({ marker: snapshot.marker, at: snapshot.statusAt });
  for (const r of snapshot.related ?? []) hits.push({ marker: RELATED_MARKERS[r.type], at: r.createdAt });
  return hits;
}

/** Найраніша ознака потрібного виду (без часу — після тих, що мають час). */
function earliest(hits: MarkerHit[], kind: "return" | "diversion"): TrackingMarker | null {
  const ofKind = hits.filter((h) => isTrackingReturnReason(h.marker) === (kind === "return"));
  ofKind.sort((a, b) => (a.at?.getTime() ?? Number.POSITIVE_INFINITY) - (b.at?.getTime() ?? Number.POSITIVE_INFINITY));
  return ofKind[0]?.marker ?? null;
}

/** Зворотне відправлення перевізника (пов'язане типу Return; кілька — найновіше). */
export function returnShipmentNumber(snapshot: TrackingSnapshot): string | null {
  const returns = (snapshot.related ?? []).filter((r) => r.type === "Return");
  if (returns.length === 0) return null;
  returns.sort((a, b) => (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0));
  return returns[returns.length - 1]!.number;
}

/**
 * Чи доповнювати пакетний знімок деталями одного номера (CarrierAdapter.getTrackingDetails): є ознаки повернення /
 * зміни маршруту (зараз або раніше) чи проблемний статус, а зворотної накладної ще не знайдено (знайдену відстежуємо
 * напряму — деталі вже не потрібні).
 */
export function needsTrackingDetails(
  shipment: Pick<ShipmentRow, "returnWaybillNumber" | "returnDetectedAt" | "returnReason">,
  snapshot: TrackingSnapshot,
): boolean {
  if (shipment.returnWaybillNumber) return false;
  if (shipment.returnDetectedAt || shipment.returnReason) return true;
  if (isTrackingMarker(snapshot.marker) || snapshot.events.some((e) => isTrackingMarker(e.marker))) return true;
  return DETAIL_TRACKING_STATUSES.includes(snapshot.status);
}

async function openTrackingIssue(tx: DbOrTx, orderId: string, shipmentId: string, code: TrackingIssueCode, params: Record<string, string | number>) {
  const fingerprint = `${orderId}:${code}:`;
  const [existing] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.fingerprint, fingerprint), eq(issues.status, "open")));
  if (existing) {
    await tx.update(issues).set({ params, shipmentId, updatedAt: new Date() }).where(eq(issues.id, existing.id));
    return;
  }
  await tx.insert(issues).values({
    orderId,
    shipmentId,
    code,
    // DELIVERY_UNCONFIRMED — помилка: закривається лише рішенням «Доставлено» / «Посилка повернулась» (не «Приховати»).
    severity: code === "DELIVERY_PROBLEM" || code === "PARCEL_RETURNED" ? "warning" : "error",
    field: null,
    params,
    fingerprint,
  });
}

async function resolveIssues(tx: DbOrTx, orderId: string, codes: string[], actorId: string, resolution: string) {
  await tx
    .update(issues)
    .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: actorId, resolution, updatedAt: new Date() })
    .where(and(eq(issues.orderId, orderId), eq(issues.status, "open"), inArray(issues.code, codes)));
}

async function applyOrderSteps(tx: DbOrTx, ctx: ServiceContext, order: OrderRow, steps: OrderStatus[], source: string) {
  let version = order.version;
  let from = order.status;
  for (const status of steps) {
    version += 1;
    await tx.update(orders).set({ status, version, updatedAt: ctx.now() }).where(eq(orders.id, order.id));
    await writeAudit(tx, ctx.actor, "order.status_changed", { type: "order", id: order.id }, { from, to: status, source });
    from = status;
  }
}

/**
 * Перехід замовлення після фактичної передачі (target — цільовий статус); у тій самій транзакції — списання товару
 * (syncOrderReservations: один раз на позицію) і фінанси замовлення. Порядок блокувань: замовлення → пакування → баланси.
 */
async function moveOrderAfterHandover(
  tx: Tx,
  ctx: ServiceContext,
  order: OrderRow,
  target: OrderStatus | null,
  shipmentId: string,
  source: string,
): Promise<OrderStatus> {
  if (order.status === "cancelled") return order.status;
  const steps = planOrderTransitions(order.status, target);
  // Етап 5: перевізник прийняв посилку без «Запаковано» — факт перевізника не блокуємо, але пакування закриваємо
  // й фіксуємо розрив контролю комплектації (подія; розпочата й не завершена комплектація → попередження).
  if (steps.includes("handed_to_carrier")) {
    await recordPackingGapAtCarrierHandover(tx, ctx.actor, order, order.status, shipmentId, ctx.now());
  }
  await applyOrderSteps(tx, ctx, order, steps, source);
  // Етап 5: фактична передача → списання зарезервованого товару (один раз на позицію) у цій транзакції.
  if (steps.length > 0) await syncOrderReservations(tx, order.id, ctx.actor);
  return steps.at(-1) ?? order.status;
}

/** Посилка повернулась відправнику: подія, журнал, замовлення «Повернено» (лише після передачі), PARCEL_RETURNED. */
async function recordParcelReturned(
  tx: Tx,
  ctx: ServiceContext,
  shipment: ShipmentRow,
  carrierName: string,
  source: "tracking" | "manual",
): Promise<OrderStatus> {
  await tx.insert(shipmentEvents).values({ shipmentId: shipment.id, type: "returned", message: source, data: {} });
  await writeAudit(tx, ctx.actor, "shipment.returned", { type: "shipment", id: shipment.id }, { orderId: shipment.orderId, source });
  const order = await loadOrderRow(tx, shipment.orderId, { forUpdate: true });
  // Без доведеної передачі товар не списувався — замовлення не переводимо (рішення — за людиною в «Проблемах»).
  const orderStatus = shipment.handedOverAt ? await moveOrderAfterHandover(tx, ctx, order, "returned", shipment.id, source) : order.status;
  await openTrackingIssue(tx, order.id, shipment.id, "PARCEL_RETURNED", {
    carrier: carrierName,
    waybill: shipment.returnWaybillNumber ?? shipment.waybillNumber ?? "—",
  });
  await resolveIssues(tx, order.id, ["DELIVERY_PROBLEM", "DELIVERY_UNCONFIRMED"], ctx.actor.id, source === "manual" ? "return_confirmed" : "parcel_returned");
  return orderStatus;
}

export interface ApplyTrackingResult {
  changed: boolean;
  newlyHandedOver: boolean;
  orderStatus: OrderStatus;
}

/**
 * Знімок запасного методу, який НЕ можна застосувати поверх уже відомого руху посилки: лише стан документа (без ознаки
 * повернення / утилізації) або статус, старіший за останню відому подію. Знімок основного методу (без source)
 * застосовується завжди.
 */
export function isStaleFallback(
  shipment: Pick<ShipmentRow, "handedOverAt" | "trackingStatus">,
  snapshot: Pick<TrackingSnapshot, "source" | "basis" | "marker" | "statusAt">,
  lastEventAt: Date | null,
): boolean {
  if (!snapshot.source) return false;
  const moving = shipment.handedOverAt !== null || (shipment.trackingStatus !== null && shipment.trackingStatus !== "created" && shipment.trackingStatus !== "unknown");
  if (!moving) return false;
  if (snapshot.basis === "document") return !isTrackingMarker(snapshot.marker);
  return Boolean(snapshot.statusAt && lastEventAt && snapshot.statusAt.getTime() < lastEventAt.getTime() - FALLBACK_CLOCK_SLACK_MS);
}

/** Остання причина недоставки знімка (деталі одного номера) — текст перевізника без персональних даних, ≤ 200. */
function latestUndeliveryReason(snapshot: TrackingSnapshot): string | null {
  const reasons = (snapshot.undeliveryReasons ?? []).filter((r) => r.reason);
  if (reasons.length === 0) return null;
  const sorted = [...reasons].sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0));
  return sorted[sorted.length - 1]!.reason!.slice(0, 200);
}

/**
 * Застосовує знімок відстеження до відправлення (одна транзакція, compare-and-set за станом created).
 * Повертає, чи відбулася фактична передача вперше (тоді викликається передача трек-номера в Shopify).
 * Відправлення з уже зафіксованою доставкою або поверненням (у т. ч. рішенням людини) відстеження не змінює.
 */
export async function applyTrackingSnapshot(
  ctx: ServiceContext,
  shipmentId: string,
  snapshot: TrackingSnapshot,
  carrierName: string,
): Promise<ApplyTrackingResult | null> {
  return ctx.db.transaction(async (tx) => {
    const [shipment] = await tx.select().from(shipments).where(eq(shipments.id, shipmentId)).for("update");
    if (!shipment) throw new NotFoundError("shipment");
    if (shipment.status !== "created") return null;
    const now = ctx.now();
    const active = and(eq(shipments.id, shipmentId), eq(shipments.status, "created"));

    // Остання відома подія — ДО запису подій цього знімка (лише для запасного методу).
    const [lastEvent] = snapshot.source
      ? await tx
          .select({ at: shipmentTrackingEvents.occurredAt })
          .from(shipmentTrackingEvents)
          .where(eq(shipmentTrackingEvents.shipmentId, shipmentId))
          .orderBy(desc(shipmentTrackingEvents.occurredAt))
          .limit(1)
      : [];
    if (snapshot.events.length > 0) {
      await tx
        .insert(shipmentTrackingEvents)
        .values(
          snapshot.events.map((e) => ({
            shipmentId,
            status: e.status,
            code: e.code ?? "",
            occurredAt: e.occurredAt,
            location: e.location ? e.location.slice(0, 200) : null,
            description: e.description ? e.description.slice(0, 300) : null,
          })),
        )
        .onConflictDoNothing();
    }
    if (shipment.deliveredAt || shipment.returnedAt || isStaleFallback(shipment, snapshot, lastEvent?.at ?? null)) {
      await tx.update(shipments).set({ lastTrackedAt: now }).where(active);
      return null;
    }

    // --- Ознаки повернення / зміни маршруту (перша ознака повернення важливіша за зміну маршруту) ---
    const hits = trackingMarkers(snapshot);
    const prevReason = isTrackingMarker(shipment.returnReason) ? shipment.returnReason : null;
    let reason: TrackingMarker | null = prevReason;
    let detectedAt = prevReason ? (shipment.returnDetectedAt ?? now) : null;
    const returnHit = earliest(hits, "return");
    const diversionHit = earliest(hits, "diversion");
    if (returnHit && !isTrackingReturnReason(prevReason)) {
      reason = returnHit;
      detectedAt = now;
    } else if (diversionHit && !prevReason) {
      reason = diversionHit;
      detectedAt = now;
    }
    const newMarker = reason !== prevReason ? reason : null;
    const returnWaybill = shipment.returnWaybillNumber ?? returnShipmentNumber(snapshot);
    const returning = isTrackingReturnReason(reason);

    // --- Фактична передача: лише доказ фізичного отримання посилки (або вже зафіксована раніше) ---
    const handover = shipment.handedOverAt ?? confirmedHandoverTime(snapshot, now);

    // --- Статус відстеження з урахуванням ознак ---
    let status: TrackingStatus = snapshot.status;
    const ambiguous = snapshot.status === "delivered" && reason !== null;
    if (ambiguous) status = returning ? "returning" : "exception";
    else if (returning && !["returned", "lost", "cancelled"].includes(snapshot.status)) status = "returning";
    const deliveredAt = status === "delivered" ? (snapshot.statusAt ?? now) : null;
    const returnedAt = status === "returned" ? (snapshot.statusAt ?? now) : null;
    const newlyUnconfirmed = ambiguous && !shipment.deliveryUnconfirmedAt;
    const changed = shipment.carrierStatusCode !== snapshot.carrierStatusCode || shipment.trackingStatus !== status;

    await tx
      .update(shipments)
      .set({
        trackingStatus: status,
        carrierStatusCode: snapshot.carrierStatusCode,
        carrierStatusText: snapshot.carrierStatusText ? snapshot.carrierStatusText.slice(0, 200) : null,
        // Рух без дати: час, коли цей статус побачили вперше (інакше «без змін N днів» рахувалося б від передачі).
        carrierStatusAt: snapshot.statusAt ?? (snapshot.basis === "document" ? null : changed ? now : (shipment.carrierStatusAt ?? now)),
        lastTrackedAt: now,
        handedOverAt: handover,
        deliveredAt,
        returnedAt,
        returnDetectedAt: detectedAt,
        returnReason: reason,
        returnWaybillNumber: returnWaybill,
        // Повернення зняло сумнів (null — «немає сумніву»); інакше — перше неоднозначне закриття.
        deliveryUnconfirmedAt: returnedAt ? null : (shipment.deliveryUnconfirmedAt ?? (ambiguous ? now : null)),
        updatedAt: now,
      })
      .where(active);
    if (changed) {
      await tx.insert(shipmentEvents).values({
        shipmentId,
        type: "tracking_status",
        message: null,
        data: { status, code: snapshot.carrierStatusCode },
      });
    }
    if (newMarker) {
      await tx.insert(shipmentEvents).values({ shipmentId, type: "return_detected", message: newMarker, data: { reason: newMarker } });
      await writeAudit(tx, ctx.actor, "shipment.return_detected", { type: "shipment", id: shipmentId }, { orderId: shipment.orderId, reason: newMarker });
    }
    if (returnWaybill && !shipment.returnWaybillNumber) {
      await tx.insert(shipmentEvents).values({ shipmentId, type: "return_waybill", message: returnWaybill, data: {} });
    }
    if (newlyUnconfirmed) {
      await tx.insert(shipmentEvents).values({
        shipmentId,
        type: "delivery_unconfirmed",
        message: snapshot.carrierStatusCode,
        data: { code: snapshot.carrierStatusCode, reason },
      });
      await writeAudit(tx, ctx.actor, "shipment.delivery_unconfirmed", { type: "shipment", id: shipmentId }, { orderId: shipment.orderId, reason });
    }
    const undelivery = latestUndeliveryReason(snapshot);
    if (undelivery) {
      const [last] = await tx
        .select({ message: shipmentEvents.message })
        .from(shipmentEvents)
        .where(and(eq(shipmentEvents.shipmentId, shipmentId), eq(shipmentEvents.type, "undelivery_reason")))
        .orderBy(desc(shipmentEvents.createdAt))
        .limit(1);
      if (last?.message !== undelivery) {
        await tx.insert(shipmentEvents).values({ shipmentId, type: "undelivery_reason", message: undelivery, data: {} });
      }
    }

    const order = await loadOrderRow(tx, shipment.orderId, { forUpdate: true });
    let orderStatus = order.status;
    // Статус ЗАМОВЛЕННЯ (і з ним списання товару та трек-номер у Shopify) — лише після доведеної передачі.
    if (handover && status !== "returned") {
      const target = orderStatusForTracking(status) ?? (!isShipped(order.status) ? "handed_to_carrier" : null);
      orderStatus = await moveOrderAfterHandover(tx, ctx, order, target, shipmentId, "tracking");
    }

    if (ambiguous) {
      await openTrackingIssue(tx, order.id, shipmentId, "DELIVERY_UNCONFIRMED", {
        carrier: carrierName,
        code: snapshot.carrierStatusCode ?? "—",
      });
    } else if (PROBLEM_TRACKING_STATUSES.includes(status)) {
      await openTrackingIssue(tx, order.id, shipmentId, "DELIVERY_PROBLEM", {
        carrier: carrierName,
        code: snapshot.carrierStatusCode ?? "—",
        status: snapshot.carrierStatusText ?? status,
      });
    } else if (["in_transit", "customs", "out_for_delivery", "delivered"].includes(status)) {
      await resolveIssues(tx, order.id, ["DELIVERY_PROBLEM"], ctx.actor.id, "tracking_recovered");
    }
    if (snapshot.status === "cancelled" && !handover) {
      await openTrackingIssue(tx, order.id, shipmentId, "CARRIER_SHIPMENT_DELETED", {
        carrier: carrierName,
        waybill: shipment.waybillNumber ?? "—",
      });
    }

    const newlyHandedOver = !shipment.handedOverAt && Boolean(handover);
    if (newlyHandedOver) {
      await tx.insert(shipmentEvents).values({ shipmentId, type: "handed_over", message: "tracking", data: { code: snapshot.carrierStatusCode } });
      await writeAudit(tx, ctx.actor, "shipment.handed_over", { type: "shipment", id: shipmentId }, { orderId: order.id, source: "tracking" });
    }
    // Перевізник сам повідомив «повернуто» (без окремого зворотного відправлення).
    if (status === "returned") {
      orderStatus = await recordParcelReturned(tx, ctx, { ...shipment, handedOverAt: handover, returnWaybillNumber: returnWaybill }, carrierName, "tracking");
    }
    return { changed, newlyHandedOver, orderStatus };
  });
}

export interface ApplyReturnTrackingResult {
  changed: boolean;
  /** Зворотне відправлення видано відправнику — посилка повернулась. */
  returned: boolean;
}

/**
 * Знімок ЗВОРОТНОГО відправлення (shipments.return_waybill_number) → стовпці return_*. Видано відправнику
 * (статус delivered: 9 / 10 / 11 / 106) → returned_at, статус «returned», замовлення «Повернено» (лише після
 * фактичної передачі), PARCEL_RETURNED, закриття DELIVERY_PROBLEM і DELIVERY_UNCONFIRMED; далі відправлення не
 * опитується. Події зворотного відправлення в стрічку основного не пишуться (лише статус і код).
 */
export async function applyReturnTrackingSnapshot(
  ctx: ServiceContext,
  shipmentId: string,
  snapshot: TrackingSnapshot,
  carrierName: string,
): Promise<ApplyReturnTrackingResult | null> {
  return ctx.db.transaction(async (tx) => {
    const [shipment] = await tx.select().from(shipments).where(eq(shipments.id, shipmentId)).for("update");
    if (!shipment) throw new NotFoundError("shipment");
    if (shipment.status !== "created" || shipment.deliveredAt || shipment.returnedAt || !shipment.returnWaybillNumber) return null;
    if (shipment.returnWaybillNumber.replace(/\s+/g, "") !== snapshot.waybillNumber.replace(/\s+/g, "")) return null;
    const now = ctx.now();
    const returned = snapshot.status === "delivered";
    const changed = shipment.returnCarrierStatusCode !== snapshot.carrierStatusCode || shipment.returnTrackingStatus !== snapshot.status;
    await tx
      .update(shipments)
      .set({
        returnTrackingStatus: snapshot.status,
        returnCarrierStatusCode: snapshot.carrierStatusCode,
        returnStatusAt: snapshot.statusAt,
        returnLastTrackedAt: now,
        ...(returned ? { returnedAt: snapshot.statusAt ?? now, trackingStatus: "returned", deliveryUnconfirmedAt: null } : {}),
        updatedAt: now,
      })
      .where(and(eq(shipments.id, shipmentId), eq(shipments.status, "created"), isNull(shipments.returnedAt), isNull(shipments.deliveredAt)));
    if (changed) {
      await tx.insert(shipmentEvents).values({
        shipmentId,
        type: "return_tracking_status",
        message: null,
        data: { status: snapshot.status, code: snapshot.carrierStatusCode },
      });
    }
    if (returned) await recordParcelReturned(tx, ctx, shipment, carrierName, "tracking");
    return { changed, returned };
  });
}

export const DELIVERY_OUTCOMES = ["delivered", "returned"] as const;
export type DeliveryOutcome = (typeof DELIVERY_OUTCOMES)[number];

export function isDeliveryOutcome(value: unknown): value is DeliveryOutcome {
  return typeof value === "string" && (DELIVERY_OUTCOMES as readonly string[]).includes(value);
}

/**
 * Рішення людини щодо неоднозначного закриття (DELIVERY_UNCONFIRMED): «Доставлено» або «Посилка повернулась».
 * Право waybills.manage — першим; compare-and-set за станом (delivery_unconfirmed_at є, доставку / повернення ще не
 * зафіксовано). delivered → delivered_at (час закриття перевізником), статус «delivered», замовлення «Доставлено»;
 * returned → returned_at, статус «returned», замовлення «Повернено», PARCEL_RETURNED. Обидва закривають
 * DELIVERY_UNCONFIRMED і DELIVERY_PROBLEM; подія накладної й журнал. Склад: повторного списання немає (уже списано при
 * передачі), автоматичного повернення товару теж (приймання — розділ «Повернення»).
 */
export async function confirmDeliveryOutcome(ctx: ServiceContext, shipmentId: string, outcome: DeliveryOutcome): Promise<{ orderStatus: OrderStatus }> {
  requirePermission(ctx.actor, "waybills.manage");
  if (!isDeliveryOutcome(outcome)) throw new DomainError("tracking.confirm.invalid", 400);
  return ctx.db.transaction(async (tx) => {
    const [shipment] = await tx.select().from(shipments).where(eq(shipments.id, shipmentId)).for("update");
    if (!shipment) throw new NotFoundError("shipment");
    if (shipment.status !== "created") throw new DomainError("waybill.notActive", 409);
    if (!shipment.deliveryUnconfirmedAt || shipment.deliveredAt || shipment.returnedAt) throw new DomainError("tracking.confirm.notNeeded", 409);
    const now = ctx.now();
    const [row] = await tx
      .update(shipments)
      .set(
        outcome === "delivered"
          ? { deliveredAt: shipment.carrierStatusAt ?? now, trackingStatus: "delivered", deliveryUnconfirmedAt: null, updatedAt: now }
          : { returnedAt: now, trackingStatus: "returned", deliveryUnconfirmedAt: null, updatedAt: now },
      )
      .where(
        and(
          eq(shipments.id, shipmentId),
          eq(shipments.status, "created"),
          isNotNull(shipments.deliveryUnconfirmedAt),
          isNull(shipments.deliveredAt),
          isNull(shipments.returnedAt),
        ),
      )
      .returning({ id: shipments.id });
    if (!row) throw new DomainError("tracking.confirm.notNeeded", 409);
    await writeAudit(tx, ctx.actor, "shipment.delivery_outcome_confirmed", { type: "shipment", id: shipmentId }, { orderId: shipment.orderId, outcome });
    const carrierName = ctx.carriers.get(shipment.carrierCode)?.displayName ?? shipment.carrierCode;
    if (outcome === "returned") return { orderStatus: await recordParcelReturned(tx, ctx, shipment, carrierName, "manual") };
    await tx.insert(shipmentEvents).values({ shipmentId, type: "delivery_confirmed", message: "manual", data: {} });
    const order = await loadOrderRow(tx, shipment.orderId, { forUpdate: true });
    const orderStatus = shipment.handedOverAt ? await moveOrderAfterHandover(tx, ctx, order, "delivered", shipmentId, "manual") : order.status;
    await resolveIssues(tx, order.id, ["DELIVERY_PROBLEM", "DELIVERY_UNCONFIRMED"], ctx.actor.id, "delivery_confirmed");
    return { orderStatus };
  });
}

/** Передача трек-номера в Shopify після фактичної передачі (якщо увімкнено в налаштуваннях). */
export async function requestShopifyFulfillment(ctx: ServiceContext, shipmentId: string): Promise<string> {
  const tracking = await getSetting(ctx.db, "tracking");
  if (!tracking.pushToShopify) return "disabled";
  const [row] = await ctx.db
    .select({ shipment: shipments, shopifyOrderId: orders.shopifyOrderId })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(eq(shipments.id, shipmentId));
  if (!row || row.shipment.status !== "created" || !row.shipment.handedOverAt || row.shipment.shopifyFulfilledAt) return "skipped";
  const result = await ctx.shopify.requestFulfillment({ shopifyOrderId: row.shopifyOrderId, shipmentId });
  return result.status === "skipped" ? `skipped:${result.reason}` : result.status;
}

export interface MarkHandedOverOptions {
  /**
   * Етап 5: власник свідомо підтверджує передачу, хоча Shopify змінив позиції після створення накладної, а застосунок
   * їх ще не застосував (orders.shopify_lines_pending_at): списання — за позиціями застосунку (тим, що запаковано).
   * Іншим (і без цього прапорця) ручна передача в такому стані заборонена (shipment.shopifyLinesPending).
   */
  acknowledgeShopifyLineChanges?: boolean;
  /**
   * Етап 5: власник свідомо передає посилку, пакування якої розпочато, але не підтверджено «Запаковано» (контроль
   * комплектації не пройдено). Причина — в історії замовлення; пакування фіксується як запаковане під час передачі,
   * матеріали списуються один раз. Без нього (або не власнику) — shipment.packingIncomplete.
   */
  packingOverride?: { reason: string } | null;
}

/**
 * Ручне підтвердження передачі перевізнику (менеджер передав посилку у відділенні),
 * коли перевізник не підтримує відстеження або статус ще не оновився.
 * Передачу за даними перевізника (відстеження) ці блокування не зупиняють — факт перевізника головніший.
 * Етап 5, контроль комплектації (packing/lifecycle.server.ts): «Запаковано» — передача; пакування розпочато, але не
 * підтверджено — лише рішенням власника з причиною (packingOverride); пакування не розпочинали — передача дозволена,
 * розрив фіксується в історії й журналі (packing: "not_started").
 */
export async function markHandedOver(ctx: ServiceContext, shipmentId: string, opts: MarkHandedOverOptions = {}): Promise<string> {
  requirePermission(ctx.actor, "waybills.manage");
  await ctx.db.transaction(async (tx) => {
    const [shipment] = await tx.select().from(shipments).where(eq(shipments.id, shipmentId)).for("update");
    if (!shipment) throw new NotFoundError("shipment");
    if (shipment.status !== "created") throw new DomainError("waybill.notActive", 409);
    // Перевізник повідомив, що накладну видалено — передати таку посилку неможливо.
    if (shipment.trackingStatus === "cancelled") throw new DomainError("shipment.deletedAtCarrier", 409);
    const order = await loadOrderRow(tx, shipment.orderId, { forUpdate: true });
    if (shipment.handedOverAt || isShipped(order.status)) throw new DomainError("shipment.alreadyHandedOver", 409);
    // Етап 5: позиції застаріли щодо Shopify — списання зі старими кількостями лише з явним рішенням власника.
    const linesPending = shopifyLinesPending(order);
    if (linesPending && !(opts.acknowledgeShopifyLineChanges && ctx.actor.role === "owner")) {
      throw new DomainError("shipment.shopifyLinesPending", 409);
    }
    const steps = planOrderTransitions(order.status, "handed_to_carrier");
    if (steps.length === 0) throw new DomainError("order.notEditable", 409, { status: order.status });
    // Етап 5: контроль комплектації (порядок блокувань: накладна → замовлення → пакування → баланси).
    const packing = await settlePackingForManualHandover(tx, ctx.actor, order, shipment, { override: opts.packingOverride ?? null, now: ctx.now() });
    await tx
      .update(shipments)
      .set({ handedOverAt: ctx.now(), updatedAt: ctx.now() })
      .where(and(eq(shipments.id, shipmentId), eq(shipments.status, "created"), isNull(shipments.handedOverAt)));
    await applyOrderSteps(tx, ctx, order, steps, "manual");
    // Етап 5: списання зарезервованого товару при фактичній передачі.
    await syncOrderReservations(tx, order.id, ctx.actor);
    await tx.insert(shipmentEvents).values({ shipmentId, type: "handed_over", message: "manual", data: { packing: packing.state } });
    await writeAudit(tx, ctx.actor, "shipment.handed_over", { type: "shipment", id: shipmentId }, {
      orderId: order.id,
      source: "manual",
      packing: packing.state,
      ...(packing.finalized ? { packingConfirmedAtHandover: true } : {}),
      ...(linesPending ? { shopifyLinesPendingAcknowledged: true } : {}),
    });
  });
  // Передачу вже збережено: збій постановки в чергу не скасовує її (повтор — ensurePendingFulfillments під час опитування).
  return requestShopifyFulfillment(ctx, shipmentId).catch((e: unknown) => {
    logger.warn("tracking.fulfillment_request_failed", { error: e });
    return "failed";
  });
}

/** Чи вміє перевізник відстежувати (refreshShipmentTracking → tracking.notSupported). Етап 7: експорт — перегляд масової дії. */
export function trackable(adapter: CarrierAdapter | undefined): adapter is CarrierAdapter & Required<Pick<CarrierAdapter, "getTracking">> {
  return Boolean(adapter?.capabilities.tracking && adapter.getTracking);
}

export interface PollSummary {
  checked: number;
  updated: number;
  handedOver: number;
  failedCarriers: string[];
  /** Відправлення, чию частину перевізник не повернув (збій/тайм-аут) — спробуємо в наступному опитуванні. */
  failed: number;
  /** Детальних запитів одного номера (getTrackingDetails) у цьому опитуванні. */
  details: number;
  /** Посилок, чиє зворотне відправлення в цьому опитуванні видано відправнику (посилка повернулась). */
  returned: number;
  /** Накладних, яких не знає жоден метод перевізника. */
  notFound: number;
}

interface TrackOptions {
  /**
   * Опитування: для відправлень невдалої частини оновлюється lastTrackedAt, щоб наступне опитування
   * почало з інших (інакше та сама «погана» партія вибиралася б першою щоразу).
   */
  rotateFailed?: boolean;
  /** Мітка часу (Date.now()), після якої нові частини (і детальні запити) не починаються. */
  deadlineAt?: number;
}

async function touchTracked(ctx: ServiceContext, ids: string[]) {
  if (ids.length === 0) return;
  await ctx.db
    .update(shipments)
    .set({ lastTrackedAt: ctx.now() })
    .where(and(inArray(shipments.id, ids), eq(shipments.status, "created")));
}

interface TrackTarget {
  shipment: ShipmentRow;
  /** original — накладна відправлення; return — його зворотне відправлення (return_waybill_number). */
  role: "original" | "return";
}

async function trackShipments(ctx: ServiceContext, rows: ShipmentRow[], opts: TrackOptions = {}): Promise<PollSummary> {
  const summary: PollSummary = { checked: 0, updated: 0, handedOver: 0, failedCarriers: [], failed: 0, details: 0, returned: 0, notFound: 0 };
  const byCarrier = new Map<string, ShipmentRow[]>();
  for (const r of rows) byCarrier.set(r.carrierCode, [...(byCarrier.get(r.carrierCode) ?? []), r]);
  const pastDeadline = () => opts.deadlineAt !== undefined && Date.now() > opts.deadlineAt;
  let detailBudget = TRACKING_DETAILS_LIMIT;
  for (const [code, list] of byCarrier) {
    const adapter = ctx.carriers.get(code);
    if (!trackable(adapter)) continue;
    // Спершу накладні відправлень, потім зворотні (повернення застосовується після свого відправлення).
    const targets = new Map<string, TrackTarget[]>();
    const add = (number: string, target: TrackTarget) => targets.set(number, [...(targets.get(number) ?? []), target]);
    for (const s of list) if (s.waybillNumber) add(s.waybillNumber, { shipment: s, role: "original" });
    for (const s of list) if (s.returnWaybillNumber && !s.returnedAt && !s.deliveredAt) add(s.returnWaybillNumber, { shipment: s, role: "return" });
    const numbers = [...targets.keys()];
    const outcome: TrackingPollOutcome = { chunks: 0, failedChunks: 0, failedShipments: 0, errorKinds: [] };
    const seen = { answered: 0, known: 0, unknownOld: 0 };
    const oldBefore = ctx.now().getTime() - UNKNOWN_NUMBER_GRACE_MS;
    await restoreTrackingSource(ctx, adapter);
    for (let i = 0; i < numbers.length; i += TRACKING_CHUNK_SIZE) {
      if (pastDeadline()) {
        logger.warn("tracking.poll_deadline", { carrier: code, remaining: numbers.length - i });
        break;
      }
      const chunk = numbers.slice(i, i + TRACKING_CHUNK_SIZE);
      const chunkTargets = chunk.flatMap((n) => targets.get(n) ?? []);
      const chunkShipments = [...new Map(chunkTargets.map((t) => [t.shipment.id, t.shipment])).values()];
      outcome.chunks++;
      let snapshots: TrackingSnapshot[];
      try {
        snapshots = await adapter.getTracking(chunk, { signal: AbortSignal.timeout(TRACKING_TIMEOUT_MS) });
      } catch (e) {
        if (!summary.failedCarriers.includes(code)) summary.failedCarriers.push(code);
        summary.failed += chunkShipments.length;
        outcome.failedChunks++;
        outcome.failedShipments += chunkShipments.length;
        outcome.errorKinds.push(e instanceof CarrierError ? e.kind : "error");
        logger.warn("tracking.carrier_failed", { carrier: code, count: chunk.length, error: e });
        if (opts.rotateFailed) await touchTracked(ctx, chunkShipments.map((s) => s.id));
        continue;
      }
      seen.answered += snapshots.length;
      const snapshotByNumber = new Map(snapshots.map((s) => [s.waybillNumber, s]));
      for (const target of chunkTargets) {
        const { shipment } = target;
        if (target.role === "return") {
          const snapshot = shipment.returnWaybillNumber ? snapshotByNumber.get(shipment.returnWaybillNumber) : undefined;
          if (!snapshot) continue;
          const result = await applyReturnTrackingSnapshot(ctx, shipment.id, snapshot, adapter.displayName);
          if (result?.changed) summary.updated++;
          if (result?.returned) summary.returned++;
          continue;
        }
        summary.checked++;
        let snapshot = shipment.waybillNumber ? snapshotByNumber.get(shipment.waybillNumber) : undefined;
        if (!snapshot) {
          summary.notFound++;
          if (shipment.createdAt.getTime() < oldBefore) seen.unknownOld++;
          await touchTracked(ctx, [shipment.id]);
          continue;
        }
        seen.known++;
        // Ознаки повернення / проблемний статус → деталі одного номера (зворотне відправлення, причини недоставки).
        // Збій деталей не скасовує пакетного знімка — застосовується він (спробуємо в наступному опитуванні).
        if (adapter.getTrackingDetails && detailBudget > 0 && !pastDeadline() && needsTrackingDetails(shipment, snapshot)) {
          detailBudget--;
          summary.details++;
          try {
            const detailed = await adapter.getTrackingDetails(snapshot.waybillNumber, { signal: AbortSignal.timeout(TRACKING_TIMEOUT_MS) });
            if (detailed) snapshot = detailed;
          } catch (e) {
            logger.warn("tracking.details_failed", { carrier: code, error: e });
          }
        }
        const result = await applyTrackingSnapshot(ctx, shipment.id, snapshot, adapter.displayName);
        if (result?.changed) summary.updated++;
        if (result?.newlyHandedOver) {
          summary.handedOver++;
          await requestShopifyFulfillment(ctx, shipment.id).catch((e) => logger.warn("tracking.fulfillment_request_failed", { error: e }));
        }
      }
    }
    // Мовчання перевізника (усі запити впали) — не «накладних не знайдено»: попередній висновок про відстеження лишається.
    const answered = outcome.failedChunks < outcome.chunks;
    // Перевізник відповідає, але не знає ЖОДНОЇ з давніх накладних: дані не надходять — той самий збій інтеграції, а не
    // «посилки застрягли». Одна невідома накладна (напр. видалена в кабінеті) збоєм не вважається.
    if (outcome.failedChunks === 0 && seen.known === 0 && seen.unknownOld >= UNKNOWN_NUMBERS_MIN) {
      outcome.failedChunks = outcome.chunks;
      outcome.failedShipments = seen.unknownOld;
      outcome.errorKinds.push("not_found");
    }
    if (answered) await saveTrackingSource(ctx, adapter, { requested: numbers.length, found: seen.answered, origin: "poll" });
    // Збій / відновлення опитування — у журнал (INTEGRATION_ERROR перевізника й «збій, а не застрягла посилка» в детекторі).
    // Збій запису журналу не скасовує вже застосованих знімків.
    await recordTrackingPollOutcome(ctx.db, ctx.actor, code, outcome, ctx.now()).catch((e: unknown) =>
      logger.warn("tracking.poll_outcome_not_recorded", { carrier: code, error: e }),
    );
  }
  return summary;
}

/** Відправлення, які ще потребують відстеження. */
export async function shipmentsDueForTracking(db: DbOrTx, now: Date, limit = POLL_BATCH_LIMIT, minAgeMs = MIN_POLL_AGE_MS) {
  const before = new Date(now.getTime() - minAgeMs);
  const rows = await db
    .select({ shipment: shipments })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        eq(shipments.status, "created"),
        isNotNull(shipments.waybillNumber),
        or(isNull(shipments.trackingStatus), notInArray(shipments.trackingStatus, [...FINAL_TRACKING_STATUSES])),
        notInArray(orders.status, ["delivered", "returned", "cancelled"]),
        or(isNull(shipments.lastTrackedAt), lt(shipments.lastTrackedAt, before)),
      ),
    )
    .orderBy(sql`${shipments.lastTrackedAt} asc nulls first`, asc(shipments.createdAt))
    .limit(limit);
  return rows.map((r) => r.shipment);
}

/**
 * Повторно ставить у чергу передачу трек-номерів, якщо попередня постановка не відбулася (збій між кроками).
 * Пропускає відправлення, для яких завдання вже чекає/виконується або остаточно не вдалося (dead): остаточна
 * відмова Shopify (userErrors, немає доступу, замовлення не знайдено) не повторюється щогодини — для неї є
 * проблема SHOPIFY_FULFILLMENT_FAILED і кнопка «Повторити» на сторінці синхронізації Shopify.
 */
async function ensurePendingFulfillments(ctx: ServiceContext): Promise<number> {
  const rows = await ctx.db
    .select({ id: shipments.id })
    .from(shipments)
    .innerJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        eq(shipments.status, "created"),
        isNotNull(shipments.handedOverAt),
        isNull(shipments.shopifyFulfilledAt),
        isNotNull(orders.shopifyOrderId),
        eq(orders.source, "shopify"),
        sql`not exists (select 1 from ${jobs} where ${jobs.dedupeKey} = ${FULFILL_DEDUPE_PREFIX} || ${shipments.id}::text
              and ${jobs.status} in ('queued', 'running', 'dead'))`,
      ),
    )
    .orderBy(asc(shipments.handedOverAt))
    .limit(50);
  let queued = 0;
  for (const r of rows) if ((await requestShopifyFulfillment(ctx, r.id)) === "queued") queued++;
  return queued;
}

/** Одне опитування (фонове завдання). Помилки перевізника не зупиняють інших перевізників. */
export async function pollTracking(ctx: ServiceContext, opts: { limit?: number } = {}): Promise<PollSummary> {
  const rows = await shipmentsDueForTracking(ctx.db, ctx.now(), opts.limit ?? POLL_BATCH_LIMIT);
  const summary = await trackShipments(ctx, rows, { rotateFailed: true, deadlineAt: Date.now() + POLL_DEADLINE_MS });
  if (ctx.mode === "production") await ensurePendingFulfillments(ctx);
  logger.info("tracking.poll", { ...summary, failedCarriers: summary.failedCarriers.join(",") });
  return summary;
}

/** Ручне оновлення статусу одного відправлення з картки замовлення. */
export async function refreshShipmentTracking(ctx: ServiceContext, shipmentId: string): Promise<PollSummary> {
  requirePermission(ctx.actor, "waybills.create");
  const [shipment] = await ctx.db.select().from(shipments).where(eq(shipments.id, shipmentId));
  if (!shipment) throw new NotFoundError("shipment");
  if (shipment.status !== "created" || !shipment.waybillNumber) throw new DomainError("waybill.notActive", 409);
  if (!trackable(ctx.carriers.get(shipment.carrierCode))) throw new DomainError("tracking.notSupported", 409);
  const summary = await trackShipments(ctx, [shipment]);
  if (summary.failedCarriers.length > 0) throw new DomainError("tracking.carrierUnavailable", 503);
  return summary;
}

/** Планує наступне опитування (одне очікуване завдання завдяки dedupeKey). */
export async function scheduleTrackingPoll(db: DbOrTx, runAt: Date): Promise<boolean> {
  return enqueueJob(db, JOB.trackingPoll, {}, { dedupeKey: JOB.trackingPoll, runAt, maxAttempts: 3 });
}

/** Обробник завдання tracking.poll: спершу планує наступне (ланцюжок не обривається при збої), потім опитує. */
export async function runTrackingPollJob(ctx: ServiceContext): Promise<PollSummary | null> {
  const settings = await getSetting(ctx.db, "tracking");
  await scheduleTrackingPoll(ctx.db, new Date(ctx.now().getTime() + settings.intervalMinutes * 60_000));
  if (!settings.enabled) {
    // Опитування вимкнено, а передача трек-номерів у Shopify — окреме налаштування: страховий прохід потрібен і тут.
    if (ctx.mode === "production") await ensurePendingFulfillments(ctx);
    return null;
  }
  return pollTracking(ctx);
}
