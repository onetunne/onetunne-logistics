/**
 * Комплектація замовлень працівником (власник, 2026-12: «максимально проста система комплектації») — ті самі сервіси
 * для Telegram (modules/messenger/screens/picking.server.ts) і застосунку (picking, picking/:orderId, картка замовлення).
 *
 * Кроки: «Взяти в роботу» → «Зібрано» (усі товари зібрано) → «Запаковано»; «Немає товару» / «Інша проблема» — проблеми
 * категорії «Склад». Кожен крок фіксує працівника й час (order_packing: started* — узято, picked* — зібрано, packed* —
 * запаковано) і рядок журналу (audit_log — лише id, коди й канал).
 *
 * Два етапи:
 * - ДО накладної (статуси PRE_WAYBILL_PICKING_STATUSES, без створеної накладної): стан — лише в order_packing, статус
 *   замовлення НЕ змінюється. «Запаковано» списує матеріали (consumeMaterialsForPacking — ті самі ключі
 *   ідемпотентності, що й у пакуванні з накладною) і копіює посилку (коробка, вага, габарити) в orders.parcel_* так само,
 *   як saveOrderParcel (applyOrderParcel, історія order_changes) — її використає накладна. Після створення накладної
 *   замовлення переходить до «Очікує комплектації» / «Запаковано» (advancePackingAfterWaybill, picking-lifecycle).
 * - З накладною («Накладна створена» / «Очікує комплектації»): той самий потік пакування етапу 5 — «Взяти» = почати
 *   пакування (waybill_created → awaiting_picking), «Запаковано» = confirmPacked (повний комплект: «Зібрано» заповнює
 *   чекліст повними кількостями — працівник підтвердив, що зібрав усе).
 *
 * Гарантії:
 * - Одне замовлення — один працівник: «Взяти» — під блокуванням рядка замовлення й пакування (порядок блокувань
 *   packing.server.ts); другий працівник отримує «Уже в роботі: <ім'я>, <час>». Власник може перехопити (takeOver —
 *   журнал packing.picking_taken_over з попереднім виконавцем).
 * - «Зібрано» / «Запаковано» / «Відмовитися» — лише той, хто взяв (власник — після перехоплення; «Відмовитися» власник
 *   може за будь-кого). Повтор («Зібрано» вдруге, «Запаковано» вдруге) — нічого не змінює.
 * - Дозвіл — packing.perform (сервер перевіряє кожен виклик); фінансів і даних покупця тут немає (картка — лише каталог:
 *   назва, варіант, артикул, фото, кількість; коментар покупця — лише ознака, текст — loadCustomerNote за явним запитом).
 */
import { and, asc, count, desc, eq, gte, inArray, isNull, max, ne, or, sql, type SQL } from "drizzle-orm";
import type { DbOrTx, Tx } from "~/db/client.server";
import { issueEvents, issues, orderChanges, orderLineItems, orderPacking, orders, packagingMaterials, shipments, type OrderPriority } from "~/db/schema";
import { isOrderFulfilledInShopify, isShipped, type OrderStatus } from "~/domain/order-status";
import { requirePermission, type Actor } from "~/domain/permissions";
import { ConflictError, DomainError, NotFoundError } from "~/lib/errors";
import { redact } from "~/lib/logger.server";
import { writeAudit } from "~/modules/audit/audit.server";
import { effectiveLineQuantity } from "~/modules/inventory/quantities";
import { loadLineItems, loadOrderRow, type LineItemWithVariant, type OrderRow, type ShipmentRow } from "~/modules/orders/repository.server";
import { NO_BOX_MEMORY } from "~/modules/packaging/box-memory";
import { loadBoxMemory } from "~/modules/packaging/box-memory.server";
import { selectOrderBox } from "~/modules/packaging/box-rules";
import { type SelectBoxReason } from "~/modules/packaging/box-selection";
import { consumeMaterialsForPacking, materialsPlanKey, planPackingMaterials, type PackingMaterialLine } from "~/modules/packaging/consumption.server";
import { resolveKitMaterials } from "~/modules/packaging/kits.server";
import { loadBoxCandidates, selectBoxForOrder } from "~/modules/packaging/parcel.server";
import { getSetting } from "~/modules/settings/settings.server";
import { ACTIVE_SHIPMENT_STATUSES, findActiveShipment } from "~/modules/shipments/waybill.server";
import { shopifyLinesPending } from "~/modules/shopify-sync/pending-lines.server";
import type { ServiceContext } from "~/server/types";
import {
  ACTIVE_PACKING_STATUSES,
  MAX_PICKING_NOTE_LENGTH,
  PICKING_PROBLEM_REASONS,
  PRE_WAYBILL_PICKING_STATUSES,
  isPickingProblemReason,
  type PickingProblemReason,
} from "./constants";
import { addPackingEvent, toChecklistLines } from "./lifecycle.server";
import {
  applyOrderParcel,
  assertShopifyAllowsPacking,
  casOrderStatus,
  confirmPacked,
  defaultBoxFor,
  isDeletedAtCarrier,
  isPackableShipment,
  loadActivePacking,
  loadBox,
  lockForPacking,
  normalizeId,
  parcelWeightNeeded,
  type ConfirmPackedResult,
  type PackingRow,
} from "./packing.server";
import { PICKING_RESET_REASON, advancePackingAfterWaybill } from "./picking-lifecycle.server";
import type { PickingStage, PickingState } from "./picking-actions";
import { checklistProgress } from "./scan";

/** Канал дії (лише для журналу audit_log). */
export type PickingChannel = "telegram" | "app";


/** Статуси черги пакування етапу 5, у яких можна брати замовлення в роботу (з придатною накладною). */
const AFTER_WAYBILL_STATUSES: readonly OrderStatus[] = ["waybill_created", "awaiting_picking"];

export function isPreWaybillPickingStatus(status: OrderStatus): boolean {
  return (PRE_WAYBILL_PICKING_STATUSES as readonly OrderStatus[]).includes(status);
}

/**
 * Етап комплектації: до накладної — статус до накладної й немає СТВОРЕНОЇ накладної (створення, що триває, ще не
 * накладна: після успіху advancePackingAfterWaybill перенесе стан); з накладною — придатна накладна й статус черги.
 */
export function pickingStageOf(
  order: Pick<OrderRow, "status">,
  shipment: Pick<ShipmentRow, "status" | "waybillNumber" | "handedOverAt" | "trackingStatus"> | null,
): PickingStage | null {
  if (order.status === "cancelled" || isShipped(order.status)) return null;
  if (isPreWaybillPickingStatus(order.status) && (!shipment || shipment.status !== "created")) return "before_waybill";
  if ((AFTER_WAYBILL_STATUSES.includes(order.status) || order.status === "packed") && isPackableShipment(shipment)) return "after_waybill";
  return null;
}

/** Пакування «взяте в роботу»: розпочате й має виконавця. */
export function isTaken(packing: Pick<PackingRow, "status" | "startedBy"> | null): boolean {
  return Boolean(packing && packing.status === "in_progress" && packing.startedBy);
}

function auditVia(via: PickingChannel | undefined): { via?: PickingChannel } {
  return via ? { via } : {};
}

/** Чекліст «усе зібрано»: повні кількості позицій каталогу (ті самі, що перевіряє «Запаковано»). */
function fullChecklist(items: readonly LineItemWithVariant[]): { checklist: Record<string, number>; units: number } {
  const lines = toChecklistLines(items).filter((l) => l.required > 0);
  return { checklist: Object.fromEntries(lines.map((l) => [l.id, l.required])), units: lines.reduce((s, l) => s + l.required, 0) };
}

/**
 * Коробка для нового пакування ДО накладної: вибрана для замовлення вручну (orders.parcel_box_material_id) → точний
 * підбір за габаритами товарів (`fits`) → без коробки. Підбір лише за вагою — тільки підказка в картці (📏): «Запаковано»
 * переносить коробку пакування в замовлення як вибрану людиною, тож здогадка за вагою потрапила б у накладну як
 * справжня коробка (правило «у накладній — лише справжні дані», shipments/real-data.ts). Таку коробку людина вибирає
 * в застосунку. Накладної ще немає, тож розбіжності з нею бути не може.
 */
async function preWaybillBoxFor(tx: DbOrTx, order: Pick<OrderRow, "id" | "parcelBoxMaterialId">): Promise<string | null> {
  return defaultBoxFor(tx, order, null);
}

/**
 * Блокування для кроків комплектації: [накладна KEY SHARE] → замовлення → пакування (lockForPacking) + активна накладна.
 * Накладну прив'язали не через створення (markCreated → advancePackingAfterWaybill), а замовлення вже взяли / запакували
 * до накладної — той самий перехід тут (до «Очікує комплектації» / «Запаковано»), щоб етапи збігалися.
 */
async function lockPicking(tx: Tx, ctx: ServiceContext, id: string): Promise<{ order: OrderRow; packing: PackingRow | null; shipment: ShipmentRow | null }> {
  const locked = await lockForPacking(tx, id, { withShipment: true });
  const shipment = await findActiveShipment(tx, id);
  const heal =
    locked.order.status === "waybill_created" && isPackableShipment(shipment) && (isTaken(locked.packing) || locked.packing?.status === "packed");
  if (heal && (await advancePackingAfterWaybill(tx, id, ctx.now(), ctx.actor)) !== "none") {
    return { order: await loadOrderRow(tx, id), packing: await loadActivePacking(tx, id), shipment };
  }
  return { ...locked, shipment };
}

// ---------------------------------------------------------------------------------------------------------------
// Взяти в роботу / відмовитися
// ---------------------------------------------------------------------------------------------------------------

export type TakePickingResult =
  /** Узято (нове пакування або заплановане / повернуте в чергу). */
  | { kind: "taken"; packingId: string; stage: PickingStage }
  /** Уже в роботі в цього працівника. */
  | { kind: "already_mine"; packingId: string; stage: PickingStage }
  /** Уже в роботі в іншого працівника (власник може перехопити — takeOver). */
  | { kind: "taken_by_other"; packingId: string; name: string | null; at: Date | null }
  /** Власник перехопив замовлення в іншого працівника. */
  | { kind: "taken_over"; packingId: string; stage: PickingStage; previousName: string | null }
  /** Уже запаковано. */
  | { kind: "already_packed"; packingId: string | null; name: string | null; at: Date | null };

/**
 * «Взяти в роботу». До накладної — пакування in_progress (статус замовлення не змінюється); з накладною — як «Почати
 * пакування» (waybill_created → awaiting_picking). Позиції застаріли щодо Shopify / виконано в Shopify — як у
 * startPacking (власник може взяти, бачачи попередження; виконане в Shopify — нікому).
 */
export async function takePicking(
  ctx: ServiceContext,
  orderId: string,
  opts: { takeOver?: boolean; via?: PickingChannel } = {},
): Promise<TakePickingResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  return ctx.db.transaction(async (tx): Promise<TakePickingResult> => {
    const { order, packing, shipment } = await lockPicking(tx, ctx, id);
    if (order.status === "packed" || packing?.status === "packed") {
      return { kind: "already_packed", packingId: packing?.id ?? null, name: packing?.packedByName ?? null, at: packing?.packedAt ?? null };
    }
    const stage = pickingStageOf(order, shipment);
    if (!stage) {
      throw new DomainError(isDeletedAtCarrier(shipment) ? "packing.error.deletedAtCarrier" : "packing.error.status", 409, { status: order.status });
    }
    assertShopifyAllowsPacking(order, ctx.actor, true);
    const now = ctx.now();

    if (packing && isTaken(packing)) {
      if (packing.startedBy === ctx.actor.id) return { kind: "already_mine", packingId: packing.id, stage };
      if (!(opts.takeOver && ctx.actor.role === "owner")) {
        return { kind: "taken_by_other", packingId: packing.id, name: packing.startedByName, at: packing.startedAt };
      }
      const [row] = await tx
        .update(orderPacking)
        .set({ startedBy: ctx.actor.id, startedByName: ctx.actor.displayName, startedAt: now, version: sql`${orderPacking.version} + 1`, updatedAt: now })
        .where(and(eq(orderPacking.id, packing.id), eq(orderPacking.status, "in_progress")))
        .returning({ id: orderPacking.id });
      if (!row) throw new ConflictError();
      await writeAudit(tx, ctx.actor, "packing.picking_taken_over", { type: "order", id }, {
        packingId: packing.id,
        previousBy: packing.startedBy,
        stage,
        ...auditVia(opts.via),
      });
      return { kind: "taken_over", packingId: packing.id, stage, previousName: packing.startedByName };
    }

    let packingId: string;
    if (!packing) {
      const [gen] = await tx.select({ g: max(orderPacking.generation) }).from(orderPacking).where(eq(orderPacking.orderId, id));
      const [inserted] = await tx
        .insert(orderPacking)
        .values({
          orderId: id,
          generation: (gen?.g ?? 0) + 1,
          status: "in_progress",
          boxMaterialId: stage === "after_waybill" ? await defaultBoxFor(tx, order, shipment) : await preWaybillBoxFor(tx, order),
          parcelWeightGrams: order.parcelWeightGrams,
          parcelLengthMm: order.parcelLengthMm,
          parcelWidthMm: order.parcelWidthMm,
          parcelHeightMm: order.parcelHeightMm,
          startedBy: ctx.actor.id,
          startedByName: ctx.actor.displayName,
          startedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing()
        .returning({ id: orderPacking.id });
      // Рядок замовлення заблоковано — паралельна вставка неможлива; захисна сітка.
      if (!inserted) throw new ConflictError();
      packingId = inserted.id;
    } else {
      // Заплановане (queued) або розпочате без виконавця: беремо (коробку не змінюємо, якщо вже вибрана).
      const box = packing.boxMaterialId ?? (stage === "after_waybill" ? await defaultBoxFor(tx, order, shipment) : await preWaybillBoxFor(tx, order));
      const [row] = await tx
        .update(orderPacking)
        .set({
          status: "in_progress",
          boxMaterialId: box,
          startedBy: ctx.actor.id,
          startedByName: ctx.actor.displayName,
          startedAt: now,
          pickedBy: null,
          pickedByName: null,
          pickedAt: null,
          packedBy: null,
          packedByName: null,
          packedAt: null,
          version: sql`${orderPacking.version} + 1`,
          updatedAt: now,
        })
        .where(and(eq(orderPacking.id, packing.id), inArray(orderPacking.status, ["queued", "in_progress"])))
        .returning({ id: orderPacking.id });
      if (!row) throw new ConflictError();
      packingId = packing.id;
    }
    if (stage === "after_waybill" && order.status === "waybill_created") await casOrderStatus(tx, ctx, order, "waybill_created", "awaiting_picking");
    await addPackingEvent(tx, id, "packing_started", { packingId });
    await writeAudit(tx, ctx.actor, "packing.started", { type: "order", id }, { packingId, stage, ...auditVia(opts.via) });
    return { kind: "taken", packingId, stage };
  });
}

export type ReleasePickingResult = { kind: "released"; packingId: string } | { kind: "not_taken" };

/**
 * «Відмовитися»: замовлення повертається в чергу (пакування queued, виконавець, «Зібрано» й чекліст скидаються; уже
 * списані матеріали не повертаються — їх списують лише при «Запаковано»). Той, хто взяв, або власник.
 */
export async function releasePicking(ctx: ServiceContext, orderId: string, opts: { via?: PickingChannel } = {}): Promise<ReleasePickingResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  return ctx.db.transaction(async (tx): Promise<ReleasePickingResult> => {
    const { packing } = await lockForPacking(tx, id);
    if (!packing || !isTaken(packing)) return { kind: "not_taken" };
    if (packing.startedBy !== ctx.actor.id && ctx.actor.role !== "owner") {
      throw new DomainError("packing.error.takenByOther", 409, { name: packing.startedByName ?? "" });
    }
    const now = ctx.now();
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
        version: sql`${orderPacking.version} + 1`,
        updatedAt: now,
      })
      .where(eq(orderPacking.id, packing.id));
    await writeAudit(tx, ctx.actor, "packing.picking_released", { type: "order", id }, {
      packingId: packing.id,
      previousBy: packing.startedBy,
      ...auditVia(opts.via),
    });
    return { kind: "released", packingId: packing.id };
  });
}

/** Пакування, яким керує актор: узяте ним (інакше — відмова з іменем виконавця). */
function assertHolder(actor: Actor, packing: PackingRow | null): asserts packing is PackingRow {
  if (!packing || !isTaken(packing)) throw new DomainError("packing.error.notTaken", 409);
  if (packing.startedBy !== actor.id) throw new DomainError("packing.error.takenByOther", 409, { name: packing.startedByName ?? "" });
}

/**
 * Відкрита проблема «Немає товару» (PICKING_ITEM_MISSING) замовлення — «Зібрано» / «Запаковано» заборонено (аудит перед
 * запуском): обидві дії записують ПОВНИЙ комплект, що суперечить повідомленню працівника (посилка поїхала б без товару,
 * або проблема лишилась би відкритою після пакування). Товар знайшовся — закрити проблему («Вирішено»: працівник або
 * власник), далі як звичайно; відправити без товару — рішення власника на сторінці пакування (неповний комплект із
 * причиною, confirmPacked).
 */
async function assertNoOpenMissingItem(tx: DbOrTx, orderId: string): Promise<void> {
  const [open] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.orderId, orderId), eq(issues.code, "PICKING_ITEM_MISSING"), eq(issues.status, "open")))
    .limit(1);
  if (open) throw new DomainError("packing.error.itemMissingOpen", 409);
}

// ---------------------------------------------------------------------------------------------------------------
// Зібрано
// ---------------------------------------------------------------------------------------------------------------

export type ConfirmPickedResult =
  | { kind: "picked"; packingId: string; at: Date; units: number }
  | { kind: "already_picked"; packingId: string; name: string | null; at: Date | null };

/**
 * «Зібрано»: працівник зібрав усі товари. Фіксує pickedBy / pickedAt і заповнює чекліст повними кількостями (той самий
 * чекліст, що перевіряє «Запаковано»). Повтор — нічого не змінює.
 */
export async function confirmPicked(ctx: ServiceContext, orderId: string, opts: { via?: PickingChannel } = {}): Promise<ConfirmPickedResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  return ctx.db.transaction(async (tx): Promise<ConfirmPickedResult> => {
    const { order, packing } = await lockForPacking(tx, id);
    if (packing?.status === "packed") return { kind: "already_picked", packingId: packing.id, name: packing.pickedByName ?? packing.packedByName, at: packing.pickedAt ?? packing.packedAt };
    assertHolder(ctx.actor, packing);
    if (packing.pickedAt) return { kind: "already_picked", packingId: packing.id, name: packing.pickedByName, at: packing.pickedAt };
    if (order.status === "cancelled" || isShipped(order.status)) throw new DomainError("packing.error.status", 409, { status: order.status });
    await assertNoOpenMissingItem(tx, id);
    assertShopifyAllowsPacking(order, ctx.actor, true);
    const { checklist, units } = fullChecklist(await loadLineItems(tx, id));
    const now = ctx.now();
    await tx
      .update(orderPacking)
      .set({
        pickedBy: ctx.actor.id,
        pickedByName: ctx.actor.displayName,
        pickedAt: now,
        checklist,
        version: sql`${orderPacking.version} + 1`,
        updatedAt: now,
      })
      .where(eq(orderPacking.id, packing.id));
    await writeAudit(tx, ctx.actor, "packing.picked", { type: "order", id }, { packingId: packing.id, units, ...auditVia(opts.via) });
    return { kind: "picked", packingId: packing.id, at: now, units };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Запаковано
// ---------------------------------------------------------------------------------------------------------------

export interface PackedMaterials {
  alreadyConsumed: boolean;
  totalShortage: number;
  lines: Array<{ code: string; name: string; consumed: number; shortage: number; isBox: boolean }>;
}

export type PackPickingResult =
  /** weightNeeded — запаковано до накладної без ваги посилки, а без неї накладну не створять (parcelWeightNeeded). */
  | { kind: "packed"; stage: PickingStage; packingId: string; materials: PackedMaterials; parcelChanged: string[]; weightNeeded: boolean }
  | { kind: "already_packed"; packingId: string | null; name: string | null; at: Date | null };

/** Матеріали, які спише «Запаковано» (коробка пакування + комплектація) і їхній відбиток (materialsPlanKey). */
export async function pickingMaterialsPlan(db: DbOrTx, orderId: string): Promise<{ lines: PackingMaterialLine[]; key: string; boxMaterialId: string | null }> {
  const id = normalizeId(orderId, "order");
  const packing = await loadActivePacking(db, id);
  const boxMaterialId = packing?.boxMaterialId ?? null;
  const lines = await planPackingMaterials(db, id, boxMaterialId);
  return { lines, key: materialsPlanKey(lines), boxMaterialId };
}

/** Для підтвердження «Запаковано» до накладної: вагу посилки не записано, а без неї накладну не створять. */
export async function pickingWeightNeeded(db: DbOrTx, orderId: string): Promise<boolean> {
  const id = normalizeId(orderId, "order");
  return parcelWeightNeeded(db, await loadOrderRow(db, id), await loadActivePacking(db, id), await loadLineItems(db, id));
}

/**
 * «Запаковано» (той, хто взяв). Не зібрано — «Зібрано» ставиться тим самим кроком. До накладної: матеріали (коробка
 * пакування + комплектація; ідемпотентно — consumeMaterialsForPacking), посилка → orders.parcel_* (applyOrderParcel,
 * історія order_changes), пакування → packed; статус замовлення не змінюється. З накладною — confirmPacked (статус
 * awaiting_picking → packed, перевірки етапу 5). expectedMaterials — відбиток переліку, який бачив працівник (інший →
 * packing.error.materialsChanged, нічого не змінено).
 */
export async function packPicking(
  ctx: ServiceContext,
  orderId: string,
  opts: { expectedMaterials?: string | null; via?: PickingChannel } = {},
): Promise<PackPickingResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  type Prep = PackPickingResult | { kind: "after_waybill"; version: number };
  const prep = await ctx.db.transaction(async (tx): Promise<Prep> => {
    const { order, packing, shipment } = await lockPicking(tx, ctx, id);
    if (order.status === "packed" || packing?.status === "packed") {
      return { kind: "already_packed", packingId: packing?.id ?? null, name: packing?.packedByName ?? null, at: packing?.packedAt ?? null };
    }
    const stage = pickingStageOf(order, shipment);
    if (!stage) {
      throw new DomainError(isDeletedAtCarrier(shipment) ? "packing.error.deletedAtCarrier" : "packing.error.status", 409, { status: order.status });
    }
    assertHolder(ctx.actor, packing);
    await assertNoOpenMissingItem(tx, id);
    const now = ctx.now();
    let version = packing.version;
    if (!packing.pickedAt) {
      assertShopifyAllowsPacking(order, ctx.actor, true);
      const { checklist } = fullChecklist(await loadLineItems(tx, id));
      const [row] = await tx
        .update(orderPacking)
        .set({ pickedBy: ctx.actor.id, pickedByName: ctx.actor.displayName, pickedAt: now, checklist, version: sql`${orderPacking.version} + 1`, updatedAt: now })
        .where(eq(orderPacking.id, packing.id))
        .returning({ version: orderPacking.version });
      version = row!.version;
      await writeAudit(tx, ctx.actor, "packing.picked", { type: "order", id }, { packingId: packing.id, withPacked: true, ...auditVia(opts.via) });
    }
    if (stage === "after_waybill") return { kind: "after_waybill", version };

    // До накладної. Накладна створюється (creating / unknown) — дані замовлення (посилку) не змінюємо: зачекати.
    if (shipment) throw new DomainError("packing.error.waybillInProgress", 409);
    assertShopifyAllowsPacking(order, ctx.actor, false);
    if (opts.expectedMaterials !== undefined && opts.expectedMaterials !== null) {
      const plan = await planPackingMaterials(tx, id, packing.boxMaterialId);
      if (materialsPlanKey(plan) !== opts.expectedMaterials) throw new DomainError("packing.error.materialsChanged", 409);
    }
    const items = await loadLineItems(tx, id);
    const progress = checklistProgress(toChecklistLines(items), (await loadActivePacking(tx, id))?.checklist ?? {});
    const consumed = await consumeMaterialsForPacking(tx, ctx.actor, { packingId: packing.id, orderId: id, boxMaterialId: packing.boxMaterialId }, { allowShortage: true });
    // Посилка запакованого замовлення — для накладної: коробка пакування, зважені вага й габарити (без зважених —
    // збережені для замовлення лишаються; нічого не стирається).
    const packingDims = packing.parcelLengthMm && packing.parcelWidthMm && packing.parcelHeightMm;
    const orderDims = order.parcelLengthMm && order.parcelWidthMm && order.parcelHeightMm;
    const parcel = await applyOrderParcel(
      tx,
      ctx,
      order,
      {
        expectedVersion: order.version,
        boxMaterialId: packing.boxMaterialId,
        weightGrams: packing.parcelWeightGrams ?? order.parcelWeightGrams,
        lengthMm: packingDims ? packing.parcelLengthMm : orderDims ? order.parcelLengthMm : null,
        widthMm: packingDims ? packing.parcelWidthMm : orderDims ? order.parcelWidthMm : null,
        heightMm: packingDims ? packing.parcelHeightMm : orderDims ? order.parcelHeightMm : null,
      },
      { packingId: packing.id, currentBoxId: packing.boxMaterialId, stage: "before_waybill" },
    );
    const [updated] = await tx
      .update(orderPacking)
      .set({ status: "packed", packedBy: ctx.actor.id, packedByName: ctx.actor.displayName, packedAt: now, version: sql`${orderPacking.version} + 1`, updatedAt: now })
      .where(and(eq(orderPacking.id, packing.id), eq(orderPacking.status, "in_progress")))
      .returning({ id: orderPacking.id });
    if (!updated) throw new ConflictError();
    await writeAudit(tx, ctx.actor, "packing.confirmed", { type: "order", id }, {
      packingId: packing.id,
      stage,
      packedUnits: progress.packedUnits,
      requiredUnits: progress.requiredUnits,
      materialsAlreadyConsumed: consumed.alreadyConsumed,
      materialShortage: consumed.totalShortage,
      ...auditVia(opts.via),
    });
    return {
      kind: "packed",
      stage,
      packingId: packing.id,
      materials: {
        alreadyConsumed: consumed.alreadyConsumed,
        totalShortage: consumed.totalShortage,
        lines: consumed.lines.map((l) => ({ code: l.code, name: l.name, consumed: l.consumed, shortage: l.shortage, isBox: l.isBox })),
      },
      parcelChanged: parcel.changes,
      weightNeeded: await parcelWeightNeeded(tx, { ...order, ...parcel.patch }, packing, items),
    };
  });
  if (prep.kind !== "after_waybill") return prep;
  const r: ConfirmPackedResult = await confirmPacked(ctx, id, prep.version, { expectedMaterials: opts.expectedMaterials ?? null });
  if (r.kind === "already_packed") {
    const p = await loadActivePacking(ctx.db, id);
    return { kind: "already_packed", packingId: r.packingId, name: p?.packedByName ?? null, at: p?.packedAt ?? null };
  }
  return { kind: "packed", stage: "after_waybill", packingId: r.packingId, materials: r.materials, parcelChanged: [], weightNeeded: false };
}

export type UnpackPickingResult = { kind: "unpacked"; packingId: string } | { kind: "not_packed" };

/**
 * «Розпакувати» ДО накладної: пакування знову в роботі (той самий виконавець і «Зібрано»; матеріали автоматично не
 * повертаються — повторне «Запаковано» вдруге їх не спише). З накладною — unpackOrder (packing.server.ts).
 * Той, хто запакував, або власник.
 */
export async function unpackPicking(ctx: ServiceContext, orderId: string, opts: { via?: PickingChannel } = {}): Promise<UnpackPickingResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  return ctx.db.transaction(async (tx): Promise<UnpackPickingResult> => {
    const { order, packing, shipment } = await lockPicking(tx, ctx, id);
    if (!packing || packing.status !== "packed" || order.status === "packed") return { kind: "not_packed" };
    if (pickingStageOf(order, shipment) !== "before_waybill") throw new DomainError("packing.error.status", 409, { status: order.status });
    if (packing.packedBy !== ctx.actor.id && ctx.actor.role !== "owner") throw new DomainError("packing.error.takenByOther", 409, { name: packing.packedByName ?? "" });
    const now = ctx.now();
    await tx
      .update(orderPacking)
      .set({
        status: "in_progress",
        startedBy: packing.startedBy ?? ctx.actor.id,
        startedByName: packing.startedByName ?? ctx.actor.displayName,
        startedAt: packing.startedAt ?? now,
        packedBy: null,
        packedByName: null,
        packedAt: null,
        version: sql`${orderPacking.version} + 1`,
        updatedAt: now,
      })
      .where(and(eq(orderPacking.id, packing.id), eq(orderPacking.status, "packed")));
    await writeAudit(tx, ctx.actor, "packing.unpacked", { type: "order", id }, { packingId: packing.id, stage: "before_waybill", ...auditVia(opts.via) });
    return { kind: "unpacked", packingId: packing.id };
  });
}

// ---------------------------------------------------------------------------------------------------------------
// «Немає товару» / «Інша проблема»
// ---------------------------------------------------------------------------------------------------------------

export type PickingIssueResult = { kind: "opened" | "repeated"; issueId: string };

/** Коментар працівника: без керівних символів, маскування телефонів / email (як причина рішення власника), ≤ межі. */
export function cleanPickingNote(note: string | null | undefined): string | null {
  if (typeof note !== "string") return null;
  const flat = note.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!flat) return null;
  const masked = String(redact(flat)).trim();
  return Array.from(masked).slice(0, MAX_PICKING_NOTE_LENGTH).join("") || null;
}

/** Назва позиції для параметрів проблеми (каталог: товар і варіант; без даних покупця). */
function lineLabel(item: LineItemWithVariant): string {
  const card = pickingItemOf(item);
  return Array.from(card.variant ? `${card.title} — ${card.variant}` : card.title).slice(0, 200).join("");
}

async function openPickingIssue(
  tx: Tx,
  ctx: ServiceContext,
  orderId: string,
  input: {
    code: "PICKING_ITEM_MISSING" | "PICKING_PROBLEM";
    fingerprint: string;
    field: string | null;
    params: Record<string, string | number>;
    eventParams: Record<string, string | number | boolean | null>;
    note: string | null;
    via?: PickingChannel;
    retrySince?: Date | null;
  },
): Promise<PickingIssueResult> {
  const now = ctx.now();
  const [existing] = await tx
    .select({ id: issues.id })
    .from(issues)
    .where(and(eq(issues.fingerprint, input.fingerprint), eq(issues.status, "open")))
    .limit(1);
  if (existing && input.retrySince) {
    // Повторна обробка того самого натискання: попередня спроба вже записала це повідомлення — без нового запису.
    const [prior] = await tx
      .select({ type: issueEvents.type })
      .from(issueEvents)
      .where(
        and(
          eq(issueEvents.issueId, existing.id),
          eq(issueEvents.actorId, ctx.actor.id),
          gte(issueEvents.createdAt, input.retrySince),
          input.note === null ? isNull(issueEvents.note) : eq(issueEvents.note, input.note),
        ),
      )
      .orderBy(asc(issueEvents.createdAt))
      .limit(1);
    if (prior) return { kind: prior.type === "opened" ? "opened" : "repeated", issueId: existing.id };
  }
  let issueId = existing?.id ?? null;
  let repeated = Boolean(existing);
  if (!issueId) {
    const [inserted] = await tx
      .insert(issues)
      .values({
        orderId,
        code: input.code,
        severity: "warning",
        field: input.field,
        params: input.params,
        fingerprint: input.fingerprint,
        priority: 2,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .returning({ id: issues.id });
    if (inserted) issueId = inserted.id;
    else {
      // Паралельне повідомлення про те саме створило проблему — це повтор.
      const [row] = await tx.select({ id: issues.id }).from(issues).where(and(eq(issues.fingerprint, input.fingerprint), eq(issues.status, "open"))).limit(1);
      if (!row) throw new ConflictError();
      issueId = row.id;
      repeated = true;
    }
  } else {
    await tx.update(issues).set({ params: input.params, updatedAt: now }).where(eq(issues.id, issueId));
  }
  await tx.insert(issueEvents).values({
    issueId,
    orderId,
    type: repeated ? "comment" : "opened",
    actorId: ctx.actor.id,
    actorName: ctx.actor.displayName,
    params: input.eventParams,
    note: input.note,
    createdAt: now,
  });
  await writeAudit(tx, ctx.actor, "packing.picking_issue", { type: "order", id: orderId }, {
    issueId,
    code: input.code,
    repeated,
    withNote: input.note !== null,
    ...auditVia(input.via),
  });
  return { kind: repeated ? "repeated" : "opened", issueId };
}

/** Замовлення, про комплектацію якого можна повідомити: не скасоване й не передане перевізнику. */
function assertReportable(order: OrderRow): void {
  if (order.status === "cancelled" || isShipped(order.status)) throw new DomainError("packing.error.status", 409, { status: order.status });
}

/**
 * «Немає товару»: проблема PICKING_ITEM_MISSING (пріоритет «високий», категорія «Склад»), одна відкрита на позицію
 * (lineId) або «будь-яка» (null — кілька / не з переліку); повтор — коментар до тієї самої проблеми. retrySince —
 * повторна обробка того самого натискання (бот: збій процесу посеред обробки): якщо з цього часу цей самий працівник
 * уже записав те саме (подія проблеми з тим самим коментарем), нового запису немає — результат той самий.
 */
export async function reportPickingMissing(
  ctx: ServiceContext,
  orderId: string,
  input: { lineId: string | null; note?: string | null; via?: PickingChannel; retrySince?: Date | null },
): Promise<PickingIssueResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  const lineId = input.lineId === null ? null : normalizeId(input.lineId, "lineItem");
  const note = cleanPickingNote(input.note);
  return ctx.db.transaction(async (tx) => {
    const order = await loadOrderRow(tx, id, { forUpdate: true });
    assertReportable(order);
    let line: LineItemWithVariant | null = null;
    if (lineId) {
      line = (await loadLineItems(tx, id)).find((i) => i.id === lineId) ?? null;
      if (!line) throw new NotFoundError("lineItem");
    }
    return openPickingIssue(tx, ctx, id, {
      code: "PICKING_ITEM_MISSING",
      fingerprint: `picking:missing:${id}:${lineId ?? "any"}`,
      field: lineId ? `lineItem.${lineId}` : null,
      params: { worker: ctx.actor.displayName, item: line ? lineLabel(line) : "", needed: line ? effectiveLineQuantity(line) : 0 },
      eventParams: { reason: "item_missing", lineId },
      note,
      via: input.via,
      retrySince: input.retrySince ?? null,
    });
  });
}

/** «Інша проблема»: PICKING_PROBLEM з кодом причини (одна відкрита на причину); повтор — коментар (retrySince — як вище). */
export async function reportPickingProblem(
  ctx: ServiceContext,
  orderId: string,
  input: { reason: PickingProblemReason; note?: string | null; via?: PickingChannel; retrySince?: Date | null },
): Promise<PickingIssueResult> {
  requirePermission(ctx.actor, "packing.perform");
  const id = normalizeId(orderId, "order");
  if (!isPickingProblemReason(input.reason)) throw new DomainError("error.validation", 400);
  const note = cleanPickingNote(input.note);
  return ctx.db.transaction(async (tx) => {
    const order = await loadOrderRow(tx, id, { forUpdate: true });
    assertReportable(order);
    return openPickingIssue(tx, ctx, id, {
      code: "PICKING_PROBLEM",
      fingerprint: `picking:problem:${id}:${input.reason}`,
      field: null,
      // reasonNo — номер причини для перекладу тексту проблеми (issue.PICKING_PROBLEM.help, множина «=N»).
      params: { worker: ctx.actor.displayName, reason: input.reason, reasonNo: PICKING_PROBLEM_REASONS.indexOf(input.reason) },
      eventParams: { reason: input.reason },
      note,
      via: input.via,
      retrySince: input.retrySince ?? null,
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------
// Картка комплектації (дані каталогу) і стан
// ---------------------------------------------------------------------------------------------------------------

/** Позиція до збору: дані каталогу (не покупця) і кількість до відправлення. */
export interface PickingItem {
  lineId: string;
  /** Назва товару (каталог; без товару — назва позиції). */
  title: string;
  /** Варіант: модель / колір / розмір (Shopify «Default Title» — немає). */
  variant: string | null;
  sku: string | null;
  quantity: number;
  /** Фото варіанта / товару / позиції як збережено (для застосунку; Telegram — лише https, pickingPhotoUrl). */
  imageUrl: string | null;
  /** Позиція з товаром каталогу (входить у чекліст «Зібрано»). */
  catalog: boolean;
}

export type PickingBoxSource = "packing" | "manual" | "selection";

export interface PickingCard {
  orderId: string;
  orderNumber: string;
  country: string | null;
  status: OrderStatus;
  priority: OrderPriority;
  test: boolean;
  placedAt: Date;
  items: PickingItem[];
  kit: Array<{ name: string; quantity: number }>;
  box: { id: string; name: string; code: string; source: PickingBoxSource } | null;
  /** Підбір коробки (лише source = selection або коли коробки немає). */
  boxReason: SelectBoxReason | null;
  /** Коментар покупця є (текст — лише loadCustomerNote за явним запитом). */
  hasCustomerNote: boolean;
  shopifyLinesPending: boolean;
}

const DEFAULT_VARIANT_TITLE = "default title";

function variantText(title: string | null | undefined, model: string | null | undefined, color: string | null | undefined): string | null {
  const t = (title ?? "").trim();
  if (t && t.toLowerCase() !== DEFAULT_VARIANT_TITLE) return t;
  const traits = [model, color].map((v) => (v ?? "").trim()).filter(Boolean);
  return traits.length > 0 ? traits.join(" / ") : null;
}

/** Позиція → дані картки (каталог має перевагу над знімком позиції). */
export function pickingItemOf(i: LineItemWithVariant): PickingItem {
  const v = i.variant;
  return {
    lineId: i.id,
    title: (v?.productTitle ?? i.title).trim() || i.title,
    variant: v ? variantText(v.title ?? i.variantTitle, v.model, v.color) : variantText(i.variantTitle, null, null),
    sku: (v?.sku ?? i.sku)?.trim() || null,
    quantity: effectiveLineQuantity(i),
    imageUrl: v?.imageUrl ?? v?.productImageUrl ?? i.imageUrl ?? null,
    catalog: v !== null,
  };
}

/** Позиції до збору: з доставкою (requiresShipping ≠ false) і кількістю до відправлення > 0. */
export function pickingItems(items: readonly LineItemWithVariant[]): PickingItem[] {
  return items.filter((i) => i.requiresShipping !== false && effectiveLineQuantity(i) > 0).map(pickingItemOf);
}

/** Позиції для вибору «Немає товару» на сторінках: id, назва (товар — варіант) і кількість. */
export interface PickingItemOption {
  lineId: string;
  label: string;
  quantity: number;
}

export function pickingItemOptions(items: readonly LineItemWithVariant[]): PickingItemOption[] {
  return pickingItems(items).map((i) => ({ lineId: i.lineId, label: i.variant ? `${i.title} — ${i.variant}` : i.title, quantity: i.quantity }));
}

/** Картка комплектації замовлення (каталог, комплектація, коробка, ознаки). Нічого не змінює. */
export async function loadPickingCard(db: DbOrTx, orderId: string): Promise<PickingCard> {
  const id = normalizeId(orderId, "order");
  const order = await loadOrderRow(db, id);
  const [items, packing] = await Promise.all([loadLineItems(db, id), loadActivePacking(db, id)]);
  const kit = (await resolveKitMaterials(db, id)).map((k) => ({ name: k.name, quantity: Math.max(1, Math.ceil(k.quantity)) }));
  let box: PickingCard["box"] = null;
  let boxReason: SelectBoxReason | null = null;
  for (const [source, materialId] of [
    ["packing", packing?.boxMaterialId ?? null],
    ["manual", order.parcelBoxMaterialId],
  ] as const) {
    if (!materialId) continue;
    const m = await loadBox(db, materialId);
    if (m) {
      box = { id: m.id, name: m.name, code: m.code, source };
      break;
    }
  }
  if (!box) {
    const selection = await selectBoxForOrder(db, id, { items });
    boxReason = selection.reason;
    if (selection.box) box = { id: selection.box.id, name: selection.box.name, code: selection.box.code, source: "selection" };
  }
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    country: order.shipCountryCode?.trim().toUpperCase() || null,
    status: order.status,
    priority: order.priority as OrderPriority,
    test: order.shopifyTest,
    placedAt: order.placedAt,
    items: pickingItems(items),
    kit,
    box,
    boxReason,
    hasCustomerNote: Boolean(order.note?.trim()),
    shopifyLinesPending: shopifyLinesPending(order),
  };
}

/** Коментар покупця (персональні дані!) — лише для явного запиту з дозволом packing.perform. */
export async function loadCustomerNote(ctx: Pick<ServiceContext, "db" | "actor">, orderId: string): Promise<{ orderNumber: string; note: string | null }> {
  requirePermission(ctx.actor, "packing.perform");
  const order = await loadOrderRow(ctx.db, normalizeId(orderId, "order"));
  return { orderNumber: order.orderNumber, note: order.note?.trim() || null };
}

/**
 * Живий стан комплектації з уже прочитаних рядків (екран пакування й картка замовлення читають їх самі): хто взяв /
 * зібрав / запакував; скидання через зміну позицій Shopify — лише якщо після нього з пакуванням нічого не робили.
 */
export async function pickingStateOf(
  db: DbOrTx,
  order: Pick<OrderRow, "id" | "orderNumber" | "status">,
  packing: PackingRow | null,
  shipment: Pick<ShipmentRow, "status" | "waybillNumber" | "handedOverAt" | "trackingStatus"> | null,
): Promise<PickingState> {
  const packedPacking = packing?.status === "packed" || order.status === "packed";
  let resetByShopifyAt: Date | null = null;
  if (packing && !isTaken(packing) && !packedPacking) {
    const [reset] = await db
      .select({ at: max(orderChanges.createdAt) })
      .from(orderChanges)
      .where(and(eq(orderChanges.orderId, order.id), eq(orderChanges.field, "picking"), eq(orderChanges.reason, PICKING_RESET_REASON)));
    // Лише останнє, що сталося з пакуванням (скидання оновлює updated_at тим самим часом; пізніші дії — новіші).
    if (reset?.at && packing.updatedAt.getTime() <= reset.at.getTime()) resetByShopifyAt = reset.at;
  }
  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    status: order.status,
    stage: pickingStageOf(order, shipment),
    packingId: packing?.id ?? null,
    packingStatus: packing?.status ?? null,
    version: packing?.version ?? null,
    taken: packing?.startedBy && packing.status !== "queued" ? { by: packing.startedBy, name: packing.startedByName, at: packing.startedAt } : null,
    picked: packing?.pickedAt ? { name: packing.pickedByName, at: packing.pickedAt } : null,
    packed: packing?.status === "packed" ? { by: packing.packedBy, name: packing.packedByName, at: packing.packedAt } : null,
    resetByShopifyAt,
  };
}

/** Живий стан комплектації (бот, застосунок): хто взяв / зібрав / запакував і що можна зробити далі. */
export async function loadPickingState(db: DbOrTx, orderId: string): Promise<PickingState> {
  const id = normalizeId(orderId, "order");
  const order = await loadOrderRow(db, id);
  const [packing, shipment] = await Promise.all([loadActivePacking(db, id), findActiveShipment(db, id)]);
  return pickingStateOf(db, order, packing, shipment);
}

// ---------------------------------------------------------------------------------------------------------------
// Черга «До збору»
// ---------------------------------------------------------------------------------------------------------------

export const PICKING_QUEUE_PAGE_SIZE = 50;

export interface PickingQueueRow {
  id: string;
  orderNumber: string;
  status: OrderStatus;
  stage: PickingStage;
  priority: OrderPriority;
  placedAt: Date;
  countryCode: string | null;
  /** Одиниць до збору (позиції з доставкою). */
  units: number;
  /** Позицій до збору. */
  lines: number;
  box: string | null;
  takenByName: string | null;
  takenAt: Date | null;
  takenByMe: boolean;
  picked: boolean;
  shopifyLinesPending: boolean;
  test: boolean;
}

export interface PickingQueueResult {
  rows: PickingQueueRow[];
  total: number;
  page: number;
  pages: number;
  pageSize: number;
}

const activeShipmentJoin = and(eq(shipments.orderId, orders.id), inArray(shipments.status, [...ACTIVE_SHIPMENT_STATUSES]));
const activePackingJoin = and(eq(orderPacking.orderId, orders.id), inArray(orderPacking.status, [...ACTIVE_PACKING_STATUSES]));
/**
 * SQL-умова «не виконано в Shopify» — те саме правило, що isFulfilledInShopify (domain/order-status.ts). coalesce в
 * обох порівняннях: NULL-статус виконання (нове замовлення) інакше дає NULL і виключав би рядок.
 */
export const sqlNotFulfilledInShopify = sql`not (coalesce(${orders.fulfillmentStatus}, '') = 'fulfilled' or (coalesce(${orders.fulfillmentStatus}, '') = 'partially_fulfilled' and ${orders.shopifyShippableFulfilled} is distinct from false))`;
/** SQL-умова «є позиції до відправлення» (потребують доставки, кількість після змін > 0). */
export const sqlHasPickableLines = sql`exists (select 1 from ${orderLineItems} li where li.order_id = ${orders.id} and li.requires_shipping is distinct from false and coalesce(li.current_quantity, li.quantity) > 0)`;
const notFulfilledInShopify = sqlNotFulfilledInShopify;
const hasPickableLines = sqlHasPickableLines;

/** Умова черги: до накладної (оплачені без створеної накладної) і, для scope all, — черга пакування з накладною. */
function pickingScope(scope: "before_waybill" | "all"): SQL {
  const before = and(inArray(orders.status, [...PRE_WAYBILL_PICKING_STATUSES]), or(isNull(shipments.id), ne(shipments.status, "created")))!;
  if (scope === "before_waybill") return before;
  const after = and(
    inArray(orders.status, [...AFTER_WAYBILL_STATUSES]),
    eq(shipments.status, "created"),
    isNull(shipments.handedOverAt),
    sql`${shipments.waybillNumber} is not null`,
    sql`${shipments.trackingStatus} is distinct from 'cancelled'`,
  )!;
  return or(before, after)!;
}

/**
 * Замовлення до збору: пріоритет ↓, дата ↑. Без запакованих і виконаних у Shopify; лише з позиціями до відправлення.
 * Дані покупця — лише країна.
 */
export async function listPickingQueue(
  ctx: Pick<ServiceContext, "db" | "actor">,
  opts: { scope?: "before_waybill" | "all"; page?: number; pageSize?: number } = {},
): Promise<PickingQueueResult> {
  requirePermission(ctx.actor, "packing.perform");
  const db = ctx.db;
  const pageSize = Math.min(Math.max(opts.pageSize ?? PICKING_QUEUE_PAGE_SIZE, 1), 200);
  const where = and(
    pickingScope(opts.scope ?? "before_waybill"),
    or(isNull(orderPacking.id), ne(orderPacking.status, "packed")),
    notFulfilledInShopify,
    hasPickableLines,
  );
  const [totalRow] = await db.select({ c: count() }).from(orders).leftJoin(shipments, activeShipmentJoin).leftJoin(orderPacking, activePackingJoin).where(where);
  const total = Number(totalRow?.c ?? 0);
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(Math.max(1, Math.trunc(opts.page ?? 1)), pages);
  const rows = await db
    .select({
      order: orders,
      shipmentStatus: shipments.status,
      shipmentWaybill: shipments.waybillNumber,
      shipmentHandedOverAt: shipments.handedOverAt,
      shipmentTracking: shipments.trackingStatus,
      packingStatus: orderPacking.status,
      startedBy: orderPacking.startedBy,
      startedByName: orderPacking.startedByName,
      startedAt: orderPacking.startedAt,
      pickedAt: orderPacking.pickedAt,
      boxMaterialId: orderPacking.boxMaterialId,
    })
    .from(orders)
    .leftJoin(shipments, activeShipmentJoin)
    .leftJoin(orderPacking, activePackingJoin)
    .where(where)
    .orderBy(desc(orders.priority), asc(orders.placedAt), asc(orders.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize);

  // Коробка рядка: пакування → вибрана для замовлення → підбір (кандидати й заповнення — один раз на сторінку).
  const boxIds = [...new Set(rows.flatMap((r) => [r.boxMaterialId, r.order.parcelBoxMaterialId]).filter((v): v is string => Boolean(v)))];
  const named = boxIds.length
    ? new Map((await db.select({ id: packagingMaterials.id, name: packagingMaterials.name }).from(packagingMaterials).where(inArray(packagingMaterials.id, boxIds))).map((m) => [m.id, m.name]))
    : new Map<string, string>();
  const needSelection = rows.some((r) => !(r.boxMaterialId && named.has(r.boxMaterialId)) && !(r.order.parcelBoxMaterialId && named.has(r.order.parcelBoxMaterialId)));
  const candidates = needSelection ? await loadBoxCandidates(db) : [];
  const { boxFillPercent, boxRules } = await getSetting(db, "warehouse");
  const memory = needSelection ? await loadBoxMemory(db) : NO_BOX_MEMORY;

  const out: PickingQueueRow[] = [];
  for (const r of rows) {
    const items = await loadLineItems(db, r.order.id);
    const picking = pickingItems(items);
    let box = (r.boxMaterialId && named.get(r.boxMaterialId)) || (r.order.parcelBoxMaterialId && named.get(r.order.parcelBoxMaterialId)) || null;
    if (!box && candidates.length > 0) box = selectOrderBox(items, candidates, boxRules, memory, { fillFactor: boxFillPercent / 100 }).box?.name ?? null;
    const shipment = r.shipmentStatus ? { status: r.shipmentStatus, waybillNumber: r.shipmentWaybill, handedOverAt: r.shipmentHandedOverAt, trackingStatus: r.shipmentTracking } : null;
    const taken = r.packingStatus === "in_progress" && Boolean(r.startedBy);
    out.push({
      id: r.order.id,
      orderNumber: r.order.orderNumber,
      status: r.order.status,
      stage: pickingStageOf(r.order, shipment) ?? "before_waybill",
      priority: r.order.priority as OrderPriority,
      placedAt: r.order.placedAt,
      countryCode: r.order.shipCountryCode?.trim().toUpperCase() || null,
      units: picking.reduce((s, i) => s + i.quantity, 0),
      lines: picking.length,
      box,
      takenByName: taken ? r.startedByName : null,
      takenAt: taken ? r.startedAt : null,
      takenByMe: taken && r.startedBy === ctx.actor.id,
      picked: taken && r.pickedAt !== null,
      shopifyLinesPending: shopifyLinesPending(r.order),
      test: r.order.shopifyTest,
    });
  }
  return { rows: out, total, page, pages, pageSize };
}

/** Кількість замовлень до збору (вкладка «До збору»). */
export async function countPickingQueue(ctx: Pick<ServiceContext, "db" | "actor">, scope: "before_waybill" | "all" = "before_waybill"): Promise<number> {
  requirePermission(ctx.actor, "packing.perform");
  const [row] = await ctx.db
    .select({ c: count() })
    .from(orders)
    .leftJoin(shipments, activeShipmentJoin)
    .leftJoin(orderPacking, activePackingJoin)
    .where(and(pickingScope(scope), or(isNull(orderPacking.id), ne(orderPacking.status, "packed")), notFulfilledInShopify, hasPickableLines));
  return Number(row?.c ?? 0);
}

export { isOrderFulfilledInShopify };
export { pickingActionsFor, pickingNextStep, type PickingActions, type PickingActor, type PickingNextStep, type PickingStage, type PickingState, type PickingStepView } from "./picking-actions";
